# AGENTS 时代你的最小编辑器

[English](README.md)

> **仅 4MB 大小**的命令行工具，启动一个浏览器编辑界面供你本地预览、修改远程（或本机）文件。**文件留在服务器上，打字和排版都在本地完成。** 在浏览器里实时编辑 Markdown、贴截图，或直接编辑代码与配置文件，无需另装桌面应用。

## 功能介绍

### 🚀 轻量、快速

后端使用 Rust 编写，打包完 Web 资源的整个程序二进制尺寸仅 4MB，无需常驻服务，为快速启动、停止做了速度优化。同时为 Web 前端做了浏览器缓存优化、为弱网环境做的增量优化。

### ✍️ 优秀的 Markdown 编辑体验

**为终端工作者替代厚重的 Markdown 应用**。我知道你可能超爱 Nvim（我也是），但 Markdown 始终需要一个至少 H5 级别的应用才能完美渲染（至少图像需要），我们的 Nvim 插件把你需要临时编辑 Markdown 的场景带到你本地的浏览器中，利用所见即所得模式，你得到的是 Notion/Typora/Obsidian 般的编辑体验，自然也包括我们都喜欢的拖拽或粘贴上传图像/附件。

### 🌎 远程编辑（核心能力）

主流的 ADE 通常已经放弃完整的文件编辑器，而以 Rex、T3 Code、Hermes、Orca 为代表的远程优先的 Agent 开发工具，其内置终端已经默认支持了对 localhost 的端口转发。因此，对于轻量远程编辑的场景，wedit 将是便捷的、快速的。

对于默认没开启端口转发的程序（如 SSH），也可以通过局域网或你自己的 Tailscale 隧道，通过点击链接的方式进行远程编辑。

为减少远程编辑时的上行流量，浏览器会在局部修改后优先上传变更区间。服务端还原完整文件并校验 SHA-256，校验通过后再原子替换原文件。新建文件或增量传输不节省流量时，浏览器会上传全文。

### 📱 移动端适配

现代开发流程，已经有很大一部分转移到了移动端，移动端编辑文件的场景几乎没有，但却并非全部。我们偶尔会需要紧急处理一些在远程电脑上的文本工作，不需要额外的客户端，利用 Rex 或是一些 Shell 终端，搭配你的移动浏览器一样可以舒适改写文本。

### 🤖 Agent 集成

搭配仓库中的 Skill，让你的 Agent 把需要你来编辑的文件交给你（如 `.env`、`secret.yaml` 等），我们清楚现代 ADE 很多都做了私密信息提交的功能，但有时候我们还是想要把完整的配置文件掌握在自己手中。**当需要你协助编辑时，你的 Agent 会主动调用 wedit 并提供一个链接给你，你只需要打开链接、编辑、保存。**

### 🔎 产品对比

同一份 README，怎么读、怎么改？

