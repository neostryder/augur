import type { JobRuntime, RouteConfig, Transport } from '@augur/dispatch-protocol';

export function routeRuntime(transport: Transport | undefined): JobRuntime | undefined {
  if (transport === 'api') return 'bare';
  if (transport === 'exec' || transport === 'acp') return 'harnessed';
  return undefined;
}

export function routeRuntimes(
  name: string,
  routes: Record<string, RouteConfig>,
  transport: (route: RouteConfig) => Transport | undefined,
): Partial<Record<JobRuntime, string>> {
  const route = Object.hasOwn(routes, name) ? routes[name] : undefined;
  const own = route && routeRuntime(transport(route));
  if (!route || !own) return {};
  const choices: Partial<Record<JobRuntime, string>> = { [own]: name };
  const peerName = route.runtimePeer;
  const peer = peerName && Object.hasOwn(routes, peerName) ? routes[peerName] : undefined;
  if (peer && peer.model === route.model) {
    const other = routeRuntime(transport(peer));
    if (other && other !== own) choices[other] = peerName;
  }
  return choices;
}
