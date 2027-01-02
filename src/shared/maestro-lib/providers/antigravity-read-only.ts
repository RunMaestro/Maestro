/**
 * Session-only agy settings (`--settings`) that deny every mutating action:
 * shell commands, file writes, URL execution and MCP tools. Rule grammar is
 * `action(target)` from agy's settings schema; deny beats ask and allow in
 * every permission mode.
 */
export const ANTIGRAVITY_READ_ONLY_SETTINGS = JSON.stringify({
	permissions: { deny: ['command(*)', 'write_file(*)', 'execute_url(*)', 'mcp(*)'] },
});
