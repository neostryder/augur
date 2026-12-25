# Augur in Claude Code

## Recover a private Design receipt

Before starting a native Claude Code background session, run `augur claude design-account` and save the fingerprint locally. Later, run `augur claude design-result <session-uuid> --cwd <dir> --account <fingerprint> --json` with the session's full UUID and original working directory. Claude Code must still be signed in to that account and organization.

`published` includes the private canvas URL, the published version, the file count, and reported token usage when available. A permission wait returns `waiting_for_permission`. An empty canvas or a missing successful private publication returns `unconfirmed`. The command reads existing sessions and leaves launch, permissions, and stopping to Claude Code.

Augur's Claude Code plugin puts Claude's usage and pace in the status line and shows Augur's alerts as toasts. It adds three skills and gives Claude the Augur tools, so Claude can pick a model and run work on it. An optional hook adds a note before each subagent.

## Installing it

The easiest way is the switch in Augur's settings: turn on Claude Code under Claude, or run `augur claude install code`. Augur copies the plugin to `~/.augur/claude-mod` and adds it to `CLAUDE_CODE_PLUGIN_DIRS` in `~/.claude/settings.json`, so every Claude Code session loads it. `augur claude remove code` takes it out again.

To install it through Claude Code's own plugin manager instead, add this repository as a marketplace:

```bash
claude plugin marketplace add neostryder/augur
claude plugin install augur@augur
```

Use one way or the other, not both. The plugin starts `augur-mcp` for the Augur tools and the hook runs `augur`, so both commands need to be on your PATH. A terminal install and the Arch packages put them there. On a desktop install with no terminal install, add the `service` folder beside the app to your PATH. If you registered the server yourself with `claude mcp add augur`, the tools show up twice once the plugin is in, so remove your entry with `claude mcp remove augur`.

Augur itself has to be running, because the tools and the skills talk to its service. The service runs whenever the app is open, and `augur service start` starts it without the app.

## The status line

The line reads `Claude 5h 27% | wk 48% | hot +8 | Grok wk 81% | 1 Augur alert`. Claude's pace comes after its two windows: `hot +8` means the busiest window is 8 points ahead of the share of it that has passed. The pace reads `hot` when any window is further ahead than the pace band, `behind` when every window is further behind than the band, and `on pace` otherwise. The band is `pace.claude.band` in the balance settings (`claude.band` in an older file), 5 points unless you change it, and the plugin reads your value from `policy.json`. While Claude is hot the balance leans to Sonnet and other models, and while it is behind the balance leans to Opus. Every other provider with a usage window is paced the same way against its own band. The status line shows only Claude's pace, and `/augur:balance` shows every provider's.

When Augur has not refreshed Claude's numbers for 15 minutes, the pace is left out, since an old figure would give the wrong stance, and the line shows how old the numbers are instead.

The plugin draws this line through Claude Code's mod interface. A plugin cannot set Claude Code's `statusLine` setting, and the two are separate.

## Skills

Plugin skills take the plugin's name as a prefix, so you run them as `/augur:setup`, `/augur:pick` and `/augur:balance`.

| Skill | What it does |
| --- | --- |
| `/augur:setup` | Reads what is configured, asks a few questions and makes the changes through `augur_policy_edit`, `augur provider add` and `augur_route_add`. It sends you to `augur key set` for any key and runs `augur test` on each route. It never accepts a key in the chat. |
| `/augur:pick [task]` | Asks Augur which model should do the task, says why, and offers to run it with `augur_run`. It asks how sensitive the task's data is before it picks. |
| `/augur:balance` | Summarizes what the balance is doing: each paced provider's stance and boost, where each kind of work goes, Copilot's spend and the latest picks. |

Changes made by the setup skill go through the same edit inbox as any agent's edits. Your approval setting on the Service page decides whether they apply at once or wait in Augur for you, and the skill cannot change that setting. At Ask me for everything, a route the skill adds with `augur_route_add` is not written, and you add it in the app instead.

## The note before a subagent

Before Claude Code starts a subagent, it runs any PreToolUse hooks. The plugin's hook adds a note for Claude with the way the balance leans, the model Augur would pick for the subagent's task, and the routes that reach that model. Claude can then run the task on one of those routes with `augur_run`, or start the subagent as planned.

The hook is off until you turn it on. Open `/plugin`, choose Augur and turn on Note Augur's pick before each subagent. The hook sends the service the subagent's one-line description and the session id, and never its prompt. It only adds the note: it never allows, denies or rewrites the call, so your permission settings work as before. If Augur is not running, the hook adds nothing and the subagent starts as usual.

