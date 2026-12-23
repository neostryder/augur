import type { JobRuntime, RouteConfig, Transport } from '@augur/dispatch-protocol';
import { routeSecretName } from '@augur/dispatch-protocol';

export interface RuntimeCredential {
  keyName: string;
  model: string;
}

export function runtimeCredential(
  name: string | undefined,
  route: RouteConfig,
  routes: Record<string, RouteConfig> | null,
): RuntimeCredential | null | undefined {
  if (route.options?.keySource !== 'runtime-peer') return undefined;
  const provider = route.adapter === 'codex-api-exec' ? 'openai' : route.adapter === 'claude-exec' ? 'anthropic' : null;
  const label = provider === 'openai' ? 'openai-api/' : 'claude-api/';
  const peerName = route.runtimePeer;
  if (!provider || !route.model.startsWith(label) || !name || !peerName || !routes || !Object.hasOwn(routes, peerName)) return null;
  const peer = routes[peerName];
  if (!peer || peer.share || peer.runtimePeer !== name || peer.model !== route.model || peer.adapter !== `${provider}-api`) return null;
  const { keySource, mode, model, baseUrl, headersJson } = peer.options ?? {};
  if (keySource !== 'store' || (mode !== undefined && mode !== 'chat') || typeof model !== 'string' || !model.trim() || typeof baseUrl !== 'string') return null;
  if (headersJson !== undefined) return null;
  const url = URL.parse(baseUrl);
  if (!url || url.username || url.password || url.origin !== `https://api.${provider}.com`) return null;
  return { keyName: routeSecretName(peerName), model };
}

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
