/**
 * The verification gate for Goal-Driven Auto Run.
 *
 * A goal run ends when the agent says it is done. With a verify command set,
 * that claim is checked: Maestro runs the command in the agent's directory, and
 * exit code 0 is the only result that ends the run as completed.
 *
 * Every decision about the check lives here so the desktop runner
 * (`useGoalRunner`) and the CLI runner (`goal-runner.ts`) cannot drift: when a
 * check is due, what counts as the same failure twice, what the next iteration
 * is told, and what History records. Running the command is
 * `runGoalVerifyCommand()` in `src/main/utils/goal-verify-runner.ts`.
 *
 * Pure data and text: no Electron, React, or IPC.
 */

import { formatElapsedTime } from '../formatters';
import {
	markdownFenceFor,
	processCarriageReturns,
	stripAnsiCodes,
	stripBlankLineEdges,
} from '../stringUtils';
import { isGoalPersisting } from './goalPersistence';
import type { GoalIterationRecord, GoalMarkers, GoalRunConfig, GoalVerifyResult } from './types';

/**
 * Ceiling on one check. Long enough for a slow full test suite; it exists so a
 * command that waits on input or a lock cannot hold the run forever.
 */
export const GOAL_VERIFY_TIMEOUT_MS = 30 * 60 * 1000;

/** How much of the end of the output the next prompt and History carry. */
export const GOAL_VERIFY_OUTPUT_TAIL_CHARS = 4000;

/**
 * The most progress a run with a verify command can show before a check passes.
 * 100 is reserved for a verified completion: a rejected claim must not leave
 * the bar, the stats row, or the carried-forward self-report at 100.
 */
export const GOAL_UNVERIFIED_PROGRESS_CAP = 99;

/** The template variable that carries the check into the goal prompt. */
const GOAL_VERIFICATION_PLACEHOLDER = '{{GOAL_VERIFICATION}}';

/** The shell's exit codes for "cannot execute" and "command not found". */
const SHELL_CANNOT_EXECUTE = 126;
const SHELL_COMMAND_NOT_FOUND = 127;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Why a verify command is refused, or `undefined` when it is acceptable.
 * Absent and blank are acceptable: both mean the run has no check.
 */
export function goalVerifyCommandProblem(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') return 'verifyCommand must be a string';
	if (/[\r\n]/.test(value.trim())) {
		return 'The verify command must be a single line. Chain checks with &&.';
	}
	return undefined;
}

/** The run's verify command, trimmed, or `undefined` when it has none. */
export function goalVerifyCommand(
	config: Pick<GoalRunConfig, 'verifyCommand'>
): string | undefined {
	return config.verifyCommand?.trim() || undefined;
}

/**
 * The `verifyCommand` field for a config or a wire message: present only when a
 * command is set, so a run without one is described exactly as it was before
 * the gate existed.
 */
export function goalVerifyCommandField(raw: string | undefined): { verifyCommand?: string } {
	const verifyCommand = raw?.trim();
	return verifyCommand ? { verifyCommand } : {};
}

// ---------------------------------------------------------------------------
// The claim
// ---------------------------------------------------------------------------

/** True when this iteration claims the goal is met and Maestro must check it. */
export function goalClaimNeedsCheck(
	markers: Pick<GoalMarkers, 'complete'>,
	config: Pick<GoalRunConfig, 'verifyCommand'>
): boolean {
	return markers.complete && goalVerifyCommand(config) !== undefined;
}

/** True when the check accepted the claim. */
export function goalVerifyPassed(result: GoalVerifyResult | undefined): boolean {
	return result?.status === 'passed';
}

/** The result of the run's most recent check, whichever iteration it judged. */
export function lastGoalVerification(history: GoalIterationRecord[]): GoalVerifyResult | undefined {
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i].verification) return history[i].verification;
	}
	return undefined;
}

