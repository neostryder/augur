import type { ProviderPlugin } from '../types.js';

export const COPILOT_SESSION_SITE = 'm365-copilot';
export const COPILOT_HANDOFF_SITE = 'm365-copilot-handoff';
export const COPILOT_SESSION_FILE = 'copilot-browser-session.json';
export const COPILOT_SIGN_IN_REQUIRED = 'Microsoft 365 Copilot needs you to sign in again. Open Copilot in the browser selected in Augur Settings and use your work account.';

export const m365Copilot: ProviderPlugin = {
  id: COPILOT_SESSION_SITE, name: 'Microsoft 365 Copilot', needsLocalLogin: false, rulesOnly: true,
  refreshSeconds: 900,
  links: {},
  fields: [
    { key: 'browser', label: 'Browser for sign-in checks', kind: 'select', options: ['Handoff', 'Augur'], help: 'By default, Augur checks sign-in using reports from the handoff browser. It can also check sign-in in its own desktop browser.' },
    { key: 'signin', label: 'Sign-in in the Augur browser', kind: 'signin', site: COPILOT_SESSION_SITE, help: 'Sign in with your work account, enable Work IQ, and turn off Temporary Chat.' },
  ],
  async fetch(host, settings, options) {
    const site = settings.browser === 'Augur' ? COPILOT_SESSION_SITE : COPILOT_HANDOFF_SITE;
    const reading = await host.webSession?.(site, { fresh: options?.force === true }).catch(() => null);
    if (reading?.signedIn === false && reading.reason === 'signin') throw new Error(COPILOT_SIGN_IN_REQUIRED);
    if (reading?.signedIn !== true) throw new Error('Augur could not tell whether you are signed in to Microsoft 365 Copilot. Open Copilot in the browser selected in Augur Settings to check.');
    const checkedAt = typeof reading.checkedAt === 'string' && Number.isFinite(Date.parse(reading.checkedAt)) ? reading.checkedAt : undefined;
    return { plan: 'Signed-in browser', meters: [], money: [], notes: { webSessions: { [site]: true }, checkedAt } };
  },
};
