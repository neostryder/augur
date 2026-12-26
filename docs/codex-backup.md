# Codex custom provider

Augur can serve as a local model provider for Codex, listed as Augur Backup in Codex Desktop and as the `augur-backup` profile in the CLI. Codex still runs local tools and handles its own approvals, while model requests go through Augur on a fixed loopback address.

## Setup

Start Augur at least once so that it initializes owner auth. The built service bundle, installed or staged, contains `codex-provider.mjs` and `gateway-call.mjs`. Keep the two files side by side. The helper runs from any current directory, using the bundled runtime if available or Node 24+.

Create `codex-provider.json` in `AUGUR_HOME` (normally `~/.augur`):

```json
{
  "port": 8767,
  "tier": "internal",
  "dailyUsd": 1,
  "dailyRequests": 40,
  "contextTokens": 131072,
  "outputTokens": 4096,
  "routes": {
    "your-route": {
      "wire": "claude",
      "automatic": true,
      "upstreamModel": "your-upstream-model",
      "rate": {
        "inputPerM": 2,
        "outputPerM": 10
      }
    }
  }
}
```

Replace the route and model placeholders with your own. The rates are illustrative, so replace them with current pricing, or omit `rate` to use the rate card. Set `wire` to `responses` only when the route supports streaming `/v1/responses`.

Register the provider, replacing `<service-bundle>` with the bundle directory:

```sh
node <service-bundle>/codex-provider.mjs register
```

This checks for collisions, then appends a marked provider stanza to the Codex configuration and writes a separate profile, `augur-backup.config.toml`. The default provider for other profiles stays the same.

The Codex configuration contains no secrets. The helper derives a scoped loopback credential, and the upstream key stays in the Augur key store.

## Use

In Codex Desktop, open **Settings > Model Providers > Augur Backup > Switch provider**, then start a new chat. In the CLI, run:

```sh
codex --profile augur-backup
```

The helper starts on demand. The model catalog includes Augur Auto if policy allows a ranked candidate. Auto pins each thread to one route, and a new thread may get a different model. Copilot and native harness dispatch use the existing Augur MCP.

An active ChatGPT turn cannot be hot-swapped to this provider, and Augur does not replay earlier work automatically. Start a fresh thread and share only the checkpoint it needs. If sending the full history to this provider is acceptable, you can fork a completed thread in the CLI:

```sh
codex --profile augur-backup fork --last
```

## Limits

The owner allowlist, data tier, and daily request count are hard limits. The data policy applies to the full request, including any replayed history.

The daily budget reserves an estimated cost for each request from the configured rates. Requests with an uncertain outcome keep their reservation. These figures are estimates and do not guarantee what the upstream provider bills.

Native web search and remote compaction are disabled. Requests with explicit URLs or unsupported input can be rejected. The helper uses header authentication, and the generic web gateway is unchanged.

## Removal

Select your original provider in Codex Desktop, then delete only the marked Augur block from the Codex configuration. If you no longer need them, delete `augur-backup.config.toml` and `codex-provider.json` separately.
