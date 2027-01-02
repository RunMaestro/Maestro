// Stats commands - introspect the Usage Dashboard.
//
//   maestro-cli stats [--range <r>] [--json]            -> aggregated dashboard metrics
//   maestro-cli stats models [--range <r>] [--json]     -> the dashboard's Models tab
//   maestro-cli stats-query "<sql>" [--json]             -> arbitrary read-only SQL
//   maestro-cli stats-tokens [--range <r>] [--json]      -> Tokens tab: totals + speed
//   maestro-cli stats-lifetime [--json]                  -> About's Global Statistics
//   maestro-cli stats-indexing [--wait] [--json]         -> progress of a usage-data scan
//   maestro-cli stats-delegation [--range <r>] [--json]  -> interactive vs Auto Run vs Auto Drive vs Cue
//   maestro-cli stats-cue [--range <r>] [--json]         -> Cue tab statistics
//   maestro-cli stats-plan-usage [--json]                -> Anthropic / OpenAI / Antigravity plan usage
//   maestro-cli stats-agents [--range <r>] [--json]      -> Agents Over Time
//   maestro-cli stats-activity [--range <r>] [--json]    -> Auto Run, wizard, resilience, Auto Drive, shortcuts
//   maestro-cli stats-refusals [--range <r>] [--json]    -> Refusals tab: refused turns and their rate
//   maestro-cli stats-refusals-import [--days <n>]       -> import past refusals from the transcripts
//   maestro-cli stats-export --format <f> --output <p>   -> the dashboard's Export button
//
// All route through the running desktop app over the WebSocket bridge, which
// calls the same main-process function the dashboard panel does. The SQL path is
// read-only enforced in the main process.

import { withMaestroClient } from '../services/maestro-client';
import { ExitCode, exitCodeForError } from '../exit-codes';
import { formatModelUsage } from '../output/formatter';
import { trackedCount } from '../../shared/delegation';
import type { ModelUsage } from '../../shared/local-models/model-usage';
import {
	isStatsTimeRange,
	STATS_TIME_RANGES,
	type RefusalSurface,
	type StatsTimeRange,
} from '../../shared/stats-types';
import {
	formatRefusalRate,
	REFUSAL_OUTCOME_LABELS,
	REFUSAL_OUTCOMES,
	REFUSAL_REASON_LABELS,
	REFUSAL_REASONS,
	REFUSAL_SURFACE_LABELS,
	refusalAgentLabel,
	type RefusalGroup,
	type RefusalRate,
	type RefusalStats,
} from '../../shared/refusalStats';
import {
	describeRefusalImport,
	readRefusalImportDays,
	REFUSAL_IMPORT_DEFAULT_DAYS,
	REFUSAL_IMPORT_MAX_DAYS,
	type RefusalImportState,
} from '../../shared/refusalImport';
import { installInterruptHandler, SIGINT_EXIT_CODE } from '../utils/interrupt';
import {
	errorFrameMessage,
	exitIfMaestroNotRunning,
	failCommand,
} from '../services/session-command';
import { resolveCliPath } from '../utils/parse';
import {
	formatCalendarDay,
	formatCost,
	formatCount,
	formatDurationHuman,
	formatHourOfDay,
	formatSize,
	formatTokensCompact,
	formatTokensPerSecond,
} from '../../shared/formatters';
import {
	statsIndexingTitle,
	summarizeStatsIndexing,
	type StatsIndexingState,
	type StatsIndexingSummary,
} from '../../shared/statsIndexing';
import type { PromptCadence } from '../../shared/promptCadence';
import type { TokenUsageAggregate } from '../../shared/tokenUsage';
import type { GlobalAgentStats, LifetimeUsageSource } from '../../shared/types';
import { toLocalYmd } from '../../shared/localDay';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import {
	PROJECT_TOKEN_USAGE_REPLY,
	REMOTE_TOKEN_USAGE_TIMEOUT_MS,
	chunkProjects,
	parseProjectTokenUsageReply,
	projectTokenUsageRequest,
	type ProjectTokenUsageProject,
	type ProjectTokenUsageResult,
} from '../../shared/projectTokenUsage';
import { usageCostUsd } from '../../shared/maestro-lib/streaming/usage-totals';
import type { TokenSpeedStats } from '../../shared/tokenSpeed';
import {
	nextThroughputLevel,
	type ThroughputMark,
	type ThroughputRecord,
} from '../../shared/throughputLevels';
import type { StatsAggregation, UsageExportResult } from '../../shared/stats-types';
import type {
	CueStatsAggregation,
	CueStatsByGroup,
	CueStatsTotals,
} from '../../shared/cue-stats-types';
import { cueAggregationStartNote } from '../../shared/cue/stats-since';
import type { SeasonReviewStats } from '../../shared/seasonReview';
import type { SeasonReviewPlan } from '../../shared/seasonReviewPlan';
import type {
	AgentCountStats,
	DelegationStats,
	PlanUsageAccount,
	PlanUsageReport,
	UsageActivityStats,
} from '../../shared/usageDashboardReads';

interface StatsOptions {
	range?: string;
	json?: boolean;
}

interface StatsQueryOptions {
	json?: boolean;
	param?: string[];
}

interface StatsTokensOptions extends StatsOptions {
	refresh?: boolean;
}

/**
 * How long `stats-tokens` waits: the desktop's longest wait on a remote's host, plus the time a
 * read of this machine's own transcripts takes.
 */
const TOKEN_USAGE_TIMEOUT_MS = REMOTE_TOKEN_USAGE_TIMEOUT_MS + 30_000;

interface StatsProjectTokensOptions {
	provider: string;
	project: string[];
	json?: boolean;
}

interface StatsQueryResponse {
	type: string;
	columns: string[];
	rows: Record<string, unknown>[];
	rowCount: number;
	truncated: boolean;
	error?: string;
}

/**
 * `maestro-cli stats` - aggregated Usage Dashboard metrics for a time range.
 */
export async function stats(options: StatsOptions): Promise<void> {
	return runStatsRangeCommand<StatsAggregation>({
		options,
		buildPayload: (range) => ({ type: 'get_stats_aggregation', range }),
		responseType: 'stats_aggregation',
		includeRangeInJson: true,
		checkNotRunning: true,
		checkErrorFrame: false,
		render: printAggregationSummary,
	});
}

interface ModelUsageResponse {
	type: string;
	success: boolean;
	data?: ModelUsage;
	error?: string;
}

