# mde · Markdown 编辑器

[English](README.md)

**终端里打开，浏览器里写，自动保存到原文件。**

```bash
brew install ivanusong/tap/mde
mde README.md
```

在排版后的文档里直接改字、插图、编辑表格，随时切回 Markdown 源码。关掉最后一个标签页，`mde` 自动退出。

一个可执行文件就包含整个编辑器。也可以从 [Releases](https://github.com/ivanusong/markdown-edit-cli/releases) 下载，解压后把 `mde` 放进 `PATH`。

## 首次加载、重复打开与长文编辑

- **第一次打开**，脚本和样式已在构建时用 gzip 压缩，减少传输量。首次切到源码模式时，才加载源码编辑器。
- **下次打开**，`mde` 从 `4101` 到 `4199` 依次选取首个空闲端口。再次使用同一地址时，浏览器可以复用缓存的脚本和样式。同时打开多份文档，各用各的端口。
- **写长文时**，可视化编辑器按需生成整篇 Markdown，避免每次按键都处理全文。停笔 800 毫秒后自动保存，也可按 `Ctrl+S` 或 `⌘S` 立即保存。输入法组词期间，保存和外部刷新都会等到选词结束。

## 日常编辑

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

默认监听 `127.0.0.1`。默认端口范围占满后，由系统分配空闲端口。用 `--port 0` 可直接让系统分配。查看全部选项用 `mde --help`。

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
