import { canonicalJson } from '../../shared/canonicalJson';
/**
 * Cue Template Context Builder - builds the `templateContext.cue` object
 * from a CueEvent's payload using an enricher registry pattern.
 *
 * Each event type registers an enricher function that maps payload fields
 * to template context keys. Adding a new event type requires only adding
 * one enricher entry - no changes to the executor or engine.
 */

import type { CueEvent, CueSubscription } from './cue-types';
import type { CueEventType } from '../../shared/cue/contracts';
import type { TemplateContext } from '../../shared/templateVariables';
import { sanitizeVarName } from '../../shared/cue-pipeline-types';
import type { GitHubComment } from './cue-github-poller';
import { remoteVisiblePath, type HostMountedRemote } from '../../shared/hostVisibleProjectRoot';
import {
	alignGitHubPayloadToSusFactorBudget,
	MAX_SCORED_CHARS,
	resolveSusFactorMaxChars,
} from './cue-susfactor';

/** Keep host I/O payloads separate from paths delivered to the SSH executor. */
export function projectCueEventPaths(event: CueEvent, remote: HostMountedRemote): CueEvent {
	if (!remote.hostMountRoot || (event.type !== 'task.pending' && event.type !== 'file.changed')) {
		return event;
	}
	return {
		...event,
		payload: {
			...event.payload,
			path: remoteVisiblePath(String(event.payload.path ?? ''), remote),
			directory: remoteVisiblePath(String(event.payload.directory ?? ''), remote),
		},
	};
}

/** Render new comments without importing the SQLite-backed poller into the CLI graph. */
function formatNewCommentsForTemplate(comments: GitHubComment[]): string {
	if (comments.length === 0) return '';
	return comments.map((c) => `[@${c.author} at ${c.createdAt}]\n${c.body}`).join('\n\n---\n\n');
}

// ─── Types ───────────────────────────────────────────────────────────────────

/** Optional SusFactor alignment options for building template context. */
export interface BuildCueTemplateContextOptions {
	/** Whether SusFactor truncation alignment is active (defaults to false). */
	susfactorEnabled?: boolean;
	/** Max characters scored & injected when SusFactor is active (defaults to 20,000). */
	susfactorMaxChars?: number;
}

/** A function that extracts template context fields from an event payload. */
type CueContextEnricher = (
	event: CueEvent,
	subscription: CueSubscription,
	runId: string,
	options?: BuildCueTemplateContextOptions
) => Record<string, string>;

/** The cue sub-object of TemplateContext */
export type CueTemplateContext = NonNullable<TemplateContext['cue']>;

// ─── Enricher Registry ───────────────────────────────────────────────────────

/**
 * Registry of enricher functions keyed by event type.
 * The special key '*' runs for every event type (base fields).
 */
const enricherRegistry = new Map<CueEventType | '*', CueContextEnricher>();

/** Base enricher - runs for all event types. Populates common fields. */
enricherRegistry.set('*', (event, subscription, runId) => {
	const base: Record<string, string> = {
		eventType: event.type,
		eventTimestamp: event.timestamp,
		triggerName: subscription.name,
		runId,
		filePath: String(event.payload.path ?? ''),
		fileName: String(event.payload.filename ?? ''),
		fileDir: String(event.payload.directory ?? ''),
		fileExt: String(event.payload.extension ?? ''),
		fileChangeType: String(event.payload.changeType ?? ''),
		sourceSession: String(event.payload.sourceSession ?? ''),
		sourceOutput: String(event.payload.sourceOutput ?? ''),
		sourceStatus: String(event.payload.status ?? ''),
		sourceExitCode: String(event.payload.exitCode ?? ''),
		sourceDuration: String(event.payload.durationMs ?? ''),
		sourceTriggeredBy: String(event.payload.triggeredBy ?? ''),
		// Unified "triggering agent's session ID" - populated by the completion
		// service (sourceSessionId) for agent.completed and by the CLI handler
		// (sourceAgentId) for cli.trigger. Surfaced to users as {{CUE_FROM_AGENT}}
		// so a single variable references whichever upstream agent fired this run.
		fromAgent: String(event.payload.sourceSessionId ?? event.payload.sourceAgentId ?? ''),
	};

	// Per-source output variables (e.g. CUE_OUTPUT_AGENT_A) so users can
	// place individual upstream outputs at specific positions in their prompt.
	const perSource = event.payload.perSourceOutputs as Record<string, string> | undefined;
	if (perSource) {
		for (const [name, output] of Object.entries(perSource)) {
			base[`output_${sanitizeVarName(name)}`] = output;
		}
	}

	// Forwarded outputs from earlier in the chain (e.g. CUE_FORWARDED_AGENT_B).
	const forwarded = event.payload.forwardedOutputs as Record<string, string> | undefined;
	if (forwarded) {
		for (const [name, output] of Object.entries(forwarded)) {
			base[`forwarded_${sanitizeVarName(name)}`] = output;
		}
	}

	return base;
});

