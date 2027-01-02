# Changelog

All notable changes to Augur are listed here. Each entry starts with `[Visible]` when a user would notice it or `[Internal]` when only the code or tooling changed, followed by the kind of change.

## [Unreleased]

### Added

- [Visible] [Providers] Augur MCP now gives advice on Higgsfield credits and website promotions, and Augur shows current offers in a compact, expandable list. Generations still run in Higgsfield.
- [Visible] [Providers] Added Higgsfield: Augur shows the account's total available credits from the CLI account status and, with an optional website sign-in in the window app, the first page of active unlimited model offers with their conditions and expiration.
- [Visible] [Providers] Augur now accepts an optional Monthly budget in USD and compares it with Spend this month. Pace appears only when the reset falls at the start of a UTC month. The budget bar stays hidden when the budget, spend, or reset is unusable. The bar and alerts do not prevent spending or choose models.
- [Visible] [UI] Added browser permission grants for site actions, with spending limits per action and per day.
- [Visible] [UI] Added a default read access setting and per-site read permissions to the side panel.

- [Visible] [Platform] The Ask command can now be edited on the desktop app's Service page. A confirmation dialog shows the command before it is saved.
- [Visible] [Providers] Augur can hand a job to a Grok Bot routine with the new `grokbot-webhook` route and bring its report back. When a step needs your approval, the routine contacts you and the job waits for your answer. Models under a provider with id `grokbot` are paced on the weekly Grok Bot limit when the SpaceXSI card is set to read it.
- [Visible] [Platform] The ask command (`askCommand`) can now be set from the terminal app and with `augur config set`, and is listed on the app's Service page.
- [Visible] [Platform] A running job can now ask you a question and wait for your answer, with `augur ask` and the new `askCommand` setting. On Windows, sh shells such as Git Bash can now run `augur`.

- [Visible] [UI] Augur shows its name in the browser's native debugger warning, with a violet edge glow and a distinct pointer on active job tabs. You may need to accept the new debugger permission when updating.

- [Visible] [UI] Augur Browser now shows job ownership in purple tab groups and adds the requested action, destination path, optional purpose, and source details to approvals.

- [Visible] [Platform] A trusted local Codex hook can now record your explicit model choice for a single turn with `augur note-codex-choice --session <thread UUID> --turn <turn UUID>`. A recorded choice runs on that exact route and prevents implicit fallback. A pause, a missing activity weight, or a usage or pace threshold that steers automatic selection becomes a warning on that run instead of a refusal. Review status, data tiers, tool and output limits, route budgets and availability still refuse it.

- [Visible] [Providers] Official OpenAI and Anthropic API text routes can now run through the Codex and Claude coding harnesses, billed to the operator's existing API account. Codex patch jobs edit an isolated copy. Bare mode still sends a direct API request.

- [Visible] [Platform] Augur jobs can choose a harness or the bare model through the dispatch API, MCP, or CLI when the owner pairs two implementations of the same model.
- [Visible] [Platform] Adds an optional `request_id` to `augur_run` for safe retries and immediate receipts, plus `augur_result` to fetch progress or saved results by job ID or request UUID from any chat on the same local service.

### Fixed

- [Internal] [Security] Updated Rust libraries in the desktop app to address published security advisories: serde_json 1.0.158, tokio 1.55.1, url 2.5.9, webpki-root-certs 1.0.12 (removes a distrusted root certificate), zbus 5.19.2 and 6.11.1, and zvariant 5.15.2, along with ws 8.23.4 in the phone relay's local development server, which is not installed with Augur. Unmaintained-package notices remain for zbus_names, zvariant, and zvariant_derive because the current stable Tauri plugins still use zbus 5.
- [Visible] [Platform] `augur config set <setting> ""` now stores the empty value instead of stopping with "Missing value.", so you can clear a text setting such as the charter folder or the Jev gateway address. Setting `askCommand` to an empty value turns `augur ask` off.
- [Visible] [UI] Fix the SpaceXSI card missing the weekly Grok Bot limit, which could leave it at 0% while Grok Bot showed 14% used. An optional setting, off by default, adds a second bar with its own reset time after one sign-in at cursor.com.
- [Visible] [Providers] Claude Code read-only jobs can now run WebSearch and WebFetch when the route enables web access, while file edits and shell commands remain unavailable to that permission tier.
- [Visible] [Platform] Windows updates hand the job ledger to the new service while existing workers finish. If the installer cannot move the old executables aside, it stops the update without terminating workers or open MCP sessions.
- [Visible] [Providers] Confirmed models on the Claude provider can now run through an existing Claude Code subscription login, while the Claude API provider still uses the configured API key.
- [Internal] [Platform] Job overlap tests now hold each test job open until the test releases it, so slow submissions no longer cause missed overlaps.
- [Visible] [Platform] Augur now respects a Start at login entry that was removed or disabled outside the app instead of restoring it on launch.
- [Internal] [Security] Tauri updates bring in zip 9.10.0 and glib 0.22.11 to address four dependency alerts.
- [Visible] [Platform] Added optional authenticated GitHub updates through the signed-in GitHub CLI.
- [Visible] [Platform] Public desktop release downloads now go through the normal public release links, which avoids the anonymous asset API quota.
- [Visible] [UI] The top bar now shows Retry instead of Update after a failed install, and clicking Retry starts the installation again, while package manager installs still show instructions.
- [Visible] [UI] A paired phone or browser now keeps showing its desktop-only readings after a reload or periodic refresh, even when the relay is offline or has no newer update.
- [Visible] [Providers] The Monthly credit bar could show a deadline later than the expiration on the Console billing page in some cases, and it now uses the billing page date when present.
- [Visible] [UI] On Windows, a usage refresh no longer flashes several windows on screen while Augur reads the Claude, Claude Console, OpenAI billing, OpenAI usage, and TypeSafe account pages.

## [1.25.0] - 2026-12-17

### Added

- [Visible] [Platform] [Security] The gateway serves OpenAI-compatible API requests on a separate listener and applies per-person route, data, and message limits. The CLI, window app, and terminal app can mint, rotate, and revoke gateway keys. See [Gateway](docs/gateway.md).

### Changed

- [Visible] [Platform] The turn limit on `claude-exec` routes defaults to 400 instead of 40, so it only stops a runaway loop. Set `maxTurns` on a route to use a different limit from 1 to 500.
- [Visible] [Docs] Augur is distributed under the Apache License, Version 2.0.
- [Visible] [Platform] Laya sync reads the host list from `LAYA_SYNC_HOST` and the remote folder from `LAYA_SYNC_HOME`. `deploy.py` accepts `--remote`.
- [Visible] [Docs] The phone app docs say that you enter the relay address and the phone app address in settings. The relay and phone app fields say the same, and their placeholders are example addresses.
- [Visible] [Alerts] Job alert settings call the alternate webhook format Event payload. Existing selections, webhook URLs, and key references still load and send the same JSON. Saving the format writes the value `event`. A configured event webhook takes priority over desktop notifications, which serve as the fallback.

### Fixed

- [Visible] [Platform] **A Windows update no longer ends the MCP servers of open chats.** The installer now ends only the Augur service, so jobs, their runners, and every chat's MCP server keep going while the new service takes over. `augur service stop --keep-jobs` no longer lists ended process ids in `killedPids`.
- [Visible] [Platform] A tool call from an MCP server waits out a service restart instead of failing. Reads, such as a job's result or status, ask again for up to 90 seconds. A call that starts or changes something asks again only when the connection was never made, so a job is never started twice.
- [Visible] [UI] The Chat button in the desktop app now opens the address saved in the chat address setting in the system browser, and the desktop app hides the button when no address is set, instead of passing a broken relative link to the browser.
- [Visible] [Alerts] After the desktop accepts a job alert, the event webhook makes at most one more attempt with a "Late delivery: " title prefix. The local outbox still retries failed writes.
- [Internal] [Security] Vitest and its mocking package use version 5.1.2 to address two advisories.
- [Internal] [Security] The phone relay checks request fields and enforces byte limits while reading requests and responses.
- [Internal] [Security] The local service accepts only nonempty strings as IPC tokens.
- [Visible] [Sync] Phone settings explain invalid addresses. Pairing checks the addresses before replacing saved keys, and the phone uses the paired relay unless a relay address was saved separately.

### Removed

- [Visible] [Platform] **Claude API code routes no longer stop a job at a dollar amount.** A job on a `claude-exec` route runs until it finishes or reaches its turn limit instead of ending at a hidden 2 dollar cap with nothing written. The `maxBudgetUsd` route option is gone, and a route that still sets it is refused. Usage meter, pressure, and alert views are unchanged.
- [Visible] [Sync] **The built-in relay and phone app addresses are removed.** Saved addresses and pairing keys stay in place. If either address was supplied by the old default, enter it in Settings under Phone. If you switch to a new phone app address, open that address on the phone and pair there.
- [Visible] [Platform] Laya's second-machine settings are named for their role. `LAYA_SYNC_HOST` and `LAYA_SYNC_HOME` replace `LAYA_BILBO` and `LAYA_BILBO_HOME`, and `python deploy.py --sync` replaces `--bilbo`. The old names still work, and the new variable wins when both are set.
- [Internal] [Docs] Test fixtures and examples use neutral machine names, so nothing in the repository names a particular person's computers.

## [1.24.0] - 2026-12-09

### Added

- [Visible] [Providers] A route can set effortSource to route so its own effort applies to every job whatever effort the request carries.

### Fixed

- [Visible] [Platform] MCP runs carry the host session's id and title when the server finds its session file.
- [Visible] [Platform] A shared MCP server groups jobs under the host session that made each call when it finds a matching transcript.
- [Visible] [UI] The two-ring usage chart draws the longer window on the outer ring and the shorter window on the inner ring.

## [1.23.0] - 2026-12-05

### Added

- [Visible] [Platform] `augur code` and `augur_code` plan, implement, and review a coding request under one Jobs ledger entry.

### Changed

- [Visible] [UI] Provider cards on the Usage page stack flush down each column in order, instead of lining up in rows with gaps.

### Fixed

- [Visible] [UI] The Update button in the top bar installs the update and restarts in one click again, with no Settings detour or confirmation prompt.
- [Visible] [UI] [Providers] You can restart the service from Usage in one click, and Cogitator fleet readings wait up to 20 seconds per attempt and retry once on connection failures or timeouts.
- [Visible] [Platform] Laya resumes accepting requests after GPU activity settles even when other processes still hold video memory below the recovery threshold, and `/load` shows current readings during recovery.

## [1.22.0] - 2026-12-05

### Added

- [Visible] [UI] Live and closed job cards start with a short job name.
- [Visible] [Platform] The service reports its API version in `ping`, and API clients can read migration files for breaking releases.
- [Visible] [Platform] `augur smoke <route>` and `augur_smoke` check a route on a fixed write task and record the result and overhead in the job ledger.
- [Visible] [UI] Usage shows connected Cogitator grants and lets you request share access from the desktop or service-hosted panel.

- [Visible] [UI] The tray icon shows an amber arrow while an update is available or installing, and the tooltip lists the available version. Settings can turn off the pulse, and the arrow respects reduced motion.

- [Visible] [Providers] Cogitator shares show 24-hour and 7-day usage counts per grant, support fallback routes when the share cannot serve a job, and expose status, sync, and grant requests through `augur_share`.
- [Visible] [Providers] `codex-exec` routes can request a service tier on first and resumed turns with `serviceTier` and set its last local calendar date with `serviceTierUntil`.
- [Visible] [Providers] `augur resets` shows unused grants and expiry dates, and its set, week, and margin commands update reset settings. The `augur_reset_plan` tool offers the same actions. The reset ledger remains available through `augur resets history`.

### Changed

- [Visible] [UI] The tray popup adds a second or third column on the Usage page, when the screen has room, instead of scrolling a single tall column.
- [Visible] [UI] Jobs groups work by attention, running, and closed status, with aligned rows and a side inspector in wide windows and stacked rows in the tray and on phones.

- [Visible] [UI] Augur opens with the Observatory theme on new installs. The top bar gives each page a labeled destination. Usage shows provider rings, reset times and direct recovery actions. Settings > Look controls the serif headings and starfield.

- [Visible] [UI] Usage shows upcoming reset expiries and current reset weeks. When Claude's web reading needs the window app, Usage points to manual entry with `augur resets set`.

### Removed

- [Visible] [Providers] **Augur can join a Cogitator share from the terminal.** Share routes follow the grants, and the CLI lists live status and grant requests. API routes can read Cloudflare Access credentials from the key store.

### Fixed

- [Visible] [Security] Chat rechecks the current data-tier rules before sending a reply request and caps each reply at the route's configured token limit.
- [Internal] [Security] Dependabot auto-merge requires the pull request head to match the commit SHA from the completed check run.
- [Visible] [Security] Hermes read jobs require `readMode` set to `keep` when policy records a provider pin.
- [Visible] [Security] The service drops named pick claims from restricted tokens and applies eligibility rules, balance exclusions, pick caps, and training requirements to caller-selected role candidates.
- [Visible] [Providers] Claude refill resets add weekly room only during a reset week and only while an unused reset is in hand. The regular reset time stays fixed. Codex restart resets begin a fresh weekly window.
- [Visible] [Alerts] **Repeated route failures now page once per reason until the route succeeds.** Failure alerts ignore changing digits when comparing reasons. Plain nonzero exits now include the last diagnostic line when available, with credential patterns redacted.

## [1.21.0] - 2026-11-20

### Added

