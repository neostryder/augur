// Readers for the files Augur writes (policy.json, usage.json) and the user's route registry, cached by modification time and size.
import { readFileSync, statSync } from 'node:fs';
import type { PolicyFile } from '@augur/core';
import { BUDGET_PERIODS, resolveLabel, withSplitPools } from '@augur/dispatch-protocol';
import type { RouteBudget, RouteConfig, UsageSnapshot } from '@augur/dispatch-protocol';
import { shareRoute } from './share.js';

class JsonSource<T> {
  /** Modification time and size together: two writes inside one timestamp tick still differ in length. */
  private stamp = ''; private value: T | null = null;
  constructor(private path: string, private check: (v: unknown) => T | null) {}
  read(): T | null {
    let stamp: string;
    try { const st = statSync(this.path); stamp = `${st.mtimeMs}:${st.size}`; } catch { this.stamp = ''; return this.value = null; }
    if (stamp === this.stamp) return this.value;
    try { this.value = this.check(JSON.parse(readFileSync(this.path, 'utf8'))); this.stamp = stamp; } catch { this.value = null; this.stamp = ''; }
    return this.value;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const TIERS = ['public', 'internal', 'sensitive', 'regulated'], OUTPUTS = ['write_files', 'patch_only', 'text_only'], STATUSES = ['confirmed', 'imported', 'unreviewed', 'hidden'];
/** A policy.json is a security input that people also edit by hand, so a malformed model rejects the whole file rather than being read with missing fields. */
export function validPolicyFile(v: unknown): boolean {
  if (!isObj(v) || v.schema !== 1 || !isObj(v.providers)) return false;
  for (const p of Object.values(v.providers)) {
    if (!isObj(p) || !isObj(p.models) || !isObj(p.thresholds)) return false;
    for (const m of Object.values(p.models)) {
      if (!isObj(m) || typeof m.id !== 'string' || !STATUSES.includes(m.status as string) || !isObj(m.activities)) return false;
      if (!TIERS.includes(m.dataTier as string) || typeof m.askFirst !== 'boolean' || !OUTPUTS.includes(m.output as string) || typeof m.sandbox !== 'boolean') return false;
      if (m.pause !== null && m.pause !== undefined && (!isObj(m.pause) || typeof m.pause.until !== 'string')) return false;
    }
  }
  return true;
}

export const policySource = (path: string) => new JsonSource<PolicyFile>(path, v => validPolicyFile(v) ? v as unknown as PolicyFile : null);
export const usageSource = (path: string) => new JsonSource<UsageSnapshot>(path, v => isObj(v) && isObj(v.providers) ? withSplitPools(v as unknown as UsageSnapshot) : null);

/** A budget with a known period and at least one positive limit; anything else is ignored rather than guessed at. */
export function parseBudget(v: unknown): RouteBudget | null {
  if (!isObj(v) || !(BUDGET_PERIODS as readonly unknown[]).includes(v.per)) return null;
  const pos = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);
  const usd = pos(v.usd), jobs = pos(v.jobs);
  if (usd === undefined && jobs === undefined) return null;
  return { per: v.per as RouteBudget['per'], ...(usd !== undefined ? { usd } : {}), ...(jobs !== undefined ? { jobs: Math.floor(jobs) } : {}) };
}

/** routes.json: `{ "routes": { "<name>": { "model": "codex/sol", "adapter": "codex-exec", "options": { ... } } } }` */
export function parseRoutes(v: unknown): Record<string, RouteConfig> | null {
  if (!isObj(v) || !isObj(v.routes)) return null;
  const out: Record<string, RouteConfig> = Object.create(null);
  for (const [name, raw] of Object.entries(v.routes)) {
    if (!isObj(raw) || typeof raw.model !== 'string' || typeof raw.adapter !== 'string') continue;
    if (raw.shareOwner !== undefined) {
      const managed = shareRoute(v, name, raw);
      if (managed) out[name] = { model: 'cogitator-share/' + name, adapter: raw.adapter, ...managed };
      continue;
    }
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) continue;
    const options: Record<string, string | number | boolean> = {};
    if (isObj(raw.options)) for (const [k, val] of Object.entries(raw.options)) if (['string', 'number', 'boolean'].includes(typeof val)) options[k] = val as string | number | boolean;
    const budget = parseBudget(raw.budget), fallback = Array.isArray(raw.fallback) ? raw.fallback.filter((n): n is string => typeof n === 'string' && n !== name) : [];
    const runtimePeer = typeof raw.runtimePeer === 'string' && /^[a-z][a-z0-9_-]*$/.test(raw.runtimePeer) ? raw.runtimePeer : undefined;
    out[name] = { model: raw.model, adapter: raw.adapter, options, ...(runtimePeer ? { runtimePeer } : {}), ...(raw.delegation === true ? { delegation: true } : {}), ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
      ...(budget ? { budget } : {}), ...(fallback.length ? { fallback } : {}) };
  }
  return out;
}
/**
 * A route written against a model's earlier label runs the model that label became. Routes keep their own names and options; only the
 * label they point to follows the rules, so renaming a model never leaves a route pointing at nothing.
 */
export function withCurrentLabels(routes: Record<string, RouteConfig> | null, policy: PolicyFile | null): Record<string, RouteConfig> | null {
  if (!routes || !policy) return routes;
  const out: Record<string, RouteConfig> = Object.create(null);
  for (const [name, route] of Object.entries(routes)) {
    const current = route.share ? null : resolveLabel(policy, route.model);
    out[name] = current && current !== route.model ? { ...route, model: current } : route;
  }
  return out;
}

export function withClaudeSubscriptionRoutes(routes: Record<string, RouteConfig> | null, policy: PolicyFile | null): Record<string, RouteConfig> | null {
  const models = policy?.providers.claude?.models;
  if (!models) return routes;
  const out: Record<string, RouteConfig> = Object.assign(Object.create(null), routes);
  const explicit = new Set(Object.values(out).map(route => route.model));
  for (const [label, model] of Object.entries(models)) {
    if (model.status !== 'confirmed' || explicit.has(label) || !/^claude\/[a-z0-9_-]+$/.test(label)) continue;
    const name = label.replace('/', '-');
    if (!Object.hasOwn(out, name)) out[name] = { model: label, adapter: 'claude-exec', options: { model: model.id } };
  }
  return out;
}

export const routeSource = (path: string) => new JsonSource<Record<string, RouteConfig>>(path, parseRoutes);
