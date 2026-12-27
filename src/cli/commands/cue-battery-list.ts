/**
 * `maestro-cli cue battery` with no subscription: what every subscription does
 * while this computer runs on battery, and why. The same list as the Battery
 * tab of the Cue modal, from the same engine call.
 */

import { withMaestroClient } from '../services/maestro-client';
import { errorFrameMessage, failCommand, failFromError } from '../services/session-command';
import { CUE_EVENT_LABELS } from '../../shared/cue/cue-summary';
import { describeCueBatteryWaiting } from '../../shared/cue/battery-hold';
import {
	CUE_BATTERY_LIST_DAYS,
	describeCueBatteryList,
	groupCueBatteryRows,
	type CueBatteryList,
	type CueBatteryListRow,
} from '../../shared/cue/battery-list';
import { formatDurationCompact } from '../../shared/duration';
import { formatCountNoun } from '../../shared/formatters';

function printRow(row: CueBatteryListRow): void {
	const own = row.onBattery ? `  [on_battery: ${row.onBattery}]` : '';
	console.log(`    ${row.waits ? 'waits' : 'runs '}  ${row.name}${own}`);
	const cost =
		row.runs > 0
			? `  |  ${formatCountNoun(row.runs, 'run')}, ${formatDurationCompact(row.runtimeMs)}`
			: '';
	console.log(
		`           ${CUE_EVENT_LABELS[row.eventType] ?? row.eventType}, ${row.action}  |  ${row.reason}${cost}`
	);
	if (row.startsAgents) console.log(`           ! ${row.startsAgents} while on battery`);
	if (row.waiting) console.log(`           ${describeCueBatteryWaiting(row.waiting)}`);
}

export async function printCueBatteryList(options: {
	agentId?: string;
	json?: boolean;
}): Promise<void> {
	let reply: { list?: CueBatteryList } & Record<string, unknown>;
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand({ type: 'get_cue_battery' }, 'cue_battery')
		);
	} catch (error) {
		failFromError(error, options.json);
	}
	const frameError = errorFrameMessage(reply);
	if (frameError) failCommand(frameError, options.json);
	if (!reply.list) failCommand('The app sent no battery list', options.json);

	const list: CueBatteryList = options.agentId
		? { ...reply.list, rows: reply.list.rows.filter((row) => row.sessionId === options.agentId) }
		: reply.list;
	if (options.json) {
		console.log(JSON.stringify(list, null, 2));
		return;
	}
	console.log(describeCueBatteryList(list));
	if (list.rows.length === 0) {
		console.log('No Cue subscriptions are switched on.');
		return;
	}
	console.log(`Runs and run time cover the last ${CUE_BATTERY_LIST_DAYS} days.`);
	for (const pipeline of groupCueBatteryRows(list.rows)) {
		console.log(`\n${pipeline.pipelineName}`);
		for (const agent of pipeline.agents) {
			console.log(`  ${agent.sessionName}`);
			agent.rows.forEach(printRow);
		}
	}
	const starters = list.rows.filter((row) => row.startsAgents);
	if (starters.length > 0) {
		console.log(
			`\n! ${formatCountNoun(starters.length, 'command')} still start${starters.length === 1 ? 's' : ''} agents on battery. Make one wait: maestro-cli cue battery "<name>" --mode hold`
		);
	}
}
