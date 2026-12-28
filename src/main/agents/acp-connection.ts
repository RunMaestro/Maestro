/**
 * A short-lived process of an `acp` agent, for a question that is not a turn: which
 * conversations it has, what was said in one, or whether it works at all. The process starts
 * as the agent's turns do, answers, and is stopped.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { app } from 'electron';
import type {
	ClientConnection,
	InitializeResponse,
	SessionNotification,
} from '@agentclientprotocol/sdk';
import {
	ACP_INITIALIZE_TIMEOUT_MS,
	acpAgentSupport,
	assertAcpProtocolVersion,
	connectAcpClient,
	initializeAcpAgent,
	type AcpAgentSupport,
	type AcpSdk,
} from '../../shared/maestro-lib/harness/acp/client';
import {
	acpNoCommandMessage,
	AcpLaunchRecord,
	describeAcpFailure,
	type AcpPurpose,
} from '../../shared/maestro-lib/harness/acp/failure';
import {
	planAcpSshLaunch,
	stopAcpRemote,
	type AcpSshLaunch,
} from '../../shared/maestro-lib/harness/acp/ssh-launch';
import { resolveAgentOwnCommand } from '../../shared/maestro-lib/launch/agent-binary';
import { parseCustomArgs } from '../../shared/maestro-lib/launch/agent-args';
import { buildAgentEnvironment } from '../../shared/maestro-lib/launch/env';
import { stopProcess } from '../../shared/maestro-lib/control/termination';
import { startTurn, type TurnHandle } from '../../shared/maestro-lib/run/start-turn';
import type { CapabilityAgent } from '../../shared/acp/capabilities';
import type { AcpConnectionErrorType } from '../../shared/acp/connection-check';
import type { AgentSshRemoteConfig } from '../../shared/types';
import { providerDisabledReason } from '../../shared/providerEncoreGate';
import { SSH_CONNECTION_FAILED_EXIT_CODE } from '../../shared/sshConnection';
import { trackAcpAgent } from '../process-manager/utils/liveAcpAgents';
import { planSpawnShell } from '../process-manager/utils/windowsSpawnShell';
import { noteSshExit } from '../ssh-reachability';
import { getAgentConfigsStore, getSettingsStore } from '../stores';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { createSshRemoteStoreAdapter } from '../utils/ssh-remote-resolver';

const STOP_GRACE_MS = 1_500;
const LOG_CONTEXT = 'AcpConnection';

/** What a process here is for. */
export type AcpQuestion = Exclude<AcpPurpose, 'turn'>;

/** The agent fields that decide which process answers, and for which directory. */
export type AcpAgentRecord = CapabilityAgent & { cwd?: string };

/** How to start an agent's process. Holds environment values, so never log it. */
export interface AcpLaunch {
	command: string;
	args: string[];
	/** Null for a new empty directory, which is removed afterwards. */
	cwd: string | null;
	presetId?: string;
	/** The user's variables: Settings, then this agent's own (or its provider's). */
	envVars: { global: Record<string, string>; custom: Record<string, string> };
	/** Set when the agent runs on an SSH remote. `command` and `cwd` are then the remote's. */
	sshRemoteConfig?: AgentSshRemoteConfig;
}

/** The agent could not be asked. The message is for the user. */
export class AcpConnectionError extends Error {
	constructor(
		readonly type: AcpConnectionErrorType,
		message: string,
		/** Set when the agent did answer `initialize`. */
		readonly initialized?: InitializeResponse
	) {
		super(message);
	}
}

const notConfigured = (message: string) => new AcpConnectionError('not_configured', message);

/** How a question about the conversations of this agent starts it: in its own directory. */
export function acpHistoryLaunch(agent: AcpAgentRecord): AcpLaunch & { cwd: string } {
	const launch = acpAgentLaunch(agent, 'history');
	if (!agent.cwd) throw notConfigured('This ACP agent has no working directory.');
	return { ...launch, cwd: agent.cwd };
}

/**
 * How the turns of this agent start, by the same rules as `process:spawn`, but in an empty
 * directory. Throws, with a message for the user, when Maestro cannot start the agent.
 */
export function acpAgentLaunch(agent: AcpAgentRecord, question: AcpQuestion): AcpLaunch {
	const settings = getSettingsStore();
	const disabled = providerDisabledReason('acp', () => settings.get('encoreFeatures'));
	if (disabled) throw notConfigured(disabled);
	if (agent.liftedTo) {
		throw notConfigured(
			question === 'history'
				? 'This agent runs on another machine, which keeps its earlier sessions.'
				: 'This agent runs on another machine. Test its connection there.'
		);
	}
	const command = agent.customPath?.trim();
	if (!command) throw notConfigured(acpNoCommandMessage(question));
	const ssh = agent.sessionSshRemoteConfig;
	const provider = getAgentConfigsStore().get('configs', {}).acp;
	return {
		command,
		args: parseCustomArgs(agent.customArgs ?? provider?.customArgs),
		cwd: null,
		presetId: agent.acpPresetId,
		envVars: {
			global: settings.get('shellEnvVars', {}) ?? {},
			custom: agent.customEnvVars ?? provider?.customEnvVars ?? {},
		},
		...(ssh?.enabled
			? { sshRemoteConfig: { ...ssh, enabled: true, remoteId: ssh.remoteId ?? null } }
			: {}),
	};
}

