// Cue status command - report whether the Cue engine is running, blocked by a
// lease, or failed to start (its database would not open), and what it keeps
// waiting for power

import { withMaestroClient } from '../services/maestro-client';
import { exitIfMaestroNotRunning } from '../services/session-command';
import { describeCueBatteryWaiting, type CueBatteryStatus } from '../../shared/cue/battery-hold';
import { formatCountNoun } from '../../shared/formatters';
import { isCueStartFailureReason } from '../../shared/cue/lease-reason';

interface CueStatusOptions {
	json?: boolean;
}

interface CueStatusResponse {
	type: string;
	enabled: boolean;
	leaseBlockedReason: string | null;
	/** Absent from a build that predates the battery hold; null with no engine. */
	battery?: CueBatteryStatus | null;
}

function printBattery(battery: CueBatteryStatus): void {
	console.log(
		`Save battery: ${battery.saveBattery ? 'on' : 'off'} (this computer is ${battery.onBattery ? 'on battery' : 'plugged in'})`
	);
	if (battery.subscriptions > 0) {
		console.log(
			`Waiting for power: ${formatCountNoun(battery.subscriptions, 'subscription')} (see \`cue battery\`)`
		);
	}
	for (const waiting of battery.waiting) {
		console.log(
			`  ${waiting.subscriptionName} (${waiting.sessionName}): ${describeCueBatteryWaiting(waiting)}. ${waiting.reason}`
		);
	}
}

export async function cueStatus(options: CueStatusOptions): Promise<void> {
	try {
		const result = await withMaestroClient(async (client) => {
			return client.sendCommand<CueStatusResponse>(
				{
					type: 'get_cue_status',
				},
				'cue_status'
			);
		});

		const enabled = Boolean(result.enabled);
		const leaseBlockedReason = result.leaseBlockedReason ?? null;
		const battery = result.battery ?? null;

		if (options.json) {
			console.log(JSON.stringify({ enabled, leaseBlockedReason, battery }, null, 2));
		} else if (enabled) {
			console.log('Cue engine: running');
			if (battery) printBattery(battery);
		} else if (leaseBlockedReason && isCueStartFailureReason(leaseBlockedReason)) {
			console.log(`Cue engine: failed to start. ${leaseBlockedReason}.`);
		} else if (leaseBlockedReason) {
			console.log(`Cue engine: blocked (${leaseBlockedReason})`);
		} else {
			console.log('Cue engine: stopped');
		}
	} catch (error) {
		// An absent desktop app exits ExitCode.NotRunning (3), like every other verb.
		exitIfMaestroNotRunning(error, { json: options.json, jsonExtra: { type: 'error' } });
		if (options.json) {
			console.log(
				JSON.stringify({
					type: 'error',
					error: error instanceof Error ? error.message : String(error),
				})
			);
		} else {
			console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		}
		process.exit(1);
	}
}