- [Visible] [Platform] **Ledger changes stream over HTTP, and the ledger records sessions.** `GET /api/dispatch/changes` sends ledger changes as newline-delimited JSON to local programs that hold the owner token, and the browser app now refreshes when a change arrives instead of polling every three seconds. It polls only while the stream is down. A new `sessions` channel records when the service first sees a session id on a job and when that session's title changes, and `ledger_changes` takes a `channel` argument that defaults to `jobs`. `jobs-live.json` adds the ledger's `cursor` and the `sessions` rows, which the Claude Code pane does not draw.
- [Visible] [UI] **Live jobs button above the prompt.** In the Claude Code and Claude Desktop mod, the row above the prompt always shows one slim line with "Augur", the number of live and closed jobs across all sessions, an "Augur live jobs" button (hotkey j), and the Open Augur button (hotkey o). The button opens the augur-jobs pane in any session that has the mod at any window width, while before the pane opened by itself only after the session started live jobs and often did not appear because Claude does not place a self-opening pane in a window narrower than 144 columns. The augur-jobs command still works, the same button sits in the alert row before Dismiss when an alert is showing, and a survey still takes over the row without the line drawing over it.
- [Visible] [UI] **Running version in the Usage header.** The Usage page header shows the version the desktop app reports as its own, such as 1.21.0-edge.119, in small muted text beside the title, and hovering it shows "Version 1.21.0-edge.119". A host that cannot report a version, such as the browser app served by the service when the shell gives none, shows nothing there.
- [Visible] [Providers] **The OpenAI API card shows project spend and a 7-day strip from the Usage page.** With "Read OpenAI billing page" on, Augur reads the platform.openai.com Usage page for the project selected in its filters and shows daily spend plus request and token totals for the last 7 days. Accounts without billing permission get these figures too.
- [Visible] [UI] **The Usage page hides money rows whose amount is zero.** Meters, errors, and sign-in notes still show, and the Show hidden rows checkbox (h in the terminal screen) brings the zero rows back and saves the choice.
- [Visible] [Providers] **Grok jobs that end without their expected file are resumed.** A Grok job run with `--expect-file` (MCP `expectFile`) that ends its turn without the file is resumed in the same Grok session up to 2 times, each time as a new job linked to the first, with a note to wait for background work using a blocking command and write the file. Jobs started in a named conversation or without a session id are not resumed, and after two resumes without the file the last job stays `artifact_validation_failed`.
- [Visible] [Providers] The new `claude-exec` adapter runs Claude Code (`claude -p`) on an Anthropic API key, so a route can give a Claude model tools and bill the API key instead of a subscription. Read jobs get Read, Grep, and Glob only. Write and full jobs approve every tool, and the none tier disables built-in tools. A small wrapper reads the stored key when the job starts, so the key never reaches the service or a job file. Every job passes a turn cap (default 40, range 1 to 500) and a dollar cap (default $2, up to $50). A job that hits either cap fails and does not hold the route as a spent allowance. Profile context is trimmed with `--bare` unless the route's `ambient` is `keep`. Named conversations resume with a session id. The configuration reference lists the route options.
- [Visible] [Providers] An `openai-api` route with Request type `images` now runs `generate_images` and `image_to_image` jobs and saves each result in the job's folder as image-1.png, image-2.png, and so on, with example routes openai-image-fast and openai-image-quality.
- [Visible] [UI] The Usage page and Settings have an OpenAI API card that shows calls, tokens, images, and estimated cost for jobs on `openai-api` routes, and it can read prepaid credit, promotional credit, and the month's spend from the platform.openai.com billing page after you sign in.
- [Visible] [Platform] Added the "Slots kept for quick jobs" setting (`quickSlots`, default 2) to hold job slots back from long jobs such as Codex runs and web chats, so quick API jobs no longer wait up to 30 minutes behind them. Set it to 0 to turn the reservation off.
- [Visible] [UI] The `augur-jobs` pane draws each job as a card with colored `ORIGIN:`, `JOB:`, and `ACTIVITY:` or `RESULT:` lines, starts on this session's jobs with `f` to switch to every session, lists the last 30 ended jobs in a collapsed CLOSED section that `c` opens, and opens by itself only for this session's live jobs.
- [Visible] [UI] Live cards in the augur-jobs pane have a Cancel job button that needs a second press and writes to `cancel-requests.jsonl`, which augurd reads to cancel the job, and the pane has an Open Augur button (hotkey `a`) that starts the app.
- [Visible] [Providers] Prompts on claude-api routes gained a `<!-- augur:cache-break -->` line: the text above it is sent as a cached system block that later jobs starting with the same text read at the cache-read price instead of the full input price, the text below it plus any attached files is the job, and a prompt without the line is sent as before. A new route option `cacheTtl` was added to set how long the provider keeps the cached text, either `5m` (default, 1.25 times the input price to write) or `1h` (2 times), and caching needs at least 512 tokens above the line on Opus 5.5, Sonnet 5.5, and Haiku 5.5.
- [Visible] [Providers] Claude API in settings gained a "Read credit from the Console" switch and a Sign in button that read prepaid credit, each promotional credit grant with its end date, and this month's spend from the Claude Console billing page (platform.claude.com), using a session kept in Augur's own window and read at most every 30 minutes, because the Admin API cannot supply these figures for a personal organization. The usage view gained an "of promotional credit ends <date>" note for the grant that ends first.
- [Visible] [Platform] `python train.py promote` now compares accuracy and calibration for the new and live adapters on the same test rows, where it used to compare exact-match accuracy alone with NLL breaking ties. The new adapter replaces the live one only when at least one question wins and none loses. A question wins when exact accuracy rises by at least `--margin` (default 0.03), or stays level while Brier score falls by at least `--brier-tol` (default 0.01). It loses when exact accuracy or NLL falls, Brier rises by more than `--brier-tol`, ECE rises by more than `--ece-tol` (default 0.03), or Brier on the newest half of the rows rises by more than twice `--brier-tol` (checked only when that half has 40 or more rows). A question with fewer than `--min-n` (default 300) test rows is reported as underpowered, `--require-n N` makes fewer than N rows a hold, and `--force` still skips the comparison. The printed verdict and the adapter's manifest also show Brier score, risk-coverage area, reliability by confidence bin, recall and mean confidence by true option, and milliseconds per row.
- [Visible] [Platform] **Failed jobs now show why they failed.** `augur job` prints a `Reason:` line under the usage line, and `augur result` prints one before the answer for failed, killed, lost, and artifact-failed jobs. The ledger record gains an optional `failureReason` field, shown in `augur jobs --json` and the MCP `augur_job` tool.
- [Visible] [Platform] A premium label now runs from an automated caller, including the MCP `augur_run` tool, when the owner named it in one of the job session's last three typed messages within the past 360 minutes. The owner hook's `human_prompt` call records the named models, and the job records `named: true` with a `named_claim` event whose source is `prompt`. The agent token still cannot call `human_prompt` or send `named`, `allow`, or `released`, and `augur_pick` from the agent token still never offers a premium label.

### Changed

- [Visible] [UI] **Job cards are colored by state.** Cards on the app's Jobs page and the terminal Jobs screen get a tone from the shared card projection, so a failed, lost, or stalled job stands out before anyone reads its text. Red marks failed, lost, and node lost jobs, green marks completed or done ones, and running or queued jobs are blue. Yellow covers any stalled job whatever its state, along with jobs waiting for approval, being cancelled, cancelled, or killed, and every other state is grey. The app draws the tone as a 3 px left border in both themes, while the terminal screen uses it for the state chip's color.
- [Visible] [UI] **Provider cards move background notes behind an info mark.** On the Usage page, reset counts, sign-in and Cloudflare prompts, the last-7-days request and token line, and the Augur ledger activity line stay on the card, while gated model lists, per-model ledger lines, Codex counts of ChatGPT chat jobs, refill rules and answer times, and the organization billing note appear when you hover or keyboard-focus the small info mark. The gate line still shows Open or Closed and the points behind pace, and the terminal screen still prints every note.
- [Visible] [UI] **Jobs use one card layout in the app, terminal, and Claude Code.** The Jobs page, the Dispatch screen's job list, and the augur-jobs pane now draw each job with the same labeled lines, including new `TIMING:` and `USAGE:` lines that replace the cost and timing the pane used to fold into other lines. The Jobs page and the terminal list start on this session's jobs, with a "This session" / "All sessions" switch (terminal key f) and a collapsed Closed section of the last 30 ended jobs (terminal key c), which the ledger response now carries directly so it does not depend on the loaded history page.
- [Visible] [UI] **The OpenAI API card is shorter and tracks spend against a monthly budget.** The card drops prepaid credit, promotional credit, the Today and Month estimate rows, and the calls-without-a-price line, and it now shows the organization's spend this month, a Monthly budget bar such as "$62.10 of $250", and one activity line from Augur's ledger. The new Monthly budget setting (`monthlyBudgetUsd`) sets the budget and means $250 when left empty.
- [Visible] [UI] **The Claude API card now shows the largest credit grant that has not ended as a Monthly credit bar.** Like the subscription meters, the bar gives the share used, a detail such as "456.27 of 500 left", and the grant's end date as its renewal date, so the card no longer lists the smaller promotional grants and the Usage page drops its "promotional credit ends" note.
- [Visible] [Platform] **Failed Codex, Grok, and mcode jobs now report the engine's own error message as their failure reason.** A failed `codex-exec` job takes its reason from the final error in its Codex session log and keeps `exit N` only when that log is missing or unreadable, so a provider cybersecurity block no longer looks like a crash. Job and ledger records also gain an optional `failureCode`, such as `cyber_policy`, shown in `augur job`, `augur jobs --json`, and the MCP `augur_job` tool. Grok and mcode jobs use the message from their error result, and mcode adds its error code when present.
- [Visible] [Providers] The Routes form saves the Allow web tools choice as true or false, so `allowWeb` on a `claude-exec` route saves as a boolean.
- [Visible] [UI] The Codex card shows how many ChatGPT chat jobs ran through Augur in the last 7 days, since ChatGPT in the browser now draws on the same allowance as Codex. The percentages on the card still come from Codex.
- [Visible] [Platform] With `runner.failover` on, a route whose job fails because the provider reports a spent allowance (rate, usage, or credit limits, quota, too many requests, resource exhausted) is now held for 24 hours: new jobs go straight to the first fallback that is not held, its waiting and running jobs with tools `read` or `none` move there too, and holds persist across restarts in `route-limits.json`.
- [Visible] [Platform] A model a person asked for now runs without Augur re-checking the claim, because `verifyNamed` defaults to `off` (it was `enforce`); set it to `enforce` to keep the check. Premium models are still refused for automated callers.
- [Visible] [Docs] The configuration reference now lists the `provider` route option of `hermes-exec` and explains that the DeepInfra host pin for the deepseek, glm, and mimo models lives in Hermes's own `provider_routing` settings and applies to read jobs only when `readMode` is set to `keep`. SECURITY.md and the engine-file list no longer mention OpenCode or sandboxed harnesses.
- [Visible] [Platform] The desktop app's updater now sets requireSignedVersion, so it installs an update only when the download's signature names the same version the update manifest announces and refuses a manifest that pairs a higher version with an older signed installer. Every published release and early build is already signed with its version, so no existing install loses its update path.
- [Internal] [Security] The Desktop installers workflow accepts a manual run only from main or a version tag, so code on another branch cannot reach the signing key.
- [Internal] [Security] **The relay's wrangler dev dependency moved from 4.141 to 4.158.** Its miniflare 5.20261104.0 beta brings undici 7.30.1 and sharp 0.35.5, replacing copies with 16 open high-severity Dependabot alerts, and the Workers types package moved to 5.20261109.1 to match. Only dev tooling changed: the bundled Worker code, desktop app, and service are unchanged.
- [Visible] [Platform] HTTPS responses the service reads for usage, update, and model-list lookups now stop at 8 MiB, and an API route's reply (chat text or embeddings) stops at 64 MiB and fails the job with "response too large". Laya, while busy and handing a request to another server through LAYA_FAILOVER_URLS, answers 413 for a body over 8 MiB, a limit LAYA_MAX_BODY sets in bytes.
- [Visible] [Platform] In the web chat, one person's uploaded files may total 1024 MB across all their chats (delete a chat that holds files to make room), a single message may hold at most 2 MB of text, and one chat may hold at most 2000 messages (start a new chat to continue).
- [Internal] [Security] When the service cannot limit its owner or agent token file to its owner because chmod or icacls fails, it now writes a warning to standard error naming the file and folder instead of continuing silently. In that case the folder's own access list is the only protection for the token.

### Fixed

- [Visible] [Security] Cogitator job submissions now apply the current fleet chain's lowest data ceiling, including when an earlier pick cleared the role for a lower data tier.
- [Visible] [Providers] **Routes that call GPT-6.x models on the OpenAI API, such as gpt-6.2-sol, no longer fail with HTTP 400.** Chat requests to api.openai.com now send the route's maxTokens as max_completion_tokens, so these routes keep their output cap without the old workaround of setting maxTokens to 0. Other OpenAI-compatible hosts (OpenRouter, DeepSeek, MiniMax, local gateways) still receive max_tokens, and a maxTokens of 0 still omits the limit.
- [Visible] [Platform] **The fal video runner now retries after a dropped connection.** `fal-call` repeats status checks, the result, and the video download up to 10 requests in all, waiting 2, 4, 8, 16, 32, then 60 seconds within the job's `timeoutS`, and it resends the submit only when the connection never opened, because a submit that was sent and cut off may already be billed. When retries run out after the submit, the job fails with `request failed after N attempts: <reason>` and the service adds no retry, while a submit that never connected fails with `request failed: <reason>` and `runner.networkRetries` can run the job again.
- [Visible] [Platform] **Jobs interrupted by an internet outage now run again instead of staying failed.** When a job fails with a lost-connection error, augurd runs the same request on the same route as a new job, up to `runner.networkRetries` times (Network outage retries, default 10, 0 turns it off), waiting 10, 20, 40, then 60 seconds between attempts. Jobs with `write` or `full` tools retry only if they left no answer and no recorded change. API jobs also retry a dropped connection inside the job, up to 10 requests within the job's `timeoutS`.
- [Visible] [Platform] **The service starts in a few seconds again instead of several minutes.** After the change feed landed, the job ledger's startup re-check read each job's last change through the wrong database index and scanned tens of thousands of rows per job, so a ledger of about 4,000 jobs took around 3.5 minutes to start. During that window the desktop app tried to restart the service, the restarts hit the database lock and exited, and every `augur` command, MCP tool, and dispatch call failed with "The service is not running" for several minutes. The lookup and the remote-refresh delete now use the per-job index, and each check takes well under a millisecond per job.
- [Visible] [Security] **A renewed sign-in on Linux is no longer lost when the Secret Service refuses saves.** Augur used to check only that the Secret Service could be read. An uninitialized or locked Secret Service could answer reads but refuse saves, so saving a renewed sign-in failed after the old refresh token was already spent, the new token was lost, and the user had to sign in again. An old Secret Service entry could also hide a newer value saved in the file. Augur now tests the Secret Service by saving, reading back, and removing a throwaway value. If the service refuses saves, or a save fails later, Augur saves to the file only the user can read and reads that file first until the service accepts saves, so a stale Secret Service entry no longer hides a newer one. If saving a renewed sign-in fails for any reason, Augur keeps the renewed session in memory and tries the save again at the next renewal, though a restart before a successful save still loses it.
- [Visible] [Platform] **Codex jobs that finish their turn but leave processes running now end on their own.** A Codex job whose worker left dev servers running could print turn.completed, write its answer, and still never end, sitting flagged as stalled until someone cancelled it by hand. If the Codex process is still running 15 seconds after the turn-completed event, Augur now ends the job's process tree, records the job as exited with code 0, and adds a note to its events.
- [Visible] [UI] **The status line now marks stale Claude usage.** When Claude's usage read is flagged stale, `augur status` and the line the Claude Code and Claude Desktop mod writes add the word `stale` after Claude's session and weekly numbers, and `augur status` raises its level to warn. Before, only other providers showed `stale`, so a stale Claude read looked current unless the whole usage file was more than 15 minutes old.
- [Visible] [Alerts] **A failed job that failover already moved to another route no longer raises a `job.failed` alert.** Before this fix, a provider limit such as a ChatGPT deep research rate limit (exit 70) raised a failure alert even when the next route finished the work, so one limit could send a burst of alerts to the webhook. A job with a retry (`retriedAs`) now stays quiet, and the retry alerts if it fails too, so the last failed job in a failover chain raises the alert. Stalled and over-usual-time alerts and the one-hour freshness rule are unchanged.
- [Visible] [Platform] **Chat-mode API jobs that hit their output limit now fail with a reason.** A job that stops at stop_reason max_tokens or finish_reason length fails with "output limit reached", naming the output token count and the route's maxTokens option, instead of completing with a cut-off or empty answer.
- [Internal] [Platform] **Jobs with short time limits no longer count a single scheduler tick as activity.** The job activity check now needs at least 50 ms of CPU growth between two looks in addition to 2 percent of elapsed time, so one 15 ms tick inside the 750 ms look used for a 3 second timeout no longer keeps a job running past its limit and failing two Windows supervisor timeout tests. Looks at the normal 15 second interval are unchanged because 2 percent of that is already 300 ms.
- [Visible] [Providers] **Signing in to OpenAI now completes for accounts without billing permission.** The sign-in window used to stay open on the billing page's Not Available message. It now closes, and the OpenAI API card notes that the account cannot read organization billing.
- [Visible] [Alerts] **A healthy job that prints nothing until it finishes, such as a Grok job, is no longer flagged as stalled.** Augur now counts a job as active while its processes use the processor, move at least 64 KB of disk or network data, or start new processes, so these jobs stop sending a stall alert on nearly every run. A job with no output and no process activity is still flagged after `stallMinutes`.
- [Visible] [Providers] **Example image routes saved without a Model no longer stop with "route option model is required".** An `images` route with an empty Model now takes its model from the route's label, and a Model you set still wins.
- [Visible] [Platform] **Sandboxed jobs no longer copy Rust or Maven build output into the workspace.** The copy skips a `target` folder that sits next to a `Cargo.toml` or `pom.xml`. Augur also checks the working directory at submit time and refuses one over 20000 files or 512 MB with a bad_request asking for a smaller `cwd`, before any job exists or the service stalls on the copy.
- [Visible] [Platform] The prose queue no longer fails every item with "cwd may not be inside the service data folder." Each prose group now runs in an `augur-prose-scratch` folder under the operating system's temporary folder, which is deleted when the group finishes, and items that failed before can be requeued and run.
- [Visible] [Platform] A route's parallel limit is now counted per provider and model id, so two routes whose policy labels name the same model share one limit instead of getting one each. A cap keyed by provider/id, such as caps."openai/gpt-x", now holds across every label for that model.
- [Visible] [Platform] `augur pick --named <model>` and `augur pick-preview --named <model>` now read the model name after the flag, where before they took `--named` as a switch with no value, ignored the model, and left an ask-first model such as `xai/grok` refused even when named. `--named=<model>` works as it did before, and `augur run --named` is unchanged and stays a switch.

### Removed

- [Visible] [Platform] Removed the `mcode-sbx` and `opencode-sbx` adapters, which ran a harness inside a Docker sandbox, along with the route options `sandbox`, `sbx`, `sbxPrefixJson`, the sandbox form of `workRoot`, and the OpenCode `host` pin option. A route that still names either adapter no longer loads, so point it at `mcode-exec` (MiniMax Code on the host, in a copy of the job folder) or `hermes-exec` (Hermes Agent), and drop both ids from the `adapters` list in the service config.

## [1.20.0] - 2026-11-07

### Added

- [Visible] [Platform] The new `mcode-exec` adapter runs MiniMax Code on this computer in a copy of the job folder and returns the changes as a patch, so a MiniMax route no longer needs Docker Sandboxes.
- [Visible] [Platform] Hermes routes have a `readMode` option. With `keep`, read jobs use your Hermes settings, so a provider pin still applies, while the default, `safe`, ignores them.

### Changed

