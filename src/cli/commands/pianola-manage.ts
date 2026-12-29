/**
 * What the Pianola page does with a click, from a shell and from Pianola's chat.
 *
 * Every verb goes through the running app. It derives the briefing, names what a
 * change is about, and asks the owner in a dialog when a change would let Pianola
 * see or do more.
 */

import {
	formatPianolaBriefing,
	type PianolaBriefingReport,
} from '../../shared/pianola/pianola-briefing';
import type { PianolaSupervisorSnapshot } from '../../main/ipc/handlers/pianola';
import type { PianolaSweepResult } from '../../main/pianola/pianola-driver-host';
import type { PianolaPrWatchResult } from '../../main/pianola/pianola-pr-watch';
import type { MergeReviewedResult } from '../../shared/pianola/pianola-merge-reviewed';
import { MEMORY_CLI_PROVIDER_IDS } from '../../shared/pianola/memory';
import {
	hasInvalidLocalEndpoint,
	isMemoryCliProvider,
	READER_PROBE_TIMEOUT_MS,
	type PianolaReaderSetting,
	type PianolaReaderState,
	type PianolaReaderTestResult,
} from '../../shared/pianola/reader-setting';
import { everythingSelection } from '../../shared/pianola/pianola-everything';
import { summarizePianolaEvents } from '../../shared/pianola/pianola-stats';
import {
	findInstructionPreset,
	PIANOLA_INSTRUCTION_PRESETS,
	STARTER_INSTRUCTIONS,
	type PianolaInstructions,
} from '../../shared/pianola/turn/instructions';
import type { PianolaEvent, StatsTimeRange } from '../../shared/stats-types';
import { withMaestroClient } from '../services/maestro-client';
import { exitIfMaestroNotRunning, failBare as fail } from '../services/session-command';
import { readGroups, readLiveSessions } from '../services/storage';
import type { CliJsonOption } from '../types';
import { ensurePianolaEnabled } from './pianola';

/** Longer than the minute the owner has to answer the dialog. */
const OWNER_WAIT_MS = 70_000;
/** Covers the bounded reader probe timeout plus CLI/IPC overhead so the CLI never times out early. */
const READER_TEST_WAIT_MS = READER_PROBE_TIMEOUT_MS + 15_000;
/** Owner approval window plus bounded sequential git merge and restore operations. */
const MERGE_REVIEWED_WAIT_MS = OWNER_WAIT_MS + 180_000;

async function invoke<T>(options: CliJsonOption, channel: string, ...args: unknown[]): Promise<T> {
	return invokeWithTimeout<T>(options, OWNER_WAIT_MS, channel, ...args);
}

async function invokeWithTimeout<T>(
	options: CliJsonOption,
	timeoutMs: number,
	channel: string,
	...args: unknown[]
): Promise<T> {
	try {
		const response = await withMaestroClient((client) =>
			client.sendCommand<{ ok: boolean; error?: string; result: T }>(
				{ type: 'bridge.invoke', channel, args },
				'bridge.response',
				timeoutMs
			)
		);
		if (response.ok) return response.result;
		return fail(response.error ?? 'Maestro refused this', options.json);
	} catch (error) {
		exitIfMaestroNotRunning(error, options);
		throw error;
	}
}

const report = (options: CliJsonOption, text: string, fields: Record<string, unknown>): void =>
	console.log(options.json ? JSON.stringify({ success: true, ...fields }) : text);

export async function pianolaBriefing(options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	const briefing = await invoke<PianolaBriefingReport>(options, 'pianola:get-briefing');
	console.log(options.json ? JSON.stringify(briefing) : formatPianolaBriefing(briefing));
}

interface SubjectOptions extends CliJsonOption {
	agent?: string;
	group?: string;
}

/** The agent or group an option names, by id or by its exact name. */
function subjectOf(
	options: SubjectOptions
): { subject: { agentId: string } | { groupId: string }; name: string } | null {
	if (options.agent && options.group) fail('Name an agent or a group, not both', options.json);
	const wanted = options.agent ?? options.group;
	if (!wanted) return null;
	const all: { id: string; name: string }[] = options.agent ? readLiveSessions() : readGroups();
	const lower = wanted.trim().toLowerCase();
	const found = all.filter((entry) => entry.id === wanted || entry.name.toLowerCase() === lower);
	const kind = options.agent ? 'agent' : 'group';
	if (found.length === 0) return fail(`No ${kind} is called "${wanted}"`, options.json);
	if (found.length > 1)
		return fail(`More than one ${kind} is called "${wanted}". Use its id`, options.json);
	const [{ id, name }] = found;
	return { subject: options.agent ? { agentId: id } : { groupId: id }, name };
}

