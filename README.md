# mde · Browser-based Markdown editing from your terminal

[简体中文](README.zh-CN.md)

**Live in the terminal but want to edit a table or paste a screenshot? Use the browser you already have.**

The entire editor fits in a single **4.01 MiB** binary on Linux x86_64. No separate desktop app required.

```bash
brew install ivanusong/tap/mde
mde README.md
```

Edit the rendered README in your browser or switch to Markdown source. Changes autosave to the original file. Close the last tab and `mde` exits.

You can also download a binary from [Releases](https://github.com/ivanusong/markdown-edit-cli/releases), extract it, and put `mde` on your `PATH`.

## One README, four workflows

| Tool | Typical workflow |
| --- | --- |
| [Glow](https://github.com/charmbracelet/glow) | Read formatted Markdown in the terminal. |
| [markdown-preview.nvim](https://github.com/iamcco/markdown-preview.nvim) | Write in Vim or Neovim and follow along in a browser preview. |
| [Typora](https://typora.io/) | Edit with live formatting in a dedicated desktop app. |
| **mde** | **Launch from the terminal and edit either the rendered document or its source in your browser.** |

## How soon can I type?

For a 64 KiB Markdown file, the median time from launching `mde` to confirming the first keystroke in the document was **779 ms** on a first visit and **775 ms** on reopening with Chromium already running. Including Chromium startup took **844 ms**.

<details>
<summary>Method and reproduction</summary>

Linux x86_64 · Intel Xeon Gold 6133 · Headless Chromium 160. Each figure is the median of 20 runs.

The [benchmark](scripts/bench.py) starts a fresh `mde --no-open --no-rex` process each time. Playwright opens a new tab, waits for visible content, focuses the editor, presses `x`, and checks that the document starts with `xNotes`. Timing includes page loading, rendering, and input verification. Playwright bypasses the system browser launcher.

First visits use an empty cache. Repeat visits reuse the same browser context and address. The browser startup test launches a fresh Chromium process each time. The document contains 256 headings and paragraphs with bold text and inline code.

```bash
cargo build --release --locked --target x86_64-unknown-linux-gnu
uvx --from playwright==1.66.0 playwright install chromium --only-shell
uv run scripts/bench.py target/x86_64-unknown-linux-gnu/release/mde
```

</details>

## Working with your files

Pause for 800 ms to autosave or press `Ctrl+S` or `⌘S` to save immediately. Saves and external updates wait until IME composition ends.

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

By default, `mde` listens on `127.0.0.1` using the first free port from `4101` through `4199`. If the entire port range is busy, the OS picks a free port. Use `--port 0` to skip straight to OS allocation. Run `mde --help` for all options.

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
