import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildCopilotHandoff } from './copilot-handoff.js';
import { COPILOT_HANDOFF_COPY as copy } from './copilot-handoff-copy.js';

declare const __AUGUR_VERSION__: string | undefined;
const workspace = process.env.AUGUR_COPILOT_WORKSPACE;
const state = process.env.AUGUR_COPILOT_STATE;
if (!workspace || !state || !isAbsolute(workspace) || !isAbsolute(state)) throw new Error(copy.configuration);
const location = relative(realpathSync(workspace), realpathSync(process.cwd()));
if (location === '..' || location.startsWith('..' + sep) || isAbsolute(location)) throw new Error(copy.workspace);

mkdirSync(state, { recursive: true });
const db = new DatabaseSync(join(state, 'copilot-handoffs.db'));
const server = buildCopilotHandoff(db, typeof __AUGUR_VERSION__ === 'string' ? __AUGUR_VERSION__ : 'dev');
server.server.onclose = () => db.close();
await server.connect(new StdioServerTransport());
