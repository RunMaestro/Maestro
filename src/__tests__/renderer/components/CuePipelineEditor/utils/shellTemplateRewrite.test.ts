import { describe, it, expect } from 'vitest';
import { rewriteShellTemplateVarsToEnv } from '../../../../../renderer/components/CuePipelineEditor/utils/shellTemplateRewrite';

describe('rewriteShellTemplateVarsToEnv', () => {
	it('preserves unquoted, double-quoted, single-quoted, ANSI-C, and comment shell contexts', () => {
		// Unquoted -> wrapped in double quotes
		expect(rewriteShellTemplateVarsToEnv('npm run lint -- {{CUE_FILE_PATH}}')).toBe(
			'npm run lint -- "$CUE_FILE_PATH"'
		);
		// Inside single quotes -> closes single quote, expands in double quotes, reopens single quote
		expect(rewriteShellTemplateVarsToEnv("echo 'file {{CUE_FILE_PATH}}'")).toBe(
			`echo 'file '"$CUE_FILE_PATH"''`
		);
		// Inside double quotes -> expands without inserting nested quotes that cause word splitting
		expect(rewriteShellTemplateVarsToEnv('echo "file {{CUE_FILE_PATH}}"')).toBe(
			'echo "file $CUE_FILE_PATH"'
		);
		// Inside double quotes before an identifier char -> uses braces to avoid variable name collision
		expect(rewriteShellTemplateVarsToEnv('echo "{{CUE_FILE_PATH}}_backup"')).toBe(
			'echo "${CUE_FILE_PATH}_backup"'
		);
		// Escaped quotes inside double quotes do not exit double-quote mode
		expect(rewriteShellTemplateVarsToEnv('echo "say \\"hi\\" {{CUE_FILE_PATH}}"')).toBe(
			'echo "say \\"hi\\" $CUE_FILE_PATH"'
		);
		// ANSI-C quoting $'...'
		expect(rewriteShellTemplateVarsToEnv("printf $'line\\n{{CUE_FILE_PATH}}'")).toBe(
			`printf $'line\\n'"$CUE_FILE_PATH"$''`
		);
		// Comments are left untouched
		expect(rewriteShellTemplateVarsToEnv('echo ok # {{CUE_FILE_PATH}}')).toBe(
			'echo ok # {{CUE_FILE_PATH}}'
		);
	});

	it('rewrites unquoted heredoc bodies to bare $NAME and refuses quoted heredocs and arithmetic', () => {
		expect(rewriteShellTemplateVarsToEnv('cat <<EOF\n{{CUE_FILE_PATH}}\nEOF')).toBe(
			'cat <<EOF\n$CUE_FILE_PATH\nEOF'
		);
		expect(rewriteShellTemplateVarsToEnv("cat <<'EOF'\n{{CUE_FILE_PATH}}\nEOF")).toBeNull();
		expect(rewriteShellTemplateVarsToEnv('echo $(({{CUE_FILE_PATH}} + 1))')).toBeNull();
	});

	it('keeps a placeholder inside a quoted command substitution as one argument', () => {
		expect(rewriteShellTemplateVarsToEnv(`printf '%s\\n' "$(printf '' "{{CUE_FILE_PATH}}")"`)).toBe(
			`printf '%s\\n' "$(printf '' "$CUE_FILE_PATH")"`
		);
	});
});
