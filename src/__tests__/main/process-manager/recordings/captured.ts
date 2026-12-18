/**
 * Captured turn recordings - real provider output, not hand-authored.
 *
 * Each JSON file in `captured/` is one real turn from a real binary: every
 * stdout chunk exactly as it arrived (same bytes, same boundaries), the stderr,
 * and the `close` event's code and signal. They sit beside the synthetic
 * recordings in fixtures.ts so the same two harnesses (desktop chat and the
 * CLI) replay both: the synthetic ones pin each edge case on purpose, these
 * prove the pipeline agrees with what providers actually write today.
 *
 * Three turns per provider, the three a user produces most: a normal turn, a
 * resumed turn (the second question in the same conversation), and a turn
 * stopped while a tool was running. Stopped turns are captured twice, once
 * per stop signal, because the two surfaces stop differently and the
 * providers answer each differently:
 *
 * - The desktop Stop button sends SIGINT (ProcessManager.interrupt). Claude
 *   Code answers it by writing an error result and exiting 0; OpenCode dies
 *   on the signal with no exit code.
 * - A CLI stop sends SIGTERM (linkAbortSignal in agent-spawner.ts). Claude
 *   Code exits 143 without a result; OpenCode again dies on the signal.
 * - Antigravity answers both signals the same way: it ends the running
 *   command, writes a result with `status: "ERROR"` and `error: "interrupted"`,
 *   prints `error: interrupted` to stderr and exits 1.
 * - Codex (`codex exec --json`) also answers both signals the same way: it
 *   ends its own shell tool and exits 1 without a terminal event (no
 *   turn.completed or turn.failed), so a stopped turn reports no usage.
 *
 * Captured on macOS, 2026-09-28, Claude Code 2.1.282 and OpenCode 1.18.23, on
 * Linux, 2026-12-07, Antigravity CLI (agy) 1.5.25, and on macOS, 2026-12-09,
 * Codex CLI 0.175.0, with the args Maestro passes (see `command` in each file;
 * the Codex turns name their model with `-m`). New captures are
 * made with `scripts/record-provider-turn.mjs`, which does the trimming below
 * and refuses to write a file that still names the capturing machine. To keep the
 * capturing machine out of the repo, the Claude init event is trimmed: `cwd`
 * reads `/project`, MCP servers, skills and plugins are emptied, MCP tools and
 * plugin slash commands are dropped, and the local memory, scratchpad and
 * socket paths are removed. The parser reads none of those except
 * `slash_commands`, which keeps Claude Code's own commands. Em and en dashes
 * in provider text are replaced with hyphens (repo rule). Nothing else was
 * edited.
 */

import type { TurnRecording } from './fixtures';

import claudeCodeNormal from './captured/claude-code-normal.json';
import claudeCodeResumed from './captured/claude-code-resumed.json';
import claudeCodeStoppedSigint from './captured/claude-code-stopped-sigint.json';
import claudeCodeStoppedSigterm from './captured/claude-code-stopped-sigterm.json';
import opencodeNormal from './captured/opencode-normal.json';
import opencodeResumed from './captured/opencode-resumed.json';
import opencodeStoppedSigint from './captured/opencode-stopped-sigint.json';
import opencodeStoppedSigterm from './captured/opencode-stopped-sigterm.json';
import antigravityNormal from './captured/antigravity-normal.json';
import antigravityResumed from './captured/antigravity-resumed.json';
import antigravityStoppedSigint from './captured/antigravity-stopped-sigint.json';
import antigravityStoppedSigterm from './captured/antigravity-stopped-sigterm.json';
import codexNormal from './captured/codex-normal.json';
import codexResumed from './captured/codex-resumed.json';
import codexStoppedSigint from './captured/codex-stopped-sigint.json';
import codexStoppedSigterm from './captured/codex-stopped-sigterm.json';

interface CapturedTurn {
	provider: string;
	chunks: string[];
	stderr: string;
	close: { code: number | null; signal: string | null };
}

/** The session id of each provider's normal turn, which its resumed turn continues. */
export const CAPTURED_CLAUDE_CODE_SESSION_ID = '45d40dd0-9d71-4dce-ac14-9e613684200b';
export const CAPTURED_OPENCODE_SESSION_ID = 'ses_f16769d8cffe7rc1MP406tiARM';
export const CAPTURED_ANTIGRAVITY_CONVERSATION_ID = '1bc4606c-eed8-403e-89aa-f814dc4c9a07';
export const CAPTURED_CODEX_THREAD_ID = '01a25b67-5d7f-7b63-ab2d-6015becb0124';

