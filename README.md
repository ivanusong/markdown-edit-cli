# markdown-edit-cli (`mde`)

[简体中文](README.zh-CN.md)

A minimal, single-binary CLI & Neovim plugin that opens any local or remote Markdown file in your browser for live WYSIWYG and source editing — built with **Rust (`axum`)** and **Milkdown Crepe**, with out-of-the-box [Rex](https://www.superlogical.com/rex) remote forwarding support.

## Features

- **Single binary, zero runtime dependencies**: Rust embeds the compiled frontend via `include_dir!`.
- **English and Simplified Chinese**: The editor uses Simplified Chinese when the browser’s primary language is Chinese and English otherwise.
- **Notion-like WYSIWYG + CodeMirror 6 source mode**: Clean typography, light/dark themes, line numbers, Markdown syntax highlighting, and toggleable line wrapping.
- **Bidirectional real-time sync**: Debounced auto-save + `Ctrl/Cmd+S` save back to disk; external edits (e.g. from Neovim) stream to the browser over WebSocket with conflict protection.
- **Visual YAML frontmatter editor**: Documents with existing frontmatter show a default-collapsed Notion-style properties panel (text, tags, dates, booleans) with undoable deletes and a one-click raw YAML fallback; untouched frontmatter bytes, comments, and field order are preserved exactly.
- **Drag-and-drop & paste uploads**: Drop or paste images (`![alt](path)`) or any other attachments (`[name](path)`) directly into the editor; files are saved alongside the document (or a custom `assets_dir`) with automatic deduplication.
- **Rex-native remote workflow**: Automatically detects Rex terminals (`$REX_BLOCK` / `BROWSER=rex-open`), opens via `rex open`, and cleans up forwarded ports on exit.
- **Auto-exit on tab close**: Gracefully exits after the last browser tab closes (configurable grace period) so shell history stays clean.
- **Mobile-friendly**: Touch-optimized controls, safe-area insets, dynamic `theme-color`, and hidden desktop-only drag handles on touchscreens.
- **Print / Save as PDF**: Browser printing renders a clean light-paper layout without editor chrome; printing from source mode uses the rendered view and restores source state afterwards.

## Installation

### Homebrew (macOS & Linux)

```bash
brew install ivanusong/tap/mde
```

### Prebuilt binaries (GitHub Releases)

Download the archive for your platform from [Releases](https://github.com/ivanusong/markdown-edit-cli/releases) and place `mde` on your `PATH`:

```bash
# Example (Linux x86_64)
curl -fsSL https://github.com/ivanusong/markdown-edit-cli/releases/latest/download/mde-x86_64-unknown-linux-gnu.tar.gz \
  | tar -xz -C ~/.local/bin
```

### Build from source

Requires **Rust** and **Bun**:

```bash
git clone https://github.com/ivanusong/markdown-edit-cli.git
cd markdown-edit-cli
cd web && bun install --frozen-lockfile && bun run build && cd ..
cargo build --release
cp target/release/mde ~/.local/bin/mde
```

## Usage

```bash
mde README.md
mde notes.md --port 8080 --no-open
mde post.md --assets-dir assets --keep-alive -v
```

Common flags:

| Flag | Description |
| :--- | :--- |
| `--config <PATH>` | Path to TOML config file (default: `~/.config/mde/config.toml`) |
| `--port <PORT>` | Port to listen on (defaults to first available in `4101–4199`, falling back to a random port; `0` forces a random free port) |
| `--host <HOST>` | Host address to bind (default: `127.0.0.1`) |
| `--no-open` | Do not open a browser automatically; print URL only |
| `--rex` / `--no-rex` | Force enable or disable `rex open` |
| `--assets-dir <DIR>` | Subdirectory relative to the document for uploaded files |
| `--theme <THEME>` | CSS theme (`https://...` URL with local cache, or local `.css` path) |
| `--keep-alive` | Keep running after all browser tabs are closed |
| `-v, --verbose` | Print verbose debug logs to stderr |

## Configuration

`mde` automatically loads `~/.config/mde/config.toml` (or `$XDG_CONFIG_HOME/mde/config.toml`) if present. Precedence: **CLI flags > config file > defaults**.

```toml
# Typography & layout
font_family = '"Inter", "PingFang SC", sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"       # "left" (default) or "justify"
theme = "https://example.com/theme.css"  # CSS theme: remote URL (cached) or local .css path
custom_css = "~/.config/mde/custom.css"

# File & image uploads (empty = same directory as the Markdown file)
assets_dir = ""

# Behavior
host = "127.0.0.1"
# port = 4101  # omit to auto-pick first available in 4101–4199 (0 for random)
open = true
rex = "auto"                 # "auto" | "on" | "off"
keep_alive = false
close_grace_ms = 500         # grace period before auto-exit when last tab closes
```

## Neovim Integration

This repository is also a lightweight Neovim plugin (`lua/mde` + `plugin/mde.lua`). Make sure `mde` is installed on your `PATH`, then add it with [lazy.nvim](https://github.com/folke/lazy.nvim):

```lua
{
  "ivanusong/markdown-edit-cli",
  ft = "markdown",
  cmd = { "MdeOpen", "MdeStop", "MdeToggle" },
  keys = {
    { "<leader>M", "<cmd>MdeToggle<cr>", ft = "markdown", desc = "Markdown Live Edit (mde)" },
  },
  opts = {
    -- cmd = "mde",
    -- args = {},                -- extra flags passed to `mde`
    -- auto_reload = true,       -- auto-reload buffer when saved in browser
    -- close_on_buf_unload = true,
  },
}
```

Commands: `:MdeOpen [file]`, `:MdeStop` (`:MdeStop!` stops all), `:MdeToggle`.

## License

[MIT](LICENSE)