/**
 * `maestro-cli stats models` - what every model other than a provider's own
 * did in a time range: the sources, the tasks, the agents on a model source,
 * System One's decisions and the token proxy. The record the Usage Dashboard's
 * Models tab draws, from the same main-process read.
 *
 * Exit codes, for scripts: 2 for a range that is not one of the six, and the
 * bridge's own codes when the app is not running, is an older build, or does
 * not answer in time. A range in which nothing ran is not a failure.
 */
export async function statsModels(options: StatsOptions): Promise<void> {
	const range = options.range || 'week';
	const fail = (message: string, code: ExitCode): never => failCommand(message, options.json, code);

	if (!isStatsTimeRange(range)) {
		return fail(
			`Invalid range "${options.range}". Must be one of: ${STATS_TIME_RANGES.join(', ')}`,
			ExitCode.InvalidUsage
		);
	}

	let reply: ModelUsageResponse;
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand<ModelUsageResponse>({ type: 'get_model_usage', range }, 'model_usage')
		);
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error), exitCodeForError(error));
	}
	if (!reply.success || !reply.data) {
		return fail(reply.error || 'Model usage could not be read', ExitCode.GeneralError);
	}

	console.log(options.json ? JSON.stringify(reply.data, null, 2) : formatModelUsage(reply.data));
}

/**
 * `maestro-cli stats-tokens` - the Usage Dashboard's Tokens tab: token and cost
 * totals plus tokens per second (average and peak, input/output/total) overall,
 * per provider, and per model. `--refresh` re-reads changed transcripts instead
 * of serving the app's short-lived in-memory result.
 */
export async function statsTokens(options: StatsTokensOptions): Promise<void> {
	return runStatsRangeCommand<TokenUsageAggregate>({
		options,
		buildPayload: (range) => ({
			type: 'get_token_usage',
			range,
			force: options.refresh === true,
		}),
		responseType: 'token_usage',
		timeoutMs: TOKEN_USAGE_TIMEOUT_MS,
		includeRangeInJson: true,
		checkErrorFrame: false,
		render: printTokenUsageSummary,
	});
}

interface LifetimeUsageResponse {
	type: string;
	data: GlobalAgentStats;
	error?: string;
}

/**
 * A lifetime read may run a scan of every transcript on this computer first (the
 * first one after an upgrade re-reads them all), then waits on the hosts of SSH
 * and hosted agents.
 */
const LIFETIME_USAGE_TIMEOUT_MS = 30 * 60_000;

/**
 * `maestro-cli stats-lifetime` - the lifetime totals About Maestro's Global
 * Statistics shows: every conversation on this computer and on the computers of
 * its SSH and hosted agents, per provider and per source, the date Maestro was
 * first used here, and the agents the totals leave out.
 */
export async function statsLifetime(options: { json?: boolean }): Promise<void> {
	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<LifetimeUsageResponse>(
				{ type: 'get_lifetime_usage' },
				'lifetime_usage',
				LIFETIME_USAGE_TIMEOUT_MS
			)
		);
		if (options.json) {
			console.log(JSON.stringify(lifetimeUsageJson(result.data), null, 2));
			return;
		}
		console.log(formatLifetimeUsage(result.data));
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json, stderrJson: true });
		handleCommandError(error, options.json);
	}
}

/** The JSON shape: the payload, with the first-use date also as a local calendar day. */
export function lifetimeUsageJson(data: GlobalAgentStats): Record<string, unknown> {
	return {
		...data,
		...(data.firstUsedMs !== undefined ? { firstUsed: toLocalYmd(data.firstUsedMs) } : {}),
	};
}

const LIFETIME_SOURCE_LABELS: Record<LifetimeUsageSource, string> = {
	local: 'This computer',
	recovered: 'Recovered history',
	remote: 'Other computers',
	estimated: "Estimated from Claude Code's counters",
};

/** The human summary of a lifetime read. */
export function formatLifetimeUsage(data: GlobalAgentStats): string {
	const lines: string[] = ['Lifetime Usage'];
	if (data.firstUsedMs !== undefined) {
		lines.push(`  Using Maestro since ${toLocalYmd(data.firstUsedMs)}`);
	}
	const coverage =
		data.costCoverage === 'partial' ? ' (partial)' : data.hasCostData ? '' : ' (unknown)';
	lines.push(`  API-equivalent cost: ${formatCost(data.totalCostUsd)}${coverage}`);
	lines.push(
		`  Tokens:          ${formatTokensCompact(data.totalInputTokens)} in / ${formatTokensCompact(data.totalOutputTokens)} out / ` +
			`${formatTokensCompact(data.totalCacheReadTokens)} cache read / ${formatTokensCompact(data.totalCacheCreationTokens)} cache creation`
	);
	lines.push(`  Sessions:        ${formatCount(data.totalSessions)}`);
	lines.push(`  Messages:        ${formatCount(data.totalMessages)}`);

	const providers = Object.entries(data.byProvider);
	if (providers.length > 0) {
		lines.push('', 'By provider:');
		for (const [provider, stats] of providers) {
			const cost = stats.hasCostData
				? `${formatCost(stats.costUsd)}${stats.costCoverage === 'partial' ? ' (partial)' : ''}`
				: 'Unknown';
			lines.push(
				`  ${getAgentDisplayName(provider)}: ${cost}; ${formatCount(stats.sessions)} sessions, ` +
					`${formatTokensCompact(stats.inputTokens)} in / ${formatTokensCompact(stats.outputTokens)} out`
			);
		}
	}

	const sources = Object.entries(data.bySource ?? {}) as Array<
		[LifetimeUsageSource, { sessions: number; costUsd: number }]
	>;
	if (sources.length > 0) {
		lines.push('', 'By source:');
		for (const [source, stats] of sources) {
			lines.push(
				`  ${LIFETIME_SOURCE_LABELS[source]}: ${formatCost(stats.costUsd)}; ${formatCount(stats.sessions)} sessions`
			);
		}
	}

	const uncounted = data.uncounted;
	if (uncounted) {
		const notes: Array<[string, string[]]> = [
			['Not counted (their computer did not answer)', uncounted.notCounted],
			['Last known numbers (their computer did not answer)', uncounted.lastKnown],
			['Not asked yet', uncounted.pending],
		];
		for (const [label, names] of notes) {
			if (names.length > 0) lines.push('', `${label}: ${names.join(', ')}`);
		}
	}
	if (!data.isComplete) lines.push('', 'Still scanning: these totals are a floor.');
	return lines.join('\n');
}

/**
 * `maestro-cli stats-project-tokens` - what this machine's host (the desktop or a headless
 * `maestro-cli host`) answers a Federation peer that asks for the token usage of projects whose
 * conversations are kept here (`get_project_token_usage`). The same numbers a peer's Usage
 * Dashboard merges in for an SSH or hosted agent on this machine.
 */
