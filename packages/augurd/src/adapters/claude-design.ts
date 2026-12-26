import { createHash } from 'node:crypto';
import type { UsageReport } from '@augur/dispatch-protocol';

export const designAccountPattern = /^[a-f0-9]{64}$/;
export const designSessionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

const LIST = 'mcp__claude-artifacts__list_types';
const CREATE = 'mcp__claude-artifacts__create_from_type';
const PUBLISH = 'mcp__claude-artifacts__publish_files';

export interface DesignReceipt { url: string; version: string; files: number }

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function designAccount(auth: unknown): string | null {
  const data = object(auth);
  if (!data || data.loggedIn !== true || data.authMethod !== 'claude.ai' || data.apiProvider !== 'firstParty' ||
      typeof data.orgId !== 'string' || !designSessionPattern.test(data.orgId) || typeof data.email !== 'string' ||
      !data.email.trim().includes('@')) return null;
  return createHash('sha256').update(`${data.orgId.toLowerCase()}\n${data.email.trim().toLowerCase()}`).digest('hex');
}

function artifactUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.origin === 'https://claude.ai' && !url.username && !url.password &&
        /^\/artifact\/[A-Za-z0-9_-]{10,100}$/.test(url.pathname)) return url.origin + url.pathname;
  } catch { /* A malformed URL is never a receipt. */ }
  return null;
}

function* results(content: unknown) {
  if (!Array.isArray(content)) return;
  for (const value of content) {
    const block = object(value);
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try { const record = object(JSON.parse(block.text)); if (record) yield record; } catch { /* Only structured provider results count. */ }
  }
}

function hasDesignTemplate(result: Record<string, unknown>, template: string): boolean {
  return object(result.type)?.slug === template && Array.isArray(result.files) &&
    result.files.includes('artifact-type/reference/design-system-components.md') && result.files.includes('artifact-type/zoom-edit-1.json');
}

function hasCanvasFiles(files: unknown[]): boolean {
  const paths = files.map(file => object(file)?.as).filter((path): path is string => typeof path === 'string');
  return paths.includes('project/canvas.json') && paths.some(path =>
    path.startsWith('project/') && path.endsWith('.dc.html') && !path.includes('\\') &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..'));
}

export function designResult(messages: readonly { type: string; session_id: string; parent_tool_use_id?: string | null;
  parent_agent_id?: string | null; message: unknown }[],
  sessionId: string): { receipt: DesignReceipt | null; usage: UsageReport | null } {
  const templates = new Set<string>();
  const drafts = new Map<string, { url: string; version: string; design: boolean; receipt: DesignReceipt | null }>();
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  const usage = new Map<string, Record<string, unknown>>();
  for (const entry of messages) {
    const message = object(entry.message);
    if (entry.session_id !== sessionId || entry.parent_tool_use_id || entry.parent_agent_id || !Array.isArray(message?.content)) continue;
    if (entry.type === 'assistant' && typeof message.id === 'string' && object(message.usage)) usage.set(message.id, object(message.usage)!);
    for (const value of message.content) {
      const part = object(value);
      if (!part) continue;
      if (entry.type === 'assistant' && part.type === 'tool_use' && typeof part.id === 'string' &&
          [LIST, CREATE, PUBLISH].some(name => part.name === name)) {
        calls.set(part.id, { name: part.name as string, input: object(part.input) ?? {} });
      }
      if (entry.type !== 'user' || part.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
      const call = calls.get(part.tool_use_id);
      calls.delete(part.tool_use_id);
      if (!call || part.is_error === true) continue;
      for (const result of results(part.content)) {
        if (call.name === LIST && Array.isArray(result.types)) {
          for (const template of result.types) {
            const item = object(template);
            if (item?.title === 'Design' && typeof item.slug === 'string') templates.add(item.slug);
          }
          continue;
        }
        const { slug, version } = result, url = artifactUrl(result.url);
        if (typeof slug !== 'string' || typeof version !== 'string' || !/^[a-z0-9_-]{1,100}$/i.test(version) || !url) continue;
        const template = call.input.slug;
        if (call.name === CREATE && typeof template === 'string') {
          const design = templates.has(template);
          if (design || hasDesignTemplate(result, template)) drafts.set(slug, { url, version, design, receipt: null });
          continue;
        }
        const previous = drafts.get(slug);
        if (call.name !== PUBLISH || call.input.slug !== slug || !previous || call.input.base_version !== previous.version ||
            version === previous.version || url !== previous.url) continue;
        const count = result.own_file_count;
        const files = Array.isArray(call.input.files) ? call.input.files : [];
        const design = previous.design || hasCanvasFiles(files);
        const published = design && result.folder_audience === 'owner' && files.length > 0 &&
          typeof count === 'number' && Number.isSafeInteger(count) && count > 0;
        drafts.set(slug, { url, version, design, receipt: published ? { url, version, files: count } : null });
      }
    }
  }
  const sum = (key: string) => [...usage.values()].reduce((total, value) => {
    const n = value[key];
    return total + (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0);
  }, 0);
  const cachedReadTokens = sum('cache_read_input_tokens'), cachedWriteTokens = sum('cache_creation_input_tokens');
  return {
    receipt: drafts.size === 1 ? drafts.values().next().value?.receipt ?? null : null,
    usage: usage.size ? { inputTokens: sum('input_tokens') + cachedReadTokens + cachedWriteTokens,
      outputTokens: sum('output_tokens'), cachedReadTokens, cachedWriteTokens, source: 'reported' } : null,
  };
}
