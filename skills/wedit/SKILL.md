---
name: wedit
description: Give the user a temporary browser link to edit a local or remote file (such as `.env`, config files, or Markdown) directly on disk, so secrets or long edits never have to go through chat.
---

# wedit

`wedit` starts a temporary web editor for a single UTF-8 file and exits automatically when the user closes the browser tab.

## Usage for Agents

Start `wedit` as a background command with `--no-open --json`:

```bash
wedit .env --no-open --json
```

It emits JSONL events on `stdout`:

- On startup (`ready`):
  ```json
  {"event":"ready","pid":12345,"file":"/abs/path/.env","url":"http://100.64.0.1:4101/#Abcd123_","local_url":"http://127.0.0.1:4101/#Abcd123_","network_url":"http://100.64.0.1:4101/#Abcd123_"}
  ```
  Send `url` to the user (it prefers Tailscale/LAN when available, otherwise `local_url`). Keep the complete link, including the `#...` suffix.

- On save (`saved`):
  ```json
  {"event":"saved","file":"/abs/path/.env","version":"0123456789abcdef","bytes":128,"mtime_ms":1700000000000,"manual":true}
  ```

- On exit (`done`):
  ```json
  {"event":"done","file":"/abs/path/.env","saved":true,"reason":"saved"}
  ```
  `reason` is `"saved"` (user saved and exited via the top-right close button), `"closed"` (user closed the tab or exited without saving), or `"signal"` (terminated by `SIGINT`/`SIGTERM`, e.g. `kill <pid>` to gracefully stop the session).

## Useful Flags

- `-p, --port <PORT>`: listen on a specific port (`0` for OS-assigned free port; default scans `4101-4199`).
- `--host 127.0.0.1`: restrict access to localhost only (disables automatic Tailscale/LAN binding).
- `WEDIT_CONFIG=/path/to/config.toml`: override the default config file path.

## Notes

- Target file does not need to exist beforehand; saving in the browser creates it (and its parent directory).
- If `wedit` is not installed, it can be installed via `brew install ivanusong/tap/wedit` or `mise use -g github:ivanusong/web-editor-cli`.
