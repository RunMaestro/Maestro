/**
 * "Test connection" of an ACP agent: start it, open an empty session, note what it can do,
 * and stop it. It never sends a prompt, so it costs nothing at the agent's provider.
 */

import type { InitializeResponse } from '@agentclientprotocol/sdk';
import {
	reportAcpCapabilities,
	type AcpConnectionRequest,
	type AcpConnectionResult,
	type AcpHandshakeInfo,
} from '../../shared/acp/connection-check';
import {
	ACP_LATE_MODELS_MS,
	ACP_SESSION_TIMEOUT_MS,
	openAcpSession,
} from '../../shared/maestro-lib/harness/acp/client';
import { acpAuthMethodNames, plainText } from '../../shared/maestro-lib/harness/acp/failure';
import { AcpSessionRecord } from '../../shared/maestro-lib/harness/acp/session-record';
import { asRecord, nonEmptyString } from '../../shared/typeGuards';
import { recordAcpCapabilities } from './acp-capabilities';
import { acpAgentLaunch, AcpConnectionError, withAcpAgent } from './acp-connection';

const NAME_LIMIT = 60;

/**
 * Check the agent these settings start, on this computer or on its SSH remote. A check that
 * succeeds saves what the agent can do under these settings, as a turn does, so an agent
 * that uses them does not wait for its first message to show it.
 *
 * `settleMs` is how long the open session may go on telling: agents send their commands,
 * and some of their models, a moment after they answered.
 */
export async function checkAcpConnection(
	request: AcpConnectionRequest,
	settleMs = ACP_LATE_MODELS_MS
): Promise<AcpConnectionResult> {
	const session = new AcpSessionRecord();
	try {
		const launch = acpAgentLaunch({ ...request, toolType: 'acp' }, 'check');
		const initialized = await withAcpAgent(
			launch,
			'check',
			(notification) => session.observe(notification),
			async ({ sdk, connection, support, initialized, cwd }) => {
				const { sessionId, response } = await openAcpSession(sdk, connection, {
					cwd,
					loadSession: support.loadSession,
					limitMs: ACP_SESSION_TIMEOUT_MS,
				});
				session.open(sessionId, response);
				await settle(connection.signal, settleMs);
				return initialized;
			}
		);
		const ssh = request.sessionSshRemoteConfig;
		const record = recordAcpCapabilities(
			request,
			initialized,
			session.observed,
			ssh?.enabled ? ssh.remoteId : undefined
		);
		return {
			ok: true,
			handshake: handshakeInfo(initialized),
			capabilities: reportAcpCapabilities(record),
			modelCount: session.observed.models?.length ?? 0,
			modeCount: session.observed.modes?.length ?? 0,
		};
	} catch (error) {
		if (!(error instanceof AcpConnectionError)) throw error;
		const { type, message, initialized } = error;
		return {
			ok: false,
			error: { type, message },
			...(initialized ? { handshake: handshakeInfo(initialized) } : {}),
		};
	}
}

/** Wait for `ms`. An agent that stops meanwhile would not have kept a conversation either. */
async function settle(closed: AbortSignal, ms: number): Promise<void> {
	const settled = Promise.withResolvers<void>();
	const timer = setTimeout(settled.resolve, ms);
	const fail = () => settled.reject(new Error('the connection closed'));
	closed.addEventListener('abort', fail, { once: true });
	if (closed.aborted) fail();
	try {
		await settled.promise;
	} finally {
		clearTimeout(timer);
		closed.removeEventListener('abort', fail);
	}
}

/** The agent is any program, so nothing in its answer has to have the protocol's shape. */
function handshakeInfo(initialized: InitializeResponse): AcpHandshakeInfo {
	const agent = asRecord(initialized.agentInfo);
	const text = (value: unknown) => plainText(nonEmptyString(value) ?? '', NAME_LIMIT) || undefined;
	const { protocolVersion } = initialized as { protocolVersion: unknown };
	return {
		name: text(agent?.title) ?? text(agent?.name),
		version: text(agent?.version),
		protocolVersion: typeof protocolVersion === 'number' ? protocolVersion : undefined,
		authMethods: acpAuthMethodNames(initialized),
	};
}
