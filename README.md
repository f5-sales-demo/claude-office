# claude-office

A tiny local reverse proxy that lets the **Claude for Office** add-in (PowerPoint,
Word, Excel) talk to a **self-hosted, Anthropic-compatible LLM gateway** whose CORS
policy would otherwise reject the add-in.

## The problem it solves

The Claude for Office add-in is an Office.js web add-in whose task pane runs inside a
WebView served from `https://pivot.claude.ai`. When you point its **Gateway** connection
at an internal gateway (e.g. a LiteLLM / Open WebUI deployment behind a WAF) that only
allows CORS from its own origin, the browser blocks the request and the add-in reports
**"Could not reach gateway / Load failed"** — even though `curl` to the same gateway works
(curl doesn't enforce CORS).

`claude-office` runs on your machine and:

- answers the CORS preflight locally and injects `Access-Control-Allow-*` headers,
- rewrites the outbound `Origin` to one your gateway accepts,
- forwards requests and streaming responses to **your** gateway,
- terminates TLS with a **publicly-trusted** certificate on `127-0-0-1.local-ip.sh`
  (a public wildcard-DNS name that resolves to `127.0.0.1`), so there is **no
  certificate to trust manually** and no `sudo`.

Nothing about any specific gateway is baked in — **you configure your own endpoint.**

## The proper fix (and why this proxy exists)

Pointing the add-in at a custom endpoint is **officially supported** — the add-in has a
built-in **Gateway** connection (base URL + token, also settable via the manifest
`gateway_url` parameter). To allow the Office WebView to reach it, **your gateway
or the WAF in front of it must return**

- `Access-Control-Allow-Origin: https://pivot.claude.ai` (or `*`) on **every** response,
  including `GET`, `POST`, `OPTIONS`, **and error responses** (setting it only on the
  preflight is not enough), and
- `Access-Control-Allow-Headers: x-api-key, authorization, content-type, anthropic-version`
  on the preflight.

In F5 terms that's a one-line edge change — a **BIG-IP iRule** or **Distributed Cloud
HTTP-LB** response-header-injection rule — and it's LLM-agnostic (nothing about the model
protocol changes).