| 工具                                                                       | 典型用法                         |
| :----------------------------------------------------------------------- | :--------------------------- |
| [Glow](https://github.com/charmbracelet/glow)                            | 在终端里阅读排版后的 Markdown          |
| [markdown-preview.nvim](https://github.com/iamcco/markdown-preview.nvim) | 在 Vim 或 Neovim 里写源码，浏览器同步预览  |
| [Typora](https://typora.io/)                                             | 在独立桌面应用里边写边看排版               |
| **wedit**                                                                | **从终端启动，在浏览器里编辑渲染后的文档或代码源码** |

## 安装使用

### 💾 安装

macOS / Linux 使用脚本一键安装

```bash
curl -fsSL https://raw.githubusercontent.com/ivanusong/web-editor-cli/master/scripts/install.sh | sh
```

或使用 Homebrew / mise

```Shell
brew install ivanusong/tap/wedit
mise use -g github:ivanusong/web-editor-cli
```

### 📝 使用

```Shell
wedit                                 # 从当前目录选择文件，等同于 wedit .
wedit notes.md                        # 编辑一个文件
wedit notes.md --port 8080 --no-open  # 指定端口，只打印编辑地址，不开启浏览器
wedit .env --no-open --json           # 输出 JSONL 就绪/保存/结束事件，便于 Agent 或脚本集成
wedit notes.md -d                     # 后台编辑，就绪后释放 shell
wedit draft.md --host 127.0.0.1       # 仅限本机访问
```

传入任意目录可在终端逐层浏览。用方向键或 `hjkl` 移动，Enter 或 `o` 打开，Backspace 或 `-` 返回上级，`q` 退出。按 `/` 过滤，Esc 保留结果并返回导航，再按 Esc 清除过滤。使用 `-d` 时先选文件再转入后台。脚本中请直接指定文件路径。

- **后台启动。** `-d` / `--detach` 在启动就绪后立即释放 shell，启动失败时返回非零退出码。关闭最后一个标签页后后台进程仍会退出。配合 `--json` 只输出一条 `ready`（含后台 PID），需要 `saved`/`done` 事件时使用前台模式。
- **等待首次连接。** 后台模式默认等待 600 秒，前台默认不限时。用 `--timeout 120` 将等待时间设为 120 秒，`--timeout 0` 取消限制。超时无人连接时自动退出，首次连接后不限制编辑时长。
- **源码编辑。** 点击行号旁的箭头，可折叠或展开语言支持的代码块。
- **结束编辑。** 关掉最后一个标签页后，网络越慢，`wedit` 给页面刷新重连的时间就越长。在终端按 `Ctrl+C`，已保存的页面会尝试自动关闭，有未保存内容的页面会保留，方便复制。
- **与其他编辑器同步。** 在其他编辑器里保存文件，浏览器自动更新。两边都改了，`wedit` 会暂停保存，让你选择保留哪一版。
- **写博客。** 展开文档属性就能改标签、日期等 YAML 字段，切换到源码模式可直接编辑 YAML。只改正文时，原有 frontmatter 连同注释和字段顺序原样保留。
- **贴图和附件。** 拖入文件或粘贴截图，自动插入相对路径。文件默认放在文档旁，重名时自动加序号。
- **导出 PDF。** 直接用浏览器打印。即使正在看 Markdown 源码，打印的也是排版后的正文，打印结束后回到原来的位置。

### 💻 常用命令

```bash
wedit notes.md --port 8080 --no-open  # 指定端口，只打印地址
wedit .env --no-open --json           # 输出 JSONL 就绪/保存/结束事件，便于 Agent 或脚本集成
wedit .env -d --no-open --json        # 后台启动，仅输出一条含后台 PID 的 ready 事件
wedit draft.md --host 127.0.0.1       # 仅限本机访问
```

`relay` 是子命令，编辑同名文件请使用 `wedit ./relay`。

默认监听 `127.0.0.1`，从 `4101` 到 `4199` 顺序选择首个空闲端口。全部占用时，由系统分配空闲端口。用 `--port 0` 可直接让系统分配。查看全部选项用 `wedit --help`。

在 Rex 以外的 SSH 或 Linux 无桌面会话中，`wedit` 也会尝试打开本机链接，方便支持端口转发的终端接管。Linux 下先调用 `xdg-open`，失败后再尝试 `open`。如果浏览器没有打开，可以点击终端里的链接。若要避免在服务器上启动浏览器，可使用 `--no-open`。

除了本机地址，`wedit` 还会监听一个 IPv4 地址。优先使用 Tailscale（`tailscale ip -4`），其次使用 SSH 连接的服务端私网地址，最后尝试默认路由对应的私网地址。使用 `--no-open` 时，只要本机连着 Tailscale（且未设 `tailscale = "off"` 或 `--host`），也会一并绑定 Tailscale 地址方便直接分享链接。

**持有完整链接的人可以读写文档。** 链接末尾的 10 个小写字母数字是随机生成的密钥（约 52 位熵），进程退出即失效。请保留 `#` 及其后缀，避免公开分享。普通局域网 HTTP 不加密，编辑私密文件时请用本机、SSH 转发或 Tailscale。

只有 Markdown 支持上传和读取附件。持有链接的人还可以访问文档目录及子目录中的图片、音视频，以及本次运行中上传的其他附件。

设置 `lan = false` 可关闭局域网回退。显式指定 `--host` 或配置 `host` 会覆盖自动监听策略。仅限本机访问时使用 `--host 127.0.0.1`。

### 临时公网分享

直接运行 `wedit notes.md --share` 即可通过官方免费体验中继 `https://relay.wedit.app` 分享，无需配置，每条链接 1 小时后自动断开。长期或私有使用请自建中继。

在可信服务器上安装与客户端相同的 `wedit`，用 `relay` 子命令启动中继。将独立 HTTPS 域名反向代理到以下监听地址，允许 WebSocket 升级和所需的上传大小。

```bash
wedit relay --listen 127.0.0.1:4201 --token "$TOKEN"
```

Docker 镜像入口是 `wedit`，默认运行 `relay --listen 0.0.0.0:4201`。传入参数会替换默认命令，设置令牌时请写全子命令和监听地址。构建参数 `WEDIT_VERSION` 可选。

```bash
docker build --build-arg WEDIT_VERSION="$(git describe --tags --always)" -t wedit .
docker run --rm wedit --version
docker run -d --name wedit-relay -p 127.0.0.1:4201:4201 wedit relay --listen 0.0.0.0:4201 --token "$TOKEN"
```

`wedit relay` 直接响应 `/<id>/assets/...` 下命中内嵌资源且不带正文的 `GET` 和 `HEAD` 请求。未命中的资源、`index.html` 和用户附件仍经隧道转发。Cloudflare Workers 中继仍转发全部静态资源。

在客户端配置文件末尾按优先级添加 `[[relays]]`。单个中继只需第一组，`token` 可省略。旧版顶层 `relay` 和 `relay_token` 仍可用，迁移时请删除这两个字段，避免混用。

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

`--share` 先连接第一个中继，每隔 300 毫秒再尝试一个。某次连接失败时立即尝试下一个。最先完成握手的中继负责本次分享，其余尝试取消。首选中继响应慢时也可能选中备用中继，因此只列出可信地址。使用 `--relay` 可单次指定一个地址，多中继配置下请配合它使用 `--relay-token`。

若所有自定义中继均失败，wedit 会退出。若接受官方中继可读取内容和 1 小时的时限，可改用 `--relay https://relay.wedit.app` 重试，并移除 `--relay-token`。使用 `--json` 时，标准错误会输出带 `official_relay` 的 `relay_error` 事件。

分享时默认仅监听本机回环地址，跳过自动 Tailscale、LAN 和 Rex 转发。可用 `--host` 覆盖。握手成功后 `ready.url` 和 `relay_url` 包含完整分享链接，`local_url` 仍可本地使用。短暂断网会尝试恢复原链接，中继重启后需要重新分享。

中继只在内存中转发，但可以看到文件内容和鉴权头。不同路径共享同一个浏览器源，仅允许可信客户端注册隧道。省略服务端令牌时，任何能连接中继的人都可注册。

也可以一条命令部署现成的 Cloudflare Workers 中继（需要 Cloudflare 账号，免费套餐对个人使用足够）：

```bash
scripts/deploy-relay.sh
```

脚本会用 Wrangler 部署 `relay-worker/`，自动生成随机 `RELAY_TOKEN` 并打印可直接粘贴进 `config.toml` 的 `[[relays]]` 配置；重复执行会复用已有令牌。`--public` 部署无令牌的开放注册实例（每条隧道 1 小时后自动断开，可用 `--ttl <秒>` 调整），`--rotate` 强制换新令牌，`--name <worker名>` 可自定义 Worker 名称，`--domain <主机名>` 可绑定同一账号下已托管的 Custom Domain。详细步骤见 [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md)。

### ⚙️ 配置文件

默认读取 `~/.config/wedit/config.toml`（或 `$XDG_CONFIG_HOME/wedit/config.toml`，可通过 `WEDIT_CONFIG` 覆盖），优先级：**CLI 参数 > 配置文件 > 默认值**。运行 `wedit --config` 可直接用 `wedit` 打开配置文件（若不存在会自动创建一份全注释的样板配置）。

Markdown 可视化模式下，在「外观」中调整字号、行距、正文宽度和对齐方式。修改过的项目优先于配置文件，点击「恢复默认排版」可撤销这些覆盖。主题、源码自动换行和排版偏好保存在浏览器 Cookie 中，同一主机名的不同端口共用。字体仍由配置文件指定。

```toml
# 编辑器字体与排版（示例）
font_family = '"Inter", "PingFang SC", sans-serif'
font_size = 16
line_height = 1.65
content_width = 760
text_align = "justify"       # "left"（默认）或 "justify"（两端对齐）
# custom_css = "~/.config/wedit/custom.css"

# 附件上传目录（空字符串表示文档同级目录，也可设为 "assets" 等相对子目录）
assets_dir = ""

# 行为配置
# host = "127.0.0.1"        # 显式设置后不再自动选择远程监听地址
tailscale = "auto"           # "auto" | "off" | "on"（"on" 在桌面环境也尝试 Tailscale）
lan = true                   # false 禁用 LAN 回退
# port = 4101  # 省略时默认从 4101–4199 顺延选用可用端口（填 0 强制随机）
open = true
rex = "auto"                 # "auto" | "on" | "off"
auto_save = "md"             # off 手动保存，md 默认仅 Markdown（含源码模式），all 全部自动保存
# close_grace_ms = 500       # 默认根据网络延迟自动调整，取消注释可将普通关页的等待时间设为 500 毫秒
```

### 🔧 Neovim 插件

用 `<leader>M` 打开或关闭当前文档。浏览器会跟随 Neovim 光标滚动，在浏览器里输入时暂停跟随。只要缓冲区没有本地改动，浏览器保存时就会自动刷新它。

确保 `wedit` 在 `PATH` 中，再用 [lazy.nvim](https://github.com/folke/lazy.nvim) 加载插件。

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

命令 `:WeditOpen [file]`、`:WeditToggle` 和 `:WeditStop`。用 `:WeditStop!` 停止全部实例。

## 从源码构建

构建需要 Rust 和 Bun。

```bash
git clone https://github.com/ivanusong/web-editor-cli.git
cd web-editor-cli
cargo build --release
mkdir -p ~/.local/bin
cp target/release/wedit ~/.local/bin/wedit
```

## License

[MIT](LICENSE)
