if vim.g.loaded_wed then
  return
end
vim.g.loaded_wed = true

vim.api.nvim_create_user_command("WedOpen", function(opts)
  local file = opts.args ~= "" and opts.args or nil
  require("wed").open(file)
end, {
  nargs = "?",
  complete = "file",
  desc = "Open current (or given) file in wed",
})

vim.api.nvim_create_user_command("WedStop", function(opts)
  if opts.bang then
    require("wed").stop_all()
  else
    require("wed").stop()
  end
end, {
  bang = true,
  desc = "Stop wed for current buffer (use :WedStop! to stop all)",
})

vim.api.nvim_create_user_command("WedToggle", function()
  require("wed").toggle()
end, {
  desc = "Toggle wed for current buffer",
})
