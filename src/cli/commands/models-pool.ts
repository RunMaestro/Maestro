// `maestro-cli models pool status|set|add|remove` - the Maestro Pool: the user's
// own desktops running background text tasks for each other.
//
//   status   what each member offers now, and every model the pool can run. Asks
//            the members, so it needs the desktop app.
//   set      --share on|off, --hold-on-battery on|off
//   add      let this computer ask an SSH remote
//   remove   stop asking it
//
// Who shares with whom belongs to this machine alone, so it is changed through the
// desktop app, by the function the Maestro Pool card calls. Only
// --hold-on-battery is an ordinary setting that works with the app closed.

import { ExitCode } from '../exit-codes';
import { formatPoolReport, formatSuccess } from '../output/formatter';
import { withMaestroClient } from '../services/maestro-client';
import { failCommand, failFromError } from '../services/session-command';
import { readPoolSettings } from '../services/local-model-settings';
import { readSshRemotes, resolveSshRemoteId, writeSettingValue } from '../services/storage';
import { parseCliBool } from '../utils/parse';
import type { PoolReport, PoolSettings, PoolSettingsChange } from '../../shared/local-models/pool';

/** A member that has to be dialed first can take a minute, one after another. */
const STATUS_TIMEOUT_MS = 5 * 60_000;

interface JsonOption {
	json?: boolean;
}

export async function modelsPoolStatus(options: JsonOption): Promise<void> {
	let reply: { success: boolean; error?: string; report?: PoolReport };
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand(
				{ type: 'local_models_pool_status' },
				'local_models_pool_status_result',
				STATUS_TIMEOUT_MS
			)
		);
	} catch (error) {
		failFromError(error, options.json);
	}
	if (!reply.success || !reply.report) {
		failCommand(reply.error || 'The desktop app sent no pool report.', options.json);
	}
	if (options.json) console.log(JSON.stringify({ success: true, ...reply.report }));
	else console.log(formatPoolReport(reply.report));
}

function readSwitch(value: string, flag: string, json: boolean | undefined): boolean {
	try {
		return parseCliBool(value, flag);
	} catch (error) {
		failCommand((error as Error).message, json, ExitCode.InvalidUsage);
	}
}

interface SetOptions extends JsonOption {
	share?: string;
	holdOnBattery?: string;
}

/** Change this computer's part in the pool through the desktop app, and answer it as saved. */
async function changeSettings(
	change: PoolSettingsChange,
	json: boolean | undefined
): Promise<PoolSettings> {
	let reply: { success: boolean; error?: string; settings?: PoolSettings };
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand({ type: 'local_models_pool_set', change }, 'local_models_pool_set_result')
		);
	} catch (error) {
		failFromError(error, json);
	}
	if (!reply.success || !reply.settings) {
		failCommand(reply.error || 'The desktop app did not save the change.', json);
	}
	return reply.settings;
}

export async function modelsPoolSet(options: SetOptions): Promise<void> {
	const { json } = options;
	if (options.share === undefined && options.holdOnBattery === undefined) {
		failCommand(
			'Nothing to change. Pass --share or --hold-on-battery.',
			json,
			ExitCode.InvalidUsage
		);
	}
	// Both are read before either is written, so a bad value changes nothing.
	const share =
		options.share === undefined ? undefined : readSwitch(options.share, '--share', json);
	const holdOnBattery =
		options.holdOnBattery === undefined
			? undefined
			: readSwitch(options.holdOnBattery, '--hold-on-battery', json);

	const done: string[] = [];
	let settings: PoolSettings | undefined;
	if (share !== undefined) {
		settings = await changeSettings({ share }, json);
		done.push(
			share ? 'This computer shares its models' : 'This computer does not share its models'
		);
	}
	if (holdOnBattery !== undefined) {
		writeSettingValue('localModelsHoldOnBattery', holdOnBattery);
		done.push(
			holdOnBattery
				? 'Background model work waits for power on battery'
				: 'Background model work runs on battery'
		);
	}
	if (json) {
		console.log(
			JSON.stringify({
				success: true,
				...(settings ?? readPoolSettings()),
				...(holdOnBattery !== undefined ? { holdOnBattery } : {}),
			})
		);
		return;
	}
	for (const line of done) console.log(formatSuccess(line));
}

async function changeMember(ref: string, included: boolean, options: JsonOption): Promise<void> {
	let remoteId: string;
	if (!included && readPoolSettings().members.includes(ref)) {
		// A member whose SSH remote was deleted still has to be removable by its id.
		remoteId = ref;
	} else {
		try {
			remoteId = resolveSshRemoteId(ref);
		} catch (error) {
			failCommand((error as Error).message, options.json, ExitCode.InvalidUsage);
		}
	}
	const next = await changeSettings({ member: { remoteId, included } }, options.json);
	const name = readSshRemotes().find((remote) => remote.id === remoteId)?.name ?? remoteId;
	if (options.json) {
		console.log(JSON.stringify({ success: true, remoteId, name, ...next }));
		return;
	}
	console.log(
		formatSuccess(
			included
				? `This computer may ask ${name}. It answers once sharing is on there.`
				: `This computer no longer asks ${name}`
		)
	);
}

export async function modelsPoolAdd(remote: string, options: JsonOption): Promise<void> {
	await changeMember(remote, true, options);
}

export async function modelsPoolRemove(remote: string, options: JsonOption): Promise<void> {
	await changeMember(remote, false, options);
}
