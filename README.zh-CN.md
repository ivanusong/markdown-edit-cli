# markdown-edit-cli (`mde`)

[English](README.md)

极简单二进制 Markdown 实时 Web 编辑器 CLI 与 Neovim 插件：通过浏览器打开本地或远端 Markdown 文件，使用 **Rust (`axum`)** + **Milkdown Crepe** 实时所见即所得与源码双模式编辑并自动同步写回磁盘，同时开箱兼容 [Rex](https://www.superlogical.com/rex) 远程转发。

## 特性

- **单二进制、运行零依赖**：Rust 通过 `include_dir!` 将前端构建产物直接内嵌。
- **中英双语**：浏览器首选语言为中文时使用简体中文，其他语言默认使用英文。
- **Notion 风格 WYSIWYG + CodeMirror 6 源码模式**：昼夜双主题、行号、Markdown 语法高亮、可切换自动换行。
- **双向实时同步**：编辑自动防抖保存 + `Ctrl/Cmd+S` 即时保存；外部修改文件（如 Neovim）通过 WebSocket 自动推送到浏览器并带冲突保护。
- **可视化 YAML Frontmatter 编辑**：文档已有 frontmatter 时展示默认折叠的 Notion 风格「文档属性」面板，支持文本/标签/日期/布尔编辑、删除撤销与一键切换带语法高亮的 YAML 原文；未编辑时字节级保留原始 frontmatter、注释与字段顺序。
- **全附件拖拽/粘贴上传**：拖入或粘贴图片写入 `![alt](path)`，其他任意附件（PDF/ZIP/DOCX 等）自动落盘去重并写入 `[name](path)`。
- **Rex 远程原生体验**：自动探测 Rex 终端（`$REX_BLOCK` / `BROWSER=rex-open`），走 `rex open` 转发并在退出时自动清理转发端口。
- **关页自动优雅退出**：最后一个浏览器标签页关闭后自动优雅退出（默认 500ms 宽限期防刷新误退），正常写入 shell history。
- **移动端原生体验**：针对触屏隐藏无用块手柄、防输入框误缩放、适配安全区与状态栏 `theme-color`。
- **打印 / 导出 PDF**：浏览器打印时自动隐藏编辑器界面并切换为浅色纸张排版；源码模式下打印会使用可视化视图并在打印后原样恢复源码状态。

## 安装

### Homebrew（macOS & Linux）

```bash
brew install ivanusong/tap/mde
```

### 下载预编译二进制（GitHub Releases）

前往 [Releases](https://github.com/ivanusong/markdown-edit-cli/releases) 下载对应平台压缩包并放到 `PATH` 中：

```bash
# 示例（Linux x86_64）
curl -fsSL https://github.com/ivanusong/markdown-edit-cli/releases/latest/download/mde-x86_64-unknown-linux-gnu.tar.gz \
  | tar -xz -C ~/.local/bin
```

### 从源码构建

需要 **Rust** 与 **Bun**：

```bash
git clone https://github.com/ivanusong/markdown-edit-cli.git
cd markdown-edit-cli
cd web && bun install --frozen-lockfile && bun run build && cd ..
cargo build --release
cp target/release/mde ~/.local/bin/mde
```

## 用法

```bash
mde README.md
mde notes.md --port 8080 --no-open
mde post.md --assets-dir assets --keep-alive -v
```

常用参数：

- `--config <PATH>`：指定配置文件路径（默认 `~/.config/mde/config.toml`）
- `--port <PORT>`：监听端口（默认从 `4101–4199` 顺延选用首个可用端口，全被占时回退到随机端口；传 `0` 强制随机端口）
- `--host <HOST>`：绑定地址（默认 `127.0.0.1`）
- `--no-open`：不自动打开浏览器，仅打印 URL
- `--rex` / `--no-rex`：强制开启或关闭 `rex open`
- `--assets-dir <DIR>`：指定上传文件保存目录（覆盖配置中的 `assets_dir`）
- `--theme <THEME>`：CSS 主题（远程 `https://...` URL 自动缓存，或本地 `.css` 路径）
- `--keep-alive`：关闭浏览器标签页后保持服务运行，不自动退出
- `-v, --verbose`：显示详细调试日志

## 配置文件

默认读取 `~/.config/mde/config.toml`（或 `$XDG_CONFIG_HOME/mde/config.toml`），优先级：**CLI 参数 > 配置文件 > 默认值**。

```toml
# 编辑器字体与排版（默认 Notion 风格 + 浏览器无衬线字体）
font_family = '"Inter", "PingFang SC", sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"       # "left"（默认）或 "justify"（两端对齐）
theme = "https://example.com/theme.css"  # CSS 主题：远程 URL（自动缓存）或本地 .css 路径
custom_css = "~/.config/mde/custom.css"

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

## Neovim 插件

本仓库同时内置了一个极简的 Neovim 插件（`lua/mde` + `plugin/mde.lua`）。先确保本机已安装 `mde`（如 `brew install ivanusong/tap/mde`），再用 [lazy.nvim](https://github.com/folke/lazy.nvim) 加载即可：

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
    -- args = {},                -- 透传给 mde 的额外参数
    -- auto_reload = true,       -- 浏览器保存后自动刷新 Neovim buffer
    -- close_on_buf_unload = true,
  },
}
```

命令：`:MdeOpen [file]`、`:MdeStop`（`:MdeStop!` 停止全部）、`:MdeToggle`。

## License

[MIT](LICENSE)