There is **no** client-side escape hatch: CORS is enforced by the Office WebView, the
add-in origin (`https://pivot.claude.ai`) is fixed, and there is no manifest field,
environment variable, registry key, or supported WebView flag that disables it
(`<AppDomains>` only governs in-frame navigation, not `fetch`/XHR). This is confirmed by
[Microsoft's same-origin guidance for Office Add-ins][ms-cors] and Anthropic's own gateway
docs.

The add-in also expects model discovery and inference under the same Gateway URL.
The proxy's optional LiteLLM mode maps those requests to the two API paths LiteLLM
serves. See [Anthropic's gateway requirements][anthropic-gateway].

[ms-cors]: https://learn.microsoft.com/en-us/office/dev/add-ins/develop/addressing-same-origin-policy-limitations
[anthropic-gateway]: https://claude.com/docs/office-agents/third-party-platforms#gateway-requirements-for-it-teams

## Install

Prebuilt macOS binaries are published to the `f5-sales-demo/homebrew-tap` Homebrew tap.
They are **Developer ID-signed and Apple-notarized**, so they install and run without
Gatekeeper "unverified developer" prompts.

```sh
brew install f5-sales-demo/tap/claude-office
```

That one command auto-adds the tap. To add it explicitly first:

```sh
brew tap f5-sales-demo/tap
brew install claude-office
```

**Requirements:** macOS on Apple Silicon (arm64) or Intel (x64). Nothing else to install —
the binary is self-contained (no Node.js runtime required).

### Upgrade

```sh
brew upgrade claude-office
```

### Uninstall

```sh
brew services stop claude-office   # only if you started it as a service
brew uninstall claude-office
```

### Verify the signature (optional)

```sh
codesign -dvv "$(brew --prefix)/bin/claude-office"
# expect: Authority=Developer ID Application: … and flags=0x10000(runtime)
```

## Configure & run

For LiteLLM gateways that serve the model catalog at `/openai/v1/models` and
Anthropic Messages at `/anthropic/v1/messages`:

```sh
claude-office set-upstream https://your-gateway.internal.example --litellm-anthropic
claude-office url
```

Paste the printed URL and your gateway API key into the add-in's **Gateway** tab.
The URL contains your assigned HTTPS port and ends in `/anthropic`. A connection already
saved with the proxy's root URL also works. The proxy sends model discovery to
`/openai/v1/models` and Messages to `/anthropic/v1/messages`, preserving the
add-in's token, query strings, and streaming responses. Native web search
requires a model and gateway that support Anthropic's server-side tool.

For other gateways, configure transparent forwarding:

```sh
# 1. Point it at YOUR gateway origin (scheme + host only).
#    This also (re)starts the background service automatically — no sudo:
claude-office set-upstream https://your-gateway.internal.example

# 2. Get the URL to paste into the add-in:
claude-office url
```

> `set-upstream` runs `brew services restart claude-office` for you, so the new
> upstream takes effect immediately. For a standalone binary without Homebrew,
> start the proxy with `claude-office run`.

With transparent forwarding, set the following in the add-in's **Gateway** tab:

- **Gateway URL:** use the output of `claude-office url` and replace `<PATH>` with
  your gateway's API prefix (for example, `/anthropic`). For an API served at
  the root, remove `<PATH>`.
- **Token:** your gateway API key

> Connect to the network or VPN that can reach your gateway.

### Listener ports

On first setup, `set-upstream` saves a free HTTPS port. Later setup commands and
restarts reuse the saved port. Plain HTTP is disabled by default.

If you're upgrading an installation that used the old default and want to keep
the same Gateway URL, pin port `8443` after upgrading. Use the port already in
your Gateway URL if yours was different.

```sh
claude-office set-ports --https-port 8443
brew services restart claude-office
```

If the HTTPS port is occupied or you want a different port, save a new assignment
and update the add-in with the printed URL after restarting.

```sh
claude-office set-ports --https-port auto
brew services restart claude-office
claude-office url
```

Use `set-ports --http-port <number>` to enable a plain HTTP loopback listener or
`set-ports --http-port off` to disable it. Both options can be set in one command.
Enabled ports must be distinct integers from 1 through 65535. An occupied HTTP
port produces a warning while HTTPS continues to serve the Gateway. Port changes
take effect on the next restart of the Homebrew service or foreground process.
`claude-office doctor` reports an active listener's port as in use.

## Commands

| Command | Description |
|---|---|
| `claude-office set-upstream <https-origin> [--litellm-anthropic]` | Configure your gateway origin and optional LiteLLM routing |
| `claude-office set-ports [--https-port <number\|auto>] [--http-port <number\|off>]` | Save one or both listener settings for the next restart |
| `claude-office run` | Start the proxy (used by `brew services`) |
| `claude-office url` | Print the add-in Gateway URL |
| `claude-office config` | Show the resolved configuration |
| `claude-office doctor` | Check local port availability, certificates, and gateway reachability. In LiteLLM mode, probe model discovery without sending a token |

## Configuration

Foreground runs apply environment overrides before saved config and defaults.
The Homebrew service uses the saved settings. `set-upstream` and `set-ports`
do not save shell overrides.

| Setting | Env var | `config.json` key | Default |
|---|---|---|---|
| Gateway origin | `CLAUDE_OFFICE_UPSTREAM` | `upstream` | *(required)* |
| HTTPS port | `CLAUDE_OFFICE_HTTPS_PORT` | `httpsPort` | Assigned and saved on first setup |
| HTTP port | `CLAUDE_OFFICE_HTTP_PORT` | `httpPort` | `off` |
| Hostname | `CLAUDE_OFFICE_HOSTNAME` | `hostname` | `127-0-0-1.local-ip.sh` |
| LiteLLM Anthropic routing | | `litellmAnthropic` | `false` |

Config lives in `${XDG_CONFIG_HOME:-~/.config}/claude-office/config.json`.
Run `set-upstream` without the flag to restore transparent forwarding.
For an environment-only foreground run, set both `CLAUDE_OFFICE_UPSTREAM` and
`CLAUDE_OFFICE_HTTPS_PORT`. Run `url`, `config`, or `doctor` from the same
environment to inspect those settings.

## How the TLS cert works

On start, the proxy downloads the public `*.local-ip.sh` Let's Encrypt certificate
(and its published key) from `https://local-ip.sh` and serves it for the
`127-0-0-1.local-ip.sh` hostname, which resolves to `127.0.0.1`. Because that cert is
publicly trusted, the add-in's WebView accepts it with no local trust step. The cert
is refreshed automatically (weekly, and whenever it's within 30 days of expiry). A
self-signed `localhost` cert is generated as an offline fallback (served for the
`localhost` hostname via SNI).

The published `*.local-ip.sh` private key is public by design; it only terminates a
**loopback-only** listener on your own machine, so this is not a meaningful exposure.

## Security / privacy

- Ships with **no gateway endpoint, no tokens, no internal URLs** — you supply your own.
- Your gateway URL is stored only in your local `config.json` (git-ignored).
- Your API token is entered in the add-in and passed straight through; the proxy never
  stores it.

## License

MIT
