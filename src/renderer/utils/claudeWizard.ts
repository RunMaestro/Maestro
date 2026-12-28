/**
 * Claude Code flags shared by both wizard interviews (onboarding and inline).
 *
 * The interview reads the project and must not change it, so the shell and
 * file-writing tools are denied. A deny rule also covers subagents and wins over
 * the user's allow rules and over bypass mode, which is how maestro-p runs the
 * TUI; `--allowedTools` only approves tools and blocks nothing.
 *
 * The interview also runs in plan mode (see wizardInterview.ts). These stay on
 * top of it because plan mode only asks before a file write: a user's own hook
 * can approve that, and with hooks turned off the TUI waits on a dialog nobody
 * can see. A denied tool is refused at once.
 *
 * One flag per tool, because PowerShell splits a comma-separated list.
 */
export const CLAUDE_WIZARD_INTERVIEW_ARGS: readonly string[] = [
	'--disallowedTools=Bash',
	'--disallowedTools=PowerShell',
	'--disallowedTools=Monitor',
	'--disallowedTools=Write',
	'--disallowedTools=Edit',
	'--disallowedTools=NotebookEdit',
];
