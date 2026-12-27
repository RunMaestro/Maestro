// Cue fleet command - the Cue Dashboard tab for the terminal: runs per hour over
// the last day, the next fires, and what needs attention, plus every pipeline from
// its trigger down (Flows), which the Dashboard leaves to the Pipeline Graph tab.
// `--hour` lists what ran in one hour, which is what clicking a bar shows.

import { withMaestroClient } from '../services/maestro-client';
import { errorFrameMessage, failCommand } from '../services/session-command';
import { exitCodeForError, exitWith } from '../exit-codes';
import {
	HOUR_MS,
	startOfLocalHour,
	type CueFleetResponse,
	type CueFleetSummary,
} from '../../shared/cue/fleet-summary';
import {
	CUE_FLOW_GROUP_LABELS,
	CUE_FLOW_GROUP_ORDER,
	describeNextFire,
	type CueFlowStep,
} from '../../shared/cue/fleet-flows';
import { formatDurationCompact } from '../../shared/duration';
import { formatHourOfDay } from '../../shared/formatters';

interface CueFleetOptions {
	hour?: string;
	heartbeats?: boolean;
	json?: boolean;
}

/** `2026-12-21`, `2026-12-21T14:30`, `2026-12-21 14:30:00Z`, `...+01:00`. */
const ISO_TIMESTAMP =
	/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * Whether the parts name a real calendar day and clock time. V8's Date.parse
 * rolls an impossible one over ("2026-02-30" is March 2), which would list a
 * different hour than the one asked for.
 */
function isRealDateTime(y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): boolean {
	if (m < 1 || m > 12 || d < 1) return false;
	const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
	return d <= daysInMonth && hh <= 23 && mm <= 59 && ss <= 59;
}

/** First instant of the most recent local hour `hour` at or before `nowMs`. */
function mostRecentLocalHour(hour: number, nowMs: number): number | null {
	// Walk back in quarter hours rather than whole hours: a zone whose DST
	// shift is 30 minutes (Lord Howe) has hours that start on the half hour
	// in UTC terms, and an hour-sized step would land mid-hour or skip one.
	const step = 15 * 60_000;
	for (let t = nowMs; t > nowMs - 25 * HOUR_MS; t -= step) {
		if (new Date(t).getHours() !== hour) continue;
		// Minutes back from `t` is the hour's start, except in an hour a
		// spring-forward cut short (Lord Howe skips 02:00-02:30): there the
		// minutes land in the hour before, and the hour starts at the first
		// minute after the gap.
		let start = startOfLocalHour(t);
		while (new Date(start).getHours() !== hour && start < t) start += 60_000;
		return start;
	}
	return null;
}

/**
 * The local hour `--hour` names: `HH` (0-23) is the most recent such hour in
 * the last day, anything else is parsed as a timestamp and rounded down to its
 * hour. `null` when it is neither.
 */
export function resolveFleetHourStart(input: string, nowMs: number = Date.now()): number | null {
	const trimmed = input.trim();
	if (/^\d{1,2}$/.test(trimmed)) {
		const hour = Number(trimmed);
		if (hour > 23) return null;
		return mostRecentLocalHour(hour, nowMs);
	}
	// ISO-shaped only: V8's Date.parse reads loose input such as "-1" or
	// "abc 12" as dates in 2001, which would list the wrong hour silently.
	const iso = ISO_TIMESTAMP.exec(trimmed);
	if (!iso) return null;
	const [y, m, d] = [iso[1], iso[2], iso[3]].map(Number);
	const [hh, mm, ss] = [iso[4], iso[5], iso[6]].map((part) => (part ? Number(part) : 0));
	if (!isRealDateTime(y, m, d, hh, mm, ss)) return null;
	// A bare date is local midnight; Date.parse would read it as UTC midnight.
	if (iso[4] === undefined && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
		return new Date(y, m - 1, d).getTime();
	}
	const ms = Date.parse(trimmed);
	return Number.isFinite(ms) ? startOfLocalHour(ms) : null;
}

function fail(error: unknown, json?: boolean): never {
	const message = error instanceof Error ? error.message : String(error);
	if (json) console.log(JSON.stringify({ success: false, error: message }));
	else console.error(`Error: ${message}`);
	return exitWith(exitCodeForError(error));
}

