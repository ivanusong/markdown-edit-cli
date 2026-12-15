if vim.g.loaded_mde then
  return
end
vim.g.loaded_mde = true

vim.api.nvim_create_user_command("MdeOpen", function(opts)
  local file = opts.args ~= "" and opts.args or nil
  require("mde").open(file)
end, {
  nargs = "?",
  complete = "file",
  desc = "Open current (or given) Markdown file in mde",
})

vim.api.nvim_create_user_command("MdeStop", function(opts)
  if opts.bang then
    require("mde").stop_all()
  else
    require("mde").stop()
  end
end, {
  bang = true,
  desc = "Stop mde for current buffer (use :MdeStop! to stop all)",
})

vim.api.nvim_create_user_command("MdeToggle", function()
  require("mde").toggle()
end, {
  desc = "Toggle mde for current Markdown buffer",
})
