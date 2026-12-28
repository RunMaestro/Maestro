/**
 * What to tell the user when an `acp` turn fails, or the history of an agent cannot be read.
 *
 * The provider runs a program the user chose and has no other transport, so the message
 * must name what went wrong with that program. The desktop turns and `maestro-cli` both
 * describe a failure here.
 *
 * Everything the agent sent is quoted as short plain text. Nothing here offers to run a
 * command the agent supplied: the only hints are Maestro's own, from the preset.
 */

import type { InitializeResponse, StopReason } from '@agentclientprotocol/sdk';
import { getAcpPreset, type AcpPreset } from '../../../acp/presets';
import { getErrorPatterns, matchErrorPattern } from '../../../agentErrorPatterns';
import { agentNotInstalledMessage, classifyMissingBinary } from '../../../agentInstall';
import { truncateAtWordBoundary } from '../../../formatters';
import { redactSecrets } from '../../../redactSecrets';
import { expandTilde } from '../../../pathUtils';
import {
	describeSshUnreachable,
	isSshConnectionFailure,
	sshRemoteLabel,
} from '../../../sshConnection';
import { collapseWhitespace, stripAnsiCodes } from '../../../stringUtils';
import { asRecord, nonEmptyString } from '../../../typeGuards';
import type { AgentError } from '../../../types';
import {
	createRemoteStartFilter,
	SSH_PROTOCOL_NO_CWD,
	SSH_PROTOCOL_NO_TEMP_DIR,
	type RemoteAgentStart,
} from '../../launch/ssh-protocol-start';
import type { TurnExit, TurnHandle } from '../../run/start-turn';
import type { TurnTerminal } from '../../streaming/turn-outcome';
import {
	ACP_AUTH_REQUIRED_CODE,
	ACP_PROTOCOL_VERSION,
	AcpSetupError,
	rpcErrorCode,
} from './client';
import type { AcpSshLaunch } from './ssh-launch';

const OUTPUT_LIMIT = 4_096;
const QUOTE_LIMIT = 300;
const MAX_AUTH_METHODS = 5;
/** A dead process closes its pipes first. Its exit follows within this time. */
const EXIT_GRACE_MS = 1_000;

/** For a turn that its caller gave a time limit. */
export function acpTimeoutMessage(timeoutMs: number): string {
	return `The ACP agent did not finish in ${timeoutMs} ms, so it was stopped.`;
}

/** What the process was started for: a message, to read old conversations, or a connection check. */
export type AcpPurpose = 'turn' | 'history' | 'check';

/** How each purpose is named in a message for the user. */
const PURPOSE_WORDS: Record<AcpPurpose, { task: string; finished: string; retry: string }> = {
	turn: {
		task: 'run this turn',
		finished: 'finished the turn',
		retry: 'send the message again',
	},
	history: {
		task: 'read its earlier conversations',
		finished: 'told its earlier conversations',
		retry: 'open its sessions again',
	},
	check: {
		task: 'complete the connection test',
		finished: 'completed the connection test',
		retry: 'test the connection again',
	},
};

export function acpNoCommandMessage(purpose: AcpPurpose): string {
	return `This ACP agent has no command. Edit the agent, set the command that starts it, then ${PURPOSE_WORDS[purpose].retry}.`;
}
export const ACP_NO_COMMAND_MESSAGE = acpNoCommandMessage('turn');

/** Told in the transcript when a conversation could not go on and its session id does not show it. */
export function acpContextLostNotice(presetId?: unknown): string {
	const name = getAcpPreset(presetId)?.label ?? 'This ACP agent';
	return `${name} cannot reopen an earlier conversation, and the process that held this one has closed. This message started a new conversation: the agent does not remember anything above.`;
}

/**
 * What a turn's stop reason means. `notice` is set when the user must know that the answer
 * is not a finished one. The agent sends the reason unchecked, so it can be anything.
 *
 * The transcript can show the notice before or after the answer, so it says neither.
 */