export async function statsProjectTokens(options: StatsProjectTokensOptions): Promise<void> {
	// The paths are on this machine, where the host reads them, so a relative one is from here.
	const projects = (options.project ?? []).map((projectPath) => ({
		provider: options.provider,
		projectPath: resolveCliPath(projectPath),
	}));
	if (!options.provider || projects.length === 0) {
		handleCommandError(
			new Error('Name a provider (--provider) and at least one project path (--project).'),
			options.json
		);
	}
	try {
		// A host reads a bounded number of projects per request: ask in chunks and merge.
		const answers: Array<{ project: ProjectTokenUsageProject; result: ProjectTokenUsageResult }> =
			[];
		await withMaestroClient(async (client) => {
			for (const chunk of chunkProjects(projects)) {
				const request = projectTokenUsageRequest(chunk);
				const reply = await client.sendCommand<Record<string, unknown>>(
					{ ...request },
					PROJECT_TOKEN_USAGE_REPLY,
					REMOTE_TOKEN_USAGE_TIMEOUT_MS
				);
				if (reply.success !== true) {
					throw new Error(
						typeof reply.error === 'string' ? reply.error : 'The host did not answer token usage.'
					);
				}
				const usage = parseProjectTokenUsageReply(reply, request.projects);
				if (!usage) throw new Error('The host did not answer token usage.');
				request.projects.forEach((project, index) =>
					answers.push({ project, result: usage.projects[index] })
				);
			}
		});
		if (options.json) {
			console.log(
				JSON.stringify(
					{
						projects: answers.map(({ project, result }) => ({
							...project,
							status: result.status,
							complete: result.complete,
							// How many conversations the host left out of a read project (0 when none).
							skippedFiles: result.skippedFiles ?? 0,
							breakdowns: result.breakdowns,
						})),
					},
					null,
					2
				)
			);
			return;
		}
		const breakdowns = answers.flatMap(({ result }) => result.breakdowns);
		const costUnknown = breakdowns.some((b) =>
			b.accounting
				? b.accounting.cost.status === 'unknown'
				: b.byModel.some((m) => m.accounting?.cost.status === 'unknown')
		);
		const totals = breakdowns.reduce(
			(sum, b) => ({
				inputTokens: sum.inputTokens + b.inputTokens,
				outputTokens: sum.outputTokens + b.outputTokens,
				cacheReadTokens: sum.cacheReadTokens + b.cacheReadTokens,
				cacheCreationTokens: sum.cacheCreationTokens + b.cacheCreationTokens,
				costUsd: sum.costUsd + b.costUsd,
				costEstimated: sum.costEstimated || b.costEstimated,
			}),
			{
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				costUsd: 0,
				costEstimated: false,
			}
		);
		const subject =
			answers.length === 1 ? answers[0].project.projectPath : `${answers.length} projects`;
		const lines = [
			`Token usage of ${subject} (${options.provider})`,
			`  Conversations:   ${breakdowns.length}`,
			`  Tokens:          ${formatTokensCompact(totals.inputTokens)} in / ${formatTokensCompact(totals.outputTokens)} out / ` +
				`${formatTokensCompact(totals.cacheReadTokens)} cache read / ${formatTokensCompact(totals.cacheCreationTokens)} cache creation`,
			// A conversation whose cost is unknown contributes 0 to the sum: the sum is then not the cost.
			`  API-equivalent cost: ${
				costUnknown ? 'Unknown' : `${totals.costEstimated ? '~' : ''}${formatCost(totals.costUsd)}`
			}`,
		];
		for (const { project, result } of answers) {
			if (result.complete && result.skippedFiles) {
				const n = result.skippedFiles;
				lines.push(
					`  Not counted in full: ${project.projectPath} (${n === 1 ? '1 conversation' : `${n} conversations`} too large or unreadable)`
				);
			}
			if (result.complete) continue;
			const why =
				result.status === 'unsupported'
					? 'this host has no reader for the provider'
					: result.status === 'failed'
						? 'this host could not read it'
						: 'only part of it was read';
			lines.push(`  Not counted in full: ${project.projectPath} (${why})`);
		}
		console.log(lines.join('\n'));
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json, stderrJson: true });
		handleCommandError(error, options.json);
	}
}

function speedLine(stats: TokenSpeedStats): string {
	if (stats.calls === 0) return 'Unknown (no timed calls)';
	return (
		`avg ${formatTokensPerSecond(stats.avgInputTps)} in / ${formatTokensPerSecond(stats.avgOutputTps)} out / ${formatTokensPerSecond(stats.avgTotalTps)} total` +
		`, peak ${formatTokensPerSecond(stats.peakInputTps)} / ${formatTokensPerSecond(stats.peakOutputTps)} / ${formatTokensPerSecond(stats.peakTotalTps)}` +
		` (${stats.calls} calls)`
	);
}

/** The throughput level: best hour and best day of output, all agents together. */
function throughputLines(range: string, all: ThroughputRecord, inRange: ThroughputRecord) {
	const describe = (m: ThroughputMark, when: string) =>
		`${formatTokensPerSecond(m.outputTps)} tok/s${m.level ? ` ${m.level}` : ''} (${when})`;
	const line = (label: string, record: ThroughputRecord) => {
		const { bestHour, bestDay } = record;
		const parts = [
			bestHour && `best hour ${describe(bestHour, new Date(bestHour.startMs).toLocaleString())}`,
			bestDay && `best day ${describe(bestDay, new Date(bestDay.startMs).toLocaleDateString())}`,
		].filter(Boolean);
		return `  ${label.padEnd(17)}${parts.join(', ') || 'no output measured'}`;
	};
	const next = nextThroughputLevel(all.bestHour?.outputTps ?? 0);
	return [
		'Throughput level (output tokens per second, all agents together)',
		`  ${'Level:'.padEnd(17)}${all.bestHour?.level ?? 'none yet'}`,
		line('All time:', all),
		...(range === 'all' ? [] : [line(`This ${range}:`, inRange)]),
		...(next
			? [`  ${'Next:'.padEnd(17)}${next.name} at ${formatCount(next.minTps)} tok/s in one hour`]
			: []),
	];
}

