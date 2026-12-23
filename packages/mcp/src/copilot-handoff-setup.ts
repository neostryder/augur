import { join } from 'node:path';
import type { AppConfig, ProviderAddition, ProviderAdded } from '@augur/core';
import { call, routeFile } from '@augur/augurd';
import { COPILOT_LANDING_PAGE, COPILOT_PROVIDER, COPILOT_ROUTES } from './copilot-handoff-routes.js';

export async function stageCopilotRoutes(home: string) {
  const file = routeFile(join(home, 'dispatch', 'routes.json'));
  function addRoutes(text: string | null): string {
    const config = text ? JSON.parse(text) : { routes: {} };
    config.routes ??= {};
    for (const [name, { label }] of Object.entries(COPILOT_ROUTES)) {
      const existing = config.routes[name];
      if (existing && (existing.adapter !== 'm365-handoff' || existing.model !== label)) {
        throw new Error(`An existing route already uses ${name}.`);
      }
      config.routes[name] = { ...existing, model: label, adapter: 'm365-handoff',
        options: { ...existing?.options, baseUrl: COPILOT_LANDING_PAGE } };
    }
    return JSON.stringify(config, null, 2) + '\n';
  }
  addRoutes(file.read());

  const { state } = await call('engine_state');
  const config = state.config as AppConfig;
  const name = 'Microsoft 365 Copilot';
  const catalog = config.custom.find(def => def.id === COPILOT_PROVIDER);
  if (catalog && (catalog.name !== name || catalog.auth.type !== 'none' || Object.keys(catalog.requests).length)) {
    throw new Error('The Microsoft 365 Copilot provider ID is already in use.');
  }
  const input: ProviderAddition = {
    provider: COPILOT_PROVIDER, name,
    ...(!catalog ? { custom: { id: COPILOT_PROVIDER, name, auth: { type: 'none' }, requests: {}, plan: 'Signed-in browser', links: {} } } : {}),
    models: Object.values(COPILOT_ROUTES).map(model => ({
      ...model, rule: { dataTier: 'sensitive', askFirst: false, output: 'text_only', activities: { research: 'normal', summarize_extract: 'normal', draft_prose: 'normal' } },
    })),
  };
  const added = await call('engine_call', { method: 'addProvider', args: [input] }) as ProviderAdded;
  if (input.models?.some(model => added.labels[model.id] !== model.label)) {
    throw new Error('A Microsoft 365 Copilot model already uses a different label.');
  }
  file.update(addRoutes);
  return { provider: name, routes: Object.keys(COPILOT_ROUTES), added: added.added };
}
