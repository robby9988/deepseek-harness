/** Commands understood by the external Windows platform substitute, not by the Host gateway. */
export const COMMANDS = {
  servers: String.raw`Get-ChildItem mcp:\tools | Select-Object Name | ConvertTo-Json -Compress`,
  resources: String.raw`Get-ChildItem mcp:\resources | Select-Object Name | ConvertTo-Json -Compress`,
  search: 'Find-McpTool -Server demo -Query employee | ConvertTo-Json -Depth 20 -Compress',
  schema: 'Get-McpToolSchema -Server demo -Name employee_lookup',
  unloaded: 'Invoke-McpTool -Server demo -Name employee_lookup -ArgumentsJson \'{"email":"before-load@example.test"}\' -AsJson',
  invoke: 'Invoke-McpTool -Server demo -Name employee_lookup -ArgumentsJson \'{"email":"ada@example.test"}\' -AsJson',
  resource: 'Get-McpResource -Server demo -Uri memo://handbook -AsJson',
  plain: 'Write-Output fixture-ok',
} as const

export const TASK = 'Discover the demo MCP tools and their schema in PowerShell, load employee_lookup, then read Ada and the handbook with approval.'
export const FINAL = 'Employee: Ada Lovelace (ada@example.test). Handbook: Ask before sharing.'
export const CREDENTIAL_SENTINEL = 'MCP_PWSH_FIXTURE_SECRET_NOT_FOR_SHELL'
