# Tokens and cost of jobs

The [job ledger](job-ledger.md) joins local Augur execution records with remote node metadata. Its service calls support caller sessions, qualified job ids, history queries, and reported usage. The existing accounting call reports usage as well and also calculates derived and imputed figures.

`augur usage` and the Jobs page show what each job used and what it cost. Every figure says how it is known.

| Label | Meaning |
| --- | --- |
| reported | The harness or provider gave the number. |
| derived | Arithmetic on reported numbers: reported tokens times a rate you set. |
| imputed | An estimate, shown with how far off it usually is. |

An imputed figure is never mixed into a reported one, and a reported figure is never replaced by an estimate.

```mermaid
sequenceDiagram
  participant C as Caller
  participant S as augurd
  participant P as Rules and usage
  participant A as Route adapter
  participant F as Fallback route
  C->>S: augur pick, activity and data tier
  S->>P: apply gates, read pace
  S-->>C: route and pick record
  C->>S: augur run, same activity and data tier
  S->>P: budget, pause, data tier, pick made within an hour
  alt a rule is broken or no recent pick
    S-->>C: refused with the reason
  else allowed
    S->>S: prefix the charter folder to the prompt
    S->>A: start the job
    A-->>S: answer and token counts
  end
  alt limit, harness or timeout failure and Retry on failure is on
    S->>P: check the fallback against every rule
    S->>F: run again, at most 3 routes in a chain
    F-->>S: answer
  end
  S-->>C: job record
  Note over S,C: Record holds route, model, state<br/>and tokens labelled reported, derived or imputed.<br/>Cogitator jobs add machine and chain link
  C->>S: augur cancel
  Note over S: Windows ends the job object<br/>Linux ends the systemd scope
```

Once a pick exists, `packages/augurd/src/supervisor.ts` checks the run against your rules, adds the charter folder to the prompt, starts an adapter from `packages/augurd/src/adapters`, and records the job with its tokens marked as reported, derived, or imputed. If the route hits a limit or its harness will not start, `packages/augurd/src/failover.ts` can retry on a fallback route, but a named conversation never moves off the route it started on.


## Cost

Augur ships no prices, because a plan-billed model has no per-token price and published prices change. To get a derived cost for a model, list its rate in `dispatch/rates.json` inside the Augur folder (`%USERPROFILE%\.augur` by default), in dollars per million tokens:

```json
{ "openrouter/some-model": { "inputPerM": 1.25, "outputPerM": 10, "cachedReadPerM": 0.125 } }
```

Each entry is named by the model label the rules page uses. `cachedReadPerM` and `cachedWritePerM` are optional, but when a job reports cached tokens and the rate has no price for them, that job gets no cost. Guessing the price of cached tokens would misstate the total. A cost the harness reports itself is used as it is. The service reads the file each time it is asked, so an edit shows up without a restart.

## Estimated tokens

Some harnesses print no token counts. For those, Augur keeps the length of each prompt and answer in characters (never the text) and learns a characters-per-token ratio for each route from that route's own jobs that did report tokens. It estimates from that ratio only when

- at least 8 jobs on the route have reported both a count and a length, and
- the ratio's typical error over those jobs is 35% or less.

The error is measured on the route's own jobs, and it is shown next to every estimate, for example `300 (imputed, about 25% off)`. A route that does not meet the bar gets no estimate, and its figures read unknown. A cost built from estimated tokens is labelled imputed and carries the larger share's error. Cache use is unknown for those jobs, so their input is priced as fresh tokens.

Plan usage is not estimated. Each provider's quota moves in units it does not publish, so the plan meters stay as the providers report them.

## Where to read them

- `augur usage` prints totals per route and the 20 most recent jobs. `--limit` changes the count and `--json` gives the full data.
- The window app's Jobs rows show reported token usage and cost, with the full figures and their source in the inspector.
- The `accounting` call on the service returns the same data to any client.

## Budgets and fallback routes

A route can carry a budget in `dispatch/routes.json`, or on the Routes page:

```json
{ "routes": { "sol": { "model": "codex/sol", "adapter": "codex-exec", "budget": { "per": "week", "usd": 20, "jobs": 100 }, "fallback": ["luna"] } } }
```

The period is `day`, `week` or `month`, counted back from now (24 hours, 7 days, 30 days). Set `usd`, `jobs` or both. A job limit counts every job on the route in the period, as soon as it is submitted. A dollar limit adds up the costs above, so it counts only jobs with a known cost, and a route with a dollar limit and no cost data is checked on jobs alone and warns about it. Once a limit is reached, a new job on the route is refused with `budget_exhausted` and the limit it hit. `augur usage` shows each budget's use.

An explicit dispatch stays on the requested route by default. Pass `--failover` in the CLI or `failover: true` to `augur_run` to allow a configured fallback. `fallback` lists routes to try, in order, when a job is refused for a reason that may pass: a budget, a pause, plan usage, or an adapter or key that is missing. Each fallback is checked against every rule as if it had been asked for, so it cannot get around a data tier, a pick or an ask-first model. A fallback usually needs the pick to have cleared its model too. The job records which route took it. A fallback's own fallbacks are not followed.

