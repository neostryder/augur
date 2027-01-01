import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isTerminal } from '@augur/dispatch-protocol';
import type { JobRecord } from '@augur/dispatch-protocol';
import { browserSiteCommand, prepareBrowserSiteAction, validSiteActionId, type BrowserSiteAction, type BrowserSiteCommand, type SiteActionPreview } from './browser-site-actions.js';

export const browserBridgeGrant = Symbol('browserBridgeGrant');

const ACTIONS = ['open', 'navigate', 'read', 'close', 'press', 'fill', 'site_action'] as const;
type Action = typeof ACTIONS[number];
interface BrowserSchedule { id: string; name: string }
interface BrowserJobContext { name?: string; summary?: string; chat?: string; project?: string; workspace?: string; parent?: string; route: string; schedule?: BrowserSchedule }
interface Operation { id: string; job: string; action: Action; tab?: number; url?: string; control?: string; text?: string; purpose?: string }
interface Pending {
  operation: Operation;
  profile: string;
  dispatched: boolean;
  siteAction?: { name: string; input: unknown; preparing?: boolean; started?: boolean; cancel: AbortController; prepared?: { preview: SiteActionPreview; definition: BrowserSiteAction } };
  settle: (error: string | null, value?: unknown) => void;
}
interface BrowserConnection { profile?: string; connection?: string }

const PUBLICATION_LIMIT = 128 * 1024;
const HEARTBEAT_MS = 8_000;
const SITE_ACTION_UNAVAILABLE = "Augur could not run browser_site_action: local-browser-actions.mjs has no matching action for this origin, or its integration could not verify the action's conditions. Check the action's id and origin in that file, and check that the integration can read the current account and any quote.";

/** In-memory queue. A disconnected action is never automatically replayed. */
export class BrowserBridge {
  private profile: string | null = null;
  private connection: string | null = null;
  private lastSeen = 0;
  private updateUntil = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly enrolled = new Set<string>();
  private readonly schedules = new Map<string, BrowserSchedule>();

  constructor(private readonly secret: string, private readonly job: (id: string) => JobRecord | null,
    private readonly titleOf: (id: string | undefined) => string | undefined = () => undefined,
    private readonly projectOf: (id: string) => string | undefined = () => undefined,
    private readonly siteActions: readonly BrowserSiteAction[] = []) {}

  grant(id: string): string {
    return createHmac('sha256', this.secret).update('browser-job:').update(id).digest('hex');
  }

