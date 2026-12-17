# mde · Markdown editor

[简体中文](README.zh-CN.md)

**Open a file from your terminal. Edit it in your browser. Changes autosave to the original file.**

```bash
brew install ivanusong/tap/mde
mde README.md
```

Edit text, insert images, and work on tables right in the rendered document. Switch to Markdown source whenever you like. Close the last tab and `mde` exits.

The entire editor ships in one binary. You can also download it from [Releases](https://github.com/ivanusong/markdown-edit-cli/releases), extract it, and put `mde` on your `PATH`.

## From launch to long drafts

- **First launch.** Scripts and styles ship precompressed with gzip. The source editor loads only when you first switch to source mode.
- **Repeat visits.** Each instance takes the first free port from `4101` through `4199`. Returning to the same address lets your browser reuse cached scripts and styles. Open several documents at once and each gets its own port.
- **Long drafts.** Keystrokes flag changes. The visual editor generates the full Markdown only when needed, such as when saving or switching views. Changes autosave after 800 ms of inactivity. Press `Ctrl+S` or `⌘S` to save immediately. While you compose text with an IME, saves and external updates wait until composition ends.

## Working with your files

- **Other editors.** Save in your terminal editor and the browser updates automatically. If both sides have changes, saving pauses until you choose which version to keep.
- **Blog posts.** Edit tags, dates, and other frontmatter fields in the properties panel or switch to raw YAML. Edit only the body and the original frontmatter stays byte-for-byte intact, including comments and field order.
- **Images and attachments.** Paste a screenshot or drop a file to insert a relative link. Files land beside the document by default. Name collisions get a numeric suffix.
- **Remote files.** Run the same command in a [Rex](https://www.superlogical.com/rex) terminal to edit a remote file in your local browser. On exit, `mde` cleans up the port forward.
- **PDF export.** Print from either mode to get the full rendered document. Print from source mode and your selection and scroll position are restored afterward.

## Common commands

```bash
mde post.md --assets-dir assets     # Save attachments in a sibling assets directory
mde notes.md --port 8080 --no-open  # Print the URL without opening a browser
mde draft.md --keep-alive           # Keep running after the last tab closes
```

By default, `mde` listens on `127.0.0.1`. If the entire port range is busy, the OS picks a free port. Use `--port 0` to skip straight to OS allocation. Run `mde --help` for all options.

## Neovim

Press `<leader>M` to toggle the current document. The browser follows your Neovim cursor and stops scrolling while you type in the browser. Browser saves reload the buffer if it has no unsaved changes.

With `mde` on your `PATH`, load the plugin with [lazy.nvim](https://github.com/folke/lazy.nvim).

```lua
{
  "ivanusong/markdown-edit-cli",
  ft = "markdown",
  cmd = { "MdeOpen", "MdeStop", "MdeToggle" },
  keys = {
    { "<leader>M", "<cmd>MdeToggle<cr>", ft = "markdown", desc = "Markdown Live Edit (mde)" },
  },
  opts = {},
}
```

Use `:MdeOpen [file]`, `:MdeToggle`, or `:MdeStop`. Run `:MdeStop!` to stop all plugin sessions.

## Configuration

`mde` automatically loads `~/.config/mde/config.toml` (or `$XDG_CONFIG_HOME/mde/config.toml`) if present. CLI flags override the config file, which overrides the defaults.

```toml
# Typography & layout
font_family = '"Inter", "PingFang SC", sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"       # "left" (default) or "justify"
# theme = "https://example.com/theme.css"  # CSS theme: remote URL (fetched with curl and cached) or local .css path
# custom_css = "~/.config/mde/custom.css"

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

## Build from source

Requires Rust and Bun.

```bash
git clone https://github.com/ivanusong/markdown-edit-cli.git
cd markdown-edit-cli
cargo build --release
mkdir -p ~/.local/bin
cp target/release/mde ~/.local/bin/mde
```

## License

[MIT](LICENSE)
