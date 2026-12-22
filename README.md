# claude-office

A local HTTPS proxy that lets the Claude for Office add-in (PowerPoint, Word,
and Excel) use an Anthropic-compatible gateway when the gateway's CORS policy
blocks the add-in.

## Homebrew quick start

You need macOS on Apple Silicon or Intel, [Homebrew], the Claude for Office
desktop add-in, and access to an HTTPS gateway and its API key.

### 1. Install

```sh
brew install f5-sales-demo/tap/claude-office
claude-office version
```

The [tap] supplies signed, notarized macOS binaries.

### 2. Configure

Replace `https://gateway.example.com` with your gateway's HTTPS origin (scheme,
host, and port if needed). Use transparent forwarding by default.

```sh
claude-office set-upstream https://gateway.example.com
```

If your LiteLLM gateway serves model discovery at `/openai/v1/models` and
Anthropic Messages at `/anthropic/v1/messages`, use this command instead.

```sh
claude-office set-upstream https://gateway.example.com --litellm-anthropic
```

First setup saves an available local HTTPS port. `set-upstream` then attempts
to start or restart the Homebrew service. Later runs reuse the saved port.

### 3. Connect Office

```sh
claude-office url
```

In the add-in's **Gateway** tab, copy the first line into **Gateway URL** and
enter your API key in **Token**. With transparent forwarding, replace `<PATH>`
with the gateway's API prefix (for example, `/anthropic`) or remove it if the
API is served at the root. In LiteLLM mode, use the printed URL ending in
`/anthropic`.
The default hostname, `127-0-0-1.local-ip.sh`, resolves to loopback.

## Troubleshooting

```sh
brew services list
claude-office doctor
```

If the service is stopped, run `brew services start claude-office`. `doctor`
checks local HTTPS, Office preflight, and upstream reachability separately.
If the gateway is unreachable, check your network or VPN connection.

If another process occupies the HTTPS port and prevents startup, assign a new
port, restart the service, and update **Gateway URL** as in step 3.

```sh
claude-office set-ports --https-port auto
brew services restart claude-office
claude-office url
```

Diagnostics and `$(brew --prefix)/var/log/claude-office.log` can show your
upstream URL. Redact it before sharing output.

### LiteLLM web search across deployments

If a model rejects `encrypted_content` in a `search_result`, use deployment
IDs from your gateway administrator to pin the model's streaming requests.
An optional second ID lets the proxy recover searches issued by that deployment.

```sh
claude-office set-model-deployments MODEL PRIMARY_ID RECOVERY_ID
brew services restart claude-office
```

Run `claude-office set-model-deployments MODEL` and restart to clear the pin.
The proxy retries the encrypted-search validation error once and remembers the
issuing deployment after a completed stream. Requests larger than 16 MiB and
requests the proxy cannot inspect are forwarded unchanged. The service log
records the reason pinning was skipped, failed request status, and request IDs
when available.

If the gateway returns a proxy HTTP 504, check the service log for the phase
that timed out. The proxy allows 10 seconds to connect and establish TLS,
120 seconds for response headers after the upload, and 120 seconds between
upstream response chunks.

## Upgrade

```sh
brew upgrade f5-sales-demo/tap/claude-office
```

If upgrading from a version with a fixed HTTPS port, pin the port from your
saved Office Gateway URL. The example uses the old default of `8443`.

```sh
claude-office set-ports --https-port 8443
brew services restart claude-office
```

## Connect directly to your gateway

For a direct connection, configure the gateway or its WAF to allow the add-in
origin `https://pivot.claude.ai` and serve the required API routes. See
[Microsoft's Office add-in CORS guidance][ms-cors] and
[Anthropic's gateway requirements][anthropic-gateway].

[Homebrew]: https://brew.sh/
[tap]: https://github.com/f5-sales-demo/homebrew-tap
[ms-cors]: https://learn.microsoft.com/en-us/office/dev/add-ins/develop/addressing-same-origin-policy-limitations
[anthropic-gateway]: https://claude.com/docs/office-agents/third-party-platforms#gateway-requirements-for-it-teams
