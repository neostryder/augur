# Security

## Reporting a problem

Please report security problems privately through GitHub's [private vulnerability reporting](https://github.com/neostryder/augur/security/advisories/new) rather than in a public issue. Include what you found, how to reproduce it, and which version you tested. You should hear back within a week.

## What Augur holds

- **API keys** you enter in the desktop app are stored in the operating system's keychain (Windows Credential Manager, the macOS Keychain, or the Secret Service on Linux). On Windows they are saved for this computer only, so they do not travel with a roaming profile; a key saved by an older version keeps its old setting until it is saved again. In the hosted web app they are encrypted with a key that the browser keeps and cannot export.
- **Sign-ins for Claude, Codex, and Grok** are never copied. Augur reads the login files those apps already keep on your computer and renews them the same way the apps do. When the service writes a renewed login back, the file is readable by your account only on macOS and Linux.
- **Augur's own sessions**, from `augur login` or the Sign-in block in Settings, save only the refresh token in the same key store as your API keys. Access tokens stay in memory. Claude and Codex sign-in flows ship with Augur; optional local flows are stored the same way. While Augur has its own session, it doesn't read or renew the provider CLI's login. Signing in or out takes the owner's token, so an agent using the MCP server cannot do either.
- **The TypeSafe console session** lives in the desktop app's own browser profile, and is used only to read your billing page.
- **Phone sync** is encrypted with a key that your computer and your paired phone hold. By default, updates keep API keys on the computer. If you turn on Send API keys to the phone, updates also carry the keys for providers the phone can refresh. The relay stores that ciphertext for up to 14 days and cannot read it. The phone's refresh button also leaves the time of the tap on the relay for an hour, so the desktop knows to read your providers again. Nothing else goes with it.
- **Sync updates** are tied to their pairing, so the relay cannot move one pairing's data to another, and the phone ignores an update older than the last one it applied. A desktop whose clock moves backwards therefore sends updates the phone ignores until the clock passes the time of the last one. A pairing link opened in the phone's browser names its relay and asks before it is used, a scanned code asks before it replaces a working pairing, and only a relay on https or on your home network is accepted. Unpairing deletes the sync keys and the desktop's push notification key, so a push subscription the phone still holds stops working.

## The relay

The relay forwards requests from the web app to a fixed list of HTTPS usage and status endpoints on their default port. It does not follow redirects. It caps forwarded requests at 64 KiB, upstream responses at 2 MiB, and sync uploads at 512 KiB. Its code stores and logs none of them. When the relay is a Cloudflare Worker, Cloudflare keeps its own request logs. It passes your API key through to the provider in the request you make, the same as a direct call. You enter your relay address and your phone app address in settings. Augur has no built-in address. To run a relay, deploy a copy from `apps/relay` using `apps/relay/wrangler.example.toml` and enter its address in settings.

## The dispatch service

The dispatch service, `augurd`, is a separate program from the desktop app and runs only once you set it up. It keeps a record of each job in a SQLite database in your user profile, and the job's output and results in a folder there for 30 days by default. A prompt is held only until its job starts. It is not stored unless you turn that on. Each job's process receives only the environment variables its adapter names, not the rest of the service's environment.

The service uses a Windows named pipe or a Unix socket. A caller needs a token from a file in your profile to send commands. On Unix, the service restricts the socket file to your account. Job records, prompts and job output never go to the relay or the phone.

The service keeps two tokens in your profile. The owner's token is for the terminal app, the window app, and hooks. The MCP server uses a separate agent token that can run jobs, read their results, and add routes, and cannot record a person's word: it cannot say a person is at the terminal or named a model, waive the pick or usage checks, answer a pick, label a grade, or change the app's settings. Another program that runs as you can read both files, so the two tokens keep honest tools in their roles. They do not wall off a hostile program that already runs as your account. The web app has a third token of its own, described below.

