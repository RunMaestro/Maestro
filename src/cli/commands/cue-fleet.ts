// Cue fleet command - the Cue Dashboard tab for the terminal: runs per hour over
// the last day, the next fires, what triggers what, and what needs attention.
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
import { formatDurationCompact } from '../../shared/duration';
import { formatHourOfDay } from '../../shared/formatters';

interface CueFleetOptions {
	hour?: string;
	heartbeats?: boolean;
	json?: boolean;
}

/** `2026-12-21`, `2026-12-21T14:30`, `2026-12-21 14:30:00Z`, `...+01:00`. */
const ISO_TIMESTAMP =
	/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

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
		let start = startOfLocalHour(nowMs);
		for (let i = 0; i < 25 && new Date(start).getHours() !== hour; i++) start -= HOUR_MS;
		return new Date(start).getHours() === hour ? start : null;
	}
	// ISO-shaped only: V8's Date.parse reads loose input such as "-1" or
	// "abc 12" as dates in 2001, which would list the wrong hour silently.
	if (!ISO_TIMESTAMP.test(trimmed)) return null;
	// A bare date is local midnight; Date.parse would read it as UTC midnight.
	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	if (dateOnly) {
		const [, y, m, d] = dateOnly.map(Number);
		const local = new Date(y, m - 1, d);
		return local.getDate() === d ? local.getTime() : null;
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

function printSummary(summary: CueFleetSummary, heartbeats: boolean): void {
	const { totals } = summary;
	const runs = totals.work.runs + (heartbeats ? totals.heartbeat.runs : 0);
	const failing = summary.attention.find((g) => g.kind === 'failing')?.items.length ?? 0;
	console.log(
		`${summary.pipelineCount} pipelines · ${summary.agentCount} agents · ${runs} runs, last 24h${
			heartbeats ? '' : ` (+${totals.heartbeat.runs} heartbeats)`
		} · ${summary.running} running · ${summary.queued} queued · ${failing} failing`
	);
	if (!summary.engineEnabled) console.log('Cue engine is off: nothing below will fire.');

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

	const { chains } = summary;
	console.log(
		`\nWhat triggers what: ${chains.chainingPipelines} of ${chains.totalPipelines} pipelines chain`
	);
	for (const chain of chains.chains) {
		const label = (id: string) => chain.nodes.find((n) => n.id === id)?.label ?? id;
		console.log(`  ${chain.pipelineNames.join(', ')}${chain.hasCycle ? '  LOOP' : ''}`);
		if (chain.edges.length === 0) {
			for (const node of chain.nodes) {
				console.log(`    ${node.label} fans out to ${node.agentNames.length} agents`);
			}
		}
		for (const edge of chain.edges) {
			const seen = edge.observedRuns > 0 ? `  (${edge.observedRuns} runs, 7d)` : '';
			const how = edge.declared ? '' : '  [observed, not declared]';
			console.log(
				`    ${label(edge.from)} -> ${label(edge.to)}${edge.inCycle ? '  [cycle]' : ''}${seen}${how}`
			);
		}
	}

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