export function describeAcpStop(
	stopReason: unknown,
	turn: { stopRequested: boolean; presetId?: unknown }
): { terminal: TurnTerminal; notice?: string } {
	const name = getAcpPreset(turn.presetId)?.label ?? 'The ACP agent';
	const providerStopReason = plainText(String(stopReason), 60);
	const known = stopReason as StopReason;
	switch (known) {
		case 'end_turn':
			return { terminal: { status: 'success', providerStopReason } };
		case 'cancelled':
			return turn.stopRequested
				? { terminal: { status: 'cancelled', origin: 'user', providerStopReason } }
				: {
						terminal: { status: 'cancelled', origin: 'provider', providerStopReason },
						notice: `${name} cancelled this turn. Nobody asked it to stop, so its answer can be incomplete.`,
					};
		case 'max_tokens':
			return {
				terminal: { status: 'incomplete', kind: 'limit', providerStopReason },
				notice: `${name} stopped because its answer grew too long, so the answer is incomplete. Send "continue" to get the rest.`,
			};
		case 'max_turn_requests':
			return {
				terminal: { status: 'incomplete', kind: 'limit', providerStopReason },
				notice: `${name} stopped because it made too many model requests in one turn, so its work is incomplete. Send "continue" to go on.`,
			};
		case 'refusal':
			// ACP: the refused prompt and all that follows it are left out of the next prompt.
			return {
				terminal: { status: 'refused', origin: 'provider', providerStopReason },
				notice: `${name} refused to continue. It will not remember this message or its own reply to it.`,
			};
		default:
			known satisfies never;
			return {
				terminal: { status: 'incomplete', kind: 'unknown-stop-reason', providerStopReason },
				notice: `${name} ended this turn for a reason Maestro does not know ("${providerStopReason}"), so its answer can be incomplete.`,
			};
	}
}

/** What one agent process showed, kept to explain a failure. */
export class AcpLaunchRecord {
	/** The `initialize` answer. Until it is set, stdout is kept as a possible explanation. */
	initialized?: InitializeResponse;
	/** Set once the process ended, or could not start. */
	exit?: TurnExit;
	/** The end of what the agent logged. */
	stderr = '';
	/** Set once an SSH remote started the agent. */
	remote?: RemoteAgentStart;
	private stdout = '';
	private ended?: Promise<unknown>;

	/** `ssh` is set for an agent on a remote: the process to watch is then an ssh one. */
	constructor(readonly ssh?: AcpSshLaunch) {}

	/** Watch a process from the moment it starts. Reads its output and changes nothing. */
	observe(turn: Pick<TurnHandle, 'child' | 'done'>): void {
		const agentOutput =
			this.ssh &&
			createRemoteStartFilter((start) => {
				this.remote = start;
				// Until now it was the login shell that printed.
				this.stdout = '';
			});
		turn.child.stdout?.on('data', (chunk: unknown) => {
			if (this.initialized) return;
			const all = String(chunk);
			const fromAgent = agentOutput ? agentOutput(all) : all;
			// What a remote says before it starts the agent can explain why it never did.
			const text = agentOutput && !this.remote ? all : fromAgent;
			this.stdout = (this.stdout + text).slice(0, OUTPUT_LIMIT);
		});
		turn.child.stderr?.on('data', (chunk: unknown) => {
			this.stderr = (this.stderr + String(chunk)).slice(-OUTPUT_LIMIT);
		});
		this.ended = turn.done.then((exit) => {
			this.exit = exit;
		});
	}

	/** True when ssh never reached the remote, or lost it. Says so in ssh's own exit code. */
	get remoteLost(): boolean {
		if (!this.ssh) return false;
		const { exit } = this;
		if (!exit) return !this.remote;
		return exit.exitCode !== null && isSshConnectionFailure(exit.exitCode);
	}

