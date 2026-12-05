# Route smoke eval

Run `augur smoke <route>` to check whether a route can edit a file. Add `--json` for the full result. The `augur_smoke` MCP tool takes a single `route` argument and returns the same result as structured content.

The service submits one `write_code` job with the `public` data tier and the `write` tool tier. The job follows the usual dispatch rules, including confirmation, pauses, and pick requirements. If a pick is required, run `augur pick --activity write_code --data public` in the same session, then use a route from that pick. The smoke job uses only the requested route.

Version 1 starts with an empty `HELLO.txt` in a fresh temporary directory. The fixed prompt asks the route to put `HELLO` into the file, leave other paths alone, and reply "done". A completed job passes if the file contains exactly `HELLO` with at most one LF or CRLF newline and the directory contains no other entries. Copy-based routes are checked in the workspace copy. The service removes the scratch files after the check.

The result contains `route`, `model`, `jobId`, `version`, `status`, `failureReason`, `toolCalls`, `outputTokens`, `wallTimeMs`, and `overhead`. Wall time runs from job creation to job end, including queue time. A refusal has status `not-runnable`, a reason, a null job ID, and zero wall time. The CLI exits with code 0 for `pass`, 4 for `fail`, or 2 for `not-runnable`.

Tool calls appear in reported order, or as an empty list when names are unavailable. Output tokens are null when the adapter reports no count. Augur classifies overhead using inclusive limits on both reported counts. `minimal` allows up to 1 tool call and 32 output tokens. `some` allows up to 4 tool calls and 128 output tokens. A count above either upper limit is `heavy`. A null token count leaves the tool count as the only limit.

The [job ledger](job-ledger.md#service-calls) appends each result on its `smoke` channel. The `ledger_smoke_latest` service call returns one result per route, newest first, including refusals.
