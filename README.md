# wedit · Edit remote files in your local browser

[简体中文](README.zh-CN.md)

**Your file stays on the server. Typing and formatting happen locally.** Edit Markdown with live formatting, paste screenshots, or edit code and config files directly in your browser without installing a desktop app.

```bash
# Linux / macOS (static binary on Linux, installs to ~/.local/bin)
curl -fsSL https://raw.githubusercontent.com/ivanusong/web-editor-cli/master/scripts/install.sh | sh

# Or with Homebrew / mise
brew install ivanusong/tap/wedit
mise use -g github:ivanusong/web-editor-cli

wedit README.md
```

Run the same command locally or in a remote [Rex](https://www.superlogical.com/rex) terminal. Close the last tab and `wedit` exits and cleans up the Rex port forward.

The editor ships as one static binary on Linux (about **4 MiB** on x86_64). Set `WEDIT_INSTALL_DIR` or `WEDIT_VERSION` to customize the install script, or download archives directly from [Releases](https://github.com/ivanusong/web-editor-cli/releases) and put `wedit` on your `PATH`.

Open a UTF-8 text file such as `wedit compose.yaml` or `wedit index.js` to edit source directly. Click the language name to search all bundled CodeMirror languages or choose plain text. Unknown files open as plain text. JSONC uses JSON highlighting and Fish uses Shell highlighting.

## Reopening on a slow connection

`wedit` tries ports in a fixed order. When the browser address stays the same, cached scripts and styles save about **545 KB** on the next visit.

With Chromium simulating 1 Mbps and 300 ms latency, a 64 KiB document took **6.23 s** to open and **1.70 s** to reopen at the same address. Times run from command launch to the first successful keystroke (median of three runs each).

## One README, four workflows

| Tool | Typical workflow |
| --- | --- |
| [Glow](https://github.com/charmbracelet/glow) | Read formatted Markdown in the terminal. |
| [markdown-preview.nvim](https://github.com/iamcco/markdown-preview.nvim) | Write in Vim or Neovim and follow along in a browser preview. |
| [Typora](https://typora.io/) | Edit with live formatting in a dedicated desktop app. |
| **wedit** | **Launch from the terminal and edit either the rendered document or source code in your browser.** |

## Working with your files

Markdown files auto-save by default, including in source view. Toggle Auto-save next to Save or in the ⋯ menu on narrow screens. Reloading restores the configured setting. To save manually, click Save or press `Ctrl+S` / `⌘S`. With autosave enabled, changes are saved after 800 ms of inactivity. Saves and external updates wait until IME composition ends.

- **Remote saves.** For local edits, the browser uploads the changed range when that saves bandwidth. The server verifies the reconstructed file against the browser’s SHA-256 digest before replacing the file atomically.
- **Source editing.** Click the arrows beside line numbers to fold and unfold supported regions.
- **Closing a session.** After the last tab closes, slower connections get more time to reconnect during a reload. Pressing `Ctrl+C` in the terminal asks saved tabs to close. Tabs with unsaved changes stay open so you can copy your work.
- **Other editors.** Save in your terminal editor and the browser updates automatically. If both sides have changes, saving pauses until you choose which version to keep.
- **Blog posts.** Edit tags, dates, and other frontmatter fields in the properties panel. Switch to source mode to edit raw YAML. Edit only the body and the original frontmatter stays byte-for-byte intact, including comments and field order.
- **Images and attachments.** Paste a screenshot or drop a file to insert a relative link. Files land beside the document by default. Name collisions get a numeric suffix.
- **PDF export.** Print from either mode to get the full rendered document. Print from source mode and your selection and scroll position are restored afterward.

## Common commands

```bash
wedit                                 # Pick a file in the current directory (same as wedit .)
wedit notes.md --port 8080 --no-open  # Print the URL without opening a browser
wedit .env --no-open --json           # Emit JSONL ready/saved/done events for agents and scripts
wedit .env -d --no-open --json        # Print one ready event with the server PID and return
wedit draft.md --host 127.0.0.1       # Local access only
```

Pass any directory to browse it in the terminal. Move with the arrow keys or `hjkl`, open with Enter or `o`, go up with Backspace or `-`, and quit with `q`. Press `/` to filter. Esc returns to navigation with the filter applied, then clears it on the next press. With `-d`, selection happens before detaching. In scripts, pass a file path.

`relay` is a subcommand, so edit a file named `relay` as `wedit ./relay`.

With `-d` / `--detach`, `wedit` prints the editing URL and returns control to the shell once the server is listening. Startup failures return a non-zero exit code. Closing the last tab still stops the server. Omit `-d` if you need the `saved` and `done` events.

`--timeout <SECONDS>` limits how long `wedit` waits for the first editor connection. Detached sessions default to 600 seconds. Foreground sessions wait indefinitely. Use `--timeout 0` to disable the limit. Once connected, you can edit for as long as you like.

By default, `wedit` listens on `127.0.0.1` using the first free port from `4101` through `4199`. If the entire port range is busy, the OS picks a free port. Use `--port 0` to skip straight to OS allocation. Run `wedit --help` for all options.

In SSH and headless Linux sessions outside Rex, `wedit` also tries to open the local URL so terminals with built-in port forwarding can handle it. On Linux it tries `xdg-open` first, then `open` if that fails. If no browser opens, use a printed link. Use `--no-open` to avoid launching a browser on the server.

Alongside localhost, `wedit` listens on one additional IPv4 address. It tries Tailscale first (`tailscale ip -4`), then the private SSH server address or the private address used by the default route. Passing `--no-open` also binds Tailscale when available (unless `tailscale = "off"` or `--host` is set) so the printed URL can be shared directly.

**Anyone with the full link can read and edit the document.** The ten lowercase alphanumeric characters after `#` encode a random key (~52-bit entropy) that expires when the process exits. Keep the suffix when copying the link and share it privately. Plain LAN HTTP is unencrypted. Use localhost, SSH forwarding or Tailscale for private files.

Only Markdown supports uploads and local attachments. Link holders can also access images, audio and video under the document directory, plus other files uploaded during this session.

Set `lan = false` to disable LAN fallback. An explicit `--host` or configured `host` overrides automatic listening. Use `--host 127.0.0.1` for local access only.

## Neovim

Press `<leader>M` to toggle the current document. The browser follows your Neovim cursor and stops scrolling while you type in the browser. Browser saves reload the buffer if it has no unsaved changes.

With `wedit` on your `PATH`, load the plugin with [lazy.nvim](https://github.com/folke/lazy.nvim).

```lua
{
  "ivanusong/web-editor-cli",
  cmd = { "WeditOpen", "WeditStop", "WeditToggle" },
  keys = {
    { "<leader>M", "<cmd>WeditToggle<cr>", desc = "Web Live Edit (wedit)" },
  },
  opts = {},
}
```

Use `:WeditOpen [file]`, `:WeditToggle`, or `:WeditStop`. Run `:WeditStop!` to stop all plugin sessions.

## Temporary public links

Run `wedit notes.md --share` to share through the official free trial relay at `https://relay.wedit.app` with no setup; each link disconnects automatically after 1 hour. For long-lived or private use, self-host a relay.

Install `wedit` on a trusted server and run its built-in relay subcommand. Reverse proxy a dedicated HTTPS domain to the listener with WebSocket upgrades and an appropriate upload limit.

```bash
wedit relay --listen 127.0.0.1:4201 --token "$TOKEN"
```

From the repo root, build the Docker image with the optional `WEDIT_VERSION` argument. The container runs `wedit` with default arguments `relay --listen 0.0.0.0:4201`. Custom arguments replace these defaults, so include the subcommand and listen address when setting a token.

```bash
docker build --build-arg WEDIT_VERSION="$(git describe --tags --always)" -t wedit .
docker run --rm wedit --version
docker run -d --name wedit-relay -p 127.0.0.1:4201:4201 wedit relay --listen 0.0.0.0:4201 --token "$TOKEN"
```

`wedit relay` serves bodyless `GET` and `HEAD` requests for matching embedded files under `/<id>/assets/...` directly. Missing assets, `index.html` and user attachments still go through the tunnel. The Cloudflare Workers relay forwards all static assets.

Append `[[relays]]` entries in priority order at the end of the client config. For one relay, use just the first entry. Each `token` is optional. Legacy top-level `relay` and `relay_token` still work separately. Remove both when migrating.

```bash
wedit notes.md -d --share --no-open --json
wedit notes.md --relay https://edit.example.com --relay-token "$TOKEN"
```

```toml
[[relays]]
url = "https://a.example.com"
token = "token-a"

[[relays]]
url = "https://b.example.com"
token = "token-b"
```

With `--share`, wedit starts the first connection immediately and another every 300 ms, advancing immediately on failure. The first successful handshake wins for the session and cancels pending attempts. Only list trusted relays, since a slow primary can also trigger a backup. Use `--relay` to select just one address for a run. Pair `--relay-token` with `--relay` when multiple relays are configured.

If all custom relays fail, wedit exits. To retry through the official relay (which can read content and has a 1-hour limit), use `--relay https://relay.wedit.app` and omit `--relay-token`. With `--json`, stderr includes a `relay_error` event with `official_relay`.

Sharing binds to loopback unless you pass `--host` and skips automatic Tailscale, LAN and Rex forwarding. After the handshake, `ready.url` and `relay_url` carry the full link. Keep using `local_url` locally. The client attempts to resume the same link after brief outages. Restarting the relay invalidates links.

The in-memory relay can see content and authentication headers. Paths share a browser origin, so only allow trusted tunnel clients. Omitting the server token lets anyone with network access register a tunnel.

To skip running a server, deploy the bundled Cloudflare Workers relay with one command (Cloudflare account required; the free plan is enough for personal use):

```bash
scripts/deploy-relay.sh
```

It deploys `relay-worker/` with Wrangler and creates a random `RELAY_TOKEN`, then prints a `[[relays]]` entry for `config.toml`; reruns keep the existing token. Use `--public` for an open instance without a token (each tunnel expires after 1 hour; `--ttl <seconds>` overrides), `--rotate` to replace the token, `--name <worker>` to choose the Worker name, or `--domain <host>` to bind a custom domain hosted in the same Cloudflare account. See [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md) for the full guide.

## Configuration

`wedit` automatically loads `~/.config/wedit/config.toml` (or `$XDG_CONFIG_HOME/wedit/config.toml`, overridden by `WEDIT_CONFIG`) if present. Run `wedit --config` to open the config file in `wedit` directly (a commented starter template is created if it does not exist yet). CLI flags override the config file, which overrides the defaults.

In Markdown visual mode, **Appearance** adjusts font size, line height, text width and alignment. Changes override individual config values. **Reset typography** restores the configured layout. Theme, source line wrapping and typography share a browser cookie across ports on the same host. Font family stays in the config file.

```toml
# Typography & layout
font_family = '"Inter", system-ui, sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"       # "left" (default) or "justify"
# custom_css = "~/.config/wedit/custom.css"

# File & image uploads (empty = same directory as the Markdown file)
assets_dir = ""

# Behavior
# host = "127.0.0.1"        # set explicitly to override automatic remote listening
tailscale = "auto"           # "auto" | "off" | "on" ("on" also tries Tailscale on desktop)
lan = true                   # false disables the LAN fallback
# port = 4101  # omit to auto-pick first available in 4101–4199 (0 for random)
open = true
rex = "auto"                 # "auto" | "on" | "off"
auto_save = "md"             # off, md (default, both views), all
# close_grace_ms = 500       # adaptive by default, uncomment for a fixed 500 ms delay
```

## Build from source

Requires Rust and Bun.

```bash
git clone https://github.com/ivanusong/web-editor-cli.git
cd web-editor-cli
cargo build --release
mkdir -p ~/.local/bin
cp target/release/wedit ~/.local/bin/wedit
```

## License

[MIT](LICENSE)