- [Visible] [Security] `augur key set` now refuses a route that does not exist and names the host the key will be sent to. Model rules shows the destination host of each route before a model is confirmed, and its Confirm buttons stay disabled until the route list loads.

### Fixed

- [Internal] [Security] For jobs that run on a copy of the job folder, the copy is made without following links, and links found inside it are removed. The patch is collected with any git settings, hooks, filters, and attributes the job could have written in the copy ignored.
- [Internal] [Security] Every change to `routes.json` from the service, the `augur` command, the terminal app, or the desktop app now holds a lock and re-reads the file first, so two writers can no longer overwrite each other or skip the check that a route name is not taken. A busy file reports "The routes file is busy. Nothing was written. Try again."
- [Internal] [Security] The web chat service now counts each accepted send toward the user's daily message limit in a separate per-user daily counter, so deleting a chat no longer gives messages back and retries count too. If the browser disconnects while the service is still looking up models, the chat stops there and does not start the model call.

## [1.19.2] - 2026-11-07

### Fixed

- [Visible] [Platform] With failover on, a web chat job with tools `read` or `none` that stopped before it sent anything (the browser was unavailable, nobody was signed in, a human check was unfinished, or a page control was missing) now retries on the next route in its fallback list. Before, such a job stopped the chain, so a research chain of ChatGPT deep research, then Microsoft 365 Copilot, then plain ChatGPT chat never reached plain ChatGPT chat when Copilot failed this way.

## [1.19.1] - 2026-11-07

### Changed

- [Visible] [Platform] `--timeout` and `timeout_s` now stop a job only after it has been inactive for that many seconds, never while it is still working, instead of after that much wall time.

### Fixed

- [Visible] [Alerts] Failure alerts now fire only for jobs that ended within the last hour, so the first start after an update no longer raises an alert for every old failed job read into the ledger.

## [1.19.0] - 2026-11-07

### Added

- [Visible] [Platform] `augur jobs` lists ledger metadata scoped to the current session by default, with filters, counts, paging, refresh, and a watch that reconnects; the legacy execution filters still work.
- [Visible] [Platform] `augur job` shows a job's ledger attribution, summary source, times, usage, history, and chain links. Local execution commands accept qualified local ids and reject remote ids.
- [Visible] [Alerts] `augur nodes` reports node polling and reachability, and `augur alerts` lists persisted job alert events with time filters. Usage alerts can still be dismissed.
- [Visible] [Platform] MCP ledger queries support session scope, filters, paging, and change cursors. MCP also has read-only tools for counts, nodes, and alerts, and its job details contain metadata only.
- [Visible] [Platform] Replays and backlog releases carry job stamps. CLI and MCP session stamps fall back to the host session id.
- [Visible] [Alerts] Job webhooks can send the event payload, selected with the Webhook payload format setting in the app and the terminal.
- [Visible] [UI] The Jobs pages in the desktop app, the service-served PWA, and the terminal show ledger metadata, session scopes, filters, paging, and node health.
- [Visible] [Alerts] Job alerts have editable rules, desktop notifications that link to the job, a rotating JSONL outbox, optional HTTPS webhooks, and durable delivery receipts.
- [Visible] [Platform] **Laya can copy adapters to more than one machine.** `syncHosts` in `~/.augur/laya.json` lists more `user@host` targets alongside `syncHost`. A string entry receives the adapters, the registry, and the training row files, and an entry `{"host": "user@host", "rows": false}` receives the adapters and the registry only. `python packages/laya/src/sync.py push` copies to each host in order and reports each host separately, and a host that does not answer does not stop the others or leave a half-written registry. `status` prints the same per-host report, `pull` reads rows from the first host that receives them, and `--host` limits any of the three commands to one host. `push` and `pull` exit 1 after trying every host when any host failed. `push` now prints one JSON object, `{"hosts": [...]}`, even for a single host. Each sync host also joins the Laya pool as a failover server.
- [Visible] [Providers] **Retry on failure now also retries a job when the provider says its free allowance is used up, and a read-only job whose reply never arrived in time or whose browser connection was lost.** A used-up allowance counts as a provider limit, like a rate limit or quota message. A job with tools `write` or `full` is not retried after a missed reply or a lost browser, because it may already have changed files.
- [Visible] [Platform] The service records job attribution and summaries, receives job events from each node, and serves ledger queries and replayable watches. CLI runs accept session, title, origin, and summary flags. Full job metadata stays in the ledger for 90 days by default, after which finished jobs are compacted to summary rows.
- [Internal] [Alerts] The ledger persists stalled, failed, and duration alert events behind a sink interface. The duration rule does not fire until eight jobs have completed on the same route, node, and work kind.
- [Visible] [Platform] **Another program on the same machine can free Laya's video memory with `POST /yield`.** The server drops its checkpoints and adapters from video memory and empties the CUDA cache, and the next /v1/systemone request loads them again. Cogitator sends it before refusing a large model load for lack of video memory. The route serves loopback requests only and answers 403 to any request with an Origin header.
- [Visible] [Platform] **Windows updates no longer wait for or interrupt running jobs.** The installer stops the service with `augur service stop --keep-jobs`, which ends only leftover MCP server processes, then moves `augur-node.exe` and `jobhost.exe` aside so each running job keeps the old program until it ends while the new service carries on with it. If the installed command does not know `--keep-jobs` or the files cannot be moved, the installer waits for jobs to finish as before, and if that also fails it stops without changing anything. `augur service stop` accepts at most one of `--keep-jobs`, `--if-idle`, or `--wait`, and with `--json` it lists the ended process ids in `killedPids`.
- [Visible] [UI] **The Jobs page, the terminal Jobs tab, and `augur jobs` show each live job's last activity and a stalled marker.** The activity line sums up the job's latest output in at most 120 characters, such as the command a model is running, and a job is stalled when its process is alive but has produced no output for `stallMinutes` (10 by default, minimum 1, set in Service settings or `augur config`). Augur only flags a stalled job and never cancels it, and the new Running filter (`augur jobs --running`) lists only queued, awaiting-approval, running, and cancelling jobs.
- [Visible] [Platform] **The Claude Code plugin shows live Augur jobs.** The status line adds the live job count with stalled jobs, such as `3 jobs (1 stalled)`, and the `augur-jobs` pane lists one row per job with stalled jobs first. The pane opens the first time a live job appears in a session, and `/augur-jobs` opens it again. The service writes `jobs-live.json` in `~/.augur` for the plugin, with up to 50 live jobs and never the prompt or the answer.
- [Visible] [Platform] **`augur replay` and the `augur_replay` MCP tool run a finished job again on another route.** The new job uses the original's saved prompt and job settings, passes the same checks as any request, and shows "replay of <id>" in `augur job`, `augur jobs`, `augur_job`, and `augur_jobs`. A job cannot be replayed if it is unfinished, has no saved prompt, or used input files or a response schema. Agents can call replay with their own token, and `augur job <id>` is the same as `augur status <id>`.
- [Visible] [Platform] **One job can keep its prompt and input files with `--keep-prompt` on `augur run` or `persistPrompt` in `augur_run`, whatever the Keep prompts setting says.** `persistPrompt` false discards them even when the setting is on, and leaving it out follows the setting. A kept prompt is deleted with its job at retention (`retentionDays`, 30 by default).
- [Visible] [Platform] **A busy Laya server can pass /v1/systemone requests to other Laya servers listed in `LAYA_FAILOVER_URLS`.** While a game runs or other programs use the card, the request goes to the first listed server whose /load reports ready and not busy, and the answer comes back with an `x-laya-served-by` header naming that server. Forwarded requests carry `x-laya-forwarded: 1` and are never forwarded again, and only the content type and that header are sent on. `LAYA_FAILOVER_PROBE_S` (default 2) and `LAYA_FAILOVER_TIMEOUT_S` (default 120) set the probe and request timeouts in seconds, and an unset or empty list keeps the old 503 with Retry-After.

### Changed

- [Internal] [Providers] **The `window destroyed` line in `signin.log` now records the sign-in window's last address and whether a close was requested.** `last_host=` and `last_path=` hold the last address the watcher saw, without the query string or fragment, so a page that closes in under one watcher check is not captured. `close_requested=` is true when a close request came before the window was destroyed, and this tells a person closing the window apart from the page closing itself.

### Fixed

- [Visible] [Platform] When a node cursor expires, Augur resumes polling and shows a persistent history gap. Unfinished jobs with missing events appear as node-lost until a newer event arrives.
- [Visible] [Platform] **`augur wait` and `augur run --wait` keep waiting when the service restarts.** They used to exit with "The service is not running (ENOENT)" and a success-looking code while the job kept running. They now retry until the service returns and note the outage on stderr.
- [Internal] [Platform] **The Laya server's model resolver accepts the resolve function Laya 0.4 passes in.** Laya 0.3 calls the same function with the model name alone. A name that starts with `laya:` is returned unchanged, and any other name is forwarded to the stock resolver with the extra arguments.
- [Visible] [Providers] **A sign-in window that closes by itself within seconds of opening now reopens once.** Before, the provider's reading stayed missing with no message until you tried again. A window that closes within 90 seconds, before it reaches another host and without a signed-in reading, reopens one second later, and the settings and setup screens now show a notice naming the site whenever a sign-in window closes without a signed-in reading.
- [Visible] [Platform] **The game check and idle unload keep working when Laya cannot read the graphics card.** Before this fix, a missing `nvidia-ml-py` package turned off every load-gate protection, so Laya stayed in video memory while a game ran and the game stuttered. Now only the GPU-use and video-memory readings are missing, and GET /load shows the error in a new `sample_error` field. The README install command now installs `nvidia-ml-py` alongside `laya`.

## [1.18.0] - 2026-11-04

### Added

- [Visible] [Providers] **An opt-in standard catalog trims the Rules list to a fixed set of models with uniform lower-case labels.** To turn it on, put `{"catalog":"standard"}` in `catalog.json` in `~/.augur`. Augur applies it once on the next start and keeps it from then on. Labels such as `claude/opus` and `openrouter/deepseek` carry no version, and the provider's versioned id appears beside each one, while a daily refresh moves the entry to the newest release in its series. Earlier labels still reach the same model as hidden aliases, models outside the catalog are removed, and an added model never gets a wider data level than the model it comes from.
- [Visible] [Security] **OpenRouter models in the standard catalog (deepseek, glm, mimo) run only on DeepInfra in the US, with data collection denied and zero data retention.** The new opencode-sbx route option `host` pins an openrouter model to one host and turns off fallbacks, so OpenRouter fails the request rather than send it anywhere else. Each pinned model's rule records the host, its country, and that prompts are neither retained nor used for training. The option is listed as Pinned host in the adapter table in docs/configuring.md.
- [Visible] [Providers] **The standard catalog adds `chatgpt/research`, `chatgpt/image`, `m365/claude`, `m365/gpt`, `openai-api/moderation`, and `cogitator/laya`.** Laya moved into Cogitator, and every Cogitator model now appears in the list.

### Changed

- [Visible] [UI] **The Node view in Model rules is renamed Visual and now draws a four-ring donut for each activity.** Regulated sits at the center and Public on the outside, and a model appears only in the rings its data level clears. MiniMax, for example, shows in Internal and Public only. Each ring's shares are recalculated to total 100 percent, hovering a model lights it up in every ring, and the old data-level selector on the dial is gone because all four levels are always on screen.
- [Internal] [Platform] **A route that points at an earlier model label runs the model the label became and shows the new label.** Rule matching, models named in messages, and balance entries accept earlier labels too.

## [1.17.0] - 2026-11-03

### Added

- [Visible] [Platform] **Settings has a Release channel choice: Stable, the default, or Early.** Early installs a new build of the main branch after each merge so you can test features before a release is tagged, and these builds can break. Switching back to Stable keeps the installed version until a newer tagged release appears.
- [Visible] [UI] **Added a node view that edits each activity's model mix as a donut, with undo history and reduced motion support.** Catalog adds now keep existing levels and respect refusals. Copy and suggest each undo in one step, and small positive shares stay visible. Pointer cancellation, keyboard batching, selection isolation, search drafts, tooltips, phone controls, and focus in the node view were fixed.
- [Visible] [Providers] **Added Claude API key support with a key test.** Existing route-specific keys still apply. Usage refresh for the Claude API provider now stays offline. Route planning checks that baseUrl is valid, and requests accept a baseUrl that ends in a v1 path. Test key results now last only for the current session.
- [Visible] [Platform] **`augur run` and the augur_run tool take a per-job effort and an answer schema.** The effort overrides the route's setting for that job. Codex and Grok routes enforce the JSON Schema with native structured output, other routes get it in the prompt, and an answer that fails it adds a warning to the job.
- [Visible] [Providers] **Augur reads the Cogitator gateway's catalog endpoint with the manage key.** Entries that declare their uses replace the shipped descriptions, role chains come from the live roles, and each peer's models are described by that peer's own catalog. A gateway or peer without the endpoint keeps the shipped descriptions.
- [Visible] [UI] **In the Node view, drag a model from the full list onto the dial to add it, or back to the list to remove it.** Buttons and the Delete key do the same, and each change can be undone. A drop that cannot work explains why in a dialog, and removing the last model or adding a blocked model asks first.
- [Visible] [UI] **Augur Chat is a chat page for every chat model you have set up.** The service serves it at `/chat/` beside the web app, it opens with the same web token, and a phone can add it to the home screen as an app. Models on your own network are listed first. Replies stream in as Markdown, a model's reasoning sits in a block that folds away, and each reply shows the tokens it used and its cost when known. A message can carry up to 8 attachments of 25 MB each. Saved chats are grouped by date, pinned chats stay on top, and search finds words in any message. They are stored unencrypted in the service's data folder, as [docs/chat.md](docs/chat.md) describes.
- [Visible] [Security] **Each chat has a data level, and a chat can be temporary.** Every send is checked against the same rules as a job, and only models cleared for the chat's level (public, internal, sensitive, or regulated) can answer it. Once a chat has messages, its level can go up but not down, because its history goes to whichever model answers next. A temporary chat is kept in the service's memory only and is gone when it is deleted or the service restarts. The web token opens every saved chat.
- [Visible] [UI] **Chats branch, and each chat keeps its own model settings.** Editing a message or writing a reply again, with the same model or another, starts a branch, and a `1/2` switcher steps between versions. The settings drawer holds a system prompt and the settings the model offers, each with a plain explanation and the model's default, and only the values you change are sent.
- [Visible] [UI] **The chat has a command palette and keyboard shortcuts.** Ctrl+K (Cmd+K on a Mac) finds any command, recent chat, or model, and other keys stop a reply or reopen the last message for editing. Preferences cover the theme and text size along with a few display switches, and a JSON skin stored in the browser under `augur.chat.skin` re-themes every color.
- [Visible] [UI] **Augur Chat has users, each with their own chats, token, and model list.** The owner adds users and devices with `augur web user` and `augur web device` or from the Manage users panel in the chat page, and each gets an `augc_` token that opens only the chat. A user has a list of allowed models, a data-tier cap, and an optional daily message limit. People see only their own chats, and existing chats stay the owner's.
- [Visible] [Security] **Augur Chat can run on its own https listener that serves only the chat.** Set `web.chatPort` to open a second listener that serves the chat page and `/api/chat/*`, returns 404 for everything else, and does not accept the owner's web token. With `web.accessTeam` and `web.accessAud` set, people signed in through Cloudflare Access open the chat with no token, matched to a user by email.
- [Visible] [Providers] **Model picks now count ChatGPT use against the Codex weekly allowance.** Until now `chatgpt/web` always showed full headroom, so research picks kept landing on it however much of the shared OpenAI allowance Codex had used. The pick reason for `chatgpt/web` now says its figures are shared with Codex.
- [Internal] [Platform] **The service runs a chat service behind `/api/chat/`.** It lists the chat-capable routes with what the rules allow each, keeps saved chats in SQLite and temporary ones in memory, stores attachments, and streams each reply from a process of its own, so the provider key never enters the service process.

### Fixed

