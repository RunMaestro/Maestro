// Wire types and the turn itself for the Claude TUI canary
// (src/main/agents/claude-tui-canary.ts), shared by the main process,
// `maestro-cli claude-canary` and `scripts/harness-rules` (cycle).

/** One finished canary turn. */
export interface ClaudeTuiCanaryResult {
	/** `claude --version` when the turn ran. */
	claudeVersion: string;
	/** Maestro's version when the turn ran; a new one re-runs the canary. */
	maestroVersion: string;
	checkedAt: number;
	durationMs: number;
	/** The CLAUDE_CONFIG_DIR the turn ran as. */
	configDir: string;
	ok: boolean;
	/** maestro-p's failure code (`startup_dialog_blocked`, `tui_exited`, ...) or `no_result`. */
	error?: string;
	exitCode: number | null;
	/** What Claude Code last showed, when maestro-p reported it. */
	screen?: string;
	/**
	 * Serial of the harness rules pack maestro-p answered dialogs with; null for
	 * the built-in rules alone. Absent when maestro-p did not report it.
	 */
	harnessRulesSerial?: number | null;
}

/** What one `check()` did: ran and produced a result, or did not run and why. */
export type ClaudeTuiCanaryRunOutcome =
	| { ran: true; result: ClaudeTuiCanaryResult }
	| { ran: false; reason: string; last?: ClaudeTuiCanaryResult };

// Same flags Maestro passes when it spawns a TUI-mode Claude agent, plus an
// extra-directory grant: the shape that broke on 2026-11-17.
export const CANARY_PROMPT = 'Reply with exactly the word ok and nothing else.';
export const CANARY_MODEL = 'haiku';

/** maestro-p's arguments for one canary turn; `extraDir` is granted with `--add-dir`. */
export function canaryTurnArgs(extraDir: string): string[] {
	return [
		'--print',
		'--verbose',
		'--output-format',
		'stream-json',
		'--dangerously-skip-permissions',
		'--add-dir',
		extraDir,
		'--model',
		CANARY_MODEL,
		'-p',
		CANARY_PROMPT,
	];
}

/** The last stream-json `result` envelope on a maestro-p turn's stdout, or null. */
export function canaryResultEnvelope(stdout: string): Record<string, unknown> | null {
	for (const line of stdout.split('\n').reverse()) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('{')) continue;
		try {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			if (parsed?.type === 'result') return parsed;
		} catch {
			// Not JSON: keep looking further up.
		}
	}
	return null;
}

/**
 * What a canary turn's stdout says: the maestro-p result envelope's verdict,
 * its error code, and the screen it attached. A run with no envelope failed
 * before maestro-p could report (a crash, a kill at the timeout).
 */
export function interpretCanaryOutput(
	stdout: string,
	exitCode: number | null
): Pick<ClaudeTuiCanaryResult, 'ok' | 'error' | 'screen' | 'exitCode' | 'harnessRulesSerial'> {
	const envelope = canaryResultEnvelope(stdout);
	if (!envelope) {
		return { ok: false, error: 'no_result', exitCode };
	}
	const failed = envelope.is_error === true || (exitCode !== null && exitCode !== 0);
	const screen = typeof envelope.last_screen === 'string' ? envelope.last_screen : undefined;
	// The harness rules pack maestro-p answered dialogs with (null: built-ins alone).
	const serial = envelope.harness_rules_serial;
	const harnessRules =
		typeof serial === 'number' || serial === null ? { harnessRulesSerial: serial } : {};
	if (!failed) return { ok: true, exitCode, ...harnessRules };
	return {
		...harnessRules,
		ok: false,
		error: typeof envelope.error === 'string' ? envelope.error : 'failed',
		exitCode,
		...(screen ? { screen } : {}),
	};
}
