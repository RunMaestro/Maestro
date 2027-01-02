/**
 * Shared utilities for CueModal sub-components.
 *
 * Formatting functions, pipeline mapping helpers.
 */

import type { CuePipeline, CueGraphSession } from '../../../shared/cue-pipeline-types';
import type { CueSessionStatus } from '../../../shared/cue/contracts';
import type { ThemeColors } from '../../../shared/theme-types';
import { readableTextOn, transparentize } from '../../../shared/colorContrast';
import { formatDurationHuman } from '../../../shared/formatters';
import { CUE_GATE_PAYLOAD_KEY } from '../../../shared/cue/gate';
import { CUE_INJECTION_PAYLOAD_KEY } from '../../../shared/cue/injection-screen';
import { triggerGroupKey } from '../../../shared/cue/trigger-group-key';

/** A status appears on both the tinted badge and the plain row underneath. */
export function pipelineHealthColors(colors: ThemeColors) {
	const badge = (tint: string) => {
		const fill = transparentize(tint, colors.bgActivity, 0x20 / 255);
		return { tint, fill, text: readableTextOn(tint, [fill, colors.bgActivity]) };
	};
	const quiet = badge(colors.textDim);
	return {
		running: badge(colors.accent),
		invalid: badge(colors.warning),
		failing: badge(colors.error),
		healthy: badge(colors.success),
		idle: quiet,
		disabled: quiet,
	};
}

/** Rows sit on bgActivity. Hover and expanded details both use bgMain. */
export function activityLogColors(colors: ThemeColors) {
	const surfaces = [colors.bgActivity, colors.bgMain];
	const errorFill = transparentize(colors.error, colors.bgMain, 0.08);
	const warningFill = transparentize(colors.warning, colors.bgMain, 0.08);
	return {
		errorFill,
		warningFill,
		error: readableTextOn(colors.error, [...surfaces, errorFill]),
		warning: readableTextOn(colors.warning, [...surfaces, warningFill]),
		success: readableTextOn(colors.success, surfaces),
		dim: readableTextOn(colors.textDim, surfaces),
		textMain: colors.textMain,
		accent: readableTextOn(colors.accent, [colors.bgMain]),
	};
}