function printTokenUsageSummary(range: string, data: TokenUsageAggregate): void {
	const { totals, speed } = data;
	const lines: string[] = [];
	lines.push(`Token Usage (${range})`);
	// Render the accessor's totals and groups directly: model detail can be partial
	// and must never be summed again to reconstruct a native lifetime total.
	for (const { title, groups } of [
		{ title: undefined, groups: [{ ...totals, key: '', label: '' }] },
		{ title: 'By provider', groups: data.byAgent },
		{ title: 'By model', groups: data.byModel },
		{ title: 'By account', groups: data.byAccount },
	]) {
		if (groups.length === 0) continue;
		if (title) lines.push('', `${title}:`);
		for (const group of groups) {
			const cost = group.accounting?.cost;
			const amount = cost ? usageCostUsd(cost) : group.costUsd;
			const partial =
				cost?.status === 'partial' ||
				(cost?.status === 'estimated' && cost.completeness !== 'complete');
			const estimated = cost ? cost.status === 'estimated' : group.costEstimated;
			const costLabel =
				(amount === undefined ? 'Unknown' : `${estimated ? '~' : ''}${formatCost(amount)}`) +
				(partial ? ' (partial)' : '');
			const tokenLabel =
				`${formatTokensCompact(group.inputTokens)} in / ${formatTokensCompact(group.outputTokens)} out / ` +
				`${formatTokensCompact(group.cacheReadTokens)} cache read / ${formatTokensCompact(group.cacheCreationTokens)} cache creation`;
			if (title) {
				// Account labels can share a basename; model keys include their provider.
				// Keep both the readable label and opaque identity supplied by the accessor.
				const identity = group.key === group.label ? group.label : `${group.label} [${group.key}]`;
				lines.push(`  ${identity}: ${costLabel}`);
				lines.push(`    ${tokenLabel}; ${group.sessionCount} sessions`);
			} else {
				lines.push(`  API-equivalent cost: ${costLabel}`);
				lines.push(`  Tokens:          ${tokenLabel}`);
				lines.push(`  Sessions:        ${group.sessionCount}`);
			}
		}
	}
	lines.push('');
	lines.push('Tokens per second (per API call)');
	lines.push(`  Overall:         ${speedLine(speed.overall)}`);
	if (speed.overall.peakOutputAtMs !== undefined) {
		lines.push(
			`  Output peak:     ${new Date(speed.overall.peakOutputAtMs).toLocaleString()}${speed.overall.peakOutputModel ? ` on ${speed.overall.peakOutputModel}` : ''}`
		);
	}
	if (speed.busiestHour) {
		lines.push(
			`  Busiest hour:    ${formatTokensPerSecond(speed.busiestHour.totalTps)} tok/s across all agents (${new Date(speed.busiestHour.startMs).toLocaleString()})`
		);
	}
	if (speed.byAgent.length > 0) {
		lines.push('  By provider:');
		for (const group of speed.byAgent) lines.push(`    ${group.label}: ${speedLine(group)}`);
	}
	if (speed.byModel.length > 0) {
		lines.push('  By model:');
		for (const group of speed.byModel) lines.push(`    ${group.label}: ${speedLine(group)}`);
	}
	lines.push('');
	lines.push(...throughputLines(range, speed.allTimeThroughput, speed.throughput));
	lines.push('');
	lines.push('Run with --json for every breakdown, the hour-of-day split, and the timelines.');
	console.log(lines.join('\n'));
}

interface StatsIndexingOptions {
	json?: boolean;
	wait?: boolean;
	timeout?: string;
}

interface StatsIndexingResponse {
	type: string;
	data: StatsIndexingState;
	error?: string;
}

/** How often `--wait` re-reads the state. */
const STATS_INDEXING_POLL_MS = 1000;

/**
 * `maestro-cli stats-indexing` - how far the app's usage-data scan has got: a
 * one-time re-read of session history after an upgrade, or a first index. The
 * read half of the progress modal; `--wait` blocks until nothing is scanning,
 * so an agent can wait for accurate totals before reading them.
 */
export async function statsIndexing(options: StatsIndexingOptions): Promise<void> {
	const timeoutMs = options.timeout !== undefined ? Number(options.timeout) * 1000 : undefined;
	if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
		handleCommandError(new Error(`Invalid --timeout "${options.timeout}"`), options.json);
	}

	try {
		const summary = await withMaestroClient(async (client) => {
			const read = async () => {
				const response = await client.sendCommand<StatsIndexingResponse>(
					{ type: 'get_stats_indexing' },
					'stats_indexing'
				);
				return summarizeStatsIndexing(response.data, Date.now());
			};

			let current = await read();
			const startedAt = Date.now();
			while (options.wait && current) {
				if (timeoutMs !== undefined && Date.now() - startedAt >= timeoutMs) break;
				if (!options.json) console.log(describeIndexing(current));
				await new Promise((resolve) => setTimeout(resolve, STATS_INDEXING_POLL_MS));
				current = await read();
			}
			return current;
		});

		if (options.json) {
			console.log(JSON.stringify({ running: summary !== null, summary }, null, 2));
		} else {
			console.log(summary ? describeIndexing(summary) : 'No usage data scan is running.');
		}
		// A --wait that timed out is not a success: the totals are still moving.
		if (options.wait && summary) process.exit(1);
	} catch (error) {
		handleCommandError(error, options.json);
	}
}

function describeIndexing(summary: StatsIndexingSummary): string {
	const percent = Math.round(summary.fraction * 100);
	const files = `${formatCount(summary.doneFiles)} of ${formatCount(summary.totalFiles)} transcripts`;
	const bytes =
		summary.totalBytes > 0
			? `, ${formatSize(summary.doneBytes)} of ${formatSize(summary.totalBytes)}`
			: '';
	const eta =
		summary.etaMs !== undefined ? `, about ${formatDurationHuman(summary.etaMs)} left` : '';
	return `${statsIndexingTitle(summary.reason)}: ${percent}% (${files}${bytes})${eta} - ${summary.labels.join(', ')}`;
}

/**
 * `maestro-cli stats-query` - run a single read-only SQL statement against the
 * stats database. Positional `?` placeholders bind to repeated `--param` values.
 */
export async function statsQuery(sql: string, options: StatsQueryOptions): Promise<void> {
	const params = options.param ?? [];

	try {
		const result = await withMaestroClient(async (client) => {
			return client.sendCommand<StatsQueryResponse>(
				{ type: 'stats_query', sql, params },
				'stats_query_result'
			);
		});

		if (options.json) {
			console.log(
				JSON.stringify(
					{
						columns: result.columns,
						rows: result.rows,
						rowCount: result.rowCount,
						truncated: result.truncated,
					},
					null,
					2
				)
			);
			return;
		}

		printRowsTable(result);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json, stderrJson: true });
		handleCommandError(error, options.json);
	}
}