	/** The directories of a session, as the machine that runs the agent names them. */
	workspace(
		cwd: string,
		additionalDirectories: string[]
	): { cwd: string; additionalDirectories: string[] } {
		const { remote } = this;
		if (!remote) return { cwd, additionalDirectories };
		return {
			cwd: remote.cwd,
			additionalDirectories: additionalDirectories.map((path) => expandTilde(path, remote.home)),
		};
	}

	/** Text the agent printed where only protocol messages belong. */
	get strayOutput(): string {
		if (this.initialized) return '';
		return plainText(
			this.stdout
				.split('\n')
				.filter((line) => !line.includes('"jsonrpc"'))
				.join('\n')
		);
	}

	/**
	 * Give a closing process a moment to report how it ended, because a closed pipe alone
	 * explains nothing. An error the agent or Maestro stated needs no wait.
	 */
	async awaitExit(error: unknown): Promise<void> {
		if (this.exit || !this.ended || isStatedError(error)) return;
		const grace = Promise.withResolvers<void>();
		const timer = setTimeout(grace.resolve, EXIT_GRACE_MS);
		await Promise.race([this.ended, grace.promise]);
		clearTimeout(timer);
	}
}

export type AcpFailure = Pick<
	AgentError,
	'type' | 'message' | 'recoverable' | 'raw' | 'sshRemoteId'
> & {
	/** False for a fault of Maestro's own, which is worth a crash report. */
	expected: boolean;
};

