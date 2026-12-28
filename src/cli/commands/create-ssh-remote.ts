// Create SSH remote command - add a new SSH remote configuration

import * as crypto from 'crypto';
import { readSshRemotesForEdit, writeSshRemotes, writeSettingValueIn } from '../services/storage';
import { formatSuccess } from '../output/formatter';
import { failCommand } from '../services/session-command';
import type { SshRemoteConfig } from '../../shared/types';
import { parseSshOptionAssignments } from '../../shared/sshOptions';
import { parseCliBool } from '../utils/parse';
import { federationFieldFor, isFederationRemote } from '../../shared/federationRemote';

/** Validate a CLI `--port` string (1-65535), exiting on invalid input. */
export function parseSshPort(raw: string, json?: boolean): number {
	const port = parseInt(raw, 10);
	if (isNaN(port) || port < 1 || port > 65535) {
		failCommand('--port must be a number between 1 and 65535', json);
	}
	return port;
}

/**
 * Parse repeated `KEY=VALUE` entries into a record.
 * Splits on the first `=` only, so a value may contain more of them.
 */
export function parseEnvAssignments(
	entries: string[],
	flag: string,
	json?: boolean
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const entry of entries) {
		const eqIndex = entry.indexOf('=');
		if (eqIndex === -1) {
			failCommand(`Invalid ${flag} format "${entry}". Expected KEY=VALUE`, json);
		}
		result[entry.slice(0, eqIndex)] = entry.slice(eqIndex + 1);
	}
	return result;
}

/** Parse an `on`/`off` CLI boolean flag, exiting via `failCommand` on error. */
export function parseBoolFlag(raw: string, flag: string, json?: boolean): boolean {
	try {
		return parseCliBool(raw, flag);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), json);
	}
}

/** Print the shared human-readable header & footer lines for SSH remote mutations. */
export function printSshRemoteDetails(
	config: SshRemoteConfig,
	options: {
		verb: 'Created' | 'Updated';
		sshOptionsEntries: Array<[string, string]>;
		showDisabled?: boolean;
		setDefault?: boolean;
	}
): void {
	console.log(formatSuccess(`${options.verb} SSH remote "${config.name}"`));
	console.log(`  ID:   ${config.id}`);
	console.log(
		`  Host: ${config.username ? `${config.username}@` : ''}${config.host}${config.port !== 22 ? `:${config.port}` : ''}`
	);
	if (config.useSshConfig) console.log(`  Mode: ssh-config`);
	for (const [key, value] of options.sshOptionsEntries) {
		console.log(`  -o    ${key}=${value}`);
	}
	if (options.showDisabled) {
		for (const key of Object.keys(config.sshOptionsDisabled ?? {})) {
			console.log(`  -o    ${key} (off)`);
		}
		for (const key of Object.keys(config.remoteEnvDisabled ?? {})) {
			console.log(`  env   ${key} (off)`);
		}
	}
	if (!isFederationRemote(config)) console.log(`  Federation: off`);
	if (config.keepTurnsOnDisconnect) console.log(`  Keep turns: on`);
	if (options.setDefault) console.log(`  Set as default`);
}

interface CreateSshRemoteOptions {
	host: string;
	port?: string;
	username?: string;
	key?: string;
	env?: string[];
	sshOption?: string[];
	sshConfig?: boolean;
	disabled?: boolean;
	setDefault?: boolean;
	/** `on` / `off`: Federation for this remote; `off` is the only value stored */
	federation?: string;
	/** `on` / `off`: keep turns running when the connection drops; only `on` is stored */
	keepTurns?: string;
	json?: boolean;
}

export function createSshRemote(name: string, options: CreateSshRemoteOptions): void {
	if (!options.host) failCommand('Missing required --host', options.json);

	const port = options.port !== undefined ? parseSshPort(options.port, options.json) : 22;
	const remoteEnv =
		options.env && options.env.length > 0
			? parseEnvAssignments(options.env, '--env', options.json)
			: undefined;

	// Parse extra `ssh -o` options (ProxyCommand for a tunnelled host, a longer
	// ConnectTimeout, a ProxyJump bastion, ...)
	const parsedSshOptions = parseSshOptionAssignments(options.sshOption);
	if (parsedSshOptions.error) failCommand(parsedSshOptions.error, options.json);

	const federation =
		options.federation !== undefined
			? parseBoolFlag(options.federation, '--federation', options.json)
			: undefined;
	const keepTurnsOnDisconnect =
		options.keepTurns !== undefined
			? parseBoolFlag(options.keepTurns, '--keep-turns', options.json)
			: false;

	const config: SshRemoteConfig = {
		id: crypto.randomUUID(),
		name,
		host: options.host,
		port,
		username: options.username || '',
		privateKeyPath: options.key || '',
		remoteEnv,
		sshOptions: parsedSshOptions.options,
		enabled: !options.disabled,
		useSshConfig: options.sshConfig || undefined,
		sshConfigHost: options.sshConfig ? options.host : undefined,
		// Stored only when on, so a remote that never opted in carries no trace.
		// Federation is opportunistic: only an opt-out is stored.
		federation: federationFieldFor(federation !== false),
		// Off by default, and stored only when on.
		keepTurnsOnDisconnect: keepTurnsOnDisconnect || undefined,
	};

	if (!config.name.trim()) failCommand('Name cannot be empty', options.json);
	if (!config.host.trim()) failCommand('Host cannot be empty', options.json);

	const { remotes, dir } = readSshRemotesForEdit();
	remotes.push(config);
	writeSshRemotes(remotes, dir);

	if (options.setDefault) {
		writeSettingValueIn(dir, 'defaultSshRemoteId', config.id);
	}

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				id: config.id,
				name: config.name,
				host: config.host,
				federation: isFederationRemote(config),
				keepTurnsOnDisconnect: config.keepTurnsOnDisconnect === true,
			})
		);
		return;
	}
	printSshRemoteDetails(config, {
		verb: 'Created',
		sshOptionsEntries: Object.entries(config.sshOptions ?? {}),
		setDefault: options.setDefault,
	});
}