function printAggregationSummary(range: string, data: StatsAggregation): void {
	const byAgent = data.byAgent ?? {};
	const bySource = data.bySource ?? { user: 0, auto: 0 };

	const lines: string[] = [];
	lines.push(`Usage Stats (${range})`);
	if (data.window) {
		lines.push(
			`  Range:           ${formatCalendarDay(data.window.startYmd)} - ${formatCalendarDay(data.window.endYmd)}`
		);
	}
	lines.push(`  Total queries:   ${formatCount(data.totalQueries ?? 0)}`);
	lines.push(`  Active agents:   ${formatCount(data.totalSessions ?? 0)}`);
	lines.push(`  Avg duration:    ${formatDurationHuman(Number(data.avgDuration ?? 0))}`);
	lines.push(`  Source:          ${bySource.user ?? 0} user / ${bySource.auto ?? 0} auto`);
	if (data.streak) {
		lines.push(
			`  Streak:          ${data.streak.current} days current, ${data.streak.longest} longest`
		);
	}

	const agentEntries = Object.entries(byAgent);
	if (agentEntries.length > 0) {
		lines.push('  By provider:');
		for (const [agent, stat] of agentEntries) {
			lines.push(`    ${agent}: ${formatCount(stat.count)}`);
		}
	}

	const prompts = data.prompts as PromptCadence | undefined;
	if (prompts && prompts.total > 0) {
		lines.push('');
		lines.push(...promptCadenceLines(prompts));
	}

	lines.push('');
	lines.push('Run with --json for the full aggregation object.');
	console.log(lines.join('\n'));
}

/**
 * The Usage Dashboard's Prompts section: interactive turns only (Auto Run
 * and Auto Drive excluded), calendar-day window. Per-day figures leave out today.
 */
function promptCadenceLines(p: PromptCadence): string[] {
	const rate = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
	const day = (d: { date: string; count: number } | null) =>
		d ? `${d.count} (${formatCalendarDay(d.date)})` : '-';
	const lines = [
		`Prompts (${formatCalendarDay(p.windowStart)} to today, ${p.calendarDays} days)`,
		`  Total:           ${p.total} across ${p.activeDays} active days`,
		`  Per day:         avg ${rate(p.avgPerDay)}, ${rate(p.avgPerActiveDay)} per active day, median ${rate(p.perDay.p50)}, p90 ${rate(p.perDay.p90)}`,
		`  Busiest day:     ${day(p.busiestDay)}`,
		`  Quietest active: ${day(p.quietestActiveDay)}`,
		`  Streak:          ${p.currentStreak} days current, ${p.longestStreak} longest`,
	];
	if (p.peakHour !== null) {
		lines.push(
			`  Peak hour:       ${formatHourOfDay(p.peakHour)}${p.busiestHour ? `, record ${p.busiestHour.count} in one hour (${formatCalendarDay(p.busiestHour.date)})` : ''}`
		);
	}
	if (p.gapMs.count > 0) {
		lines.push(
			`  Between prompts: median ${formatDurationHuman(p.gapMs.p50)} while working, ${p.stretches} working stretches`
		);
	}
	return lines;
}

function printRowsTable(result: StatsQueryResponse): void {
	if (result.rows.length === 0) {
		console.log('(0 rows)');
		return;
	}

	const cols = result.columns;
	const header = cols.join('\t');
	const body = result.rows
		.map((row) => cols.map((col) => formatCell(row[col])).join('\t'))
		.join('\n');

	console.log(header);
	console.log(body);

	const note = result.truncated
		? `\n(${result.rowCount} rows, showing first ${result.rows.length})`
		: `\n(${result.rowCount} row${result.rowCount === 1 ? '' : 's'})`;
	console.log(note);
}

