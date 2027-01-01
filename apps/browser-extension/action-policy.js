const kinds = ['interact', 'signIn', 'money', 'tokens'];
export const spending = kind => kind === 'money' || kind === 'tokens';
const positive = value => Number.isSafeInteger(value) && value > 0;
const scopeKey = (scope, owner) => JSON.stringify([scope, owner]);
const operationKey = preview => JSON.stringify([preview.kind, preview.operation, preview.account, preview.unit ?? '']);
export const actionRuleId = rule => JSON.stringify([rule.origin, scopeKey(rule.scope, rule.owner), operationKey(rule)]);

export function actionRule(request, scope, owner, kind, limits) {
  const preview = request.verified;
  if (!kinds.includes(kind) || !['job', 'schedule', 'all'].includes(scope) || (!owner && scope !== 'all') ||
      (kind !== 'interact' && kind !== preview?.kind)) throw new TypeError();
  const operation = kind === preview?.kind ? preview.operation : '*';
  const rule = {
    origin: request.origin, scope, owner, kind, operation,
    account: operation === '*' ? '' : preview.account,
    ...(spending(kind) ? { unit: preview.unit, single: limits?.single, daily: limits?.daily } : {}),
  };
  if (spending(kind) && (!positive(rule.single) || !positive(rule.daily) || rule.single > rule.daily)) throw new TypeError();
  return rule;
}

export function putActionRule(rules, rule) {
  const key = actionRuleId(rule);
  return [...rules.filter(entry => actionRuleId(entry) !== key), rule];
}

function scopes(jobId, job) {
  const values = [['job', jobId]];
  if (job.context?.schedule?.id) values.push(['schedule', job.context.schedule.id]);
  values.push(['all', '']);
  return values;
}

export function findActionRule(rules, request, job) {
  const preview = request.verified;
  if (!preview) return undefined;
  const available = rules.filter(rule => rule.origin === request.origin && rule.kind === preview.kind);
  for (const [scope, owner] of scopes(request.action.job, job)) {
    const owned = available.filter(rule => rule.scope === scope && rule.owner === owner);
    const match = owned.find(rule => operationKey(rule) === operationKey(preview)) ??
      owned.find(rule => rule.kind === 'interact' && rule.operation === '*');
    if (match) return match;
  }
}

function spendKey(request, scope, owner) {
  return JSON.stringify([request.origin, scopeKey(scope, owner), operationKey(request.verified)]);
}

export const actionResourceId = request => JSON.stringify([request.origin, operationKey(request.verified)]);

export function canUseActionRule(rule, request, spent) {
  if (!rule) return false;
  if (!spending(rule.kind)) return true;
  const { amount } = request.verified;
  const used = spent[spendKey(request, rule.scope, rule.owner)] ?? 0;
  return positive(amount) && amount <= rule.single && amount <= rule.daily - used;
}

export function reserveActionSpend(spent, request, job) {
  const { amount, kind } = request.verified;
  if (!spending(kind)) return spent;
  if (!positive(amount)) throw new TypeError();
  const next = { ...spent };
  for (const [scope, owner] of scopes(request.action.job, job)) {
    const key = spendKey(request, scope, owner);
    next[key] = Math.min(Number.MAX_SAFE_INTEGER, (next[key] ?? 0) + amount);
  }
  return next;
}
