import type { call as serviceCall } from '@augur/augurd/client';

/** Calls that only read, so asking again after a dropped connection cannot do anything twice. */
const READS = new Set(['backlog_list', 'backlog_status', 'balance', 'events', 'gate_report', 'gate_status', 'ledger_alerts', 'ledger_changes', 'ledger_counts', 'ledger_get', 'ledger_list', 'ledger_nodes', 'pressure', 'prose_list', 'prose_status', 'resets', 'result', 'routes', 'submission', 'steer_status']);
/** The ways a call fails when the service is down or restarting. */
const DOWN = ['unreachable', 'closed', 'timeout'];
const NEVER_CONNECTED = /\b(ENOENT|ECONNREFUSED)\b/;
export const RETRY_WINDOW_MS = 90_000;

/**
 * Wraps the service call so a service restart, such as an update, does not fail a tool call. A read is asked again after any dropped connection.
 * A call that changes something is asked again only when the connection was never made, because after that point the service may already have acted on it.
 * The waits are 1, 2, 4 seconds, then every 5, and the call fails with its last error once the window has passed.
 */
export function withServiceRetry(inner: typeof serviceCall, sleep: (ms: number) => Promise<void>, now: () => number = Date.now, windowMs = RETRY_WINDOW_MS): typeof serviceCall {
  return (async (method: string, params?: unknown, opts?: unknown) => {
    const until = now() + windowMs;
    let wait = 1000;
    for (;;) {
      try { return await (inner as (m: string, p?: unknown, o?: unknown) => Promise<unknown>)(method, params, opts); } catch (e) {
        const code = (e as { code?: string }).code ?? '', message = e instanceof Error ? e.message : '';
        const retryable = READS.has(method) || method === 'submit_durable' || method === 'steer' ? DOWN.includes(code) : code === 'unreachable' && NEVER_CONNECTED.test(message);
        if (!retryable || now() + wait > until) throw e;
        await sleep(wait);
        wait = Math.min(wait * 2, 5000);
      }
    }
  }) as typeof serviceCall;
}
