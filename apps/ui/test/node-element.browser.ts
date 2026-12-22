import { emptyPolicy, migrateConfig, undoChange, type ModelEntry, type ProviderSnapshot, type Shell } from '@augur/core';
import { initialNodeState, NODE_TEXT } from '@augur/view-model';
import { App } from '../src/app';
import { registerNodeView, type NodeModel } from '../src/views/node-view';
import '../src/styles.css';
import '../src/node-view.css';

const check = (condition: unknown, message: string): void => { if (!condition) throw new Error(message); };
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const key = (target: Element, value: string, extra = {}): void => { target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra })); };
const pointer = (target: EventTarget, type: string, x = 0, y = 0, pointerType = 'touch'): void => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerType })); };
const drag = (source: Element, target: Element): void => {
  source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: new DataTransfer() }));
  target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
  target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
  source.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
};
const click = (target: Element, detail = 0): void => { target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail })); };
let dispose = (): void => {};

function fixture(wiring = false, tab: NodeModel['node']['tab'] = 'weight') {
  dispose(); document.body.replaceChildren();
  const config = migrateConfig({}); config.policy = emptyPolicy(); config.policy.balance = { profile: 'neutral' };
  const entry = (id: string): ModelEntry => ({ id, source: 'manual', status: 'confirmed', firstSeen: '', rule: {} });
  config.policy.providers.openrouter = { defaults: { dataTier: 'regulated', activities: { write_code: 'normal', review_code: 'often' }, askFirst: false }, models: { 'openrouter/terra': entry('terra'), 'openrouter/luna': entry('luna') } };
  const m: NodeModel = { config, held: [], providers: [], plugins: new Map(), snapshot: null, dark: true, policyError: null, sel: { provider: 'openrouter', model: 'openrouter/terra' }, query: '', filter: 'all', open: new Set(), picked: new Set(), showHistory: false, addError: '', note: '', bulkTier: '', bulkField: 'cost', bulkValue: '', preview: null, dialOpen: false, dialEnd: '', dialCustom: '', dialPlan: null, dialError: '', pauseMode: 'off', pauseWeights: {}, catalog: { openrouter: { fetchedAt: '', models: [{ id: 'new' }] } }, listing: new Set(), canList: false, mode: 'node', node: { ...initialNodeState(), tab } };
  const root = document.createElement('div'), tip = document.createElement('div'); document.body.append(root, tip);
  let saves = 0, renders = 0;
  const app = new App({ kind: 'desktop', host: { platform: 'windows' } } as Shell, root, tip) as any;
  Object.assign(app, { config, snapshot: null, catalog: m.catalog, nodeState: m.node, view: 'rules', rulesMode: 'node', nodeSel: m.sel });
  app.saveRules = async () => { saves++; }; app.render = async () => { renders++; };
  if (wiring) app.wireEvents();
  registerNodeView();
  const node = document.createElement('augur-node-view') as HTMLElement & { model: NodeModel; activity: string; openSwitcher(): void };
  const edits: Array<{ path: string; value: unknown }> = [], selections: unknown[] = [], adds: unknown[] = [];
  node.addEventListener('node-edit', event => edits.push((event as CustomEvent).detail));
  node.addEventListener('node-select', event => selections.push((event as CustomEvent).detail));
  node.addEventListener('node-add', event => adds.push((event as CustomEvent).detail));
  root.append(node); node.model = m;
  dispose = () => { app.view = 'dashboard'; root.remove(); tip.remove(); };
  const q = <T extends Element = HTMLElement>(selector: string): T => { const found = node.querySelector<T>(selector); if (!found) throw new Error(`Missing element: ${selector}`); return found; };
  const redraw = (): void => { node.model = { ...m, node: app.nodeState, sel: app.nodeSel }; };
  return { app, m, node, root, tip, q, redraw, edits, selections, adds, saves: () => saves, renders: () => renders };
}

