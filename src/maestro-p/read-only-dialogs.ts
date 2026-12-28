// Refuse, instead of ask, when a read-only TUI turn needs permission.
//
// `claude -p` in plan mode refuses a tool call that would need approval and the
// model carries on. The TUI shows a permission dialog instead, which nobody can
// see: the turn sat on it until a watchdog failed it. claude runs a
// `PermissionRequest` hook exactly where it would draw that dialog, so this one
// denies and the model gets the refusal as the tool's result.
//
// Calls that need no approval never reach the hook: reads and searches in the
// project, the user's own allow rules, and plan mode's own plan file.

import { readFileSync } from 'fs';
import { resolve } from 'path';
import { skipsPermissionPrompts } from './open-tool-calls';

/**
 * Every tool except the two whose dialog IS the turn's result. maestro-p ends
 * the turn on those itself (plan-mode.ts, ask-user-question.ts).
 */
const REFUSED_TOOLS_MATCHER = '^(?!(ExitPlanMode|AskUserQuestion)$)';

/** No apostrophes: the hook command below wraps this text in single quotes. */
const REFUSAL_MESSAGE =
	'This turn is read-only and nobody can approve this call. Continue without it.';

/**
 * The hook's shell command. A single-quoted `echo` prints the same text in a
 * POSIX shell and in PowerShell, whichever claude runs hooks with. An exit code
 * cannot replace the JSON: claude still shows the dialog after exit 2.
 */
export const REFUSE_PERMISSION_HOOK_COMMAND = `echo '${JSON.stringify({
	hookSpecificOutput: {
		hookEventName: 'PermissionRequest',
		decision: { behavior: 'deny', message: REFUSAL_MESSAGE },
	},
})}'`;

function isPlanMode(args: readonly string[]): boolean {
	return args.some(
		(arg, i) =>
			arg === '--permission-mode=plan' || (arg === '--permission-mode' && args[i + 1] === 'plan')
	);
}

/** Parse a `--settings` value, which claude takes as inline JSON or a file path. */
function readSettings(value: string, cwd: string): Record<string, unknown> | null {
	try {
		const text = value.trim().startsWith('{') ? value : readFileSync(resolve(cwd, value), 'utf-8');
		const parsed: unknown = JSON.parse(text);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		// Unreadable settings are claude's to report, so the caller passes them on as they are.
		return null;
	}
}

function addRefusalHook(settings: Record<string, unknown>): string {
	const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
	const existing = Array.isArray(hooks.PermissionRequest) ? hooks.PermissionRequest : [];
	const refusal = {
		matcher: REFUSED_TOOLS_MATCHER,
		hooks: [{ type: 'command', command: REFUSE_PERMISSION_HOOK_COMMAND }],
	};
	return JSON.stringify({
		...settings,
		hooks: { ...hooks, PermissionRequest: [...existing, refusal] },
	});
}

/**
 * Return `args` with the refusal hook in `--settings`, for a plan-mode turn.
 * Any other turn is returned unchanged. claude reads one `--settings`, so the
 * hook is merged into the caller's when there is one.
 */
export function withReadOnlyRefusals(args: readonly string[], cwd: string): string[] {
	const result = [...args];
	if (!isPlanMode(result) || skipsPermissionPrompts(result)) return result;

	const at = result.findIndex((arg) => arg === '--settings' || arg.startsWith('--settings='));
	if (at === -1) return [...result, '--settings', addRefusalHook({})];

	const inline = result[at].startsWith('--settings=');
	const value = inline ? result[at].slice('--settings='.length) : result[at + 1];
	const settings = value === undefined ? null : readSettings(value, cwd);
	if (!settings) return result;
	if (inline) result[at] = `--settings=${addRefusalHook(settings)}`;
	else result[at + 1] = addRefusalHook(settings);
	return result;
}
