import { EXIT_CODES } from '@augur/dispatch-protocol';
import type { ShareChanges, ShareCommand, ShareResult, ShareStatus } from '@augur/dispatch-protocol';
import type { Io } from './cli.js';

export const SHARE_HELP = `augur share join <code> [--device <name>] [--replace]   join a Cogitator share and sync its routes
augur share sync                                      update the routes from the share grants
augur share status [--json]                           show live grant status
augur share fallback <role-or-route> <route>          set a fallback for a share route
augur share fallback <role-or-route> --clear          remove a share route fallback
augur share request <role|model> [--note <text>]       ask for a grant
augur share requests                                  list grant requests
augur share leave                                     revoke this device and remove its routes`;

const COLORS: Record<ShareStatus['state'], number> = { ready: 32, loading: 36, busy: 33, unavailable: 31 };

function statusLine(grant: ShareStatus, color: boolean): string {
  const state = color ? `\x1b[${COLORS[grant.state]}m${grant.state}\x1b[0m` : grant.state;
  const usage = grant.usage && `${grant.usage.day} in 24 hours, ${grant.usage.week} in 7 days`;
  return [grant.id + ' (' + grant.kind + ')', state, grant.serving, grant.detail, usage].filter(Boolean).join(' | ');
}

function changesText(result: ShareChanges): string[] {
  const lines: string[] = [];
  if (result.added.length) lines.push('Added routes: ' + result.added.join(', ') + '.');
  if (result.removed.length) lines.push('Removed routes whose grants ended: ' + result.removed.join(', ') + '.');
  if (result.skipped.length) lines.push('Could not add routes: ' + result.skipped.join(', ') + '.');
  for (const { source, route } of result.droppedFallbacks ?? []) lines.push(`Cleared fallback for ${source}: ${route} is no longer a route.`);
  if (result.cleanupPending) lines.push('Previous share credentials still need removal. Unlock the system key store and run augur share sync again.');
  return lines;
}

function command(rest: string[], flags: Map<string, string | true>): ShareCommand | null {
  const [action, value, extra, trailing] = rest;
  const device = flags.get('device'), note = flags.get('note'), clear = flags.get('clear');
  if (action === 'fallback' && value && trailing === undefined) {
    if (extra && clear === undefined) return { action, source: value, route: extra };
    if (extra === undefined && clear === true) return { action, source: value, route: null };
    return null;
  }
  if (extra !== undefined) return null;
  if (action === 'join' && value && device !== true) return { action, code: value, ...(device !== undefined ? { device } : {}), ...(flags.get('replace') === true ? { replace: true } : {}) };
  if (action === 'request' && value && note !== true) return { action, want: value, ...(note !== undefined ? { note } : {}) };
  if (value !== undefined) return null;
  if (action === 'sync' || action === 'status' || action === 'requests' || action === 'leave') return { action };
  return null;
}

export async function shareCmd(rest: string[], flags: Map<string, string | true>, io: Io, say: (human: string, data: unknown) => void, run: (input: ShareCommand) => Promise<ShareResult>): Promise<number> {
  const input = command(rest, flags);
  if (!input) { io.err(SHARE_HELP + '\n'); return EXIT_CODES.usage; }
  const result = await run(input);
  switch (result.action) {
    case 'join': {
      const ready = result.routes.length ? 'Routes: ' + result.routes.join(', ') + '.' : 'The share has no usable routes.';
      say([`Joined the Cogitator share as ${result.person} on ${result.device}.`, ready, ...changesText({ ...result, added: [] })].join('\n'), result);
      break;
    }
    case 'sync': say(changesText(result).join('\n') || 'The share routes are up to date.', result); break;
    case 'fallback': say(result.route ? `Fallback for ${result.source}: ${result.route}.` : `Cleared fallback for ${result.source}.`, result); break;
    case 'leave': say('Left the Cogitator share.' + (result.removed.length ? '\nRemoved routes: ' + result.removed.join(', ') + '.' : ''), result); break;
    case 'status': {
      const color = (io.stdoutTty ?? io.interactive) === true && !flags.has('json') && !Object.hasOwn(io.env, 'NO_COLOR') && io.env.TERM !== 'dumb';
      const grants = result.grants.map(grant => statusLine(grant, color));
      say([`Cogitator share for ${result.person} on ${result.device}.`, ...(grants.length ? grants : ['The share has no grants.'])].join('\n'), result);
      break;
    }
    case 'request':
    case 'requests': say(result.requests.map(request => [request.want, request.state, request.ownerNote ?? request.note].filter(Boolean).join(' | ')).join('\n') || 'There are no grant requests.', result); break;
  }
  return EXIT_CODES.completed;
}
