import Sortable from 'sortablejs';
import { esc, ICON } from './util';
import { NODE_TEXT, nodeAddReason, nodeCanRestore, copyMix, initialNodeState, nodeCatalog, stepActivity, suggestedThree, type NodeState } from '@augur/view-model';
import { registerNodeView, type NodeModel } from './views/node-view';
import { ACTIVITY_LABELS, DATA_TIER_LABELS, WEIGHT_LABELS, addModels, applyEdit, batchPolicyChanges, emptyEditState, emptyPolicy, mergePolicy, policyDigest, setField, setFieldMany, setModelStatus, undoChange, type AppConfig, type DataTier, type EditState, type ModelCatalog, type ModelEntry, type ProviderPlugin, type Shell, type Snapshot, feedFor, feedFromUsage, type AlertKind, type Outlet, type PushStatus, type ClaudeStatus } from '@augur/core';
import * as core from './core';
import type { HistoryRow } from './core';
import { renderDashboard, tightest, type DashboardModel } from './views/dashboard';
import { BULK_FIELDS, RULES_TEXT, type AwaitingItem, dialEndChoices, heldRows, localPage, parseCustom, parsePercents, pauseResets, pauseValue, planDialBack, previewBulk, validModelId, type BulkPreview, type DialBackPlan } from '@augur/view-model';
import { COMPUTER_TEXT } from '@augur/view-model';
import { renderPair } from './views/pair';
import { CUSTOM_EXAMPLE, PUSH_TEXT, WEB_SESSION_TEXT, renderSettings, type LoginUi, type SettingsModel } from './views/settings';
import { addUnfound, applyDetection, fillRank, goStep, initialView, loadProfile, moveRank, noteAdded, openSetup, providerHasWindow, refreshPlan, renderSetup, runApply, selectStack, setConfirmed, setHold, setListAnswer, setPayAmount, setPayNone, setStrength, shiftStep, toggleListModel, togglePayProvider, useStrongFor, modelsOf, type SetupModel, type SetupTrack } from './views/setup';
import { renderRules, type RulesFilter, type RulesModel } from './views/rules';
import { renderJobs, type JobsModel } from './views/jobs';
import { renderRoutes, type RoutesModel } from './views/routes';
import { planHtml } from './views/add-provider';
import { renderBalance, type BalanceModel } from './views/balance';
import { renderLocal } from './views/local';
import { renderService, type ConfigLine, type ServiceModel } from './views/service';
import { DESTINATIONS, renderStrip } from './views/strip';
import { pendingCount } from './views/rules';
import type { ShareView } from './views/share';
import { PROVIDER_FORM_TEXT, ROUTES_PATH, applyProvider, checkDraft, draftOf, emptyDraft, emptyProviderForm, parseRoutesText, planOfForm, writeRoute, type ProviderFormState, type SetupCurrent } from '@augur/view-model';
import { LedgerModel, jobsCards, ledgerJobsSnapshot, ledgerDuration, type LedgerTransport } from '@augur/view-model';
import { ledgerTerminal, routeSecretName } from '@augur/dispatch-protocol';
import type { GatewayAdminCommand, GatewayAdminResult, JobRecord, LedgerAlertSettings, LedgerDeliveryState, Methods, UsageSnapshot } from '@augur/dispatch-protocol';
import { renderTrayIcon, trayPulseDelay, trayPulsePhase, trayTooltip } from './trayicon';
import qrcode from 'qrcode-generator';
import { attachPullToRefresh } from './pull-refresh';
import { isApprovalLevel, webAddress, acceptPairing, applySharedConfig, askDesktop, mergeSynced, pageOrigin, parsePairing, isNewerSnapshot, pullPhoneState, pullRules, pullSnapshot, pushPhoneState, pushRules, type PhoneState, FeedKeeper, type Raise, tooltip } from '@augur/core';
import { acceptPairingFromUrl, pairingQuestion, replacesPairing } from './pairing';
import { connectEngine } from './engine-link';
import type { EngineApi, EngineKey, EngineState, UpdateState, AlertFeed } from '@augur/core';
import { scanQr } from './scan';
import { relayUrl, setRelayUrl } from './shells/browser';

type SyncConfig = NonNullable<AppConfig['sync']>;

const ONE_COL = 400;
const TWO_COL = 780;
const THREE_COL = 1120;
/** The step list, the form and the summary do not fit the usage view's two-column width. */
const SETUP_W = 1000;

// After the phone asks for new numbers, it checks for the desktop's upload this often, for this long.
const DESKTOP_POLL_MS = 15_000;
const DESKTOP_WAIT_MS = 4 * 60_000;
// Matches the shortest refresh interval a provider can have.
const TICK_MS = 15_000;
/** Dismissals on the phone wait this long before they upload, so several in a row go up together. After the relay refuses an upload, the phone tries again a minute later. */
const PHONE_WRITE_DELAY_MS = 3000;
const PHONE_RETRY_MS = 61_000;
const PULL_MS = 5 * 60_000;
// Rules are compared with the paired device's at most once a minute, and a local edit starts a comparison a few seconds after it.
const RULES_SYNC_MS = 60_000;
const RULES_EDIT_DELAY_MS = 4_000;

export type { UpdateState } from '@augur/core';

type ModelEntryStatus = ModelEntry['status'];

export class App {
  private config!: AppConfig;
  private snapshot: Snapshot | null = null;
  private ruleDestinations: RulesModel['destinations'] = null;
  private history: HistoryRow[] = [];
  private alertState: Record<string, unknown> = {};
  private view: 'dashboard' | 'settings' | 'rules' | 'jobs' | 'routes' | 'balance' | 'local' | 'service' | 'setup' | 'pair' = 'dashboard';
  private firstRun = false;
  private setup: SetupModel | null = null;
  /** Enabled flags from the detection that ran before the interview opened. Skip restores these and writes no interview edits. */
  private baselineEnabled: Map<string, boolean> | null = null;
  private busy = false;
  private expanded: string | null = null;
  private attentionOnly = false;
  private draggingCards = false;
  private share: ShareView = { state: 'disconnected', canCheck: false };
  private shareLoading = false;
  private shareRevision = 0;
  private shareRequests = new Map<string, 'pending' | 'approved' | 'denied'>();
  private shareSending = new Set<string>();
  private loginInvoker = '';
  private twoColumns = false;
  private secrets = new Set<string>();
  private autostart: boolean | null = null;
  private failedRefresh = new Set<string>();
  /** When the snapshot the phone last pulled was made on the desktop. */
  private desktopAt: string | null = null;
  private desktopWait: 'waiting' | 'timeout' | null = null;
  private update: UpdateState = { version: null, status: 'idle', available: null, changes: null };
  private openProvider: string | null = null;
  private customDraft = '[]';
  private customError = '';
  private savedFlash: string | null = null;
  private webSessionNotice: string | null = null;
  /** Set while the last policy.json write failed. Agents keep enforcing the older file until a write succeeds. */
  private policyError: string | null = null;
  private jobs: JobsModel = { ledger: new LedgerModel('', () => this.drawJobs()), service: null, serviceNote: '', busy: false };
  private jobAlertSettings: (LedgerAlertSettings & { stallMinutes: number }) | null = null;
  private jobAlertError = '';
  private pendingJobNotification = false;
  private jobDelivery: LedgerDeliveryState[] = [];
  private jobsTimer: ReturnType<typeof setInterval> | undefined;
  private jobsPollTimer: ReturnType<typeof setInterval> | undefined;
  private stances: Record<string, string> = {};
  private gates: Array<{ provider: string; state: 'open' | 'closed'; gap: number | null; close: number; labels: string[] }> = [];
  private awaiting: AwaitingItem[] = [];
  private awaitingNote = '';
  private balancePage: BalanceModel = { report: null, error: '' };
  /** The machine open on the Local page, and the recent jobs a gateway served. */
  private localSel: string | null = null;
  private localJobs: JobRecord[] | null = null;
  private servicePage: ServiceModel = { lines: null, service: null, runJobs: false, agentApproval: 'risky', note: '', error: '', busy: false, unavailable: '' };
  private restartFeedback: Pick<ServiceModel, 'note' | 'error'> | null = null;
  private routesPage: RoutesModel = { file: null, error: '', health: null, sel: null, draft: null, formError: '', note: '', models: [], confirmDelete: false, busy: false, canTest: false, testing: false, testNote: '', keyStored: null, keyNote: '', add: null, canAdd: false };
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastRun = 0;
  private sortables: Sortable[] = [];
  private sortableHosts: HTMLElement[] = [];
  private systemDark = matchMedia('(prefers-color-scheme: dark)');
  private reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  private trayPulseTimer: ReturnType<typeof setTimeout> | undefined;
  private trayPulseStart: number | undefined;
  private trayRevision = 0;
  private pairQr: string | null = null;
  private pairUrl: string | null = null;
  private justPaired = false;
  private scanError = '';
  private hotkeyError = '';
  private chatUrlError = '';
  private catalog: ModelCatalog = {};
  private listing = new Set<string>();
  private nodeState = initialNodeState();
  private rulesMode: 'list' | 'node' = 'list';
  private nodeNote = '';
  private nodeSel: RulesModel['sel'] = null;
  private keyTests: Record<string, boolean | undefined> = {};
  /** Counts key changes per provider, so a test that finishes after its key changed is dropped. */
  private keyEpoch: Record<string, number> = {};
  private rules: { sel: RulesModel['sel']; query: string; filter: RulesFilter; open: Set<string>; picked: Set<string>; showHistory: boolean; addError: string; note: string; bulkTier: string; bulkField: string; bulkValue: string; preview: BulkPreview | null; dialOpen: boolean; dialEnd: string; dialCustom: string; dialPlan: DialBackPlan | null; dialError: string; pauseMode: 'off' | 'weights'; pauseWeights: Record<string, string> } =
    { sel: null, query: '', filter: 'all', open: new Set(), picked: new Set(), showHistory: false, addError: '', note: '', bulkTier: '', bulkField: 'cost', bulkValue: '', preview: null, dialOpen: false, dialEnd: '', dialCustom: '', dialPlan: null, dialError: '', pauseMode: 'off', pauseWeights: {} };

  private get sync(): SyncConfig | null {
    return this.config.sync ?? null;
  }
  private set sync(v: SyncConfig | null) {
    this.config.sync = v;
  }
  private relay(): string {
    return this.shell.kind === 'pwa' ? relayUrl() : (this.sync?.relay?.trim() ?? '');
  }
  private pwaUrl(): string {
    const saved = this.sync?.pwaUrl?.trim() ?? '';
    if (saved) return saved;
    return this.shell.kind === 'pwa' ? location.origin : '';
  }

  constructor(private shell: Shell, private root: HTMLElement, private tip: HTMLElement) {}

  // A render measures the page before late data or an opened 7-day chart can make it taller, so the popup resizes whenever the content height changes.
  private resizeWatch = new ResizeObserver(() => { void this.sizePopup(); });
  // The desktop title strip, which carries the pin. It sits outside the root so page renders leave it alone.
  private strip: HTMLElement | null = null;
  private stripHtml = '';
  // Says the background service cannot be reached, above the page, until the link is back.
  private linkNote: HTMLElement | null = null;
  private pinned = false;
  // The alert feed. The desktop keeps it, and a paired phone shows the copy the desktop last synced.
  private keeper!: FeedKeeper;
  private alertsOpen = false;
  /** What the phone has dismissed and where it wants push, kept on its relay channel for the desktop to read. */
  private phoneState: PhoneState = { acks: [], push: null };
  private phoneWrite: ReturnType<typeof setTimeout> | undefined;
  /** On the phone, the desktop's public push key from the last sync and where push stands in this browser. */
  private pushKey: string | null = null;
  private pushStatus: PushStatus | null = null;
  private pushError = '';
  /** Desktop: where the Claude Code mod and the Claude Desktop MCP entry stand, and the last install error. */
  private claude: ClaudeStatus | null = null;
  private claudeError = '';
  /** Desktop: the engine that does the work. The panel shows its state and sends it commands. */
  private engine: EngineApi | null = null;
  /** Desktop: the alert feed as the engine last reported it. */
  private feed: AlertFeed | null = null;
  /** Saves of this panel's own still on their way to the engine. Their echo needs no redraw. */
  private ownSaves = 0;
  private renderQueued = false;
  /** Engine-backed: where each provider's login comes from, and the sign-in Augur has started and is waiting on. */
  private signIns: Record<string, 'own' | 'cli' | null> = {};
  private login: (LoginUi & { id: string }) | null = null;
  private loginTimer: ReturnType<typeof setInterval> | undefined;
  private loginEnds = 0;

  private pluginMap(): Map<string, ProviderPlugin> {
    return new Map(core.plugins(this.config).map((p) => [p.id, p]));
  }