export function describeAcpFailure(
	error: unknown,
	launch: AcpLaunchRecord,
	agent: { command: string; presetId?: unknown },
	purpose: AcpPurpose = 'turn'
): AcpFailure {
	const { exit, stderr, ssh } = launch;
	const place = ssh ? `on "${sshRemoteLabel(ssh.remote)}"` : 'on this machine';
	const stoppedEarly = exit !== undefined && !launch.initialized;
	const command = (ssh?.agentCommand ?? agent.command).trim();
	const preset = getAcpPreset(agent.presetId);
	const name = preset?.label ?? 'The ACP agent';
	const failure = (
		message: string,
		type: AgentError['type'] = 'agent_crashed',
		expected = true
	): AcpFailure => ({
		type,
		message,
		recoverable: true,
		raw: { command, exitCode: exit?.exitCode ?? undefined, stderr: stderr || undefined },
		...(ssh ? { sshRemoteId: ssh.remote.id } : {}),
		expected,
	});

	const notReached =
		ssh && describeSshFailure(error, launch, ssh, preset?.label ?? 'the ACP agent');
	if (notReached) return failure(notReached.message, notReached.type);

	const missing = stoppedEarly
		? classifyMissingBinary({
				errorCode: (exit.spawnError as NodeJS.ErrnoException | undefined)?.code,
				exitCode: exit.exitCode,
				stderr,
				command,
			})
		: null;
	if (missing?.reason === 'runtime-missing') {
		return failure(
			agentNotInstalledMessage('acp', missing.reason, undefined, missing.runtime),
			'agent_not_installed'
		);
	}
	if (missing) {
		return failure(
			`Maestro could not find "${plainText(command)}" ${place}. ${
				preset?.installHint ?? "Install it, or correct the command in this agent's settings."
			}`,
			'agent_not_installed'
		);
	}
	if (exit?.spawnError) {
		return failure(`${name} could not start: ${plainText(exit.spawnError.message)}`);
	}

	// The agent's own words: its JSON-RPC error, or what it logged when it never got as far
	// as speaking. A later log line can be about anything, such as one of its tools.
	const code = rpcErrorCode(error);
	const stated = code !== undefined ? rpcErrorText(error) : stoppedEarly ? stderr : '';
	const known = matchErrorPattern(getErrorPatterns('acp'), stated, { minLength: 0 });
	if (known ? known.type === 'auth_expired' : code === ACP_AUTH_REQUIRED_CODE) {
		// An account without access is refused in much the same words as one that is signed out,
		// so the agent's own words stay. The protocol's own code leaves no doubt.
		const said = code === ACP_AUTH_REQUIRED_CODE ? '' : plainText(stated);
		const signIn = signInMessage(name, preset, launch.initialized, purpose, said);
		return failure(ssh ? `${signIn} Sign in ${place}.` : signIn, 'auth_expired');
	}
	if (code !== undefined) {
		const detail = plainText(stated) || `error ${code}`;
		return known
			? failure(`${known.message} The agent said: ${detail}`, known.type)
			: failure(`${name} reported an error: ${detail}`);
	}

	const stray = launch.strayOutput;
	if (stray) {
		return failure(
			`${name} printed ordinary text instead of ACP messages: "${stray}". ${launchHint(preset)}`
		);
	}
	if (error instanceof AcpSetupError) {
		switch (error.problem) {
			case 'timeout':
				return failure(`${name} gave ${error.message}. ${launchHint(preset)}`);
			case 'unsupported-version':
				return failure(
					`${plainText(error.message)}. Maestro speaks version ${ACP_PROTOCOL_VERSION}. Install a version of the agent that supports it.`
				);
			case 'resume-unsupported':
				return failure(
					`${name} cannot reopen an earlier conversation, so this message was not sent. Open a new tab to start a new one.`
				);
			case 'read-only-unknown':
			case 'read-only-unavailable':
				return failure(
					`${name} cannot run in Read-Only: ${modeReason(error)}. This message was not sent. To send it, switch to Standard or Full Access.`
				);
			case 'read-only-stuck':
				return failure(
					`${name} could not leave the read-only mode of an earlier message: ${modeReason(error)}. This message was not sent. Send it again, or open a new tab.`
				);
			case 'read-only-left':
				return failure(
					`${name} left its read-only mode during this turn, so Maestro stopped it. Check for changes it made before that.`
				);
			case 'images-unsupported':
				return failure(
					`${name} cannot read images. This message was not sent. Remove the images, then send it again.`
				);
			case 'image-unreadable':
				return failure(
					`An attached image could not be read. ${
						ssh ? `${name} runs ${place}, and cannot open an image path of this computer. ` : ''
					}This message was not sent. Remove the image, then send it again.`
				);
			case 'directories-unsupported':
				return failure(
					`${name} cannot use additional directories. This message was not sent. Remove them under Additional Directories in this agent's settings, then send it again.`
				);
			case 'directory-read-only':
				return failure(
					`${name} cannot be held to read-only access in ${plainText(error.message)}, because the Agent Client Protocol can only open a directory whole. This message was not sent. Under Additional Directories in this agent's settings, allow writing there or remove the directory, then send it again.`
				);
			case 'directories-changed':
				return failure(
					`The Additional Directories of this agent changed, and ${preset?.label ?? 'the ACP agent'} can use the new ones only in a new conversation. This message was not sent. Open a new tab, or undo the change.`
				);
			case 'history-unsupported':
				return failure(`${name} does not offer its earlier conversations to Maestro.`);
		}
	}
	if (exit) {
		const point = launch.initialized
			? PURPOSE_WORDS[purpose].finished
			: 'answered the first request';
		const how = exit.exitCode === null ? '' : ` (exit code ${exit.exitCode})`;
		const logged = plainText(stderr.trimEnd().split('\n').pop() ?? '');
		return failure(
			`${name} stopped before it ${point}${how}.${logged ? ` It logged: "${logged}"` : ''}`,
			known?.type
		);
	}
	const reason = error instanceof Error ? error.message : String(error);
	const { task } = PURPOSE_WORDS[purpose];
	return failure(`${name} could not ${task}: ${plainText(reason)}`, 'agent_crashed', false);
}