/** Let Pianola keep the watched agents going, or only watch. The owner approves the first in the app. */
export async function pianolaDrive(mode: string, options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	if (mode !== 'on' && mode !== 'off') fail('Say on or off', options.json);
	await invoke<PianolaSupervisorSnapshot>(options, 'pianola:set-drive', mode === 'on');
	report(options, mode === 'on' ? 'Pianola keeps them going.' : 'Pianola only watches now.', {
		drive: mode === 'on',
	});
}

/** Show the instructions, or replace them with text or a preset the owner approves in the app. */
export async function pianolaInstructions(
	text: string | undefined,
	options: SubjectOptions & { preset?: string }
): Promise<void> {
	ensurePianolaEnabled(options.json);
	if (text !== undefined && options.preset !== undefined) {
		return fail('Pass either instruction text or --preset, not both', options.json);
	}
	let nextText = text;
	let presetId: string | undefined;
	if (options.preset !== undefined) {
		const preset = findInstructionPreset(options.preset);
		if (!preset) {
			const ids = PIANOLA_INSTRUCTION_PRESETS.map((entry) => entry.id).join(', ');
			return fail(`Unknown preset "${options.preset}". Choose one of: ${ids}`, options.json);
		}
		nextText = preset.text;
		presetId = preset.id;
	}
	const named = subjectOf(options);
	const saved =
		nextText === undefined
			? await invoke<PianolaInstructions>(options, 'pianola:get-instructions')
			: await invoke<PianolaInstructions>(
					options,
					'pianola:set-instructions',
					named?.subject ?? 'everything',
					nextText
				);
	const { subject } = named ?? { subject: null };
	const shown = !subject
		? (saved.everywhere ?? STARTER_INSTRUCTIONS)
		: 'agentId' in subject
			? (saved.agents[subject.agentId] ?? '')
			: (saved.groups[subject.groupId] ?? '');
	report(options, shown || 'None of its own. The general instructions apply.', {
		instructions: shown,
		...(presetId ? { preset: presetId } : {}),
	});
}

/** List built-in instruction presets for quick automation setup. */
export function pianolaPresets(options: CliJsonOption): void {
	ensurePianolaEnabled(options.json);
	const presets = PIANOLA_INSTRUCTION_PRESETS.map(({ id, label, summary, text }) => ({
		id,
		label,
		summary,
		text,
	}));
	if (options.json) {
		console.log(JSON.stringify({ success: true, presets }));
		return;
	}
	for (const preset of presets) {
		console.log(`${preset.id}: ${preset.label} - ${preset.summary}`);
	}
}

export async function pianolaLeaveOut(options: SubjectOptions, out: boolean): Promise<void> {
	ensurePianolaEnabled(options.json);
	const named = subjectOf(options);
	if (!named) return fail('Name it with --agent or --group', options.json);
	await invoke<PianolaSupervisorSnapshot>(options, 'pianola:leave-out', named.subject, out);
	report(options, out ? `${named.name} is left out.` : `${named.name} is watched again.`, {
		...named,
		leftOut: out,
	});
}

/** The page's one button: all of Maestro, now and later. The owner approves it in the app. */
export async function pianolaWatchAll(
	options: SubjectOptions & { onlyWatch?: boolean }
): Promise<void> {
	ensurePianolaEnabled(options.json);
	const manager = readLiveSessions().find((session) => session.isPianola);
	if (!manager) return fail('Open Pianola in Maestro once, then try again', options.json);
	const one = subjectOf(options);
	if (one) {
		// The switch in an agent's settings, by the same call.
		if (options.onlyWatch) return fail('--only-watch is about all of Maestro', options.json);
		await invoke<PianolaSupervisorSnapshot>(options, 'pianola:keep-agent', one.subject);
		return report(options, `Pianola keeps ${one.name} moving.`, { ...one });
	}
	const { migration } = await invoke<PianolaSupervisorSnapshot>(
		options,
		'pianola:supervisor-add',
		{
			kind: 'watch-scope',
			enabled: true,
			managerAgentId: manager.id,
			...(options.onlyWatch ? { onlyWatch: true } : { drive: true }),
			selection: everythingSelection(),
		},
		{ requestOwnerApproval: true }
	);
	if (!migration || ['NeedsConfiguration', 'Denied', 'Unknown'].includes(migration.status))
		return fail(migration?.reason ?? 'Not changed', options.json);
	report(
		options,
		options.onlyWatch ? 'Pianola watches all of Maestro.' : 'Pianola keeps all of Maestro moving.',
		{ scopeId: migration.scopeId }
	);
}

