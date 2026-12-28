/**
 * The top-level `key: value` fields of a frontmatter block, read the way Claude Code reads a skill
 * or subagent definition: a value is the rest of its line after the first colon, outer quotes
 * trimmed. Strict YAML refuses an unquoted `: ` inside a value (`description: Use when: X`) and
 * Claude Code does not, so every Maestro reader of those files that must agree with Claude Code
 * reads them this way. Nested blocks and empty values are skipped; the first of a repeated key wins.
 *
 * @param frontmatter - The text between the `---` fences, without the fences
 */
export function lenientFrontmatterFields(frontmatter: string): Record<string, string> {
	const fields: Record<string, string> = Object.create(null);
	for (const line of frontmatter.split(/\r?\n/)) {
		const match = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
		if (!match || match[1] in fields) continue;
		const value = match[2].trim().replace(/^["']|["']$/g, '');
		if (value) fields[match[1]] = value;
	}
	return fields;
}