export async function run(name: string): Promise<string> {
  const f = fixture(['add refusal', 'copy undo', 'suggest undo', 'Ctrl K drafts', 'Ctrl K drag', 'activity shortcuts', 'tooltip scope', 'search inputs', 'search Escape', 'drag roundtrip', 'drop refusals', 'last removal', 'remove controls', 'restore recheck'].includes(name), name === 'Ctrl K drafts' ? 'behavior' : 'weight');
  const { node, q, edits, m, app } = f;
  switch (name) {
    case 'drag roundtrip': {
      const policy = m.config.policy!, entry = policy.providers.openrouter!.models['openrouter/terra']!, before = structuredClone(entry.rule);
      check(q('.nv-math').getAttribute('draggable') === 'true' && q('.nv-chips button').getAttribute('draggable') === 'true', 'Mix models must provide native HTML drag sources.');
      drag(q('.nv-math'), q('.nv-tray'));
      check(entry.rule.activities?.write_code === null && policy.history.length === 1 && f.saves() === 1, 'Removing by drag must use the existing policy edit path once.');
      check(q('.nv-preview').textContent === NODE_TEXT.removed && app.nodeNote === NODE_TEXT.removed, 'Removal must announce its result.');
      undoChange(policy, policy.history.at(-1)!, 'test'); check(JSON.stringify(entry.rule) === JSON.stringify(before), 'One undo must restore removal including inheritance.');
      drag(q('.nv-math'), q('.nv-tray')); f.redraw();
      drag(q('[data-node-add="openrouter/terra"]'), q('.nv-gauge'));
      check(q('#nv-action-message').textContent === NODE_TEXT.restoreActivity && entry.rule.activities?.write_code === null, 'Restoring an excluded activity must ask before changing it.');
      click(q('[data-node-answer="ok"]'));
      check(entry.rule.activities?.write_code === 'normal' && app.nodeNote === NODE_TEXT.added, 'Confirmed restore must add at Normal and announce the result.');
      undoChange(policy, policy.history.at(-1)!, 'test'); check(entry.rule.activities?.write_code === null, 'One undo must restore the exclusion.');
      drag(q('[data-node-add="openrouter/new"]'), q('.nv-gauge'));
      check(policy.providers.openrouter!.models['openrouter/new']?.status === 'unreviewed', 'A new drag addition must remain unreviewed.');
      check(app.nodeNote === NODE_TEXT.awaitingReview, 'A new model must announce its pending review.'); break;
    }
    case 'drop refusals': {
      const policy = m.config.policy!, entry = policy.providers.openrouter!.models['openrouter/terra']!;
      for (const test of ['duplicate', 'pause', 'activity', 'absent']) {
        entry.rule = test === 'pause' ? { pause: { until: '2099-01-01T00:00:00Z', weights: null } } : test === 'activity' ? { activities: { write_code: null }, askFirst: true } : {};
        f.redraw();
        const source = q(`[data-node-add="openrouter/${test === 'absent' ? 'new' : 'terra'}"]`);
        source.focus(); drag(source, q(test === 'absent' ? '.nv-tray' : '.nv-gauge'));
        check(node.querySelector('.nv-action') && !node.querySelector('[data-node-answer="cancel"]'), 'An impossible drop must show an explanatory OK dialog.');
        check(document.activeElement?.matches('[data-node-answer="ok"]'), 'The dialog must take focus.');
        key(q('[data-node-answer="ok"]'), 'Tab'); check(document.activeElement?.matches('[data-node-answer="ok"]'), 'The one-button dialog must trap Tab.');
        key(q('[data-node-answer="ok"]'), 'Tab', { shiftKey: true }); check(document.activeElement?.matches('[data-node-answer="ok"]'), 'The one-button dialog must trap Shift Tab.');
        check(policy.history.length === 0 && f.adds.length === 0, 'Impossible drops must not edit policy or emit adds.');
        click(q('[data-node-answer="ok"]')); check(document.activeElement === source && !q('.nv-layout').hasAttribute('inert'), 'OK must restore focus and background interaction.');
      }
      break;
    }
    case 'last removal': {
      const policy = m.config.policy!, entry = policy.providers.openrouter!.models['openrouter/terra']!;
      policy.providers.openrouter!.models['openrouter/luna']!.rule.activities = { write_code: null }; f.redraw();
      const source = q<HTMLElement>('.nv-chips button'); source.focus(); drag(source, q('.nv-tray'));
      check(q('#nv-action-message').textContent === NODE_TEXT.lastModel && policy.history.length === 0, 'Removing the last model must ask first.');
      key(q('[data-node-answer="ok"]'), 'Tab', { shiftKey: true }); check(document.activeElement?.matches('[data-node-answer="cancel"]'), 'The confirmation must wrap backward.');
      key(q('[data-node-answer="cancel"]'), 'Tab'); check(document.activeElement?.matches('[data-node-answer="ok"]'), 'The confirmation must wrap forward.');
      key(q('[data-node-answer="ok"]'), 'Escape'); check(policy.history.length === 0 && !node.querySelector('.nv-action') && document.activeElement === source, 'Escape must cancel and restore focus.');
      drag(source, q('.nv-tray')); click(q('[data-node-answer="cancel"]')); check(policy.history.length === 0, 'Cancel must preserve the last model.');
      drag(source, q('.nv-tray')); click(q('[data-node-answer="ok"]'));
      check(entry.rule.activities?.write_code === null && policy.history.length === 1 && q('.nv-preview').textContent === NODE_TEXT.removed, 'OK must remove the final model once.');
      undoChange(policy, policy.history.at(-1)!, 'test'); check(entry.rule.activities?.write_code === undefined, 'The final removal must be undoable.'); break;
    }
    case 'remove controls': {
      const policy = m.config.policy!, entry = policy.providers.openrouter!.models['openrouter/terra']!;
      key(q('.nv-chips [data-node-drag="openrouter/terra"]'), 'Delete'); check(entry.rule.activities?.write_code === null && edits.length === 1, 'Delete must use the removal edit path.');
      undoChange(policy, policy.history.at(-1)!, 'test'); f.redraw();
      click(q('[data-node-remove]')); check(entry.rule.activities?.write_code === null && edits.length === 2, 'The remove button must use the same path.');
      undoChange(policy, policy.history.at(-1)!, 'test'); f.redraw();
      const source = q('.nv-math'); source.dispatchEvent(new DragEvent('dragstart', { bubbles: true })); node.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
      check(entry.rule.activities?.write_code === undefined && edits.length === 2, 'A cancelled native drag must not remove anything.'); break;
    }
    case 'restore recheck': {
      const policy = m.config.policy!, entry = policy.providers.openrouter!.models['openrouter/terra']!;
      entry.rule.activities = { write_code: null }; f.redraw();
      drag(q('[data-node-add="openrouter/terra"]'), q('.nv-gauge'));
      entry.rule.askFirst = true; click(q('[data-node-answer="ok"]'));
      check(entry.rule.activities.write_code === null && policy.history.length === 0 && !!q('#nv-action-message').textContent, 'Confirmation must recheck the other rules before restoring.');
      click(q('[data-node-answer="ok"]'));
      await app.addNodeModels(['openrouter/terra'], true);
      check(entry.rule.activities.write_code === null && policy.history.length === 0, 'The app must independently recheck confirmed additions.'); break;
    }
    case 'search inputs': {
      const search = q<HTMLInputElement>('#nv-catalog-search'), ring = q('.nv-ring'), panel = q('.nv-panel');
      search.focus(); search.value = 'LUNA'; search.setSelectionRange(1, 3, 'backward'); search.dispatchEvent(new Event('input', { bubbles: true }));
      check(q('#nv-catalog-search') === search && document.activeElement === search && search.selectionStart === 1 && search.selectionEnd === 3 && search.selectionDirection === 'backward', 'Model search must preserve the input and selection.');
      check(node.querySelectorAll('[data-node-add]').length === 1 && q('[data-node-add]').getAttribute('data-node-add') === 'openrouter/luna', 'Model results must update on input.');
      search.value = 'zzzz'; search.dispatchEvent(new Event('input', { bubbles: true }));
      check(q('.nv-catalog').textContent === NODE_TEXT.noModelMatch, 'An empty model search must explain the result.');
      check(q('.nv-ring') === ring && q('.nv-panel') === panel && f.renders() === 0, 'Search must preserve the dial and panel.');
      node.openSwitcher(); const activities = q<HTMLInputElement>('#nv-activity-search');
      activities.value = 'REVIEW_code'; activities.setSelectionRange(2, 5); activities.dispatchEvent(new Event('input', { bubbles: true }));
      check(q('#nv-activity-search') === activities && document.activeElement === activities && activities.selectionStart === 2 && activities.selectionEnd === 5, 'Activity search must preserve its input and selection.');
      check(node.querySelectorAll('.nv-activity-results button').length === 1 && q('.nv-activity-results button').getAttribute('data-node-activity') === 'review_code', 'Activity search must handle case and punctuation.'); break;
    }
    case 'search Escape': {
      const search = q<HTMLInputElement>('#nv-catalog-search'); search.focus(); search.value = 'luna'; search.dispatchEvent(new Event('input', { bubbles: true })); key(search, 'Escape');
      check(search.value === '' && app.nodeState.query === '' && app.view === 'rules' && document.activeElement === search, 'Escape must clear model search without leaving rules.');
      key(search, 'Escape'); check(app.view === 'rules', 'Empty model search must keep Escape local.');
      node.openSwitcher(); const activities = q<HTMLInputElement>('#nv-activity-search'); activities.value = 'zzzz'; activities.dispatchEvent(new Event('input', { bubbles: true }));
      key(activities, 'Escape'); check(activities.value === '' && node.querySelector('.nv-switch'), 'First Escape must clear activity search.');
      key(activities, 'Escape'); check(!node.querySelector('.nv-switch') && app.view === 'rules', 'Next Escape must close the switcher.'); break;
    }
    case 'mode swap': {
      const render = (App.prototype as any).render.bind(app);
      app.rulesMode = 'list'; await render();
      const old = f.root.firstElementChild;
      let draws = 0;
      const descriptor = Object.getOwnPropertyDescriptor(customElements.get('augur-node-view')!.prototype, 'model')!;
      Object.defineProperty(customElements.get('augur-node-view')!.prototype, 'model', { ...descriptor, set(value) {
        check(f.root.firstElementChild === old, 'The old page must remain during preparation.');
        check(!(this as HTMLElement).isConnected, 'The first draw must happen off the live DOM.');
        draws++; descriptor.set!.call(this, value);
      } });
      try { app.rulesMode = 'node'; await render(); } finally { Object.defineProperty(customElements.get('augur-node-view')!.prototype, 'model', descriptor); }
      const ready = f.root.querySelector('augur-node-view')!;
      check(draws === 1 && ready.querySelector('.nv-ring') && ready.querySelector('.nv-panel'), 'The swap must contain one complete draw.');
      check(getComputedStyle(ready.querySelector('.nv-ring')!).animationName === 'none', 'Redraws must not restart an entrance animation.');
      const renders = f.renders(); await app.onClick({ target: f.root.querySelector('[data-action="rules-view"][data-value="node"]') });
      check(f.renders() === renders, 'Selecting the current mode must not render again.'); break;
    }
    case 'drag commit':
      pointer(q('[data-node-edge]'), 'pointerdown'); pointer(document, 'pointermove', 40); pointer(document, 'pointerup', 40);
      check(edits.length === 1 && edits[0]!.value === 'often', 'A drag must commit one detent once.');
      check(!m.config.policy!.providers.openrouter!.models['openrouter/terra']!.rule.activities, 'The preview must preserve inheritance.'); break;
    case 'drag cancel':
      pointer(q('[data-node-edge]'), 'pointerdown'); pointer(document, 'pointermove', 40); pointer(document, 'pointercancel', 40);
      check(edits.length === 0 && q('[data-node-edge]').getAttribute('aria-valuetext') === 'Normal', 'Cancel must restore the original level.'); break;
    case 'click without movement':
      pointer(q('[data-node-edge]'), 'pointerdown'); pointer(document, 'pointerup');
      check(edits.length === 0, 'A stationary click must preserve inheritance.'); break;
    case 'keyboard slider':
      key(q('[data-node-edge]'), 'ArrowRight'); key(q('[data-node-edge]'), 'ArrowRight');
      check(edits.length === 0, 'Keyboard steps must wait for the idle gap.');
      await wait(400); check(edits.length === 1 && edits[0]!.value === 'preferred', 'Keyboard steps must commit together.');
      key(q('[data-node-edge]'), 'ArrowLeft'); await wait(400); check(edits.length === 2, 'An idle gap must start another entry.'); break;
    case 'range keyboard': {
      const range = q<HTMLInputElement>('#nv-level');
      for (const value of ['3', '4']) { key(range, 'ArrowRight'); range.value = value; range.dispatchEvent(new Event('input', { bubbles: true })); range.dispatchEvent(new Event('change', { bubbles: true })); }
      check(range.getAttribute('aria-valuetext') === 'Preferred', 'The range must announce its current level.');
      check(edits.length === 0, 'Range steps must wait for the idle gap.'); await wait(400);
      check(edits.length === 1 && edits[0]!.value === 'preferred', 'Range steps must commit together.'); break;
    }
    case 'tab arrows':
      q<HTMLElement>('#nv-tab-weight').focus(); key(q('#nv-tab-weight'), 'ArrowRight');
      check(document.activeElement?.id === 'nv-tab-data' && q('#nv-tab-data').getAttribute('aria-selected') === 'true', 'Arrow keys must select and focus the next tab.');
      key(q('#nv-tab-data'), 'End'); check(document.activeElement?.id === 'nv-tab-behavior', 'End must select the last tab.'); break;
    case 'ring arrows': {
      check(node.querySelectorAll('.nv-slice > path[tabindex="0"]').length === 1 && node.querySelectorAll('.nv-label[tabindex]').length === 0, 'The ring must use one slice tab stop.');
      const first = q<HTMLElement>('.nv-slice > path[tabindex="0"]'); first.focus(); key(first, 'ArrowRight');
      check(document.activeElement?.id !== first.id && document.activeElement?.matches('.nv-slice > path'), 'Arrows must move focus between slices.');
      check(node.querySelectorAll('[data-node-edge][tabindex="0"]').length === 1, 'The selected edge must remain reachable.'); break;
    }
    case 'Escape':
      pointer(q('[data-node-edge]'), 'pointerdown'); pointer(document, 'pointermove', 40); key(q('[data-node-edge]'), 'Escape'); pointer(document, 'pointerup');
      check(edits.length === 0, 'Escape must cancel the drag.');
      q<HTMLElement>('#nv-activity').focus(); node.openSwitcher(); key(q('#nv-activity-search'), 'Escape');
      check(!node.querySelector('.nv-switch') && document.activeElement?.id === 'nv-activity', 'Escape must close and restore focus.'); break;
    case 'focus trap': {
      node.openSwitcher(); const search = q<HTMLInputElement>('#nv-activity-search'); search.value = 'zzzz'; search.dispatchEvent(new Event('input', { bubbles: true }));
      key(q('#nv-activity-search'), 'Tab', { shiftKey: true }); check(document.activeElement?.matches('[data-node-switch="close"]'), 'Shift Tab from search must wrap to Close.');
      key(q('[data-node-switch="close"]'), 'Tab'); check(document.activeElement?.id === 'nv-activity-search', 'Tab must wrap to search.');
      click(q('[data-node-switch="close"]')); check(document.activeElement?.matches('.nv-phone-search'), 'Close must restore a live control.'); break;
    }
    case 'long press': {
      const slice = q('[data-node-select]'); pointer(slice, 'pointerdown'); await wait(450);
      check(node.querySelector('[role="tooltip"]'), 'A touch hold must show the tooltip.'); pointer(slice, 'pointerup'); click(slice, 1);
      check(f.selections.length === 0 && !node.querySelector('.nv-touch-tip'), 'The held touch click must be suppressed.'); break;
    }
    case 'outside release':
      pointer(q('[data-node-select]'), 'pointerdown'); await wait(450); pointer(document, 'pointerup'); click(q('[data-node-select]'));
      check(f.selections.length === 1 && !node.querySelector('.nv-touch-tip'), 'An outside release must allow the next keyboard click.'); break;
    case 'cancel and blur':
      for (const event of ['pointercancel', 'blur']) {
        pointer(q('[data-node-select]'), 'pointerdown'); await wait(450);
        if (event === 'blur') window.dispatchEvent(new Event('blur')); else pointer(document, event);
        check(!node.querySelector('.nv-touch-tip'), 'Cancellation must remove the held tooltip.'); click(q('[data-node-select]'));
      }
      check(f.selections.length === 2, 'Cancellation must preserve keyboard selection.'); break;
    case 'mouse hold':
      pointer(q('[data-node-select]'), 'pointerdown', 0, 0, 'mouse'); await wait(450); pointer(document, 'pointerup', 0, 0, 'mouse'); click(q('[data-node-select]'), 1);
      check(f.selections.length === 1 && !node.querySelector('.nv-touch-tip'), 'A mouse hold must select normally.'); break;
    case 'node selection':
      m.sel = null; node.model = m; check(m.sel === null && f.selections.length === 0, 'Initial node selection must leave list selection alone.'); break;
    case 'catalog tap':
      click(q('[data-node-add="openrouter/new"]')); check(f.adds.length === 0, 'A catalog tap must select a candidate.');
      click(q('[data-node-confirm-add]')); check(f.adds.length === 1, 'Add must work without drag events.'); break;
    case 'drag feedback': {
      const item = q('[data-node-add]'); item.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
      m.config.policy!.providers.openrouter!.defaults.askFirst = true;
      q('.nv-gauge').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true }));
      check(!!q('.nv-preview').textContent && q('.nv-preview').textContent !== NODE_TEXT.preview, 'A refused hover must explain the rule.');
      node.dispatchEvent(new DragEvent('dragend', { bubbles: true })); check(q('.nv-preview').textContent === NODE_TEXT.preview, 'Drag end must clear refusal feedback.');
      m.nodeNote = NODE_TEXT.refuseTier; node.model = m; node.activity = 'review_code'; check(q('.nv-preview').textContent === NODE_TEXT.preview, 'Activity changes must clear refusal feedback.'); break;
    }
    case 'add refusal': {
      const rules = m.config.policy!.providers.openrouter!, entry = rules.models['openrouter/terra']!;
      entry.rule.activities = { write_code: 'preferred' };
      await app.addNodeModels(['openrouter/terra']); check(entry.rule.activities.write_code === 'preferred' && app.nodeNote, 'Existing levels must not be overwritten.');
      for (const rule of [{ askFirst: true }, { pause: { until: '2099-01-01T00:00:00Z', weights: null } }, { activities: { write_code: null } }]) {
        rules.defaults.activities = {}; entry.rule = rule as ModelEntry['rule']; await app.addNodeModels(['openrouter/terra']);
        check(app.nodeNote && entry.rule.activities?.write_code !== 'normal', 'Refused additions must explain and preserve their rule.');
      }
      entry.rule = {}; entry.status = 'unreviewed'; await app.addNodeModels(['openrouter/terra']); check(app.nodeNote && entry.status === 'unreviewed', 'Unreviewed entries must remain refused.');
      rules.defaults.askFirst = true; await app.addNodeModels(['openrouter/new']); check(app.nodeNote && !rules.models['openrouter/new'], 'A refused default must also block new catalog entries.');
      rules.defaults.askFirst = false; entry.status = 'confirmed';
      app.snapshot = { schema: 1, generatedAt: new Date().toISOString(), providers: { openrouter: { meters: [{ id: 'week', usedPct: 100 }], money: [] } } };
      await app.addNodeModels(['openrouter/terra']); check(app.nodeNote && !entry.rule.activities?.write_code, 'An expended entry must remain out of the catalog.'); break;
    }
    case 'copy undo': {
      node.dispatchEvent(new CustomEvent('node-copy', { bubbles: true, detail: { activity: 'review_code' } }));
      const policy = m.config.policy!; check(policy.history.length === 1 && f.saves() === 1, 'Copy must make one entry and save.');
      check(Object.values(policy.providers.openrouter!.models).every(entry => entry.rule.activities?.write_code === 'often'), 'Copy must edit every source entry.');
      undoChange(policy, policy.history[0]!, 'test'); check(Object.values(policy.providers.openrouter!.models).every(entry => entry.rule.activities?.write_code === undefined), 'One undo must restore the whole copy.'); break;
    }
    case 'suggest undo': {
      m.config.policy!.providers.cogitator = { defaults: { dataTier: 'regulated', askFirst: false }, models: {} };
      m.catalog.cogitator = { fetchedAt: '', models: ['gemma-4-12b', 'gemma-4-e4b-it-qat', 'gemma-4-e2b-it-qat'].map(id => ({ id })) };
      app.nodeState.activity = 'summarize_extract'; node.dispatchEvent(new CustomEvent('node-suggest', { bubbles: true }));
      const policy = m.config.policy!, entries = Object.values(policy.providers.cogitator!.models);
      check(entries.length === 3 && entries.every(entry => entry.status === 'unreviewed'), 'Suggestions must add three unreviewed entries.');
      check(policy.history.length === 1 && f.saves() === 1, 'Suggestions must record one history entry and save.');
      undoChange(policy, policy.history[0]!, 'test'); check(entries.every(entry => entry.status === 'hidden' && !entry.rule.activities?.summarize_extract), 'One undo must remove the whole suggestion from use.'); break;
    }
    case 'Ctrl K drafts':
      for (const tab of ['behavior', 'data']) {
        m.node.tab = tab as NodeModel['node']['tab']; node.model = m;
        const fields = [...node.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-rule][type="text"],textarea[data-rule]')];
        check(fields.length > 0, 'The fixture must include draft fields.'); for (const input of fields) input.value = 'pending text';
        fields[0]!.focus(); key(fields[0]!, 'k', { ctrlKey: true }); check(node.querySelector('.nv-switch'), 'Ctrl K must open search.');
        click(q('[data-node-switch="close"]')); check(fields.every(input => input.isConnected && input.value === 'pending text'), 'Search must preserve effort, notes, and country drafts.');
      }
      check(f.renders() === 0, 'Ctrl K must leave the root intact.'); break;
    case 'Ctrl K drag':
      pointer(q('[data-node-edge]'), 'pointerdown'); pointer(document, 'pointermove', 40); key(q('[data-node-edge]'), 'k', { ctrlKey: true }); pointer(document, 'pointerup', 40);
      check(edits.length === 1 && edits[0]!.value === 'often' && f.renders() === 0, 'Ctrl K must preserve an active drag.'); break;
    case 'activity shortcuts':
      key(q('#nv-activity'), ']'); check(app.nodeState.activity === 'review_code', 'Right bracket must step forward.');
      key(q('#nv-activity'), '['); check(app.nodeState.activity === 'write_code', 'Left bracket must step backward.');
      key(q('#nv-catalog-search'), ']'); check(app.nodeState.activity === 'write_code', 'Typing brackets must preserve the activity.'); break;
    case 'tooltip scope': {
      const outside = document.createElement('button'); f.root.append(outside); f.tip.style.opacity = '1';
      await app.onClick({ target: outside }); check(f.tip.style.opacity === '1', 'Clicks outside the node view must preserve other tooltips.');
      outside.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); check(f.tip.style.opacity === '1', 'Focus outside the node view must preserve other tooltips.');
      app.onHover({ target: q('[data-node-tip]') }); check(f.tip.classList.contains('node-tip'), 'Node hover must use the custom tooltip.');
      q('[data-node-tip]').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); check(!f.tip.classList.contains('rich'), 'Node focus dismissal must remove its classes.');
      await app.onClick({ target: q('[data-node-select]') }); check(!f.tip.classList.contains('rich') && !f.tip.classList.contains('node-tip'), 'Node dismissal must remove its classes.');
      check(!node.querySelector('[data-node-tip][title]'), 'Node controls must use only the custom tooltip.'); break;
    }
    case 'phone layout': {
      const layout = q('.nv-layout'); check(layout.tagName === 'MAIN', 'The layout must preserve its main landmark.');
      check(![...node.querySelectorAll('.nv-chips button span')].some(span => span.textContent === '0%'), 'Mix chips must include only active entries.');
      check(q('[data-node-edge]').getBoundingClientRect().width >= 24 && getComputedStyle(q('[data-node-edge]')).opacity === '1', 'Phone edges must have a visible touch target.');
      check(q('#nv-level').getAttribute('aria-label') === 'terra: Level' && q('#nv-level').getAttribute('aria-valuetext') === 'Normal', 'The range must label its subject and level.'); break;
    }
    case 'phone focus':
      node.openSwitcher(); click(q('[data-node-switch="close"]')); check(document.activeElement?.matches('[data-node-switch="open"]'), 'Close must focus an activity control.'); break;
    case 'popup bounds': {
      let size: number[] = []; app.shell.setPopupSize = async (...value: number[]) => { size = value; }; app.shell.maxPopupHeight = async () => 600;
      await app.sizePopup(); check(size[0]! <= screen.availWidth && size[1]! <= 600, 'The popup must fit the available screen.'); break;
    }
    case 'null level':
      m.config.policy!.providers.openrouter!.models['openrouter/terra']!.rule.activities = { write_code: null }; node.model = m;
      check(q('output').textContent === NODE_TEXT.notAllowed && q('#nv-level').getAttribute('aria-valuetext') === NODE_TEXT.notAllowed, 'A blocked level must not read Normal.'); break;
    case 'blocked chips':
      m.config.policy!.providers.openrouter!.models['openrouter/terra']!.status = 'hidden'; node.model = m;
      check(node.querySelectorAll('.nv-chips button').length === 1 && !q('.nv-chips').textContent?.includes('terra'), 'Mix chips must omit hidden entries.');
      m.config.policy!.providers.openrouter!.models['openrouter/luna']!.rule.askFirst = true; node.model = m;
      check(node.querySelectorAll('.nv-chips button').length === 0, 'Mix chips must omit refused entries.'); break;
    default: throw new Error(`Unknown case: ${name}`);
  }
  return name;
}

