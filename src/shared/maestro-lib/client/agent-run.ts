/**
 * An agent run: one unattended turn of a host's agent, asked for by another machine and answered to
 * it alone. A hosted agent's Cue prompt, group chat turn, or plugin turn runs this way, on the host
 * that owns the agent, while the asking machine keeps the record (Cue activity, the group chat, the
 * wizard's conversation).
 *
 * It travels as a `cross_agent_ask` with `agentRun`, beside `sideQuestion`, and is not a consult:
 * the prompt goes as it is, the turn has the permission the asker names, it opens no tab, and it
 * writes no transcript, History entry, or usage row on the host.
 *
 * Only a host that names the `agent-run` capability is asked. An older one would drop the field and
 * answer a read-only consult instead.
 *
 * Pure.
 */

import { ENV_VAR_NAME_PATTERN } from '../../dotEnv';
import type { QuerySource } from '../../querySource';
import type { UsageStats } from '../../types';

export type AgentRunPermissionMode = 'full' | 'standard' | 'readonly';

const PERMISSION_MODES: readonly AgentRunPermissionMode[] = ['full', 'standard', 'readonly'];

/** How a shell run's command starts. */
export interface AgentRunShell {
	/** The directory on the host. Absent: the agent's own. */
	cwd?: string;
	/** Variables on top of the host's own environment. */
	env?: Record<string, string>;
	/**
	 * Run it as a goal run's verify command of the agent: the host uses its own runner, with the
	 * agent's directory and environment as the host has them, and `cwd` and `env` do not apply.
	 * Asked only of a host with the `goal-verify` capability.
	 */
	goalVerify?: true;
}

/** How a shell run ended. Each stream is capped by the host (`BoundedRingBuffer`). */
export interface ShellRunResult {
	/** Null when a signal ended it. */
	exitCode: number | null;
	stdout: string;
	stderr: string;
	/** The host stopped it at the run's timeout; the streams hold what it printed until then. */
	timedOut?: true;
}

/** What an agent run asks for beyond its prompt. The run is named by the ask's `askerKey`. */
export interface AgentRunRequest {
	permissionMode: AgentRunPermissionMode;
	/** Who asked for the turn (`MAESTRO_QUERY_SOURCE` on the host's process). Default `auto`. */
	querySource?: QuerySource;
	/** Continue this provider session of the agent. Absent: a fresh session. */
	resumeSessionId?: string;
	/** Absent: the agent's own model and effort on the host. */
	model?: string;
	effort?: string;
	/**
	 * Images that go with the prompt, as data URLs, bounded by the host (`admitTurnImages()`). Asked
	 * only of a host with the `agent-run-images` capability: an older one would drop them unsaid.
	 */
	images?: string[];
	/**
	 * Run the prompt as a shell command (`bash -c`) instead of as a turn of the agent: a hosted
	 * agent's Cue shell command. Asked only of a host with the `shell-command` capability: an older
	 * one would drop it and give the command to the agent as a prompt.
	 */
	shell?: AgentRunShell;
	/**
	 * Only wait for the run this key already names: it never starts one. How an asker whose link
	 * dropped gets the answer without the prompt running twice.
	 */
	attach?: boolean;
}

/** The bounds a run's `timeoutMs` is held to: the longest is Cue's own ceiling (480 minutes). */
export const MIN_AGENT_RUN_TIMEOUT_MS = 10_000;
export const MAX_AGENT_RUN_TIMEOUT_MS = 480 * 60_000;

/** What starts the last part of an agent run's asker key, which no tab id of an asker does. */
const AGENT_RUN_KEY_PREFIX = 'agent-run.';

/** The `tabId` an agent run puts in its asker key (`buildRemoteAskerKey()`): one per run. */
export function agentRunAskerTabId(runId: string): string {
	return `${AGENT_RUN_KEY_PREFIX}${runId}`;
}

/** Whether an asker key names an agent run, so a cancel of it stops that run and not a consult. */
export function isAgentRunAskerKey(askerKey: string): boolean {
	return askerKey.slice(askerKey.lastIndexOf('/') + 1).startsWith(AGENT_RUN_KEY_PREFIX);
}