const STEP_MARK: Record<CueFlowStep['status'], string> = {
	ok: 'ok  ',
	failed: 'FAIL',
	running: 'RUN ',
	stopped: 'STOP',
	'not-reached': '--  ',
	never: '--  ',
	unknown: '??  ',
};

function stepLine(step: CueFlowStep): string {
	const parts = [`[${step.agentNames.join(', ') || 'no agent'}] ${step.label}`];
	if (step.detail) parts.push(`"${step.detail}"`);
	if (!step.enabled) parts.push('off');
	if (step.status === 'failed') parts.push(`failed ${step.consecutiveFailures} runs`);
	if (step.handsOff) parts.push('hands off to another agent');
	if (step.loopsBackTo.length > 0) parts.push(`LOOP back to ${step.loopsBackTo.join(', ')}`);
	if (step.alsoAfter.length > 0) {
		parts.push(`${step.fanIn ? 'also waits for' : 'also runs after'} ${step.alsoAfter.join(', ')}`);
	}
	return parts.join(' · ');
}

function printStep(step: CueFlowStep, depth: number): void {
	const arrow = depth > 0 ? `${'  '.repeat(depth - 1)}-> ` : '';
	console.log(`      ${STEP_MARK[step.status]} ${arrow}${stepLine(step)}`);
	for (const child of step.children) printStep(child, depth + 1);
}

/** Flows: every pipeline from its trigger down, nothing folded. */
function printFlows(summary: CueFleetSummary): void {
	const { flows } = summary;
	console.log(`\nFlows: ${flows.totalPipelines} pipelines · ${flows.chainPipelines} chain`);
	for (const kind of CUE_FLOW_GROUP_ORDER) {
		const group = flows.flows.filter((f) => f.kind === kind);
		if (group.length === 0) continue;
		console.log(`  ${CUE_FLOW_GROUP_LABELS[kind]}`);
		for (const flow of group) {
			// With no run history there is no last fire to tell, and no "never".
			const when =
				flow.nextFireMs !== undefined
					? describeNextFire(flow.nextFireMs, summary.generatedAtMs)
					: flow.lastRunMs !== undefined
						? `last ${formatDurationCompact(summary.generatedAtMs - flow.lastRunMs)} ago`
						: kind === 'orphan' || summary.historyAvailable === false
							? undefined
							: 'never fired';
			const head = [flow.trigger, flow.triggerDetail, when, flow.enabled ? undefined : 'off']
				.filter(Boolean)
				.join(' · ');
			const failed =
				flow.failedAtStep !== undefined && flow.stepCount > 1
					? `, failed at step ${flow.failedAtStep}`
					: '';
			// Step labels can be custom words; the pipeline names say which
			// pipelines the row is, as the old chain list did.
			const pipelines = `${flow.pipelineNames.length === 1 ? 'pipeline' : 'pipelines'} ${flow.pipelineNames.join(', ')}`;
			console.log(
				`    ${head}  (${flow.stepCount} step${flow.stepCount === 1 ? '' : 's'}${failed}) · ${pipelines}`
			);
			for (const step of flow.steps) printStep(step, 0);
		}
	}
}

