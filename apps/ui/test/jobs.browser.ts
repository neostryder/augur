import { defaultConfig, type Shell } from '@augur/core';
import { LedgerModel } from '@augur/view-model';
import { LEDGER_STATES, type LedgerJob, type LedgerQuery } from '@augur/dispatch-protocol';
import { App } from '../src/app';
import '../src/styles.css';

const check = (value: unknown, message: string) => { if (!value) throw new Error(message); };
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
let dispose = () => {};
interface FixtureApp {
  jobs: { ledger: LedgerModel };
  shell: Shell;
  view: string;
  drawJobs(): void;
  wireEvents(): void;
  enterJobs(): Promise<void>;
  leaveJobs(): void;
  loadJobs(): Promise<void>;
  openJobNotification(id: string): Promise<void>;
  onPopupShown(): void;
}
let fixture: { app: FixtureApp; root: HTMLElement; queries: LedgerQuery[]; base: LedgerJob; canceled: string[]; offline(value: boolean): void };

export async function prepare(theme = 'light', kind: 'desktop' | 'pwa' = 'pwa'): Promise<void> {
  dispose(); document.body.replaceChildren(); document.body.className = kind === 'desktop' ? 'desktop' : 'served'; document.documentElement.dataset.theme = theme;
  const root = document.createElement('main'), tip = document.createElement('div'); root.id = 'app'; document.body.append(root, tip);
  const now = Date.now();
  const base: LedgerJob = { id: 'delta:1', node: 'delta', localId: '1', kind: 'llm-request', state: 'running', stamp: { sessionId: 'review-42', sessionTitle: 'Review release notes', origin: 'cli', originLabel: 'Terminal', pid: 812 }, attribution: { session: 'stamped', origin: 'stamped', process: 'stamped', host: 'unknown' }, summary: 'Review release metadata', summarySource: 'caller', route: 'local', model: 'local', activity: 'research', createdAt: now - 8000, startedAt: now - 2000, endedAt: null, durationMs: null, updatedAt: now, lastActivityAt: now - 1000, activityLine: 'Output activity', parentId: null, retryOf: null, retriedAs: null, usage: null, exitReason: null, compacted: false };
  const jobs = [base, { ...base, id: 'delta:2', localId: '2', summary: 'Download reference data', kind: 'download' as const, state: 'stalled' as const, activityLine: 'Waiting for bytes' }, { ...base, id: 'charlie:3', node: 'charlie', localId: '3', summary: 'Index archive metadata', state: 'done' as const, stamp: { sessionId: 'archive', origin: 'service' as const }, startedAt: now - 60000, endedAt: now - 30000, durationMs: 30000, compacted: true }];
  const queries: LedgerQuery[] = [];
  Object.assign(base, { name: 'Review release notes', nameSource: 'caller', kind: 'augur-job', usage: { inputTokens: 2500, outputTokens: 850, source: 'reported' } });
  const canceled: string[] = [];
  const matches = (job: LedgerJob, q: LedgerQuery) => (!q.session || q.session === job.stamp.sessionId) && (!q.state || q.state.includes(job.state)) && (!q.kind || q.kind.includes(job.kind)) && (!q.node || q.node === job.node) && (!q.origin || q.origin === job.stamp.origin) && (!q.route || q.route === job.route) && (!q.text || job.summary.toLowerCase().includes(q.text.toLowerCase())) && (!q.from || job.createdAt >= q.from) && (!q.to || job.createdAt <= q.to);
  let offline = false;
  const shell = { kind, served: kind === 'pwa', host: { platform: 'browser' }, ledgerCall: async (method: string, params: LedgerQuery & { id?: string }) => {
    if (offline) throw new Error('The ledger connection is offline.');
    if (method === 'ledger_list') { queries.push(params); return { jobs: jobs.filter(job => matches(job, params)), next: null }; }
    if (method === 'ledger_counts') return Object.fromEntries(LEDGER_STATES.map(state => [state, jobs.filter(job => job.state === state && matches(job, params)).length]));
    if (method === 'ledger_nodes') return [{ node: 'delta', cursor: '2', lastSeenAt: now, unreachableSince: null, gap: { at: now, from: '0', to: '1', retentionDays: 7 } }, { node: 'charlie', cursor: '3', lastSeenAt: now - 30000, unreachableSince: now - 10000 }];
    if (method === 'ledger_changes') return { changes: [], cursor: '3', more: false };
    if (method === 'ledger_get') return { job: jobs.find(job => job.id === params.id), parent: null, children: [], retries: [] };
    if (method === 'cancel') { canceled.push(params.id ?? ''); return { ok: true, state: 'cancel_requested' }; }
    return null;
  } } as unknown as Shell;
  const app = new App(shell, root, tip) as unknown as FixtureApp;
  Object.assign(app, { config: defaultConfig(), view: 'jobs' });
  app.jobs.ledger = new LedgerModel('review-42', () => app.drawJobs());
  app.wireEvents(); await app.enterJobs(); await settle();
  dispose = () => { app.leaveJobs(); app.view = 'dashboard'; root.remove(); tip.remove(); };
  fixture = { app, root, queries, base, canceled, offline: (value: boolean) => { offline = value; } };
  Object.assign(window, { ledgerFixture: fixture });
}

