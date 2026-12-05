import { nameLine, summaryLine } from '@augur/dispatch-protocol';
import type { LedgerMetadata } from '@augur/dispatch-protocol';

export interface JobSummarizer {
  summarize(prompt: string, signal: AbortSignal): Promise<string>;
  name(prompt: string, signal: AbortSignal): Promise<string>;
}

const JOB_NAME_TIMEOUT_MS = 15_000;

/** The forwarding guard keeps the prompt on this machine even when the summarize role names a peer. */
export class LocalJobSummarizer implements JobSummarizer {
  constructor(private url = 'http://127.0.0.1:8470', private request: typeof fetch = fetch, private authorization: () => Promise<string | null> = async () => null) {
    const parsed = new URL(url);
    if (!['127.0.0.1', '[::1]'].includes(parsed.hostname) || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('The job summarizer requires a loopback address.');
  }
  async summarize(prompt: string, signal: AbortSignal): Promise<string> {
    return summaryLine(await this.requestLine(prompt, signal, 'Describe the kind of work in one plain ASCII line of at most 120 characters. Omit names, quotations, credentials, and task data.'));
  }

  async name(prompt: string, signal: AbortSignal): Promise<string> {
    return nameLine(await this.requestLine(prompt, signal, 'Write a plain ASCII title of at most 10 words. Use a verb phrase describing the work. Omit names, quotations, credentials, and task data.'));
  }

  private async requestLine(prompt: string, signal: AbortSignal, instruction: string): Promise<string> {
    const key = await this.authorization();
    if (signal.aborted) return '';
    const response = await this.request(`${this.url}/v1/chat/completions`, {
      method: 'POST', redirect: 'error', signal,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json', 'X-Cogitator-Via': 'augur-summary', 'X-Augur-Origin': 'service', 'X-Augur-Origin-Label': 'job-summary', 'X-Augur-Summary': 'Summarize%20job%20metadata', 'X-Augur-Name': 'Write%20job%20metadata' },
      body: JSON.stringify({ model: 'summarize', stream: false, max_tokens: 48, temperature: 0,
        messages: [{ role: 'system', content: instruction }, { role: 'user', content: prompt.slice(0, 8000) }] }),
    });
    if (!response.ok) return '';
    const body = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const content = body.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }
}

type ReadMetadata = () => LedgerMetadata | undefined;
type PatchMetadata = (meta: LedgerMetadata) => void;

export function fillJobSummary(prompt: string, summarizer: Pick<JobSummarizer, 'summarize'>, get: ReadMetadata,
  patch: PatchMetadata, timeoutMs = 750): Promise<void> {
  return fillJobLine('summary', signal => summarizer.summarize(prompt, signal), get, patch, timeoutMs);
}

export function fillJobName(prompt: string, summarizer: Pick<JobSummarizer, 'name'>, get: ReadMetadata,
  patch: PatchMetadata, timeoutMs = JOB_NAME_TIMEOUT_MS): Promise<void> {
  return fillJobLine('name', signal => summarizer.name(prompt, signal), get, patch, timeoutMs);
}

async function fillJobLine(field: 'summary' | 'name', request: (signal: AbortSignal) => Promise<string>, get: ReadMetadata,
  patch: PatchMetadata, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (get()?.[field]) return;
    const result = await Promise.race([
      Promise.resolve().then(() => request(controller.signal)),
      new Promise<string>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(''); }, timeoutMs); }),
    ]);
    const line = (field === 'name' ? nameLine : summaryLine)(result), current = get();
    if (line && current && !current[field] && !current.compacted) {
      patch(field === 'name' ? { ...current, name: line, nameSource: 'local-model' } : { ...current, summary: line, summarySource: 'local-model' });
    }
  } catch { /* Optional metadata cannot fail a job. */ }
  finally { if (timer) clearTimeout(timer); controller.abort(); }
}
