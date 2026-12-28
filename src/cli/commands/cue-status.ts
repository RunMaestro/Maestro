// Cue status command - report whether the Cue engine is running, blocked by a
// lease, or failed to start (its database would not open)

import { withMaestroClient } from '../services/maestro-client';
import { exitIfMaestroNotRunning } from '../services/session-command';
import { isCueStartFailureReason } from '../../shared/cue/lease-reason';

interface CueStatusOptions {
	json?: boolean;
}

interface CueStatusResponse {
	type: string;
	enabled: boolean;
	leaseBlockedReason: string | null;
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

		if (options.json) {
			console.log(JSON.stringify({ enabled, leaseBlockedReason }, null, 2));
		} else if (enabled) {
			console.log('Cue engine: running');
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
