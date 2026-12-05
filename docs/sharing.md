# Cogitator shares

A Cogitator share lets you run jobs on the owner's machines over the network. Ask the owner for a one-time invite code. On Linux, Augur needs `secret-tool` and an unlocked Secret Service keyring.

```bash
augur share join <code> --device laptop
augur share status
augur run cogitator-share-chat --activity research --data internal --prompt "List three uses for a rain gauge." --named --wait
```

`augur share join` starts the service when needed. It reads the gateway address from the code, redeems the code, and prints the device and the routes it added. The device name defaults to the hostname. Use `--replace` to replace an existing share.

| Command | What it does |
| --- | --- |
| `augur share sync` | Reads the current grants and reports routes added or removed. |
| `augur share status [--json]` | Shows each grant's state, whether the primary or a backup is serving, and the request counts for the last 24 hours and 7 days when the gateway reports them. |
| `augur share fallback <role-or-route> <route>` | Sets an existing route as the fallback for a share route. |
| `augur share fallback <role-or-route> --clear` | Clears the share route's fallback. |
| `augur share request <role-or-model> [--note <text>]` | Asks the owner for a grant. |
| `augur share requests` | Lists requests and their current state. |
| `augur share leave` | Revokes the device and removes the share, its routes, and its credentials from this installation. |

A role keeps the same route name when the gateway switches engines. An exact model grant uses the model ID as its route name. The service syncs at startup and when a job fails because the gateway refuses a grant. A route you added yourself stays in place, and it takes precedence if its name matches a grant. Profile exports omit share routes and credentials.

The owner can group grants into packs, and Augur builds routes from the effective grant list the gateway returns.

A share route retries on its configured fallback when the endpoint is unreachable, returns an HTTP 5xx error or `gate_closed`, or reports the grant unavailable. The fallback must pass the usual data tier, pick, and route checks. `augur run --wait` reports the route that served the job. Use `--no-failover` to keep a run on the share route. Sync keeps a fallback while both routes exist and reports when it clears a missing destination.

| Role | Route | Job activity and result |
| --- | --- | --- |
| Chat | `cogitator-share-chat` | `research` or another text activity returns an answer. |
| Embeddings | `cogitator-share-embeddings` | `embed` saves `vectors.json` and returns the vectors as JSON. |
| Transcription | `cogitator-share-transcribe` | `transcribe` takes one audio file through `--attach` and returns text. |
| Speech | `cogitator-share-speak` | `speech` reads the prompt aloud, saves `speech.wav` in the job folder, and returns its name. |
| Images | `cogitator-share-images` | `generate_images` saves images in the job folder and returns their names. |

The Usage page in the desktop panel and the service-hosted web app shows live grants for a joined share. Roles and Models switch between grant types. Request access sends the role or model name and an optional note to the share owner. If the connection fails, Usage hides the previous grant data until it can check again.

The `augur_share` MCP tool offers `status`, `sync`, `requests`, and `request` for an existing share. Use the CLI to join, leave, or set a fallback. The listed job activities also work through `augur_run`.

## Data and credentials

The owner's machines process prompts and attachments. Share routes take public and internal data. The normal pick or named-route rules apply. Augur leaves the local charter out of shared requests. A low-priority grant stays low even when the job is urgent.

The local job ledger records the route, activity, timings, and reported usage. It records a backup when the gateway reports one. The gateway's activity log records request metadata such as the requested role or model, body size, timing, and result. It keeps those activity records in memory. Augur keeps answers and output files in the local job folder. The usual prompt retention setting still applies. The share commands send the invite, device name, and grant requests to the gateway. A request note goes to the owner.

The device key, Access client ID, and Access client secret stay in the operating system's key store. The route file keeps the endpoint and grant routes. The job runner reads the credentials when it makes a request. Leaving a share needs a response from the gateway. If the gateway is unreachable, retry when it returns.
