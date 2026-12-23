import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildCopilotHandoff } from './copilot-handoff.js';
import { COPILOT_HANDOFF_COPY as copy } from './copilot-handoff-copy.js';
import { COPILOT_PROVIDER, COPILOT_ROUTES } from './copilot-handoff-routes.js';
import { augurHome, call, policySource, routeFile } from '@augur/augurd';
import { COPILOT_SESSION_FILE, DATA_TIERS } from '@augur/core';
import { stageCopilotRoutes } from './copilot-handoff-setup.js';

declare const __AUGUR_VERSION__: string | undefined;
const workspace = process.env.AUGUR_COPILOT_WORKSPACE;
const state = process.env.AUGUR_COPILOT_STATE;
if (!workspace || !state || !isAbsolute(workspace) || !isAbsolute(state)) throw new Error(copy.configuration);
const location = relative(realpathSync(workspace), realpathSync(process.cwd()));
if (location === '..' || location.startsWith('..' + sep) || isAbsolute(location)) throw new Error(copy.workspace);

if (process.argv.length === 3 && process.argv[2] === '--stage') {
  process.stdout.write(JSON.stringify(await stageCopilotRoutes(augurHome())) + '\n');
  process.exit(0);
}

mkdirSync(state, { recursive: true });
const db = new DatabaseSync(join(state, 'copilot-handoffs.db'));
const home = augurHome();
const policy = policySource(join(home, 'policy.json'));
const server = buildCopilotHandoff(db, typeof __AUGUR_VERSION__ === 'string' ? __AUGUR_VERSION__ : 'dev', (route, tier) => {
  const { label, id } = COPILOT_ROUTES[route];
  const rule = policy.read()?.providers[COPILOT_PROVIDER]?.models[label];
  if (rule?.status !== 'confirmed' || rule.id !== id || (rule.pause && !(Date.parse(rule.pause.until) <= Date.now()))) return false;
  if (rule.askFirst || (tier && DATA_TIERS.indexOf(tier) > DATA_TIERS.indexOf(rule.dataTier))) return false;
  try {
    const entry = JSON.parse(readFileSync(join(home, 'dispatch', 'routes.json'), 'utf8')).routes?.[route];
    return entry?.model === label && entry.adapter === 'm365-handoff';
  } catch { return false; }
}, async observation => {
  if (observation === 'browser_unavailable') return;
  const signedIn = observation === 'verified';
  routeFile(join(home, COPILOT_SESSION_FILE)).update(() =>
    JSON.stringify({ signedIn, ...(signedIn ? {} : { reason: 'signin' }), checkedAt: new Date().toISOString() }));
  await call('engine_call', { method: 'refresh', args: [true, [COPILOT_PROVIDER]] }).catch(() => undefined);
});
server.server.onclose = () => db.close();
await server.connect(new StdioServerTransport());