On Windows a job starts only through the job host, jobhost.exe, which puts the job and every process it starts in one Job Object, so cancelling or timing out the job ends them all. Without the host the service will not start jobs. On Linux where systemd runs, a job runs in a systemd user scope, which does the same. Elsewhere the service ends the job's process group and every process it saw descend from the job, matched by process id and start time so a reused id is left alone. It looks for those processes about once a second, so a process that starts and detaches between two looks can outlive a cancel or a time limit. A prompt file has to be inside the job's working folder or a folder in promptRoots; the CLI reads its own prompt file and sends the text. Before reading an attachment or prompt file, the service resolves its path and checks that the path lies inside the job's working folder or a promptRoots folder. The file stays closed between that check and the later open or copy, so an account with lower trust than the owner that can write in one of those folders can swap the file in that gap and change what the job reads. Programs that run as your own account are already trusted, so make the working folders jobs use, and every promptRoots folder, writable only by your own account. An API route sends its key over https only, or over http to localhost.

Hermes and Copilot prompts travel as command-line arguments, and Grok prompts go through a file, so a prompt can be visible in the process list or on disk while its job runs. The service deletes those files when the job ends and blanks the prompt in its own record of the job.

The key for an API connector comes from the environment variable its route names, or from the Windows credential store when the route keeps it there. The API caller, or the wrapper for `claude-exec`, reads a stored key when the job starts, and the service only asks whether one exists. Neither kind is written to the job's files. The `mcode-exec` adapter runs mcode on this computer in a copy of the working folder and hands back a patch, so your own folder stays as it is until you run `augur apply`.

When a caller says a person named a model, Augur can check that model against the messages it was told a person sent, keeping the model names from those messages and dropping their text. By default Augur takes the caller's word, because a program running as you can fake that list either way. Set `verifyNamed` to `record` to accept and note a claim that cannot be confirmed, or to `enforce` to refuse it. Premium models (Sol, Opus, Grok, Argon) are still refused for automated callers whatever the setting is.

A job that skips the pick or usage check says so in its record.

The MCP server, `augur-mcp`, is a client of the same service. It sends its own random session id with each call, never asks the service to skip the pick or usage check, and never says a person named a model, so an agent using it is held to the rules like any other caller. It holds no keys of its own.

Rules apply to jobs started through the service. A harness started directly from a shell is outside it.

## The web app served by the service

The service serves the web app only when `web.enabled` is on, and it listens on `127.0.0.1` unless `web.host` names another address. A browser that opens it connects to your computer directly, and nothing goes through the relay. Making that address reachable from other devices, and deciding who can reach it, is part of your own network setup.

Every request needs the web token, kept in a `web-token` file in the service's data folder that only your account can read, apart from the owner and agent tokens. The browser keeps it in the page's local storage. The web token has the owner's reach over everything the panel does: it can change settings and rules, save or delete provider keys, pair a phone and send it those keys, and sign Augur in to providers. The web app can also read job metadata and manage job alert settings. Job execution through the HTTP API requires a direct loopback connection and follows the agent token's restrictions.

The token travels in the Authorization header and never in an address, and the service compares it in constant time. More than 10 wrong tokens from one address within a minute lock that address out until the minute is up. A request must name this computer or a host in `web.allowedHosts`, which blocks DNS rebinding, and cross-origin requests are refused. Request bodies are capped at 8 MB, every answer carries a content security policy and frame protection, and API answers are marked no-store. The token is read again on every request, so `augur web rotate` cuts off every open page at its next keepalive, within about 20 seconds.

On a network address the service serves https by default, with a self-signed certificate it makes while `web.tlsAuto` is `auto` or `on`. The traffic is encrypted, but each browser warns about the certificate on its first visit. Before you continue, compare the SHA-256 fingerprint in the warning with the one `augur web` prints, because someone who can intercept that first connection can show a certificate of their own. A certificate from a real authority in `web.tlsCert` and `web.tlsKey` shows no warning. With `web.tlsAuto` set to `off` and no certificate of your own, the token crosses the network unencrypted, so anyone who can watch that traffic can read it and act as you. The service logs a warning when it starts that way. Anyone with access to a browser profile that opened the page can read the saved token, so rotate it when a device that held it is lost.

## Supported versions

Only the latest release receives fixes. The desktop app updates itself unless you turn that off.
