/**
 * A short-lived process of an `acp` agent, for a question that is not a turn: which
 * conversations it has, or what was said in one. The process starts as the agent's turns do,
 * answers, and is stopped.
 */

import { app } from 'electron';
import type { ClientConnection, SessionNotification } from '@agentclientprotocol/sdk';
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
	ACP_NO_COMMAND_HISTORY_MESSAGE,
	AcpLaunchRecord,
	describeAcpFailure,
} from '../../shared/maestro-lib/harness/acp/failure';
import { resolveAgentOwnCommand } from '../../shared/maestro-lib/launch/agent-binary';
import { parseCustomArgs } from '../../shared/maestro-lib/launch/agent-args';
import { buildAgentEnvironment } from '../../shared/maestro-lib/launch/env';
import { startTurn, type TurnHandle } from '../../shared/maestro-lib/run/start-turn';
import type { CapabilityAgent } from '../../shared/acp/capabilities';
import { providerDisabledReason } from '../../shared/providerEncoreGate';
import { planSpawnShell } from '../process-manager/utils/windowsSpawnShell';
import { getAgentConfigsStore, getSettingsStore } from '../stores';
import { captureException } from '../utils/sentry';

const STOP_GRACE_MS = 1_500;

/** The agent fields that decide which process answers, and for which directory. */
export type AcpAgentRecord = CapabilityAgent & { cwd?: string };

/** How to start an agent's process. Holds environment values, so never log it. */
export interface AcpLaunch {
	command: string;
	args: string[];
	cwd: string;
	presetId?: string;
	/** The user's variables: Settings, then this agent's own (or its provider's). */
	envVars: { global: Record<string, string>; custom: Record<string, string> };
}

/**
 * How the turns of this agent start, by the same rules as `process:spawn`. Throws, with a
 * message for the user, when Maestro cannot start the agent on this machine.
 */
export function localAcpLaunch(agent: AcpAgentRecord): AcpLaunch {
	const settings = getSettingsStore();
	const disabled = providerDisabledReason('acp', () => settings.get('encoreFeatures'));
	if (disabled) throw new Error(disabled);
	if (agent.liftedTo) {
		throw new Error('This agent runs on another machine, which keeps its earlier sessions.');
	}
	if (agent.sessionSshRemoteConfig?.enabled) {
		throw new Error('Maestro cannot read the sessions of an ACP agent on an SSH remote yet.');
	}
	const command = agent.customPath?.trim();
	if (!command) throw new Error(ACP_NO_COMMAND_HISTORY_MESSAGE);
	if (!agent.cwd) throw new Error('This ACP agent has no working directory.');
	const provider = getAgentConfigsStore().get('configs', {}).acp;
	return {
		command,
		args: parseCustomArgs(agent.customArgs ?? provider?.customArgs),
		cwd: agent.cwd,
		presetId: agent.acpPresetId,
		envVars: {
			global: settings.get('shellEnvVars', {}) ?? {},
			custom: agent.customEnvVars ?? provider?.customEnvVars ?? {},
		},
	};
}

export interface ConnectedAcpAgent {
	sdk: AcpSdk;
	connection: ClientConnection;
	support: AcpAgentSupport;
}

/**
 * Start the agent, let `ask` question it, and stop it. A failure is thrown with the
 * text the user must see. The agent gets no MCP servers and no caller identity, and every
 * permission it asks for is refused: nothing here may change the user's files.
 */
export async function withAcpAgent<T>(
	launch: AcpLaunch,
	onSessionUpdate: (notification: SessionNotification) => void,
	ask: (agent: ConnectedAcpAgent) => Promise<T>
): Promise<T> {
	const command = await resolveAgentOwnCommand(launch.command);
	const record = new AcpLaunchRecord();
	let turn: TurnHandle | undefined;
	let connection: ClientConnection | undefined;
	try {
		const sdk = await import('@agentclientprotocol/sdk');
		turn = startTurn(
			{
				...planSpawnShell(command, launch.args, {}),
				cwd: launch.cwd,
				env: buildAgentEnvironment({
					surface: 'desktop',
					globalShellEnvVars: launch.envVars.global,
					sessionCustomEnvVars: launch.envVars.custom,
				}),
			},
			{ onStdinError: () => undefined },
			{
				stopGraceMs: STOP_GRACE_MS,
				keepStdinOpen: true,
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				label: 'acp-history',
			}
		);
		record.observe(turn);
		connection = connectAcpClient(sdk, turn.child, 'maestro', {
			onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
			onSessionUpdate,
		});
		record.initialized = await initializeAcpAgent(
			sdk,
			connection,
			{ name: 'maestro', version: app.getVersion() },
			ACP_INITIALIZE_TIMEOUT_MS
		);
		assertAcpProtocolVersion(record.initialized);
		return await ask({ sdk, connection, support: acpAgentSupport(record.initialized) });
	} catch (error) {
		await record.awaitExit(error);
		const failure = describeAcpFailure(
			error,
			record,
			{ command: launch.command, presetId: launch.presetId },
			'history'
		);
		if (!failure.expected) void captureException(error, { operation: 'acp:history' });
		throw new Error(failure.message);
	} finally {
		connection?.close();
		turn?.child.stdin?.end();
		turn?.terminate();
	}
}
