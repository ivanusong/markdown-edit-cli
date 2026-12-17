if vim.g.loaded_wedit then
  return
end
vim.g.loaded_wedit = true

vim.api.nvim_create_user_command("WeditOpen", function(opts)
  local file = opts.args ~= "" and opts.args or nil
  require("wedit").open(file)
end, {
  nargs = "?",
  complete = "file",
  desc = "Open current (or given) file in wedit",
})

vim.api.nvim_create_user_command("WeditStop", function(opts)
  if opts.bang then
    require("wedit").stop_all()
  else
    require("wedit").stop()
  end
end, {
  bang = true,
  desc = "Stop wedit for current buffer (use :WeditStop! to stop all)",
})

vim.api.nvim_create_user_command("WeditToggle", function()
  require("wedit").toggle()
end, {
  desc = "Toggle wedit for current buffer",
})