enricherRegistry.set('plugin.event', (event) => ({
	pluginId: event.pluginSource?.pluginId ?? '',
	pluginTopic: event.pluginSource?.topic ?? '',
	pluginEventId: event.pluginSource?.eventId ?? '',
	pluginMetadata: canonicalJson(event.payload.metadata ?? null),
}));

/** task.pending enricher - adds task-specific fields. */
enricherRegistry.set('task.pending', (event) => ({
	taskFile: String(event.payload.path ?? ''),
	taskFileName: String(event.payload.filename ?? ''),
	taskFileDir: String(event.payload.directory ?? ''),
	taskCount: String(event.payload.taskCount ?? '0'),
	taskList: String(event.payload.taskList ?? ''),
	taskContent: String(event.payload.content ?? ''),
}));

/**
 * autorun.completed enricher - how the Auto Run ended and what it ran. The
 * agent's name, the status and the duration also ride the base fields
 * ({{CUE_SOURCE_SESSION}}, {{CUE_SOURCE_STATUS}}, {{CUE_SOURCE_DURATION}}).
 */
enricherRegistry.set('autorun.completed', (event) => ({
	sourceAgentId: String(event.payload.sourceAgentId ?? ''),
	autoRunStatus: String(event.payload.status ?? ''),
	autoRunDocs: Array.isArray(event.payload.documents)
		? event.payload.documents.map(String).join(', ')
		: '',
	autoRunCompletedTasks: String(event.payload.completedTasks ?? '0'),
	autoRunTotalTasks: String(event.payload.totalTasks ?? '0'),
}));

/** Shared GitHub enricher for pull_request, issue, and label events. */
function buildGitHubContext(
	event: CueEvent,
	options?: BuildCueTemplateContextOptions
): Record<string, string> {
	// Defense-in-depth for F-04: when SusFactor is active, ensure injected
	// GitHub fields (`ghBody`, `ghNewComments`, `ghTitle`, `ghBranch`, `ghLabels`)
	// are aligned to the scored character budget so unscanned tail bytes can
	// never reach the agent even if the payload was not pre-trimmed.
	const payloadCap =
		typeof event.payload._susfactorMaxChars === 'number'
			? event.payload._susfactorMaxChars
			: undefined;
	const susfactorActive =
		options?.susfactorEnabled === true ||
		options?.susfactorMaxChars !== undefined ||
		payloadCap !== undefined;
	const effectivePayload = susfactorActive
		? alignGitHubPayloadToSusFactorBudget(
				event.payload,
				resolveSusFactorMaxChars(options?.susfactorMaxChars ?? payloadCap ?? MAX_SCORED_CHARS)
			).payload
		: event.payload;

	const newComments = Array.isArray(effectivePayload.new_comments)
		? (effectivePayload.new_comments as GitHubComment[])
		: [];
	return {
		ghType: String(effectivePayload.type ?? ''),
		ghNumber: String(effectivePayload.number ?? ''),
		ghTitle: String(effectivePayload.title ?? ''),
		ghAuthor: String(effectivePayload.author ?? ''),
		ghUrl: String(effectivePayload.url ?? ''),
		ghBody: String(effectivePayload.body ?? ''),
		ghLabels: String(effectivePayload.labels ?? ''),
		ghState: String(effectivePayload.state ?? ''),
		ghRepo: String(effectivePayload.repo ?? ''),
		ghBranch: String(effectivePayload.head_branch ?? ''),
		ghBaseBranch: String(effectivePayload.base_branch ?? ''),
		ghAssignees: String(effectivePayload.assignees ?? ''),
		ghMergedAt: String(effectivePayload.merged_at ?? ''),
		// Only github.label events carry these; other GitHub events leave the
		// variables empty rather than absent so prompts stay substitutable.
		ghLabel: String(effectivePayload.label ?? ''),
		ghLabelActor: String(effectivePayload.label_actor ?? ''),
		ghLabeledAt: String(effectivePayload.labeled_at ?? ''),
		ghNewComments: formatNewCommentsForTemplate(newComments),
		ghIsRetrigger: effectivePayload.is_retrigger === true ? 'true' : 'false',
		ghRetriggerCount: String(effectivePayload.retrigger_count ?? '0'),
	};
}