function formatCell(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

function handleCommandError(error: unknown, json?: boolean): never {
	const message = error instanceof Error ? error.message : String(error);
	failCommand(message, json);
}

// ============================================================================
// Usage Dashboard reads (each verb calls the function its panel calls)
// ============================================================================

interface RangeOptions {
	range?: string;
	json?: boolean;
}

interface DataResponse<T> {
	type: string;
	data: T;
}

/** A Cue aggregate or a token scan can take a while on a large history. */
const SLOW_READ_TIMEOUT_MS = 120_000;
/** The export runs the token scan and writes every table. */
const EXPORT_TIMEOUT_MS = 600_000;

/** The validated `--range` (default week). Exits on an invalid one. */
function readRange(options: RangeOptions): StatsTimeRange {
	const range = options.range || 'week';
	if (!isStatsTimeRange(range)) {
		handleCommandError(
			new Error(
				`Invalid range "${options.range}". Must be one of: ${STATS_TIME_RANGES.join(', ')}`
			),
			options.json
		);
	}
	return range as StatsTimeRange;
}

/** Send one bridge read and unwrap `data`, failing on an error frame. */
async function readFromApp<T>(
	payload: Record<string, unknown>,
	responseType: string,
	timeoutMs?: number,
	checkErrorFrame = true
): Promise<T> {
	const reply = await withMaestroClient((client) =>
		client.sendCommand<DataResponse<T>>(payload, responseType, timeoutMs)
	);
	if (checkErrorFrame) {
		const failure = errorFrameMessage(reply);
		if (failure) throw new Error(failure);
	}
	return reply.data;
}

/**
 * Shared lifecycle for range-scoped Usage Dashboard read verbs: validate `--range`,
 * fetch `data` from the desktop app, emit JSON or invoke `render`, and map errors.
 */
async function runStatsRangeCommand<T extends object>(spec: {
	options: RangeOptions;
	buildPayload: (range: StatsTimeRange) => Record<string, unknown>;
	responseType: string;
	timeoutMs?: number;
	includeRangeInJson?: boolean;
	checkNotRunning?: boolean;
	checkErrorFrame?: boolean;
	render: (range: StatsTimeRange, data: T) => void;
}): Promise<void> {
	const range = readRange(spec.options);
	try {
		const data = await readFromApp<T>(
			spec.buildPayload(range),
			spec.responseType,
			spec.timeoutMs,
			spec.checkErrorFrame
		);
		if (spec.options.json) {
			console.log(JSON.stringify(spec.includeRangeInJson ? { range, ...data } : data, null, 2));
			return;
		}
		spec.render(range, data);
	} catch (error) {
		if (spec.checkNotRunning) {
			exitIfMaestroNotRunning(error, { json: spec.options.json, stderrJson: true });
		}
		handleCommandError(error, spec.options.json);
	}
}

function windowLine(window: { startYmd: string; endYmd: string }): string {
	return `${formatCalendarDay(window.startYmd)} - ${formatCalendarDay(window.endYmd)}`;
}

/**
 * `maestro-cli stats-delegation` - the Overview delegation score and the
 * Activity tab's delegation trend: interactive vs Auto Run vs Auto Drive turns
 * vs Cue runs, for the range and per day.
 */
export async function statsDelegation(options: RangeOptions): Promise<void> {
	return runStatsRangeCommand<DelegationStats>({
		options,
		buildPayload: (range) => ({ type: 'get_delegation_stats', range }),
		responseType: 'delegation_stats',
		render: (range, data) => {
			const { totals } = data;
			const lines = [
				`Delegation (${range}, ${windowLine(data.window)})`,
				`  Delegated:       ${Math.round(data.percent)}% of tracked time`,
				`  Interactive:     ${formatCount(totals.interactive.count)} turns, ${formatDurationHuman(totals.interactive.durationMs)}`,
				`  Auto Run:        ${formatCount(totals.autoRun.count)} turns, ${formatDurationHuman(totals.autoRun.durationMs)}`,
				`  Auto Drive:      ${formatCount(totals.autoDrive.count)} turns, ${formatDurationHuman(totals.autoDrive.durationMs)}`,
				`  Cue:             ${formatCount(totals.cue.count)} runs, ${formatDurationHuman(totals.cue.durationMs)}`,
			];
			const active = data.byDay.filter((day) => trackedCount(day) > 0);
			if (active.length > 0) {
				lines.push('  By day (days with activity):');
				for (const day of active) {
					lines.push(
						`    ${formatCalendarDay(day.date)}: ${day.interactive.count} interactive, ${day.autoRun.count} Auto Run, ${day.autoDrive.count} Auto Drive, ${day.cue.count} Cue`
					);
				}
			}
			console.log(lines.join('\n'));
		},
	});
}

interface StatsCueOptions extends RangeOptions {
	excludeTrigger?: string[];
}

const runOutcomes = (t: CueStatsTotals) =>
	`${t.successCount} ok / ${t.failureCount} failed / ${t.refusedCount} refused`;

function cueGroupLines(title: string, groups: CueStatsByGroup[]): string[] {
	if (groups.length === 0) return [];
	const lines = [`  ${title}:`];
	for (const group of groups.slice(0, 10)) {
		const t = group.totals;
		lines.push(
			`    ${group.label}: ${formatCount(t.occurrences)} runs (${runOutcomes(t)}), ${formatDurationHuman(t.totalDurationMs)}`
		);
	}
	if (groups.length > 10) lines.push(`    ... ${groups.length - 10} more (see --json)`);
	return lines;
}

/**
 * `maestro-cli stats-cue` - the Cue tab: run totals, duration percentiles, and
 * the per-pipeline / per-agent / per-trigger breakdowns. `--exclude-trigger`
 * hides a trigger type the way the tab's filter chips do.
 */
export async function statsCue(options: StatsCueOptions): Promise<void> {
	return runStatsRangeCommand<CueStatsAggregation>({
		options,
		buildPayload: (range) => ({
			type: 'get_cue_stats',
			range,
			excludeTriggerTypes: options.excludeTrigger ?? [],
		}),
		responseType: 'cue_stats',
		timeoutMs: SLOW_READ_TIMEOUT_MS,
		includeRangeInJson: true,
		render: (range, data) => {
			const t = data.totals;
			const p = data.durationPercentiles;
			const lines = [
				`Cue (${range})`,
				`  Runs:            ${formatCount(t.occurrences)} (${runOutcomes(t)})`,
				`  Time:            ${formatDurationHuman(t.totalDurationMs)}`,
				`  Tokens:          ${formatTokensCompact(t.totalInputTokens)} in / ${formatTokensCompact(t.totalOutputTokens)} out`,
			];
			if (t.totalCostUsd !== null) lines.push(`  Cost:            ${formatCost(t.totalCostUsd)}`);
			if (p.count > 0) {
				lines.push(
					`  Run duration:    median ${formatDurationHuman(p.p50)}, p90 ${formatDurationHuman(p.p90)}, max ${formatDurationHuman(p.max)}`
				);
			}
			if (data.excludedTriggerTypes.length > 0) {
				lines.push(`  Excluded:        ${data.excludedTriggerTypes.join(', ')}`);
			}
			lines.push(...cueGroupLines('By pipeline', data.byPipeline));
			lines.push(...cueGroupLines('By provider', data.byAgent));
			lines.push(...cueGroupLines('By trigger', data.byTriggerType));
			const startNote = cueAggregationStartNote(data);
			if (startNote) lines.push(`  Note: ${startNote}`);
			for (const warning of data.coverageWarnings) lines.push(`  Note: ${warning}`);
			console.log(lines.join('\n'));
		},
	});
}

interface StatsPlanUsageOptions {
	provider?: string;
	json?: boolean;
}

const PLAN_PROVIDERS = ['claude', 'codex', 'antigravity'] as const;

function planAccountLines(account: PlanUsageAccount): string[] {
	const who = [account.email, account.organization, account.plan].filter(Boolean).join(', ');
	const lines = [
		`  ${account.accountKey}${who ? ` (${who})` : ''}${account.stale ? ' [stale]' : ''}`,
		`    Sampled:       ${new Date(account.sampledAt).toLocaleString()}${account.authState && account.authState !== 'authenticated' ? `, ${account.authState}` : ''}`,
	];
	for (const window of account.windows) {
		const reset = window.resetsAt ? `, resets ${window.resetsAt}` : '';
		lines.push(`    ${window.name}: ${window.percent}% used${reset}`);
	}
	if (account.resetCreditsAvailable !== undefined) {
		lines.push(`    Reset credits: ${account.resetCreditsAvailable} available`);
	}
	if (account.error) lines.push(`    Error: ${account.error}`);
	return lines;
}

/**
 * `maestro-cli stats-plan-usage` - the Providers tab: the last sampled plan quota per account. Reads the cached snapshots; it does
 * not re-sample.
 */
export async function statsPlanUsage(options: StatsPlanUsageOptions): Promise<void> {
	const provider = PLAN_PROVIDERS.find((known) => known === options.provider);
	if (options.provider !== undefined && !provider) {
		handleCommandError(
			new Error(
				`Invalid provider "${options.provider}". Must be one of: ${PLAN_PROVIDERS.join(', ')}`
			),
			options.json
		);
	}
	try {
		const data = await readFromApp<PlanUsageReport>({ type: 'get_plan_usage' }, 'plan_usage');
		const report: Partial<PlanUsageReport> = provider ? { [provider]: data[provider] } : data;
		if (options.json) {
			console.log(JSON.stringify(report, null, 2));
			return;
		}
		const lines: string[] = [];
		const section = (title: string, accounts: PlanUsageAccount[] | undefined) => {
			if (!accounts) return;
			if (lines.length > 0) lines.push('');
			lines.push(title);
			if (accounts.length === 0) lines.push('  No sampled accounts.');
			for (const account of accounts) lines.push(...planAccountLines(account));
		};
		section('Anthropic Usage (Claude)', report.claude);
		section('Antigravity Usage', report.antigravity);
		section('OpenAI Usage (Codex)', report.codex);
		console.log(lines.join('\n'));
	} catch (error) {
		handleCommandError(error, options.json);
	}
}

/**
 * `maestro-cli stats-agents` - Agent Overview's Agents Over Time: how many
 * agents existed at the end of each day, plus how many were created and
 * deleted in the range.
 */
export async function statsAgents(options: RangeOptions): Promise<void> {
	return runStatsRangeCommand<AgentCountStats>({
		options,
		buildPayload: (range) => ({ type: 'get_agent_count_stats', range }),
		responseType: 'agent_count_stats',
		render: (range, data) => {
			const first = data.points[0];
			const last = data.points.at(-1);
			const lines = [`Agents Over Time (${range})`, `  Agents now:      ${data.liveAgents}`];
			if (first && last) {
				lines.push(
					`  Range:           ${formatCalendarDay(first.date)} - ${formatCalendarDay(last.date)}, ${first.count} -> ${last.count} agents`
				);
			}
			lines.push(`  Created:         ${data.created}`, `  Deleted:         ${data.removed}`);
			if (data.points.length > 1 && data.points.length <= 31) {
				lines.push('  By day:');
				for (const point of data.points) {
					lines.push(`    ${formatCalendarDay(point.date)}: ${point.count}`);
				}
			}
			console.log(lines.join('\n'));
		},
	});
}

function refusalRateText(rate: RefusalRate): string {
	return `${formatRefusalRate(rate) ?? 'no rate'} (${formatCount(rate.refused)} of ${formatCount(rate.turns)} turns)`;
}

function refusalGroupLines(
	title: string,
	groups: RefusalGroup[],
	labelOf: (key: string) => string = (key) => key || 'not given'
): string[] {
	if (groups.length === 0) return [];
	return [
		`    ${title}:`,
		...groups
			.slice(0, 10)
			.map(
				(group) =>
					`      ${labelOf(group.key)}: ${formatCount(group.count)} (${formatCount(group.answered)} still answered)`
			),
		...(groups.length > 10 ? [`      ... ${groups.length - 10} more (see --json)`] : []),
	];
}

/**
 * `maestro-cli stats-refusals` - the Refusals tab: refused turns, what came of
 * them, and the rate, with a model that declined and a tool call nobody could
 * approve counted apart.
 */
export async function statsRefusals(options: RangeOptions): Promise<void> {
	return runStatsRangeCommand<RefusalStats>({
		options,
		buildPayload: (range) => ({ type: 'get_refusal_stats', range }),
		responseType: 'refusal_stats',
		render: (range, data) => {
			const lines = [`Refusals (${range}, ${windowLine(data.window)})`];
			for (const reason of REFUSAL_REASONS) {
				const stats = data.reasons[reason];
				lines.push(`  ${REFUSAL_REASON_LABELS[reason]}: ${formatCount(stats.count)}`);
				if (stats.count === 0) continue;
				lines.push(`    Rate:          ${refusalRateText(stats.rate)}`);
				for (const outcome of REFUSAL_OUTCOMES) {
					if (stats.outcomes[outcome] > 0) {
						lines.push(
							`    ${REFUSAL_OUTCOME_LABELS[outcome]}: ${formatCount(stats.outcomes[outcome])}`
						);
					}
				}
				const agents = new Map(stats.byAgent.map((agent) => [agent.key, refusalAgentLabel(agent)]));
				lines.push(
					...refusalGroupLines('By model', stats.byModel),
					...refusalGroupLines('By category', stats.byCategory),
					...refusalGroupLines('By agent', stats.byAgent, (key) => agents.get(key) ?? key),
					...refusalGroupLines(
						'By surface',
						stats.bySurface,
						(key) => REFUSAL_SURFACE_LABELS[key as RefusalSurface]
					)
				);
			}
			if (data.rateSince) {
				lines.push(`  Note: rates count from ${formatCalendarDay(data.rateSince)}`);
			}
			console.log(lines.join('\n'));
		},
	});
}

interface RefusalImportOptions {
	days?: string;
	status?: boolean;
	cancel?: boolean;
	json?: boolean;
}

/** How often a running import is asked how far it got. */
const REFUSAL_IMPORT_POLL_MS = 500;

/**
 * `maestro-cli stats-refusals-import` - the Refusals tab's Import button: read past
 * refusals out of the transcripts, and wait for the end. Ctrl+C cancels the import;
 * `--cancel` stops one that was started elsewhere, and `--status` only reads.
 */
export async function statsRefusalsImport(options: RefusalImportOptions): Promise<void> {
	const days = readRefusalImportDays(options.days ?? REFUSAL_IMPORT_DEFAULT_DAYS);
	if (days === null) {
		failCommand(
			`Invalid --days "${options.days}". Use a whole number from 1 to ${REFUSAL_IMPORT_MAX_DAYS}`,
			options.json
		);
	}
	const interrupt = installInterruptHandler();
	try {
		const end = await withMaestroClient(async (client) => {
			const ask = async (action: 'start' | 'status' | 'cancel') => {
				const reply = await client.sendCommand<DataResponse<RefusalImportState>>(
					{ type: 'refusal_import', action, days },
					'refusal_import_state'
				);
				const failure = errorFrameMessage(reply);
				if (failure) throw new Error(failure);
				return reply.data;
			};
			if (options.status) return ask('status');

			let current = await ask(options.cancel ? 'cancel' : 'start');
			let told = options.cancel === true;
			while (current.status === 'running') {
				if (interrupt.signal.aborted && !told) {
					told = true;
					current = await ask('cancel');
				}
				if (!options.json) console.error(describeRefusalImport(current));
				await new Promise((resolve) => setTimeout(resolve, REFUSAL_IMPORT_POLL_MS));
				current = await ask('status');
			}
			return current;
		});
		console.log(options.json ? JSON.stringify(end, null, 2) : describeRefusalImport(end));
		if (interrupt.signal.aborted) process.exit(SIGINT_EXIT_CODE);
		if (end.status === 'failed') process.exit(1);
	} catch (error) {
		handleCommandError(error, options.json);
	} finally {
		interrupt.dispose();
	}
}

/**
 * `maestro-cli stats-activity` - the Auto Run tab (runs, wizard runs), Agent
 * Resilience, Auto Drive, and the Shortcuts tab's press counts, as range totals and daily
 * counts.
 */
export async function statsActivity(options: RangeOptions): Promise<void> {
	return runStatsRangeCommand<UsageActivityStats>({
		options,
		buildPayload: (range) => ({ type: 'get_activity_stats', range }),
		responseType: 'activity_stats',
		render: (range, data) => {
			const t = data.totals;
			const lines = [
				`Activity (${range}, ${windowLine(data.window)})`,
				`  Auto Runs:       ${formatCount(t.autoRuns)} (${t.autoRunGoalRuns} goal, ${t.autoRunUnfinished} unfinished), ${formatDurationHuman(t.autoRunDurationMs)}, ${formatCount(t.autoRunTasksCompleted)} of ${formatCount(t.autoRunTasksTotal)} tasks done (${t.autoRunSuccessRate}%)`,
				`  Wizard runs:     ${formatCount(t.wizardRuns)} (${t.wizardRunsGenerated} wrote documents: ${t.wizardDocuments} docs, ${t.wizardTasks} tasks), ${formatDurationHuman(t.wizardActiveMs)} active`,
				`  Resilience:      ${formatCount(t.resilienceEvents)} outages (${t.resilienceRecovered} recovered), ${formatCount(t.resilienceRetries)} retries`,
				`  Auto Drive:      ${formatCount(t.autoDrive.sent)} messages sent, ${t.autoDrive.answerRate}% of ${formatCount(t.autoDrive.needed)} turns that may need an answer (${formatCount(t.autoDrive.leftForUser)} left for you, ${formatCount(t.autoDrive.unavailable)} not checked)`,
				`  Shortcuts:       ${formatCount(t.shortcutPresses)} presses`,
			];
			const active = data.byDay.filter(
				(day) =>
					day.autoRuns +
						day.wizardRuns +
						day.resilienceEvents +
						day.autoDriveSent +
						day.shortcutPresses >
					0
			);
			const turns = data.autoRunTurnsByHour.filter((h) => h.count > 0);
			if (turns.length > 0) {
				lines.push(
					`  Agent turns by hour: ${turns.map((h) => `${formatHourOfDay(h.hour)} ${h.count}`).join(', ')}`
				);
			}
			if (data.byShortcut.length > 0) {
				lines.push(
					`  Most used shortcuts: ${data.byShortcut
						.slice(0, 10)
						.map((s) => `${s.shortcutId} ${formatCount(s.count)}`)
						.join(', ')}`
				);
			}
			if (active.length > 0) {
				lines.push('  By day (days with activity):');
				for (const day of active) {
					lines.push(
						`    ${formatCalendarDay(day.date)}: ${day.autoRuns} Auto Runs, ${day.wizardRuns} wizard, ${day.resilienceEvents} outages, ${day.autoDriveSent} Auto Drive, ${day.shortcutPresses} shortcuts`
					);
				}
			}
			console.log(lines.join('\n'));
		},
	});
}

interface StatsExportOptions extends RangeOptions {
	format?: string;
	output?: string;
}

const EXPORT_FORMATS = ['csv', 'json'] as const;

/**
 * `maestro-cli stats-export` - the Usage Dashboard's Export button. Main writes
 * the file (JSON, or a zip of CSVs) to `--output`, resolved against the
 * current directory; no save dialog.
 */
export async function statsExport(options: StatsExportOptions): Promise<void> {
	const format = options.format ?? 'csv';
	if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
		handleCommandError(
			new Error(`Invalid format "${format}". Must be one of: ${EXPORT_FORMATS.join(', ')}`),
			options.json
		);
	}
	const output = options.output?.trim();
	if (!output) {
		handleCommandError(new Error('Missing --output <path>'), options.json);
	}
	const filePath = resolveCliPath(output);

	return runStatsRangeCommand<UsageExportResult>({
		options,
		buildPayload: (range) => ({ type: 'stats_export', range, format, path: filePath }),
		responseType: 'stats_export_result',
		timeoutMs: EXPORT_TIMEOUT_MS,
		render: (range, result) => {
			const lines = [`Exported usage data (${result.format}, ${range}) to ${result.path}`];
			for (const [table, rows] of Object.entries(result.rowCounts)) {
				lines.push(`  ${table}: ${formatCount(rows)} rows`);
			}
			for (const note of result.notes) lines.push(`  Note: ${note}`);
			console.log(lines.join('\n'));
		},
	});
}

