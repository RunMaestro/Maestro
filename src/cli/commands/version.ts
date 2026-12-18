// Version command - report the running Maestro desktop app's version, the git
// commit hash it was built from (the same hash shown in the About modal), and how
// long it has been up, plus the CLI's own version. Queries the app over the
// WebSocket bridge (get_app_info).

import { readCliServerInfo, isCliServerRunning } from '../../shared/cli-server-discovery';
import { withMaestroClient } from '../services/maestro-client';
import { ExitCode } from '../exit-codes';
import { describeAppUptime } from '../../shared/appUptime';

interface AppInfoResponse {
	type: string;
	version?: string;
	commitHash?: string;
	platform?: string;
	/** When the app started (ms since epoch). Absent from apps older than this field. */
	startedAt?: number;
}

interface VersionOptions {
	json?: boolean;
}

export async function version(cliVersion: string, options: VersionOptions = {}): Promise<void> {
	const info = readCliServerInfo();
	const running = !!info && isCliServerRunning();

	if (!running) {
		// The app isn't reachable - still report the CLI's own version rather than fail.
		if (options.json) {
			console.log(JSON.stringify({ cliVersion, appRunning: false }, null, 2));
		} else {
			console.log(`maestro-cli ${cliVersion}`);
			console.log('Maestro desktop app is not running');
		}
		process.exit(ExitCode.NotRunning);
	}

	try {
		await withMaestroClient(async (client) => {
			const res = await client.sendCommand<AppInfoResponse>({ type: 'get_app_info' }, 'app_info');
			const appVersion = res.version ?? 'unknown';
			const commitHash = res.commitHash || '';
			const uptime = typeof res.startedAt === 'number' ? describeAppUptime(res.startedAt) : null;

			if (options.json) {
				console.log(
					JSON.stringify(
						{
							cliVersion,
							appRunning: true,
							appVersion,
							commitHash,
							platform: res.platform,
							startedAt: res.startedAt,
							uptimeSeconds: uptime ? Math.floor(uptime.uptimeMs / 1000) : undefined,
						},
						null,
						2
					)
				);
				return;
			}

			console.log(`maestro-cli   ${cliVersion}`);
			console.log(`Maestro app   ${appVersion}${commitHash ? ` (${commitHash})` : ''}`);
			if (uptime) {
				console.log(`Uptime        ${uptime.duration} (since ${uptime.since})`);
			}
			if (!commitHash) {
				console.log('(commit hash unavailable for this build)');
			}
		});
	} catch (error) {
		console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(ExitCode.NotRunning);
	}
}