/** Why an agent on a remote is not running, when the cause is the way to it. */
function describeSshFailure(
	error: unknown,
	{ exit, stderr, remote: started, initialized, strayOutput }: AcpLaunchRecord,
	{ remote, cwd }: AcpSshLaunch,
	name: string
): Pick<AcpFailure, 'type' | 'message'> | undefined {
	const label = `"${sshRemoteLabel(remote)}"`;
	if (exit?.spawnError) {
		const reason = plainText(exit.spawnError.message);
		return { type: 'network_error', message: `SSH could not start on this computer: ${reason}` };
	}
	if (exit && exit.exitCode !== null && isSshConnectionFailure(exit.exitCode)) {
		if (!started) {
			return { type: 'network_error', message: describeSshUnreachable(remote, stderr) };
		}
		if (isStatedError(error)) return undefined;
		return {
			type: 'network_error',
			message: `The SSH connection to ${label} ended while ${name} ran there, so its work can be incomplete.`,
		};
	}
	if (started || initialized) return undefined;
	if (stderr.includes(SSH_PROTOCOL_NO_CWD)) {
		return {
			type: 'agent_crashed',
			message: `The working directory "${plainText(cwd)}" is not on ${label}, or it cannot be opened there. Correct it in this agent's settings.`,
		};
	}
	if (stderr.includes(SSH_PROTOCOL_NO_TEMP_DIR)) {
		return {
			type: 'agent_crashed',
			message: `${label} could not make a temporary directory to start ${name} in.`,
		};
	}
	if (error instanceof AcpSetupError && error.problem === 'timeout') {
		return {
			type: 'network_error',
			message: `${label} did not start ${name}: ${error.message}.`,
		};
	}
	if (!exit) return undefined;
	const said = plainText(stderr) || strayOutput;
	return {
		type: 'agent_crashed',
		message: `${label} accepted the SSH connection and did not start ${name}.${said ? ` It said: "${said}"` : ''}`,
	};
}

/** The ways to sign in that the agent offers, by the names it gives them. */
export function acpAuthMethodNames(initialized: InitializeResponse | undefined): string[] {
	const offered: unknown = initialized?.authMethods;
	return (Array.isArray(offered) ? offered : [])
		.map((method) => plainText(nonEmptyString(asRecord(method)?.name) ?? '', 60))
		.filter(Boolean)
		.slice(0, MAX_AUTH_METHODS);
}

function signInMessage(
	name: string,
	preset: AcpPreset | undefined,
	initialized: InitializeResponse | undefined,
	purpose: AcpPurpose,
	said: string
): string {
	const methods = acpAuthMethodNames(initialized);
	return [
		said
			? `${name} refused access: "${said}". It is not signed in, or the account may not use it.`
			: `${name} is not signed in.`,
		methods.length > 0 ? `Sign-in methods it offers: ${methods.join(', ')}.` : '',
		preset?.loginHint ?? "Sign in with the agent's own command in a terminal.",
		`Then ${PURPOSE_WORDS[purpose].retry}.`,
	]
		.filter(Boolean)
		.join(' ');
}

function launchHint(preset: AcpPreset | undefined): string {
	return preset
		? `Its ACP command is \`${[preset.command, ...preset.args].join(' ')}\`. Check this agent's command and launch arguments.`
		: "Check this agent's command and launch arguments. Many agents need one, such as `acp` or `--acp`.";
}

/** An agent often sends "Internal error" and puts the reason in `data`. */
export function rpcErrorText(error: unknown): string {
	const { message, data } = asRecord(error) ?? {};
	const detail = nonEmptyString(data) ?? nonEmptyString(asRecord(data)?.details);
	return [nonEmptyString(message), detail].filter(Boolean).join(': ');
}

/** Why a change of mode failed, with the agent's own words when it gave any. */
function modeReason(error: AcpSetupError): string {
	const said = plainText(rpcErrorText(error.answer));
	return said ? `${error.message}: "${said}"` : error.message;
}

function isStatedError(error: unknown): boolean {
	return error instanceof AcpSetupError || rpcErrorCode(error) !== undefined;
}

/** Text from another program, safe to quote on one line. */
export function plainText(text: string, limit = QUOTE_LIMIT): string {
	const visible = stripAnsiCodes(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ');
	return truncateAtWordBoundary(collapseWhitespace(redactSecrets(visible).text), limit);
}
