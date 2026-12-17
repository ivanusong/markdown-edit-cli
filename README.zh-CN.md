# mde · 从终端打开的 Markdown 编辑器

[English](README.md)

**习惯用终端写 Markdown？改表格、贴截图，交给你已有的浏览器。**

`mde` 把整个编辑器装进了一个 **4.01 MiB** 的可执行文件（Linux x86_64），无需另装桌面应用。

```bash
brew install ivanusong/tap/mde
mde README.md
```

在浏览器里直接编辑排版后的 README，随时切换到 Markdown 源码。改动自动写回原文件，关掉最后一个标签页，`mde` 就退出。

也可以从 [Releases](https://github.com/ivanusong/markdown-edit-cli/releases) 下载对应平台的压缩包，解压后将 `mde` 放入 `PATH`。

## 同一份 README，怎么读、怎么改？

| 工具 | 典型用法 |
| --- | --- |
| [Glow](https://github.com/charmbracelet/glow) | 在终端里阅读排版后的 Markdown |
| [markdown-preview.nvim](https://github.com/iamcco/markdown-preview.nvim) | 在 Vim 或 Neovim 里写源码，浏览器同步预览 |
| [Typora](https://typora.io/) | 在独立桌面应用里边写边看排版 |
| **mde** | **从终端启动，在浏览器里编辑渲染后的文档或 Markdown 源码** |

## 敲完命令，多久能打字？

打开一份 64 KiB 的 Markdown 文档，从启动 `mde` 到确认第一个字符出现在正文里，浏览器已运行时首次打开用时 **779 毫秒**，再次打开 **775 毫秒**。连同浏览器一起启动用时 **844 毫秒**。

<details>
<summary>测试方法与复现命令</summary>

Linux x86_64 · Intel Xeon Gold 6133 · Chromium 160（无头模式）。每种场景各测 20 次，取中位数。

[测试脚本](scripts/bench.py) 每次启动新的 `mde --no-open --no-rex` 进程，由 Playwright 新建标签页，等正文可见后聚焦编辑区、按下 `x`，再检查正文是否以 `xNotes` 开头。计时包含页面加载、渲染和输入验证，跳过系统默认浏览器的唤起流程。

首次打开使用空缓存，再次打开沿用同一浏览器上下文和地址。包含浏览器启动的测试每次新建 Chromium 进程。测试文档含 256 个标题及带粗体、行内代码的段落。

```bash
cargo build --release --locked --target x86_64-unknown-linux-gnu
uvx --from playwright==1.66.0 playwright install chromium --only-shell
uv run scripts/bench.py target/x86_64-unknown-linux-gnu/release/mde
```

</details>

## 日常编辑

停笔 800 毫秒后自动保存，按 `Ctrl+S` 或 `⌘S` 可立即保存。输入法组词期间，保存和外部刷新都会等到选词结束。

- **与其他编辑器同步。** 在其他编辑器里保存文件，浏览器自动更新。两边都改了，`mde` 会暂停保存，让你选择保留哪一版。
- **写博客。** 展开文档属性就能改标签、日期等 YAML 字段，也可以直接编辑 YAML。只改正文时，原有 frontmatter 连同注释和字段顺序原样保留。
- **贴图和附件。** 拖入文件或粘贴截图，自动插入相对路径。文件默认放在文档旁，重名时自动加序号。
- **远程编辑。** 在 [Rex](https://www.superlogical.com/rex) 终端运行同一条命令，本地浏览器打开远端文件。退出时自动清理端口转发。
- **导出 PDF。** 直接用浏览器打印。即使正在看源码，打印的也是排版后的全文，打印结束后回到原来的位置。

## 常用命令

```bash
mde post.md --assets-dir assets     # 附件放进文档旁的 assets 目录
mde notes.md --port 8080 --no-open  # 指定端口，只打印地址
mde draft.md --keep-alive           # 关闭标签页后继续运行
```

默认监听 `127.0.0.1`，从 `4101` 到 `4199` 顺序选择首个空闲端口。全部占用时，由系统分配空闲端口。用 `--port 0` 可直接让系统分配。查看全部选项用 `mde --help`。

## Neovim

用 `<leader>M` 打开或关闭当前文档。浏览器会跟随 Neovim 光标滚动，在浏览器里输入时暂停跟随。只要缓冲区没有本地改动，浏览器保存时就会自动刷新它。

确保 `mde` 在 `PATH` 中，再用 [lazy.nvim](https://github.com/folke/lazy.nvim) 加载插件。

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

命令有 `:MdeOpen [file]`、`:MdeToggle` 和 `:MdeStop`。用 `:MdeStop!` 停止全部实例。

## 配置文件

默认读取 `~/.config/mde/config.toml`（或 `$XDG_CONFIG_HOME/mde/config.toml`），优先级：**CLI 参数 > 配置文件 > 默认值**。

```toml
# 编辑器字体与排版（示例）
font_family = '"Inter", "PingFang SC", sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"       # "left"（默认）或 "justify"（两端对齐）
# theme = "https://example.com/theme.css"  # CSS 主题：远程 URL（用 curl 下载并缓存）或本地 .css 路径
# custom_css = "~/.config/mde/custom.css"

# 附件上传目录（空字符串表示文档同级目录，也可设为 "assets" 等相对子目录）
assets_dir = ""

# 行为配置
host = "127.0.0.1"
# port = 4101  # 省略时默认从 4101–4199 顺延选用可用端口（填 0 强制随机）
open = true
rex = "auto"                 # "auto" | "on" | "off"
keep_alive = false
close_grace_ms = 500         # 关闭浏览器标签页后自动退出的宽限时间（毫秒）
```

## 从源码构建

构建需要 Rust 和 Bun。

```bash
git clone https://github.com/ivanusong/markdown-edit-cli.git
cd markdown-edit-cli
cargo build --release
mkdir -p ~/.local/bin
cp target/release/mde ~/.local/bin/mde
```

## License

[MIT](LICENSE)
