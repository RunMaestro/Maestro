// Create SSH remote command - add a new SSH remote configuration

import * as crypto from 'crypto';
import { readSshRemotesForEdit, writeSshRemotes, writeSettingValueIn } from '../services/storage';
import { formatError, formatSuccess } from '../output/formatter';
import type { SshRemoteConfig } from '../../shared/types';
import { parseSshOptionAssignments } from '../../shared/sshOptions';
import { ExitCode, exitWith } from '../exit-codes';
import { parseCliBool } from '../utils/parse';
import { federationFieldFor, isFederationRemote } from '../../shared/federationRemote';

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
	// Validate host
	if (!options.host) {
		const msg = 'Missing required --host';
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		exitWith(ExitCode.GeneralError);
	}

	// Parse port
	let port = 22;
	if (options.port !== undefined) {
		port = parseInt(options.port, 10);
		if (isNaN(port) || port < 1 || port > 65535) {
			const msg = '--port must be a number between 1 and 65535';
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			exitWith(ExitCode.GeneralError);
		}
	}

	// Parse environment variables
	let remoteEnv: Record<string, string> | undefined;
	if (options.env && options.env.length > 0) {
		remoteEnv = {};
		for (const entry of options.env) {
			const eqIndex = entry.indexOf('=');
			if (eqIndex === -1) {
				const msg = `Invalid --env format "${entry}". Expected KEY=VALUE`;
				if (options.json) {
					console.log(JSON.stringify({ success: false, error: msg }));
				} else {
					console.error(formatError(msg));
				}
				exitWith(ExitCode.GeneralError);
			}
			remoteEnv[entry.slice(0, eqIndex)] = entry.slice(eqIndex + 1);
		}
	}

	// Parse extra `ssh -o` options (ProxyCommand for a tunnelled host, a longer
	// ConnectTimeout, a ProxyJump bastion, ...)
	const parsedSshOptions = parseSshOptionAssignments(options.sshOption);
	if (parsedSshOptions.error) {
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: parsedSshOptions.error }));
		} else {
			console.error(formatError(parsedSshOptions.error));
		}
		exitWith(ExitCode.GeneralError);
	}

	let federation: boolean | undefined;
	let keepTurnsOnDisconnect = false;
	if (options.federation !== undefined || options.keepTurns !== undefined) {
		try {
			if (options.federation !== undefined) {
				federation = parseCliBool(options.federation, '--federation');
			}
			if (options.keepTurns !== undefined) {
				keepTurnsOnDisconnect = parseCliBool(options.keepTurns, '--keep-turns');
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			exitWith(ExitCode.GeneralError);
		}
	}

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

	// Validate: name and host must be non-empty
	if (!config.name.trim()) {
		const msg = 'Name cannot be empty';
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		exitWith(ExitCode.GeneralError);
	}

	if (!config.host.trim()) {
		const msg = 'Host cannot be empty';
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		exitWith(ExitCode.GeneralError);
	}

	// Read, append, write
	const { remotes, dir } = readSshRemotesForEdit();
	remotes.push(config);
	writeSshRemotes(remotes, dir);

	// Set as default if requested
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
	} else {
		console.log(formatSuccess(`Created SSH remote "${config.name}"`));
		console.log(`  ID:   ${config.id}`);
		console.log(
			`  Host: ${config.username ? `${config.username}@` : ''}${config.host}${config.port !== 22 ? `:${config.port}` : ''}`
		);
		if (config.useSshConfig) {
			console.log(`  Mode: ssh-config`);
		}
		for (const [key, value] of Object.entries(config.sshOptions ?? {})) {
			console.log(`  -o    ${key}=${value}`);
		}
		if (!isFederationRemote(config)) {
			console.log(`  Federation: off`);
		}
		if (config.keepTurnsOnDisconnect) {
			console.log(`  Keep turns: on`);
		}
		if (options.setDefault) {
			console.log(`  Set as default`);
		}
	}
}
