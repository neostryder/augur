import { CATALOG } from '@augur/core';
import type { ActivityId, DataTier, PolicyFile } from '@augur/core';
import { validateSchemaAnswer } from '@augur/dispatch-protocol';
import type { RouteConfig } from '@augur/dispatch-protocol';

export const CODING_ADAPTER = 'coding';

export const CODING_ROLES = {
  plan: { activity: 'write_code', candidates: ['claude-api/opus', 'codex/sol', 'claude/opus', 'xai/grok'] },
  code: { activity: 'write_code', candidates: ['claude-api/opus', 'claude-api/sonnet', 'codex/sol', 'codex/terra', 'claude/opus', 'claude/sonnet', 'xai/grok', 'copilot/opus', 'copilot/sonnet', 'copilot/sol', 'copilot/terra', 'copilot/grok', 'minimax/minimax'] },
  review: { activity: 'review_code', candidates: ['claude-api/sonnet', 'codex/terra', 'claude/sonnet', 'copilot/sonnet', 'copilot/terra', 'minimax/minimax'] },
} satisfies Record<string, { activity: ActivityId; candidates: string[] }>;

export type CodingRole = keyof typeof CODING_ROLES;
export interface CodingStep { parentId: string; role: CodingRole; coder?: { route: string; model: string } }

const canonicalLabel = (label: string): string => CATALOG.find(model => model.aliases.includes(label))?.label ?? label;

export function codingRouteProblem(policy: PolicyFile, step: CodingStep, tier: DataTier, name: string, route: RouteConfig, requested = false): string | null {
  const candidates = policy.roles?.[`coding-${step.role}`]?.candidates ?? CODING_ROLES[step.role].candidates;
  const model = canonicalLabel(route.model);
  if (!requested && !candidates.some(candidate => canonicalLabel(candidate) === model)) return `Route ${name} is outside the coding ${step.role} pool.`;
  if (!requested && step.coder && (name === step.coder.route || model === canonicalLabel(step.coder.model))) return `The reviewer must use a different model and route from the coder (${name}).`;
  if (route.adapter === 'mcode-exec' || model.startsWith('minimax/')) {
    if (tier !== 'public' && tier !== 'internal') return 'MiniMax is available for coding and review on public or internal data only.';
    if (!requested && step.role === 'plan') return 'MiniMax is available for coding and review on public or internal data only.';
    if (route.adapter !== 'mcode-exec') return `Coding requires mcode-exec for MiniMax route ${name}.`;
  }
  if (model.startsWith('claude-api/') && route.adapter !== 'claude-exec') return `Coding cannot use route ${name} on ${route.adapter}. Use a claude-exec route for ${model}.`;
  if (route.adapter === 'anthropic-api') return `Coding cannot use bare anthropic-api route ${name}.`;
  return null;
}

export const REVIEW_SCHEMA = {
  type: 'object', required: ['verdict', 'findings'], additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    findings: { type: 'array', items: {
      type: 'object', required: ['file', 'line', 'failingCase'], additionalProperties: false,
      properties: { file: { type: 'string', minLength: 1 }, line: { type: 'integer', minimum: 1 }, failingCase: { type: 'string', minLength: 1 } },
    } },
  },
};

interface ReviewReport { verdict: 'pass' | 'fail'; findings: Array<{ file: string; line: number; failingCase: string }> }

function reviewReport(answer: string): ReviewReport {
  const checked = validateSchemaAnswer(answer, REVIEW_SCHEMA);
  if (checked.warning) throw new Error('The coding review did not return a valid report.');
  const { verdict, findings } = JSON.parse(checked.answer) as ReviewReport;
  if ((verdict === 'fail') !== (findings.length > 0) || findings.some(f => !f.file.trim() || !Number.isSafeInteger(f.line) || f.line < 1 || !f.failingCase.trim())) {
    throw new Error('The coding review must give a file, positive line number, and concrete failing case for each finding.');
  }
  return { verdict, findings: findings.map(({ file, line, failingCase }) => ({ file, line, failingCase })) };
}

export async function runCoding(request: string, run: (role: CodingRole, prompt: string, coder?: CodingStep['coder']) => Promise<{ answer: string; route: string; model: string }>, diff: () => string): Promise<ReviewReport> {
  const plan = await run('plan', `Write a numbered, multi-file implementation plan of at most 60 lines. Name the files to touch and cover the edge cases, invariants, and boundary cases implied by the request. Leave the files unchanged.\n\nOriginal request:\n${request}`);
  if (plan.answer.trimEnd().split(/\r?\n/).length > 60) throw new Error('The coding plan exceeded 60 lines.');
  const task = `Original request:\n${request}\n\nFull implementation plan:\n${plan.answer}`;
  let report: ReviewReport | undefined;
  let previousCoder: CodingStep['coder'];
  for (let round = 0; ; round++) {
    const coder = await run('code', `Implement the request in this working folder. Write the actual changes to the files.\n\n${task}${report ? `\n\nFix these review findings:\n${JSON.stringify(report.findings)}` : ''}`, previousCoder);
    previousCoder = { route: coder.route, model: coder.model };
    const review = await run('review', `Review the changes against the request and plan. Leave the files unchanged. Return a JSON object with verdict pass or fail and a findings array. Include only concrete failures, each with file, line, and failingCase. Return an empty array on pass.\n\n${task}\n\nDiff:\n${diff()}`, previousCoder);
    report = reviewReport(review.answer);
    if (report.verdict === 'pass' || round === 2) return report;
  }
}