function printSummary(summary: CueFleetSummary, heartbeats: boolean): void {
	const { totals } = summary;
	const historyUnavailable = summary.historyAvailable === false;
	const runs = totals.work.runs + (heartbeats ? totals.heartbeat.runs : 0);
	const failing = summary.attention.find((g) => g.kind === 'failing')?.items.length ?? 0;
	// Same counts as the Dashboard strip: a failure under its alert threshold is
	// named beside "failing", never folded into it.
	const lastRunFailed =
		summary.attention.find((g) => g.kind === 'failed-last-run')?.items.length ?? 0;
	const runsPart = historyUnavailable
		? 'run history unavailable'
		: `${runs} runs, last 24h${heartbeats ? '' : ` (+${totals.heartbeat.runs} heartbeats)`}`;
	console.log(
		`${summary.pipelineCount} pipelines · ${summary.agentCount} agents · ${runsPart} · ${summary.running} running · ${summary.queued} queued${lastRunFailed ? ` · ${lastRunFailed} failed last run` : ''} · ${failing} failing`
	);
	if (!summary.engineEnabled) console.log('Cue engine is off: nothing below will fire.');
	if (historyUnavailable) {
		console.log(
			'Run history is unavailable: the Cue database could not be read. Past hours below are not counted.'
		);
	}

	console.log('\nWhen it runs (last 24h, local time)');
	for (const hour of summary.hours) {
		const count = hour.work.runs + (heartbeats ? hour.heartbeat.runs : 0);
		const failed = hour.work.failed + (heartbeats ? hour.heartbeat.failed : 0);
		if (count === 0) continue;
		console.log(
			`  ${formatHourOfDay(hour.hour).padStart(5)}  ${String(count).padStart(5)} runs${
				failed > 0 ? `  ${failed} failed` : ''
			}`
		);
	}
	const upcoming = summary.upcomingFires.filter((f) => heartbeats || !f.heartbeat);
	console.log(`\nNext 8h, from schedules${upcoming.length === 0 ? ': nothing scheduled' : ''}`);
	for (const fire of upcoming) {
		const when = new Date(fire.firstAtMs).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
		});
		const times = fire.fires > 1 ? ` x${fire.fires}` : '';
		console.log(`  ${when}  ${fire.pipelineName} / ${fire.subscriptionName}${times}`);
	}

	printFlows(summary);

	console.log('\nNeeds attention');
	if (summary.attention.length === 0) console.log('  All good.');
	for (const group of summary.attention) {
		console.log(`  ${String(group.items.length).padStart(3)}  ${group.label}`);
		for (const item of group.items) {
			const what = item.subscriptionName
				? `${item.pipelineName ? `${item.pipelineName} / ` : ''}${item.subscriptionName}`
				: item.sessionName;
			console.log(`         ${what} (${item.sessionName}): ${item.detail}`);
		}
	}
}

export async function cueFleet(options: CueFleetOptions): Promise<void> {
	let hourStartMs: number | undefined;
	if (options.hour !== undefined) {
		const resolved = resolveFleetHourStart(options.hour);
		if (resolved === null) {
			failCommand(
				`--hour expects an hour 0-23 or a timestamp, got "${options.hour}"`,
				options.json
			);
		}
		hourStartMs = resolved;
	}

	let reply: Partial<CueFleetResponse> & Record<string, unknown>;
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand(
				{ type: 'get_cue_fleet', hourStartMs, includeHeartbeats: options.heartbeats === true },
				'cue_fleet'
			)
		);
	} catch (error) {
		fail(error, options.json);
	}
	const frameError = errorFrameMessage(reply);
	if (frameError) failCommand(frameError, options.json);
	if (!reply.summary) failCommand('The app sent no fleet summary', options.json);

	if (options.json) {
		console.log(
			JSON.stringify(
				{ summary: reply.summary, ...(reply.hourRuns ? { hourRuns: reply.hourRuns } : {}) },
				null,
				2
			)
		);
		return;
	}

	if (hourStartMs !== undefined) {
		const runs = reply.hourRuns ?? [];
		const from = new Date(hourStartMs);
		console.log(
			`What ran ${from.toLocaleDateString()} ${formatHourOfDay(from.getHours())}${
				options.heartbeats ? '' : ' (heartbeats hidden; --heartbeats shows them)'
			}`
		);
		if (reply.summary.historyAvailable === false) {
			console.log(
				'  Run history is unavailable: the Cue database could not be read, so what ran in this hour is unknown.'
			);
			return;
		}
		if (runs.length === 0) console.log('  Nothing ran.');
		for (const run of runs) {
			const failed = run.failed > 0 ? `  ${run.failed} failed` : '';
			console.log(
				`  ${String(run.runs).padStart(5)}x  ${run.pipelineName || '(not in any cue.yaml)'} / ${
					run.subscriptionName
				} on ${run.sessionName}  ${formatDurationCompact(run.runtimeMs)}${failed}`
			);
		}
		return;
	}
	printSummary(reply.summary, options.heartbeats === true);
}