export interface ConnectedAcpAgent {
	sdk: AcpSdk;
	connection: ClientConnection;
	support: AcpAgentSupport;
	initialized: InitializeResponse;
	/** The agent's directory, as the machine it runs on names it. */
	cwd: string;
}

/**
 * Start the agent, let `ask` question it, and stop it. A failure is thrown as an
 * {@link AcpConnectionError} with the text the user must see. The agent gets no MCP servers
 * and no caller identity, and every permission it asks for is refused: nothing here may
 * change the user's files.
 */
export async function withAcpAgent<T>(
	launch: AcpLaunch,
	question: AcpQuestion,
	onSessionUpdate: (notification: SessionNotification) => void,
	ask: (agent: ConnectedAcpAgent) => Promise<T>
): Promise<T> {
	const label = `acp-${question}`;
	const ssh = launch.sshRemoteConfig && (await planRemote(launch, launch.sshRemoteConfig));
	// On a remote, the remote makes its own.
	const ownDirectory = launch.cwd === null && !ssh ? await makeEmptyDirectory() : undefined;
	const cwd = launch.cwd ?? ownDirectory ?? '';
	const record = new AcpLaunchRecord(ssh);
	let turn: TurnHandle | undefined;
	let connection: ClientConnection | undefined;
	try {
		const start = ssh ? remoteStart(ssh) : await localStart(launch, cwd);
		const sdk = await import('@agentclientprotocol/sdk');
		turn = startTurn(
			start,
			{ onStdinError: () => undefined },
			{
				stopGraceMs: STOP_GRACE_MS,
				keepStdinOpen: true,
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				label,
			}
		);
		record.observe(turn);
		const { child } = turn;
		trackAcpAgent(turn, () => {
			stopProcess(
				{ child },
				{ from: 'terminate', graceMs: STOP_GRACE_MS, immediate: true, blocking: true, label }
			);
			stopAcpRemote(record, label);
		});
		connection = connectAcpClient(
			sdk,
			turn.child,
			'maestro',
			{
				onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
				onSessionUpdate,
			},
			ssh
		);
		const initialized = await initializeAcpAgent(
			sdk,
			connection,
			{ name: 'maestro', version: app.getVersion() },
			ACP_INITIALIZE_TIMEOUT_MS
		);
		record.initialized = initialized;
		assertAcpProtocolVersion(initialized);
		return await ask({
			sdk,
			connection,
			support: acpAgentSupport(initialized),
			initialized,
			cwd: record.workspace(cwd, []).cwd,
		});
	} catch (error) {
		await record.awaitExit(error);
		const failure = describeAcpFailure(
			error,
			record,
			{ command: launch.command, presetId: launch.presetId },
			question
		);
		if (record.remoteLost) noteSshExit(failure.sshRemoteId, SSH_CONNECTION_FAILED_EXIT_CODE);
		if (!failure.expected) void captureException(error, { operation: `acp:${question}` });
		throw new AcpConnectionError(failure.type, failure.message, record.initialized);
	} finally {
		connection?.close();
		turn?.child.stdin?.end();
		turn?.terminate();
		if (turn) stopAcpRemote(record, label);
		if (ownDirectory) void removeDirectory(ownDirectory, turn);
	}
}

function makeEmptyDirectory(): Promise<string> {
	return fs.promises.mkdtemp(path.join(os.tmpdir(), 'maestro-acp-'));
}

/** Windows keeps a directory that a process is in, so the agent must have ended first. */
async function removeDirectory(directory: string, turn: TurnHandle | undefined): Promise<void> {
	await turn?.done;
	try {
		// The agent's own children can still be writing in it.
		await fs.promises.rm(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
	} catch (error) {
		logger.warn(`Could not remove ${directory}: ${String(error)}`, LOG_CONTEXT);
	}
}

async function localStart(launch: AcpLaunch, cwd: string) {
	const command = await resolveAgentOwnCommand(launch.command);
	return {
		...planSpawnShell(command, launch.args, {}),
		cwd,
		env: buildAgentEnvironment({
			surface: 'desktop',
			globalShellEnvVars: launch.envVars.global,
			sessionCustomEnvVars: launch.envVars.custom,
		}),
	};
}

/** The environment of ssh itself. The agent's own goes over the connection. */
function remoteStart({ command, args }: AcpSshLaunch) {
	return {
		command,
		args,
		cwd: os.homedir(),
		env: buildAgentEnvironment({ surface: 'desktop' }),
	};
}

/** Throws when the remote is not configured any more: the agent must not run here instead. */
async function planRemote(
	{ command, args, cwd, envVars }: AcpLaunch,
	sshRemoteConfig: AgentSshRemoteConfig
): Promise<AcpSshLaunch> {
	const planned = await planAcpSshLaunch(
		{
			command,
			args,
			cwd: cwd ?? '',
			inTemporaryDirectory: cwd === null,
			envVars: { ...envVars.global, ...envVars.custom },
		},
		sshRemoteConfig,
		createSshRemoteStoreAdapter(getSettingsStore())
	);
	if (!planned.ok) throw notConfigured(planned.error);
	return planned.launch;
}