- [Internal] [Platform] **The service no longer keeps stale premium gate and surplus-window state when a virus scanner or another program briefly holds gate-state.json open on Windows.** Both writes to gate-state.json now go through the existing atomic write with retries instead of a bare rename or direct write that dropped errors, and an unreadable current file is rewritten instead of trusted. The service package test timeout is now 60 seconds instead of 5 because a loaded Windows CI runner took 10 to 40 seconds for tests that finish in under a second locally.
- [Visible] [Windows] **Refreshing Jev or Claude usage no longer shows a window that looks like a sign-in prompt.** Augur reads the account page in a background window, and on Windows that window used to sit on screen for about 30 seconds before closing. The window now opens off screen and ignores mouse input, and you still sign in through the sign-in window that Settings opens.
- [Visible] [Windows] **The TypeSafe sign-in window no longer closes by itself before you finish logging in.** A sign-in page can ask its own window to close, and that request used to shut the Augur sign-in window. The window now ignores the request and stays open until Augur has read the balance or you close it.
- [Visible] [Windows] **The TypeSafe sign-in window writes a local `signin.log` trace of its navigation and account-reading results.** The trace contains URL hosts and paths without query strings or fragments, and it never records page text, cookies, or tokens.
- [Visible] [Windows] **When pressing Update leaves Augur on the old version with no message, two log files now show what happened.** Augur writes each step to `update.log` in %APPDATA%\com.neostryder.augur: the check, the download size, the handoff to the installer, and any error. The installer writes `update-install.log` in %LOCALAPPDATA%\Augur with the steps it takes to stop the Augur service before copying files, and neither file holds passwords, tokens, or page text.
- [Visible] [UI] **The TypeSafe and Claude sign-in window stays open until Augur reads your account page (the credit balance, for TypeSafe), then closes itself.** It no longer gives up after 15 minutes, and Augur waits 30 seconds or for a page change before retrying a failed reading. A downloading update now waits for you to close the window before installing and restarting Augur.
- [Visible] [UI] **Node view search keeps the cursor and selection while you type.** Results update with each keystroke, and model search matches names, providers, and descriptions regardless of case and punctuation. A message shows when nothing matches, and Escape clears the search first.
- [Visible] [UI] **Switching Model rules to Node view no longer flickers.** The page builds the Node view first and swaps once, and the dial's entrance animation no longer replays on each redraw.

## [1.16.0] - 2026-10-31

### Added

- [Visible] [Providers] **Cogitator entries share one catalog of uses, strengths, limits, sizes, and activity fits.** Live management fields override the shipped descriptions. `augur models` and `augur_models` show live roles, chains, entries, and offers for missing rules or routes. Only the owner can accept an offer with `augur models accept`. New entries stay unreviewed, and routes never receive a key from the catalog. Seeded activity strengths fill unset rules, while explicit blocks, data clearance, fleet availability, cold loads, and memory pressure still apply.

### Changed

- [Visible] [Providers] **Cogitator can tell Augur's calls apart.** A route with `requestClass` set to `cogitator` now sends `x-cogitator-source: augur`, along with the route name, the activity and the priority class, so Cogitator's Activity tab can label the call as coming through Augur.
- [Visible] [Platform] **The installer waits for running jobs instead of stopping.** `augur service stop --wait` lists each job that holds the service (id, route, activity, start time, caller), waits for them to end, then stops the service. The Windows installer uses it, so an update starts by itself once the jobs finish. It gives up after two hours and names the jobs still running.

### Fixed

- [Visible] [UI] **With Columns set to Auto, the tray panel no longer switches between one and two columns on every refresh.** Auto measured card height at the window's current width, so in the wide two-column window the cards measured short enough for one column, and in the narrow one-column window they measured tall enough for two. Card height is now always measured at the one-column width, and the layout changes only when the cards stop fitting on the screen.
- [Visible] [Platform] **Start at login now stays on after updating Augur with the Windows installer.** Running the installer by hand, rather than the in-app updater, removed the Windows login entry, so Augur stopped launching at sign-in while the setting still showed as on. Augur now saves the choice in its settings folder and puts the entry back at each start if Windows no longer has it, and it also remembers turning the setting off from the panel or the tray menu.
- [Visible] [UI] **The sign-in window for Jev (TypeSafe) and Claude now opens on top and takes focus.** It could end up behind the browser or other windows during Google sign-in. The off-screen window that reads the account page in the background can no longer take focus, so a reading does not pull focus away from the sign-in window.

## [1.15.1] - 2026-10-28

### Fixed

- [Visible] [Providers] **`augur_route_add` checks for a duplicate model only within the route's own provider.** A Copilot model can now share an id with a Codex model and still get its route. A route for a model the same provider already holds is still held for you.

## [1.15.0] - 2026-10-27

### Added

- [Visible] [Security] **`AUGUR_KEYSTORE=file` keeps every key in a file on any computer.** The key store is the operating system's -- the Windows credential store, the macOS Keychain, or the Secret Service on Linux -- and falls back to a file only where none of those answers. Setting the variable uses that file everywhere, which is what a computer with no keychain service needs, and it holds the key in plain text, so the file is written with mode `0600` inside a `0700` folder and its whole contents replaced through a temporary file and a rename. [Where keys are kept](docs/configuring.md#where-keys-are-kept) has the details.
- [Visible] [Providers] **Augur's own Claude sign-in ships with Augur again.** Run `augur login claude` and paste the code Claude shows, or sign in from the Claude card in Settings. Augur keeps only the refresh token in the operating system's key store; the access token stays in memory.
- [Visible] [Platform] **Prose requests can wait in a queue and run as one batch.** `augur prose add` queues a request from flags or a JSON file, `list` and `status` show the queue, `run` submits a due batch in the background, and `approve` releases an urgent request. A batch is due at 10 normal requests or once the oldest has waited 24 hours, and the new service settings `proseBatchSize`, `proseBatchHours`, `proseRoute`, and `proseAutoRun` change the thresholds, the route, and whether the service starts due batches by itself. MCP clients get `augur_prose_add`, `augur_prose_list`, and `augur_prose_status`. Running and approving stay with the owner, and the MCP server can do neither.
- [Visible] [Platform] **Models can follow a series, and newer releases show up as offers.** `augur alias set <label> --kind <kind> --pattern <glob>` puts a model in a series. The service looks for newer matches every `aliasRefreshHours` hours (24 by default, 0 to stop) and whenever `augur alias refresh` runs. Before a newer model becomes an offer, Augur checks the pinned host and the input kinds, and on API routes it sends a short test job with no tools. Embedding series get a notice instead of an offer. `augur alias accept` queues the new id for the owner and moves the matching routes in `routes.json`, `augur alias reject` drops the offer, and MCP clients can read it all with `alias_list`. Offers need listing dates, which only OpenRouter provides, because the Codex cache has none and Copilot has no listing.
- [Visible] [Platform] **A role limits a pick to the models it names.** `augur roles set <name> --activity <activity> --candidates <labels>` sets up a role, and `augur pick --role <name>` ranks only its candidates. With `--caller-chooses`, the first pick lists the candidates the rules allow and a second pick with `--model <label>` records the choice. `augur_pick` takes `role` and `model` for the same thing. Role and series edits wait for the owner, and `augur_policy_edit` refuses them.
- [Visible] [Platform] **Jobs can run with no tools at all.** The `none` tool tier works on `openai-api`, `anthropic-api` and `fal-api` routes, and the adapters that cannot hold a job to reading refuse it with `read_not_enforceable`. `augur_run` does not offer it.
- [Visible] [Platform] **New activity for turning one image into another.** Its id is `image_to_image`.
- [Visible] [Platform] **Premium models wait for the owner.** A model in the new `gate.premium` setting is picked only when the caller names it. Every pick and run now records whether a person or an automation asked, set with `--caller interactive|automated` or `AUGUR_CALLER`, and automation never gets a premium model. A job hands its own intent to the commands it runs through `AUGUR_CALLER`; on a delegating route, a child job is automated whenever its root job was; and the agent token always counts as automated. People still get the `gate.paceLift` models unnamed while their provider runs `gate.open` points behind pace, until it is back within `gate.close`. Each gate event becomes a line in `gate-ledger.jsonl` in `~/.augur`, without task text. `augur gate status`, `augur gate report` and `augur gate record` read and add to it, the `gate_status` and `gate_report` MCP tools read it, and the dashboard and the terminal app's usage page show each provider's gate.
- [Visible] [Platform] **A surplus window opens the premium models before a reset wastes the allowance.** Providers in `gate.surplus.countdown` get one once their weekly reset is `gate.surplus.hours` away or closer and at least `gate.surplus.open` points are unused. It closes under `gate.surplus.close` or at the reset. The budget is unused points minus `gate.surplus.margin`, and every completed premium job draws on it. While the window is open on a fresh reading and has budget left, a person can pick and run that provider's `gate.paceLift` models without naming them. `augur gate status`, `augur balance`, the dashboard and the terminal app show either the unused points, the time until the window opens, or that it is open or spent until the reset.
- [Visible] [Platform] **Premium work can wait in a backlog for a surplus window.** `augur backlog add` puts an item in `premium-backlog.jsonl` in `~/.augur`, optionally with an estimate in points of the provider's weekly allowance. Once the provider's window can cover that estimate, the service runs the item as an automated job under the usual rules, one per provider at a time and earliest deadline first. Items refused for a passing reason, a paused model or a spent quota for example, stay in the queue; items still waiting at their deadline expire. Agents add items with the agent token or the `augur_backlog_add` tool, and those wait for the owner's `augur backlog approve`. `augur backlog list`, `status`, `run`, `run --dry-run` and `drop` do the rest. No MCP tool approves, runs, releases or drops an item.
- [Visible] [Platform] **Backlog items that wait for your approval are easy to see.** The dashboard lists each one with an Approve button, the terminal app's usage page lists them with their ids, and `augur gate status` ends with their count.
- [Visible] [Platform] **You get an alert when premium work needs you.** One alert covers each backlog item that waits for approval, and another covers a surplus window with under 12 hours left, budget unspent and nothing queued. They reach system notifications, the app's feed and the phone, and they clear once the cause is gone.

### Changed

- [Visible] [Platform] **The shipped balance treats `image_to_image` as everyday work.** Its depth defaults to everyday, as `generate_images` does, and `depth.image_to_image` changes it.
- [Visible] [Platform] **Sol, Opus, Grok and their Copilot versions now wait for the owner by default.** Both profiles ship `gate.premium` with `codex/sol`, `claude/opus`, `xai/grok`, `copilot/gpt-6.1-sol`, `copilot/claude-opus-5.5`, `copilot/grok-4.7` and `copilot/gemini-4-argon`, and `gate.paceLift` with `codex/sol`, `xai/grok` and `claude/opus`. The pace lift opens at 20 points behind and closes under 10. Surplus windows cover Claude and Grok, opening 12 hours before the reset with 10 points unused and closing under 5, with 5 points held back.
- [Visible] [Platform] **The MCP server and other agent-token callers count as automated.** Their picks leave out every model in `gate.premium`, and a run on one is refused with the cheapest allowed route named instead.
- [Internal] [Platform] **The alias and backlog files share one file lock.** The alias lock now also takes over a lock left by a process that is gone, and creates its folder when it is missing.
- [Visible] [Platform] **`augur balance` has Notes and Surplus windows sections.** Notes lists ignored settings, such as a Copilot label in `gate.paceLift` or a Codex or Copilot entry in `gate.surplus.countdown`. When the owner runs it, it also saves the gate's current state; an agent's call only reads it.

### Fixed

- [Visible] [UI] **Setup onboarding no longer clips its choice explanations or step labels.** Long copy wraps within its column at wide and narrow terminal sizes, and the duplicated keyboard instructions have been removed from the screen body.

## [1.14.1] - 2026-10-23

### Added

- [Visible] [Platform] **A route can be limited to a number of jobs at once.** The new `caps.<route>.parallel` setting holds a route to that many running jobs, however many picks started them, and a job over the limit waits in the queue. Named routes are held to it too, which the pick limits do not do.

## [1.14.0] - 2026-10-22

### Added

- [Visible] [Providers] **An OpenAI-style route can moderate text and images.** A route whose `mode` is `moderation` takes the new `moderate` activity and sends the prompt, text files, and images to the moderations endpoint. The answer is a JSON object with the overall `flagged` verdict, the per-category flags, and the raw per-category `scores`, so a caller can set its own threshold.

## [1.13.1] - 2026-10-22

### Added

- [Visible] [Providers] **A Hermes route can name its provider and reasoning level.** The `hermes-exec` route options `provider` and `effort` are passed to Hermes as `--provider` and `--reasoning`, so a hosted model such as an OpenRouter one runs through Hermes with no sandbox.

### Fixed

- [Visible] [Providers] **A large or looping working directory no longer freezes the service when a sandboxed job starts.** The copy for a sandboxed job skips symlinks and junctions, and it stops with a reason that suggests a smaller `cwd` once the folder passes 20000 files or 512 MB.

## [1.13.0] - 2026-10-22

### Added

