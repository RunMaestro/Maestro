// Version command - report the running Maestro desktop app's version and the git
// commit hash it was built from (the same hash shown in the About modal), how long
// it has been up, plus the CLI's own version, and the OS and architecture the app
// runs on (what a click on About's version plate copies). Queries the app over the WebSocket bridge (get_app_info).
// A headless host (`maestro-cli host`) has no app to ask; its version is the one
// it wrote into the discovery file.

import { readCliServerInfo, isCliServerRunning } from '../../shared/cli-server-discovery';
import { withMaestroClient } from '../services/maestro-client';
import { ExitCode, exitWith } from '../exit-codes';
import { NOT_RUNNING_MESSAGE } from './status';
import { formatAppSystem, type AppDiagnostics } from '../../shared/appDiagnostics';
import { describeAppUptime } from '../../shared/appUptime';

/** `get_app_info`: the app's diagnostics. An older app sends only the first three. */
interface AppInfoResponse extends Partial<AppDiagnostics> {
	type: string;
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
			console.log(NOT_RUNNING_MESSAGE);
		}
		exitWith(ExitCode.NotRunning);
	}

	// The headless host serves no `get_app_info`: it is a build of the CLI, not
	// of the app, and says which in the discovery file it wrote.
	if (info?.hostKind === 'headless') {
		const hostVersion = info.version ?? 'unknown';
		if (options.json) {
			console.log(
				JSON.stringify(
					{ cliVersion, appRunning: false, hostKind: 'headless', hostVersion, hostPid: info.pid },
					null,
					2
				)
			);
		} else {
			console.log(`maestro-cli   ${cliVersion}`);
			console.log(`Maestro host  ${hostVersion} (headless, pid ${info.pid})`);
		}
		return;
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
							arch: res.arch,
							osVersion: res.osVersion,
							electron: res.electron,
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
			const system = formatAppSystem(res);
			if (system) {
				console.log(`System        ${system}${res.electron ? `, Electron ${res.electron}` : ''}`);
			}
		});
	} catch (error) {
		console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		exitWith(ExitCode.NotRunning);
	}
}
