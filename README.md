# rex-markdown-edit (`mde`)

面向 Rex 远程开发场景的极简单二进制 CLI 工具：通过浏览器打开本地/远端 Markdown 文件，使用 Milkdown Crepe 实时所见即所得编辑，并自动同步写回磁盘。

## 用法

```bash
mde README.md
mde README.md --port 8080 --no-open
mde README.md --assets-dir assets --keep-alive -v
```

常用参数：

- `--config <PATH>`：指定配置文件路径（默认 `~/.config/mde/config.toml`）
- `--assets-dir <DIR>`：指定图片上传保存目录（覆盖配置中的 `assets_dir`）
- `--keep-alive`：关闭浏览器标签页后保持服务运行，不自动退出
- `-v, --verbose`：显示详细调试日志

## 配置文件

默认读取 `~/.config/mde/config.toml`（不存在时使用默认配置）：

```toml
# 编辑器字体与排版（默认 Notion 风格 + 浏览器无衬线字体）
font_family = '"Inter", "PingFang SC", sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"  # "left"（默认）或 "justify"（两端对齐）
custom_css = "~/.config/mde/custom.css"

# 图片上传目录（相对文档所在目录；默认保存在文档同级目录）
assets_dir = "assets"

# 关闭浏览器标签页后自动退出的宽限时间（毫秒，默认 500，设为 0 可立即退出）
close_grace_ms = 500
```

## 图片上传

在编辑器中拖拽、粘贴或通过工具栏按钮上传图片时，图片会直接上传至后端落盘，并在 Markdown 中写入相对路径（不会产生 `blob:` URL）：

- 默认保存在当前 Markdown 文档同级目录（如 `photo.png`）
- 可通过配置 `assets_dir` 或 `--assets-dir` 自定义子目录（如 `assets/photo.png`）

## 特性

- **单二进制**：Rust (`axum` + `include_dir`) 将前端构建产物直接内嵌，运行零依赖。
- **所见即所得 + 源码切换**：基于 `@milkdown/crepe`，支持 Typora 风格实时编辑、源码视图切换、明暗双主题。
- **图片自动落盘**：支持拖拽、粘贴与按钮上传图片到文档目录或自定义 `assets_dir`，返回相对路径。
- **双向实时同步**：编辑自动防抖保存 + `Ctrl/Cmd+S` 即时保存；外部修改文件（如 Neovim）通过 WebSocket 自动推送到浏览器。
- **Rex 远程友好**：在 Rex 终端中自动通过 `rex open` 转发并在本地打开浏览器，退出时自动清理转发端口。

## 本地开发与构建

```bash
# 构建前端
cd web && bun install && bun run build

# 构建单二进制（会自动打包 web/dist）
cargo build --release
# 产物：target/release/mde
```