- [Visible] [Providers] **An API route waits out a gateway that preempts its request.** When a local gateway such as Cogitator answers 503 `preempted` because a person's request took the model, the call waits the `Retry-After` seconds and tries again up to three times, and a job that is still preempted goes to the route's fallback instead of ending as an ordinary failure.
- [Visible] [Providers] **A new `fal-api` adapter makes videos on fal's hosted queue.** A route on it takes `generate_video` jobs, where the prompt describes the video, an attached image becomes the first frame, a second image the last frame, and an audio file the target audio. Before anything is sent, Augur multiplies the route's price per second at the chosen resolution by the length and refuses a job whose estimate passes `maxUsd`, and the finished video is saved in the job folder. The key comes from the key store or a named environment variable, goes only to fal's queue, and is never written to a job record; the route options are in [docs/configuring.md](docs/configuring.md).
- [Visible] [Providers] **A new `reverse_engineering` activity covers taking apart a shipped program, package, or web app, and each activity can bring its own tools and instructions.** Reverse engineering counts as deep work in picks, like `write_code` and `reason_critique`, and a model is offered for it only when the rules give that model a weight for it. `toolkits.json` in `~/.augur` ties an activity to a charter pack and to MCP servers: Codex and Copilot CLI jobs get the servers for that one job, and Grok jobs use a server registered once with `grok mcp add`. A job on a route that cannot carry the tools runs without them and records a warning; see [docs/configuring.md](docs/configuring.md#tools-and-instructions-for-an-activity).
- [Internal] [Providers] **The Laya trainer can check a finished adapter for collapse.** After training it checks whether the adapter's logits and loss barely moved, and `promote` and `set` refuse an adapter it flags. Upstream's label-tag positive control and an annealed `rlcd` loss are available as trainer options, and the old loss and the fit floor stay reachable through `--legacy-temp` and `--calib-min`.
- [Visible] [Providers] **Every route now reports what it can take.** The route listings in `augur routes`, the `routes` call, and the MCP tools show which attachment kinds a route accepts, whether it reads images, embeds text, or transcribes audio, and its size limits. An embeddings route also shows its model and vector length, so a caller can rule out a route before it submits a job.
- [Visible] [Providers] **An embeddings route on the `openai-api` adapter can state its vector length with the new `dimensions` option.** The value is reported beside the model in the route's capabilities.
- [Visible] [Platform] **A local app can run jobs over HTTP with `POST /api/dispatch`.** Only connections from the same computer are accepted, and each call needs the web token. It runs as an agent, so it can submit and watch jobs and ask for a pick or the route list, but it cannot change rules.
- [Visible] [Providers] **An embed job takes a batch and answers with the vectors.** A prompt that is a JSON array of strings becomes one input per string, with text files added after them, up to 256 inputs. The job's answer is now one JSON object with the model, the vector length, and the vectors in input order, so `augur run --wait` prints them on standard output. The copy in the job folder stays.
- [Visible] [Providers] **A model limited to patch-only output can now run a text-only, read-only job on a plain API route.** The rule asked for an isolated workspace copy on every job for such a model, so MiniMax could not take an image job over its API. A job that asks for text only with the read tier, on an adapter that holds the read tier itself, no longer needs one. A write tier or a patch request still does.

### Fixed

- [Visible] [Providers] **The shipped balance rules for MiniMax now match the model under any label in its family.** They were keyed to the label `minimax/m3`, so when the live model sync replaced MiniMax-M3 with MiniMax-M3.1-Flash, the balancer lost the model's light tier, its long-context and summary preferences, and its second-opinion seat. The rules now use the pattern `minimax/*m3*`, which also covers the next version.
- [Visible] [Providers] **`augur_route_add` checks for a duplicate model only within the route's own provider.** A Copilot model can now share an id with a Codex model and still get its route. A route for a model the same provider already holds is still held for you.
- [Internal] [Providers] **The Laya server loads its checkpoints on the first request instead of at start.** A restart no longer holds about 4.9 GB of video memory until a request, the busy, game, and idle unloads work as before, and the server ignores `LAYA_PRELOAD` and no longer sets it.
- [Internal] [Providers] **The Laya server now uses the temperature fitted for each question type.** It had stored the fit in the adapter's manifest and never applied it, so confidence scores came from the base checkpoint's temperature. The server reads `temperature_by_type`, restores the base values after each prediction, and reports them in its routing answer. The trainer also stops dividing logits by the base temperature, so the next adapters train on raw logits, and it refuses to fit a temperature from fewer than 50 items per type.

## [1.12.0] - 2026-10-17

### Added

- [Visible] [Platform] [Security] **The web app serves https with a certificate the service makes itself, with nothing to install or manage.** The new `web.tlsAuto` setting chooses when. At the default, `auto`, the service uses its certificate whenever `web.host` is a network address, `on` uses it on `127.0.0.1` too, and `off` never makes one. The service keeps the certificate for this computer's names and addresses in its data folder and makes a new one before it expires or when a name is missing. Each browser warns about it once, and `augur web` and the service log show its SHA-256 fingerprint to compare with the warning. `web.tlsCert` and `web.tlsKey` take precedence when both are set; see [docs/web.md](docs/web.md#self-signed-https-with-webtlsauto).
- [Visible] [Providers] **A reset ledger began recording early resets, when a provider resets a usage window before the time it reported.** Codex weekly limits have done this repeatedly. Each reset, and each change in reset credits with no reset, goes on one line of `resets.jsonl` in the app's settings folder, which keeps growing so a pattern can show over weeks and holds no keys or tokens. `usage.json` gains a short `reset_pattern` note for each provider with resets on record.
- [Visible] [Providers] **`augur resets` shows the reset ledger, with a summary for each provider and meter and a table of recent events.** `--provider` and `--limit` narrow it, `--json` prints the service's JSON, and with fewer than 10 resets the summary says the sample is too small to show a pattern. The web service has the same data at `/api/resets`, and the read-only `augur_resets` MCP tool returns it to agents.
- [Visible] [Alerts] **A new idle alert says when a provider that Augur spends in full has gone unused.** It fires when every weekly limit of that provider has stayed under `alerts.idlePct` (5% by default) for `alerts.idleHours` (6 hours by default), repeats at most once a day, and goes to the bell and Claude Code unless you change the grid. Both settings appear under Alerts in Settings.

### Changed

- [Visible] [Platform] [Security] **A service that listens on a network address now serves the web app over https.** Old `http://` links and bookmarks stop working, so run `augur web` for the new links, and each browser warns once about the self-signed certificate. Set `web.tlsAuto` to `off` to keep plain http. The plain-http warning in `augur web` and the service log now appears only in that case.
- [Visible] [Providers] **The balance report notes early resets beside a provider's headroom.** A provider with early resets in the ledger gets a sentence such as "2 early resets recorded." after its headroom line.

### Fixed

- [Visible] [Security] [Providers] **Redirects to another origin no longer carry the provider key.** The service's HTTP helper, which handles provider reads and the Cogitator gateway, resent the original headers and body on every redirect hop, so a provider or proxy that redirected to a different host received the key in the Authorization header. When a redirect changes the scheme, host, or port, only the Accept and Content-Type headers are kept and the body is dropped. A 303, or a 301 or 302 on a non-GET request, is now followed as a GET. Redirects still go only to https or home-network addresses.

## [1.11.0] - 2026-10-16

### Added

- [Visible] [Providers] [Security] **Programs that call Jev can point at `http://127.0.0.1:8020` and leave the TypeSafe key out of their own config.** The new Jev gateway, built with `node scripts/build-gateway.mjs`, holds the key and the `jev-preview` alias in `~/.augur/jev-gateway.json` and refuses to send `sensitive` or `regulated` requests anywhere but Laya. Usage goes to `~/.augur/jev-gateway-usage.jsonl` without the request text; see [docs/jev-gateway.md](docs/jev-gateway.md).
- [Visible] [Providers] [Security] **`augur grade <rubric> --task ... --candidate ...` scores an answer against a rubric in `~/.augur/rubrics`.** Grades start in shadow mode and only produce pass or fail verdicts after `augur label <grade id> --grade agree|high|low` has collected enough agreement, which for a low-stakes rubric means 30 labels at 85%. Text in the `sensitive` or `regulated` tier is graded on Laya only; [docs/grading.md](docs/grading.md) has the rubric format.
- [Visible] [Providers] **A pick weighs the task as routine, everyday, deep, or core, and a route can be capped.** Routine work such as renames and boilerplate leans hard toward light models, and core work such as an engine or security-critical code leans hardest toward strong ones, through the new `tilt.routine` and `tilt.core` settings. `--depth` on `augur pick` and `depth` on `augur_pick` take all four values, and without one the decision backend judges the task description. `caps.<route>.perDay` and `caps.<route>.perSession` limit how often a route is picked, and a capped route still runs when a caller names it. No route is capped unless you set a cap.
- [Visible] [Providers] **Training mode asks you before a pick goes to a strong model.** With `training.enabled` on, a pick on a strong route becomes a proposal, and no job runs on it until you answer with `augur pick-answer <pick id> --model <route>`. Once at least 10 of your answers for a kind of work exist and 90% of the last 20 agreed with the proposal, that kind of work stops asking, apart from core work and one pick in ten as a spot check. Your choices also lean later picks for that kind of work a little. Training mode is off by default.
- [Visible] [UI] [Platform] **The service can serve the Augur app to a browser on any device that can reach this computer.** The page shows the service's own usage engine, the way the terminal app does, and reads no provider itself. The browser connects to your computer directly, with no relay in between, so the computer has to be on and reachable over your network, a VPN, or a tunnel you set up. It is off until `augur config set web.enabled true` and a service restart, and it listens on `127.0.0.1:7420` until `web.host` and `web.port` say otherwise. `web.allowedHosts` adds host names, and `web.tlsCert` and `web.tlsKey` turn on https; see [docs/web.md](docs/web.md).
- [Visible] [Platform] [Security] **`augur web` prints the links that open the web app, and `augur web rotate` replaces its token.** Each link ends in `#token=`, and the page keeps the token in that browser and clears it from the address bar. The web token has its own file, apart from the owner and agent tokens, and anyone with it can do everything the panel does. A rotated token cuts off open pages within about 20 seconds.
- [Visible] [Providers] **Augur can sign in to Codex itself.** You open the sign-in link on any device, so a computer where the Codex CLI isn't signed in, or that has no browser, can still be metered. Augur saves only the refresh token in your operating system's key store and leaves the CLI's login alone while it has its own, so the two stop signing each other out. The Codex card in Settings has a Sign-in block for it.
- [Visible] [Providers] **`augur login codex`, `augur login status`, and `augur logout <provider>` do that sign-in from a terminal.** `augur login codex` prints a link and a short code and waits for you to approve it. Your ChatGPT account has to allow device-code sign-in in its security settings, and on a workspace account only the workspace admin can turn that on. `augur login status` lists every provider that has a sign-in, `augur logout` forgets only Augur's own session, and an agent's token can't sign in or out.
- [Visible] [Providers] [Platform] **You can add a sign-in for a provider on one computer with a `local-signin.mjs` file in the Augur folder.** The file exports `signInFlows`, which maps a provider id to a flow with `begin`, `complete`, and `renew` functions. Augur downloads never include it and updates never replace it, and the service logs at start which providers it added or why it couldn't load the file.
- [Visible] [Platform] [Security] **The macOS install script and `augur update` check a signature on the release's checksum list.** Each release carries `SHA256SUMS.txt.sig`, signed with the key the window app's updater trusts, and a list whose signature does not verify is refused.
- [Visible] [Providers] [Security] **Augur's Jev classifier can ask a Jev gateway instead of calling TypeSafe with your own key.** Set `decision.gateway` to the gateway's address, such as `http://127.0.0.1:8020`, and the gateway's key answers `augur pick --task`, with a token from `JEV_GATEWAY_TOKEN` when the gateway requires one. Sensitive and regulated task text still goes only to Laya.

### Changed

- [Visible] [Security] **School and course names for the student-text check now come from `private-terms.json` in the Augur folder.** The shipped list keeps only everyday words such as student, roster, and ferpa. Add your own terms as `{ "terms": ["..."] }`, or set `contentTerms` in the gateway settings. A hyphen in a term matches with or without it.
- [Visible] [Security] **The MCP server now has its own agent token.** With it an agent can run jobs, read their results, and add routes, but it cannot answer a pick, label a grade, change settings, or say that you named a model. The terminal app, the window app, and hooks still use your own token.
- [Visible] [Security] **On Windows, keys are stored for this computer only.** They no longer travel with a roaming profile. A key saved by an older version keeps its old setting until it is saved again.
- [Internal] [Platform] **The release workflow pins the Tauri build action to a specific commit.** That step receives the updater signing key, so it runs a fixed, known version.
- [Visible] [Providers] [Security] **`augur_route_add` accepts fewer route options and leaves routes for models already in the rules to you.** It refuses any option that names a program, arguments, a folder, an environment variable, or a header, `keySource` must be `store`, and a route for a model the rules already hold waits until you add it in the app.
- [Visible] [Platform] [Security] **Laya judges a browser request by the adapter it resolves to and refuses a body over 1 MB.** The adapters a browser may not use come from the registry's `browser_blocked_prefixes` list or `LAYA_BROWSER_BLOCKED_PREFIXES`, and a registry that cannot be read blocks every pilot request from a browser.
- [Internal] [Platform] **Workflow actions and tools are pinned to exact commits, and checkout no longer keeps its credentials.** Dependabot proposes updates to the pins each week.
- [Internal] [Providers] **Jev gateway usage summaries keep caller-supplied labels such as `__proto__` as plain keys.**

### Fixed

- [Visible] [Providers] [Security] **An API route no longer follows an http redirect.** A redirect would carry the route's key to another host, so the job fails with a message saying the endpoint redirected. Set the route's base URL to the address the redirect points to.
- [Visible] [Providers] [Security] **When a provider request that carries a key is redirected, Augur follows it only to an https or home-network address.** If the redirect goes to a different site, the headers and body stay behind. The home-network check now takes only a real private IPv4 address, so a host name that merely starts like one, such as `192.168.1.5.example.com`, no longer counts.
- [Visible] [Providers] [Security] **A job's working folder, prompt file, and attachments are checked at the place they really point to.** A symbolic link inside an allowed folder can no longer reach a file outside it, and a prompt file or attachment that sits in the service's data folder is refused.
- [Visible] [Platform] [Security] **Only your account can open the service's token file and socket.** On Windows the token file gets an access list that names only you, and on macOS and Linux the socket and its folder are created with no access for other accounts.
- [Visible] [UI] [Security] **The terminal app opens a web link without going through a shell.** A link with characters a shell would treat as commands is not opened.
- [Visible] [Platform] [Security] **`augur update` and the macOS install script install a release only when its version is a plain dotted number.** The version becomes part of file and folder names, so anything else is refused and nothing is installed.
- [Visible] [Providers] [Security] **Grading text that mentions students is always graded at the regulated tier.** A lower tier declared by the caller no longer overrides it.
- [Visible] [Providers] [Security] **A provider added by `augur profile import` starts from the cautious starter rules.** Its models see public data only and must be named before use, unless the file sets other values.
- [Visible] [Providers] [Security] **A balance edit whose path names `__proto__`, `constructor`, or `prototype` is refused.** The answer says the name is not a balance setting.
- [Visible] [Providers] [Security] **The Jev gateway keeps requiring tokens when `host` is edited after it starts, and its health check no longer runs the key command.** With tokens off it also answers only connections from this computer, whatever the Host header says.
- [Visible] [Sync] [Security] **The phone ignores a sync update older than the last one it applied, and each update is tied to its pairing.** A relay can no longer roll the phone back to an old reading or hand it another pairing's data. A desktop whose clock moves backwards sends updates the phone ignores until the clock passes the time of the last one.
- [Visible] [Sync] [Security] **A pairing link opened in the phone's browser asks before it sets the phone's relay.** A scanned code asks only when it would replace a working pairing, and a relay has to use https or sit on your home network.
- [Visible] [Sync] [Security] **Unpairing a phone also deletes the desktop's push notification key.** A push subscription the phone still holds stops working, and a new pairing makes a new key.
- [Visible] [Security] **Login files the service renews for Claude Code, Codex, and Grok are written readable by your account only.** On macOS and Linux the file gets owner-only permissions, in a folder only you can open when the service creates it.
- [Visible] [Platform] [Security] **Cancelling a job on macOS, or on Linux without systemd, also ends processes that left the job's process group.** The service follows the job's descendants about once a second, so a process that starts and detaches between two looks can still be missed.
- [Visible] [UI] [Security] **A balance shows its currency only when the provider sends a plain currency code.** Any other text in that field is left off.
- [Visible] [Providers] **The Claude card now says when the saved Claude Code login can no longer be renewed.** Once another Claude Code sign-in replaces the refresh token in `~/.claude/.credentials.json`, the card reads "The saved Claude login was refused, so Augur cannot renew it. Sign in to Claude Code again." in place of "Provider returned HTTP 400" beside numbers that had stopped updating.
- [Visible] [Security] **Fit scores for student-related task text come only from a decision backend on this network.** When no local backend is available, those scores stay neutral at 0.5.
- [Visible] [Security] **The control endpoint answers a request that is not a JSON object with an error.** The service keeps running and handles the next request normally.
- [Visible] [Security] **Rule sync skips a policy stamp that names a field the rule does not have.** The remaining stamps from the other device still merge.
- [Visible] [Security] **The phone and browser app opens provider links only when they use http or https.** Links with any other scheme do nothing.
- [Visible] [Security] **Desktop commands that read or write files, run the dispatch CLI, set the hotkey, or talk to the service now answer only the app's own popup window.** A provider page open in a sign-in window cannot call them.
- [Visible] [Providers] **Codex, Copilot, and API jobs no longer count their reasoning tokens twice.** Those harnesses already include reasoning in the output count, so their output totals, characters-per-token calibration, and derived costs drop to the true figure. Costs a provider reports itself stay the same.
- [Visible] [Providers] **The Jev gateway now notices when you break its settings while it runs.** If an edit leaves the settings file broken or sets a bad value, the gateway writes it to its log when it rereads the file, instead of saying nothing until the next restart.

## [1.10.1] - 2026-10-13

### Fixed

- [Visible] [UI] **Signing in to TypeSafe or Claude with Google no longer fails partway through.** The sign-in window stays open and in front until you finish, and Augur checks your account only after you come back from Google. Closing the window still refreshes your numbers right away.
- [Visible] [UI] **The phone app now opens on a Pair with your desktop screen when nothing is saved yet.** It used to open the eight-step setup, and on an iPhone the home-screen app showed that setup every time, because it keeps its storage apart from Safari and never saw a pairing made in Safari or with the Camera app. The new screen has a Scan pairing code button, which used to be only in Settings, and a Set up without a desktop button for a phone you use on its own. On an iPhone, Safari tells you to add Augur to the home screen and scan in there, and the web app now asks the browser to keep its saved data each time it opens, so a phone low on space is less likely to drop the pairing.
- [Visible] [Platform] **Adding the Augur web app to a home screen or installing it now gives it the Augur icon.** Some browsers and phones used to show a letter tile, because the page linked only the Apple touch icon and `/favicon.ico` and `/apple-touch-icon-precomposed.png` came back 404. The page now links PNG icons too and has the favicon and touch icon built in, which helps on phones that fetch home-screen icons apart from the page. Both files are at the site root as well, the manifest has an `id` and marks its icons for any purpose, and the icons stay cached for an hour.

## [1.10.0] - 2026-10-11

### Added

- [Visible] [Providers] **The opencode-sbx adapter takes an `effort` route option.** Set it in routes.json, for example `options: { effort: "high" }`, and OpenCode receives it as its reasoning variant. OpenCode's variants stop at `high`, so `xhigh` is sent as `high`. The option is for routes that run OpenCode inside a Docker Sandbox, such as DeepSeek, and a route without it runs as before.
- [Visible] [Providers] **Augur can watch a Cogitator gateway.** Cogitator serves models from your own machines, and Augur now reads it every 30 seconds to see which machines are up and which one is handling each role, along with the models each machine has loaded. It needs the gateway's address, which is `http://127.0.0.1:8470` unless you change it, and a Cogitator key with the manage scope saved as the Manage key. If the gateway goes quiet, Augur keeps showing the last reading and marks it stale, and a missing or wrong key gets a message that says what is wrong with it.
- [Visible] [UI] **A Cogitator card sits on the dashboard and the phone.** The card says how many of your machines are up and gives each role a chip, so `summarize Bravo, degraded` means a backup machine is covering for one that cannot, `embed cold` means the model is installed but not loaded, and `transcribe down` means nothing can do the work right now. On the phone the card keeps it short and lists only the machines and any degraded roles.
- [Visible] [UI] **A Cogitator card sits on the dashboard and the phone.** The card says how many of your machines are up and gives each role a chip, so `summarize Charlie, degraded` means a backup machine is covering for one that cannot, `embed cold` means the model is installed but not loaded, and `transcribe down` means nothing can do the work right now. On the phone the card keeps it short and lists only the machines and any degraded roles.
- [Visible] [UI] **The Local page shows what each machine is doing.** Open on the Cogitator card leads there in the window app, where each machine has a memory bar and a line such as "40 of 64 GB free, 2 models loaded", and picking a machine lists its models, loaded ones first. Further down are the roles with the machine serving each one, then the recent jobs your gateway ran. The terminal app has the same page on a Local tab after Balance.
- [Visible] [Providers] **API routes can talk to a local gateway.** On an `openai-api` or `anthropic-api` route, set `requestClass` to `cogitator` and background jobs go out at low priority, while a job you start at the terminal or mark urgent goes at normal priority. The routes also take `headersJson` for extra request headers, `maxInput` to cap how much text a route accepts, and `maxImageMb` and `maxAudioMb` to cap file sizes, and an `openai-api` route has a `mode` option for embeddings or transcription.
- [Visible] [Providers] [Security] **An API route can use plain http inside your home network.** A `baseUrl` that starts with `http://` is accepted for this computer or another machine on your home network, and any other address still has to use https.
- [Visible] [Providers] **You can send files with a job.** Add `--attach <file>` to `augur run`, once per file, or pass `attachments` to `augur_run`, and an API route sends them along with the prompt, up to 16 files a job. Text goes into the prompt, images go to models that can see them, and one audio file goes to the transcription endpoint for a `transcribe` job. Augur refuses the job as `attachment_rejected` when a file sits outside the working folder or a prompt folder, is a type it does not send, is over the size cap, or does not suit the route, and a refused job, like one over `maxInput`, moves on to the route's fallback routes unless you pass `--no-failover`.
- [Visible] [Providers] **Augur has new activities for work local models handle well.** You can now pick and run `embed`, `transcribe` and `translate` jobs. An embeddings route saves its vectors to `vectors.json` in the job folder, and a transcription route gives back the text of the audio you sent.
- [Visible] [Providers] **You can mark a job as urgent.** Add `--urgent` to `augur run` or `urgent` to `augur_run`, and a route pointed at Cogitator asks for normal priority in place of the low priority background work gets.
- [Visible] [Providers] **Picks follow what your local machines can do right now.** A model listed under the cogitator provider is skipped while its machine is down, while no machine can serve its role, or while the gateway cannot be reached. A model that is installed but not loaded counts for 0.7 of its usual score, one on a machine short of memory counts for 0.8, and a model with both problems gets both cuts. Hosted models pick as before, and the reason under each pick says when one of these applied.
- [Visible] [UI] **A job shows which machine ran it.** When a gateway serves a job, the Jobs page, the terminal app's job view, and `augur jobs` show where it ran, for example "Served by: bravo, link 2, a fallback".
- [Visible] [UI] **A job shows which machine ran it.** When a gateway serves a job, the Jobs page, the terminal app's job view, and `augur jobs` show where it ran, for example "Served by: charlie, link 2, a fallback".
- [Internal] [Providers] **Existing rules still pick the same way.** The new activities only add entries, and golden fixtures check that every existing `policy.json` picks as it did on 1.9.0.

### Changed

- [Visible] [UI] **Augur has a new icon.** It shows a lituus, the curved staff an augur carried, inside a glowing mint ring with gold accents, with a small hawk and mist against a night sky. The new icon replaces the old one in the app and its installer, the Windows tiles, the Mac icon, the phone home-screen icon, and the browser tab, and the phone app has its own padded version for Android's round and squircle crops. The live percentage ring in the tray stays as it was.
- [Visible] [UI] **The terminal app's Settings and Setup tabs moved to 7 and 8.** The new Local tab sits after Balance, so the number keys now run from 1 to 8.

### Fixed

- [Visible] [Providers] **`augur provider add` and the Add provider form in the window app now save the new model under the same `<provider>/<label>` name its route uses, such as `cogitator/judge`.** Earlier versions saved the bare label instead, so the route failed every job with unknown_model ("cogitator/judge is not in policy.json") until the model was renamed by hand. The confirm message and the form's plan list show the full name, and a model that was already in the rules keeps its label.

## [1.9.0] - 2026-10-11

### Added

- [Visible] [Providers] **Codex, Grok and other providers with a usage window now have their own pace.** Each one is checked against its 5-hour and weekly windows the way Claude is, so a provider that runs hot leans to its light models and one that runs behind leans to its strong ones. When a window reaches its reserve, the provider's optional work goes to another subscription, and only Claude's reserve sends work to a backup route such as Copilot.
- [Visible] [Providers] **Pace settings sit in one block per provider.** `pace.<provider>` holds `band`, `reserve`, `hot`, `behind` and `boost`, and a provider with no block uses the built-in values. The older `claude.*` settings still work, and the first save of the rules moves them into `pace.claude` and marks the balance section as schema 2.
- [Visible] [Providers] **A provider with allowance left gets a boost.** Its routes score up to 1.5 times higher at a fresh window, less as its fullest window fills, and no higher over the last 10% of that window. A hot provider, one at its reserve, and a route the caller rated below `boostFitFloor` (0.6 by default) get no boost.
- [Visible] [Providers] **Picks are drawn from the odds.** Each route's odds are its score over the sum of the scores still in the draw, so a Preferred route at 2.5 wins against a Normal one at 1.0 about 71% of the time, and a named model always wins. `draw.enabled` turns the draw off, `draw.tail` sets how far under the top score a route drops out, and each pick records its odds, whether it was drawn, and the seed.
- [Visible] [Providers] **A pick can ask for the top score or mark a snippet.** `--best` on `augur pick` and `best_only` on `augur_pick` take the top score. `--snippet` and `snippet` mark a draft of one sentence or one bullet, which is not held to the Opus routes.
- [Visible] [Providers] **`augur pick-preview` shows every route's odds without drawing.** It takes the same arguments as `augur pick`, prints `preview: no draw made` and records nothing, and `augur_pick_preview` shows the odds as well.
- [Visible] [UI] **The balance report has a pace row for each paced provider.** The providers that need attention come first, each with its windows against pace, its boost and its rough odds. Providers on pace share one group, and those with no usage window are named under Not paced.
- [Visible] [Providers] **Jobs can start with standing instructions.** A charter folder (`runner.charterDir`, or `charter` in `~/.augur`) holds `core.md`, a file per harness under `engines` and packs under `packs`, and the service puts them in front of every job's prompt except on Hermes. `charter.json` adds packs by rule, and without it write and full jobs get the `code` pack. `--pack` and `--no-charter` on `augur run`, and `packs` and `no_charter` on `augur_run`, choose per job, and the Service page has a Charter folder setting. With no charter folder, prompts go out unchanged.
- [Visible] [Providers] **Codex and Copilot can leave out their own extra context.** Setting Harness context (`runner.ambient`) to `trim`, or a route's `ambient` option, turns off Codex's optional features and Copilot's custom instructions and built-in MCP servers, so a job spends fewer input tokens. The default is `keep`, which changes nothing.
- [Visible] [Providers] **A failed job can run again on a fallback route.** With Retry on failure (`runner.failover`) on, a job stopped by a spawn error, a provider limit or a read-only timeout is submitted again on its route's fallback list, up to three jobs in a chain. A write or full job is retried only for a limit that left no answer and no change. `augur wait`, `augur result`, `augur run --wait` and `augur_job` follow the chain, and `--no-failover` stops the retry as well as the fallback at submit. The setting is off by default.
- [Visible] [Providers] **Grok and Codex routes keep a named conversation.** `augur run --conversation <name>`, or `conversation` on `augur_run`, opens a session on the route, and later jobs with that name resume it. A conversation stays on its route, runs one job at a time and never moves to a fallback, and a resumed Codex conversation keeps its first turn's tool tier. `augur conversations` lists them and `--forget <name>` drops one.
- [Visible] [UI] **The window app and the terminal app have a setup interview.** A new install opens on it in place of the old settings screen, and Run setup again in Settings opens it later with the current settings filled in. Its steps cover the starting stack (Claude only, several subscriptions, API keys only, or a profile file), the providers and keys, how much of each subscription to hold back and which to use first, pay-per-use spending, and what each model is good at, while a summary lists every setting the answers touch. Nothing is saved until Apply, and a step left alone changes nothing. The last step tests each route that has a key and lists the models still waiting for confirmation.
- [Visible] [Platform] **A profile carries model rules.** `augur profile export` adds a `models` section with each model's id, name, activities, data tier, ask first, output, sandbox, effort, cost and data handling, and leaves out its status, pause, notes, thresholds and any field it inherits from its provider. `augur profile import` checks the whole file first and writes nothing if one entry is wrong. It then adds only the models this install lacks, unreviewed with their rules filled in, so none of them runs until you confirm it in Model rules. A model already here is left as it is and named in the summary, and a provider this install does not know is added for its rules alone. The file stays schema 1, and a profile with no `models` section imports as it did.
- [Visible] [Providers] [Security] **An agent can add a route with `augur_route_add`.** The tool adds one route and, when asked, its model and a balance reading for a provider that has none. The model arrives unreviewed, and the balance reading stays off until its key is set. A key is never accepted: an option whose name or value looks like a key is refused, as are a route name that already exists and an adapter the service does not have, and a refused add writes nothing. At the Ask me for everything approval level the add is held and nothing is written. The result names the host the route sends its requests to and says that you confirm the model in Model rules and set the key with `augur key set <route>`.
- [Visible] [Platform] **Laya gives its video memory back while a game runs and after 10 minutes with no request.** The server watches for the programs named in `LAYA_GAME_PROCS`, the two ARK Survival Ascended programs by default, and unloads the model `LAYA_GAME_UNLOAD_S` seconds (5 by default) after one starts. With no request and no job in flight for `LAYA_IDLE_UNLOAD_S` seconds (600 by default, and 0 turns it off), it unloads as well, and an idle server then holds about 0.2 GB of video memory in place of about 6 GB. While a game runs the server reports busy and clients use another one. After the game closes or after an idle unload, `/load` reports ready with the model out of memory, and the next request loads the model before it answers. An unload because other programs keep the card busy still reports not ready, and the model comes back by itself once the card is free. `/load` also reports `unload_reason` (`busy`, `game`, or `idle`), `idle_s` (seconds since the last request), and `requests` (how many requests the server has taken).

### Changed

- [Visible] [Providers] **A default install picks differently from 1.8.0.** The boost, the draw and the pacing of providers other than Claude apply to every install, including one that names no profile, so the same task can now go to a different model than it did on 1.8.0. Setting `pace.<provider>.boost` to 1 turns off that provider's boost, and setting `draw.enabled` to false makes every pick take the top score.
- [Visible] [Providers] **Each provider that serves Opus has its own prose switch.** Prose drafting leaves a provider's Opus route while that provider runs hot and another Opus route can take the work, where before only Claude had the switch.
- [Visible] [Providers] **Figures from a provider read less often count for longer.** A provider's figures are ignored once they are two hours old, or one and a half refresh intervals old when the provider is read less often than that, and they are flagged as old after 20 minutes or one and a quarter intervals. Jev's balance, read once a week, is now weighed in picks until the next read, where before it read "not weighed" two hours after each read. A provider with no known refresh interval keeps the 20-minute and two-hour limits.
- [Visible] [Security] **`augur key set <route>` shows where the key will go.** When the route has a `baseUrl`, the prompt and the message after the key is saved name the host the key is sent to, so the address can be checked before the key goes in.

## [1.8.0] - 2026-10-10

### Added

- [Visible] [UI] [Providers] **The Routes page adds a provider in one form.** Add provider, beside Add route, lists OpenAI, OpenRouter, Anthropic, TypeSafe and any other OpenAI-style or Anthropic-style API, and the plan under the form shows what will be added as you type. It makes the same changes as `augur provider add`, with the same checks: the route, the model waiting in the rules for your confirmation, the key in the key store, and the built-in balance reading for OpenRouter and Jev. The key can be left empty and saved later, and the terminal app has the same form on its Routes screen.
- [Visible] [Providers] **Prose drafting moves to Copilot while Claude runs hot.** Once Claude gets well ahead of its pace, Augur sends prose writing to Opus 5.5 on Copilot instead, and sends it back when Claude is on pace again. Only prose drafting moves, and a Claude route you ask for by name still runs. If Copilot has reached its $250 cap, prose goes to the next route that can write it, such as ChatGPT on the web, and the pick says why. It never falls back to Sonnet, and it stays on Claude when nothing else can take it. The balance report shows where prose is going, and the switch can be turned off in the balance settings.

### Changed

- [Visible] [UI] **A window at 99% or more reads "Spent".** The pace text in the window and terminal apps used to call a full window "Ahead of pace". The balance report and pick reasons also say "spent" at that point, where they said "N points ahead of pace".

## [1.7.0] - 2026-10-05

### Added

- [Visible] [Providers] **Each pick that lands on Copilot is listed with the month's spend.** The pick log in the balance report names the time, the kind of work, the model and what Copilot's month stood at when the pick was made, and marks the ones past the $150 aim.
- [Visible] [Providers] **A web route comes with a fixed folder.** The steps for a ChatGPT or Gemini route name `~/.augur/web/<kind of work>-<date and time>/`, with `brief.md` for the task and `result.md` for what the route returns, so the session that asks and the one that reads the answer look in the same place.
- [Visible] [Providers] **Every pick has one row of labels for the local model.** `augur label <pick or job id> --brief met|partly|missed` records how a job's report met its brief, beside the pick in the decision log. The service writes `~/.augur/balance/labels.jsonl` hourly, one line per pick with the model picked, the models its jobs used, whether any differed, how each job ended and the brief result, and no task text.
- [Visible] [Platform] **Each release carries ready Arch recipes.** `PKGBUILD-augur-bin` and `PKGBUILD-augur-terminal` are attached to the release with their checksums filled in after both were built and installed in a clean Arch container, so `makepkg -si -p PKGBUILD-augur-terminal` is the whole install and no checkout is needed.
- [Visible] [Platform] **On Arch, the window app leaves updates to pacman.** The app and `augur update` now say that pacman installed Augur and how to update it, where the app offered an install button that would have tried to install a `.deb`. The package marks itself with a file the app checks for.
- [Visible] [Providers] **A new install starts on a neutral balance.** The `neutral` profile has one tilt: it moves work between Opus and Sonnet as Claude runs ahead of or behind its pace. Before, every install got the shipped rules for one particular stack, with Opus and Sol for deep work, Luna and Sonnet for the rest and Copilot as a backup. Existing installs keep those classic rules unchanged, and `profile` in the balance settings switches between the two.
- [Visible] [Providers] **Balance rules can name a model by its provider and model id.** `codex/gpt-6.1-sol` works anywhere `codex/sol` does, so rules written on someone else's install fit yours even when the labels differ. A `*` in a name matches any text, as in `claude/*opus*`, and a rule written against your own label still takes precedence.
- [Visible] [Providers] **`augur key set <route>` saves an API key from your own terminal.** It asks for the key with the typing hidden, reads the environment variable you name with `--env`, or reads standard input, and saves the key in the same store the Routes page uses, so a key never has to pass through a chat. A key typed on the command line is refused. `augur key status <route>` says whether a key is saved without printing it.
- [Visible] [Providers] **The Jev provider has a Base URL setting.** Left empty, the provider uses TypeSafe. Any service that answers the same `/v1/systemone` request can go there instead, reached over https, or over http when it runs on this computer. The web app can only reach TypeSafe.
- [Visible] [Security] **You choose how many of an agent's rule edits wait for you.** A setting on the Service page and the terminal app's Service screen has three levels: ask for everything, ask for risky edits, or apply everything. Ask for risky edits is the default and matches what Augur did before. An agent cannot read or change the setting.
- [Visible] [Providers] **An agent can adjust the balance.** `augur_policy_edit` accepts a balance setting as `field: "balance"` with a `path` and checks the path and the value against the documented settings. At the default approval level the change applies within a minute. Each change is recorded in the history, and `augur_pick_preview` can try it first.
- [Visible] [Platform] **`augur profile` moves a setup between computers.** `augur profile export` writes the balance settings and routes to a file that holds no keys. `augur profile import` checks the file, applies the balance settings under the same approval setting as an agent's edits, and adds the routes whose names are new.
- [Visible] [Platform] **A Claude Code plugin with setup, pick and balance skills.** The mod Augur installs into Claude Code now carries three skills. `/augur:setup` asks a few questions and makes the balance and route changes through `augur_policy_edit`, `/augur:pick` asks Augur which model should take a task, and `/augur:balance` shows what the balance is doing. The plugin also starts `augur-mcp` for the Augur tools. A marketplace file in the repository lets `claude plugin marketplace add neostryder/augur` and `claude plugin install augur@augur` install it without the app.
- [Visible] [Platform] **An optional note before each Claude Code subagent.** When the plugin option Note Augur's pick before each subagent is on, a hook adds a note naming the model Augur would pick for the subagent and which way the balance leans. The hook changes nothing else, and it sends the service the subagent's one-line description, never its prompt. The option is off by default, and the command behind it is `augur claude hook subagent`.
- [Visible] [Platform] **The Claude Code status line shows Claude's pace.** After the two windows the line adds `hot +8`, `behind -12` or `on pace`, measured against the band in your rules the same way the balance does it. The pace is left out when Augur's numbers are stale.
- [Visible] [Providers] **`augur provider add` adds an API of a standard shape.** Give it a preset (`openai`, `openrouter`, `anthropic`, `typesafe`) or a shape (`openai-style`, `anthropic-style`, `jev-style`), a route name, a model and a key. It adds the route and puts the model in the rules to wait for your confirmation. If you give the address of the API's balance and the path to the amount, it also adds a balance reading. `--dry-run` shows the plan first, and the key never goes on the command line.
- [Visible] [Providers] **A provider can be added for its rules alone.** A provider with no usage reading appears on the Rules page and in `policy.json`, so the model behind a route to an API that publishes no balance can have its rules set like any other.
- [Visible] [Docs] **A guide to the settings and files.** `docs/configuring.md` covers where the rules, routes and balance settings live and how to add a provider and a route. Its tables of every balance setting and adapter option are drawn from the code, and a test fails when a table and the code differ.
- [Visible] [Docs] **A guide to adapting Augur.** `docs/adapting.md` and `AGENTS.md` give the steps for adding a provider plugin, an adapter or a local adapter, the rules every change keeps, and the checks to run. `pnpm docs:update` rewrites the generated tables.
- [Internal] [Docs] **Docs move with the code.** The pull request template asks which docs changed, and a test pins the shipped balance defaults to a fixture so an install that names no profile keeps resolving to the same rules.

### Fixed

- [Visible] [Providers] **The balance report counts Claude's week once.** Fable's own weekly window was listed as a second week and always read as far behind pace. The report and the pick now use only the windows that cover the whole subscription, and "1 points" reads "1 point".

## [1.5.0] - 2026-10-04

### Added

- [Visible] [Providers] **A pick weighs how hard the task is.** Coding and hard reasoning lean toward Opus, Sol and Grok, and the rest lean toward Sonnet, Luna, DeepSeek and MiniMax, with Opus kept ahead for prose. Fable and Astra are skipped unless named, and a route gets a small lift on what it is known for: MiniMax on long context, Luna on review, ChatGPT on research. `--depth deep|everyday` overrides the default, each pick ends with a line giving the reason, and a `balance` section in `policy.json` changes or switches off the rules.
- [Visible] [Providers] **Picks keep Claude on pace.** If the week or the 5-hour window is running more than 5 points ahead of the time that has passed, Sonnet is favored over Opus, and if both are running more than 5 points behind, Opus is favored. Once a window hits 90%, optional work goes to other routes when any can take it. If Claude's figures are missing or old, the pick says it could not check.
- [Visible] [Providers] **Backup routes wait their turn.** A pick skips Copilot models, and DeepSeek on coding tasks, while any other route can do the work. Copilot's Anthropic models only come in when Claude is at 90%. Once Copilot's month passes $150 the pick says so, and at $250 it stops offering Copilot.
- [Visible] [Providers] **Picks can suggest more than one model.** Most picks also suggest MiniMax for a second look. Research and image tasks suggest a free ChatGPT or Gemini route with the steps to follow, and tagging and typed decisions go to Jev first. Each pick also names the local Laya model as a shadow, so its answer can be compared with the pick's.
- [Visible] [Providers] **`augur balance` shows what the router is doing.** It prints where each kind of work goes now, Claude's pace, Copilot's spend and the last few days of picks, and the `augur_balance` tool returns the same. The service also saves a copy each day in `~/.augur/balance`.
- [Visible] [UI] **A Balance page in the window app and the terminal app.** It shows the same report as `augur balance`, and nothing on it can be changed. Each provider on the Rules page also carries a chip with its stance: kept on pace, used up first, backup or free. The terminal app's Settings page moves from key 5 to key 6.

### Fixed

- [Visible] [Platform] **The service log records how the service stopped.** It used to log every start and no exit, so a service that had died looked the same as one that never ran. Each exit now writes a line with its exit code, and an uncaught error or a stop signal writes its reason first. A kill the service cannot catch, such as an end-task from outside, still leaves no line. The terminal app also starts the service again when it is lost while the app is open.

## [1.4.0] - 2026-10-04

### Added

- [Visible] [UI] [Platform] **A full-screen terminal app.** Run `augur` in a terminal to open it. It has Usage, Alerts, Rules, Dispatch and Settings pages that show the same things as the window app in the same words, and it needs no tray or taskbar. It runs on Linux, macOS and Windows, and it draws the phone pairing code in the terminal.
- [Visible] [Platform] **Status, refresh and alerts from the command line.** `augur status` prints Claude's session and week, anything running hot and the alert count, and `augur status --waybar` prints the same as JSON for a status bar. `augur refresh` reads every provider now, `augur alerts` lists alerts and dismisses them, and `augur claude install|remove code|desktop` adds or removes Augur's part of Claude Code and Claude Desktop.
- [Visible] [Platform] **Running jobs for agents on macOS and Linux.** Dispatch, routes and the MCP server work on all three systems. Cancelling a job or reaching its time limit ends everything it started, through a systemd user scope on Linux where systemd runs and the job's process group otherwise. A route's key is kept in the macOS Keychain or the Linux Secret Service, with a file only you can read as the fallback.
- [Visible] [Platform] **Start the service at login.** `augur service enable` starts the service at each login through a systemd user unit on Linux or a launch agent on macOS, and `augur service disable` turns that off.
- [Visible] [Platform] **Packages for Arch Linux.** `augur-terminal` installs the terminal app and the service on their own and needs only Node.js 24 or newer. `augur-bin` installs the window app from the release's `.deb` and puts the command on the PATH as `augur-cli`.
- [Visible] [Platform] **A macOS install script and `augur update`.** The script installs the terminal build, which carries its own Node, after checking it against the release's checksums. `augur update` installs a newer version the same way and keeps the previous one.
- [Visible] [Alerts] [Platform] **Notifications on Linux and macOS from the service.** Alerts sent to your computer's notifications use `notify-send` on Linux and the system notification center on macOS.
- [Visible] [Platform] **Claude Desktop chat works on macOS.** The switch under Claude in Settings is available on macOS, and on Linux where Claude Desktop's settings folder exists.

### Changed

- [Visible] [Platform] [UI] **One service does the work for every view.** Refreshes, alerts, phone sync and rule edits run in the Augur service on every platform, and the window app and the terminal app both show what it reports. Either one starts the service when it opens, and an idle service from 1.3 is replaced on upgrade. Usage only is enforced by the service, which refuses jobs until Also run jobs is on.
- [Internal] [Security] **The window app no longer reaches the network, the keychain or login files itself.** Its commands for HTTP requests, the keychain, secrets and history files are gone, and the file commands allow only the routes file.
- [Internal] [Platform] **CI runs the tests on Windows, Linux and macOS** and builds the terminal package on Linux and macOS. A release builds both Arch packages and checks them against the release's files.
- [Visible] [Docs] **The README and the MCP page cover the terminal app and the macOS and Linux installs.**

### Fixed

- [Visible] [Platform] **Updating on Windows no longer stops on augur-node.exe.** An open Claude session restarts Augur's MCP server right after the installer stops it, which locked the file and made the update ask to retry. The installer now moves the old file aside instead of overwriting it.

## [1.3.0] - 2026-10-03

### Added

- [Visible] [UI] **Pin the panel to keep it on screen.** The pin button in the new strip at the top of the panel keeps it open and on top when you click elsewhere. While it is pinned, drag the strip to move the panel. Augur remembers the pin and the spot after a restart, and opens the panel at the tray instead if that monitor is gone. Esc or a click on the tray icon hides a pinned panel without unpinning it, and a pinned panel keeps its top edge in place when its height changes.
- [Visible] [Alerts] **Alerts stay under a bell until you dismiss them.** The bell in the panel's top strip shows how many alerts are waiting and opens a list of them. Each alert stays until you dismiss it or it stops applying, such as when its usage window resets or the models it named have been reviewed. Dismissing an alert clears it everywhere Augur shows it.
- [Visible] [Alerts] **Choose where each kind of alert goes.** Settings has a grid of alert kinds against your computer's notifications, the bell, Claude Code and your phone. Updates and failed refreshes now go to the bell only by default, so they no longer raise a notification.
- [Visible] [Sync] [Alerts] **A paired phone shows the same alerts and can get push notifications.** The phone app shows your computer's alerts under its own bell, and dismissing one there clears it on the computer too. Turn on Push notifications in the phone's Settings to get alerts while Augur is closed, on Android or on an iPhone with Augur added to the Home Screen. The computer encrypts each push for the phone, so the relay never sees an alert.
- [Visible] [Alerts] **A Claude Code mod shows your usage and Augur alerts in your sessions.** Turn on Claude Code under Claude in Settings. New sessions show Claude's session and weekly use in the status line, along with any other provider past 70%, and a new alert pops up as a toast. The newest alert sits in a row above the prompt with a Dismiss button, which clears it in Augur and on your phone too, and an Open Augur button. The mod reads the usage file, so turning it on also saves your usage to .augur/usage.json if no file was set.
- [Visible] [Platform] **Connect Claude Desktop to Augur from Settings.** On Windows, the Claude Desktop chat switch adds Augur's MCP server to Claude Desktop's config, so its chats can pick and run models through Augur. Turning it off removes only that entry. Restart Claude Desktop after either change.

## [1.2.3] - 2026-10-01

### Fixed

- [Visible] [UI] **A provider's defaults list each choice once.** Most sensitive data showed Public twice, and Output, Cost and the Yes/No fields repeated their default the same way. The default now shows as the selected choice. A model's own rules still offer "Default (...)", because a model inherits from its provider.
- [Visible] [Providers] **Refresh now rereads your Claude limit resets.** The claude.ai reading is kept for six hours, and Refresh used to hand back that kept copy, so a reset you had just spent still showed as available. Refresh, F5 and a settings change now read the page again; the scheduled refresh still uses the kept copy. The TypeSafe balance behaves the same way.

## [1.2.2] - 2026-10-01

### Fixed

- [Visible] [Platform] [Security] **Rule edits asked for through the MCP server now reach the app.** The app was refused when it read the edit inbox and wrote its results, so a queued edit was never applied or held for you. The two files are now on the list of files the app may use.
- [Visible] [Platform] **A Windows update no longer stops on augur-node.exe.** The installer ends the MCP servers that open Claude sessions run from that file, once the service is stopped with no job running, so the update completes without closing them by hand.

## [1.2.1] - 2026-10-01

### Added

- [Visible] [Platform] [Security] **The MCP server can read the rules and ask for changes to them.** `augur_policy` returns every model's fields, `augur_policy_edit` queues weight, pause, note and hold-rule edits that the running app applies within a minute, and `augur_pick_preview` ranks the models with edits applied first. Edits to data tier, ask first, output, sandbox, cost, status, data handling and limits wait in Model rules until you accept them.
- [Visible] [UI] **The panel opens on the usage view when Augur starts.** Turn off Open the panel at launch in settings to keep Augur in the tray until you open it.

### Fixed

- [Internal] [Platform] **A release can be published for a tag that adds a workflow file.** GitHub's automatic workflow token cannot create a release for the first tag that adds a workflow file, so the installer jobs failed with a 403 on v1.2.0. For such a tag, create the release first with `gh release create <tag> --verify-tag --prerelease`, re-run the failed jobs so they attach the installers, then mark the release as latest.

## [1.2.0] - 2026-09-30

### Added

- [Visible] [UI] **The phone app refreshes when you pull down from the top.** A pull reads every provider again, pulls the desktop's latest numbers, checks for newer app files and reloads.
- [Internal] [Platform] **Each release deploys the web app and relay.** A workflow builds the web app from the tag and runs the relay's deploy with a Cloudflare token and the relay config kept as repository secrets, so a phone that opens the app gets the release's files.
- [Visible] [UI] **Settings show when a claude.ai or TypeSafe session is signed in.** The Sign in button reads Sign in again and a Signed in label appears once the provider has read your account.

### Changed

- [Visible] [UI] **The panel always opens on the main usage view.** Opening Augur from the tray icon, the taskbar or the keyboard shortcut closes any settings page or detail left open, instead of returning to it.

## [1.1.2] - 2026-09-30

### Added

- [Visible] [Alerts] **A notification says when a plan is spent and a limit reset is in hand.** It fires once per window for providers that report resets, such as Codex, and for Claude once its count is entered or read.

### Changed

- [Visible] [Providers] **A spent provider with a limit reset in hand keeps the models waiting on it held.** Copilot's GPT-6 Sol stays out of picks while Codex is spent but has a reset left, and the pick says to use the reset. Once the resets are gone, the waiting model runs.

### Fixed

- [Visible] [Alerts] **Alerts stop repeating every few minutes.** Providers report a window's reset time a little differently on each refresh, and each new time counted as a new window. Alerts whose windows end within five seconds of each other now count as one, a pace alert repeats at most once a day while it holds, and keys older than 30 days are dropped.

## [1.1.1] - 2026-09-30

### Added

- [Visible] [Providers] **Augur reads your Claude limit resets from claude.ai.** Turn on Read resets from claude.ai in Claude's settings and sign in once. The dashboard then shows how many resets are left and when the first ends, and the pace math counts them. The page is read about every six hours, and the entered count is used when the reading is off or fails.

## [1.1.0] - 2026-09-30

### Added

- [Visible] [Providers] **A model can wait until other models are spent.** On the Model rules page, Use only after lists the models that must be spent, paused or down before this one is picked. Their providers are used up in full instead of paced, so Codex runs to its limit before Copilot's GPT-6 Sol is chosen. A major or critical outage on a provider's status page counts as down, and a minor incident does not.
- [Visible] [Providers] **Limit resets in hand count as more room.** A provider that reports resets, such as Codex, is no longer slowed for running ahead of pace while one is left, and a pick notes when a spent provider still has a reset waiting. Claude's API does not report its resets, so its provider settings have a Limit resets in hand field.

### Fixed

- [Visible] [Providers] **The Codex status badge follows the Codex components on OpenAI's status page.** An incident in ChatGPT Space Pages or another OpenAI product no longer shows Codex as degraded.

## [1.0.0] - 2026-09-29

### Added

- [Internal] [Platform] **The service loads adapters from a folder beside it that no release includes.** One runs only when `config.json` lists its id, and neither the settings pages nor `augur config` offer it.
- [Visible] [UI] **A route can have a budget.** On the Routes page or in `routes.json`, set dollars, jobs or both for a day, week or month. Once a limit is reached, new jobs on that route are refused with the limit named, and `augur usage` shows how much is used. Dollars count only jobs whose cost is known.
- [Visible] [UI] **A route can list fallback routes.** When a job is refused because of a budget, a pause, plan usage or a missing key or adapter, Augur tries each fallback in order and checks it against every rule. The job records which route took it, and `augur run --no-failover` keeps a job where it was sent.
- [Visible] [Security] **An API route can keep its key in the Windows credential store.** You save the key on the Routes page instead of naming an environment variable. It is never written to `routes.json` or a job record, and the route cannot run until a key is saved.
- [Visible] [UI] **A new provider starts with cautious rules that its models inherit.** Public data only, text output only and named before use, with no activity allowed and every model unreviewed. A model can be used only after you confirm it and allow what it needs, and setup says so. Providers already in your rules keep what they have.
- [Visible] [Security] **Each release lists a SHA-256 checksum for every installer and attaches a bill of materials for its JavaScript and Rust dependencies.** The README shows how to compare a download against its checksum, which matters while the installers are unsigned.
- [Visible] [Docs] **The README now covers model rules, running jobs for agents and the choice of Jev or Laya, with the steps to install Laya on your own computer.** The MCP server and the token and cost figures each have their own page under `docs/`, and SECURITY.md describes what the MCP server can and cannot do.
- [Visible] [UI] **Jobs show tokens and cost, and each figure says whether it was reported, derived or imputed.** A cost comes from a rate you list in `dispatch/rates.json` and the tokens the harness reported, and a job whose cached tokens have no listed price gets no cost. Where a harness reports no tokens, Augur estimates them from the prompt and answer length, but only for a route with at least 8 reporting jobs and a measured error of 35% or less, and the estimate shows that error. `augur usage` prints the same figures per route. `docs/accounting.md` explains each.
- [Visible] [Platform] **An MCP server lets Claude Code, Claude Desktop and other MCP clients list models, pick one and run a job through Augur.** `augur-mcp.cmd` ships in the installer's `service` folder and offers eight tools: models, pick, run, job, jobs, cancel, pressure and routes. Each call goes through the dispatch service under the same rules as the `augur` command, so a run needs a pick from the same session and a stated data tier, and the server has no way to skip a check. `docs/mcp.md` covers registering it and each tool.
- [Visible] [UI] **Test route on the Routes page checks that a route works.** It sends a fixed one-word prompt through the route and says whether the model answered. `augur test <route>` does the same from a terminal. The test picks an activity the rules allow for that model, and skips the pick check, since nobody chose the model for a task.
- [Visible] [UI] **Dial back on the rules page pauses the high-cost models and favours the cheaper ones until a reset.** Pick when it ends from the resets ahead or enter a time, preview every model it would change, then apply. Models at high or very high cost stop, and the weights of free, very cheap and cheap ones rise one step. Each goes back to its own rules when the time passes.
- [Visible] [UI] **First-run setup asks who classifies tasks when jobs are on.** Choose none, Laya or Jev, with a line on where task text goes for each. The choice restarts the service so it applies at once.
- [Visible] [UI] **The bulk bar on Model rules can set data tier, ask first, output, sandbox, cost and effort, and shows what would change first.** Preview lists each model that changes and how many already have the value, and Apply writes exactly that list. Choosing Provider default clears the field so the models follow their provider again.
- [Visible] [Sync] **Model rules edited on the phone or the desktop reach the other one.** A paired pair compare rules about once a minute, and a local edit is sent a few seconds after you make it. Each field keeps the newer edit, and a device with a slow clock still orders its edits after ones it has already seen, so a wrong clock cannot bring back an older value. The rules travel encrypted on their own relay channel, under a name only the two devices can work out.
- [Visible] [UI] **A Service page sets what Augur does for agents.** Usage only keeps Augur as it was, and Also run jobs starts the dispatch service whenever the app opens. The page lists the service's settings, saves each change as you make it, and says where task text goes for the classifier you pick. First-run setup offers the same choice.
- [Internal] [Platform] **`augur config` shows and changes the service's settings.** Each setting has a type and a range, and a value the service would ignore is refused. The two settings that lower the service's checks, and the exec adapter, can be changed from the command line and never from the app.
- [Visible] [UI] **A Routes page adds, edits and removes the routes agents use.** A route joins a model label to an adapter, and the form asks for that adapter's options and marks the required ones. With the service running, each route shows whether it can start a job. Entries the service would skip are named, and saving leaves them in the file.
- [Visible] [UI] **A Jobs page lists the work agents started through Augur.** It shows whether the dispatch service is running, with Start and Stop buttons, and each job's state, result, output and errors. A job that is still going can be cancelled there. The page is in the Windows app.
- [Visible] [Platform] **The Windows installer carries the dispatch service and the `augur` command.** They go in a `service` folder beside the app. An upgrade or uninstall stops the service first, and waits if a job is running so the job is not cut off. `augur service stop --if-idle` makes the same check by hand.
- [Visible] [UI] **A model can be paused with different weights instead of stopped.** On the Model rules page, the pause card asks what happens while it lasts: skip the model, or use replacement weights for any activity. Setting the weights of a cheaper model higher during a pause favours it until the pause ends, and the model list marks such a pause as changed weights rather than paused.

### Changed

- [Visible] [UI] **A model can set one part of its data handling and inherit the rest.** Host country, keeping prompts, training on prompts and pinned host are separate fields, so choosing a host country for one model no longer copies the other three from its provider. The three-way choices gain a Default entry that follows the provider. In policy.json, a model's `inherited` list can name a single part, such as `dataHandling.retainsPrompts`.
- [Visible] [UI] **The review button counts models, and the usage data file has its own row in Settings.** The button reads "6 models to review" and each provider on the rules page reads "6 need review". The Open data file link left the bottom of the usage page for the This computer section.
- [Visible] [UI] **Rule history shows what changed inside a grouped value.** A pause reads as its end time and any weights it changes, and data handling lists only the words that differ, where both used to say "changed".
- [Internal] [Security] **The desktop app reads the GitHub CLI's token itself when it fetches Copilot usage.** The token no longer reaches page code, and the page can no longer run `gh auth token`.
- [Visible] [Sync] **Pairing a phone sends your API keys only if you turn that on.** The setting used to be on by default. The warning under the pairing code now says the link can read everything the phone syncs, keys included.
- [Visible] [UI] **A provider card can be moved with the keyboard.** Focus its handle and press Alt with the Up or Down arrow. The card's link and collapse buttons are now 24 px.
- [Internal] [Security] **The dispatch service starts stricter.** It checks picks and named-model claims by default, reads a prompt file only from inside the job's folder or a listed root, sends an API key only over https or to localhost, and will not start a job on Windows without the job host. A rule that limits a model to text is refused for an adapter that cannot hold a read-only tier. `augur run` needs --activity and --data, and defaults to read tools and text output.
- [Internal] [Security] **Text about students is checked on this computer before anything is classified, and never drops below regulated.** Only a backend on this network sees it, and with none the task is regulated without asking.
- [Internal] [Platform] **Laya defaults to this computer.** Other machines come from settings, the server binds to loopback unless told otherwise, and a new adapter goes live only when it beats the current one by a margin on at least 50 held-out rows. Failed and cancelled jobs no longer count as poor fits.
- [Internal] [Platform] **CI runs every package on Windows with the job host built, plus the Laya tests.**
- [Visible] [UI] **Cost has six steps: free, very cheap, cheap, moderate, high and very high.** The old expensive step now reads as high, and the models that used it keep their place until you change them. When usage runs short, the higher steps drop out first.
- [Visible] [UI] **The update and models-to-review buttons sit to the left of the theme button.** They are the header's alerts, so they now come first and stay apart from the controls.

### Fixed

- [Internal] [Platform] **The service notices a file that changed within the same timestamp tick.** It re-reads policy.json, usage.json and routes.json when their size changes as well as their modification time, so two quick writes no longer leave it on the older one.
- [Visible] [UI] **A pause until a reset is not offered on a stale reading.** If the provider's last reading failed or is more than 30 minutes old, the reset list stays empty and says why, and a reset that has already passed is never listed. A pause could otherwise end at the wrong time, or not last at all.
- [Internal] [Platform] **`augur service stop` waits until the service is gone.** It used to return while the service was still answering.
- [Visible] [UI] **A failed write of policy.json shows on the Model rules page.** It used to say Saved while agents kept the older file. The banner has a Try again button.
- [Internal] [Platform] **Adopting an existing policy.json keeps each model inheriting from its provider.** A later change to a provider default reaches those models.
- [Internal] [Security] **The prompt is removed from the stored job plan before the harness starts,** so a failed launch leaves none on disk. Copies made for patch-only jobs leave out `.env` files and key files.
- [Visible] [UI] **Bulk actions on the Model rules page say what they did.** Setting a data tier, an activity weight, or confirming or hiding models now shows a line in the selection bar naming the change and how many models it reached, and the data tier menu keeps the value you chose. Before, the menu snapped back to its label with no sign that the change had been saved.

## [0.7.0] - 2026-09-29

### Added

- [Visible] [Providers] **GitHub Copilot shows its credits used this month.** Augur reads the count through the GitHub CLI's sign-in (`gh auth login`) and compares it with a monthly spending cap you enter in settings, since GitHub does not report a cap. The card shows the credits used and when the month resets. Turn it on in settings; it is off until then.
- [Visible] [UI] **A Model rules page sets what agents may use each model for.** Each provider and model lists its allowed activities, how often to pick it for each one, the most sensitive data it may see, whether it runs only when named, and an optional pause. Augur saves the rules to policy.json beside the usage file whenever one changes. A new model stays blocked until its rules are confirmed, and the dashboard shows how many are waiting. Every change is listed in History and can be undone. If a policy.json is already in place when the page first runs, Augur adopts its rules, pauses and confirmations instead of importing the starting set.
- [Visible] [Providers] **Model rules lists each provider's current models.** Once a day Claude, Codex, Grok and MiniMax add their newest models for review, and OpenRouter and fal keep theirs as a searchable list to add from. Only the newest version of each model is listed. A newer version starts with the older one's rules, and confirming it hides the older one.
- [Internal] [Platform] **A local dispatch service and CLI run jobs under the model rules.** `augurd` accepts a job, checks it against policy.json and the usage meters, and runs the harness in its own supervised process. A job outlives its caller, can be cancelled with its whole process tree, and is picked up again after the service restarts. The `augur` command starts, watches, cancels and reads jobs, and `augur apply` applies the patch a sandboxed job returns. Adapters cover Codex, Hermes, Copilot, Grok, MiniMax Code and OpenCode (the last two inside Docker Sandboxes, on a copy of the working folder), plus OpenAI-style and Anthropic-style APIs. The app does not use the service yet.
- [Internal] [Platform] **The dispatch service enforces the model rules with live usage.** A job is refused when its provider's session or weekly meter is over its limit, when a pay-as-you-go balance is under its minimum, or when the model is burning its window far faster than the window allows. `augur pick` ranks the models a task may use from the rules and current usage, and the service can require that a job's model was picked for its caller within the last hour. A caller can skip the pick check or the usage check for one job, and each skip is recorded with the job.
- [Internal] [Platform] **The dispatch service checks a claim that a person named a model.** A caller that says so is confirmed against a message the service was told a person sent (`augur note-prompt` keeps only which models it named, never the text), or against a terminal a person is typing at. The setting `verifyNamed` records an unconfirmed claim by default, and can refuse the job instead or turn the check off.
- [Internal] [Platform] **The dispatch service can classify a task and score model fit with Laya.** Laya is an open System One model that runs on this computer, with a second machine as failover. A server that reports more than 80% GPU or video memory use steps aside, and the next server on the list answers. Jev with your own key, or no classifier at all, can be chosen instead, and a second backend can be run beside the first only to compare answers.
- [Internal] [Platform] **A Laya package serves the model with LoRA adapters, trains new adapters from labelled decisions, and copies adapters between machines.** Rows carry a provenance so an adapter can be built without any Jev-labelled rows, and training can use the published loss or plain cross-entropy.
- [Internal] [Platform] **The dispatch service can keep a record of each pick and how the job that followed it ended, and a nightly run turns that record into new Laya adapters.** Task text is written only when learning is switched on and the task's data tier is public or internal. A new adapter goes live only when it beats the current one on rows held out from training, and it is then copied to the second machine.

## [0.6.1] - 2026-09-27

### Fixed

- [Visible] [Providers] **Jev shows your TypeSafe balance again.** TypeSafe renamed Credit Balance to Available credits. Augur now finds the balance by the words around it, so a renamed label no longer hides it.

## [0.6.0] - 2026-09-27

### Added

- [Visible] [UI] **The dashboard shows when an update is ready.** Augur now checks every 5 minutes instead of every 6 hours. A pulsing Update button appears next to refresh; hover over it for the list of changes, or click it to install and restart.

## [0.5.1] - 2026-09-27

### Changed

- [Visible] [Providers] **The Codex card is now called Codex instead of ChatGPT / Codex.** It shows the Codex CLI's weekly limit, which ChatGPT on the web does not count against.

## [0.5.0] - 2026-09-27

### Added

- [Visible] [Providers] **Providers can refresh every 15 seconds.** 15 minutes is still the default.

### Fixed

- [Visible] [Sync] **Refresh on the phone now gets new numbers from the desktop.** Tapping it asks the desktop to read Claude, ChatGPT, Grok and Jev again, and the phone shows that it is waiting until they arrive. Before, it only showed the desktop's last copy, which could be 10 minutes old.
- [Visible] [Sync] **A refresh on the desktop now sends the new numbers to the phone right away, instead of waiting for the next 10-minute upload.**
- [Visible] [Sync] **Phone sync no longer stops after a few days.** A week of history had grown past the relay's size limit, so history now keeps one reading per 5 minutes and uploads are compressed.
- [Visible] [Providers] **Jev shows your credit balance on the first refresh after you sign in to the TypeSafe console.** When it cannot read the balance, the card now says why.
- [Visible] [Providers] **You no longer need to refresh after signing in to TypeSafe.** While the sign-in window is open, Augur keeps looking and shows your balance a few seconds after you finish.

## [0.4.1] - 2026-09-27

### Fixed

- [Visible] [UI] **Dragging a provider card now moves it.** On Windows, a card you picked up by its grip would not drop, on the dashboard or in settings, so the order never changed.

## [0.4.0] - 2026-09-27

### Added

- [Visible] [Platform] **Ctrl+Super+U shows your usage from any app.** The shortcut opens the Augur panel without reaching for the tray icon, and pressing it again closes it; Super is the Windows key, or Command on a Mac. Settings lets you pick another shortcut or turn it off.
- [Visible] [Sync] **The phone app stays current.** Switching back to Augur on your phone loads the newest version if one came out while it was in the background.
- [Visible] [Sync] **You can pair from inside the phone app.** Open Augur, go to settings and tap Scan pairing code to point the camera at your desktop. On an iPhone this is the way to pair the Augur icon on your home screen.
- [Visible] [Sync] **Your phone gets the desktop's API keys when you pair it, so it refreshes MiniMax, OpenRouter and fal on its own.** If one of those fails on the phone, it shows the desktop's numbers instead. You can turn key sharing off in the desktop's settings.

### Changed

- [Visible] [UI] **Augur on the home screen.** The home-screen app is now named Augur, and on iPhone the top of the panel no longer sits under the status bar.

### Fixed

- [Visible] [Sync] **Pairing now works when you scan the code with an iPhone camera.** Before, the phone opened the link but never paired.

## [0.3.0] - 2026-09-27

### Added

- [Visible] [UI] **Phone-sized layout.** On a touch screen the web app uses larger text, bigger buttons and switches, and fields that no longer make iPhone zoom in when tapped.

### Changed

- [Visible] [UI] **A settings icon you can tell apart.** The settings button now shows sliders, so it no longer looks like the sun on the theme button next to it.
- [Visible] [Sync] **Pairing sets up the phone.** Scanning the pairing code opens the phone straight to your numbers, with the desktop's providers, order, colors, hidden meters, theme and alert levels. Providers without a key on the phone show the desktop's readings instead of an error.

## [0.2.0] - 2026-09-27

### Changed

- [Visible] [Providers] **Each provider refreshes on its own schedule.** The app-wide refresh setting is gone. Providers refresh every 15 minutes unless you pick another interval for one, from every 5 minutes to once a week, and Jev still defaults to weekly. A provider whose last read failed tries again after 5 minutes instead of waiting out its full interval.

## [0.1.0] - 2026-09-26

### Added

- [Visible] [Providers] **Plan limits and balances for seven providers.** Claude (session, weekly and per-model limits), ChatGPT and Codex (weekly limit and resets available), Grok (weekly SuperGrok limit and extra usage credits), MiniMax (coding plan windows), OpenRouter (credits left and spend today, this week and this month), fal (credit balance, monthly spend and top endpoints) and Jev from TypeSafe (credit balance, 7-day spend, requests and tokens).
- [Visible] [Providers] **Custom providers from JSON.** Any usage endpoint that returns JSON can be tracked by describing its requests and the paths to each number, with no code.
- [Visible] [Platform] **Tray app for Windows, macOS and Linux.** The panel opens from the tray or menu bar, sizes itself to its content, and switches to two columns when one would not fit on the screen.
- [Visible] [UI] **Pace and history on every meter.** Each meter shows where even pace would put you, a forecast of when the limit runs out, and a 7-day chart with each reset marked.
- [Visible] [UI] **Personal layout.** Cards can be reordered, collapsed, recolored and trimmed to the meters you want, with light, dark and system themes.
- [Visible] [Alerts] **Notifications before a limit bites.** Alerts fire when a limit passes a percentage you choose, when usage is burning faster than a ratio you set for session and weekly windows, and when a balance drops below an amount.
- [Visible] [Alerts] **Stale figures are marked.** A provider that fails to refresh keeps its last numbers with a Stale badge and the time they are from, and one notification says so.
- [Visible] [Sync] **Phone app with end-to-end encrypted sync.** The hosted relay's web app installs to a phone's home screen, tracks key-based providers directly, and shows the desktop's Claude, ChatGPT and Grok numbers after pairing by QR code.
- [Visible] [Providers] **Refresh interval per provider.** Each provider can be read less often than the rest, from every 15 minutes to once a week. Jev defaults to weekly because its balance sits behind a Cloudflare check, and the refresh button still reads everything at once.
- [Visible] [Platform] **Automatic updates.** The desktop app checks for a signed release every six hours and installs it while the panel is closed; this can be turned off in settings.
- [Visible] [Platform] **Data file for scripts.** After each refresh the desktop app can write the latest numbers and a one-line summary to a JSON file in your home folder.
- [Internal] [Security] **Relay limited to the endpoints it serves.** The relay forwards only the usage and status endpoints the web app reads, accepts only Augur's own health check for TypeSafe, rate-limits each address, and limits how often one sync channel can be replaced.
- [Internal] [Security] **Narrow desktop permissions.** The page can reach only Claude Code's own keychain item, the three login files, and the one export file named in settings, under a strict content security policy.
