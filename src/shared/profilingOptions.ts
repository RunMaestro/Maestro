/**
 * What a performance capture is started with, shared by the start dialog, the
 * main process, and `maestro-cli profiling start`.
 *
 * Two choices travel with a capture: how long it may run (a time cap, or "until
 * the trace buffer fills") and which agent, if any, receives the saved bundle
 * for analysis. Both live with the recording in the main process, so a stop from
 * the palette, from the buffer watchdog, from the cap, or from the CLI all honor
 * them.
 */

import { agentNameMatchKey } from './emojiUtils';

/** The "Stop after" choices, in the order the dialog shows them. */
export const PROFILING_MAX_DURATION_IDS = ['30s', '1m', '2m', '5m', 'full'] as const;

export type ProfilingMaxDurationId = (typeof PROFILING_MAX_DURATION_IDS)[number];

/** Cap in ms for each choice. `full` has no time cap: only the buffer watchdog ends it. */
const MAX_DURATION_MS: Record<ProfilingMaxDurationId, number | null> = {
	'30s': 30_000,
	'1m': 60_000,
	'2m': 120_000,
	'5m': 300_000,
	full: null,
};

/** Label for each choice in the dialog's segmented control. */
export const PROFILING_MAX_DURATION_LABELS: Record<ProfilingMaxDurationId, string> = {
	'30s': '30s',
	'1m': '1m',
	'2m': '2m',
	'5m': '5m',
	full: 'Buffer full',
};

/** The first-time default. After that the dialog starts on the last choice. */
export const DEFAULT_PROFILING_MAX_DURATION: ProfilingMaxDurationId = '1m';

export function isProfilingMaxDurationId(value: unknown): value is ProfilingMaxDurationId {
	return (
		typeof value === 'string' && (PROFILING_MAX_DURATION_IDS as readonly string[]).includes(value)
	);
}

/** The cap in ms for a choice; null means "until the buffer fills". */
export function profilingMaxDurationMs(id: ProfilingMaxDurationId): number | null {
	return MAX_DURATION_MS[id];
}

/**
 * Parse a `--max` value. Accepts the choice ids, case-insensitively.
 * @returns The choice, or an error naming the accepted values.
 */
export function parseProfilingMaxDuration(
	input: string
): { id: ProfilingMaxDurationId } | { error: string } {
	const normalized = input.trim().toLowerCase();
	if (isProfilingMaxDurationId(normalized)) return { id: normalized };
	return {
		error: `Invalid --max value '${input}'. Use one of: ${PROFILING_MAX_DURATION_IDS.join(', ')}`,
	};
}

/** The agent a capture hands its bundle to. The name is kept for messages after the agent is gone. */
export interface ProfilingSendTarget {
	agentId: string;
	agentName: string;
}

/** Options a recording is started with. */
export interface ProfilingStartOptions {
	/** Time cap in ms, or null to run until the trace buffer fills. */
	maxDurationMs: number | null;
	sendTo: ProfilingSendTarget | null;
}

/**
 * Read start options off an IPC or WebSocket payload. Anything malformed is
 * dropped to "no cap, no target" rather than refused: the recording itself is
 * still worth starting.
 */
export function readProfilingStartOptions(raw: unknown): ProfilingStartOptions {
	const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	const maxDurationMs =
		typeof r.maxDurationMs === 'number' && Number.isFinite(r.maxDurationMs) && r.maxDurationMs > 0
			? r.maxDurationMs
			: null;
	const sendTo =
		r.sendTo && typeof r.sendTo === 'object' ? (r.sendTo as Record<string, unknown>) : null;
	const agentId = typeof sendTo?.agentId === 'string' ? sendTo.agentId.trim() : '';
	const agentName = typeof sendTo?.agentName === 'string' ? sendTo.agentName.trim() : '';
	return {
		maxDurationMs,
		sendTo: agentId ? { agentId, agentName: agentName || agentId } : null,
	};
}

/** The last choices made in the start dialog, persisted as the `profilingStartChoice` setting. */
export interface ProfilingStartChoice {
	maxDuration: ProfilingMaxDurationId;
	/** Whether "Send the result to an agent" was checked. */
	sendTo: boolean;
	agentId: string | null;
}

/** Read the persisted choice, dropping anything malformed. Null means the dialog was never used. */
export function parseProfilingStartChoice(raw: unknown): ProfilingStartChoice | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	return {
		maxDuration: isProfilingMaxDurationId(r.maxDuration)
			? r.maxDuration
			: DEFAULT_PROFILING_MAX_DURATION,
		sendTo: r.sendTo === true,
		agentId: typeof r.agentId === 'string' && r.agentId ? r.agentId : null,
	};
}

/** The agent name that is the first-time default target, compared by {@link agentNameMatchKey}. */
export const DEFAULT_PROFILING_TARGET_NAME = 'maestro';

/**
 * Where the start dialog opens.
 *
 * The last choice wins whenever one was made and its agent still exists, so the
 * dialog remembers. Otherwise the default target is the agent named "Maestro"
 * (emoji, whitespace, and case ignored), checked; with no such agent the box
 * starts unchecked.
 */
export function resolveProfilingStartDefaults(
	agents: ReadonlyArray<{ id: string; name: string }>,
	last: ProfilingStartChoice | null
): { maxDuration: ProfilingMaxDurationId; sendTo: boolean; agentId: string | null } {
	const maxDuration = last?.maxDuration ?? DEFAULT_PROFILING_MAX_DURATION;
	if (last?.agentId && agents.some((a) => a.id === last.agentId)) {
		return { maxDuration, sendTo: last.sendTo, agentId: last.agentId };
	}
	const maestro = agents.find((a) => agentNameMatchKey(a.name) === DEFAULT_PROFILING_TARGET_NAME);
	if (maestro) {
		// A user who turned sending off keeps it off; the target is still filled in.
		return { maxDuration, sendTo: last ? last.sendTo : true, agentId: maestro.id };
	}
	return { maxDuration, sendTo: false, agentId: null };
}

/** The prompt the receiving agent gets, naming the bundle by absolute path. */
export function buildProfileAnalysisPrompt(bundlePath: string): string {
	return (
		`Analyze this Maestro performance profile: ${bundlePath}. ` +
		`Run \`node scripts/analyze-perf-trace.mjs ${bundlePath}\` from the Maestro repo, ` +
		`attribute the main-process and renderer hot spots to code, and propose fixes.`
	);
}

/** Why the app ended a recording on its own. */
export type ProfilingAutoStopReason = 'buffer-full' | 'time-limit';

/** What became of handing a saved bundle to an agent. */
export interface ProfilingHandoffResult {
	agentId: string;
	agentName: string;
	delivered: boolean;
	/** Why it was not delivered (agent gone, no window). */
	error?: string;
}