export async function exercise(): Promise<string> {
  await prepare();
  const { app, root, queries, base, canceled, offline } = fixture;
  const q = (selector: string): HTMLElement => { const element = root.querySelector(selector); if (!element) throw new Error('Missing ' + selector); return element; };
  check(q('.ledger-nodes').textContent!.includes('History gap since '), 'The node history gap was missing.');
  check(root.querySelectorAll('.ledger-row').length === 2, 'The session list included another session.');
  q('[data-action="jobs-scope"][data-value="all"]').click(); await settle();
  check(q('[data-action="jobs-closed"]').getAttribute('aria-expanded') === 'false', 'The closed section started expanded.');
  q('[data-action="jobs-closed"]').click(); await settle();
  check(q('[data-action="jobs-closed"]').getAttribute('aria-expanded') === 'true', 'The closed section did not open.');
  check(root.querySelectorAll('.ledger-row').length === 3, 'All jobs did not include the archive.');
  const filter = async (key: string, value: string) => { const input = q('[data-ledger-filter="' + key + '"]') as HTMLInputElement; input.focus(); input.value = value; input.dispatchEvent(new Event('change', { bubbles: true })); await settle(); };
  await filter('state', 'stalled'); check(root.querySelectorAll('.ledger-row').length === 1, 'The state filter did not apply.');
  check((document.activeElement as HTMLElement)?.id === 'ledger-state', 'The filter lost keyboard focus.');
  await filter('state', ''); q('#jobs-filter-toggle').click(); await filter('kind', 'download'); check(root.querySelectorAll('.ledger-row').length === 1, 'The kind filter did not apply.');
  check(q('#jobs-filter-toggle').textContent === 'Filters (1)', 'The advanced filter count was missing.');
  await filter('kind', ''); await filter('node', 'charlie'); check(root.querySelectorAll('.ledger-row').length === 1, 'The node filter did not apply.');
  await filter('node', ''); await filter('origin', 'service'); check(root.querySelectorAll('.ledger-row').length === 1, 'The origin filter did not apply.');
  await filter('origin', ''); await filter('route', 'missing'); check(root.textContent.includes('No jobs are running.'), 'The empty state was missing.');
  await filter('route', ''); await filter('session', 'archive'); check(root.querySelectorAll('.ledger-row').length === 1, 'The session filter did not apply.');
  await filter('session', ''); await filter('text', 'download'); check(root.querySelectorAll('.ledger-row').length === 1, 'The text filter did not apply.');
  await filter('text', ''); await filter('from', '2000-01-01T00:00'); await filter('to', '2099-01-01T00:00');
  const times = queries.at(-1);
  check((times?.from ?? 0) > 0 && (times?.to ?? 0) > (times?.from ?? 0), 'The time filters were not forwarded.');
  q('#jobs-clear').click(); await settle();
  check(!queries.at(-1)?.from && !queries.at(-1)?.to && q('#jobs-filter-toggle').textContent === 'Filters', 'Clear all left filters applied.');
  const before = q('[data-job-timing="delta:1"]').textContent;
  for (let i = 0; i < 15 && q('[data-job-timing="delta:1"]').textContent === before; i++) await new Promise(resolve => setTimeout(resolve, 200));
  check(q('[data-job-timing="delta:1"]').textContent !== before, `The elapsed time did not update from ${before}.`);
  const first = q('[data-job="delta:2"]'), second = q('[data-job="delta:1"]');
  first.focus(); first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  check(document.activeElement === second && second.tabIndex === 0 && first.tabIndex === -1, 'ArrowDown did not select the next row.');
  base.activityLine = 'More output'; await app.loadJobs(); await settle();
  check(document.activeElement === second, 'A live update replaced the focused job row.');
  second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await settle(); check(root.textContent.includes('Session attribution'), 'The detail did not open.');
  check(document.activeElement?.id === 'job-detail-title', 'The inspector heading did not take focus.');
  q('#job-cancel').click(); await settle(); check(canceled.length === 0, 'The first press sent the cancellation.');
  q('#job-cancel').click(); await settle(); check(canceled.join() === '1', 'The cancellation did not use the local ID.');
  check(q('.ledger-inspector').textContent!.includes('Cancel requested'), 'The pending cancellation disappeared before confirmation.');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle(); check(app.jobs.ledger.selected === null, 'Escape did not close the detail.');
  check(document.activeElement === second, 'Escape did not return focus to the job row.');
  offline(true); await app.loadJobs(); await settle(); check(root.textContent.includes('offline'), 'The disconnected state was missing.');
  offline(false); await app.loadJobs(); await settle(); check(!root.textContent.includes('connection is offline'), 'The page did not reconnect.');
  check(!queries.some((query: LedgerQuery) => Object.hasOwn(query, 'prompt')), 'The query included task text.');
  app.shell.kind = 'desktop'; app.shell.served = false;
  await app.openJobNotification('delta:1'); app.onPopupShown(); await settle();
  check(app.view === 'jobs' && app.jobs.ledger.selected === 'delta:1', 'Popup activation replaced the notification job.');
  app.leaveJobs(); return 'ledger browser flows';
}