/** One figure of the film as a line: `Your longest solo: 14.5 hours`. */
function figureLine(label: string, value: number | string, unit: string): string {
	const shown = typeof value === 'number' ? value.toLocaleString('en-US') : value;
	return `    ${label ? `${label}: ` : ''}${shown} ${unit}`;
}

/**
 * `maestro-cli stats-season` - what the Season in Review film is made from: the
 * calendar year's stats, and the cast and figures it shows. Read from the app,
 * by the same function the player calls.
 */
export async function statsSeason(options: { json?: boolean }): Promise<void> {
	try {
		const data = await readFromApp<{ stats: SeasonReviewStats; film: SeasonReviewPlan | null }>(
			{ type: 'get_season_review' },
			'season_review',
			SLOW_READ_TIMEOUT_MS
		);
		if (options.json) {
			console.log(JSON.stringify(data, null, 2));
			return;
		}
		const { stats, film } = data;
		const lines = [
			`Season in Review ${stats.year} (through ${formatCalendarDay(stats.throughDay)})`,
			`  Turns:           ${formatCount(stats.turns)} on ${stats.activeDays} days`,
			`  Agents:          ${formatCount(stats.agents)} in ${formatCount(stats.projects)} projects, ${formatCount(Math.round(stats.agentHours))} agent-hours`,
			`  Auto Run:        ${formatCount(stats.autoRun.tasks)} tasks in ${formatCount(stats.autoRun.runs)} runs, longest ${stats.autoRun.longestHours.toFixed(1)} h`,
			`  Shortcuts:       ${formatCount(stats.shortcuts)}`,
		];
		if (!film) {
			lines.push('  Film:            not yet, the year holds too little to show');
		} else {
			const { loud, solo, climax } = film;
			lines.push(
				`  Film:            The ${film.persona.title}`,
				...film.cast.map((p) => figureLine(`${p.role} ${p.name}`, p.turns, 'turns')),
				figureLine(loud.day.label, loud.day.value, loud.day.unit),
				figureLine(loud.second.label, loud.second.value, loud.second.unit),
				figureLine(solo.label, solo.value, solo.unit),
				...film.tools.map((tool) => figureLine('', tool.value, tool.label)),
				figureLine(climax.first.label, climax.first.value, climax.first.unit),
				figureLine(climax.second.label, climax.second.value, climax.second.unit)
			);
		}
		console.log(lines.join('\n'));
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json, stderrJson: true });
		handleCommandError(error, options.json);
	}
}