/** Show or health-test which model currently reads finished turns for Pianola. */
export async function pianolaReader(options: CliJsonOption & { test?: boolean }): Promise<void> {
	ensurePianolaEnabled(options.json);
	if (options.test) {
		const result = await invokeWithTimeout<PianolaReaderTestResult>(
			options,
			READER_TEST_WAIT_MS,
			'pianola:test-reader'
		);
		if (!result.ok) {
			if (options.json) {
				console.log(JSON.stringify({ success: false, ...result }));
			} else {
				console.error(`Reader test failed: ${result.error ?? 'No response from reader.'}`);
			}
			process.exitCode = 1;
			return;
		}
		report(
			options,
			`${result.readerName ?? 'Reader'} responded in ${(result.latencyMs / 1000).toFixed(1)}s.`,
			{ ...result }
		);
		return;
	}
	const reader = await invoke<PianolaReaderState>(options, 'pianola:get-reader');
	const lines = [
		`Reader: ${reader.name ?? 'none'}`,
		`Mode: ${reader.setting.mode}`,
		...(reader.setting.mode === 'custom'
			? [
					`Provider: ${reader.setting.provider}`,
					...(reader.setting.model ? [`Model: ${reader.setting.model}`] : []),
				]
			: []),
		...(reader.setting.mode === 'local'
			? [
					`Model: ${reader.setting.model}`,
					...(reader.setting.endpoint ? [`Endpoint: ${reader.setting.endpoint}`] : []),
				]
			: []),
		...(reader.problem ? [`Problem: ${reader.problem}`] : []),
	];
	report(options, lines.join('\n'), { reader });
}

const VALID_STATS_RANGES: readonly StatsTimeRange[] = ['day', 'week', 'month', 'year', 'all'];

/** Show Pianola turn automation statistics for a time range. */
export async function pianolaStats(options: CliJsonOption & { range?: string }): Promise<void> {
	ensurePianolaEnabled(options.json);
	const rawRange = (options.range ?? 'week').trim().toLowerCase() as StatsTimeRange;
	if (!VALID_STATS_RANGES.includes(rawRange)) {
		return fail(
			`Invalid range "${options.range}". Choose one of: ${VALID_STATS_RANGES.join(', ')}`,
			options.json
		);
	}
	const events = await invoke<PianolaEvent[]>(options, 'stats:get-pianola', rawRange);
	const summary = summarizePianolaEvents(events);
	const lines = [
		`Pianola stats (${rawRange}):`,
		`  Replies sent: ${summary.sent} (across ${summary.agentsAnswered} agent(s))`,
		`  Answer rate:  ${summary.answerRate}% (${summary.sent} of ${summary.needed} actionable turn(s))`,
		`  Left for you: ${summary.leftForUser} (${summary.held} held, ${summary.superseded} superseded)`,
		`  Marked done:  ${summary.done} of ${summary.turns} finished turn(s)`,
		`  Not checked:  ${summary.unavailable}`,
	];
	report(options, lines.join('\n'), { range: rawRange, summary, eventCount: events.length });
}

interface SetReaderOptions extends CliJsonOption {
	provider?: string;
	model?: string;
	endpoint?: string;
}

