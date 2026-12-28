// Decides whether a job may launch. Pure: the service supplies policy.json, the usage snapshot and the adapter's capabilities.
import { DATA_TIERS, pauseActive } from '@augur/core';
import type { PolicyFile, ResolvedModel } from '@augur/core';
import type { AdapterCapabilities, RouteConfig } from './adapter.js';
import { PACE, factorModels, isWindowMeter, ageMinutes, freshLimits, leastUsed, pressure, usageFactors } from './pace.js';
import type { UsageSnapshot } from './pace.js';
import { resolveBalance } from './balance.js';
import { fleetChainRestriction, localId } from './fleet-pick.js';
import type { JobRequest, Rejection } from './spec.js';

export interface RuleInput {
  policy: PolicyFile | null;
  usage: UsageSnapshot | null;
  route: RouteConfig;
  capabilities: AdapterCapabilities;
  now?: Date;
}

export type Decision = { allow: true; model: ResolvedModel; provider: string; warnings: string[] } | { allow: false; rejection: Rejection };

const no = (code: Rejection['code'], reason: string): Decision => ({ allow: false, rejection: { code, reason } });

interface QuotaProblem { code: 'quota_denied' | 'pace_denied'; reason: string }

/** Session and weekly meters against the provider's limits, a pay-as-you-go balance against its minimum, then the model's pace. `warnings` gains a note for anything short of a refusal. */
function checkQuota(policy: PolicyFile, provider: string, label: string, snap: UsageSnapshot | null, now: Date, overridden: boolean, warnings: string[]): QuotaProblem | null {
  const p = policy.providers[provider], usage = snap?.providers[provider];
  if (!p || !usage) return null;
  const { warnPct, denyPct, minBalance } = p.thresholds, age = ageMinutes(usage, now), limits = freshLimits(usage), fresh = age <= limits.ignoreMin;
  const others = leastUsed(policy, snap, provider), where = others.length ? ` Route it to another engine: ${others.join('; ')}.` : '';
  if (age > limits.staleMin || usage.stale) warnings.push(`${p.name} usage is ${usage.stale ? 'from a failed refresh' : `${Math.round(age)} min old`}.`);
  const meters = (usage.meters ?? []).filter(isWindowMeter);
  let flagged = false;
  for (const m of meters) {
    const used = m.usedPct as number, name = m.label ?? m.id;
    if (used >= denyPct && fresh) {
      if (overridden) warnings.push(`${p.name} ${name} is at ${Math.round(used)}%, sent anyway.`);
      else return { code: 'quota_denied', reason: `${p.name} ${name} is at ${Math.round(used)}%, above the ${denyPct}% limit.${where}` };
    } else if (used >= warnPct) { warnings.push(`${p.name} ${name} is at ${Math.round(used)}%. Nearly spent.${where}`); flagged = true; }
  }
  if (!meters.length) {
    const balance = usage.money?.find(m => m.id === 'balance')?.amount, floor = minBalance ?? PACE.defaultMinBalance;
    if (typeof balance === 'number') {
      if (balance < floor && fresh) {
        if (overridden) warnings.push(`${p.name} balance is $${balance.toFixed(2)}, sent anyway.`);
        else return { code: 'quota_denied', reason: `${p.name} balance is $${balance.toFixed(2)}, under the $${floor.toFixed(2)} minimum.${where}` };
      } else if (balance < Math.max(PACE.lowBalanceUsd, floor * 4)) warnings.push(`${p.name} balance is $${balance.toFixed(2)}. Running low.`);
    }
  }
  if (flagged || !meters.length || !factorModels(policy).some(r => r.label === label)) return null;
  const press = pressure(policy, snap, now), { factors, scarcity } = usageFactors(policy, press), factor = factors[label];
  if (typeof factor !== 'number' || factor >= PACE.warn) return null;
  const better = Object.entries(factors).filter(([l, v]) => l !== label && v >= PACE.warn).sort((a, b) => b[1] - a[1]).map(([l, v]) => `${l} (${v.toFixed(2)})`).join(', ');
  const msg = `${label} has a usage factor of ${factor.toFixed(2)} (${press[provider]?.why ?? ''}; scarcity ${scarcity}). Better placed: ${better || 'none'}.`;
  if (factor < PACE.deny && !overridden) return { code: 'pace_denied', reason: msg };
  warnings.push(msg);
  return null;
}

export function findModel(policy: PolicyFile, label: string): { provider: string; model: ResolvedModel } | null {
  for (const [provider, p] of Object.entries(policy.providers)) { const model = p.models[label]; if (model) return { provider, model }; }
  return null;
}

/**
 * A requested route takes precedence over selection policy. Data and execution limits apply to every route.
 */
