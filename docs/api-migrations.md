# Augur API migrations

The `packages/dispatch-protocol` package exports `AUGUR_API_VERSION` as a `major.minor.patch` string. The dispatch service returns it as `apiVersion` in the authenticated `ping` result. The numeric `version` field still identifies the wire protocol. A service that predates migration tracking omits `apiVersion`.

## Reading a migration

Read the JSON files under `migrations/api/` at the revision that matches the service release. Start at the client's API version and follow each record's `from` and `to` until you reach the service version. The first record, `0.0.0-baseline.json`, has `from: null` and describes the starting surface. The [migration schema](../migrations/api/migration.schema.json) defines the record format.

Each `breaking` item gives a `kind`, a `path` in the API, and a `description` of the required change. A `replace` object gives an `old` and `new` name for a mechanical edit at that path. A `manual: true` item requires the consumer to interpret the description. A record with `additive: true` has an empty `breaking` list and requires no client edits. `surfaceHash` is the SHA-256 digest of the canonical JSON `surface` snapshot.

## Recording a change

1. Advance `AUGUR_API_VERSION` and create `migrations/api/<version>.json` when you break the API. Use the previous recorded version for `from` and the new version for `to`. Record changes to behavior even if the types and schemas stay the same.
2. Run `pnpm check:api-migrations --snapshot` and copy its JSON fields, `surfaceHash` and `surface`, into the new file. Keep earlier records as published.
3. Run `pnpm check:api-migrations`. The check reads exported protocol types and their referenced declarations, RPC method signatures, and registered MCP tool names and input schemas. It ignores source formatting, comments, and schema descriptions. CI also compares the change against the base revision, including additions made since the last recorded migration.

New types, RPC methods, and MCP tools can pass without a migration if existing definitions stay compatible. An optional field added to a closed MCP input object can also pass. When the checker cannot establish compatibility, advance the API version and record the compatible change with `additive: true` and `breaking: []`. Use a breaking entry for a change that requires consumer edits.