/**
 * Hold a progress value under 100 unless the run's latest check passed. Only a
 * claim of 100 is lowered: flattening 99.1 and 99.4 would read as a stall.
 * Returns `value` unchanged for a run with no verify command.
 *
 * A run that persists goes on after a pass, so a runner applies this twice: when
 * an iteration reports, and again once that iteration's check has settled. The
 * second call lifts the cap on a pass and restores it when a later claim fails.
 */
export function capUnverifiedProgress(
	value: number,
	config: Pick<GoalRunConfig, 'verifyCommand'>,
	history: GoalIterationRecord[] = []
): number {
	if (value < 100 || !goalVerifyCommand(config)) return value;
	return goalVerifyPassed(lastGoalVerification(history)) ? value : GOAL_UNVERIFIED_PROGRESS_CAP;
}

/**
 * True when the latest check failed in the same way as the check before it.
 *
 * "In a row" means consecutive CHECKS. Iterations that report honest partial
 * progress run no check, so they neither count nor reset: if work happened in
 * between and the check still fails identically, that work did not reach the
 * cause.
 */
export function isRepeatedGoalVerifyFailure(history: GoalIterationRecord[]): boolean {
	const latest = history[history.length - 1]?.verification;
	if (!latest || goalVerifyPassed(latest)) return false;
	for (let i = history.length - 2; i >= 0; i--) {
		const previous = history[i].verification;
		if (previous) {
			return !goalVerifyPassed(previous) && previous.fingerprint === latest.fingerprint;
		}
	}
	return false;
}

// ---------------------------------------------------------------------------
// Comparing failures
// ---------------------------------------------------------------------------

/** `/tmp/run-81/src/a.test.ts` becomes `<tmp>/a.test.ts`; a bare temp name goes entirely. */
function withoutTempDir(path: string): string {
	return `<tmp>${path.match(/[\\/][^\\/]+\.[a-z]{1,4}$/)?.[0] ?? ''}`;
}

type Replacement = [RegExp, string | ((match: string) => string)];