export function evaluate(request: JobRequest, input: RuleInput, opts: { ownerChoice?: boolean; requestedRoute?: boolean } = {}): Decision {
  const { policy, route, capabilities } = input, now = input.now ?? new Date(), warnings: string[] = [];
  const requestedRoute = opts.requestedRoute === true;
  const ownerChoice = opts.ownerChoice === true;
  const selection = (code: Rejection['code'], reason: string): Decision | null => {
    if (!requestedRoute && !ownerChoice) return no(code, reason);
    warnings.push(requestedRoute ? `${reason} The requested route takes precedence over selection rules.`
      : `${reason} That rule governs automatic choices, and the owner chose this route, so it runs.`);
    return null;
  };
  if (!policy) return no('no_policy', 'policy.json was not found or is not valid. Augur writes it when a rule is saved.');
  const found = findModel(policy, route.model);
  if (!found) return no('unknown_model', `${route.model} is not in policy.json.`);
  const { provider, model } = found;
  if (model.status !== 'confirmed') {
    const reason = `${route.model} has status ${model.status}.`;
    if (!requestedRoute) return no('model_unreviewed', `${reason} Confirm its rules before use.`);
    warnings.push(reason);
  }
  let level = model.activities[request.activity];
  if (model.pause && pauseActive(model.pause, now)) {
    const paused = model.pause.weights;
    if (paused === null || paused === undefined) {
      const refused = selection('model_paused', `${route.model} is paused until ${model.pause.until}.`);
      if (refused) return refused;
    } else {
      const override = paused[request.activity];
      if (override === null) {
        const refused = selection('model_paused', `${route.model} is paused for ${request.activity} until ${model.pause.until}.`);
        if (refused) return refused;
      } else if (override) level = override;
    }
  }
  const gate = resolveBalance(policy.balance).gate;
  if (!requestedRoute && gate.premium.includes(route.model) && request.caller.intent === 'automated' && request.released !== true) return no('ask_first', 'Premium models are not used for automated tasks.');
  // Only the service's owner-approved backlog release satisfies ask-first for a premium label.
  if (!requestedRoute && (model.askFirst || gate.premium.includes(route.model)) && !request.named && !(request.released === true && gate.premium.includes(route.model)) && !(request.caller.intent !== 'automated' && request.premiumGateLift && gate.paceLift.includes(route.model))) return no('ask_first', `${route.model} runs only when it is named for the task.`);
  if (!level) {
    const refused = selection('activity_not_permitted', `${route.model} is not permitted to ${request.activity}.`);
    if (refused) return refused;
  }
  if (DATA_TIERS.indexOf(request.dataTier) > DATA_TIERS.indexOf(model.dataTier)) {
    return no('data_tier_too_high', `${route.model} may see ${model.dataTier} data at most, and the task is ${request.dataTier}.`);
  }
  const id = localId(policy, route.model), restriction = id ? fleetChainRestriction(input.usage, id, request.dataTier, now) : null;
  if (restriction) return no('data_tier_too_high', `The task is ${request.dataTier}, and the Cogitator chain link ${restriction}.`);
  if (route.adapter === 'hermes-exec' && request.tools === 'read' && model.dataHandling?.pinnedHost && route.options?.readMode !== 'keep') {
    return no('bad_request', 'Hermes safe mode ignores provider pins, so set readMode to keep for this read job.');
  }
  if (model.sandbox && !capabilities.sandboxed) return no('sandbox_required', `${route.model} must run inside a sandbox, and this adapter runs on the host.`);
  if (request.tools === 'none' && !capabilities.enforcesReadOnly) return no('read_not_enforceable', `${route.model} has a tools: none rule, and this adapter cannot enforce it.`);
  // The stricter of the rule's output mode and the request's applies.
  if (model.output === 'text_only' && (request.output !== 'text_only' || (request.tools !== 'read' && request.tools !== 'none'))) {
    return no('text_only', `${route.model} may return text only, with read tools.`);
  }
  // A rule that limits a model to text is only as strong as the adapter that runs it. Where the harness cannot hold a read tier itself, the rule fails closed.
  if (model.output === 'text_only' && !capabilities.enforcesReadOnly) {
    return no('read_not_enforceable', `${route.model} may return text only, and this adapter cannot hold a read-only tier itself, so the limit could not be enforced.`);
  }
  if (request.tools === 'read' && !capabilities.enforcesReadOnly) warnings.push('This adapter asks the harness to stay read-only in the prompt and cannot enforce it. Treat the read tier as advisory.');
  if (model.output === 'patch_only' && request.output === 'write_files') return no('isolation_required', `${route.model} may return a patch only.`);
  // A text-only read job writes nothing, so a patch-only model may run it on an adapter that holds the read tier itself, such as a bare API call.
  const readsOnly = request.output === 'text_only' && (request.tools === 'read' || request.tools === 'none') && capabilities.enforcesReadOnly;
  if ((model.output === 'patch_only' || request.output === 'patch_only') && !capabilities.isolatesWorkspace && !readsOnly) {
    return no('isolation_required', 'A patch-only job needs an adapter that works on a copy of the workspace.');
  }
  const overridden = !!request.allow?.includes('exhausted') || ownerChoice || requestedRoute;
  const quota = checkQuota(policy, provider, route.model, input.usage, now, overridden, warnings);
  if (quota) return no(quota.code, quota.reason);
  return { allow: true, model, provider, warnings };
}

export interface GraphLimits { maxDepth: number; maxDescendants: number }
export const DEFAULT_GRAPH_LIMITS: GraphLimits = { maxDepth: 2, maxDescendants: 16 };

/** Checks a child job against its parent's lineage. `descendants` is the number of jobs already started under the root. */
export function checkLineage(request: JobRequest, parentRoute: RouteConfig | null, descendants: number, limits: GraphLimits = DEFAULT_GRAPH_LIMITS): Rejection | null {
  const parent = request.parent;
  if (!parent) return null;
  if (!parentRoute?.delegation) return { code: 'delegation_not_granted', reason: 'The parent job route does not grant delegation.' };
  if (parent.depth + 1 > limits.maxDepth) return { code: 'depth_exceeded', reason: `Dispatch depth is limited to ${limits.maxDepth}.` };
  if (descendants >= limits.maxDescendants) return { code: 'descendants_exceeded', reason: `A job tree may start ${limits.maxDescendants} jobs.` };
  return null;
}