export async function verifyLayout(theme: string, kind: 'desktop' | 'pwa', wide: boolean): Promise<void> {
  await prepare(theme, kind);
  const cols = document.querySelector<HTMLElement>('.ledger-columns')!;
  const rows = [...document.querySelectorAll<HTMLElement>('.ledger-row')];
  check((getComputedStyle(cols).display === 'grid') === wide, 'The column header did not follow the viewport width.');
  for (const row of rows) {
    const bounds = [...row.children].map(cell => cell.getBoundingClientRect());
    if (wide) for (const [i, cell] of [...cols.children].entries()) check(Math.abs(bounds[i]!.left - cell.getBoundingClientRect().left) < 1, 'A job cell did not align with its header.');
    else check(bounds[0]!.top < bounds[1]!.top, 'The narrow row did not stack below its name.');
  }
  if (matchMedia('(pointer: coarse)').matches) {
    const targets = [...document.querySelectorAll('.ledger-page :is(button, input, select, summary)')].filter(control => control.getClientRects().length);
    check(targets.every(control => control.getBoundingClientRect().height >= 44), 'A Jobs touch target was shorter than 44 px.');
  }
  check(document.documentElement.scrollWidth <= innerWidth, 'The Jobs list overflowed horizontally.');
  rows.find(row => row.dataset.job === 'delta:1')?.focus();
}

export function verifyInspector(wide: boolean): void {
  const main = document.querySelector<HTMLElement>('.ledger-main')!;
  const detail = document.querySelector<HTMLElement>('.ledger-inspector')!;
  check(Math.abs(detail.getBoundingClientRect().width - (wide ? 360 : detail.parentElement!.clientWidth)) < 1, 'The inspector width did not match the viewport layout.');
  check((getComputedStyle(main).display !== 'none') === wide, 'The list was visible with narrow detail open.');
  check(detail.querySelector('h2')?.textContent === 'Review release notes', 'The inspector title did not use the job name.');
  check(document.documentElement.scrollWidth <= innerWidth, 'The Jobs inspector overflowed horizontally.');
}