  async start(): Promise<void> {
    document.body.classList.add(this.shell.kind);
    if (this.shell.served) document.body.classList.add('served');
    if (this.shell.kind === 'desktop') {
      this.engine = await connectEngine(this.shell, (message) => this.setLinkDown(message));
      this.takeState(Object.keys(this.engine.state) as EngineKey[]);
      this.engine.onChange((keys) => this.onEngine(keys));
      await this.loadSignIns();
    } else {
      // Asks the browser to keep this app's data, so a pairing is not cleared when the phone is short on space.
      void navigator.storage?.persist?.().catch(() => undefined);
      const saved = await this.shell.loadConfig();
      this.config = core.migrateConfig(saved ?? core.defaultConfig());
      this.syncProviderList();
      this.firstRun = !saved;
      const link = await acceptPairingFromUrl(this.shell, this.sync);
      if (link) await this.pairWith(link, false);
      [this.snapshot, this.history, this.alertState] = await Promise.all([
        this.shell.loadSnapshot(), this.shell.loadHistory() as Promise<HistoryRow[]>, this.shell.loadAlertState(),
      ]);
      this.catalog = (await this.shell.loadModelCatalog?.().catch(() => null)) ?? {};
      this.keeper = new FeedKeeper(this.shell, () => this.config, () => pageOrigin(this.pwaUrl()));
      await this.keeper.load();
      if (this.sync?.channel) {
        this.phoneState = (await pullPhoneState(this.shell.host, this.sync, true).catch(() => null)) ?? this.phoneState;
        this.pushStatus = (await this.shell.pushStatus?.().catch(() => null)) ?? null;
      }
      await this.refreshSecrets();
      if (this.firstRun) await this.preselectDetected();
    }
    this.customDraft = JSON.stringify(this.config.custom ?? [], null, 2);
    await this.refreshAutostart();
    await this.applyHotkey();
    if (this.shell.kind === 'desktop' && this.shell.setPopupPinned) this.pinned = (await this.shell.popupPinned?.().catch(() => false)) ?? false;
    this.ensureStrip();
    // An automatic install waits for the panel to close, so it never restarts the app under the pointer.
    if (this.shell.installUpdate) document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void this.autoInstall(); });

    const first = initialView(this.firstRun, this.shell.kind);
    if (first === 'setup') await this.openInterview(true);
    else if (first === 'pair') this.view = 'pair';
    this.applyTheme();
    this.systemDark.addEventListener('change', () => { this.applyTheme(); void this.render(); void this.updateTray(); });
    if (this.shell.setTray) this.reducedMotion.addEventListener('change', () => void this.updateTray());
    this.wireEvents();
    if (this.shell.kind === 'pwa') attachPullToRefresh(() => this.pullRefresh());
    this.shell.on('refresh-requested', () => void this.refresh(true));
    this.shell.on('web-session-ready', () => {
      this.webSessionNotice = null;
      void this.engine?.refreshSignIns();
      if (this.view === 'dashboard' || this.view === 'settings' || this.view === 'setup') void this.render();
    });
    this.shell.on('web-session-interrupted', (event) => {
      if (!event) return;
      this.webSessionNotice = `${event.site}: ${event.reopened ? WEB_SESSION_TEXT.reopened : WEB_SESSION_TEXT.closed}`;
      if (this.view === 'dashboard' || this.view === 'settings' || this.view === 'setup') void this.render();
    });
    this.shell.on('settings-requested', () => { if (this.firstRun) { if (this.view !== 'setup') void this.openInterview(true); else void this.render(); return; } this.view = 'settings'; void this.render(); });
    if (this.shell.kind === 'desktop') this.resizeWatch.observe(this.root);
    this.shell.on('popup-shown', () => this.onPopupShown());
    setInterval(() => {
      if (this.view === 'dashboard' && document.visibilityState === 'visible') { void this.render(); void this.loadShare(); }
    }, 30000);
    const sessionLink = new URLSearchParams(location.search);
    const sessionId = sessionLink.get('session') ?? '';
    if (sessionId) { this.jobs.ledger.session = sessionId; this.jobs.ledger.setScope('session'); }
    this.shell.onJobNotification?.(id => { void this.openJobNotification(id); });
    if (sessionId || sessionLink.has('job')) await this.enterJobs(sessionLink.get('job') ?? undefined);
    await this.loadJobAlertSettings();
    await this.loadGateStatus();
    await this.render();
    if (this.view === 'dashboard') void this.loadShare();
    await this.updateTray();
    if (!this.firstRun && !this.engine) { this.schedule(); void this.refresh(); }
    // A panel pinned at the last exit comes back where it was, whatever Open at launch says.
    if (this.shell.kind === 'desktop' && !this.firstRun && (this.config.openOnLaunch !== false || this.pinned)) void this.shell.showPopup?.();
  }

  /** Copies the parts of the engine's state that changed. The panel edits its own copy of the config and sends the whole of it back to save. */
  private takeState(keys: EngineKey[]): void {
    const st = this.engine!.state as EngineState;
    for (const k of keys) {
      const v = structuredClone(st[k]);
      switch (k) {
        case 'config': this.config = v as AppConfig; break;
        case 'snapshot': this.snapshot = v as Snapshot | null; break;
        case 'history': this.history = v as HistoryRow[]; break;
        case 'feed': this.feed = v as AlertFeed; break;
        case 'catalog': this.catalog = v as ModelCatalog; break;
        case 'listing': this.listing = new Set(v as string[]); break;
        case 'editState': this.editState = v as EditState; break;
        case 'policyError': this.policyError = v as string | null; break;
        case 'busy': this.busy = v as boolean; document.body.classList.toggle('busy', this.busy); break;
        case 'secrets': this.secrets = new Set(v as string[]); break;
        case 'claude': this.claude = v as ClaudeStatus | null; break;
        case 'claudeError': this.claudeError = v as string; break;
        case 'update': this.update = v as UpdateState; break;
        case 'firstRun': this.firstRun = v as boolean; break;
      }
    }
  }

  private onEngine(keys: EngineKey[]): void {
    const own = this.ownSaves > 0 && keys.every((k) => k === 'config' || k === 'policyError' || k === 'secrets');
    this.takeState(keys);
    if (keys.includes('config')) this.applyTheme();
    if (!own && this.setup && (keys.includes('config') || keys.includes('secrets') || keys.includes('snapshot'))) this.syncSetupFromConfig();
    if (keys.includes('feed')) this.drawStrip();
    if (keys.includes('snapshot')) void this.loadSignIns();
    if (keys.includes('snapshot') || keys.includes('config') || keys.includes('update')) void this.updateTray();
    if (keys.includes('update') && this.update.status === 'available') void this.autoInstall();
    // A save of this panel's own comes back as a config change; the page already shows it.
    if (own) return;
    this.renderSoon();
  }

  /** Several engine changes in a row draw once. */
  private renderSoon(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    queueMicrotask(() => { this.renderQueued = false; void this.render(); });
  }

  /** Keeps one ProviderConfig per known plugin, preserving the user's order. */
  private syncProviderList(): void {
    const known = new Set(core.plugins(this.config).map((p) => p.id));
    this.config.providers = this.config.providers.filter((p) => known.has(p.id));
    for (const id of known) {
      if (!this.config.providers.some((p) => p.id === id)) this.config.providers.push({ id, enabled: false, settings: {} });
    }
  }

  private async preselectDetected(): Promise<void> {
    const map = this.pluginMap();
    await Promise.all(this.config.providers.map(async (pc) => {
      const p = map.get(pc.id);
      if (!p) return;
      if (this.shell.kind === 'pwa' && p.needsLocalLogin) { pc.enabled = false; return; }
      // Key-based providers start off until a key is saved; signed-in CLIs are found automatically.
      pc.enabled = p.needsLocalLogin ? await core.detect(p, this.shell.host) : this.secretsFor(p).every((n) => this.secrets.has(n)) && this.secretsFor(p).length > 0;
    }));
  }

  private secretsFor(p: ProviderPlugin): string[] {
    return p.fields.filter((f) => f.kind === 'secret' && f.required !== false).map((f) => `${p.id}.${f.key}`);
  }

  private async refreshSecrets(): Promise<void> {
    if (this.engine) return;
    const names: string[] = [];
    for (const p of core.plugins(this.config)) for (const f of p.fields) if (f.kind === 'secret') names.push(`${p.id}.${f.key}`);
    const has = await Promise.all(names.map((n) => this.shell.hasSecret(n).catch(() => false)));
    this.secrets = new Set(names.filter((_, i) => has[i]));
  }

  private schedule(): void {
    clearInterval(this.timer);
    // Each provider has its own interval, so the timer only checks once a minute whether one is due.
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  private async tick(): Promise<void> {
    void this.syncRules();
    const due = core.dueProviders(this.runConfig(), this.snapshot).length > 0;
    // A paired phone also pulls the desktop's numbers on its own schedule.
    const pull = this.shell.kind === 'pwa' && !!this.sync?.channel && Date.now() - this.lastRun >= PULL_MS;
    if (due || pull) await this.refresh();
  }

  /**
   * Phone side: the phone cannot read the providers that need a sign-in on the desktop, so a refresh
   * asks the desktop to read them and watches the relay until its new upload arrives.
   */
  private async waitForDesktop(): Promise<void> {
    if (!this.sync?.channel || this.desktopWait === 'waiting') return;
    const before = this.desktopAt;
    const asked = await askDesktop(this.sync).catch(() => null);
    if (asked == null) return;
    this.desktopWait = 'waiting';
    await this.render();
    const deadline = Date.now() + DESKTOP_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, DESKTOP_POLL_MS));
      await this.refresh();
      if (this.desktopAt !== before) { this.desktopWait = null; await this.render(); return; }
    }
    this.desktopWait = 'timeout';
    await this.render();
  }

  /**
   * The phone reads a provider itself only when it can: never a command-line login, and a key-based
   * provider only once its key is saved on the phone. The paired desktop supplies the rest.
   */
  private runConfig(): AppConfig {
    if (this.shell.kind !== 'pwa') return this.config;
    const map = this.pluginMap();
    const canRead = (id: string) => {
      const p = map.get(id);
      if (!p || p.needsLocalLogin) return false;
      if (!this.sync?.channel) return true;
      return this.phoneCanRead(p) && this.secretsFor(p).every((n) => this.secrets.has(n));
    };
    return { ...this.config, providers: this.config.providers.map((p) => ({ ...p, enabled: p.enabled && canRead(p.id) })) };
  }

  /** force refreshes every provider now, or only those listed in `only`; otherwise each waits out its own interval. */
  async refresh(force = false, only?: string[]): Promise<void> {
    if (this.engine) { await this.engine.refresh(force, only); await this.loadGateStatus(); return; }
    if (this.busy) return;
    this.busy = true;
    document.body.classList.add('busy');
    try {
      this.lastRun = Date.now();
      const full = this.runConfig();
      const runConfig = only ? { ...full, providers: full.providers.map((p) => ({ ...p, enabled: p.enabled && only.includes(p.id) })) } : full;
      const previous = this.snapshot;
      const got = await core.collect(this.shell.host, runConfig, previous, force);
      this.snapshot = only ? { ...got, providers: { ...this.snapshot?.providers, ...got.providers } } : got;
      this.history = core.appendHistory(this.history, this.snapshot);
      if (this.sync?.channel) {
        await this.pullFromDesktop(full, previous);
        const fromDesktop = this.config.providers.some((p) => p.enabled && !full.providers.find((r) => r.id === p.id)?.enabled);
        if (force && fromDesktop) void this.waitForDesktop();
      }
      const { alerts, firedState } = core.evaluateAlerts(this.snapshot, this.history, this.config, this.alertState);
      this.alertState = firedState;
      const raisedAt = new Date();
      await this.raise(alerts.map((a) => { const { raisedAt: _at, outlets: _outlets, ...item } = feedFromUsage(a.usage, a.title, raisedAt, []); return item; }));
      await this.alertFailedRefreshes();
      await Promise.all([
        this.shell.saveSnapshot(this.snapshot), this.shell.saveHistory(this.history), this.shell.saveAlertState(this.alertState),
      ]);
    } finally {
      this.busy = false;
      document.body.classList.remove('busy');
    }
    await this.loadGateStatus();
    await this.render();
    await this.updateTray();
  }

  private async applyHotkey(): Promise<void> {
    if (!this.shell.setHotkey) return;
    this.hotkeyError = '';
    await this.shell.setHotkey(this.config.hotkey ?? null).catch(() => { this.hotkeyError = "Augur could not use that shortcut. Your system or another app may already use it, so try a different one."; });
  }

  /** Pairing replaces the setup screen: the phone takes its providers, settings and keys from the desktop. */
  private async pairWith(link: { relay: string; channel: string }, refreshNow = true): Promise<void> {
    this.sync = { relay: link.relay, channel: link.channel, pwaUrl: location.origin + location.pathname };
    if (!relayUrl('')) setRelayUrl(link.relay);
    this.justPaired = true;
    this.scanError = '';
    if (this.firstRun) { this.firstRun = false; this.view = 'dashboard'; }
    await this.shell.saveConfig(this.config);
    if (refreshNow) { this.schedule(); await this.refresh(true); }
  }

  /** Whether the phone can produce a provider's full reading from an API key alone. */
  private phoneCanRead(p: ProviderPlugin): boolean {
    return !p.needsLocalLogin && !p.fields.some((f) => f.kind === 'signin');
  }

  /** Saves keys the desktop sent that the phone does not have yet, or has an older copy of. */
  private async storeSyncedSecrets(secrets: Record<string, string> | undefined): Promise<void> {
    if (!secrets) return;
    const known = new Set(core.plugins(this.config).flatMap((p) => p.fields.filter((f) => f.kind === 'secret').map((f) => `${p.id}.${f.key}`)));
    let changed = false;
    for (const [name, value] of Object.entries(secrets)) {
      if (!known.has(name) || typeof value !== 'string' || !value) continue;
      const mine = await this.shell.host.secret(name).catch(() => null);
      if (mine !== value) { await this.shell.setSecret(name, value); changed = true; }
    }
    if (changed) await this.refreshSecrets();
  }

  private async pullFromDesktop(runConfig: AppConfig, previous: Snapshot | null): Promise<void> {
    const pairing = this.sync!;
    const pulled = await pullSnapshot(this.shell.host, pairing).catch(() => null);
    if (!this.snapshot || this.sync !== pairing) return;
    // A relay can serve an old box again. Applying it would roll the desktop's reading, history and keys back, so only a newer snapshot goes in.
    if (!pulled || !isNewerSnapshot(pairing.seenAt, pulled.snapshot.generatedAt)) {
      if (pairing.seenAt && previous && !this.justPaired) {
        for (const [id, reading] of Object.entries(previous.providers)) {
          if (reading.notes?.fromDesktop === true && !this.snapshot.providers[id]) this.snapshot.providers[id] = reading;
        }
      }
      return;
    }
    this.sync = { ...this.sync!, seenAt: pulled.snapshot.generatedAt };
    if (this.desktopAt !== pulled.snapshot.generatedAt && this.desktopWait === 'timeout') this.desktopWait = null;
    this.desktopAt = pulled.snapshot.generatedAt;
    await this.storeSyncedSecrets(pulled.secrets);
    if (pulled.pushKey) this.pushKey = pulled.pushKey;
    if (pulled.alerts) {
      const gone = new Set(this.phoneState.acks);
      this.keeper.feed = { schema: 1, generatedAt: pulled.snapshot.generatedAt, alerts: pulled.alerts.filter((a) => !gone.has(a.id)) };
      await this.keeper.save();
      this.drawStrip();
    }
    const own = new Set(runConfig.providers.filter((p) => p.enabled).map((p) => p.id));
    this.snapshot = mergeSynced(this.snapshot, pulled.snapshot, own);
    const synced = Object.keys(pulled.snapshot.providers).filter((id) => !own.has(id));
    const mine = new Map(this.history.map((r) => [r.t, r]));
    for (const row of pulled.history) {
      const r = mine.get(row.t) ?? { t: row.t };
      for (const id of synced) if (row[id]) (r as Record<string, unknown>)[id] = row[id];
      mine.set(row.t, r as HistoryRow);
    }
    this.history = [...mine.values()].sort((a, b) => a.t.localeCompare(b.t));
    if (!this.justPaired) await this.shell.saveConfig(this.config);
    if (this.justPaired) {
      if (pulled.config) {
        this.config = applySharedConfig(this.config, pulled.config);
        this.syncProviderList();
        this.customDraft = JSON.stringify(this.config.custom ?? [], null, 2);
        this.applyTheme();
      } else {
        for (const id of synced) { const pc = this.config.providers.find((p) => p.id === id); if (pc) pc.enabled = true; }
      }
      this.justPaired = false;
      await this.shell.saveConfig(this.config);
    }
  }

  private isDark(): boolean {
    const t = this.config.layout.theme;
    return t === 'dark' || (t === 'system' && this.systemDark.matches);
  }

  private applyTheme(): void {
    const root = document.documentElement;
    root.dataset.theme = this.isDark() ? 'dark' : 'light';
    root.toggleAttribute('data-sans-headings', this.config.layout.serifHeadings === false);
    root.toggleAttribute('data-no-starfield', this.config.layout.starfield === false);
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColor) themeColor.content = getComputedStyle(root).getPropertyValue('--page').trim();
  }

  private dashboardModel(): DashboardModel {
    return {
      config: this.config, snapshot: this.snapshot, history: this.history, plugins: this.pluginMap(), busy: this.busy,
      twoColumns: this.twoColumns, expanded: this.expanded, dark: this.isDark(), shellKind: this.shell.kind, desktopWait: this.desktopWait, update: this.update,
      canWebSignIn: !!this.shell.openSignIn, paired: !!this.sync?.channel && this.shell.kind === 'pwa',
      attentionOnly: this.attentionOnly, signIn: this.engine ? { status: this.signIns, login: this.login } : null,
      webSessionNotice: this.webSessionNotice, share: this.share, heldCount: heldRows(this.editState).length,
      gates: this.gates, awaiting: this.awaiting, awaitingNote: this.awaitingNote,
    };
  }

  private settingsModel(): SettingsModel {
    return {
      jobAlerts: this.jobAlertSettings, jobAlertError: this.jobAlertError,
      config: this.config, plugins: this.pluginMap(), snapshot: this.snapshot, keyTests: this.keyTests, secrets: this.secrets, shellKind: this.shell.kind,
      autostart: this.autostart, update: this.update, openProvider: this.openProvider, customDraft: this.customDraft, customError: this.customError,
      firstRun: this.firstRun, savedFlash: this.savedFlash, webSessionNotice: this.webSessionNotice, canDispatch: !!(this.shell.dispatch || this.shell.ledgerCall), runJobs: this.config.dispatch?.runJobs === true,
      classifier: this.servicePage.lines?.find((l) => l.key === 'decision.backend')?.value ?? null,
      sync: this.sync, relay: this.relay(), pwaUrl: this.pwaUrl(), pairQr: this.pairQr, pairUrl: this.pairUrl,
      scanError: this.scanError, iosInstallHint: iosInstallHint(), hotkeyError: this.hotkeyError, chatUrlError: this.chatUrlError, canHotkey: !!this.shell.setHotkey,
      claude: this.engine ? { status: this.claude, error: this.claudeError } : null,
      signIn: this.engine ? { status: this.signIns, login: this.login } : null, served: this.shell.served === true,
      platform: this.shell.host.platform, push: this.shell.kind === 'pwa' ? { status: this.pushStatus, error: this.pushError, hasKey: !!this.pushKey } : null,
    };
  }

  private rulesModel(): RulesModel {
    return { config: this.config, destinations: this.ruleDestinations, held: heldRows(this.editState), providers: core.policyProviders(this.config), stances: this.stances, plugins: this.pluginMap(), snapshot: this.snapshot,
      dark: document.documentElement.dataset.theme === 'dark', policyError: this.policyError, mode: this.rulesMode, node: this.nodeState, nodeNote: this.nodeNote, catalog: this.catalog, listing: this.listing, canList: this.shell.kind === 'desktop', ...this.rules, ...(this.rulesMode === 'node' ? { sel: this.nodeSel } : {}) };
  }

  private async render(): Promise<void> {
    this.ensureStrip();
    const usage = this.view === 'dashboard';
    if (usage && this.draggingCards) return;
    const expandedNodeDetails = [...this.root.querySelectorAll<HTMLDetailsElement>('augur-node-view details[open]')].map(detail => detail.dataset.nodeDetails);
    const releaseNotesOpen = this.root.querySelector<HTMLDetailsElement>('#update-release-notes')?.open;
    const active = document.activeElement as HTMLInputElement | null, nodeFocused = !!active?.closest('augur-node-view'), focusId = active?.id, caret = active?.selectionStart ?? null, caretEnd = active?.selectionEnd, caretDirection = active?.selectionDirection;
    if (this.view === 'dashboard') {
      const mode = this.config.layout.columns;
      this.twoColumns = mode === 2;
      this.root.dataset.usageColumns = String(mode);
      this.patchView(this.root, renderDashboard(this.dashboardModel()));
    } else if (this.view === 'jobs') {
      this.twoColumns = this.shell.kind === 'desktop';
      this.patchView(this.root, renderJobs({ ...this.jobs, cancelPending: this.cancellingJobs }));
    } else if (this.view === 'routes') {
      this.twoColumns = this.shell.kind === 'desktop';
      this.root.innerHTML = renderRoutes(this.routesPage);
    } else if (this.view === 'balance') {
      this.twoColumns = false;
      this.root.innerHTML = renderBalance(this.balancePage);
    } else if (this.view === 'local') {
      this.twoColumns = this.shell.kind === 'desktop';
      this.root.innerHTML = renderLocal({ page: localPage(this.snapshot), waiting: this.config.providers.some((p) => p.id === 'cogitator' && p.enabled), sel: this.localSel, canJobs: !!this.shell.dispatch, jobs: this.localJobs });
    } else if (this.view === 'service') {
      this.twoColumns = false;
      this.servicePage.runJobs = this.config.dispatch?.runJobs === true;
      this.root.innerHTML = renderService({ ...this.servicePage, delivery: this.jobDelivery });
    } else if (this.view === 'rules') {
      await this.loadRuleDestinations();
      // The desktop popup opens at its two-column width so the list and the open model's rules sit side by side.
      this.twoColumns = this.shell.kind === 'desktop';
      registerNodeView();
      const model = this.rulesModel(), page = document.createElement('div');
      page.innerHTML = renderRules(model);
      const node = page.querySelector<HTMLElement & { model: NodeModel }>('augur-node-view');
      if (node) node.model = model as NodeModel;
      this.root.replaceChildren(...page.childNodes);
    } else if (this.view === 'pair' && this.firstRun) {
      this.twoColumns = false;
      this.root.innerHTML = renderPair({ scanError: this.scanError, ...iosState() });
    } else if (this.view === 'setup' && this.setup) {
      this.twoColumns = true;
      this.root.innerHTML = renderSetup({ ...this.setup, webSessionNotice: this.webSessionNotice });
    } else {
      this.twoColumns = false;
      this.root.innerHTML = renderSettings(this.settingsModel());
    }
    if (!usage) { delete this.root.dataset.usageColumns; delete this.root.dataset.usageFit; }
    const releaseNotes = this.root.querySelector<HTMLDetailsElement>('#update-release-notes');
    if (releaseNotesOpen && releaseNotes) releaseNotes.open = true;
    for (const key of expandedNodeDetails) { const detail = this.root.querySelector<HTMLDetailsElement>(`augur-node-view [data-node-details="${key}"]`); if (detail) detail.open = true; }
    if (focusId) {
      const el = document.getElementById(focusId) as HTMLInputElement | null;
      if (el && el !== document.activeElement) el.focus({ preventScroll: true });
      else if (!el && this.view === 'jobs' && active?.closest('.ledger-page')) {
        if (active.closest('.ledger-inspector') && this.jobs.ledger.selected) document.getElementById('job-detail-title')?.focus({ preventScroll: true });
        else this.focusJobs('');
      }
      else if (!el && nodeFocused) this.root.querySelector<HTMLElement>('#nv-activity')?.focus({ preventScroll: true });
      else if (!el && active?.closest('.attention')) (document.getElementById('shell-refresh') as HTMLButtonElement | null)?.focus({ preventScroll: true });
      if (el && caret !== null && el.type === 'search') el.setSelectionRange(caret, caretEnd ?? caret, caretDirection ?? undefined);
    }
    this.bindSortables();
    await this.sizePopup();
  }

  /** Keeps controls mounted across readings so a timer cannot interrupt the current interaction. */
  private patchView(host: HTMLElement, html: string): void {
    const template = document.createElement('template');
    template.innerHTML = html;
    const key = (node: ChildNode) => node instanceof Element ? node.id || node.getAttribute('data-pid') : null;
    const patch = (parent: Node, next: Node): void => {
      const old = [...parent.childNodes];
      let cursor = parent.firstChild;
      for (const fresh of [...next.childNodes]) {
        const id = key(fresh);
        const at = id ? old.findIndex(node => key(node) === id && node.nodeName === fresh.nodeName)
          : old.findIndex(node => !key(node) && node.nodeName === fresh.nodeName);
        if (at === -1) { parent.insertBefore(fresh, cursor); continue; }
        const [existing] = old.splice(at, 1) as [ChildNode];
        if (existing !== cursor) parent.insertBefore(existing, cursor);
        cursor = existing.nextSibling;
        if (existing.isEqualNode(fresh)) continue;
        if (existing instanceof Element && fresh instanceof Element) {
          if (existing instanceof HTMLInputElement && fresh instanceof HTMLInputElement && existing.dataset.ledgerFilter && existing.defaultValue !== fresh.defaultValue) existing.value = fresh.value;
          for (const attr of [...existing.attributes]) {
            if (!fresh.hasAttribute(attr.name) && !(attr.name === 'open' && existing instanceof HTMLDetailsElement)) existing.removeAttribute(attr.name);
          }
          for (const attr of [...fresh.attributes]) if (existing.getAttribute(attr.name) !== attr.value) existing.setAttribute(attr.name, attr.value);
          if (existing instanceof HTMLInputElement && fresh instanceof HTMLInputElement && existing.type === 'checkbox') existing.checked = fresh.checked;
          patch(existing, fresh);
        } else existing.nodeValue = fresh.nodeValue;
      }
      for (const node of old) node.remove();
    };
    patch(host, template.content);
  }

  /** The popup's total height at the current layout: the page, the top bar, and any link note. */
  private popupHeight(): number {
    return Math.ceil(this.root.getBoundingClientRect().height + (this.strip?.getBoundingClientRect().height ?? 0) + (this.linkNote?.getBoundingClientRect().height ?? 0));
  }

  /** In automatic mode the popup adds a column before it scrolls: the fewest columns, up to three, whose height fits the screen. */
  private fitUsageColumns(limit: number): number {
    const root = this.root, widths = [ONE_COL, TWO_COL, THREE_COL].filter(w => w <= screen.availWidth);
    let fit = 1;
    for (let n = 1; n <= widths.length; n++) {
      root.dataset.usageFit = String(n);
      root.style.width = `${widths[n - 1]}px`; root.style.maxWidth = 'none';
      fit = n;
      if (this.popupHeight() <= limit) break;
    }
    root.style.width = ''; root.style.maxWidth = '';
    return fit;
  }

  private async sizePopup(): Promise<void> {
    if (this.shell.kind !== 'desktop') return;
    const limit = (await this.shell.maxPopupHeight?.().catch(() => 0)) || screen.availHeight - 40;
    const auto = this.view === 'dashboard' && this.config.layout.columns === 'auto';
    const fit = auto ? this.fitUsageColumns(limit) : 0;
    if (!auto) delete this.root.dataset.usageFit;
    const h = this.popupHeight();
    const w = this.view === 'rules' && this.rulesMode === 'node' ? 1280 : this.view === 'setup' ? SETUP_W : auto ? [ONE_COL, TWO_COL, THREE_COL][fit - 1]! : this.twoColumns ? TWO_COL : ONE_COL;
    if (this.shell.setPopupSize) await this.shell.setPopupSize(Math.min(w, screen.availWidth), Math.min(h, limit)).catch(() => undefined);
    else await this.shell.setPopupHeight?.(h).catch(() => undefined);
  }

  /** The keyboard way to reorder a card: swaps it with the visible card above or below, keeping cards not on screen where they are. */
  private async moveCard(card: HTMLElement, step: -1 | 1): Promise<void> {
    const list = card.parentElement, pid = card.dataset.pid;
    if (!list || !pid) return;
    const order = [...list.querySelectorAll<HTMLElement>('.card')].map((c) => c.dataset.pid!), at = order.indexOf(pid), to = at + step;
    if (at < 0 || to < 0 || to >= order.length) return;
    [order[at], order[to]] = [order[to]!, order[at]!];
    const pos = new Map(order.map((id, i) => [id, i]));
    this.config.providers.sort((a, b) => (pos.get(a.id) ?? 1e3 + this.config.providers.indexOf(a)) - (pos.get(b.id) ?? 1e3 + this.config.providers.indexOf(b)));
    await this.saveConfig();
    await this.render();
    document.getElementById(`handle-${pid}`)?.focus();
  }

  private bindSortables(): void {
    const hosts = ['cards', 'provider-list'].flatMap(id => document.getElementById(id) ?? []);
    if (this.sortableHosts.length === hosts.length && hosts.every((el, i) => el === this.sortableHosts[i])) return;
    this.sortables.forEach((s) => s.destroy());
    this.sortables = [];
    this.sortableHosts = hosts;
    for (const el of hosts) {
      this.sortables.push(Sortable.create(el, {
        handle: '.handle', animation: 0, draggable: '.card',
        onStart: () => { if (el.id === 'cards') this.draggingCards = true; },
        onEnd: () => {
          this.draggingCards = false;
          const order = [...el.querySelectorAll<HTMLElement>('.card')].map((c) => c.dataset.pid!);
          const pos = new Map(order.map((pid, i) => [pid, i]));
          // Cards not on screen (disabled ones on the dashboard) keep their place after the visible ones.
          this.config.providers.sort((a, b) => (pos.get(a.id) ?? 1e3 + this.config.providers.indexOf(a)) - (pos.get(b.id) ?? 1e3 + this.config.providers.indexOf(b)));
          void this.saveConfig().then(() => this.render());
        },
      }));
    }
  }

  private async updateTray(): Promise<void> {
    clearTimeout(this.trayPulseTimer);
    const revision = ++this.trayRevision;
    const delay = trayPulseDelay(this.update, !!this.shell.setTray, this.config.trayUpdatePulse !== false, this.reducedMotion.matches);
    this.trayPulseStart = delay == null ? undefined : this.trayPulseStart ?? performance.now();
    if (!this.shell.setTray) return;
    const size = (await this.shell.trayIconSize?.().catch(() => 0)) || 32;
    if (revision !== this.trayRevision) return;
    const pct = this.snapshot ? tightest(this.dashboardModel())?.m.usedPct ?? null : null;
    const usage = this.snapshot ? tooltip(this.snapshot, this.config) : 'Augur: not refreshed yet';
    const update = this.update;
    const start = this.trayPulseStart;
    const icon = () => renderTrayIcon(pct, size, !this.systemDark.matches, update, start == null ? 1 : trayPulsePhase(performance.now() - start));
    await this.shell.setTray({
      pngBase64: icon(),
      tooltip: trayTooltip(usage, update),
      title: pct == null ? '' : `${Math.round(pct)}%`,
    }).catch(() => undefined);
    if (delay == null) return;
    // A slow tray write must not build up a queue of animation frames.
    const scheduleFrame = () => {
      if (revision !== this.trayRevision || !this.shell.setTray) return;
      this.trayPulseTimer = setTimeout(async () => {
        await this.shell.setTray?.({ pngBase64: icon() }).catch(() => undefined);
        scheduleFrame();
      }, delay);
    };
    scheduleFrame();
  }

  private editState: EditState = emptyEditState();

  private async saveConfig(flash = true): Promise<void> {
    if (this.engine) {
      this.ownSaves++;
      try { await this.engine.saveConfig(structuredClone(this.config)); } finally { this.ownSaves--; }
    } else await this.shell.saveConfig(this.config);
    if (flash) {
      this.savedFlash = this.policyError ? 'Saved, but policy.json was not written' : 'Saved';
      setTimeout(() => { this.savedFlash = null; if (this.view === 'settings') void this.render(); }, 1500);
    }
  }

  /** Ends a first run the way Start tracking did: the config is saved and tracking begins. `home` opens usage. */
  private async finishFirstRun(home: boolean): Promise<void> {
    this.firstRun = false;
    if (home) this.view = 'dashboard';
    if (this.engine) { await this.engine.finishSetup(structuredClone(this.config)); return; }
    await this.saveConfig(false);
    this.schedule();
    if (home) { await this.render(); await this.refresh(); }
    else await this.refresh();
  }

  private captureBaseline(): void {
    if (this.baselineEnabled) return;
    this.baselineEnabled = new Map(this.config.providers.map((p) => [p.id, p.enabled]));
  }

  /** The part of the usage snapshot the interview reads. */
  private usageSnapshot(): UsageSnapshot | null {
    if (!this.snapshot) return null;
    const providers: UsageSnapshot['providers'] = {};
    for (const [id, p] of Object.entries(this.snapshot.providers)) {
      providers[id] = {
        meters: p.meters.map((m) => ({ id: m.id, label: m.label, usedPct: m.usedPct, windowKind: m.windowKind, resetsAt: m.resetsAt ?? null, windowSeconds: m.windowSeconds ?? null, ...(typeof m.active === 'boolean' ? { active: m.active } : {}) })),
        money: p.money.filter((x) => x.amount != null).map((x) => ({ id: x.id, amount: x.amount as number, currency: x.currency })),
        stale: p.stale,
        fetchedAt: p.fetchedAt,
      };
    }
    return { providers };
  }

  private async readSetupCurrent(): Promise<SetupCurrent> {
    const read = this.shell.host.readHomeFile;
    let routes: SetupCurrent['routes'] = [];
    try {
      const parsed = parseRoutesText(read ? await read(ROUTES_PATH) : null);
      if (parsed.ok) {
        const store = this.engine ?? this.shell;
        routes = await Promise.all(parsed.file.routes.map(async (r) => ({
          name: r.name, model: r.model, hasKey: await store.hasSecret(routeSecretName(r.name)).catch(() => false),
        })));
      }
    } catch { /* the interview still runs when routes.json cannot be read */ }
    return { policy: this.config.policy ?? emptyPolicy(), routes, usage: this.usageSnapshot() };
  }

  /**
   * Signed-in subscriptions for the found card. A first run uses the detection that already set the enabled flags.
   * A re-run, and Check again, ask the shell, because those flags are then the tracking choices.
   */
  private async detectTracks(again: boolean): Promise<SetupTrack[]> {
    const map = this.pluginMap();
    const usage = this.usageSnapshot();
    const tracks: SetupTrack[] = [];
    for (const pc of this.config.providers) {
      const p = map.get(pc.id);
      if (!p) continue;
      const locked = this.shell.kind === 'pwa' && p.needsLocalLogin;
      let signedIn = false;
      if (p.needsLocalLogin && !locked) signedIn = again ? await core.detect(p, this.shell.host) : pc.enabled;
      tracks.push({ id: pc.id, name: p.name, enabled: pc.enabled && !locked, signedIn, hasWindow: providerHasWindow(usage, pc.id), locked });
    }
    return tracks;
  }

  private async openInterview(firstRun: boolean): Promise<void> {
    if (firstRun) this.captureBaseline();
    const tracks = await this.detectTracks(!firstRun);
    const current = await this.readSetupCurrent();
    this.setup = openSetup({ firstRun, current, tracks, routes: new Set(current.routes.map((r) => r.name)) });
    this.view = 'setup';
    await this.render();
  }

  /** Keeps an open interview on the engine's rules without rebuilding the answers. */
  private syncSetupFromConfig(): void {
    const setup = this.setup;
    if (!setup) return;
    const prev = new Set(modelsOf(setup.current).map((m) => m.label));
    const current: SetupCurrent = { policy: this.config.policy ?? emptyPolicy(), routes: setup.current.routes, usage: this.usageSnapshot() };
    const strengths = { ...setup.answers.strengths };
    for (const m of modelsOf(current)) if (!prev.has(m.label) && strengths[m.label] === undefined) strengths[m.label] = 'unsure';
    const known = new Set(setup.tracks.map((t) => t.id));
    const tracks = setup.tracks.map((t) => {
      const pc = this.config.providers.find((p) => p.id === t.id);
      return pc ? { ...t, enabled: pc.enabled } : t;
    });
    const map = this.pluginMap();
    for (const pc of this.config.providers) {
      if (known.has(pc.id)) continue;
      const p = map.get(pc.id);
      if (!p) continue;
      const locked = this.shell.kind === 'pwa' && p.needsLocalLogin;
      tracks.push({ id: pc.id, name: p.name, enabled: pc.enabled && !locked, signedIn: false, hasWindow: providerHasWindow(current.usage, pc.id), locked });
    }
    this.setup = refreshPlan({ ...setup, current, tracks, answers: { ...setup.answers, strengths } });
  }

  private async reloadSetupCurrent(): Promise<void> {
    const setup = this.setup;
    if (!setup) return;
    const current = await this.readSetupCurrent();
    const prev = new Set(modelsOf(setup.current).map((m) => m.label));
    const strengths = { ...setup.answers.strengths };
    for (const m of modelsOf(current)) if (!prev.has(m.label) && strengths[m.label] === undefined) strengths[m.label] = 'unsure';
    this.setup = refreshPlan({ ...setup, current, answers: { ...setup.answers, strengths } });
  }

  private async skipSetup(): Promise<void> {
    if (!this.firstRun) return;
    if (this.baselineEnabled) {
      for (const pc of this.config.providers) {
        const base = this.baselineEnabled.get(pc.id);
        if (base !== undefined) pc.enabled = base;
      }
    }
    this.setup = null;
    await this.finishFirstRun(true);
  }

  private async applySetup(): Promise<void> {
    const setup = this.setup;
    if (!setup || setup.busy) return;
    this.setup = { ...setup, busy: true };
    await this.render();
    const progress = await runApply(setup.plan, async (op) => {
      const policy = this.config.policy ??= emptyPolicy();
      applyEdit(policy, op.payload, this.device);
      const before = this.engine ? this.engine.state.policyError : null;
      await this.saveConfig(false);
      const after = this.engine ? this.engine.state.policyError : null;
      if (this.engine) this.policyError = after;
      // A policy write that fails after the config save stops the run. A late engine message can still hide that failure.
      if (after && after !== before) throw new Error(after);
    }, async (p) => {
      if (!this.setup) return;
      this.setup = { ...this.setup, apply: p, busy: true };
      await this.render();
    });
    if (!this.setup) return;
    const done = progress.complete;
    this.setup = { ...this.setup, busy: false, apply: progress, step: done ? 'done' : this.setup.step };
    if (done && this.firstRun) await this.finishFirstRun(false);
    await this.render();
  }

  private async testSetupRoute(name: string): Promise<void> {
    const setup = this.setup;
    if (!setup || !name || setup.testing) return;
    this.setup = { ...setup, testing: name, routeNotes: { ...setup.routeNotes, [name]: '' } };
    await this.render();
    const text = await this.runRouteTest(name);
    if (!this.setup) return;
    this.setup = { ...this.setup, testing: null, routeNotes: { ...this.setup.routeNotes, [name]: text } };
    await this.render();
  }

  /** Clicks that belong to the interview. Returns false for a control the shared handler owns, such as Add provider. */
  private async onSetupClick(t: HTMLElement): Promise<boolean> {
    const setup = this.setup;
    if (!setup) return false;
    const d = t.dataset;
    const step = d.step;
    const stack = d.stack;
    const hold = d.value;
    const strength = d.value;
    switch (d.action) {
      case 'setup-step':
        if (step === 'stack' || step === 'providers' || step === 'pace' || step === 'review' || step === 'done') this.setup = goStep(setup, step);
        await this.render();
        return true;
      case 'setup-next': this.setup = shiftStep(setup, 1); await this.render(); return true;
      case 'setup-back': this.setup = shiftStep(setup, -1); await this.render(); return true;
      case 'setup-stack':
        if (stack === 'claude-only' || stack === 'several' || stack === 'api-only' || stack === 'profile') this.setup = selectStack(setup, stack);
        await this.render();
        return true;
      case 'setup-profile': {
        const box = document.getElementById('setup-profile-text') as HTMLTextAreaElement | null;
        this.setup = loadProfile(setup, box?.value ?? setup.profileText);
        await this.render();
        return true;
      }
      case 'setup-detect': this.setup = applyDetection(setup, await this.detectTracks(true)); await this.render(); return true;
      case 'setup-add-missing': this.setup = addUnfound(setup, d.id ?? ''); await this.render(); return true;
      case 'setup-hold':
        if (hold === 'free' || hold === 'some' || hold === 'save') this.setup = setHold(setup, d.id ?? '', hold);
        await this.render();
        return true;
      case 'setup-rank': this.setup = moveRank(setup, d.id ?? '', d.dir === 'up' ? -1 : 1); await this.render(); return true;
      case 'setup-rank-fill': this.setup = fillRank(setup); await this.render(); return true;
      case 'setup-pay-none': this.setup = setPayNone(setup); await this.render(); return true;
      case 'setup-strength':
        if (strength === 'strong' || strength === 'light' || strength === 'unsure') this.setup = setStrength(setup, d.model ?? '', strength);
        await this.render();
        return true;
      case 'setup-prose-strong': this.setup = useStrongFor(setup, 'prose'); await this.render(); return true;
      case 'setup-prose-skip': this.setup = setListAnswer(setup, 'prose', 'skipped'); await this.render(); return true;
      case 'setup-prose-clear': this.setup = setListAnswer(setup, 'prose', []); await this.render(); return true;
      case 'setup-second-strong': this.setup = useStrongFor(setup, 'seatsSecond'); await this.render(); return true;
      case 'setup-second-skip': this.setup = setListAnswer(setup, 'seatsSecond', 'skipped'); await this.render(); return true;
      case 'setup-second-clear': this.setup = setListAnswer(setup, 'seatsSecond', []); await this.render(); return true;
      case 'setup-apply': await this.applySetup(); return true;
      case 'setup-skip': await this.skipSetup(); return true;
      case 'setup-close': this.setup = null; this.view = 'dashboard'; await this.render(); return true;
      case 'setup-test': await this.testSetupRoute(d.id ?? ''); return true;
      case 'setup-rules': {
        const provider = d.provider ?? '';
        this.view = 'rules';
        this.rules.showHistory = false;
        this.rules.sel = provider ? { provider, model: d.model || null } : null;
        if (provider) this.rules.open.add(provider);
        await this.render();
        void this.loadStances();
        return true;
      }
      default: return false;
    }
  }

  // ------------------------------------------------------------------ events

  private ensureStrip(): void {
    if (!this.strip) {
      const strip = this.strip = document.createElement('div');
      strip.id = 'strip';
      this.root.before(strip);
      if (this.shell.kind === 'desktop') this.resizeWatch.observe(strip);
      strip.addEventListener('click', (e) => void this.onStripClick(e));
      // Only a press on the strip's row moves the window, so its buttons still get their clicks. The second press of a double-click is ignored.
      strip.addEventListener('mousedown', (e) => {
        const t = e.target as HTMLElement;
        if (this.pinned && e.button === 0 && e.detail === 1 && t.closest('.strip-row') && !t.closest('button, a, nav')) void this.shell.startPopupDrag?.();
      });
    }
    this.drawStrip();
  }

  private drawStrip(): void {
    if (!this.strip) return;
    const html = renderStrip({ pinned: this.pinned, canPin: !!this.shell.setPopupPinned, alerts: feedFor(this.currentFeed(), 'augur'), open: this.alertsOpen,
      shell: { view: this.view, theme: this.config.layout.theme, pending: pendingCount(this.config), dispatch: !!(this.shell.dispatch || this.shell.ledgerCall), update: this.update, canInstall: !!this.shell.installUpdate, busy: this.busy, setup: this.firstRun,
        chatUrl: this.config.chatUrl ?? null, served: this.shell.served === true,
        restart: this.view === 'dashboard' && this.shell.dispatch ? { busy: this.servicePage.busy, ...this.restartFeedback } : undefined } });
    this.strip.classList.toggle('pinned', this.pinned);
    if (html === this.stripHtml) return;
    this.stripHtml = html;
    const id = this.strip.contains(document.activeElement) ? (document.activeElement as HTMLElement).id : '';
    this.patchView(this.strip, html);
    if (id && document.activeElement === document.body) (document.getElementById(id) ?? document.getElementById('shell-bell'))?.focus({ preventScroll: true });
  }

  private async onStripClick(e: Event): Promise<void> {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    switch (b?.dataset.action) {
      case 'pin': await this.togglePin(); break;
      case 'bell': this.alertsOpen = !this.alertsOpen; this.drawStrip(); break;
      case 'dismiss-alert': await this.dismissAlerts([b.dataset.value ?? '']); break;
      case 'dismiss-all': await this.dismissAlerts(feedFor(this.currentFeed(), 'augur').map((a) => a.id)); break;
      default: if (b) await this.onClick(e); break;
    }
  }

  private currentFeed(): AlertFeed { return (this.engine ? this.feed : this.keeper?.feed) ?? { schema: 1, generatedAt: new Date(0).toISOString(), alerts: [] }; }

  /** An unpaired phone notifies on its own. A paired phone raises nothing, because the desktop pushes its alerts to it. */
  private async raise(items: Raise[]): Promise<void> {
    if (this.sync?.channel || !this.config.alerts.enabled) return;
    for (const item of items) await this.shell.notify(item.title, item.body).catch(() => undefined);
  }

  private async dismissAlerts(ids: string[]): Promise<void> {
    ids = ids.filter(Boolean);
    if (!ids.length) return;
    if (this.engine) { await this.engine.dismiss(ids); return; }
    this.phoneState.acks = [...this.phoneState.acks.filter((a) => !ids.includes(a)), ...ids].slice(-200);
    await this.keeper.dismiss(ids);
    this.drawStrip();
    this.writePhoneState();
  }

  /** Uploads the phone's dismissals and push subscription. The relay accepts one write a minute per channel, so a refused upload is tried again. */
  private writePhoneState(delay = PHONE_WRITE_DELAY_MS): void {
    clearTimeout(this.phoneWrite);
    this.phoneWrite = setTimeout(() => {
      if (!this.sync?.channel) return;
      pushPhoneState(this.shell.host, this.sync, this.phoneState).catch(() => this.writePhoneState(PHONE_RETRY_MS));
    }, delay);
  }

  /** Turns push on or off for this browser on the phone. */
  private async togglePush(on: boolean): Promise<void> {
    this.pushError = '';
    if (on && !this.pushKey) this.pushError = PUSH_TEXT.noKey;
    else if (on) {
      const sub = await this.shell.subscribePush?.(this.pushKey!).catch(() => null);
      if (sub) { this.phoneState.push = sub; this.writePhoneState(); } else this.pushError = PUSH_TEXT.refused;
    } else {
      await this.shell.unsubscribePush?.().catch(() => undefined);
      this.phoneState.push = null;
      this.writePhoneState();
    }
    this.pushStatus = (await this.shell.pushStatus?.().catch(() => null)) ?? null;
    await this.render();
  }

  private async togglePin(): Promise<void> {
    const next = !this.pinned;
    try { await this.shell.setPopupPinned?.(next); } catch { return; }
    this.pinned = next;
    this.drawStrip();
  }

  private wireEvents(): void {
    this.wireNodeView();
    this.root.addEventListener('click', (e) => void this.onClick(e));
    this.root.addEventListener('change', (e) => void this.onChange(e));
    if (this.shell.getAutostart) window.addEventListener('focus', () => void this.refreshAutostart());
    this.root.addEventListener('input', (e) => {
      const t = e.target as HTMLElement;
      if (t.matches('[data-custom]')) this.customDraft = (t as HTMLTextAreaElement).value;
      if (t.matches('[data-setup-profile]') && this.setup) this.setup.profileText = (t as HTMLTextAreaElement).value;
      if (t.matches('[data-ap]')) this.onAddProviderField(t as HTMLInputElement);
      if (t.matches('[data-rules-query]')) { this.rules.query = (t as HTMLInputElement).value; void this.render(); }
      if (t.matches('[data-color]')) {
        const pid = t.dataset.color!;
        this.provider(pid).settings.color = (t as HTMLInputElement).value;
        void this.saveConfig(false);
      }
    });
    this.root.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && t.matches('.ledger-row') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        const rows = [...this.root.querySelectorAll<HTMLButtonElement>('.ledger-row:not([hidden] *)')];
        const next = rows[rows.indexOf(t as HTMLButtonElement) + (e.key === 'ArrowUp' ? -1 : 1)];
        if (next) { t.tabIndex = -1; next.tabIndex = 0; this.jobs.rowFocus = next.dataset.job; next.focus(); }
      }
      if (e.key === 'Enter' && t.matches('.ledger-row') && !e.repeat) { e.preventDefault(); t.click(); }
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && t.matches('.handle')) { e.preventDefault(); void this.moveCard(t.closest<HTMLElement>('.card')!, e.key === 'ArrowUp' ? -1 : 1); }
      if (e.key === 'Enter' && t.matches('input[type=password]')) {
        (t.parentElement?.querySelector('[data-secret-save]') as HTMLButtonElement | null)?.click();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]')) return;
      if (!this.firstRun && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); this.openSearch(); return; }
      if (e.key === 'Escape' && this.alertsOpen) { this.alertsOpen = false; this.drawStrip(); document.getElementById('shell-bell')?.focus(); return; }
      if (e.key === 'Escape') {
        if (this.view === 'service' || this.view === 'balance' || this.view === 'local') { this.view = 'dashboard'; void this.render(); }
        else if (this.view === 'routes') { if (this.routesPage.add) this.closeAddProvider(); else if (this.routesPage.sel) this.closeRoute(); else this.view = 'dashboard'; void this.render(); }
        else if (this.view === 'jobs') {
          const filters = this.root.querySelector<HTMLDetailsElement>('#jobs-filters[open]');
          if (this.jobs.cancelConfirm) this.keepJob();
          else if (this.jobs.ledger.selected) void this.dismissJob();
          else if (filters?.contains(document.activeElement)) { filters.open = false; document.getElementById('jobs-filter-toggle')?.focus(); }
          else { this.leaveJobs(); this.view = 'dashboard'; void this.render(); }
        }
        else if (this.view === 'rules') { if (this.rules.showHistory) this.rules.showHistory = false; else if (this.rules.sel) this.rules.sel = null; else this.view = 'dashboard'; void this.render(); }
        else if (this.view === 'setup' && !this.firstRun) { this.view = 'settings'; void this.render(); }
        else if (this.view === 'settings' && !this.firstRun) { this.view = 'dashboard'; void this.render(); } else void this.shell.hidePopup?.();
      }
      if (e.key === 'F5') { e.preventDefault(); void this.refresh(true); if (this.view === 'dashboard') void this.loadShare(); }
    });
    this.root.addEventListener('mousemove', (e) => this.onHover(e));
    this.root.addEventListener('focusin', (event) => { if ((event.target as Element).closest('[data-node-tip]')) this.onHover({ target: event.target } as MouseEvent); });
    this.root.addEventListener('focusout', (event) => { if ((event.target as Element).closest('augur-node-view')) this.hideNodeTip(); });
    this.root.addEventListener('mouseleave', () => { this.tip.style.opacity = '0'; });
  }

  private wireNodeView(): void {
    this.root.addEventListener('node-note', event => { this.nodeNote = (event as CustomEvent<{ message: string }>).detail.message; });
    this.root.addEventListener('node-state', (event) => { const patch = (event as CustomEvent<Partial<NodeState>>).detail; if (patch.activity) this.nodeNote = ''; this.nodeState = { ...this.nodeState, ...patch }; });
    this.root.addEventListener('node-select', (event) => { this.nodeSel = (event as CustomEvent<RulesModel['sel']>).detail; });
    this.root.addEventListener('node-edit', (event) => {
      const { path, value } = (event as CustomEvent<{ path: string; value: unknown }>).detail;
      const [provider, label] = path.split('|');
      if (provider && label) this.nodeSel = { provider, model: label };
      setField(this.config.policy ??= emptyPolicy(), path, value, this.device);
      void this.saveRules();
    });
    this.root.addEventListener('node-add', (event) => { const { label, allowActivity } = (event as CustomEvent<{ label: string; allowActivity?: boolean }>).detail; void this.addNodeModels([label], allowActivity); });
    this.root.addEventListener('node-suggest', () => {
      const items = suggestedThree(nodeCatalog(this.config, this.catalog, this.snapshot).filter(item => !nodeAddReason(this.config, this.snapshot, item, this.nodeState.activity, this.nodeState.dataTier)), this.nodeState.activity, this.nodeState.dataTier);
      void this.addNodeModels(items.map(item => item.label));
    });
    this.root.addEventListener('node-copy', (event) => {
      const source = (event as CustomEvent<{ activity: NodeState['activity'] }>).detail.activity, policy = this.config.policy ??= emptyPolicy();
      batchPolicyChanges(policy, () => { for (const change of copyMix(this.config, source, this.nodeState.activity)) setField(policy, change.path, change.value, this.device); });
      void this.saveRules();
    });
    document.addEventListener('keydown', (event) => {
      if (this.view !== 'rules' || this.rulesMode !== 'node' || this.rules.showHistory) return;
      const target = event.target as HTMLElement;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault(); event.stopImmediatePropagation();
        if (this.root.querySelector('.nv-action')) return;
        this.root.querySelector<HTMLElement & { openSwitcher(): void }>('augur-node-view')?.openSwitcher(); return;
      }
      if (!target.closest('[role="dialog"],input,textarea,select,[contenteditable="true"]') && (event.key === '[' || event.key === ']')) {
        event.preventDefault(); const activity = stepActivity(this.nodeState.activity, event.key === '[' ? -1 : 1);
        const node = this.root.querySelector<HTMLElement & { activity: NodeState['activity'] }>('augur-node-view');
        if (node) node.activity = activity;
      }
    }, { capture: true });
  }

  private async addNodeModels(labels: string[], allowActivity = false): Promise<void> {
    const items = nodeCatalog(this.config, this.catalog, this.snapshot), policy = this.config.policy ??= emptyPolicy();
    this.nodeNote = '';
    batchPolicyChanges(policy, () => {
      for (const label of labels) {
        const item = items.find(row => row.label === label);
        if (!item) continue;
        const reason = nodeAddReason(this.config, this.snapshot, item, this.nodeState.activity, this.nodeState.dataTier);
        if (reason && !(allowActivity && nodeCanRestore(this.config, this.snapshot, item, this.nodeState.activity, this.nodeState.dataTier))) { this.nodeNote = reason; continue; }
        if (!item.exists) {
          addModels(policy, item.provider, [{ label: item.label, id: item.id, name: item.name }], 'manual');
          const entry = policy.providers[item.provider]!.models[item.label]!;
          entry.status = 'hidden';
          setField(policy, `${item.provider}|${item.label}|status`, 'unreviewed', this.device);
        }
        setField(policy, `${item.provider}|${item.label}|activities.${this.nodeState.activity}`, 'normal', this.device);
        this.nodeSel = { provider: item.provider, model: item.label };
        this.nodeNote = item.exists ? NODE_TEXT.added : NODE_TEXT.awaitingReview;
      }
    });
    await this.saveRules();
  }

  private provider(pid: string) {
    return this.config.providers.find((p) => p.id === pid)!;
  }

  private toggleMeter(key: string): void {
    this.expanded = this.expanded === key ? null : key;
    void this.render();
  }

  // ------------------------------------------------------------------ jobs

  /** One allowed `augur` command with its JSON output parsed. A stopped service exits non-zero but still says so in its output, so the exit code is returned, not thrown. */
  private async augur<T>(args: string[]): Promise<{ code: number; data: T | null; text: string; err: string }> {
    const r = await this.shell.dispatch!(args);
    let data: T | null = null;
    try { data = JSON.parse(r.stdout) as T; } catch { /* plain text output */ }
    return { code: r.code, data, text: r.stdout, err: r.stderr.trim() };
  }

  private ledgerTransport(): LedgerTransport {
    return {
      call: (method, params) => {
        if (!this.shell.ledgerCall) return Promise.reject(new Error('The ledger service is unavailable.'));
        return this.shell.ledgerCall(method, params) as never;
      },
      ...(this.shell.watchLedger ? { watch: this.shell.watchLedger.bind(this.shell) } : {}),
    };
  }

  private jobsSig = '';
  private jobsListScroll = 0;
  private jobsReturnRow = '';
  private readonly cancellingJobs = new Set<string>();
  private drawJobs(): void {
    if (this.view !== 'jobs') return;
    const ledger = this.jobs.ledger;
    for (const job of [...ledger.jobs ?? [], ...(ledger.detail ? [ledger.detail.job] : [])]) {
      if (ledgerTerminal(job.state)) this.cancellingJobs.delete(job.id);
    }
    for (const job of ledger.cards?.recent ?? []) this.cancellingJobs.delete(job.id);
    if (ledger.detail && ledgerTerminal(ledger.detail.job.state)) {
      this.jobs.cancelConfirm = undefined;
      if (this.jobs.inspectorNote === 'Cancel requested.') this.jobs.inspectorNote = '';
    }
    const stale = ledger.cards !== null && Date.now() - ledger.cards.updatedAt > 60000;
    const sig = JSON.stringify([ledger.jobs, ledger.cards && [ledger.cards.jobs, ledger.cards.recent], stale, ledger.closedExpanded, ledger.nodes, ledger.counts, ledger.scope, ledger.filters, ledger.error, ledger.error ? ledger.countsUpdatedAt : ledger.countsUpdatedAt !== null, ledger.detail, ledger.detailError, ledger.selected, ledger.page, ledger.next, this.jobs.service, this.jobs.serviceNote, this.jobs.busy, [...this.cancellingJobs]]);
    if (sig !== this.jobsSig) { this.jobsSig = sig; void this.render(); }
  }

  private leaveJobs(): void {
    if (this.jobsTimer) { clearInterval(this.jobsTimer); this.jobsTimer = undefined; }
    if (this.jobsPollTimer) { clearInterval(this.jobsPollTimer); this.jobsPollTimer = undefined; }
    this.jobs.ledger.stop(); this.closeJob(); this.jobsSig = ''; this.jobsReturnRow = ''; this.jobsListScroll = 0;
  }

  private closeJob(): void {
    this.jobs.ledger.closeDetail(); this.jobs.cancelConfirm = undefined; this.jobs.inspectorNote = '';
  }

  private focusJobs(id: string): void {
    const row = document.getElementById(`job-row-${id}`);
    const fallback = this.root.querySelector<HTMLElement>('.ledger-row[tabindex="0"]') ?? document.getElementById('jobs-refresh');
    const target = this.jobs.ledger.selected && !fallback?.getClientRects().length ? document.getElementById('job-detail-title')
      : row?.getClientRects().length ? row : fallback;
    target?.focus({ preventScroll: true });
  }

  private async dismissJob(): Promise<void> {
    const narrow = !this.root.querySelector('.ledger-main')?.getClientRects().length;
    const id = this.jobsReturnRow || this.jobs.ledger.selected || '';
    this.closeJob();
    await this.render();
    if (narrow) window.scrollTo(0, this.jobsListScroll);
    this.focusJobs(id);
    this.jobsReturnRow = '';
  }

  private onPopupShown(): void {
    if (!this.pendingJobNotification && this.shell.kind === 'desktop' && !this.shell.served && !this.firstRun) this.goHome();
    this.pendingJobNotification = false;
    void this.render();
    void this.engine?.viewShown();
    if (this.view === 'dashboard') void this.loadShare();
  }

  private async openJobNotification(id: string): Promise<void> {
    this.pendingJobNotification = true;
    await this.enterJobs(id);
  }

  private async enterJobs(id?: string): Promise<void> {
    this.view = 'jobs';
    if (!id) this.closeJob();
    await this.render();
    if (!this.jobsTimer) {
      this.jobsTimer = setInterval(() => {
        const ledger = this.jobs.ledger, now = Date.now();
        if (ledger.cards && now - ledger.cards.updatedAt > 60000) this.drawJobs();
        const cards = jobsCards(ledger.cards ?? ledgerJobsSnapshot(ledger.jobs ?? [], now), { now, scope: ledger.scope, sessionId: ledger.session });
        const byId = new Map([...cards.live, ...cards.recent].map(card => [card.id, card]));
        for (const element of this.root.querySelectorAll<HTMLElement>('[data-job-timing], [data-job-age]')) {
          const card = byId.get(element.dataset.jobTiming ?? element.dataset.jobAge ?? '');
          const value = element.dataset.jobTiming ? card?.duration : card?.age;
          if (value && element.textContent !== value) element.textContent = value;
        }
        for (const element of this.root.querySelectorAll<HTMLElement>('[data-ledger-elapsed]')) {
          const job = ledger.detail?.job;
          if (job && job.id === element.dataset.ledgerElapsed) {
            const duration = ledgerDuration(job, now);
            if (element.textContent !== duration) element.textContent = duration;
          }
        }
      }, 1000);
      this.jobsPollTimer = setInterval(() => { void this.loadJobs(); }, 3000);
      void this.jobs.ledger.start(this.ledgerTransport());
    }
    if (id) await this.openJob(id);
    await this.loadJobs();
  }

  private async loadJobs(): Promise<void> {
    if (this.view !== 'jobs') return;
    if (this.shell.dispatch) {
      try {
        const status = await this.augur<{ running?: boolean; pid?: number }>(['service', 'status', '--json']);
        this.jobs.service = { running: status.data?.running === true, pid: status.data?.pid ?? null };
      } catch { this.jobs.service = null; }
    } else this.jobs.service = { running: !!this.shell.ledgerCall, pid: null };
    await this.jobs.ledger.poll(this.ledgerTransport());
    this.drawJobs();
  }

  /** The jobs a gateway served, for the strip at the foot of the Local page. The page reads without them. */
  private async loadLocalJobs(): Promise<void> {
    if (!this.shell.dispatch) return;
    try {
      const r = await this.augur<JobRecord[]>(['jobs', '--json', '--limit', '50']);
      this.localJobs = Array.isArray(r.data) ? r.data.filter((j) => j.served).slice(0, 8) : [];
    } catch { this.localJobs = []; }
    if (this.view === 'local') await this.render();
  }

  private async openJob(id: string): Promise<void> {
    const ledger = this.jobs.ledger;
    if (!ledger.selected || this.root.querySelector<HTMLElement>('.ledger-main')?.contains(document.activeElement)) {
      this.jobsListScroll = window.scrollY;
      this.jobsReturnRow = id;
    }
    this.jobs.cancelConfirm = undefined; this.jobs.inspectorNote = '';
    const loading = ledger.open(id, this.ledgerTransport());
    const rendered = this.render();
    document.getElementById('job-detail-title')?.focus();
    await Promise.all([loading, rendered]);
  }

  private async controlService(action: 'start'): Promise<void> {
    this.jobs.busy = true; this.jobs.serviceNote = '';
    await this.render();
    try {
      const r = await this.augur(['service', action, '--json']);
      this.jobs.serviceNote = r.code === 0 ? '' : r.err || 'That did not work. The service keeps its own log in the dispatch data folder.';
    } catch (e) { this.jobs.serviceNote = e instanceof Error ? e.message : String(e); }
    this.jobs.busy = false;
    await this.loadJobs();
  }

  private keepJob(): void {
    this.jobs.cancelConfirm = undefined;
    void this.render();
    document.getElementById('job-cancel')?.focus();
  }

  private async cancelJob(): Promise<void> {
    const job = this.jobs.ledger.detail?.job;
    if (!job || this.jobs.cancelConfirm !== job.id || this.jobs.busy || ledgerTerminal(job.state)) return;
    this.jobs.cancelConfirm = undefined; this.jobs.inspectorNote = '';
    this.jobs.busy = true;
    document.getElementById('job-detail-title')?.focus({ preventScroll: true });
    await this.render();
    let note = 'Cancel requested.';
    try {
      const result = this.shell.ledgerCall ? await this.shell.ledgerCall('cancel', { id: job.localId }) as Methods['cancel']['result']
        : (await this.augur<Methods['cancel']['result']>(['cancel', job.localId, '--json'])).data;
      if (result?.ok) this.cancellingJobs.add(job.id);
      else note = result ? `Job already ${result.state}.` : 'The service could not cancel this job.';
    } catch (e) { note = e instanceof Error ? e.message : String(e); }
    if (this.jobs.ledger.selected === job.id) this.jobs.inspectorNote = note;
    this.jobs.busy = false;
    await this.render();
    await this.loadJobs();
  }

  // ------------------------------------------------------------------ service

  private async loadJobAlertSettings(): Promise<void> {
    if (!this.shell.ledgerCall) return;
    try { this.jobAlertSettings = await this.shell.ledgerCall('ledger_settings') as typeof this.jobAlertSettings; }
    catch { this.jobAlertSettings = null; }
  }

  private async loadService(): Promise<void> {
    if (this.shell.ledgerCall) {
      this.jobDelivery = await this.shell.ledgerCall('ledger_delivery').then(result => result as LedgerDeliveryState[], () => []);
      this.servicePage.gateway = await this.shell.ledgerCall('gateway_admin', { action: 'list' }).then(result => result as GatewayAdminResult, () => undefined);
    }
    const page = this.servicePage;
    page.runJobs = this.config.dispatch?.runJobs === true;
    page.askEditable = this.shell.setAskCommand !== undefined;
    page.agentApproval = this.config.agentApproval ?? 'risky';
    if (!this.shell.dispatch) { if (this.view === 'service') await this.render(); return; }
    try {
      const cfg = await this.augur<ConfigLine[]>(['config', '--json']);
      page.lines = Array.isArray(cfg.data) ? cfg.data : null;
      const st = await this.augur<{ running?: boolean; pid?: number }>(['service', 'status', '--json']);
      page.service = { running: st.data?.running === true, pid: st.data?.pid ?? null };
      page.unavailable = '';
    } catch (e) { page.unavailable = e instanceof Error ? e.message : String(e); }
    if (this.view === 'service' || (this.view === 'settings' && this.firstRun)) await this.render();
  }

  private async updateGateway(input: GatewayAdminCommand): Promise<void> {
    if (!this.shell.ledgerCall || this.servicePage.gatewayBusy) return;
    this.servicePage.gatewayBusy = true;
    this.servicePage.gatewayError = '';
    await this.render();
    try { this.servicePage.gateway = await this.shell.ledgerCall('gateway_admin', input) as GatewayAdminResult; }
    catch (error) { this.servicePage.gatewayError = (error as Error).message; }
    finally { this.servicePage.gatewayBusy = false; await this.render(); }
  }

  /** The service runs whenever the app does, because it holds the engine; the mode decides whether it takes jobs. */
  private async setDispatchMode(runJobs: boolean): Promise<void> {
    this.config.dispatch = { runJobs };
    this.servicePage.note = ''; this.servicePage.error = '';
    await this.saveConfig(false);
    await this.render();
    await this.loadService();
  }

  /** How much of what an agent asks to change in the rules waits for the owner. A tool an agent can call never reaches this. */
  private async setAgentApproval(level: 'all' | 'risky' | 'none'): Promise<void> {
    this.config.agentApproval = level;
    this.servicePage.agentApproval = level;
    await this.saveConfig(false);
    await this.render();
  }

  /** Shows why the service cannot be reached, or clears it. Before the first connection the message is the whole page. */
  private setLinkDown(message: string | null): void {
    if (!this.engine) {
      if (message) {
        const note = document.createElement('div');
        note.className = 'card rbanner bad'; note.setAttribute('role', 'alert'); note.textContent = message;
        this.root.replaceChildren(note);
        void this.sizePopup();
      }
      return;
    }
    if (!message) { this.linkNote?.remove(); this.linkNote = null; void this.sizePopup(); if (this.view === 'dashboard') void this.loadShare(); return; }
    this.shareRevision++;
    this.shareLoading = false;
    this.share = { state: 'unavailable', canCheck: true };
    if (this.view === 'dashboard') this.renderSoon();
    if (!this.linkNote) {
      this.linkNote = document.createElement('div');
      this.linkNote.className = 'card rbanner bad';
      this.linkNote.setAttribute('role', 'alert');
      this.root.before(this.linkNote);
    }
    this.linkNote.textContent = message;
    void this.sizePopup();
  }

  private async restartService(): Promise<void> {
    const page = this.servicePage;
    if (page.busy) return;
    this.restartFeedback = null;
    page.busy = true; page.note = ''; page.error = '';
    await this.render();
    try {
      await this.augur(['service', 'stop', '--json']);
      const r = await this.augur(['service', 'start', '--json']);
      if (r.code !== 0) page.error = r.err || 'The service did not start again.';
      else page.note = 'Restarted. Jobs that were running kept going.';
    } catch (e) { page.error = e instanceof Error ? e.message : String(e); }
    page.busy = false;
    this.restartFeedback = { note: page.note, error: page.error };
    if (this.view === 'dashboard') await this.render();
    await this.loadService();
  }

  /** A setting on the Service page changed. It is written at once; a running service reads it after a restart. */
  private async onServiceField(t: HTMLInputElement): Promise<boolean> {
    const key = t.dataset.cfg ?? t.dataset.cfgItem;
    if (!key || !this.shell.dispatch) return false;
    let value: string;
    if (t.dataset.cfgItem) value = [...this.root.querySelectorAll<HTMLInputElement>(`[data-cfg-item="${key}"]`)].filter((x) => x.checked).map((x) => x.value).join(',');
    else value = t.type === 'checkbox' ? String(t.checked) : t.value;
    const page = this.servicePage;
    try {
      const r = key === 'askCommand' && this.shell.setAskCommand ? await this.shell.setAskCommand(value) : await this.shell.dispatch(['config', 'set', key, value]);
      if (r === null) {
        page.error = '';
        page.note = 'Ask command not saved. Augur still runs the earlier command when a job uses augur ask.';
      } else {
        page.error = r.code === 0 ? '' : r.stderr.trim() || 'That value was not accepted.';
        page.note = r.code === 0 ? 'Saved. Restart the service to use it.' : '';
      }
    } catch (e) { page.error = e instanceof Error ? e.message : String(e); }
    await this.loadService();
    return true;
  }

  // ------------------------------------------------------------------ routes

  private closeRoute(): void { Object.assign(this.routesPage, { sel: null, draft: null, formError: '', confirmDelete: false, testNote: '', keyStored: null, keyNote: '' }); }

  /** Asks the credential store whether the route being edited has a key, and redraws. Only the yes or no comes back. */
  private async refreshKeyState(): Promise<void> {
    const page = this.routesPage, d = page.draft;
    if (!d || d.options.keySource !== 'store' || !page.canTest || !/^[a-z][a-z0-9_-]*$/.test(d.name)) { page.keyStored = null; return; }
    page.keyStored = await (this.engine ?? this.shell).hasSecret(routeSecretName(d.name)).catch(() => null);
    await this.render();
  }

  private async saveRouteKey(): Promise<void> {
    const page = this.routesPage, d = page.draft, input = document.getElementById('rt-key') as HTMLInputElement | null;
    if (!d || !input) return;
    if (!/^[a-z][a-z0-9_-]*$/.test(d.name)) { page.keyNote = 'Give the route a valid name first.'; await this.render(); return; }
    const value = input.value.trim();
    if (!value) { page.keyNote = 'Paste the key first.'; await this.render(); return; }
    try {
      await (this.engine ?? this.shell).setSecret(routeSecretName(d.name), value);
      input.value = '';
      page.keyStored = true; page.keyNote = "The key is saved in this computer's key store.";
    } catch (e) { page.keyNote = `The key was not saved. ${e instanceof Error ? e.message : String(e)}`; }
    await this.render();
  }

  private async clearRouteKey(): Promise<void> {
    const page = this.routesPage, d = page.draft;
    if (!d) return;
    try {
      await (this.engine ?? this.shell).deleteSecret(routeSecretName(d.name));
      page.keyStored = false; page.keyNote = 'The key was removed.';
    } catch (e) { page.keyNote = `The key was not removed. ${e instanceof Error ? e.message : String(e)}`; }
    await this.render();
  }

  private openAddProvider(): void {
    const page = this.routesPage;
    this.closeRoute();
    page.note = '';
    page.add = { form: emptyProviderForm(), existing: new Set([...(page.file?.routes.map((r) => r.name) ?? []), ...(page.file?.skipped ?? [])]), picked: false, busy: false, error: '' };
  }

  private closeAddProvider(): void { this.routesPage.add = null; }

  /** The Add provider form on screen: the interview's copy, or the Routes page's. */
  private activeAdd() {
    return this.view === 'setup' ? this.setup?.add ?? null : this.routesPage.add;
  }

  /** A field of the Add provider form changed. Only the plan is redrawn, so the cursor stays where it was. */
  private onAddProviderField(t: HTMLInputElement): void {
    const add = this.activeAdd(), field = t.dataset.ap as keyof Omit<ProviderFormState, 'kind' | 'more'> | undefined;
    if (!add || !field) return;
    add.form[field] = field === 'key' ? t.value : t.value.trim();
    add.error = '';
    const box = document.getElementById('ap-plan');
    if (box) box.innerHTML = planHtml(add);
  }

  private async applyAddProvider(): Promise<void> {
    const add = this.activeAdd(), engine = this.engine, write = this.shell.host.writeHomeFileAtomic, read = this.shell.host.readHomeFile;
    if (!add || add.busy) return;
    if (!engine || !write || !read) {
      if (this.view === 'setup') { add.error = 'Adding a provider needs the desktop app.'; await this.render(); }
      return;
    }
    const got = planOfForm(add.form, add.existing);
    if (!('plan' in got)) return;
    add.busy = true; add.error = '';
    await this.render();
    const live = this.activeAdd();
    if (!live) return;
    try {
      const done = await applyProvider(got.plan, live.form.key, {
        addProvider: (input) => engine.addProvider(input),
        setSecret: (name, value) => engine.setSecret(name, value),
        setProviderKey: (provider, field, value) => engine.setProviderKey(provider, field, value),
        readRoutes: async () => read(ROUTES_PATH),
        writeRoutes: (text) => write(ROUTES_PATH, text),
      });
      if (this.view === 'setup' && this.setup) {
        const existing = new Set(live.existing);
        if (got.plan.route) existing.add(got.plan.route.name);
        this.setup = noteAdded(this.setup, got.plan.provider);
        this.setup.add = { form: emptyProviderForm(), existing, picked: false, busy: false, error: '', embedded: true };
        await this.reloadSetupCurrent();
        await this.render();
        return;
      }
      live.form.key = '';
      this.closeAddProvider();
      this.routesPage.note = PROVIDER_FORM_TEXT.done(done.done, done.next);
      await this.loadRoutes();
    } catch (e) {
      const again = this.activeAdd();
      if (!again) return;
      again.busy = false;
      again.error = PROVIDER_FORM_TEXT.failed(e instanceof Error ? e.message : String(e));
      await this.render();
    }
  }

  private openRoute(name: string): void {
    const r = this.routesPage.file?.routes.find((x) => x.name === name);
    if (!r) return;
    Object.assign(this.routesPage, { sel: name, draft: draftOf(r), formError: '', note: '', confirmDelete: false, testNote: '', keyStored: null, keyNote: '' });
    void this.refreshKeyState();
  }

  /** Model labels the rules already hold, as provider/model, for the model field to offer. */
  private knownModels(): string[] {
    return Object.entries(this.config.policy?.providers ?? {}).flatMap(([pid, p]) => Object.keys(p.models).map((label) => `${pid}/${label}`)).sort();
  }

  /** Refreshes request hosts before showing any model confirmation controls. */
  private async loadRuleDestinations(): Promise<void> {
    this.ruleDestinations = null;
    let routes: Array<{ model: string; destination: string | null }> | null = null;
    try {
      if (this.shell.ledgerCall) routes = await this.shell.ledgerCall('routes') as Methods['routes']['result'];
      else if (this.shell.dispatch) routes = (await this.augur<Methods['routes']['result']>(['routes', '--json'])).data;
    } catch { /* read the local file when the service is stopped */ }
    if (!routes && this.shell.host.readHomeFile) {
      try {
        const parsed = parseRoutesText(await this.shell.host.readHomeFile(ROUTES_PATH));
        if (parsed.ok) routes = parsed.file.routes.map(route => {
          let destination: string | null = null;
          try { if (typeof route.options.baseUrl === 'string') destination = new URL(route.options.baseUrl).host; } catch { /* no valid host */ }
          return { model: route.model, destination };
        });
      } catch { /* confirmation stays disabled until routes can be read */ }
    }
    if (!routes) return;
    const destinations: Record<string, string[]> = {};
    for (const route of routes) {
      if (!route.destination) continue;
      const hosts = destinations[route.model] ??= [];
      if (!hosts.includes(route.destination)) hosts.push(route.destination);
    }
    this.ruleDestinations = destinations;
  }

  /** Reads how the balance treats each provider, for the chips on the Rules page. The page works without it. */
  private async loadStances(): Promise<void> {
    if (!this.shell.dispatch) return;
    try {
      const r = await this.augur<BalanceModel['report'] | { error: string }>(['balance', '--json']);
      const got = r.data;
      if (got && !('error' in got)) this.stances = Object.fromEntries(got.providers.map((p) => [p.id, p.stance]));
    } catch { /* the service is not running */ }
    if (this.view === 'rules') await this.render();
  }

  private async loadBalance(): Promise<void> {
    const page = this.balancePage;
    try {
      const r = await this.augur<BalanceModel['report'] | { error: string }>(['balance', '--json']);
      const got = r.data;
      if (got && 'error' in got) { page.error = got.error; page.report = null; }
      else if (got) { page.error = ''; page.report = got; }
      else { page.error = r.err || r.text || 'The dispatch service did not answer.'; page.report = null; }
    } catch (e) { page.error = e instanceof Error ? e.message : String(e); page.report = null; }
    if (this.view === 'balance') await this.render();
  }

  private async loadGateStatus(): Promise<void> {
    if (!this.shell.dispatch) { this.gates = []; this.awaiting = []; return; }
    try {
      const result = await this.augur<{ close: number; providers: Array<{ provider: string; state: 'open' | 'closed'; gap: number | null; labels: string[] }>; backlog?: { awaiting: AwaitingItem[] } } | { error: string }>(['gate', 'status', '--json']);
      if (result.data && !('error' in result.data)) { const close = result.data.close; this.gates = result.data.providers.map(provider => ({ ...provider, close })); this.awaiting = result.data.backlog?.awaiting ?? []; }
    } catch { this.gates = []; this.awaiting = []; }
  }

  private async loadRoutes(): Promise<void> {
    const read = this.shell.host.readHomeFile;
    const page = this.routesPage;
    page.canTest = this.shell.dispatch !== undefined;
    page.canAdd = this.engine !== undefined && read !== undefined && this.shell.host.writeHomeFileAtomic !== undefined;
    page.models = this.knownModels();
    try {
      const parsed = parseRoutesText(read ? await read(ROUTES_PATH) : null);
      if (parsed.ok) { page.file = parsed.file; page.error = ''; } else { page.file = null; page.error = parsed.error; }
    } catch (e) { page.file = null; page.error = e instanceof Error ? e.message : String(e); }
    // The service knows which routes it can start; without it running, the page still edits the file.
    page.health = null;
    if (this.shell.dispatch && page.file) {
      try {
        const r = await this.augur<Array<{ name: string; problem: string | null }>>(['routes', '--json']);
        if (Array.isArray(r.data)) page.health = Object.fromEntries(r.data.map((x) => [x.name, x.problem]));
      } catch { /* the service is not running */ }
    }
    if (this.view === 'routes') await this.render();
  }

  private async writeRoutes(name: string, draft: ReturnType<typeof emptyDraft> | null, done: string): Promise<void> {
    const page = this.routesPage, write = this.shell.host.writeHomeFileAtomic;
    if (!page.file || !write) return;
    page.busy = true; page.formError = '';
    await this.render();
    try {
      await write(ROUTES_PATH, writeRoute(page.file, name, draft));
      this.closeRoute();
      page.note = done;
      page.busy = false;
      await this.loadRoutes();
    } catch (e) {
      page.busy = false;
      page.formError = `routes.json was not written. ${e instanceof Error ? e.message : String(e)}`;
      await this.render();
    }
  }

  /** Sends the fixed test prompt through a saved route and waits for the job. The sentence is what the page shows. */
  private async runRouteTest(name: string): Promise<string> {
    if (!this.shell.dispatch) return 'Testing a route needs the desktop app.';
    try {
      const sent = await this.augur<{ id?: string }>(['test', name, '--json']);
      if (!sent.data?.id) return sent.err || 'The service did not accept the test. Start it on the Jobs page first.';
      const id = sent.data.id;
      for (let i = 0; i < 75; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const r = await this.augur<{ job: JobRecord; answer: string | null }>(['result', id, '--json']);
        const job = r.data?.job;
        if (!job || !['completed', 'failed', 'artifact_validation_failed', 'cancelled', 'killed', 'lost'].includes(job.state)) continue;
        if (job.state === 'completed') return `${name} works. The model answered${r.data?.answer ? `: ${r.data.answer.trim().slice(0, 80)}` : '.'}`;
        return `${name} did not work. ${job.reason ?? `The job ended as ${job.state}.`}`;
      }
      return `${name} had not finished after 2.5 minutes. Its job is still on the Jobs page.`;
    } catch (e) { return e instanceof Error ? e.message : String(e); }
  }

  /** Sends the fixed test prompt through a saved route and waits for the job, reporting what came of it in a sentence. */
  private async testRoute(name: string): Promise<void> {
    const page = this.routesPage;
    if (!name || page.testing) return;
    page.testing = true; page.testNote = '';
    await this.render();
    page.testNote = await this.runRouteTest(name);
    page.testing = false;
    await this.render();
  }

  private async saveRoute(): Promise<void> {
    const page = this.routesPage, d = page.draft;
    if (!d || !page.file) return;
    const problem = checkDraft(d, page.file.routes.map((r) => r.name), page.sel === '+');
    if (problem) { page.formError = problem; await this.render(); return; }
    await this.writeRoutes(d.name, d, page.sel === '+' ? `Added ${d.name}.` : `Saved ${d.name}.`);
  }

  private async deleteRoute(): Promise<void> {
    const page = this.routesPage;
    if (page.sel && page.sel !== '+') await this.writeRoutes(page.sel, null, `Deleted ${page.sel}.`);
  }

  /** A form field on the Routes page changed. Only a new adapter redraws the form, since it changes which options are shown. */
  private onRouteField(t: HTMLInputElement): boolean {
    const d = this.routesPage.draft;
    if (!d || (!t.dataset.rt && !t.dataset.rtOpt)) return false;
    if (t.dataset.rtOpt) {
      d.options[t.dataset.rtOpt] = t.value;
      // The key source decides which fields are shown, so a change redraws the form and looks up the key.
      if (t.dataset.rtOpt === 'keySource') { this.routesPage.keyNote = ''; void this.render().then(() => this.refreshKeyState()); }
    }
    else if (t.dataset.rt === 'name') d.name = t.value.trim();
    else if (t.dataset.rt === 'model') d.model = t.value.trim();
    else if (t.dataset.rt === 'notes') d.notes = t.value;
    else if (t.dataset.rt === 'budgetUsd') d.budgetUsd = t.value;
    else if (t.dataset.rt === 'budgetJobs') d.budgetJobs = t.value;
    else if (t.dataset.rt === 'budgetPer') d.budgetPer = t.value;
    else if (t.dataset.rt === 'fallback') d.fallback = t.value;
    else if (t.dataset.rt === 'delegation') d.delegation = t.checked;
    else if (t.dataset.rt === 'adapter') { d.adapter = t.value; this.routesPage.formError = ''; void this.render(); }
    return true;
  }

  private async onClick(e: Event): Promise<void> {
    if ((e.target as Element).closest('augur-node-view')) this.hideNodeTip();
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-action],[data-open],[data-collapse],[data-meter],[data-secret-save],[data-secret-del],[data-set],[data-open-provider],[data-color-reset],[data-signin],[data-rsel],[data-rprov],[data-rfilter],[data-status],[data-bulk],[data-undo],[data-add-model],[data-pause-clear],[data-list-now],[data-job],[data-route],[data-dial],[data-provider-kind]');
    if (!t) return;
    if (this.view === 'setup' && await this.onSetupClick(t)) return;
    if (this.view === 'rules' && await this.onRulesClick(t)) return;
    if (t.dataset.job) {
      if (t.matches('.ledger-row')) this.jobs.rowFocus = t.dataset.job;
      await this.openJob(t.dataset.job); return;
    }
    if (t.dataset.route) { this.openRoute(t.dataset.route); await this.render(); return; }
    if (t.dataset.providerKind) { const add = this.activeAdd(); if (add) { add.form = { ...emptyProviderForm(t.dataset.providerKind), key: '' }; add.picked = true; add.error = ''; await this.render(); return; } }
    if (t.dataset.open) { e.preventDefault(); await this.shell.openUrl(t.dataset.open); return; }
    if (t.dataset.signin) { this.webSessionNotice = null; await this.shell.openSignIn?.(t.dataset.signin); await this.render(); return; }
    if (t.dataset.collapse) {
      const pid = t.dataset.collapse, list = this.config.layout.collapsed;
      this.config.layout.collapsed = list.includes(pid) ? list.filter((x) => x !== pid) : [...list, pid];
      await this.saveConfig(false); await this.render(); return;
    }
    if (t.dataset.meter) { this.toggleMeter(t.dataset.meter); return; }
    if (t.dataset.openProvider) { this.openProvider = this.openProvider === t.dataset.openProvider ? null : t.dataset.openProvider; await this.render(); return; }
    if (t.dataset.set) {
      const v = t.dataset.value!;
      if (t.dataset.set === 'theme') this.config.layout.theme = v as AppConfig['layout']['theme'];
      if (t.dataset.set === 'columns') this.config.layout.columns = v === 'auto' ? 'auto' : (Number(v) as 1 | 2);
      this.applyTheme(); await this.saveConfig(); await this.render(); await this.updateTray(); return;
    }
    if (t.dataset.colorReset) { delete this.provider(t.dataset.colorReset).settings.color; await this.saveConfig(); await this.render(); return; }
    if (t.dataset.secretSave || t.dataset.secretDel) {
      const [pid, key] = (t.dataset.secretSave ?? t.dataset.secretDel)!.split('|') as [string, string];
      const name = `${pid}.${key}`;
      if (t.dataset.secretSave) {
        const input = document.getElementById(`f-${pid}-${key}`) as HTMLInputElement | null;
        const value = input?.value.trim();
        if (!value) return;
        await this.saveProviderKey(pid, key, value);
        if (input) input.value = '';
      } else if (this.engine) await this.engine.deleteSecret(name);
      else await this.shell.deleteSecret(name);
      delete this.keyTests[pid];
      this.keyEpoch[pid] = (this.keyEpoch[pid] ?? 0) + 1;
      await this.refreshSecrets();
      this.savedFlash = t.dataset.secretSave ? 'Key saved' : 'Key removed';
      await this.render();
      setTimeout(() => { this.savedFlash = null; if (this.view === 'settings') void this.render(); }, 1500);
      return;
    }
    switch (t.dataset.action) {
      case 'refresh': if (this.view === 'dashboard') void this.loadShare(); await this.refresh(true); break;
      case 'search': this.openSearch(t); break;
      case 'usage-filter': this.attentionOnly = t.dataset.value === 'needs'; await this.render(); break;
      case 'usage-retry': await this.refresh(true, [t.dataset.value ?? '']); break;
      case 'usage-highest': {
        this.attentionOnly = false;
        this.expanded = t.dataset.value ?? null;
        const pid = this.expanded?.split('|')[0];
        this.config.layout.collapsed = this.config.layout.collapsed.filter(id => id !== pid);
        await this.render();
        this.focusTarget(`meter-${this.expanded}`);
        break;
      }
      case 'usage-credential': await this.openCredential(t); break;
      case 'share-kind': if (this.share.state === 'connected') { this.share.kind = t.dataset.value === 'model' ? 'model' : 'role'; await this.render(); } break;
      case 'share-request': this.openShareRequest(); break;
      case 'share-retry': await this.loadShare(); break;
      case 'open-updates': await this.goToSettings('settings-updates'); break;
      case 'login-begin': await this.beginLogin(t.dataset.value ?? ''); break;
      case 'login-finish': await this.finishLogin(); break;
      case 'login-cancel': this.stopLogin(); await this.render(); this.returnToLoginInvoker(); break;
      case 'login-out': await this.signOutOf(t.dataset.value ?? ''); break;
      case 'update-check': await this.engine?.checkUpdate(); break;
      case 'update-install': await this.installUpdate(); break;
      case 'settings': if (this.firstRun) { if (this.view !== 'setup') await this.openInterview(true); break; } this.leaveJobs(); this.view = 'settings'; await this.loadJobAlertSettings(); await this.render(); break;
      case 'setup-again': await this.openInterview(false); break;
      case 'pair-alone': await this.openInterview(true); break;
      case 'retry-policy': await this.engine?.retryPolicy(); break;
      case 'backlog-approve': { const r = await this.augur(['backlog', 'approve', t.dataset.backlog ?? '', '--yes']); this.awaitingNote = r.code === 0 ? '' : r.err || r.text || 'The approval did not go through.'; await this.loadGateStatus(); await this.render(); break; }
      case 'edit-accept': case 'edit-dismiss': await this.engine?.answerEdit(t.dataset.edit ?? '', t.dataset.action === 'edit-accept'); break;
      case 'rules': this.leaveJobs(); this.view = 'rules'; this.rules.showHistory = false; if (t.dataset.value) this.rules.filter = t.dataset.value as RulesFilter; await this.render(); void this.loadStances(); break;
      case 'rules-view': {
        const mode = t.dataset.value === 'node' ? 'node' : 'list';
        if (mode !== this.rulesMode) { this.rulesMode = mode; await this.render(); }
        break;
      }
      case 'provider-test': {
        const pid = t.dataset.value!, plugin = this.pluginMap().get(pid);
        if (!plugin?.testKey) { await this.refresh(true, [pid]); break; }
        delete this.keyTests[pid];
        const epoch = this.keyEpoch[pid] ?? 0;
        let ok = false;
        try { ok = this.engine ? await this.engine.testProviderKey(pid) : (await plugin.testKey(this.shell.host, this.provider(pid).settings), true); }
        catch { ok = false; }
        if ((this.keyEpoch[pid] ?? 0) === epoch) this.keyTests[pid] = ok;
        await this.render(); break;
      }
      case 'rules-dial': this.rules.dialOpen = !this.rules.dialOpen; this.rules.dialPlan = null; this.rules.dialError = ''; await this.render(); break;
      case 'rules-history': this.rules.showHistory = !this.rules.showHistory; await this.render(); break;
      case 'back': this.leaveJobs(); this.view = 'dashboard'; await this.render(); if (this.share.state !== 'connected') void this.loadShare(); break;
      case 'local': this.leaveJobs(); this.view = 'local'; await this.render(); void this.loadLocalJobs(); break;
      case 'local-machine': this.localSel = t.dataset.value ?? null; await this.render(); break;
      case 'jobs': await this.enterJobs(); break;
      case 'dispatch-tab':
        if (t.dataset.value === 'balance') { this.leaveJobs(); this.view = 'balance'; await this.render(); await this.loadBalance(); }
        else if (t.dataset.value === 'service') { this.leaveJobs(); this.view = 'service'; await this.render(); await this.loadService(); }
        else if (t.dataset.value === 'routes') { this.leaveJobs(); this.view = 'routes'; this.closeRoute(); await this.render(); await this.loadRoutes(); }
        else await this.enterJobs();
        break;
      case 'agent-approval': if (isApprovalLevel(t.dataset.value)) await this.setAgentApproval(t.dataset.value); break;
      case 'dispatch-mode': await this.setDispatchMode(t.dataset.value === 'jobs'); break;
      case 'dispatch-classifier': {
        const r = await this.augur(['config', 'set', 'decision.backend', t.dataset.value ?? 'none']);
        this.servicePage.error = r.code === 0 ? '' : r.err || 'That choice was not accepted.';
        if (r.code === 0) await this.restartService(); else await this.loadService();
        await this.render();
        break;
      }
      case 'service-restart': await this.restartService(); break;
      case 'gateway-add': {
        const tier = this.root.querySelector<HTMLSelectElement>('#gateway-tier')?.value as DataTier | undefined;
        if (tier) await this.updateGateway({ action: 'add', tier });
        break;
      }
      case 'gateway-rotate': case 'gateway-revoke': case 'gateway-unlink': {
        const id = t.dataset.value, action = t.dataset.action?.slice(8) as 'rotate' | 'revoke' | 'unlink';
        if (id && window.confirm(action === 'unlink' ? 'Unlink this gateway user?' : `${action === 'rotate' ? 'Rotate' : 'Revoke'} this gateway key? The current key will stop working.`)) await this.updateGateway({ action, id });
        break;
      }
      case 'gateway-secret': {
        const field = this.root.querySelector<HTMLInputElement>('#gateway-secret');
        if (field?.value) { const value = field.value; field.value = ''; await this.updateGateway({ action: 'secret', value }); }
        break;
      }
      case 'gateway-dismiss': if (this.servicePage.gateway) { delete this.servicePage.gateway.created; await this.render(); } break;
      case 'provider-new': this.openAddProvider(); await this.render(); break;
      case 'provider-close':
        if (this.view === 'setup' && this.setup?.add) {
          this.setup.add = { form: emptyProviderForm(), existing: this.setup.add.existing, picked: false, busy: false, error: '', embedded: true };
          await this.render();
          break;
        }
        this.closeAddProvider(); await this.render(); break;
      case 'provider-list': { const add = this.activeAdd(); if (add) add.picked = false; await this.render(); break; }
      case 'provider-more': { const add = this.activeAdd(); if (add) { add.form.more = !add.form.more; await this.render(); } break; }
      case 'provider-apply': await this.applyAddProvider(); break;
      case 'route-new': this.routesPage.sel = '+'; this.routesPage.draft = emptyDraft(); this.routesPage.formError = ''; this.routesPage.note = ''; this.routesPage.confirmDelete = false; await this.render(); break;
      case 'route-key-save': await this.saveRouteKey(); break;
      case 'route-key-clear': await this.clearRouteKey(); break;
      case 'route-close': this.closeRoute(); await this.render(); break;
      case 'route-save': await this.saveRoute(); break;
      case 'route-test': await this.testRoute(t.dataset.id ?? ''); break;
      case 'route-ask-delete': this.routesPage.confirmDelete = true; await this.render(); break;
      case 'route-delete': await this.deleteRoute(); break;
      case 'job-close': await this.dismissJob(); break;
      case 'jobs-scope': this.jobs.ledger.setScope(t.dataset.value === 'session' ? 'session' : 'all'); await this.jobs.ledger.refresh(this.ledgerTransport()); break;
      case 'jobs-clear': {
        const ledger = this.jobs.ledger;
        for (const input of this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-ledger-filter]')) {
          if (input.dataset.ledgerFilter !== 'session' || ledger.scope !== 'session') input.value = '';
        }
        ledger.filters = {}; ledger.reset(); await ledger.refresh(this.ledgerTransport()); break;
      }
      case 'jobs-closed': this.jobs.ledger.closedExpanded = !this.jobs.ledger.closedExpanded; await this.render(); break;
      case 'jobs-first': this.jobs.ledger.reset(); await this.jobs.ledger.refresh(this.ledgerTransport()); break;
      case 'jobs-next': this.jobs.ledger.nextPage(); await this.jobs.ledger.refresh(this.ledgerTransport()); break;
      case 'jobs-refresh': await this.shell.ledgerCall?.('ledger_refresh').catch(() => undefined); await this.loadJobs(); break;
      case 'service-start': await this.controlService('start'); break;
      case 'job-ask-cancel': this.jobs.cancelConfirm = this.jobs.ledger.detail?.job.id; await this.render(); break;
      case 'job-keep': this.keepJob(); break;
      case 'job-cancel': await this.cancelJob(); break;
      case 'job-copy': {
        const id = this.jobs.ledger.detail?.job.id;
        if (!id) break;
        let note = 'Job ID copied.';
        try { await navigator.clipboard.writeText(id); } catch { note = 'The clipboard was unavailable.'; }
        if (this.jobs.ledger.selected === id) { this.jobs.inspectorNote = note; await this.render(); }
        break;
      }
      case 'theme': {
        const order: AppConfig['layout']['theme'][] = ['system', 'light', 'dark'];
        this.config.layout.theme = order[(order.indexOf(this.config.layout.theme) + 1) % 3]!;
        this.applyTheme(); await this.saveConfig(false); await this.render(); await this.updateTray(); break;
      }
      case 'finish-setup': await this.finishFirstRun(true); break;
      case 'custom-example': {
        const cur = safeParse(this.customDraft);
        this.customDraft = JSON.stringify([...(Array.isArray(cur) ? cur : []), ...CUSTOM_EXAMPLE], null, 2);
        await this.render(); break;
      }
      case 'custom-save': await this.saveCustom(); break;
      case 'sync-pair': {
        const url = await this.engine?.pair();
        if (url) this.showPairCode(url);
        break;
      }
      case 'sync-show': {
        const url = await this.engine?.pairUrl();
        if (url) this.showPairCode(url);
        break;
      }
      case 'sync-scan': {
        const text = await scanQr().catch((err: Error) => { this.scanError = err.message; return null; });
        const link = text ? parsePairing(text) : null;
        if (text && !link) this.scanError = 'That code is not an Augur pairing code. Open Pair a phone in the desktop app and scan the code it shows.';
        if (link && (!replacesPairing(link, this.sync) || window.confirm(pairingQuestion(link, this.sync)))) await this.pairWith(await acceptPairing(this.shell, link));
        await this.render();
        break;
      }
      case 'sync-unpair':
        if (this.engine) { this.pairQr = this.pairUrl = null; await this.engine.unpair(); break; }
        if (this.sync) this.sync = { ...this.sync, channel: '' };
        await Promise.all([this.shell.deleteSecret('sync.key'), this.shell.deleteSecret('sync.writeSecret')]);
        this.pairQr = this.pairUrl = null;
        await this.saveConfig(); await this.render(); break;
      case 'open-export': if (this.config.exportPath) await this.shell.openUrl('file://' + this.config.exportPath); break;
    }
  }

  private showPairCode(url: string): void {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    this.pairUrl = url;
    this.pairQr = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }).replace('<svg ', '<svg style="width:220px;height:220px;background:#fff;border-radius:8px" role="img" aria-label="Pairing code" ');
    void this.render();
  }

  private async saveCustom(): Promise<void> {
    const r = parseCustom(this.customDraft, this.config);
    if ('error' in r) { this.customError = r.error; await this.render(); return; }
    this.customError = '';
    this.config.custom = r.custom;
    this.syncProviderList();
    await this.refreshSecrets();
    await this.saveConfig();
    await this.render();
  }

  /** One alert when a provider starts failing to refresh; it re-arms once that provider refreshes again. */
  private async alertFailedRefreshes(): Promise<void> {
    for (const p of Object.values(this.snapshot?.providers ?? {})) {
      if (!p.error) { this.failedRefresh.delete(p.id); continue; }
      if (!p.stale || this.failedRefresh.has(p.id)) continue;
      this.failedRefresh.add(p.id);
      if (!this.config.alerts.enabled) continue;
      const at = p.fetchedAt ? new Date(p.fetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
      await this.raise([{ id: `refresh.${p.id}.${p.attemptedAt ?? Date.now()}`, kind: 'refresh', severity: 'warn', group: `refresh.${p.id}`, clears: { when: 'refreshed', providerId: p.id },
        title: `${p.name} did not refresh`, body: `Augur keeps showing the numbers from ${at} until a refresh works. ${p.error}` }]);
    }
  }

  private async refreshAutostart(): Promise<void> {
    if (!this.shell.getAutostart) return;
    const enabled = await this.shell.getAutostart().catch(() => null);
    if (enabled == null) return;
    this.autostart = enabled;
    const toggle = this.root.querySelector<HTMLInputElement>('[data-toggle="autostart"]');
    if (toggle) toggle.checked = enabled;
  }

  private async autoInstall(): Promise<void> {
    if (this.update.status === 'available' && !this.update.available?.managedBy && this.config.autoUpdate !== false && document.visibilityState === 'hidden') await this.installUpdate();
  }

  private focusTarget(id: string): void {
    const element = document.getElementById(id);
    if (!element) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'nearest' });
  }

  private async goToSettings(section: string): Promise<void> {
    this.leaveJobs();
    this.view = 'settings';
    await this.render();
    this.focusTarget(section);
    void this.loadJobAlertSettings();
  }

  private showDialog(title: string, body: string, invoker = document.activeElement as HTMLElement | null): HTMLDialogElement {
    const dialog = document.createElement('dialog');
    dialog.className = 'shell-dialog';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<header><h2>${esc(title)}</h2><button type="button" class="icon" data-dialog-close aria-label="Close">${ICON.close}</button></header>${body}`;
    dialog.querySelector('[data-dialog-close]')?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (dialog.returnValue === 'navigate') return;
      const target = invoker?.isConnected ? invoker : invoker?.id ? document.getElementById(invoker.id) : null;
      (target ?? document.getElementById('shell-refresh'))?.focus({ preventScroll: true });
    }, { once: true });
    this.root.after(dialog);
    dialog.showModal();
    return dialog;
  }

  private openSearch(invoker?: HTMLElement): void {
    if (document.querySelector('dialog[open]')) return;
    const dialog = this.showDialog('Search Augur', '<label for="shell-query">Search</label><input type="search" id="shell-query" autocomplete="off" autofocus><div class="search-results"></div><p class="help">Use Up and Down to move, Enter to open, and F5 to refresh outside Search.</p>', invoker);
    const input = dialog.querySelector<HTMLInputElement>('input')!;
    const results = dialog.querySelector<HTMLElement>('.search-results')!;
    const entries: Array<{ label: string; group: string; open: () => void }> = [];
    const add = (group: string, label: string, open: () => void) => entries.push({ group, label, open });
    for (const d of DESTINATIONS) {
      if (document.getElementById(`nav-${d.view}`)) add('Pages', d.label, () => document.getElementById(`nav-${d.view}`)?.click());
    }
    for (const p of this.config.providers) {
      const plugin = this.pluginMap().get(p.id);
      if (!plugin) continue;
      add('Providers', plugin.name, () => {
        if (p.enabled) {
          this.leaveJobs();
          this.attentionOnly = false;
          this.view = 'dashboard';
          void this.render().then(() => this.focusTarget(`provider-${p.id}`));
        } else {
          this.openProvider = p.id;
          void this.goToSettings(`setting-provider-${p.id}`);
        }
      });
    }
    for (const route of (this.routesPage.file?.routes ?? []).map(row => row.name)) {
      add('Routes', route, () => {
        this.leaveJobs();
        this.view = 'routes';
        this.openRoute(route);
        void this.render();
      });
    }
    if (document.getElementById('nav-jobs')) {
      for (const job of this.jobs.ledger.jobs ?? []) add('Jobs', `${job.summary || job.id} (${job.id})`, () => void this.enterJobs(job.id));
    }
    for (const model of this.knownModels()) add('Rules', model, () => {
      this.rulesMode = 'list';
      this.rules.query = model;
      this.rules.filter = 'all';
      document.getElementById('nav-rules')?.click();
    });
    add('Settings', 'Look', () => void this.goToSettings('settings-look'));
    if (this.shell.kind === 'desktop') add('Settings', 'Updates', () => void this.goToSettings('settings-updates'));
    let shown: typeof entries = [], selected = 0;
    const draw = () => {
      const query = input.value.trim().toLowerCase();
      shown = entries.filter(entry => query ? `${entry.label} ${entry.group}`.toLowerCase().includes(query) : entry.group === 'Pages').slice(0, 30);
      selected = 0;
      results.innerHTML = shown.map(({ group, label }, i) => `<button type="button" data-result="${i}"><b>${esc(label)}</b><span>${group}</span></button>`).join('') || '<p>No matches.</p>';
    };
    const open = (i: number) => {
      if (!shown[i]) return;
      dialog.close('navigate');
      shown[i].open();
    };
    input.addEventListener('input', draw);
    results.addEventListener('click', e => {
      const button = (e.target as Element).closest<HTMLButtonElement>('[data-result]');
      if (button) open(Number(button.dataset.result));
    });
    dialog.addEventListener('keydown', e => {
      if (!shown.length) return;
      if (e.key === 'Enter' && e.target === input) { e.preventDefault(); open(selected); }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const active = results.contains(document.activeElement) ? Number((document.activeElement as HTMLElement).dataset.result) : e.key === 'ArrowDown' ? -1 : 0;
      selected = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      results.querySelector<HTMLElement>(`[data-result="${selected}"]`)?.focus();
    });
    draw();
  }

  private async saveProviderKey(pid: string, key: string, value: string): Promise<void> {
    if (this.engine) await this.engine.setProviderKey(pid, key, value);
    else {
      await this.shell.setSecret(`${pid}.${key}`, value);
      this.provider(pid).enabled = true;
      await this.saveConfig(false);
    }
  }

  private async openCredential(button: HTMLElement): Promise<void> {
    const pid = button.dataset.value ?? '', key = button.dataset.fieldKey ?? '';
    const plugin = this.pluginMap().get(pid);
    if (!plugin) return;
    switch (button.dataset.credential) {
      case 'web':
        this.webSessionNotice = `Waiting for ${plugin.name} sign-in.`;
        try { await this.shell.openSignIn?.(key); }
        catch { this.webSessionNotice = 'Could not open sign-in. Try again.'; }
        await this.render();
        break;
      case 'login':
        this.loginInvoker = button.id;
        await this.beginLogin(pid);
        (document.getElementById('login-link') ?? document.getElementById('login-cancel'))?.focus();
        break;
      case 'cli': {
        const command = ({ claude: 'claude auth login', codex: 'codex login', copilot: 'gh auth login' } as Record<string, string>)[pid];
        const help = command ? `Run ${command} on this computer.` : `Sign in to the ${plugin.name} command-line app on this computer.`;
        const dialog = this.showDialog(`Sign in to ${plugin.name}`, `<p>${esc(help)} Then retry the reading here.</p><button type="button" class="btn primary">Retry reading</button>`, button);
        dialog.querySelector('.primary')?.addEventListener('click', () => { dialog.close(); void this.refresh(true, [pid]); });
        break;
      }
      case 'key': {
        const field = plugin.fields.find(f => f.kind === 'secret' && f.key === key);
        if (!field) return;
        const dialog = this.showDialog(`${button.textContent} for ${plugin.name}`,
          `<form><label for="usage-secret">${esc(field.label)}</label><input type="password" id="usage-secret" autocomplete="off" spellcheck="false" required autofocus>${field.help ? `<p>${esc(field.help)}</p>` : ''}<p role="status"></p><button class="btn primary">Save key</button></form>`, button);
        const form = dialog.querySelector('form')!, input = form.querySelector<HTMLInputElement>('input')!, save = form.querySelector('button')!;
        form.addEventListener('submit', e => {
          e.preventDefault();
          const value = input.value.trim();
          if (!value || save.disabled) return;
          save.disabled = true;
          void this.saveProviderKey(pid, key, value).then(async () => {
            input.value = '';
            delete this.keyTests[pid];
            this.keyEpoch[pid] = (this.keyEpoch[pid] ?? 0) + 1;
            dialog.close();
            if (!this.engine) { await this.refreshSecrets(); await this.refresh(true, [pid]); }
          }, () => {
            form.querySelector('[role="status"]')!.textContent = 'Could not save the key. Try again.';
          }).finally(() => { save.disabled = false; });
        });
        break;
      }
    }
  }

  private returnToLoginInvoker(): void {
    if (this.loginInvoker) {
      (document.getElementById(this.loginInvoker) ?? document.getElementById('shell-refresh'))?.focus({ preventScroll: true });
      this.loginInvoker = '';
    }
  }

  private async loadShare(): Promise<void> {
    if (!this.shell.ledgerCall || this.firstRun || this.shareLoading) return;
    const revision = ++this.shareRevision;
    this.shareLoading = true;
    if (this.share.state === 'disconnected' && !this.share.canCheck) {
      this.share = { state: 'checking', canCheck: true };
      if (this.view === 'dashboard') void this.render();
    }
    try {
      const result = await this.shell.ledgerCall('share', { action: 'status' }) as Methods['share']['result'];
      if (revision !== this.shareRevision) return;
      if (result.action !== 'status') throw new Error('Could not read share status.');
      const kind = this.share.state === 'connected' ? this.share.kind : 'role';
      this.share = { state: 'connected', data: result, checkedAt: new Date().toISOString(), kind };
    } catch (error) {
      if (revision !== this.shareRevision) return;
      const unjoined = error instanceof Error && error.message.startsWith('Join a Cogitator share');
      this.share = { state: unjoined ? 'disconnected' : 'unavailable', canCheck: true };
    } finally { if (revision === this.shareRevision) this.shareLoading = false; }
    if (this.view === 'dashboard') await this.render();
  }

  private openShareRequest(): void {
    if (this.share.state !== 'connected' || !this.shell.ledgerCall) return;
    const call = this.shell.ledgerCall.bind(this.shell);
    const { person, device } = this.share.data;
    const dialog = this.showDialog('Request access', '<form><label for="share-want">Role or model name</label><input type="text" id="share-want" maxlength="256" required autofocus><label for="share-note">Note (optional)</label><textarea id="share-note" maxlength="1024"></textarea><p>The share owner receives the name and your note.</p><p role="status"></p><button class="btn primary">Send request</button></form>');
    const form = dialog.querySelector('form')!, want = form.querySelector<HTMLInputElement>('input')!, note = form.querySelector('textarea')!, send = form.querySelector('button')!;
    const feedback = form.querySelector<HTMLElement>('[role="status"]')!;
    const labels = { pending: 'Pending', approved: 'Granted', denied: 'Denied' } as const;
    form.addEventListener('submit', e => {
      e.preventDefault();
      const name = want.value.trim(), text = note.value.trim();
      if (!name || send.disabled) return;
      const requestKey = JSON.stringify([person, device, name]);
      if (this.shareSending.has(requestKey)) { feedback.textContent = 'Sending request...'; return; }
      this.shareSending.add(requestKey);
      send.disabled = true;
      feedback.textContent = 'Checking requests...';
      void (async () => {
        const previous = await call('share', { action: 'requests' }) as Methods['share']['result'];
        if (previous.action !== 'requests') throw new Error('Could not read requests.');
        const existing = previous.requests.find(item => item.want === name)?.state ?? this.shareRequests.get(requestKey);
        if (existing) { feedback.textContent = labels[existing]; return; }
        if (!dialog.open || this.share.state !== 'connected') return;
        const result = await call('share', { action: 'request', want: name, ...(text ? { note: text } : {}) }) as Methods['share']['result'];
        const request = result.action === 'request' ? result.requests.find(item => item.want === name) : null;
        if (!request) throw new Error('Could not read the request result.');
        this.shareRequests.set(requestKey, request.state);
        feedback.textContent = labels[request.state];
      })().catch(() => { feedback.textContent = 'Could not send the request. Try again.'; }).finally(() => { this.shareSending.delete(requestKey); send.disabled = false; });
    });
  }

  private async loadSignIns(): Promise<void> {
    if (this.engine) this.signIns = await this.engine.signInStatus().catch(() => this.signIns);
  }

  private stopLogin(): void {
    clearInterval(this.loginTimer);
    this.loginTimer = undefined;
    this.login = null;
  }

  /** Asks the engine for a sign-in link. Codex also gets a code to type there, and the page checks for its approval every few seconds. */
  private async beginLogin(provider: string): Promise<void> {
    if (!this.engine || !provider) return;
    this.stopLogin();
    const starting: NonNullable<App['login']> = { provider, mode: 'paste', url: '', error: '', busy: true, id: '' };
    this.login = starting;
    await this.render();
    if (this.login !== starting) return;
    try {
      const s = await this.engine.signInBegin(provider);
      if (this.login !== starting) return;
      this.login = { provider, mode: s.mode, url: s.url, ...(s.code ? { code: s.code } : {}), error: '', busy: false, id: s.id };
      if (s.mode === 'device') {
        this.loginEnds = Date.now() + s.expiresInS * 1000;
        this.loginTimer = setInterval(() => void this.pollLogin(), 5000);
      }
    } catch (e) {
      if (this.login !== starting) return;
      this.login = { provider, mode: 'paste', url: '', error: e instanceof Error ? e.message : String(e), busy: false, id: '' };
    }
    await this.render();
  }

  private async finishLogin(): Promise<void> {
    const login = this.login;
    if (!this.engine || !login) return;
    const code = (document.getElementById('login-code') as HTMLInputElement | null)?.value.trim() ?? '';
    if (!code) return;
    login.busy = true;
    try {
      await this.engine.signInComplete(login.id, code);
      await this.signedIn();
    } catch (e) {
      login.busy = false;
      login.error = e instanceof Error ? e.message : String(e);
      await this.render();
    }
  }

  private async pollLogin(): Promise<void> {
    const login = this.login;
    if (!this.engine || !login || login.mode !== 'device' || login.busy) return;
    if (Date.now() > this.loginEnds) { clearInterval(this.loginTimer); login.error = 'The code expired before it was approved. Start the sign-in again.'; await this.render(); return; }
    login.busy = true;
    try {
      if ((await this.engine.signInComplete(login.id)).done) { await this.signedIn(); return; }
      login.busy = false;
    } catch (e) {
      clearInterval(this.loginTimer);
      login.busy = false;
      login.error = e instanceof Error ? e.message : String(e);
      await this.render();
    }
  }

  private async signedIn(): Promise<void> {
    this.stopLogin();
    await this.loadSignIns();
    this.savedFlash = 'Signed in';
    await this.render();
    this.returnToLoginInvoker();
    setTimeout(() => { this.savedFlash = null; if (this.view === 'settings') void this.render(); }, 1500);
  }

  private async signOutOf(provider: string): Promise<void> {
    if (!this.engine || !provider) return;
    await this.engine.signOut(provider).catch(() => undefined);
    await this.loadSignIns();
    await this.render();
  }

  private async installUpdate(): Promise<void> {
    if (!this.shell.installUpdate || this.update.status === 'installing' || this.update.available?.managedBy) return;
    this.update.status = 'installing';
    void this.updateTray();
    this.tip.style.opacity = '0';
    await this.engine?.setInstalling(true);
    await this.render();
    try {
      await this.shell.installUpdate(this.config.updateChannel ?? 'stable');
    } catch {
      this.update.status = 'error';
      void this.updateTray();
      await this.engine?.setInstalling(false);
      await this.render();
    }
  }

  private get device(): string { return this.shell.kind === 'desktop' ? 'desktop' : 'phone'; }

  private async saveRules(): Promise<void> {
    await this.saveConfig(false);
    await this.render();
    if (this.sync?.channel && !this.engine) { clearTimeout(this.rulesTimer); this.rulesTimer = setTimeout(() => void this.syncRules(true), RULES_EDIT_DELAY_MS); }
  }

  private rulesTimer: ReturnType<typeof setTimeout> | undefined;
  private rulesSyncing = false;
  private lastRulesSync = 0;

  /**
   * Merges the paired device's rules into this device's and uploads the result when it differs from what the relay holds. Each field keeps the newer
   * edit, so the two devices end with the same rules whichever of them goes first and a lost upload is repaired by the next comparison.
   */
  private async syncRules(force = false): Promise<void> {
    const link = this.sync;
    if (!link?.channel || !this.config.policy || this.rulesSyncing) return;
    if (!force && Date.now() - this.lastRulesSync < RULES_SYNC_MS) return;
    this.rulesSyncing = true;
    this.lastRulesSync = Date.now();
    try {
      const direct = this.shell.kind === 'pwa';
      const remote = await pullRules(this.shell.host, link, direct);
      const local = this.config.policy;
      const merged = remote ? mergePolicy(local, remote) : local;
      if (JSON.stringify(merged.stamps) !== JSON.stringify(local.stamps) || merged.clock !== local.clock || policyDigest(merged) !== policyDigest(local)) {
        this.config.policy = merged;
        await this.saveConfig(false);
        if (this.view === 'rules' || this.view === 'routes') await this.render();
      }
      if (!remote || policyDigest(merged) !== policyDigest(remote)) await pushRules(this.shell.host, link, merged, direct);
    } catch {
      // The relay was unreachable or refused the write; the next comparison tries again.
    } finally { this.rulesSyncing = false; }
  }

  /** Handles a click on the rules page. Returns false when the click belongs to the shared handler. */
  private async onRulesClick(t: HTMLElement): Promise<boolean> {
    const d = t.dataset, policy = this.config.policy ??= emptyPolicy();
    if (d.rsel !== undefined) { this.rules.sel = d.rsel ? { provider: d.rsel, model: d.rmodel || null } : null; this.rules.addError = ''; await this.render(); return true; }
    if (d.rprov) { const o = this.rules.open; if (o.has(d.rprov)) o.delete(d.rprov); else o.add(d.rprov); await this.render(); return true; }
    if (d.rfilter) { this.rules.filter = d.rfilter as RulesFilter; await this.render(); return true; }
    if (d.status) {
      if (d.value === 'confirmed' && this.ruleDestinations === null) return true;
      const [pid = '', label = ''] = d.status.split('|');
      setModelStatus(policy, pid, label, d.value as ModelEntryStatus, this.device);
      await this.saveRules(); return true;
    }
    if (d.listNow) { void this.engine?.listModels(d.listNow); return true; }
    if (d.pauseClear) { setField(policy, d.pauseClear, undefined, this.device); await this.saveRules(); return true; }
    if (d.undo) { const c = policy.history[Number(d.undo)]; if (c) undoChange(policy, c, this.device); await this.saveRules(); return true; }
    if (d.addModel) {
      const input = document.getElementById('r-add') as HTMLInputElement | null, id = input?.value.trim() ?? '';
      if (!validModelId(id)) { this.rules.addError = RULES_TEXT.badId; await this.render(); return true; }
      const prefix = this.pluginMap().get(d.addModel)?.labelPrefix ?? d.addModel, label = `${prefix}/${id}`;
      const name = this.catalog[d.addModel]?.models.find((x) => x.id === id)?.name;
      if (!addModels(policy, d.addModel, [{ label, id, name }], 'manual').length) { this.rules.addError = RULES_TEXT.listed(id); await this.render(); return true; }
      this.rules.addError = ''; this.rules.open.add(d.addModel); this.rules.sel = { provider: d.addModel, model: label };
      await this.saveRules(); return true;
    }
    if (d.dial) {
      const r = this.rules;
      if (d.dial === 'close') { r.dialOpen = false; r.dialPlan = null; r.dialError = ''; await this.render(); return true; }
      const choices = dialEndChoices(this.snapshot, core.policyProviders(this.config));
      const chosen = r.dialEnd === 'custom' || !choices.length ? null : choices.find((c) => c.value === r.dialEnd) ?? choices[0];
      const until = chosen ? chosen.until : r.dialCustom ? new Date(r.dialCustom).toISOString() : '';
      if (d.dial === 'preview') {
        if (!until || Date.parse(until) <= Date.now()) { r.dialError = RULES_TEXT.future; r.dialPlan = null; } else { r.dialError = ''; r.dialPlan = planDialBack(policy, until); }
        await this.render(); return true;
      }
      if (d.dial === 'apply' && r.dialPlan) {
        for (const item of r.dialPlan.items) setField(policy, item.path, pauseValue(item, r.dialPlan.until), this.device);
        this.rules.note = RULES_TEXT.dialDone(r.dialPlan.items.length, r.dialPlan.until);
        r.dialOpen = false; r.dialPlan = null;
        await this.saveRules(); return true;
      }
      return true;
    }
    if (d.bulk) {
      if (d.bulk === 'confirmed' && this.ruleDestinations === null) return true;
      const picked = [...this.rules.picked].map((k) => k.split('|') as [string, string]);
      const n = picked.length;
      if (d.bulk === 'clear') { this.rules.picked.clear(); this.rules.note = ''; this.rules.bulkTier = ''; this.rules.preview = null; }
      else if (d.bulk === 'preview') {
        const r = previewBulk(policy, this.rules.picked, this.rules.bulkField as BulkPreview['field'], this.rules.bulkValue);
        if ('error' in r) { this.rules.note = r.error; this.rules.preview = null; } else { this.rules.preview = r; this.rules.note = ''; }
        await this.render(); return true;
      }
      else if (d.bulk === 'preview-cancel') { this.rules.preview = null; await this.render(); return true; }
      else if (d.bulk === 'apply-field') {
        const pv = this.rules.preview;
        if (!pv) return true;
        for (const c of pv.changes) setField(policy, c.path, pv.value, this.device);
        this.rules.note = RULES_TEXT.bulkChanged(BULK_FIELDS.find((f) => f.field === pv.field)?.label ?? pv.field, pv.changes.length);
        this.rules.preview = null;
      }
      else if (d.bulk === 'activity') {
        const act = (document.getElementById('r-bulk-act') as HTMLSelectElement).value, level = (document.getElementById('r-bulk-level') as HTMLSelectElement).value;
        for (const [pid, label] of picked) setFieldMany(policy, pid, [label], `activities.${act}`, level === '' ? undefined : level === 'none' ? null : level, this.device);
        this.rules.note = RULES_TEXT.bulkSet(ACTIVITY_LABELS[act as keyof typeof ACTIVITY_LABELS], RULES_TEXT.weightName(level), n);
      } else {
        for (const [pid, label] of picked) setModelStatus(policy, pid, label, d.bulk as ModelEntryStatus, this.device);
        this.rules.note = RULES_TEXT.bulkStatus(d.bulk === 'hidden' ? 'hidden' : 'confirmed', n);
      }
      await this.saveRules(); return true;
    }
    return false;
  }

  /** Handles an edit on the rules page. Returns false for inputs the shared handler owns. */
  /** Pulling the phone app down: read every provider again, pull the desktop's latest, look for newer app files, and reload on them. */
  private async pullRefresh(): Promise<void> {
    await this.refresh(true).catch(() => undefined);
    try { await (await navigator.serviceWorker?.getRegistration())?.update(); } catch { /* offline: the saved files stay */ }
    location.reload();
  }

  /** Back to the main usage view, closing whatever page or detail was open. Every way of opening the panel starts here. */
  private goHome(): void {
    if (this.view === 'jobs') { if (this.jobs.ledger.selected) this.closeJob(); this.leaveJobs(); }
    if (this.view === 'routes') { this.closeAddProvider(); if (this.routesPage.sel) this.closeRoute(); }
    this.rules.showHistory = false; this.rules.sel = null;
    this.view = 'dashboard';
  }

  private async onRulesChange(t: HTMLInputElement): Promise<boolean> {
    const d = t.dataset, policy = this.config.policy ??= emptyPolicy();
    if (d.wait) {
      const [wp = '', wm = ''] = d.wait.split('|'), entry = policy.providers[wp]?.models[wm];
      const now = entry?.rule.useAfter ?? policy.providers[wp]?.defaults.useAfter ?? [];
      const next = t.checked ? [...new Set([...now, t.value])] : now.filter((x) => x !== t.value);
      setField(policy, d.wait, next.length ? next : undefined, this.device);
      await this.saveRules(); return true;
    }
    if (d.pick) { if (t.checked) this.rules.picked.add(d.pick); else this.rules.picked.delete(d.pick); this.rules.note = ''; this.rules.bulkTier = ''; this.rules.preview = null; await this.render(); return true; }
    if (d.dialEnd !== undefined) { this.rules.dialEnd = t.value; this.rules.dialPlan = null; this.rules.dialError = ''; await this.render(); return true; }
    if (d.dialCustom !== undefined) { this.rules.dialCustom = t.value; this.rules.dialPlan = null; this.rules.dialError = ''; return true; }
    if (d.bulkField !== undefined) { this.rules.bulkField = t.value; this.rules.bulkValue = ''; this.rules.preview = null; await this.render(); return true; }
    if (d.bulkValue !== undefined) { this.rules.bulkValue = t.value; this.rules.preview = null; await this.render(); return true; }
    if (d.pickAll) {
      const shown = [...document.querySelectorAll<HTMLInputElement>('[data-pick]')].map((x) => x.dataset.pick!).filter((k) => k.startsWith(`${d.pickAll}|`));
      for (const k of shown) if (t.checked) this.rules.picked.add(k); else this.rules.picked.delete(k);
      this.rules.note = ''; this.rules.bulkTier = ''; this.rules.preview = null;
      await this.render(); return true;
    }
    if (d.bulkTier !== undefined) {
      if (t.value) {
        for (const k of this.rules.picked) { const [pid, label] = k.split('|') as [string, string]; setFieldMany(policy, pid, [label], 'dataTier', t.value, this.device); }
        const n = this.rules.picked.size;
        this.rules.bulkTier = t.value;
        this.rules.note = RULES_TEXT.bulkSet(RULES_TEXT.dataTier, DATA_TIER_LABELS[t.value as DataTier], n);
      }
      await this.saveRules(); return true;
    }
    if (d.pauseMode !== undefined) { this.rules.pauseMode = t.value === 'weights' ? 'weights' : 'off'; await this.render(); return true; }
    if (d.pauseWeight) { this.rules.pauseWeights[d.pauseWeight] = t.value; await this.render(); return true; }
    if (d.pauseUntil || d.pauseMeter) {
      const path = (d.pauseUntil ?? d.pauseMeter)!, pid = path.split('|')[0]!;
      const meter = d.pauseMeter ? pauseResets(this.snapshot, pid).meters.find((x) => x.id === t.value) : undefined;
      const until = d.pauseMeter ? meter?.resetsAt : t.value ? new Date(t.value).toISOString() : null;
      const weights = this.rules.pauseMode === 'weights'
        ? Object.fromEntries(Object.entries(this.rules.pauseWeights).filter(([, v]) => v !== '').map(([a, v]) => [a, v === 'none' ? null : v])) : null;
      if (until) setField(policy, path, { until, weights: weights && Object.keys(weights).length ? weights : null, ...(meter ? { meter: meter.id } : {}) }, this.device);
      if (until) { this.rules.pauseMode = 'off'; this.rules.pauseWeights = {}; }
      await this.saveRules(); return true;
    }
    if (!d.rule) return false;
    const kind = d.kind ?? 'text', v = t.value;
    {
      const value = v === '' ? undefined : kind === 'bool' ? v === 'yes' : kind === 'tri' ? (v === 'yes' ? true : v === 'no' ? false : null) : kind === 'act' && v === 'none' ? null : kind === 'num' ? Number(v) : kind === 'text' ? v.trim() || undefined : v;
      if (kind === 'num' && typeof value === 'number' && !Number.isFinite(value)) return true;
      setField(policy, d.rule, value, this.device);
    }
    await this.saveRules(); return true;
  }

  /** Interview fields. Tracking on a re-run saves at once. On a first run it waits for Apply or Skip. */
  private async onSetupChange(t: HTMLInputElement): Promise<boolean> {
    const setup = this.setup;
    if (!setup) return false;
    const d = t.dataset;
    if (d.setupConfirm !== undefined) { this.setup = setConfirmed(setup, d.setupConfirm, t.checked); await this.render(); return true; }
    if (d.setupTrack !== undefined) {
      const id = d.setupTrack;
      const plugin = this.pluginMap().get(id);
      if (plugin && this.shell.kind === 'pwa' && plugin.needsLocalLogin) return true;
      const pc = this.config.providers.find((p) => p.id === id);
      if (pc) pc.enabled = t.checked;
      this.setup = { ...setup, tracks: setup.tracks.map((tr) => tr.id === id ? { ...tr, enabled: t.checked } : tr) };
      if (!this.firstRun) { await this.saveConfig(); if (!this.engine) void this.refresh(); }
      await this.render();
      return true;
    }
    if (d.setupPay !== undefined) { this.setup = togglePayProvider(setup, d.setupPay, t.checked); await this.render(); return true; }
    if (d.setupProse !== undefined) { this.setup = toggleListModel(setup, 'prose', d.setupProse, t.checked); await this.render(); return true; }
    if (d.setupSecond !== undefined) { this.setup = toggleListModel(setup, 'seatsSecond', d.setupSecond, t.checked); await this.render(); return true; }
    if (d.setupAmount !== undefined) {
      const raw = t.value.trim();
      const n = raw === '' ? null : Number(raw);
      this.setup = setPayAmount(setup, n !== null && Number.isFinite(n) ? n : null);
      await this.render();
      return true;
    }
    if (d.setupFile !== undefined) {
      const file = t.files?.[0];
      if (!file) return true;
      this.setup = loadProfile(setup, await file.text());
      await this.render();
      return true;
    }
    return false;
  }

  private async onChange(e: Event): Promise<void> {
    const t = e.target as HTMLInputElement;
    const d = t.dataset;
    if (d.ledgerFilter) {
      const key = d.ledgerFilter as keyof import('@augur/dispatch-protocol').LedgerQuery;
      if (key === 'session' && this.jobs.ledger.scope === 'session') { this.jobs.ledger.session = t.value.trim(); this.jobs.ledger.reset(); }
      else this.jobs.ledger.setFilter(key, key === 'state' || key === 'kind' ? t.value ? [t.value] : undefined : key === 'from' || key === 'to' ? t.value ? new Date(t.value).getTime() : undefined : t.value.trim());
      await this.jobs.ledger.refresh(this.ledgerTransport()); return;
    }
    if (d.jobAlert) {
      try { await this.shell.ledgerCall?.('ledger_settings_set', { key: d.jobAlert, value: t.type === 'checkbox' ? String(t.checked) : t.value }); this.jobAlertError = ''; }
      catch (error) { this.jobAlertError = (error as Error).message; }
      await this.loadJobAlertSettings(); await this.render(); return;
    }
    if (d.updateChannel !== undefined) {
      this.config.updateChannel = t.value === 'early' ? 'early' : 'stable';
      await this.saveConfig();
      return;
    }
    if (this.view === 'rules' && await this.onRulesChange(t)) return;
    if (this.view === 'routes' && this.onRouteField(t)) return;
    if (d.look === 'serifHeadings' || d.look === 'starfield') {
      this.config.layout[d.look] = t.checked; this.applyTheme(); await this.saveConfig(false); return;
    }
    if (d.nodeEffect) { this.config.layout.nodeView = { sheen: true, animation: true, ticks: true, ...this.config.layout.nodeView, [d.nodeEffect]: t.checked }; await this.saveConfig(false); return; }
    if (this.view === 'service' && await this.onServiceField(t)) return;
    if (this.view === 'setup' && this.setup && await this.onSetupChange(t)) return;
    if (d.toggle) {
      const [kind, pid, key] = d.toggle.split(':');
      if (kind === 'enabled') this.provider(pid!).enabled = t.checked;
      else if (kind === 'setting') this.provider(pid!).settings[key!] = t.checked;
      else if (kind === 'alerts') this.config.alerts.enabled = t.checked;
      else if (kind === 'push') { await this.togglePush(t.checked); return; }
      else if (kind === 'autostart') {
        t.disabled = true;
        try { await this.shell.setAutostart?.(t.checked); }
        finally { await this.refreshAutostart(); t.disabled = false; }
        return;
      }
      else if (kind === 'claude-code' || kind === 'claude-desktop') { await this.engine?.setClaude(kind === 'claude-code' ? 'code' : 'desktop', t.checked); return; }
      else if (kind === 'sharekeys') { if (this.sync) this.sync = { ...this.sync, shareKeys: t.checked }; await this.saveConfig(); return; }
      else if (kind === 'openonlaunch') { this.config.openOnLaunch = t.checked; await this.saveConfig(); return; }
      else if (kind === 'autoupdate') { this.config.autoUpdate = t.checked; await this.saveConfig(); if (t.checked) void this.autoInstall(); return; }
      else if (kind === 'trayupdatepulse') { this.config.trayUpdatePulse = t.checked; void this.updateTray(); await this.saveConfig(); return; }
      await this.saveConfig(); if (kind === 'enabled' && !this.firstRun && !this.engine) void this.refresh(); await this.render(); return;
    }
    if (d.outlet) {
      const [kind, outlet] = d.outlet.split('.') as [AlertKind, Outlet];
      if (this.config.alerts.outlets[kind]) this.config.alerts.outlets[kind][outlet] = t.checked;
      await this.saveConfig(); return;
    }
    if (d.providerRefresh) { this.provider(d.providerRefresh).refreshSeconds = t.value ? Number(t.value) : null; await this.saveConfig(); return; }
    if (d.field) { const [pid, key] = d.field.split('|') as [string, string]; this.provider(pid).settings[key] = t.value; await this.saveConfig(); return; }
    if (d.showHiddenRows !== undefined) { this.config.layout.showHiddenRows = t.checked; await this.saveConfig(); await this.render(); return; }
    if (d.meterVis) {
      const [pid, id] = d.meterVis.split('|') as [string, string];
      const list = this.config.layout.hiddenMeters[pid] ?? [];
      this.config.layout.hiddenMeters[pid] = t.checked ? list.filter((x) => x !== id) : [...new Set([...list, id])];
      await this.saveConfig(); return;
    }
    if (t.matches('[data-color]')) { await this.saveConfig(); await this.render(); return; }
    if (d.sync) {
      const v = t.value.trim();
      if (d.sync === 'relay') {
        if (this.shell.kind === 'pwa') setRelayUrl(v);
        this.sync = { ...this.sync, relay: v, channel: this.sync?.channel ?? '', pwaUrl: this.sync?.pwaUrl ?? '' };
      } else {
        this.sync = { ...this.sync, relay: this.sync?.relay ?? '', channel: this.sync?.channel ?? '', pwaUrl: v };
      }
      await this.saveConfig(); await this.render(); return;
    }
    if (t.matches('[data-hotkey]')) { this.config.hotkey = t.value.trim() || null; await this.applyHotkey(); await this.saveConfig(); await this.render(); return; }
    if (t.matches('[data-chat-url]')) {
      const typed = t.value.trim(), address = webAddress(typed);
      this.chatUrlError = typed && !address ? COMPUTER_TEXT.chatUrlError : '';
      if (!this.chatUrlError) { this.config.chatUrl = address; await this.saveConfig(); }
      await this.render(); return;
    }
    if (t.matches('[data-export]')) {
      this.config.exportPath = t.value.trim() || null;
      await this.saveConfig();
      return;
    }
    if (d.alert) {
      const a = this.config.alerts;
      if (d.alert === 'pct') a.pctThresholds = parsePercents(t.value);
      else if (d.alert === 'idlePct' || d.alert === 'idleHours') { const n = Number(t.value), max = d.alert === 'idlePct' ? 100 : 168; if (t.value !== '' && Number.isFinite(n) && n >= 0 && n <= max) a[d.alert] = n; }
      else if (d.alert.startsWith('ratio:')) { const k = d.alert.slice(6) as 'session' | 'weekly' | 'other'; a.paceRatio[k] = t.value === '' ? null : Number(t.value); }
      else if (d.alert.startsWith('bal:')) { const k = d.alert.slice(4); if (t.value === '') delete a.balanceBelow[k]; else a.balanceBelow[k] = Number(t.value); }
      await this.saveConfig(); return;
    }
  }

  private hideNodeTip(): void { this.tip.style.opacity = '0'; this.tip.classList.remove('rich', 'node-tip'); }

  private onHover(e: MouseEvent): void {
    const target = e.target as Element;
    const chartEl = target.closest?.('svg[data-chart]') as SVGElement | null;
    const tip = this.tip;
    const nodeTip = target.closest('augur-node-view') ? target.closest<HTMLElement>('[data-node-tip]') : null;
    if (nodeTip) {
      tip.textContent = nodeTip.dataset.nodeTip ?? ''; tip.classList.add('rich', 'node-tip');
      const bounds = nodeTip.getBoundingClientRect();
      tip.style.left = Math.max(6, Math.min(bounds.left, innerWidth - tip.offsetWidth - 6)) + 'px';
      tip.style.top = Math.max(6, Math.min(bounds.bottom + 8, innerHeight - tip.offsetHeight - 6)) + 'px';
      tip.style.opacity = '1'; return;
    }
    if (tip.classList.contains('node-tip')) tip.classList.remove('rich', 'node-tip');
    tip.classList.remove('rich');
    if (!chartEl) { tip.style.opacity = '0'; this.root.querySelectorAll('.xhair').forEach((l) => l.setAttribute('opacity', '0')); return; }
    let label = '';
    {
      const pts = JSON.parse(chartEl.dataset.chart!) as Array<[number, number]>;
      const x0 = Number(chartEl.dataset.x0), now = Number(chartEl.dataset.now), L = Number(chartEl.dataset.l), W = Number(chartEl.dataset.w);
      const r = chartEl.getBoundingClientRect();
      const vx = ((e.clientX - r.left) / r.width) * W;
      const t = x0 + ((vx - L) / (W - L)) * (now - x0);
      const near = nearest(pts.map(([s, v]) => [s * 1000, v] as [number, number]), t);
      if (near) {
        label = `${near[1]}% on ${new Date(near[0]).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
        const line = chartEl.querySelector('.xhair')!;
        const x = L + ((near[0] - x0) / (now - x0)) * (W - L);
        line.setAttribute('x1', String(x)); line.setAttribute('x2', String(x)); line.setAttribute('opacity', '0.6');
      }
    }
    if (!label) return;
    tip.textContent = label;
    tip.style.left = Math.min(e.clientX + 10, innerWidth - tip.offsetWidth - 6) + 'px';
    tip.style.top = e.clientY - 26 + 'px';
    tip.style.opacity = '1';
  }
}

function nearest(pts: Array<[number, number]>, t: number): [number, number] | null {
  let best: [number, number] | null = null;
  for (const p of pts) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
  return best;
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

/** iPhone and iPad Safari have no install prompt, so the phone section explains Add to Home Screen. */
function iosInstallHint(): boolean {
  return iosState().iosBrowser;
}

/** Whether this is an iPhone or iPad, and whether it runs as the home-screen app (which keeps storage separate from Safari). */
function iosState(): { iosBrowser: boolean; iosApp: boolean } {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;
  return { iosBrowser: ios && !standalone, iosApp: ios && standalone };
}
