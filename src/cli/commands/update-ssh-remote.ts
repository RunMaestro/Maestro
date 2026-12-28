// Update SSH remote command - edit an existing SSH remote configuration

import {
	readSshRemotesForEdit,
	writeSshRemotes,
	resolveSshRemoteId,
	writeSettingValueIn,
} from '../services/storage';
import { failCommand } from '../services/session-command';
import type { SshRemoteConfig } from '../../shared/types';
import {
	normalizeSshOptions,
	parseSshOptionAssignments,
	resolveSshOptions,
} from '../../shared/sshOptions';
import { setKeysParked, type ParkedRecordPair } from '../../shared/parkedRecords';
import { federationFieldFor, isFederationRemote } from '../../shared/federationRemote';
import {
	parseBoolFlag,
	parseEnvAssignments,
	parseSshPort,
	printSshRemoteDetails,
} from './create-ssh-remote';

interface UpdateSshRemoteOptions {
	name?: string;
	host?: string;
	port?: string;
	username?: string;
	key?: string;
	env?: string[];
	clearEnv?: boolean;
	disableEnv?: string[];
	enableEnv?: string[];
	sshOption?: string[];
	clearSshOptions?: boolean;
	disableSshOption?: string[];
	enableSshOption?: string[];
	sshConfig?: string;
	enabled?: string;
	/** `on` / `off`: Federation for this remote; `off` is the only value stored */
	federation?: string;
	/** `on` / `off`: keep turns running when the connection drops; only `on` is stored */
	keepTurns?: string;
	setDefault?: boolean;
	json?: boolean;
}

/** Keys of `SshRemoteConfig` holding a `Record<string, string>` pair half. */
type RecordField = 'remoteEnv' | 'remoteEnvDisabled' | 'sshOptions' | 'sshOptionsDisabled';

/**
 * Apply the `--disable-*` / `--enable-*` flags - the CLI's spelling of the eye
 * button in the SSH remote dialog.
 *
 * Disable runs FIRST so a single command can swap which of two keys is live
 * without the enable being undone by the disable in the same pass.
 */
function applyParkChanges(
	config: SshRemoteConfig,
	activeField: RecordField,
	parkedField: RecordField,
	disableKeys?: string[],
	enableKeys?: string[]
): void {
	if (!disableKeys?.length && !enableKeys?.length) return;

	let pair: ParkedRecordPair = { active: config[activeField], parked: config[parkedField] };
	if (disableKeys?.length) pair = setKeysParked(pair, disableKeys, true);
	if (enableKeys?.length) pair = setKeysParked(pair, enableKeys, false);

	config[activeField] = pair.active;
	config[parkedField] = pair.parked;
}

export function updateSshRemote(remoteId: string, options: UpdateSshRemoteOptions): void {
	let resolvedId: string;
	try {
		resolvedId = resolveSshRemoteId(remoteId);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}

	const { remotes, dir } = readSshRemotesForEdit();
	const index = remotes.findIndex((r) => r.id === resolvedId);
	if (index === -1) {
		failCommand(`SSH remote not found: ${resolvedId}`, options.json);
	}

	const existing = remotes[index];
	const updated: SshRemoteConfig = { ...existing };

	if (options.name !== undefined) {
		if (!options.name.trim()) failCommand('Name cannot be empty', options.json);
		updated.name = options.name.trim();
	}

	if (options.host !== undefined) {
		if (!options.host.trim()) failCommand('Host cannot be empty', options.json);
		updated.host = options.host.trim();
	}

	if (options.port !== undefined) {
		updated.port = parseSshPort(options.port, options.json);
	}

	// Empty string is a meaningful value for both: it clears the override and
	// hands the decision back to ~/.ssh/config or ssh-agent.
	if (options.username !== undefined) updated.username = options.username.trim();
	if (options.key !== undefined) updated.privateKeyPath = options.key.trim();

	if (options.sshConfig !== undefined) {
		const useSshConfig = parseBoolFlag(options.sshConfig, '--ssh-config', options.json);
		updated.useSshConfig = useSshConfig || undefined;
		updated.sshConfigHost = useSshConfig ? updated.host : undefined;
	}

	if (options.enabled !== undefined) {
		updated.enabled = parseBoolFlag(options.enabled, '--enabled', options.json);
	}

	if (options.federation !== undefined) {
		// Federation is opportunistic: only an opt-out is stored.
		updated.federation = federationFieldFor(
			parseBoolFlag(options.federation, '--federation', options.json)
		);
	}

	if (options.keepTurns !== undefined) {
		// Stored only when on, so a remote that never opted in carries no trace.
		updated.keepTurnsOnDisconnect =
			parseBoolFlag(options.keepTurns, '--keep-turns', options.json) || undefined;
	}

	// Env and -o options MERGE by default so a single edit does not silently drop
	// the rest of the set; --clear-* is the explicit way to start over.
	// --clear-* wipes BOTH records: "remove all" that left parked entries behind
	// would leave invisible state a later --enable-* could resurrect.
	if (options.clearEnv) {
		updated.remoteEnv = undefined;
		updated.remoteEnvDisabled = undefined;
	}
	if (options.env && options.env.length > 0) {
		const parsed = parseEnvAssignments(options.env, '--env', options.json);
		const merged = { ...(updated.remoteEnv ?? {}), ...parsed };
		updated.remoteEnv = Object.keys(merged).length > 0 ? merged : undefined;
	}
	applyParkChanges(
		updated,
		'remoteEnv',
		'remoteEnvDisabled',
		options.disableEnv,
		options.enableEnv
	);

	if (options.clearSshOptions) {
		updated.sshOptions = undefined;
		updated.sshOptionsDisabled = undefined;
	}
	if (options.sshOption && options.sshOption.length > 0) {
		const parsed = parseSshOptionAssignments(options.sshOption);
		if (parsed.error) failCommand(parsed.error, options.json);
		updated.sshOptions = normalizeSshOptions({ ...(updated.sshOptions ?? {}), ...parsed.options });
	}
	applyParkChanges(
		updated,
		'sshOptions',
		'sshOptionsDisabled',
		options.disableSshOption,
		options.enableSshOption
	);

	remotes[index] = updated;
	writeSshRemotes(remotes, dir);

	if (options.setDefault) {
		writeSettingValueIn(dir, 'defaultSshRemoteId', updated.id);
	}

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				id: updated.id,
				name: updated.name,
				host: updated.host,
				port: updated.port,
				username: updated.username,
				enabled: updated.enabled,
				useSshConfig: updated.useSshConfig || false,
				sshOptions: updated.sshOptions ?? {},
				// Parked entries are reported so an agent can see what is available to
				// switch back on; they are never part of the resolved set below.
				sshOptionsDisabled: updated.sshOptionsDisabled ?? {},
				remoteEnvDisabled: updated.remoteEnvDisabled ?? {},
				// What ssh will actually receive, defaults included - the point of an
				// override is usually to change one of those, so echoing only the
				// overrides would not answer "did my ConnectTimeout take effect?"
				resolvedSshOptions: resolveSshOptions(updated.sshOptions),
				federation: isFederationRemote(updated),
				keepTurnsOnDisconnect: updated.keepTurnsOnDisconnect === true,
			})
		);
		return;
	}

	printSshRemoteDetails(updated, {
		verb: 'Updated',
		sshOptionsEntries: Object.entries(resolveSshOptions(updated.sshOptions)),
		showDisabled: true,
		setDefault: options.setDefault,
	});
}