/** Output that differs between two runs of the same failing command, wherever it is. */
const VOLATILE_PATTERNS: Replacement[] = [
	// Temp paths, up to a `:line` suffix. The directory is what changes; a file
	// name says which file failed, so it stays.
	[/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s:'"`)]+/g, withoutTempDir],
	[/[A-Za-z]:\\[^\s:'"`]*\\Temp\\[^\s:'"`)]+/gi, withoutTempDir],
	[/\((node|pid):\d+\)/gi, '($1)'],
	[/\bpid[ =:]+\d+/gi, 'pid'],
	[/\bseed[ =:]+\d+/gi, 'seed'],
	// `duration_ms 12.3` (node:test, TAP) carries its unit in the key.
	[/\bduration_ms[ =:]+\d+(?:\.\d+)?/gi, 'duration'],
	// Python's `<Foo object at 0x7f3a>`.
	[/\bat 0x[0-9a-f]+\b/gi, 'at <addr>'],
	// A logger's timestamp at the start of a line.
	[
		/^\s*\[?(?:\d{4}-\d{2}-\d{2}[T ])?\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?/,
		'<time>',
	],
];

/** Values that change between runs, unless a test is asserting on them. */
const VOLATILE_VALUES: Replacement[] = [
	// ISO timestamps, including the `10_20_30_123Z` form npm uses in log names.
	[
		/\d{4}-\d{2}-\d{2}[T ]\d{2}[:_]\d{2}(?:[:_]\d{2}(?:[._,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g,
		'<time>',
	],
	[/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?:\s?[AP]M)?\b/gi, '<time>'],
	[/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>'],
	[/\b0x[0-9a-f]+\b/gi, '<addr>'],
	[/\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/gi, '<hash>'],
	[/\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+/gi, '$1:<port>'],
];

const replaceAll = (line: string, replacements: Replacement[]): string =>
	replacements.reduce(
		(text, [pattern, to]) =>
			typeof to === 'string' ? text.replace(pattern, to) : text.replace(pattern, to),
		line
	);

/** How long something took: `12ms`, `1.02 s`, `3 minutes`. */
const DURATION =
	/\b\d+(?:\.\d+)?\s?(?:ns|[µu]s|ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi;

/**
 * A line that compares values. A duration, address or timestamp in it is the
 * failure itself: "expected 100ms, got 200ms" after "got 500ms" is progress.
 */
const ASSERTION_LINE =
	/\b(?:assert\w*|expect\w*|received|actual|got|want(?:ed)?|to be|than|at (?:most|least)|exceed\w*|limit|budget|threshold)\b|[<>]=?\s*\d/i;

/** A line of the expected/received diff that assertion libraries print. */
const DIFF_LINE = /^\s*[+-]\s/;

/** A failed test's own title line. Its duration is run time, whatever its name says. */
const FAILED_TITLE_LINE = /^\s*(?:[✗✘✖✕×●]|FAIL(?:ED)?\b|--- FAIL\b|not ok\b)/;

/**
 * Lines that report a test that PASSED. They never describe the failure, and
 * several runners print them only when a test was slow, which would make the
 * same failure look new.
 */
const PASSING_LINE = /^(?:✓|✔|√|PASS\b|ok\b|--- PASS\b)|(?:\bPASSED|\.\.\. ok)$/;

/** A check's output, line by line, reduced to what identifies its failure. */
export function normalizeGoalVerifyLines(output: string): string[] {
	const lines: string[] = [];
	for (const raw of processCarriageReturns(stripAnsiCodes(output)).split('\n')) {
		let line = replaceAll(raw, VOLATILE_PATTERNS);
		const isTitle = FAILED_TITLE_LINE.test(line);
		const asserts = !isTitle && ASSERTION_LINE.test(line);
		if (!asserts && !(DIFF_LINE.test(line) && !isTitle)) line = replaceAll(line, VOLATILE_VALUES);
		if (!asserts) {
			// Jest prints its estimate on some runs and not on others.
			line = line.replace(DURATION, '<duration>').replace(/, estimated <duration>/g, '');
		}
		line = line.replace(/\s+/g, ' ').trim();
		if (line && !PASSING_LINE.test(line)) lines.push(line);
	}
	return lines;
}

/**
 * Reduce a check's output to what identifies its failure.
 *
 * Volatile values (timings, timestamps, temp paths, pids, ports, ids) become
 * placeholders, passing-test lines are dropped, and the remaining lines are
 * de-duplicated and sorted, because parallel test runners print files in a
 * different order on every run.
 *
 * Counts, names, line numbers and asserted values are kept on purpose. "3 failed"
 * after "5 failed" is progress, and calling it the same failure would stop a
 * run that is working. A false "different" only costs one more iteration, which
 * the iteration limit and stall detection still bound.
 */
export function normalizeGoalVerifyOutput(output: string): string {
	return [...new Set(normalizeGoalVerifyLines(output))].sort().join('\n');
}

/**
 * The text two failures are compared by. A timeout is identified by being a
 * timeout: where a hung command was when it was killed is chance.
 */
export function goalVerifyFailureKey(
	result: Pick<GoalVerifyResult, 'status' | 'exitCode' | 'error'>,
	output: string
): string {
	if (result.status === 'timeout') return 'timeout';
	return [
		result.status,
		String(result.exitCode),
		normalizeGoalVerifyOutput(result.error ?? ''),
		normalizeGoalVerifyOutput(output),
	].join('\n');
}

/** The end of a check's output, cut at a line break, for prompts and History. */
export function goalVerifyOutputTail(output: string): string {
	const text = stripBlankLineEdges(processCarriageReturns(stripAnsiCodes(output)));
	if (text.length <= GOAL_VERIFY_OUTPUT_TAIL_CHARS) return text;
	const tail = text.slice(-GOAL_VERIFY_OUTPUT_TAIL_CHARS);
	const firstBreak = tail.indexOf('\n');
	const whole = firstBreak === -1 ? tail : tail.slice(firstBreak + 1);
	return `[earlier output cut]\n${whole}`;
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

/** "exit 1", "timed out after 30m 0s", "could not start: ...". */
export function describeGoalVerifyOutcome(
	result: Pick<GoalVerifyResult, 'status' | 'exitCode' | 'error' | 'durationMs'>
): string {
	switch (result.status) {
		case 'passed':
			return 'exit 0';
		case 'timeout':
			return `timed out after ${formatElapsedTime(result.durationMs)}`;
		case 'spawn-error':
			return `could not run: ${result.error || 'unknown error'}`;
		case 'failed':
			return result.exitCode === null
				? result.error || 'ended without an exit code'
				: `exit ${result.exitCode}`;
	}
}

/**
 * What the pre-launch Test tells the user. A failure is the expected result: a
 * check that already passes proves nothing about the work. A command that
 * cannot run at all is neither, so it warns too.
 */
export function describeGoalVerifyTest(result: GoalVerifyResult): {
	tone: 'expected' | 'warning';
	message: string;
} {
	if (result.status === 'passed') {
		return {
			tone: 'warning',
			message: 'Already passes (exit 0), so it proves nothing about the work.',
		};
	}
	if (result.status === 'failed' && result.exitCode === SHELL_COMMAND_NOT_FOUND) {
		return { tone: 'warning', message: 'Command not found (exit 127), so it can never pass.' };
	}
	if (result.status === 'failed' && result.exitCode === SHELL_CANNOT_EXECUTE) {
		return { tone: 'warning', message: 'Cannot be executed (exit 126), so it can never pass.' };
	}
	const outcome = describeGoalVerifyOutcome(result);
	if (result.status === 'failed') {
		return { tone: 'expected', message: `Fails now (${outcome}), as expected.` };
	}
	return { tone: 'warning', message: `${outcome[0].toUpperCase()}${outcome.slice(1)}.` };
}

/** The end of the output in a fence it cannot close, or a note that it was silent. */
function outputBlock(result: GoalVerifyResult): string[] {
	if (!result.output) return ['The command printed nothing.'];
	const fence = markdownFenceFor(result.output);
	return ['End of its output:', '', fence, result.output, fence];
}

/** Inline code for a command that may itself hold backticks. */
function inlineCommand(command: string): string {
	return command.includes('`') ? `\`\` ${command} \`\`` : `\`${command}\``;
}

/** The History entry for one check. */
export function goalVerifyHistoryEntry(result: GoalVerifyResult): {
	summary: string;
	fullResponse: string;
	success: boolean;
} {
	const passed = goalVerifyPassed(result);
	const outcome = describeGoalVerifyOutcome(result);
	return {
		summary: `Verify command ${passed ? 'passed' : 'failed'} (${outcome}): ${result.command}`,
		fullResponse: [
			`**Goal Verification ${passed ? 'Passed' : 'Failed'}**`,
			'',
			`- **Command:** ${inlineCommand(result.command)}`,
			`- **Result:** ${outcome}`,
			`- **Duration:** ${formatElapsedTime(result.durationMs)}`,
			'',
			...outputBlock(result),
		].join('\n'),
		success: passed,
	};
}

/** The "Verify Command" bullet of the start and summary History entries; none without a command. */
export function goalVerifyHistoryLines(config: Pick<GoalRunConfig, 'verifyCommand'>): string[] {
	const command = goalVerifyCommand(config);
	return command ? [`- **Verify Command:** ${inlineCommand(command)}`] : [];
}

/** How the run ended when the check decided it, for the exit detail in History. */
export function describeVerifiedCompletion(result: GoalVerifyResult): string {
	return `Verified by Maestro, not self-reported: ${inlineCommand(result.command)} exited 0.`;
}

export function describeRepeatedVerifyFailure(result: GoalVerifyResult): string {
	return `The verify command failed the same way twice in a row (${describeGoalVerifyOutcome(result)}): ${inlineCommand(result.command)}.`;
}

/** Appended to another stop reason when the last claim was rejected. */
export function describeRejectedClaim(result: GoalVerifyResult): string {
	return `The agent reported the goal complete, but the verify command failed (${describeGoalVerifyOutcome(result)}).`;
}

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

/**
 * The block the goal prompt carries (`{{GOAL_VERIFICATION}}`): what the command
 * is and the rules around it, plus the failure that sent the last iteration
 * back. Starts with its own blank line and is empty without a command, so a run
 * with no check gets the same prompt, byte for byte, as before.
 *
 * While a persistence window is open at `now` neither a pass, a repeated failure
 * nor a deadlock ends the run, so the block says what each one does instead, and
 * a pass is reported too: only a run that goes on after one needs to hear it.
 */
export function formatGoalVerification(
	config: Pick<GoalRunConfig, 'verifyCommand' | 'persistUntil'>,
	history: GoalIterationRecord[],
	now: number = Date.now()
): string {
	const command = goalVerifyCommand(config);
	if (!command) return '';
	const persisting = isGoalPersisting(config, now);
	const fence = markdownFenceFor(command);
	const lines = [
		'',
		'',
		'### Verify command (enforced by Maestro)',
		'',
		'When you report the goal complete, Maestro runs this command in your working directory:',
		'',
		`${fence}sh`,
		command,
		fence,
		'',
		'- **Exit code 0 is the only result that counts as done.** Anything else rejects your claim.',
		'- Run it yourself before you claim completion.',
		'- The command is fixed for this run. You cannot change it.',
		'- **Do not weaken, skip, delete or edit the tests or scripts behind it to get a pass.** Fix the cause in the work itself.',
		persisting
			? '- If the check itself is wrong or cannot pass, say so in your synopsis and keep improving the rest. The run goes on until its window closes.'
			: '- If the check itself is wrong or cannot pass, declare a deadlock and say why.',
	];
	if (persisting) {
		lines.push(
			'- **A pass does not end this run while its persistence window is open.** When the window closes, your last claim decides how the run is recorded: completed if this command passed, not completed if it failed. Keep it passing.'
		);
	}

	const last = history[history.length - 1];
	if (last?.verification && goalVerifyPassed(last.verification)) {
		lines.push(
			'',
			'### Your last completion claim passed',
			'',
			`Iteration ${last.iteration} reported the goal complete. Maestro ran ${inlineCommand(last.verification.command)} and it passed: **${describeGoalVerifyOutcome(last.verification)}**. The run goes on, so build on that work without breaking the check.`
		);
	} else if (last?.verification) {
		lines.push(
			'',
			'### Your last completion claim was rejected',
			'',
			`Iteration ${last.iteration} reported the goal complete. Maestro ran ${inlineCommand(last.verification.command)} and it failed: **${describeGoalVerifyOutcome(last.verification)}**. The goal is not done, even if a handoff note says it is.`,
			'',
			...outputBlock(last.verification),
			'',
			persisting
				? 'Find and fix the cause before you claim completion again.'
				: 'Find and fix the cause before you claim completion again. The same failure twice in a row can stop the run.'
		);
	}
	return lines.join('\n');
}

/**
 * Make sure the prompt has a place for the block. A user can customize the goal
 * prompt, and a copy saved before the gate existed has no placeholder: the agent
 * would then never hear about the command or why its claim was rejected.
 */
export function withGoalVerificationPlaceholder(
	template: string,
	config: Pick<GoalRunConfig, 'verifyCommand'>
): string {
	// Template variables are matched case-insensitively.
	const hasPlaceholder = template.toUpperCase().includes(GOAL_VERIFICATION_PLACEHOLDER);
	if (!goalVerifyCommand(config) || hasPlaceholder) return template;
	return `${template}${GOAL_VERIFICATION_PLACEHOLDER}`;
}