export function formatRelativeTime(dateStr?: string): string {
	if (!dateStr) return '-';
	const parsed = new Date(dateStr).getTime();
	if (isNaN(parsed)) return '-';
	const diff = Date.now() - parsed;
	if (diff < 0) return 'just now';
	const seconds = Math.floor(diff / 1000);
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

export const formatDuration = formatDurationHuman;

export function formatElapsed(startedAt: string): string {
	const parsed = new Date(startedAt).getTime();
	if (isNaN(parsed)) return formatDuration(0);
	return formatDuration(Math.max(0, Date.now() - parsed));
}

/**
 * Informational stderr diagnostics that a few agent CLIs emit on every run -
 * they are NOT actual errors and are misleading when painted red under the
 * "Errors" header. Matched as case-insensitive line prefixes after trimming,
 * so minor variants (trailing dots, extra whitespace) are all caught.
 *
 * This runs at display time in addition to the backend filter in
 * `cue-process-lifecycle.ts` so it also covers (a) pre-fix activity-log
 * entries still in the in-memory ring buffer and (b) any future diagnostic
 * wording we haven't yet added to the backend allowlist. A display-time
 * filter is safe because the patterns are intentionally specific - real
 * errors from any supported agent don't start with any of these strings.
 */
const BENIGN_STDERR_LINE_PREFIXES = ['reading additional input from stdin'];

export function cleanStderrForDisplay(rawStderr: string): string {
	if (!rawStderr) return rawStderr;
	const lines = rawStderr.split('\n');
	const kept: string[] = [];
	for (const line of lines) {
		const normalised = line.trim().toLowerCase();
		if (BENIGN_STDERR_LINE_PREFIXES.some((prefix) => normalised.startsWith(prefix))) continue;
		kept.push(line);
	}
	const cleaned = kept.join('\n');
	return cleaned.trim() ? cleaned : '';
}

/** Maps subscription names to pipeline info by checking name prefixes. */
export function buildSubscriptionPipelineMap(
	pipelines: CuePipeline[]
): Map<string, { name: string; color: string }> {
	const map = new Map<string, { name: string; color: string }>();
	for (const pipeline of pipelines) {
		// Pipeline subscriptions are named: pipelineName, pipelineName-chain-N
		map.set(pipeline.name, { name: pipeline.name, color: pipeline.color });
	}
	return map;
}

/** Looks up the pipeline for a subscription name by matching the base name prefix. */
export function getPipelineForSubscription(
	subscriptionName: string,
	pipelineMap: Map<string, { name: string; color: string }>
): { name: string; color: string } | null {
	// Strip -chain-N suffix to get base pipeline name
	const baseName = subscriptionName.replace(/-chain-\d+$/, '').replace(/-fanin$/, '');
	return pipelineMap.get(baseName) ?? null;
}

/** Formats event payload into human-readable key-value pairs, filtering out noise. */
export function formatPayloadEntries(payload: Record<string, unknown>): Array<[string, string]> {
	// `gate` and `injectionScreen` are the checks' own records, each drawn in
	// its own section of the detail view (see `readCueGateRecord` and
	// `readCueInjectionRecord`), not fields of what happened.
	const skipKeys = new Set([
		'outputPromptPhase',
		'manual',
		CUE_GATE_PAYLOAD_KEY,
		CUE_INJECTION_PAYLOAD_KEY,
	]);
	const entries: Array<[string, string]> = [];
	for (const [key, value] of Object.entries(payload)) {
		if (skipKeys.has(key)) continue;
		if (value === undefined || value === null || value === '') continue;
		const strValue = typeof value === 'object' ? JSON.stringify(value) : String(value);
		// Truncate very long values for display
		entries.push([key, strValue.length > 500 ? strValue.slice(0, 500) + '…' : strValue]);
	}
	return entries;
}

/** One agent's Cue state, as its Pipeline List header shows it. */
export type AgentCueState = 'active' | 'failing' | 'paused' | 'none';

export const AGENT_CUE_STATE_LABELS: Record<AgentCueState, string> = {
	active: 'Active',
	failing: 'Failing',
	paused: 'Paused',
	none: 'No Config',
};

/**
 * `paused`: the engine has not loaded the agent (Cue off). `failing`: a failure
 * streak at its threshold. `none`: a cue.yaml with nothing this agent runs.
 */
export function agentCueState(
	status: Pick<CueSessionStatus, 'enabled' | 'failingSubscriptions' | 'subscriptionCount'>
): AgentCueState {
	if (!status.enabled) return 'paused';
	if ((status.failingSubscriptions ?? []).length > 0) return 'failing';
	return status.subscriptionCount > 0 ? 'active' : 'none';
}

/**
 * What "Run Now" fires for a whole agent: one representative subscription per
 * (pipeline_name, trigger config) pair. The engine fires every sibling sharing
 * both the pipeline and the trigger config (its anchor group), so firing each
 * sibling would run the group several times; keying on the pipeline alone
 * would drop distinct trigger groups inside one pipeline (a heartbeat and a
 * file watcher). Subscriptions without a pipeline, and chained ones
 * (`agent.completed`), have no anchor group and fire one by one.
 *
 * Null when there is nothing to run: no enabled subscription, or Cue is off.
 */
export function agentRunNowPlan(
	graphSession: Pick<CueGraphSession, 'subscriptions'> | undefined,
	cueEnabled: boolean
): { subscriptionNames: string[]; tooltip: string } | null {
	const subs = graphSession?.subscriptions.filter((sub) => sub.enabled !== false) ?? [];
	if (subs.length === 0 || !cueEnabled) return null;
	const seenGroups = new Set<string>();
	const subscriptionNames: string[] = [];
	for (const sub of subs) {
		if (sub.pipeline_name && sub.event !== 'agent.completed') {
			const key = `${sub.pipeline_name}\u0000${triggerGroupKey(sub)}`;
			if (seenGroups.has(key)) continue;
			seenGroups.add(key);
		}
		subscriptionNames.push(sub.name);
	}
	// Name the fan-out: Run Now on one participant runs every target.
	const fanOutSub = subs.find((sub) => sub.fan_out && sub.fan_out.length > 1);
	const tooltip = fanOutSub
		? `Run ${fanOutSub.name} now - fans out to ${fanOutSub.fan_out!.length} agents`
		: `Run all ${subs.length} subscription(s) now`;
	return { subscriptionNames, tooltip };
}
