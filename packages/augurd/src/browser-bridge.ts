import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { JobRecord } from '@augur/dispatch-protocol';

const ACTIONS = ['open', 'navigate', 'read', 'close', 'press', 'fill'] as const;
type Action = typeof ACTIONS[number];
interface Operation { id: string; job: string; action: Action; tab?: number; url?: string; control?: string; text?: string }
interface Pending {
  operation: Operation;
  dispatched: boolean;
  settle: (error: string | null, value?: unknown) => void;
}

const PUBLICATION_LIMIT = 128 * 1024;
const HEARTBEAT_MS = 8_000;

/** In-memory queue. A disconnected action is never automatically replayed. */
export class BrowserBridge {
  private profile: string | null = null;
  private lastSeen = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly enrolled = new Set<string>();

  constructor(private readonly secret: string, private readonly job: (id: string) => JobRecord | null) {}

  grant(id: string): string {
    return createHmac('sha256', this.secret).update('browser-job:').update(id).digest('hex');
  }

  private running(id: string): boolean {
    const job = this.job(id);
    return job?.state === 'running' && job.tools !== 'none' && (job.dataTier === 'public' || job.dataTier === 'internal');
  }

  call(token: string, input: unknown): Promise<unknown> {
    const { job, action, tab, url, control, text } = (input ?? {}) as Partial<Operation>;
    if (typeof job !== 'string' || !/^[a-f0-9]{12}$/.test(job) || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(this.grant(job), 'hex')) || !this.running(job)) {
      throw new Error('Browser permission is unavailable for this job.');
    }
    if (!this.profile || Date.now() - this.lastSeen > HEARTBEAT_MS) throw new Error('Open the Augur extension and connect it to the desktop service.');
    if (!action || !ACTIONS.includes(action)) throw new Error('Unsupported browser action.');
    if (action !== 'open' && (!Number.isSafeInteger(tab) || (tab ?? -1) < 0)) throw new Error('Select a tab opened by this job.');
    if ((action === 'open' || action === 'navigate') && (typeof url !== 'string' || url.length > 2048)) throw new Error('Enter a browser URL.');
    const interaction = action === 'press' || action === 'fill';
    if (interaction) {
      if (!['write', 'full'].includes(this.job(job)?.tools ?? 'none')) throw new Error('This job can read pages. Interacting with controls requires write tools.');
      if (typeof control !== 'string' || !/^[a-f0-9-]{36}$/.test(control)) throw new Error('Read the page to get a control ID.');
      if (action === 'fill' && (typeof text !== 'string' || text.length > 2_000)) throw new Error('Enter up to 2,000 characters.');
    }
    if (this.pending.size >= 64 || [...this.pending.values()].some(p => p.operation.job === job)) throw new Error('A browser action is already in progress. Try again after it finishes.');
    this.enrolled.add(job);
    const operation = { id: randomUUID(), job, action, tab, url, ...(interaction ? { control } : {}), ...(action === 'fill' ? { text } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle('The browser action timed out. Check the Augur extension for pending site access.'), 90_000);
      const settle = (error: string | null, value?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(operation.id);
        if (error) reject(new Error(error));
        else resolve(value);
      };
      this.pending.set(operation.id, { operation, dispatched: false, settle });
    });
  }

  poll(input: unknown): { ended: string[]; action: Operation | null } {
    const { profile, knownJobs } = (input ?? {}) as { profile?: unknown; knownJobs?: unknown };
    if (typeof profile !== 'string' || !/^[a-f0-9-]{36}$/.test(profile)) throw new Error('The browser profile ID is invalid.');
    if (this.profile && this.profile !== profile && Date.now() - this.lastSeen <= HEARTBEAT_MS) throw new Error('Augur is connected to another browser profile.');
    if (this.profile && this.profile !== profile) {
      for (const pending of this.pending.values()) pending.settle('Augur switched browser profiles. Check the result before retrying.');
    }
    this.profile = profile;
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
    return { ended: [...ended], action: next?.operation ?? null };
  }

  reply(input: unknown): void {
    const { profile, id, ok, value } = (input ?? {}) as { profile?: string; id?: string; ok?: boolean; value?: unknown };
    if (profile !== this.profile || typeof id !== 'string') throw new Error('The browser connection changed.');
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
    pending.settle(ok === true ? null : typeof value === 'string' ? value.slice(0, 500) : 'The browser action failed.', value);
  }

  claim(input: unknown): void {
    const { profile, id } = (input ?? {}) as { profile?: string; id?: string };
    const pending = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (profile !== this.profile || !pending?.dispatched || !this.running(pending.operation.job)) {
      throw new Error('This browser action is no longer pending.');
    }
  }
}