/** Runs the same renderer and delegated events the native popup uses at 400 x 560. */
export async function exerciseUsage(theme: 'dark' | 'light', kind: 'desktop' | 'pwa'): Promise<string> {
  dispose();
  document.body.replaceChildren();
  document.body.className = kind;
  const root = document.createElement('div'), tip = document.createElement('div');
  root.id = 'app'; document.body.append(root, tip);
  const config = migrateConfig({ layout: { theme } });
  const providers = ['codex', 'minimax', 'grok'];
  config.providers = config.providers.filter(p => providers.includes(p.id));
  config.layout.collapsed = ['minimax'];
  const at = new Date(Date.now() - 7200e3).toISOString();
  const reset = new Date(Date.now() + 8040e3).toISOString();
  const rows: Record<string, ProviderSnapshot> = {
    codex: { id: 'codex', name: 'Codex', ok: true, stale: false, error: null, fetchedAt: at, plan: 'Pro', meters: [
      { id: 'session', label: 'Current session', usedPct: 62, resetsAt: reset, windowKind: 'session', windowSeconds: 18000 },
      { id: 'week', label: 'Weekly', usedPct: 78, resetsAt: new Date(Date.now() + 3 * 86400e3).toISOString(), windowKind: 'weekly', windowSeconds: 604800 },
    ], money: [] },
    minimax: { id: 'minimax', name: 'MiniMax', ok: false, stale: true, error: 'Sign in again or update the key', credentialIssue: 'rejected',
      fetchedAt: at, meters: [{ id: 'month', label: 'Monthly', usedPct: 41 }], money: [] },
    grok: { id: 'grok', name: 'Grok', ok: false, stale: true, error: 'Sign in again or update the key', credentialIssue: 'session',
      fetchedAt: at, meters: [{ id: 'week', label: 'Weekly SuperGrok limit', usedPct: 37, resetsAt: reset }], money: [] },
  };
  let saved = 0, online = true, sent = 0;
  let finishStop!: () => void;
  const stopped = new Promise<void>(resolve => { finishStop = resolve; });
  const serviceCommands: string[] = [];
  let startup = true;
  const changes: boolean[] = [];
  let startCode = 0;
  const popup: number[][] = [];
  const shell = {
    kind, host: { platform: kind === 'desktop' ? 'windows' : 'browser' },
    async setSecret(name: string) { if (name === 'minimax.apiKey') saved++; },
    async saveConfig() {},
    ...(kind === 'desktop' ? { async setPopupPinned() {}, async installUpdate() {}, async maxPopupHeight() { return 560; }, async setPopupSize(...size: number[]) { popup.push(size); },
      async getAutostart() { return startup; },
      async setAutostart(on: boolean) { changes.push(on); startup = on; },
      async dispatch(args: string[]) {
        if (args[0] === 'service' && (args[1] === 'stop' || args[1] === 'start')) {
          serviceCommands.push(args.join(' '));
          if (args[1] === 'stop') await stopped;
          else if (startCode) return { code: startCode, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
      async ledgerCall(method: string, params: { action: string; want?: string }) {
        if (method !== 'share') return null;
        if (!online) throw new Error('The share could not be reached.');
        if (params.action === 'requests') return { action: 'requests', requests: [] };
        if (params.action === 'request') { sent++; return { action: 'request', requests: [{ want: params.want, state: 'pending' }] }; }
        return { action: 'status', person: 'Example workshop', device: 'Popup', grants: [
          { id: 'Summarize', kind: 'role', state: 'ready', serving: 'backup', detail: 'Primary is busy', usage: { day: 0, week: 7 } },
          { id: 'Field notes', kind: 'model', state: 'loading', serving: null, detail: '' },
        ] };
      } } : {}),
  } as unknown as Shell;
  const app = new App(shell, root, tip) as unknown as {
    config: typeof config;
    snapshot: { schema: 1; generatedAt: string; providers: typeof rows };
    update: { version: string; status: string; available: { version: string }; changes: null };
    render(): Promise<void>; applyTheme(): void; wireEvents(): void; loadShare(): Promise<void>;
    refresh(): Promise<void>; refreshSecrets(): Promise<void>;
  };
  app.config = config;
  app.snapshot = { schema: 1, generatedAt: at, providers: rows };
  app.refresh = async () => app.render();
  app.refreshSecrets = async () => {};
  if (kind === 'desktop') app.update = { version: '1.20.0', status: 'available', available: { version: '1.21.0' }, changes: null };
  app.applyTheme(); app.wireEvents(); await app.render(); await app.loadShare();
  await document.fonts.ready;

  const q = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const result = document.querySelector<T>(selector);
    if (!result) throw new Error(`Missing ${selector}`);
    return result;
  };
  // The fixture cannot resize its window, so a popup that asks for a wider one is measured against that width.
  check(document.documentElement.scrollWidth <= Math.max(innerWidth, popup.at(-1)?.[0] ?? 0), 'The Usage page must fit the viewport.');
  check(q('#strip .name').getBoundingClientRect().right <= q('#shell-search').getBoundingClientRect().left, 'Header controls must leave room for the wordmark.');
  check(q('#provider-codex .usage-ring').querySelectorAll('circle').length === 4, 'The two meter rings must both render.');
  check(q('#provider-minimax').classList.contains('collapsed') && q('#provider-minimax circle[stroke-dasharray="2 5"]'), 'A collapsed expired card must keep its dashed gauge.');
  check(q('#provider-codex .meter-reset').textContent === 'Resets in 2 h 14 m', 'A near reset must use compact relative time.');
  check(!q('#provider-codex .meter-reset').closest('button')!.querySelector('.meter-reset')!.hasAttribute('title'), 'The full reset must appear in the meter row.');

  const cardAction = q<HTMLButtonElement>('#card-credential-minimax');
  cardAction.focus(); await app.render();
  check(document.activeElement === cardAction, 'A reading update must preserve the focused card action.');
  cardAction.click();
  const password = q<HTMLInputElement>('#usage-secret');
  password.value = 'fixture-value'; password.focus();
  await app.render();
  check(document.activeElement === password && password.value.length > 0, 'A reading update must preserve key entry focus and draft.');
  q<HTMLFormElement>('.shell-dialog form').requestSubmit();
  await wait(30);
  check(saved === 1 && document.activeElement === cardAction, 'Saving from Usage must write to the provider and return focus.');

  if (kind === 'desktop') {
    const [width, height] = popup.at(-1) ?? [0, 0];
    check(q('#app').dataset.usageFit !== '1' ? width > 400 && height <= 560 : height <= 560, 'The popup must add a column before it scrolls.');
    check(q('#shell-update').dataset.action === 'update-install', 'The header update control must install in one click.');
    const login = document.createElement('input');
    login.type = 'checkbox';
    login.dataset.toggle = 'autostart';
    root.append(login);
    window.dispatchEvent(new Event('focus')); await wait(0);
    check(login.checked, 'The startup control must reflect the system setting.');
    startup = false;
    window.dispatchEvent(new Event('focus')); await wait(0);
    check(!login.checked && changes.length === 0, 'An external change must not trigger a startup write.');
    login.click(); await wait(0);
    check(login.checked && changes.join() === 'true', 'Only an explicit click may enable startup.');
    login.remove();
    const restart = q<HTMLButtonElement>('#shell-restart');
    check(restart.previousElementSibling === q('#shell-update') && restart.dataset.action === 'service-restart', 'Usage must place the service restart action beside Update.');
    check(restart.textContent === 'Restart' && restart.getAttribute('aria-label') === 'Restart service', 'Restart must have a visible and accessible label.');
    restart.click(); await wait(0);
    check(restart.disabled && restart.getAttribute('aria-busy') === 'true' && restart.textContent === 'Restarting', 'Restart must show that it is busy while the service stops.');
    restart.click();
    check(serviceCommands.join() === 'service stop --json', 'A click while busy must leave the first restart in progress.');
    finishStop(); await wait(0);
    check(serviceCommands.join() === 'service stop --json,service start --json', 'Restart must stop and start the service.');
    check(!restart.disabled && q('.restart-note[role="status"]').textContent === 'Restarted. Jobs that were running kept going.', 'Usage must show the service restart note.');
    startCode = 1;
    restart.click(); await wait(0);
    check(!restart.disabled && q('.restart-note[role="alert"]').textContent === 'The service did not start again.', 'Usage must show the service restart error.');
    check(q('.usage-share').textContent?.includes('Serving backup') && q('.usage-share').textContent?.includes('24 h'), 'Connected roles must show serving and reported counts.');
    q('#share-model').click(); await wait(0);
    check(q('.usage-share').textContent?.includes('Field notes') && !q('.usage-share').textContent?.includes('24 h'), 'Unreported model counts must be omitted.');
    q('#share-request').click();
    q<HTMLInputElement>('#share-want').value = 'new-role';
    q<HTMLFormElement>('.shell-dialog form').requestSubmit(); await wait(20);
    q<HTMLFormElement>('.shell-dialog form').requestSubmit(); await wait(20);
    check(sent === 1 && q('.shell-dialog [role="status"]').textContent === 'Pending', 'A duplicate request must show its current state.');
    q<HTMLDialogElement>('dialog').close(); await wait(0);
    online = false; await app.loadShare();
    check(q('.usage-share').textContent?.includes('Not connected') && !q('.usage-share').textContent?.includes('Field notes'), 'A disconnected share must hide the previous response.');
    online = true; await app.loadShare();
  } else {
    check(!document.getElementById('shell-restart'), 'The phone must omit Restart when its shell cannot control the service.');
    check(q('#provider-grok').textContent?.includes('Sign in on desktop') && !document.getElementById('shell-pin'), 'The phone must explain where to renew the session.');
    const size = q('#shell-refresh').getBoundingClientRect();
    check(size.width >= 44 && size.height >= 44, 'Touch targets must be at least 44 pixels.');
  }
  q('#shell-search').click();
  const search = q<HTMLInputElement>('#shell-query');
  search.value = 'MiniMax'; search.dispatchEvent(new Event('input', { bubbles: true }));
  key(search, 'ArrowDown');
  check(document.activeElement?.textContent?.includes('MiniMax'), 'Arrow keys must move into search results.');
  const searchDialog = q<HTMLDialogElement>('dialog');
  const closed = new Promise<void>(resolve => searchDialog.addEventListener('close', () => resolve(), { once: true }));
  searchDialog.close(); await closed;
  check(document.activeElement?.id === 'shell-search', 'Closing search must return focus.');
  check(document.fonts.check('500 14px "Instrument Sans"') && document.fonts.check('500 21px Newsreader'), 'The bundled faces must load.');
  window.scrollTo(0, 0);
  return 'usage browser flows';
}

export function prepareNativeDrag(): { from: { x: number; y: number }; to: { x: number; y: number } } {
  const f = fixture(true);
  f.m.sel = { provider: 'openrouter', model: 'openrouter/luna' }; f.app.nodeSel = f.m.sel; f.node.model = f.m;
  window.scrollTo(0, 180);
  const svg = f.q<SVGSVGElement>('.nv-ring'), matrix = svg.getScreenCTM()!;
  const from = new DOMPoint(264, 372).matrixTransform(matrix), tray = f.q('.nv-tray').getBoundingClientRect();
  (window as any).nativeDragFixture = f;
  return { from: { x: from.x, y: from.y }, to: { x: tray.left + 25, y: tray.top + 20 } };
}

export function checkNativeDrag(): void {
  const f = (window as any).nativeDragFixture;
  check(f.m.config.policy.providers.openrouter.models['openrouter/terra'].rule.activities?.write_code === null, 'A native mouse drag must remove the dragged slice even when another model was selected.');
  check(f.edits.length === 1, 'A native drag must commit once.');
  delete (window as any).nativeDragFixture;
}