enricherRegistry.set('github.pull_request', (event, _sub, _runId, options) =>
	buildGitHubContext(event, options)
);
enricherRegistry.set('github.issue', (event, _sub, _runId, options) =>
	buildGitHubContext(event, options)
);
enricherRegistry.set('github.label', (event, _sub, _runId, options) =>
	buildGitHubContext(event, options)
);

/** cli.trigger enricher - adds CLI-specific fields. */
enricherRegistry.set('cli.trigger', (event) => ({
	cliPrompt: String(event.payload.cliPrompt ?? ''),
	sourceAgentId: String(event.payload.sourceAgentId ?? ''),
}));

/** time.once enricher - surfaces the originally-scheduled fire timestamp. */
enricherRegistry.set('time.once', (event) => ({
	fireAt: String(event.payload.fire_at ?? ''),
}));

/** presence.return / presence.leave enricher - when the user left and why. */
function buildPresenceContext(event: CueEvent): Record<string, string> {
	return {
		presenceReason: String(event.payload.reason ?? ''),
		awaySince: String(event.payload.away_since ?? ''),
		awayMinutes: String(event.payload.away_minutes ?? ''),
	};
}
enricherRegistry.set('presence.return', buildPresenceContext);
enricherRegistry.set('presence.leave', buildPresenceContext);

/** power.battery / power.ac enricher - the new power source and when it came. */
function buildPowerContext(event: CueEvent): Record<string, string> {
	return {
		powerSource: String(event.payload.power_source ?? ''),
		powerChangedAt: String(event.payload.changed_at ?? ''),
	};
}
enricherRegistry.set('power.battery', buildPowerContext);
enricherRegistry.set('power.ac', buildPowerContext);

/** system.wake enricher - how long the computer slept. */
enricherRegistry.set('system.wake', (event) => ({
	sleptAt: String(event.payload.slept_at ?? ''),
	sleepMinutes: String(event.payload.sleep_minutes ?? ''),
}));

/** agent.idle enricher - how long the agent has had nothing to do. */
enricherRegistry.set('agent.idle', (event) => ({
	idleSince: String(event.payload.idle_since ?? ''),
	idleMinutes: String(event.payload.idle_minutes ?? ''),
}));

/** Cap on webhook body text injected into a prompt by default. */
const MAX_WEBHOOK_BODY_CHARS = 10_000;
/** Hard upper bound for configurable `webhook_body_max_chars`. */
const MAX_CONFIGURABLE_WEBHOOK_BODY_CHARS = 100_000;

/**
 * webhook.received enricher.
 *
 * `{{CUE_WEBHOOK_BODY}}` is the parsed JSON re-serialized with indentation
 * rather than the raw body: webhook senders minify, and a single-line 8 KB
 * JSON blob is materially harder for an agent to reason about than the same
 * data pretty-printed. Non-JSON bodies fall back to the raw text.
 *
 * Respects `subscription.webhook_body_max_chars` (up to 100K) and aligns with
 * `susfactor_max_chars` when SusFactor is active so no unscanned tail reaches
 * the agent (F-04).
 */
