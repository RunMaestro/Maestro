/**
 * The steps of an ACP v1 turn that every Maestro client runs the same way: connect,
 * `initialize`, version check, `session/new` or `session/load`, prompt, cancel, and what
 * a stop reason means. The desktop's one-shot and warm turns and `maestro-cli` call these.
 *
 * Only the protocol lives here. The caller owns the child process, its lease, its
 * emitters, and when a cancelled turn stops between two steps.
 *
 * Each function takes the loaded SDK, so this module never loads it: the CLI keeps the
 * SDK out of every verb that starts no native turn.
 *
 * Grok's own client (`../../grok/acp-*.ts`) shares none of this on purpose. It frames
 * and validates JSON-RPC itself, claims no client capability, and drops provider text.
 */

import type { ChildProcess } from 'child_process';
import type {
	ClientConnection,
	ContentBlock,
	InitializeResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
	StopReason,
} from '@agentclientprotocol/sdk';
import { asRecord, nonEmptyString } from '../../../typeGuards';
import type { AcpEventTranslator } from './events';
import { acpStdioStream } from './stdio';

export type AcpSdk = typeof import('@agentclientprotocol/sdk');

/** The only protocol version Maestro speaks. */
const ACP_PROTOCOL_VERSION = 1;

export interface AcpClientHandlers {
	onPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
	onSessionUpdate: (notification: SessionNotification) => void;
}

/** Speak ACP over a child's stdio. Throws when the child has no piped stdin and stdout. */
export function connectAcpClient(
	sdk: AcpSdk,
	child: ChildProcess,
	clientName: string,
	handlers: AcpClientHandlers
): ClientConnection {
	const stream = acpStdioStream(child);
	return sdk
		.client({ name: clientName })
		.onRequest(sdk.methods.client.session.requestPermission, ({ params }) =>
			handlers.onPermission(params)
		)
		.onNotification(sdk.methods.client.session.update, ({ params }) =>
			handlers.onSessionUpdate(params)
		)
		.connect(sdk.ndJsonStream(stream.writable, stream.readable));
}

/**
 * Send `initialize`. Maestro claims no file system and no terminal: the agent uses its
 * own tools. Pass the answer to {@link assertAcpProtocolVersion} before using it.
 */
export function initializeAcpAgent(
	sdk: AcpSdk,
	connection: ClientConnection,
	clientInfo: { name: string; version: string }
): Promise<InitializeResponse> {
	return connection.agent.request(sdk.methods.agent.initialize, {
		protocolVersion: sdk.PROTOCOL_VERSION,
		clientCapabilities: {
			fs: { readTextFile: false, writeTextFile: false },
			terminal: false,
		},
		clientInfo,
	});
}

export function assertAcpProtocolVersion(initialized: InitializeResponse): void {
	if (initialized.protocolVersion !== ACP_PROTOCOL_VERSION) {
		throw new Error(
			`ACP agent selected unsupported protocol version ${initialized.protocolVersion}`
		);
	}
}

/** What a turn needs to know from `initialize` before it opens a session. */
export function acpAgentSupport(initialized: InitializeResponse): {
	loadSession: boolean;
	imagePrompts: boolean;
} {
	const capabilities = initialized.agentCapabilities;
	return {
		loadSession: capabilities?.loadSession === true,
		imagePrompts: capabilities?.promptCapabilities?.image === true,
	};
}

/** Refuse a resume the agent cannot do. A new session would silently lose the conversation. */
export function assertAcpResumeSupported(loadSession: boolean): void {
	if (!loadSession) {
		throw new Error('ACP agent does not support resume; use the current transport');
	}
}

export interface OpenedAcpSession {
	sessionId: string;
	/** The raw answer: models, modes and config options are read from it. */
	response: unknown;
}

/** Load `resumeSessionId` when given, else start a new session. */
export async function openAcpSession(
	sdk: AcpSdk,
	connection: ClientConnection,
	options: { cwd: string; resumeSessionId?: string; loadSession: boolean }
): Promise<OpenedAcpSession> {
	const { cwd, resumeSessionId } = options;
	if (resumeSessionId) assertAcpResumeSupported(options.loadSession);
	const response: unknown = resumeSessionId
		? await connection.agent.request(sdk.methods.agent.session.load, {
				sessionId: resumeSessionId,
				cwd,
				mcpServers: [],
			})
		: await connection.agent.request(sdk.methods.agent.session.new, { cwd, mcpServers: [] });
	// A load answer carries no session id: success confirms the one we asked for.
	const sessionId = nonEmptyString(asRecord(response)?.sessionId) ?? resumeSessionId;
	if (!sessionId) throw new Error('ACP session did not return a session id');
	return { sessionId, response };
}

/** Exit code of a turn that ended with this stop reason. A cancelled turn is not a failure. */
export function acpStopReasonExitCode(stopReason: StopReason): number {
	return stopReason === 'end_turn' || stopReason === 'cancelled' ? 0 : 1;
}

/** The turn's closing event in the vocabulary `AcpOutputParser` reads. */
export interface AcpResultEvent {
	type: 'acp.result';
	sessionId: string;
	stopReason: StopReason;
	text: string;
}

/** Send one prompt and wait for the turn to end. `translator` holds the text it streamed. */
export async function submitAcpPrompt(
	sdk: AcpSdk,
	connection: ClientConnection,
	turn: { sessionId: string; prompt: ContentBlock[]; translator: AcpEventTranslator }
): Promise<{ event: AcpResultEvent; exitCode: number }> {
	const { sessionId, prompt, translator } = turn;
	const { stopReason } = await connection.agent.request(sdk.methods.agent.session.prompt, {
		sessionId,
		prompt,
	});
	return {
		event: { type: 'acp.result', sessionId, stopReason, text: translator.finalText },
		exitCode: acpStopReasonExitCode(stopReason),
	};
}

/**
 * Ask the agent to stop the running prompt. ACP v1 cancels a whole turn only. The agent
 * answers through the prompt's own stop reason, so this resolves once the notice is sent.
 */
export function cancelAcpPrompt(
	sdk: AcpSdk,
	connection: ClientConnection,
	sessionId: string
): Promise<void> {
	return connection.agent.notify(sdk.methods.agent.session.cancel, { sessionId });
}