/** A shell command keeps a limit under `MIN_AGENT_RUN_TIMEOUT_MS`: no provider has to start first. */
export function clampAgentRunTimeout(timeoutMs: number | undefined, isShell = false): number {
	return Math.min(
		Math.max(timeoutMs ?? MAX_AGENT_RUN_TIMEOUT_MS, isShell ? 1 : MIN_AGENT_RUN_TIMEOUT_MS),
		MAX_AGENT_RUN_TIMEOUT_MS
	);
}

const text = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim() ? value.trim() : undefined;

/**
 * Read a shell command's variables off the wire. Null when they are not a record of text. A name no
 * shell takes is left out, as the SSH command line leaves it out.
 */
export function parseWireShellEnv(value: unknown): Record<string, string> | null {
	if (value === undefined) return {};
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const entries = Object.entries(value);
	if (!entries.every(([, held]) => typeof held === 'string')) return null;
	return Object.fromEntries(entries.filter(([name]) => ENV_VAR_NAME_PATTERN.test(name)));
}

/** Read a run's `shell` off the wire. Null when it cannot be read. */
function parseWireShell(value: unknown): AgentRunShell | null | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const env = parseWireShellEnv(raw.env);
	if (!env || (raw.cwd !== undefined && typeof raw.cwd !== 'string')) return null;
	const cwd = text(raw.cwd);
	return {
		...(cwd ? { cwd } : {}),
		env,
		...(raw.goalVerify === true ? { goalVerify: true as const } : {}),
	};
}

/** Read how a shell run ended off the wire. Undefined when the reply has none that can be read. */
export function parseWireShellResult(value: unknown): ShellRunResult | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const { exitCode, stdout, stderr, timedOut } = value as Record<string, unknown>;
	if (exitCode !== null && typeof exitCode !== 'number') return undefined;
	if (typeof stdout !== 'string' || typeof stderr !== 'string') return undefined;
	return { exitCode, stdout, stderr, ...(timedOut === true ? { timedOut } : {}) };
}

/**
 * Read an ask's `agentRun` off the wire. Undefined when the message has none. A present one that
 * cannot be read is an error, never dropped: without it the ask would run as a consult.
 */
export function parseWireAgentRun(
	value: unknown
): { ok: true; request: AgentRunRequest } | { ok: false; error: string } | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'object' || Array.isArray(value)) {
		return { ok: false, error: 'agentRun must be an object.' };
	}
	const raw = value as Record<string, unknown>;
	const permissionMode = PERMISSION_MODES.find((mode) => mode === raw.permissionMode);
	if (!permissionMode) {
		return { ok: false, error: `agentRun.permissionMode must be ${PERMISSION_MODES.join(', ')}.` };
	}
	const resumeSessionId = text(raw.resumeSessionId);
	const model = text(raw.model);
	const effort = text(raw.effort);
	const images: unknown = raw.images ?? [];
	if (!Array.isArray(images) || !images.every((image) => typeof image === 'string')) {
		return { ok: false, error: 'agentRun.images must be a list of data URLs.' };
	}
	const shell = parseWireShell(raw.shell);
	if (shell === null) {
		return { ok: false, error: 'agentRun.shell must name a cwd and text variables.' };
	}
	return {
		ok: true,
		request: {
			permissionMode,
			...(raw.querySource === 'cue' || raw.querySource === 'auto'
				? { querySource: raw.querySource }
				: {}),
			...(resumeSessionId ? { resumeSessionId } : {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			...(images.length > 0 ? { images } : {}),
			...(shell ? { shell } : {}),
			...(raw.attach === true ? { attach: true } : {}),
		},
	};
}

const COUNTS = [
	'inputTokens',
	'outputTokens',
	'cacheReadInputTokens',
	'cacheCreationInputTokens',
	'totalCostUsd',
	'contextWindow',
] as const;

/** Read a run's usage off the wire. Undefined unless every count is a number. */
export function parseWireRunUsage(value: unknown): UsageStats | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const raw = value as Record<string, unknown>;
	const complete = COUNTS.every((key) => typeof raw[key] === 'number' && Number.isFinite(raw[key]));
	return complete ? (raw as unknown as UsageStats) : undefined;
}