/** Choose which model reads finished turns for Pianola. The owner approves it in the app. */
export async function pianolaSetReader(mode: string, options: SetReaderOptions): Promise<void> {
	ensurePianolaEnabled(options.json);
	let setting: PianolaReaderSetting;
	if (mode === 'tiered' || mode === 'strong' || mode === 'small') {
		setting = { mode };
	} else if (mode === 'custom') {
		if (!options.provider || !isMemoryCliProvider(options.provider)) {
			return fail(
				`Pass --provider with one of: ${MEMORY_CLI_PROVIDER_IDS.join(', ')}`,
				options.json
			);
		}
		setting = {
			mode: 'custom',
			provider: options.provider,
			model: options.model?.trim() ?? '',
		};
	} else if (mode === 'local') {
		if (!options.model?.trim()) {
			return fail('Pass --model with the local model name', options.json);
		}
		if (hasInvalidLocalEndpoint(options.endpoint)) {
			return fail(
				'Pass a loopback http:// or https:// URL for --endpoint (127.0.0.1, localhost, or [::1])',
				options.json
			);
		}
		setting = {
			mode: 'local',
			model: options.model.trim(),
			...(options.endpoint?.trim() ? { endpoint: options.endpoint.trim() } : {}),
		};
	} else {
		return fail('Say tiered, strong, small, custom, or local', options.json);
	}
	const snap = await invoke<PianolaSupervisorSnapshot>(options, 'pianola:set-reader', setting);
	report(options, `Pianola turn reader set to ${snap.reader.name ?? mode}.`, {
		reader: snap.reader,
	});
}

/** Sweep pre-existing idle waiting chats across active driving scopes right now. */
export async function pianolaSweep(options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	const result = await invoke<PianolaSweepResult>(options, 'pianola:sweep-waiting');
	if (result.reason && result.queued === 0) {
		report(options, result.reason, { ...result });
		return;
	}
	const errorNote = result.errors?.length
		? ` (${result.errors.length} unreadable chat${result.errors.length === 1 ? '' : 's'} skipped)`
		: '';
	const text =
		result.queued === 0
			? `No waiting chats needed sweeping (${result.skipped} already tracked).${errorNote}`
			: `Queued ${result.queued} waiting chat${result.queued === 1 ? '' : 's'} for Pianola to decide.${errorNote}`;
	report(options, text, { ...result });
}

/** Inspect open pull requests and CI checks across driven local agents, optionally dispatching CI fixes. */
export async function pianolaPrStatus(options: CliJsonOption & { fix?: boolean }): Promise<void> {
	ensurePianolaEnabled(options.json);
	const result = await invoke<PianolaPrWatchResult>(options, 'pianola:pr-status', {
		fix: options.fix === true,
	});
	if (options.json) {
		console.log(JSON.stringify({ success: true, ...result }));
		return;
	}
	if (result.prs.length === 0) {
		console.log('No open pull requests found on active driven branches.');
		return;
	}
	for (const pr of result.prs) {
		const status = pr.readyToMerge
			? 'READY TO MERGE'
			: pr.checksFailed > 0
				? `FAILING (${pr.failedChecks.join(', ')})`
				: pr.checksPending > 0
					? `PENDING (${pr.checksPending})`
					: 'OPEN';
		console.log(
			`PR #${pr.number} [${status}] ${pr.agentName} (${pr.branch}) - ${pr.checksPassed} passed, ${pr.checksFailed} failed, ${pr.checksPending} pending - ${pr.url}`
		);
	}
	if (result.dispatchedFixes.length > 0) {
		console.log(
			`Dispatched CI fix prompts for ${result.dispatchedFixes.length} PR(s): ${result.dispatchedFixes.map((f) => `#${f.prNumber}`).join(', ')}`
		);
	}
}

/** Locally merge the exact reviewed commit SHA of an eligible AgentRun (owner approves in the app). */
export async function pianolaMergeReviewed(runId: string, options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	const result = await invokeWithTimeout<MergeReviewedResult>(
		options,
		MERGE_REVIEWED_WAIT_MS,
		'pianola:merge-reviewed',
		runId
	);
	if (!result.ok) {
		return fail(result.error ?? 'Reviewed merge did not complete', options.json);
	}
	const warningSuffix = result.recordingWarning ? ` Warning: ${result.recordingWarning}` : '';
	report(
		options,
		`Merged reviewed commit ${result.reviewedCommit?.slice(0, 12) ?? ''} (${result.branch}) into ${result.baseBranch} as ${result.mergeCommit?.slice(0, 12) ?? ''}. Nothing was pushed.${warningSuffix}`,
		{ ...result }
	);
}
