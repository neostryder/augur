# Gateway

The gateway provides an OpenAI-compatible API for Augur routes. Each request carries a gateway key and a signed person identity. Augur applies that person's route allowlist, data tier cap, daily message limit, and the rules for the selected model.

## Set up the listener

1. Enable the `openai-api` or `anthropic-api` adapter in the service settings. Configure hosted or local routes and confirm their model rules. A route's own name is the `model` ID clients send to Augur.
2. Set `web.gatewayPort` to an unused port from 1024 through 65535. The default is `0`, which turns the listener off. For clients outside the host, set `web.gatewayHost` to a reachable bind address. The default is loopback. See [the settings example](gateway.json.example) and [web settings](web.md#settings).
3. Save the shared signing secret in the Gateway section of the window app's Service page or the terminal app's Settings. For a terminal command, run `augur gateway secret set` for a masked prompt or supply the secret on standard input to `augur gateway secret set --stdin`.
4. Add each person in the web admin panel or with `augur web user add <id> --name <name> --email <email> --models <route-list> --tier <tier>`. Set the email used by the client and allow the routes that person can use.
5. Mint a gateway key and restart the service. The gateway runs independently of the web app and chat listeners. The base URL ends in `/v1`, for example `https://gateway.example.com:7431/v1`.

## Keys and identity

`augur gateway key add --tier <tier>` mints a bearer key starting with `augw_`. The available tiers are `public`, `internal`, `sensitive`, and `regulated`. Copy the key when it appears. Augur stores its hash. `augur gateway key list` shows each key's ID and tier. Use `augur gateway key rotate <id>` to replace it or `augur gateway key revoke <id>` to disable it. The Gateway settings in the window app and terminal app provide the same operations.

Requests need `Authorization: Bearer <gateway-key>` and an `X-OpenWebUI-User-Jwt` header. The identity is an HS256 JWT with `sub`, `email`, `name`, `role`, `iss`, `iat`, and `exp` claims. The issuer is `open-webui`. The first signed request from a new subject links the subject to an enabled Augur person with the same email. Once linked, the subject is the standing identifier. External roles grant no Augur permissions. The web admin panel and `augur web user list` show the link. Use the panel or `augur web user unlink <id>` to clear it. The next matching signed request can link the account again. Disabling the person blocks access.

The effective tier is the lower of the key's tier and the person's cap. The model list omits routes that fail clearance. A request naming a refused route receives an error with the reason. The gateway treats forwarded requests as automated because the signed identity carries no foreground or background distinction. Each call uses the requested route, including background calls.

The daily limit is off by default and shares the person's counter with Augur Chat. An accepted inference request counts once per person per `X-OpenWebUI-Message-Id` on the service's local day. An accepted inference request without the header counts each time. Model listings do not use the message allowance.

## Endpoints

| Endpoint | Route mode |
| --- | --- |
| `GET /v1/models` | All permitted modes |
| `POST /v1/chat/completions` | `chat` |
| `POST /v1/embeddings` | `embeddings` |
| `POST /v1/audio/speech` | `speak` |
| `POST /v1/audio/transcriptions` | `transcribe` |
| `POST /v1/images/generations` | `images` |
| `POST /v1/images/edits` | `images` |

Chat completions support regular JSON replies, event streams, image data URLs, reasoning text, and function tool calls. Set `stream_options.include_usage` to `true` to receive the usage chunk when the provider reports usage. Transcription takes a multipart `file`. Image edits can take multipart image uploads. JSON requests are limited to 8 MiB. Multipart requests are limited to 25 MiB plus 1 KiB of form overhead, with a 25 MiB file limit. The route's `maxTokens` caps the reply.

Each request to a supported endpoint has a metadata record in `gateway.db` in the service data folder. The available fields include person, route, model, tier, token counts, cost, and outcome. Usage reports use the records with provider activity. The database contains no prompt text, reply text, or uploads. A separate child process resolves provider credentials and handles each reply. Client disconnects stop the child process. Provider refusal bodies stay private.

## Open WebUI example

Set `ENABLE_FORWARD_USER_INFO_HEADERS=true` and set `FORWARD_USER_INFO_HEADER_JWT_SECRET` to the same secret saved in Augur. Leave the signed header name at its default. In the OpenAI connection settings, enter the gateway base URL and the gateway bearer key. Leave the connection's model list blank to fetch the permitted routes for each person.

Open WebUI hides external connection models from non-administrators until the models are shared, so by default a non-administrator sees an empty model list. Setting `BYPASS_MODEL_ACCESS_CONTROL=true` makes every model the gateway lists visible to the person whose list it is. The setting does not widen access because the gateway already filters each person's list.

Every Open WebUI account that opens a chat, administrators included, must match an enabled Augur person by email. An account with no match receives the `user_not_linked` error and sees an empty model list. The administrator therefore also needs an Augur person record with the routes the administrator may use.

Open WebUI v0.14.0 does not add the message ID to an OpenAI connection by default. To forward it where the connection supplies message metadata, add the custom connection header `X-OpenWebUI-Message-Id` with value `{{MESSAGE_ID}}`. Requests without a message ID use the per-request counting rule. The identity and connection behavior are defined in [the tagged source](https://github.com/open-webui/open-webui/blob/v0.14.0/backend/open_webui/utils/headers.py).

Some client features use separate provider connection settings. Each call to the gateway needs both credentials and a route name matching the endpoint's mode.

## Certificate trust

A network bind always uses HTTPS, because the gateway carries keys and signed identity headers. Setting `web.tlsAuto` to `off` does not turn that off for a network bind, and only a loopback bind can use plain HTTP. The gateway otherwise follows the [web certificate settings](web.md#plain-http-and-https). Set `web.allowedHosts` to include a custom DNS name and use that name consistently in the client's base URL. The service log gives the certificate's SHA-256 fingerprint.

For a client in a container, make the issuing CA certificate available inside the container. With Augur's self-signed certificate, use `web-cert/cert.pem` from the service data folder and check it against the logged fingerprint. Mount the public certificate read-only, and leave the private key on the Augur host. In Open WebUI, `AIOHTTP_CLIENT_SSL_CERT_FILE` points to the PEM bundle inside the container. Keep TLS verification enabled and replace the trusted copy whenever the self-signed certificate changes. See [the client's certificate trust documentation](https://docs.openwebui.com/troubleshooting/connection-error/#trust-a-private-or-self-signed-ca-instead).

## Credentials and custom adapters

The service reads `AUGUR_GATEWAY_IDENTITY_SECRET` if set, or `gateway.identitySecret` from the Augur key store. Hosted provider credentials continue to use each route's environment or key-store settings. The provider process inherits the standard proxy variables and `NODE_EXTRA_CA_CERTS` from the service environment.

An embedded service can supply its own `KeyStore` to `startService({ gatewayKeys })`. Implement `get`, `set`, `has`, and `delete` to read and write secrets through the chosen store. Supply `gatewayCaller` to change how provider requests run. The `Caller` returns an async event stream and a method that stops it. To supply other storage or transport adapters, construct a `Gateway` with a `GatewayDeps` implementation and pass a `GatewayTransport` to `handle`. The default adapters use the local database, a child process, and the service's HTTP or HTTPS listener.