  bindSchedule(id: string, scope: unknown): void {
    const { name, proof } = (scope ?? {}) as { name?: unknown; proof?: unknown };
    if (typeof name !== 'string' || !/^[\x20-\x7e]{1,80}$/.test(name) || typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return;
    for (const id of this.schedules.keys()) {
      const job = this.job(id);
      if (!job || isTerminal(job.state)) this.schedules.delete(id);
    }
    const scheduleId = createHmac('sha256', this.secret).update('browser-schedule:').update(proof).digest('hex');
    this.schedules.set(id, { id: scheduleId, name });
  }

  private running(id: string): boolean {
    const job = this.job(id);
    return job?.state === 'running' && job.tools !== 'none' && (job.dataTier === 'public' || job.dataTier === 'internal');
  }

  call(token: string, input: unknown): Promise<unknown> {
    const { job, action, tab, url, control, text, purpose, name, arguments: args } =
      (input ?? {}) as Partial<Operation> & { name?: string; arguments?: unknown };
    if (typeof job !== 'string' || !/^[a-f0-9]{12}$/.test(job) || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(this.grant(job), 'hex')) || !this.running(job)) {
      throw new Error('Browser permission is unavailable for this job.');
    }
    if (!action || !ACTIONS.includes(action)) throw new Error('Unsupported browser action.');
    const profile = this.profile;
    const connected = this.connection && Date.now() - this.lastSeen <= HEARTBEAT_MS;
    if (!profile || (!connected && action !== 'open')) throw new Error('Open the Augur extension and connect it to the desktop service.');
    if (Date.now() < this.updateUntil) throw new Error('The Augur browser extension is updating. Try again when it reconnects.');
    if (action !== 'open' && (!Number.isSafeInteger(tab) || (tab ?? -1) < 0)) throw new Error('Select a tab opened by this job.');
    if ((action === 'open' || action === 'navigate') && (typeof url !== 'string' || url.length > 2048)) throw new Error('Enter a browser URL.');
    const interaction = action === 'press' || action === 'fill';
    if ((interaction || action === 'site_action') && !['write', 'full'].includes(this.job(job)?.tools ?? 'none')) {
      throw new Error('This job can read pages. Interacting with controls requires write tools.');
    }
    if (interaction) {
      if (typeof control !== 'string' || !/^[a-f0-9-]{36}$/.test(control)) throw new Error('Read the page to get a control ID.');
      if (action === 'fill' && (typeof text !== 'string' || text.length > 2_000)) throw new Error('Enter up to 2,000 characters.');
    }
    if (action === 'site_action' && (!validSiteActionId(name) || (JSON.stringify(args) ?? '').length > 8_000)) {
      throw new Error(SITE_ACTION_UNAVAILABLE);
    }
    if (this.pending.size >= 64 || [...this.pending.values()].some(p => p.operation.job === job)) throw new Error('A browser action is already in progress. Try again after it finishes.');
    this.enrolled.add(job);
    const operation = { id: randomUUID(), job, action, tab, url, ...(interaction ? { control } : {}), ...(action === 'fill' ? { text } : {}),
      ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim().slice(0, 240) } : {}) };
    return new Promise((resolve, reject) => {
      const intent = action === 'site_action' && name ? { name, input: args, cancel: new AbortController() } : undefined;
      const timer = setTimeout(() => settle('The browser action timed out. Check the Augur extension for pending site access.'), action === 'site_action' ? 120_000 : 90_000);
      const reconnect = connected ? undefined : setTimeout(() => {
        if (!this.pending.get(operation.id)?.dispatched) settle('Open the Augur extension and connect it to the desktop service.');
      }, HEARTBEAT_MS);
      const settle = (error: string | null, value?: unknown) => {
        clearTimeout(timer);
        clearTimeout(reconnect);
        this.pending.delete(operation.id);
        if (error) {
          intent?.cancel.abort();
          reject(new Error(error));
        }
        else resolve(value);
      };
      this.pending.set(operation.id, { operation, profile, dispatched: false, settle,
        ...(intent ? { siteAction: intent } : {}) });
    });
  }

  async prepareSiteAction(input: unknown): Promise<SiteActionPreview> {
    const { id, origin } = (input ?? {}) as { id?: string; origin?: string };
    this.claim(input);
    const pending = this.pending.get(id!);
    const action = pending?.siteAction;
    const definition = this.siteActions.find(adapter => adapter.id === action?.name && adapter.origin === origin);
    if (!pending || !action || !definition || action.preparing || action.prepared) throw new Error(SITE_ACTION_UNAVAILABLE);
    action.preparing = true;
    try {
      const prepared = await prepareBrowserSiteAction(definition, action.input, { origin: definition.origin, profile: pending.profile, tab: pending.operation.tab! });
      this.claim(input);
      action.prepared = { preview: prepared.preview, definition };
      return prepared.preview;
    } catch {
      throw new Error(SITE_ACTION_UNAVAILABLE);
    }
  }

  async executeSiteAction(input: unknown): Promise<{ changed: true } | { command: BrowserSiteCommand } | { review: true }> {
    const { id, origin } = (input ?? {}) as { id?: string; origin?: string };
    this.claim(input);
    const pending = this.pending.get(id!);
    const action = pending?.siteAction;
    if (!pending || !action?.prepared || action.prepared.definition.origin !== origin || action.started) throw new Error('This browser action is no longer pending.');
    action.started = true;
    const { definition, preview } = action.prepared;
    const deadline = Date.now() + 20_000;
    let verified;
    try {
      verified = await prepareBrowserSiteAction(definition, action.input, { origin: definition.origin, profile: pending.profile, tab: pending.operation.tab! });
      if (Date.now() >= deadline || JSON.stringify(verified.preview) !== JSON.stringify(preview)) return { review: true };
      this.claim(input);
    } catch {
      return { review: true };
    }
    try {
      const command = await verified.execute(action.cancel.signal);
      this.claim(input);
      return command ? { command: browserSiteCommand(command, preview.kind, definition.origin) } : { changed: true };
    } catch {
      throw new Error("Augur may have already carried out this action on the site. If it spends money or tokens, the amount is reserved against your limit. Check the site's history before approving a second attempt.");
    }
  }

  private context(id: string): BrowserJobContext | undefined {
    const job = this.job(id);
    if (!job) return undefined;
    const root = job.rootJobId && job.rootJobId !== id ? this.job(job.rootJobId) : job;
    const owner = root ?? job;
    const ownerVisible = root && (owner.dataTier === 'public' || owner.dataTier === 'internal');
    const stamp = owner.ledger?.stamp;
    const parent = job.parentJobId ? this.job(job.parentJobId) : null;
    const parentName = parent && (parent.dataTier === 'public' || parent.dataTier === 'internal') ? parent.ledger?.name : undefined;
    return {
      name: job.ledger?.name,
      summary: job.ledger?.summary,
      ...(ownerVisible ? {
        chat: stamp?.sessionTitle || this.titleOf(stamp?.sessionId ?? owner.caller?.session),
        project: this.projectOf(owner.id) ?? (owner.id === id ? undefined : this.projectOf(id)),
        workspace: owner.cwd?.split(/[\\/]+/).filter(Boolean).at(-1),
      } : {}),
      parent: parentName || job.parentJobId?.slice(0, 6),
      route: job.route,
      schedule: this.schedules.get(id),
    };
  }

  poll(input: unknown): { ended: string[]; action: (Operation & { context?: BrowserJobContext }) | null } {
    const { profile, connection = profile, knownJobs } = (input ?? {}) as BrowserConnection & { knownJobs?: unknown };
    if (typeof profile !== 'string' || !/^[a-f0-9-]{36}$/.test(profile)) throw new Error('The browser profile ID is invalid.');
    if (typeof connection !== 'string' || !/^[a-f0-9-]{36}$/.test(connection)) throw new Error('The browser connection ID is invalid.');
    if (this.profile && this.profile !== profile && Date.now() - this.lastSeen <= HEARTBEAT_MS) throw new Error('Augur is connected to another browser profile.');
    if (this.profile !== profile || this.connection !== connection) {
      this.dropPending(profile);
      this.updateUntil = 0;
    }
    this.profile = profile;
    this.connection = connection;
    this.lastSeen = Date.now();
    const ended = new Set<string>();
    for (const job of [...this.enrolled, ...(Array.isArray(knownJobs) ? knownJobs.slice(0, 64).filter(id => typeof id === 'string' && /^[a-f0-9]{12}$/.test(id)) as string[] : [])]) {
      if (this.running(job)) continue;
      ended.add(job);
      this.enrolled.delete(job);
    }
    for (const pending of this.pending.values()) {
      if (ended.has(pending.operation.job)) pending.settle('The Augur job has ended.');
    }
    const next = [...this.pending.values()].find(p => !p.dispatched);
    if (next) next.dispatched = true;
    return { ended: [...ended], action: next ? { ...next.operation, context: this.context(next.operation.job) } : null };
  }

  reply(input: unknown): void {
    const { id, ok, value } = (input ?? {}) as { id?: string; ok?: boolean; value?: unknown };
    if (!this.matches(input) || typeof id !== 'string') throw new Error('The browser connection changed.');
    const pending = this.pending.get(id);
    if (!pending?.dispatched) return;
    if (!this.running(pending.operation.job)) {
      pending.settle('The Augur job has ended.');
      return;
    }
    if ((JSON.stringify(value) ?? '').length > PUBLICATION_LIMIT) {
      pending.settle('The browser response was too large.');
      return;
    }
    if (ok === true && pending.operation.action === 'read' && value && typeof value === 'object' && 'origin' in value) {
      const actions = this.siteActions.filter(action => action.origin === value.origin).map(({ id, kind }) => ({ id, kind }));
      pending.settle(null, actions.length ? { ...value, siteActions: actions } : value);
    } else pending.settle(ok === true ? null : typeof value === 'string' ? value.slice(0, 500) : 'The browser action failed.', value);
  }

  claim(input: unknown): void {
    const { id } = (input ?? {}) as { id?: string };
    const pending = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (!this.matches(input) || !pending?.dispatched || !this.running(pending.operation.job)) {
      throw new Error('This browser action is no longer pending.');
    }
  }

  reserveUpdate(input: unknown): boolean {
    if (!this.matches(input) || this.pending.size || [...this.enrolled].some(id => this.running(id))) return false;
    this.updateUntil = Date.now() + HEARTBEAT_MS;
    return true;
  }

  disconnect(input: unknown): void {
    if (!this.matches(input)) return;
    this.dropPending(this.profile);
    this.connection = null;
    this.lastSeen = 0;
    this.updateUntil = 0;
  }

  private matches(input: unknown): boolean {
    const { profile, connection = profile } = (input ?? {}) as BrowserConnection;
    return !!this.connection && profile === this.profile && connection === this.connection;
  }

  private dropPending(reconnectingProfile: string | null): void {
    for (const pending of this.pending.values()) {
      if (!pending.dispatched && pending.operation.action === 'open' && reconnectingProfile === pending.profile) continue;
      pending.settle(pending.dispatched ? 'The browser connection ended. Check the outcome before retrying.' : 'The browser connection ended before the action started.');
    }
  }
}