enricherRegistry.set('webhook.received', (event, subscription, _runId, options) => {
	const body = event.payload.body;
	const rendered =
		body === null || body === undefined
			? String(event.payload.raw_body ?? '')
			: typeof body === 'string'
				? body
				: JSON.stringify(body, null, 2);
	const headers =
		event.payload.headers && typeof event.payload.headers === 'object'
			? Object.entries(event.payload.headers as Record<string, string>)
					.map(([key, value]) => `${key}: ${value}`)
					.join('\n')
			: '';

	const configuredBodyCap =
		typeof subscription.webhook_body_max_chars === 'number' &&
		Number.isFinite(subscription.webhook_body_max_chars) &&
		subscription.webhook_body_max_chars >= 1
			? Math.min(
					MAX_CONFIGURABLE_WEBHOOK_BODY_CHARS,
					Math.floor(subscription.webhook_body_max_chars)
				)
			: MAX_WEBHOOK_BODY_CHARS;

	const payloadCap =
		typeof event.payload._susfactorMaxChars === 'number' &&
		Number.isFinite(event.payload._susfactorMaxChars) &&
		event.payload._susfactorMaxChars >= 1
			? resolveSusFactorMaxChars(event.payload._susfactorMaxChars)
			: undefined;
	const liveCap =
		typeof options?.susfactorMaxChars === 'number' &&
		Number.isFinite(options.susfactorMaxChars) &&
		options.susfactorMaxChars >= 1
			? resolveSusFactorMaxChars(options.susfactorMaxChars)
			: undefined;
	const susfactorActive = options?.susfactorEnabled === true || payloadCap !== undefined;
	const scanCap =
		payloadCap !== undefined && liveCap !== undefined
			? Math.min(payloadCap, liveCap)
			: (payloadCap ?? liveCap ?? MAX_SCORED_CHARS);
	const effectiveCap = susfactorActive ? Math.min(configuredBodyCap, scanCap) : configuredBodyCap;

	return {
		webhookPath: String(event.payload.path ?? ''),
		webhookEvent: String(event.payload.webhook_event ?? ''),
		webhookDeliveryId: String(event.payload.delivery_id ?? ''),
		webhookBody:
			rendered.length > effectiveCap
				? `${rendered.slice(0, effectiveCap)}\n... (truncated)`
				: rendered,
		webhookHeaders: headers,
	};
});

// ─── Public API ──────────────────────────────────────────────────────────────

/** Cap on each CUE_* environment variable exported to shell commands (32 KB). */
export const MAX_CUE_ENV_VAR_CHARS = 32 * 1024;

/**
 * Strip NUL bytes (which make Node's `child_process.spawn` throw
 * ERR_INVALID_ARG_VALUE) and bound length to prevent E2BIG / ARG_MAX overflow.
 */
export function sanitizeCueEnvValue(value: string, maxChars = MAX_CUE_ENV_VAR_CHARS): string {
	const withoutNul = value.includes('\0') ? value.replace(/\0/g, '') : value;
	return withoutNul.length > maxChars ? withoutNul.slice(0, maxChars) : withoutNul;
}

/**
 * Canonical mapping from `CueTemplateContext` keys to `CUE_*` environment
 * variable names, matching `substituteTemplateVariables` in
 * `src/shared/templateVariables.ts`.
 */
const CUE_CONTEXT_TO_ENV_NAME: ReadonlyArray<readonly [keyof CueTemplateContext, string]> = [
	['pluginId', 'CUE_PLUGIN_ID'],
	['pluginTopic', 'CUE_PLUGIN_TOPIC'],
	['pluginEventId', 'CUE_PLUGIN_EVENT_ID'],
	['pluginMetadata', 'CUE_PLUGIN_METADATA'],
	['eventType', 'CUE_EVENT_TYPE'],
	['eventTimestamp', 'CUE_EVENT_TIMESTAMP'],
	['triggerName', 'CUE_TRIGGER_NAME'],
	['runId', 'CUE_RUN_ID'],
	['filePath', 'CUE_FILE_PATH'],
	['fileName', 'CUE_FILE_NAME'],
	['fileDir', 'CUE_FILE_DIR'],
	['fileExt', 'CUE_FILE_EXT'],
	['fileChangeType', 'CUE_FILE_CHANGE_TYPE'],
	['sourceSession', 'CUE_SOURCE_SESSION'],
	['sourceOutput', 'CUE_SOURCE_OUTPUT'],
	['sourceStatus', 'CUE_SOURCE_STATUS'],
	['sourceExitCode', 'CUE_SOURCE_EXIT_CODE'],
	['sourceDuration', 'CUE_SOURCE_DURATION'],
	['sourceTriggeredBy', 'CUE_SOURCE_TRIGGERED_BY'],
	['taskFile', 'CUE_TASK_FILE'],
	['taskFileName', 'CUE_TASK_FILE_NAME'],
	['taskFileDir', 'CUE_TASK_FILE_DIR'],
	['taskCount', 'CUE_TASK_COUNT'],
	['taskList', 'CUE_TASK_LIST'],
	['taskContent', 'CUE_TASK_CONTENT'],
	['ghType', 'CUE_GH_TYPE'],
	['ghNumber', 'CUE_GH_NUMBER'],
	['ghTitle', 'CUE_GH_TITLE'],
	['ghAuthor', 'CUE_GH_AUTHOR'],
	['ghUrl', 'CUE_GH_URL'],
	['ghBody', 'CUE_GH_BODY'],
	['ghLabels', 'CUE_GH_LABELS'],
	['ghState', 'CUE_GH_STATE'],
	['ghRepo', 'CUE_GH_REPO'],
	['ghBranch', 'CUE_GH_BRANCH'],
	['ghBaseBranch', 'CUE_GH_BASE_BRANCH'],
	['ghAssignees', 'CUE_GH_ASSIGNEES'],
	['ghMergedAt', 'CUE_GH_MERGED_AT'],
	['ghLabel', 'CUE_GH_LABEL'],
	['ghLabelActor', 'CUE_GH_LABEL_ACTOR'],
	['ghLabeledAt', 'CUE_GH_LABELED_AT'],
	['ghNewComments', 'CUE_NEW_COMMENTS'],
	['ghIsRetrigger', 'CUE_GH_IS_RETRIGGER'],
	['ghRetriggerCount', 'CUE_GH_RETRIGGER_COUNT'],
	['cliPrompt', 'CUE_CLI_PROMPT'],
	['sourceAgentId', 'CUE_SOURCE_AGENT_ID'],
	['autoRunStatus', 'CUE_AUTORUN_STATUS'],
	['autoRunDocs', 'CUE_AUTORUN_DOCS'],
	['autoRunCompletedTasks', 'CUE_AUTORUN_COMPLETED_TASKS'],
	['autoRunTotalTasks', 'CUE_AUTORUN_TOTAL_TASKS'],
	['fromAgent', 'CUE_FROM_AGENT'],
	['fireAt', 'CUE_FIRE_AT'],
	['webhookPath', 'CUE_WEBHOOK_PATH'],
	['webhookEvent', 'CUE_WEBHOOK_EVENT'],
	['webhookDeliveryId', 'CUE_WEBHOOK_DELIVERY_ID'],
	['webhookBody', 'CUE_WEBHOOK_BODY'],
	['webhookHeaders', 'CUE_WEBHOOK_HEADERS'],
];

