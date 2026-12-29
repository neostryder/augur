export const PAGE_CUE_PORT = 'augur-page-cues';

export function showPageCues(origin, portName, label) {
  if (location.origin !== origin || !document.documentElement || globalThis.augurPageCues) return;
  const port = chrome.runtime.connect({ name: portName });
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.inert = true;
  for (const [property, value] of [
    ['all', 'initial'], ['position', 'fixed'], ['inset', '0'], ['pointer-events', 'none'],
    ['z-index', '2147483647'], ['display', 'block'],
  ]) host.style.setProperty(property, value, 'important');
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = new CSSStyleSheet();
  style.replaceSync(`
    :host {
      --augur-edge: #a99afb;
      --augur-glow: #8064ff9c;
      --augur-ink: #f9f7ff;
      --augur-badge: #221649;
      --augur-font: system-ui, sans-serif;
    }
    .edge { position: absolute; inset: 0; box-shadow: inset 0 0 0 2px var(--augur-edge), inset 0 0 26px var(--augur-glow); }
    .badge {
      position: absolute; inset: auto 14px 14px auto; color: var(--augur-ink); background: var(--augur-badge);
      border: 1px solid var(--augur-edge); border-radius: 999px; padding: 6px 11px 6px 25px;
      font: 650 12px/1.3 var(--augur-font);
    }
    .badge::before {
      content: ''; position: absolute; top: 50%; left: 10px; transform: translateY(-50%);
      width: 7px; height: 7px; background: var(--augur-edge); border-radius: 50%;
    }
    .pointer {
      position: absolute; inset: auto 19px 49px auto; width: 19px; height: 23px;
      filter: drop-shadow(0 0 4px var(--augur-glow));
    }
    .pointer::before, .pointer::after {
      content: ''; position: absolute; inset: 0;
      clip-path: polygon(0 0, 96% 58%, 56% 65%, 43% 100%);
    }
    .pointer::before { background: var(--augur-ink); }
    .pointer::after { inset: 2px 3px 3px 2px; background: var(--augur-badge); }
    .pointer[data-positioned] { inset: 0 auto auto 0; transition: transform 140ms ease-out; }
    @media (prefers-reduced-motion: reduce) { .pointer[data-positioned] { transition: none; } }
    @media (forced-colors: active) {
      .edge { outline: 2px solid Highlight; outline-offset: -2px; }
      .pointer::before { background: CanvasText; forced-color-adjust: none; }
      .pointer::after { background: Highlight; forced-color-adjust: none; }
    }
  `);
  shadow.adoptedStyleSheets = [style];
  const edge = document.createElement('div');
  edge.className = 'edge';
  const badge = document.createElement('div');
  badge.className = 'badge';
  badge.textContent = label;
  const pointer = document.createElement('div');
  pointer.className = 'pointer';
  shadow.append(edge, badge, pointer);
  const cue = {
    pointAt(node) {
      const box = node.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      pointer.hidden = x < 0 || y < 0 || x >= innerWidth || y >= innerHeight;
      if (pointer.hidden) return false;
      pointer.dataset.positioned = '';
      pointer.style.transform = `translate(${x}px, ${y}px)`;
      return true;
    },
  };
  port.onDisconnect.addListener(() => {
    host.remove();
    if (globalThis.augurPageCues === cue) delete globalThis.augurPageCues;
    void chrome.runtime.lastError;
  });
  globalThis.augurPageCues = cue;
  document.documentElement.append(host);
}
