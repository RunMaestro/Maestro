/**
 * "Test Connection" of an ACP Agent over the WebSocket bridge: `acp_connection_check`.
 *
 * The CLI half of the button in the agent settings (`maestro-cli acp check`). It takes the id
 * of a saved agent, or launch settings that are not saved. Both use the service the button's
 * IPC uses. The settings can hold secrets, so never log the message.
 */

import type { CapabilityAgent } from '../../../../shared/acp/capabilities';
import type { AcpConnectionRequest } from '../../../../shared/acp/connection-check';
import { acpPresetIdFor, acpPresetProblem } from '../../../../shared/acp/presets';
import { asRecord, isRecord, nonEmptyString } from '../../../../shared/typeGuards';
import { checkAcpConnection } from '../../../agents/acp-connection-check';
import { getLiveSessions } from '../../../stores/getters';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

export async function handleAcpConnectionCheck(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const type = 'acp_connection_check_result';
	const { requestId } = message;
	try {
		const result = await checkAcpConnection(
			typeof message.sessionId === 'string' && message.sessionId
				? savedAgent(message.sessionId)
				: unsavedLaunch(message.launch)
		);
		ctx.send(client, { type, success: true, result, requestId });
	} catch (error) {
		ctx.send(client, {
			type,
			success: false,
			error: error instanceof Error ? error.message : String(error),
			requestId,
		});
	}
}

/** The whole record, because the service also refuses an agent that another machine runs. */
function savedAgent(sessionId: string): CapabilityAgent {
	const agent: CapabilityAgent | undefined = getLiveSessions().find(({ id }) => id === sessionId);
	if (!agent) throw new Error(`Agent not found: ${sessionId}`);
	if (agent.toolType !== 'acp') {
		throw new Error(
			`Only an ACP Agent has a connection to test; this is a ${agent.toolType} agent.`
		);
	}
	return agent;
}

function unsavedLaunch(value: unknown): AcpConnectionRequest {
	const launch = asRecord(value);
	if (!launch) throw new Error('An agent id or launch settings are required.');
	const presetProblem = acpPresetProblem(launch.acpPresetId, 'acp');
	if (presetProblem) throw new Error(presetProblem);
	const env = launch.customEnvVars;
	if (
		env !== undefined &&
		!(isRecord(env) && Object.values(env).every((item) => typeof item === 'string'))
	) {
		throw new Error('The environment must be names with text values.');
	}
	const remoteId = nonEmptyString(launch.sshRemoteId);
	return {
		customPath: nonEmptyString(launch.customPath),
		customArgs: nonEmptyString(launch.customArgs),
		customEnvVars: env as Record<string, string> | undefined,
		acpPresetId: acpPresetIdFor('acp', launch.acpPresetId),
		sessionSshRemoteConfig: remoteId ? { enabled: true, remoteId } : undefined,
	};
}