export interface BuildCueEnvVarsOptions {
	/** Optional caller-configured value cap (clamped to 100,000 chars). */
	maxValueChars?: number;
}

/**
 * Project a built `CueTemplateContext` into sanitized `CUE_*` environment
 * variables (NUL-stripped, capped at `maxValueChars` or 32 KB by default). Non-empty values only so
 * scripts see clean unset checks for fields unrelated to the triggering event.
 */
export function buildCueEnvVars(
	cue: CueTemplateContext | undefined,
	options?: BuildCueEnvVarsOptions
): Record<string, string> {
	if (!cue) return {};
	const maxChars =
		typeof options?.maxValueChars === 'number' &&
		Number.isFinite(options.maxValueChars) &&
		options.maxValueChars >= 1
			? Math.min(MAX_CONFIGURABLE_WEBHOOK_BODY_CHARS, Math.floor(options.maxValueChars))
			: MAX_CUE_ENV_VAR_CHARS;
	const env: Record<string, string> = {};
	for (const [key, envName] of CUE_CONTEXT_TO_ENV_NAME) {
		const raw = cue[key];
		if (typeof raw === 'string' && raw.length > 0) {
			env[envName] = sanitizeCueEnvValue(raw, maxChars);
		}
	}
	for (const [key, raw] of Object.entries(cue as Record<string, unknown>)) {
		if (typeof raw !== 'string' || raw.length === 0) continue;
		if (key.startsWith('output_') || key.startsWith('forwarded_')) {
			const safeSuffix = key.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
			env[`CUE_${safeSuffix}`] = sanitizeCueEnvValue(raw, maxChars);
		}
	}
	return env;
}

/**
 * Build the `templateContext.cue` object for a given event.
 *
 * Applies the base ('*') enricher first, then the event-type-specific enricher
 * if one exists. The result is a flat Record<string, string> that maps to
 * CUE_* template variables via substituteTemplateVariables.
 */
export function buildCueTemplateContext(
	event: CueEvent,
	subscription: CueSubscription,
	runId: string,
	options?: BuildCueTemplateContextOptions
): CueTemplateContext {
	let context: Record<string, string> = {};

	// Apply base enricher (always runs)
	const baseEnricher = enricherRegistry.get('*');
	if (baseEnricher) {
		context = { ...context, ...baseEnricher(event, subscription, runId, options) };
	}

	// Apply event-type-specific enricher (if registered)
	const specificEnricher = enricherRegistry.get(event.type as CueEventType);
	if (specificEnricher) {
		context = { ...context, ...specificEnricher(event, subscription, runId, options) };
	}

	return context as CueTemplateContext;
}
