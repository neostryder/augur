import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SITE_ACTION_KINDS = ['interact', 'signIn', 'money', 'tokens'] as const;
type SiteActionKind = typeof SITE_ACTION_KINDS[number];

export interface SiteActionPreview {
  operation: string;
  label: string;
  kind: SiteActionKind;
  account: string;
  amount?: number;
  unit?: string;
}

export type BrowserSiteCommand =
  | { type: 'request'; path: string; body?: string }
  | { type: 'press'; selector: string; label: string }
  | { type: 'fill'; selector: string; label: string; text: string };

interface PreparedSiteAction {
  label: string;
  account: string;
  amount?: number;
  unit?: string;
  execute: (signal: AbortSignal) => Promise<BrowserSiteCommand | void> | BrowserSiteCommand | void;
}

export interface BrowserSiteAction {
  id: string;
  origin: string;
  kind: SiteActionKind;
  prepare: (input: unknown, context: { origin: string; profile: string; tab: number }) => Promise<PreparedSiteAction> | PreparedSiteAction;
}

const plain = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[^\x20-\x7e]/.test(value);
export const validSiteActionId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9._-]{0,63}$/.test(value);

function validOrigin(value: unknown): boolean {
  try {
    const url = new URL(String(value));
    return url.origin === value && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)));
  } catch {
    return false;
  }
}

export async function loadBrowserSiteActions(home: string): Promise<readonly BrowserSiteAction[]> {
  const file = join(home, 'local-browser-actions.mjs');
  if (!existsSync(file)) return [];
  const local = await import(pathToFileURL(file).href);
  if (!Array.isArray(local.browserActions)) throw new Error();
  const ids = new Set<string>();
  for (const action of local.browserActions as BrowserSiteAction[]) {
    if (!action || !validSiteActionId(action.id) || !validOrigin(action.origin) ||
        !SITE_ACTION_KINDS.includes(action.kind) || typeof action.prepare !== 'function') throw new Error();
    const key = JSON.stringify([action.origin, action.id]);
    if (ids.has(key)) throw new Error();
    ids.add(key);
  }
  return local.browserActions;
}

export async function prepareBrowserSiteAction(action: BrowserSiteAction, input: unknown, context: { origin: string; profile: string; tab: number }):
Promise<{ preview: SiteActionPreview; execute: PreparedSiteAction['execute'] }> {
  const prepared = await action.prepare(input, context);
  const paid = action.kind === 'money' || action.kind === 'tokens';
  if (!prepared || !plain(prepared.label, 120) || !plain(prepared.account, 100) || typeof prepared.execute !== 'function') throw new Error();
  if (paid && (!Number.isSafeInteger(prepared.amount) || prepared.amount! <= 0 || !plain(prepared.unit, 32))) throw new Error();
  const preview = {
    operation: action.id, label: prepared.label, account: prepared.account, kind: action.kind,
    ...(paid ? { amount: prepared.amount, unit: prepared.unit } : {}),
  };
  return { preview, execute: signal => prepared.execute(signal) };
}

export function browserSiteCommand(command: BrowserSiteCommand, kind: SiteActionKind, origin: string): BrowserSiteCommand {
  if (command.type === 'request' && plain(command.path, 2_048) && command.path.startsWith('/') &&
      new URL(command.path, origin).origin === origin &&
      (command.body === undefined || (typeof command.body === 'string' && command.body.length <= 8_000))) {
    return { type: command.type, path: command.path, ...(command.body === undefined ? {} : { body: command.body }) };
  }
  if (kind === 'interact' && plain('selector' in command && command.selector, 250) && plain('label' in command && command.label, 150)) {
    if (command.type === 'press') return { type: command.type, selector: command.selector, label: command.label };
    if (command.type === 'fill' && typeof command.text === 'string' && command.text.length <= 2_000) {
      return { type: command.type, selector: command.selector, label: command.label, text: command.text };
    }
  }
  throw new Error();
}
