/**
 * Quote-aware rewrite of raw `{{CUE_*}}` shell template placeholders to POSIX
 * environment variable expansions.
 */

const RAW_SHELL_TEMPLATE_REGEX = /\{\{\s*(CUE_[A-Z0-9_]+)\s*\}\}/g;
const SHELL_WORD_BREAK = /[ \t\n;&|()<>]/;
const SHELL_IDENT_CHAR = /[A-Za-z0-9_]/;

/**
 * Quote-aware rewrite of raw `{{CUE_*}}` shell template placeholders to POSIX
 * environment variable expansions, matching `src/shared/shellTemplateVariables.ts`:
 * - unquoted: `"$CUE_VAR"`
 * - inside double quotes: `$CUE_VAR` (or `${CUE_VAR}` before identifier chars)
 * - inside single quotes: `'"$CUE_VAR"'` (close single quote, expand in double quotes, reopen)
 * - inside ANSI-C `$'...'` quotes: `'"$CUE_VAR"$'`
 * - inside `#` comments: left untouched
 */
export function rewriteShellTemplateVarsToEnv(shell: string): string {
	type QuoteMode = 'plain' | 'single' | 'double' | 'ansi' | 'comment';
	const state: { mode: QuoteMode; prev: string; escaped: boolean; pos: number } = {
		mode: 'plain',
		prev: '\n',
		escaped: false,
		pos: 0,
	};
	let out = '';

	const advanceTo = (end: number) => {
		while (state.pos < end) {
			const ch = shell[state.pos++];
			if (state.mode === 'single') {
				if (ch === "'") state.mode = 'plain';
				state.prev = ch;
				continue;
			}
			if (state.mode === 'comment') {
				if (ch === '\n') state.mode = 'plain';
				state.prev = ch;
				continue;
			}
			if (state.mode === 'ansi') {
				if (state.escaped) state.escaped = false;
				else if (ch === '\\') state.escaped = true;
				else if (ch === "'") state.mode = 'plain';
				state.prev = ch;
				continue;
			}
			if (state.mode === 'double') {
				if (state.escaped) {
					state.escaped = false;
					state.prev = 'a';
					continue;
				}
				if (ch === '\\') state.escaped = true;
				else if (ch === '"') state.mode = 'plain';
				state.prev = ch;
				continue;
			}
			if (state.escaped) {
				state.escaped = false;
				state.prev = 'a';
				continue;
			}
			if (ch === '\\') state.escaped = true;
			else if (ch === "'") state.mode = state.prev === '$' ? 'ansi' : 'single';
			else if (ch === '"') state.mode = 'double';
			else if (ch === '#' && SHELL_WORD_BREAK.test(state.prev)) state.mode = 'comment';
			state.prev = ch;
		}
	};

	const regex = new RegExp(RAW_SHELL_TEMPLATE_REGEX.source, 'g');
	let lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(shell)) !== null) {
		const start = match.index;
		const end = start + match[0].length;
		const varName = match[1];
		advanceTo(start);
		out += shell.slice(lastIndex, start);

		const wasEscaped = state.escaped;
		state.escaped = false;
		const lead = wasEscaped ? '\\' : '';
		const nextChar = shell[end] ?? '';
		const envRef = SHELL_IDENT_CHAR.test(nextChar) ? `\${${varName}}` : `$${varName}`;

		if (state.mode === 'comment') {
			out += match[0];
		} else if (state.mode === 'plain') {
			out += `${lead}"$${varName}"`;
			state.prev = 'a';
		} else if (state.mode === 'double') {
			out += `${lead}${envRef}`;
			state.prev = 'a';
		} else if (state.mode === 'single') {
			out += `'"$${varName}"'`;
			state.prev = 'a';
		} else {
			out += `${lead}'"$${varName}"$'`;
			state.prev = 'a';
		}

		state.pos = end;
		lastIndex = end;
	}

	out += shell.slice(lastIndex);
	return out;
}