The same list can catch a job that fails after it starts. This is off by default: set `runner.failover` to `on` on the Service page or with `augur config`. A failed job then runs again with the same request on the first route in its route's fallback list that accepts it, when the harness could not be started, the provider reported a limit (a rate limit, a quota, a used-up free allowance, a 429, too many requests, and similar messages), a read-only job ran out of time or got no finished reply in time, or a read-only job lost its connection to the browser it was driving because the browser closed or crashed. A web chat job with tools `read` or `none` also retries when it sent nothing because the browser was unavailable, nobody was signed in, a human check was unfinished, or a page control was missing. A write or full job may already have changed files, so it is retried only for a limit, and only when it left no answer and no recorded change. A cancelled job, a write job that timed out and every other failure stay as they are. A retry goes through every rule again and skips the routes already tried, it can be retried in turn from its own route's list, and a chain stops at three jobs.

When the failure wording says the owner's allowance is spent (rate limit, usage limit, quota, allowance, too many requests, resource exhausted, insufficient credits, credit balance, or a message that a limit was reached or exceeded), augurd also holds the route for 24 hours from that failure and records a `route_held` event with the end time and the provider's wording. A bare 429, "overloaded", "capacity", and "try again later" still retry on the fallback but do not hold the route, since those usually clear within minutes. While a route is held, a job submitted to it goes straight to the first fallback that is not held, and the job's `failover` event gives the time the hold ends. Nothing is sent to the held route first, so an agent does not fail there on every job. When the hold starts, the route's other waiting and running jobs with tools `read` or `none` are cancelled and run again on the next fallback that is not held, linked with `retriedAs` and `retryOf` like any retry. A job that may have written files (tools `write` or `full`), a job in a named conversation, and a job submitted with `failover: false` are left alone, and `failover: false` also keeps new jobs on the held route. A held route with no usable fallback still takes the job and fails as before. A later failure does not extend an existing hold. Holds are saved in `route-limits.json` in the Augur home, so they survive a service restart, and they end on their own after 24 hours. The hold applies to every route that has a `fallback` list while `runner.failover` is on.

The failed job keeps its state and gains `retriedAs`, the id of the job that replaced it, and the new job carries `retryOf`. `augur wait`, `augur result`, `augur run --wait` and the MCP server's `augur_run` and `augur_job` follow the chain to its last job, and the command prints `retried on <route> as <id>` for each step. The service keeps the request in memory only until the job ends, so a job that was running when the service restarted is not retried. `augur run --no-failover`, or `failover: false` in a request, keeps a job on the route named. A network retry can still use the same route. A job in a named conversation never moves to another route either way.

A [Cogitator share route](sharing.md) uses its own fallback setting for an unreachable endpoint, an HTTP 5xx error, a closed gate, or an unavailable grant. A share fallback runs independently of `runner.failover` and follows the same rule checks and retry chain.

Failover moves a job to another route's fallback, so it cannot help when the whole connection is down. For that case augurd has a network retry. When a job fails with a lost-connection error (connection refused or reset, DNS lookup failure, "fetch failed", "unable to connect", "stream disconnected", "error sending request", and similar), augurd runs the same request again on the same route as a new job. It waits 10 seconds before the first retry, 20 before the second, 40 before the third, and 60 before each one after that. It makes up to `runner.networkRetries` retries and never moves the job to a fallback route. That setting is "Network outage retries" on the Service page and in `augur config`, takes 0 to 50, defaults to 10, and is off at 0. It applies whether or not `runner.failover` is on. The chain works the same way as failover: the failed job keeps its state and gains `retriedAs`, and the new job carries `retryOf`. `augur wait`, `augur result`, `augur run --wait`, and the MCP `augur_run` and `augur_job` follow the chain.

A job with tools `read` or `none` always retries. A job with tools `write` or `full` retries only when it left no answer and no recorded change, so finished work never runs twice. A job stopped by the inactivity timeout counts as a network failure if a connection to 1.1.1.1 port 443 fails within 3 seconds at that moment. This catches a harness that waits silently while the network is down. Jobs in a named conversation are not retried this way. A job that was running when the service restarted is also not retried, because augurd keeps the request in memory only until the job ends.

Each retry records events. `network_retry_waiting` goes on the failed job with the attempt number and the wait. `network_retry` goes on both jobs. `network_retry_exhausted` is recorded when the last allowed retry also fails, and `network_retry_refused` is recorded when the rules refuse the retry. API jobs retry a dropped connection inside the one job instead (see docs/configuring.md). If every request in that job fails, the service does not retry the job again on top.

`augur wait` and `augur run --wait` keep waiting when the service restarts, for example during an update. When the service is unreachable, closes the connection, or does not answer, they retry after 1, 2, and 4 seconds, then every 5 seconds. They write "The service is unavailable. This command will retry." to stderr when the outage starts and "The service is back." when it returns, and stdout and JSON output stay the same. Time spent reconnecting counts toward `--timeout <seconds>` on `augur wait`. If the service is still down at the deadline, the command writes "The service stayed down until the wait timed out after <N>s." and exits with code 124, the usual wait-timeout code. Without `--timeout` it waits indefinitely. `augur run --wait` waits for the job's own `--timeout` plus 60 seconds when the job has one, and when that wait ends in code 124 it returns 124 without fetching a result. `augur logs <job> --follow` also reconnects and resumes from the last offset it read, while `augur logs` without `--follow` does not retry. Errors other than connection failures, such as a refused request, a bad request, or a missing token, are not retried, and a missing job still reports "No such job." Exit codes for finished jobs are the same after a reconnect.