/**
 * Every provider with an output parser. A capture of any of them, made with
 * `scripts/record-provider-turn.mjs`, registers below with `fromCapture` and
 * replaces that provider's documented-format turn in documented.ts.
 */
const REPLAYABLE_PROVIDERS: readonly TurnRecording['toolType'][] = [
	'claude-code',
	'opencode',
	'codex',
	'copilot-cli',
	'factory-droid',
	'grok',
	'omp',
	'pi',
	'qwen3-coder',
	'antigravity',
];

function isReplayable(provider: string): provider is TurnRecording['toolType'] {
	return (REPLAYABLE_PROVIDERS as readonly string[]).includes(provider);
}

function fromCapture(
	name: string,
	description: string,
	capture: CapturedTurn,
	options: { interrupted?: boolean; agentSessionIdBeforeStart?: string } = {}
): TurnRecording {
	if (!isReplayable(capture.provider)) {
		throw new Error(`${name}: no replay support for provider ${capture.provider}`);
	}
	return {
		name,
		description,
		toolType: capture.provider,
		chunks: capture.chunks,
		exitCode: capture.close.code,
		exitSignal: capture.close.signal as NodeJS.Signals | null,
		stderrBuffer: capture.stderr || undefined,
		...options,
	};
}

export const CAPTURED_RECORDINGS: Record<string, TurnRecording> = {
	'captured-claude-code-normal': fromCapture(
		'captured-claude-code-normal',
		'Real Claude Code turn: SessionStart hooks, init, one assistant message, a rate-limit event, a post-turn summary, a success result. Exit 0.',
		claudeCodeNormal
	),
	'captured-claude-code-resumed': fromCapture(
		'captured-claude-code-resumed',
		'Real Claude Code turn spawned with --resume against the normal turn. The provider keeps the same session id, and the answer depends on the earlier turn.',
		claudeCodeResumed,
		{ agentSessionIdBeforeStart: CAPTURED_CLAUDE_CODE_SESSION_ID }
	),
	'captured-claude-code-stopped-sigint': fromCapture(
		'captured-claude-code-stopped-sigint',
		'Real Claude Code turn stopped with SIGINT (the desktop Stop button) while its Bash tool ran. Claude writes a rejected tool result, an interrupt notice and an error_during_execution result, then exits 0.',
		claudeCodeStoppedSigint,
		{ interrupted: true }
	),
	'captured-claude-code-stopped-sigterm': fromCapture(
		'captured-claude-code-stopped-sigterm',
		'Real Claude Code turn stopped with SIGTERM (a CLI stop) while its Bash tool ran. The tool is killed (exit 137), no result is written, and Claude exits 143.',
		claudeCodeStoppedSigterm,
		{ interrupted: true }
	),
	'captured-opencode-normal': fromCapture(
		'captured-opencode-normal',
		'Real OpenCode turn: step_start, one text part, step_finish with token counts. Exit 0.',
		opencodeNormal
	),
	'captured-opencode-resumed': fromCapture(
		'captured-opencode-resumed',
		'Real OpenCode turn spawned with --session against the normal turn. All three events arrive in one chunk, and the session id is unchanged.',
		opencodeResumed,
		{ agentSessionIdBeforeStart: CAPTURED_OPENCODE_SESSION_ID }
	),
	'captured-opencode-stopped-sigint': fromCapture(
		'captured-opencode-stopped-sigint',
		'Real OpenCode turn stopped with SIGINT (the desktop Stop button) while its bash tool ran. Only step_start was written; OpenCode dies on the signal (code null).',
		opencodeStoppedSigint,
		{ interrupted: true }
	),
	'captured-opencode-stopped-sigterm': fromCapture(
		'captured-opencode-stopped-sigterm',
		'Real OpenCode turn stopped with SIGTERM (a CLI stop) while its bash tool ran. A step_start and one text part were written; OpenCode dies on the signal (code null).',
		opencodeStoppedSigterm,
		{ interrupted: true }
	),
	'captured-antigravity-normal': fromCapture(
		'captured-antigravity-normal',
		'Real Antigravity turn: init (with the conversation id at the top level), a user_input step, the answer as agent_response text deltas, a SUCCESS result. Exit 0.',
		antigravityNormal
	),
	'captured-antigravity-resumed': fromCapture(
		'captured-antigravity-resumed',
		'Real Antigravity turn spawned with --conversation against the normal turn. The conversation id is unchanged, and the result usage is the whole conversation (num_turns 2) while the agent_response step counts this turn alone.',
		antigravityResumed,
		{ agentSessionIdBeforeStart: CAPTURED_ANTIGRAVITY_CONVERSATION_ID }
	),
	'captured-antigravity-stopped-sigint': fromCapture(
		'captured-antigravity-stopped-sigint',
		'Real Antigravity turn stopped with SIGINT (the desktop Stop button) while run_command ran. agy ends its own tool, writes an ERROR result with error "interrupted", prints "error: interrupted" to stderr and exits 1.',
		antigravityStoppedSigint,
		{ interrupted: true }
	),
	'captured-antigravity-stopped-sigterm': fromCapture(
		'captured-antigravity-stopped-sigterm',
		'Real Antigravity turn stopped with SIGTERM (a CLI stop) while run_command ran. agy answers SIGTERM exactly as it answers SIGINT: an ERROR result with error "interrupted", "error: interrupted" on stderr, exit 1.',
		antigravityStoppedSigterm,
		{ interrupted: true }
	),
	'captured-codex-normal': fromCapture(
		'captured-codex-normal',
		'Real Codex `exec --json` turn: thread.started, turn.started, one agent_message item, turn.completed with usage. Exit 0.',
		codexNormal
	),
	'captured-codex-resumed': fromCapture(
		'captured-codex-resumed',
		"Real Codex turn spawned with `exec resume` against the normal turn. The thread id is unchanged, and turn.completed.usage is the THREAD total: input 33435 is the first turn's 16702 plus this turn's 16733, as Codex's own token log for the thread shows.",
		codexResumed,
		{ agentSessionIdBeforeStart: CAPTURED_CODEX_THREAD_ID }
	),
	'captured-codex-stopped-sigint': fromCapture(
		'captured-codex-stopped-sigint',
		'Real Codex turn stopped with SIGINT (the desktop Stop button) while its shell tool ran `sleep 41`, after a short agent_message. Codex ends the tool, writes neither turn.completed nor turn.failed, and exits 1.',
		codexStoppedSigint,
		{ interrupted: true }
	),
	'captured-codex-stopped-sigterm': fromCapture(
		'captured-codex-stopped-sigterm',
		'Real Codex turn stopped with SIGTERM (a CLI stop) while its shell tool ran `sleep 41`. Codex answers SIGTERM as it answers SIGINT: it ends the tool, writes no terminal event and exits 1.',
		codexStoppedSigterm,
		{ interrupted: true }
	),

	// The same SIGTERM bytes with nobody pressing Stop: a shutdown, a container
	// stop, or anything else outside Maestro that kills the agent mid-turn. The
	// pair shows what the interrupted flag alone decides.
	'captured-claude-code-killed-sigterm': fromCapture(
		'captured-claude-code-killed-sigterm',
		'The captured Claude Code SIGTERM turn, but NOT stopped by the user. Exit 143 with no result must read as a crash.',
		claudeCodeStoppedSigterm
	),
	'captured-opencode-killed-sigterm': fromCapture(
		'captured-opencode-killed-sigterm',
		'The captured OpenCode SIGTERM turn, but NOT stopped by the user. OpenCode died on the signal (code null) after writing partial text.',
		opencodeStoppedSigterm
	),
	'captured-antigravity-killed-sigterm': fromCapture(
		'captured-antigravity-killed-sigterm',
		'The captured Antigravity SIGTERM turn, but NOT stopped by the user. agy wrote an interrupted ERROR result and exited 1.',
		antigravityStoppedSigterm
	),
	'captured-codex-killed-sigterm': fromCapture(
		'captured-codex-killed-sigterm',
		'The captured Codex SIGTERM turn, but NOT stopped by the user. Exit 1 with no terminal event must read as a crash.',
		codexStoppedSigterm
	),
};
