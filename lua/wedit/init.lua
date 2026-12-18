local M = {}

local uv = vim.uv or vim.loop

local config = {
  cmd = "wedit",
  args = {},
  auto_reload = true,
  sync_cursor = true,
  close_on_buf_unload = true,
}

---@class WeditSession
---@field job_id integer
---@field file string
---@field host? string
---@field port? integer
---@field key? string
---@field stopping boolean
---@field stderr string[]
---@field fs_event any
---@field debounce_timer any
---@field cursor_timer any
---@field last_line? integer

---@type table<integer, WeditSession>
local sessions = {}
local augroup = vim.api.nvim_create_augroup("WeditNvim", { clear = true })

local function notify(msg, level)
  vim.notify("[wedit] " .. msg, level or vim.log.levels.INFO)
end

local function close_handle(handle)
  if handle and not handle:is_closing() then
    pcall(function()
      handle:stop()
    end)
    pcall(function()
      handle:close()
    end)
  end
end

local function cleanup_session(bufnr)
  local session = sessions[bufnr]
  if not session then
    return
  end
  sessions[bufnr] = nil
  close_handle(session.cursor_timer)
  close_handle(session.debounce_timer)
  close_handle(session.fs_event)
end

local function post_cursor(host, port, key, line, total_lines, text)
  local tcp = uv.new_tcp()
  if not tcp then
    return
  end
  local body = vim.json.encode({
    line = line,
    total_lines = total_lines,
    text = text,
  })
  local headers = {
    "POST /api/cursor HTTP/1.1",
    ("Host: %s:%d"):format(host, port),
  }
  if key then
    table.insert(headers, "X-Wedit-Key: " .. key)
  end
  table.insert(headers, "Content-Type: application/json")
  table.insert(headers, ("Content-Length: %d"):format(#body))
  table.insert(headers, "Connection: close")
  table.insert(headers, "")
  table.insert(headers, body)
  local req = table.concat(headers, "\r\n")

  local addr = host == "localhost" and "127.0.0.1" or host
  tcp:connect(addr, port, function(err)
    if err then
      close_handle(tcp)
      return
    end
    tcp:write(req, function()
      close_handle(tcp)
    end)
  end)
end

local function schedule_cursor_sync(bufnr)
  if not config.sync_cursor then
    return
  end
  local session = sessions[bufnr]
  if not session or not session.port or not session.host then
    return
  end
  if not session.cursor_timer then
    session.cursor_timer = uv.new_timer()
  end
  if not session.cursor_timer then
    return
  end

  session.cursor_timer:stop()
  session.cursor_timer:start(
    120,
    0,
    vim.schedule_wrap(function()
      local cur = sessions[bufnr]
      if not cur or not cur.port or not cur.host or not vim.api.nvim_buf_is_valid(bufnr) then
        return
      end
      if vim.api.nvim_get_current_buf() ~= bufnr then
        return
      end
      local line = vim.api.nvim_win_get_cursor(0)[1]
      if cur.last_line == line then
        return
      end
      cur.last_line = line
      local total_lines = vim.api.nvim_buf_line_count(bufnr)
      local text = vim.api.nvim_buf_get_lines(bufnr, line - 1, line, false)[1] or ""
      post_cursor(cur.host, cur.port, cur.key, line, total_lines, text)
    end)
  )
end

local function terminate_job(job_id)
  -- Prefer SIGTERM so `wedit` runs graceful shutdown (including `rex fwd close`).
  local ok, pid = pcall(vim.fn.jobpid, job_id)
  if ok and type(pid) == "number" and pid > 0 then
    pcall(uv.kill, pid, "sigterm")
  else
    pcall(vim.fn.jobstop, job_id)
  end
end

local function start_watcher(bufnr, file)
  if not config.auto_reload then
    return nil, nil
  end
  local dir = vim.fs.dirname(file)
  local target_name = vim.fs.basename(file)
  if not dir or dir == "" then
    return nil, nil
  end

  local fs_event = uv.new_fs_event()
  local timer = uv.new_timer()
  if not fs_event or not timer then
    close_handle(fs_event)
    close_handle(timer)
    return nil, nil
  end

  -- Watch parent dir so atomic-rename saves from external tools are also caught.
  local ok = pcall(function()
    fs_event:start(dir, {}, function(err, fname)
      if err then
        return
      end
      if fname and fname ~= target_name then
        return
      end
      timer:stop()
      timer:start(
        150,
        0,
        vim.schedule_wrap(function()
          if not vim.api.nvim_buf_is_valid(bufnr) then
            return
          end
          if vim.bo[bufnr].modified then
            return
          end
          pcall(vim.cmd, "silent! checktime " .. bufnr)
        end)
      )
    end)
  end)

  if not ok then
    close_handle(timer)
    close_handle(fs_event)
    return nil, nil
  end

  return fs_event, timer
end

---@param opts? table
function M.setup(opts)
  config = vim.tbl_deep_extend("force", config, opts or {})
end

---@param file? string
function M.open(file)
  if vim.fn.executable(config.cmd) ~= 1 then
    notify(
      ("`%s` not found on PATH. Install via: brew install ivanusong/tap/wedit"):format(config.cmd),
      vim.log.levels.ERROR
    )
    return
  end

  local bufnr = vim.api.nvim_get_current_buf()
  if sessions[bufnr] then
    notify("Already running for this buffer")
    return
  end

  local target = file
  if not target or target == "" then
    target = vim.api.nvim_buf_get_name(bufnr)
  end
  if not target or target == "" then
    notify("Current buffer has no file path. Save it first with :w <file>", vim.log.levels.WARN)
    return
  end
  target = vim.fn.fnamemodify(target, ":p")

  if config.auto_reload then
    vim.opt_local.autoread = true
  end

  local argv = { config.cmd, target }
  for _, arg in ipairs(config.args) do
    table.insert(argv, arg)
  end

  local session = {
    job_id = 0,
    file = target,
    host = nil,
    port = nil,
    key = nil,
    stopping = false,
    stderr = {},
    fs_event = nil,
    debounce_timer = nil,
    cursor_timer = nil,
    last_line = nil,
  }

  local job_id = vim.fn.jobstart(argv, {
    stdout_buffered = false,
    stderr_buffered = false,
    on_stdout = function(_, data)
      if not data or session.port then
        return
      end
      for _, line in ipairs(data) do
        local host, port, key = line:match("http://([^:/%s]+):(%d+)/?#([A-Za-z0-9_-]+)")
        if not host then
          host, port = line:match("http://([^:/%s]+):(%d+)")
        end
        if host and port then
          session.host = host
          session.port = tonumber(port)
          session.key = key and #key == 8 and key or nil
          schedule_cursor_sync(bufnr)
          break
        end
      end
    end,
    on_stderr = function(_, data)
      if not data then
        return
      end
      for _, line in ipairs(data) do
        if line ~= "" then
          table.insert(session.stderr, line)
        end
      end
    end,
    on_exit = function(_, code)
      local was_stopping = session.stopping
      local err_lines = session.stderr
      -- stop() + open() can replace the session before this old job exits.
      local is_current = sessions[bufnr] == session
      if is_current then
        cleanup_session(bufnr)
      end
      if is_current and not was_stopping and code ~= 0 then
        local detail = #err_lines > 0 and table.concat(err_lines, " | ") or ("exit code " .. code)
        notify("wedit exited unexpectedly: " .. detail, vim.log.levels.ERROR)
      end
    end,
  })

  if job_id <= 0 then
    notify("Failed to start " .. config.cmd, vim.log.levels.ERROR)
    return
  end

  session.job_id = job_id
  session.fs_event, session.debounce_timer = start_watcher(bufnr, target)
  sessions[bufnr] = session
end

---@param bufnr? integer
function M.stop(bufnr)
  bufnr = bufnr or vim.api.nvim_get_current_buf()
  local session = sessions[bufnr]
  if not session then
    return
  end
  session.stopping = true
  terminate_job(session.job_id)
  cleanup_session(bufnr)
end

function M.stop_all()
  for bufnr, session in pairs(sessions) do
    session.stopping = true
    terminate_job(session.job_id)
    cleanup_session(bufnr)
  end
end

function M.toggle()
  local bufnr = vim.api.nvim_get_current_buf()
  if sessions[bufnr] then
    M.stop(bufnr)
  else
    M.open()
  end
end

vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI" }, {
  group = augroup,
  callback = function(ev)
    if sessions[ev.buf] then
      schedule_cursor_sync(ev.buf)
    end
  end,
})

vim.api.nvim_create_autocmd("BufUnload", {
  group = augroup,
  callback = function(ev)
    if config.close_on_buf_unload and sessions[ev.buf] then
      M.stop(ev.buf)
    end
  end,
})

vim.api.nvim_create_autocmd("VimLeavePre", {
  group = augroup,
  callback = function()
    M.stop_all()
  end,
})

return M