## Live jobs

The status line shows how many jobs are running, such as `3 jobs (1 stalled)`, and the augur-jobs pane shows a card for each one. The pane opens by itself the first time a live job from this session appears, and jobs from other sessions never open it. If you close it, it stays closed until the next session, and `/augur-jobs` opens it again. The pane draws wherever Claude Code places it: the terminal, the desktop app, or VS Code. If nothing can draw it yet, the command says it is waiting.

Each pane card has up to six labeled lines. The terminal Jobs screen uses the same card format. The window app puts the same job metadata in [rows and an inspector](job-ledger.md#jobs-page).

`NAME:` comes first on live and closed cards and shows a short job name or the dimmed text `not named yet`. `ORIGIN:` names the session or process that started the job, such as the Claude Code session's title (with a "this session" badge for the current one), along with the caller kind, host, pid, and folder. `JOB:` says what is running, with the job id, the route and model, the current activity, tools, data tier, depth, and parent job. `TIMING:` gives the state, a STALLED marker when the job has stalled, how long ago it started or was queued, and the elapsed time. For an ended job, `TIMING:` also shows when it ended and how long it took. A live job then shows `ACTIVITY:`, with the time since its last output and its summary. An ended job shows `RESULT:` in that place, with the exit code, the failure reason, and the summary. `USAGE:` follows when the job recorded usage, with tokens in and out and the cost in dollars. The pane sorts ended jobs newest first and then keeps the first 30. The border color follows the job's state: green for running or completed, yellow for stalled or cancelled, red for failed or lost, and dim once the job is closed. The pane's bundle cannot import workspace packages, so it carries its own copy of the card projection from the view-model package, and a terminal test checks that copy against the shared one.

Press `f` to switch between jobs from this session and jobs from every session. The header counts live and closed jobs in the current view and in the other one, as in `This session: 1 live, 1 closed | Elsewhere: 3 live, 12 closed`. If the mod cannot learn its own session id, it shows every session.

The CLOSED section starts collapsed and holds the last 30 jobs that ended, latest first, with a count by outcome such as `27 completed, 3 failed`. Press `c` to open or close it.

Each live card ends with a Cancel job button (closed cards have none), and with the pane set to every session, that covers jobs from other sessions too. Since a cancel stops the work, the first press only changes the label to "Press again to cancel this job", and the second press sends the request. The note "Cancelling..." then takes the button's place until the job leaves the live list. It works in the terminal, the desktop app, VS Code, and on mobile, by click or keyboard, with no hotkey. When the installer left the app's path beside the mod, an Open Augur button (hotkey `a`) starts the app, whose Jobs page also lists and cancels jobs.

The service writes this data to `jobs-live.json` in `~/.augur`, next to `usage.json`. The file holds `jobs`, with up to 50 live jobs, newest first, and `recent`, with the last 30 jobs that ended. Each job carries its id, route, model, activity, state, data tier, tools, folder, start time, last activity time, name, summary, activity line, stalled flag, and origin. An ended job also carries its end time, exit code, reason, and token and cost totals. The file never holds the prompt or the answer. The origin comes from the stamp the caller left in the job ledger. When the stamp omits the session title, the service looks it up in the desktop app's session store. The file also holds `cursor`, the ledger's service-wide cursor at write time as a decimal string, and `sessions`, with rows of `sessionId`, `title`, `firstSeenAt`, and `lastActiveAt`. The pane does not draw them. The service rewrites the file when the cursor moves, at most once every 5 seconds, and refreshes it every 30 seconds while a job is live. If the file is missing, malformed, or more than 60 seconds old, the pane shows no live jobs but still lists the ended jobs it can read. Older plugins ignore the new fields, and the new plugin works with an older service that omits them.

## What it reads and writes

The status line and the alerts come from `usage.json` and `alerts.json` in `~/.augur`. Augur reads each provider on its own schedule, every 15 minutes by default, and rewrites `usage.json` each time it does. Dismissing an alert appends a line to `alerts-acks.jsonl` in the same folder. The skills and the hook go through the dispatch service, so they follow the same rules and the same approval setting as the `augur` command and the [MCP server](mcp.md). Pressing the pane's Cancel job button a second time appends a line to `cancel-requests.jsonl` in the same folder, and augurd reads that file about once a second to cancel the job.
