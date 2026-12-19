# Deploy wedit Relay to Cloudflare Workers

Host your own `wedit` relay on Cloudflare Workers with a single script — no server to maintain, automatic HTTPS, and Cloudflare's free tier is plenty for personal use.

## Prerequisites

- A [Cloudflare](https://dash.cloudflare.com/) account (free plan works; Durable Objects SQLite backend is included)
- [Bun](https://bun.sh/) (recommended) or Node.js (`npm`/`npx`)

## 1. Deploy

Clone the repository and run the deployment script:

```bash
git clone https://github.com/ivanusong/web-editor-cli.git
cd web-editor-cli
scripts/deploy-relay.sh
```

What the script does:

1. Installs `relay-worker/` dependencies and checks Cloudflare login (opens your browser once via `wrangler login` if you aren't logged in yet).
2. Deploys the Worker and its `Tunnel` Durable Object.
3. Generates a random `RELAY_TOKEN` secret on first deploy and prints ready-to-paste client config:

```toml
[[relays]]
url = "https://wedit-relay.<your-subdomain>.workers.dev"
token = "<generated-token>"
```

Rerunning `scripts/deploy-relay.sh` updates the Worker without changing your existing token.

## 2. Configure `wedit`

Remove legacy top-level `relay` and `relay_token` settings before migrating. Add or update the entry at the end of `~/.config/wedit/config.toml` (or `$XDG_CONFIG_HOME/wedit/config.toml`):

```toml
[[relays]]
url = "https://wedit-relay.<your-subdomain>.workers.dev"
token = "<generated-token>"
```

Now share any file:

```bash
wedit notes.md --share
```

`wedit` prints a public share URL. Anyone with the full URL (including `#<key>`) can edit the file until `wedit` exits.

## Common Options

### Bind a custom domain

If you already manage a domain on the same Cloudflare account, attach it directly — Wrangler provisions the Custom Domain and DNS record automatically:

```bash
scripts/deploy-relay.sh --domain relay.example.com
```

### Deploy a public trial instance (no token)

Allow anyone to open a tunnel without a token. By default, `--public` removes `RELAY_TOKEN` and expires each tunnel after 1 hour (`3600` seconds):

```bash
scripts/deploy-relay.sh --public --domain relay.example.com
```

### Other flags

| Flag | Description |
|---|---|
| `--domain <host>` | Bind a Cloudflare Custom Domain hosted in the same account |
| `--public` | Open registration without a token (sets 1-hour tunnel TTL by default) |
| `--ttl <seconds>` | Override max tunnel lifetime (`0` disables expiration) |
| `--rotate` | Generate a new `RELAY_TOKEN` (invalidates old client configs) |
| `--name <worker>` | Custom Worker name (default: `wedit-relay`) |

## Non-Interactive / CI Deployment

To run without browser login, create an API token in Cloudflare Dashboard using the **Edit Cloudflare Workers** template and export:

```bash
export CLOUDFLARE_API_TOKEN="<your-api-token>"
export CLOUDFLARE_ACCOUNT_ID="<your-account-id>"
scripts/deploy-relay.sh
```

## Notes & Troubleshooting

- **Logs**: Stream live JSON events (`connected`, `disconnected`, `expired`, `register_rejected`, `forward_error`) with:
  ```bash
  cd relay-worker && bunx wrangler tail
  ```
- **Limits**: Request body size defaults to 100 MiB (`MAX_BODY_SIZE` in `relay-worker/wrangler.jsonc`). Idle tunnels disconnect after 90 seconds without heartbeats.
- **Behind a proxy**: `wedit` honors standard `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables when connecting to the relay.
- **Network reachability**: `*.workers.dev` may be blocked or slow in some regions; use `--domain` with your own domain or self-host with `wedit relay` if needed.
