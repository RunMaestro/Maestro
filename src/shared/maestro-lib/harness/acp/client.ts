/**
 * The steps of an ACP v1 turn that every Maestro client runs the same way: connect,
 * `initialize`, version check, `session/new` or `session/load`, prompt, cancel, and what
 * a stop reason means. The desktop's one-shot and warm turns and `maestro-cli` call these.
 *
 * Only the protocol lives here. The caller owns the child process, its lease, its
 * emitters, and when a cancelled turn stops between two steps.
 *
 * A provider with a CLI transport passes no handshake limit, so it behaves as it always
 * did. A provider with no other transport passes one: nothing else would end its turn.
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
import { createAwakeClock } from '../../../awakeClock';
import { asRecord, isRecord, nonEmptyString } from '../../../typeGuards';
import type { AcpEventTranslator } from './events';
import { acpStdioStream } from './stdio';

export type AcpSdk = typeof import('@agentclientprotocol/sdk');

/** The only protocol version Maestro speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/** How long an agent may take to answer `initialize`. Long enough for a slow first start. */
export const ACP_INITIALIZE_TIMEOUT_MS = 60_000;
/** How long opening a session may take. A load can read a long conversation from disk. */
export const ACP_SESSION_TIMEOUT_MS = 120_000;

/** Why a session could not be set up, when Maestro is the one that ended the attempt. */
export type AcpSetupProblem = 'timeout' | 'unsupported-version' | 'resume-unsupported';

/** Keeps the name `Error`: other providers show `String(error)` to the user. */
export class AcpSetupError extends Error {
	constructor(
		readonly problem: AcpSetupProblem,
		message: string
	) {
		super(message);
	}
}

/** Wait for one handshake answer, at most `limitMs` of awake time. No limit waits forever. */
async function withinHandshakeLimit<T>(
	method: string,
	answer: Promise<T>,
	limitMs: number | undefined
): Promise<T> {
	if (limitMs === undefined) return answer;
	const clock = createAwakeClock();
	const expired = Promise.withResolvers<never>();
	clock.setTimeout(
		() =>
			expired.reject(
				new AcpSetupError('timeout', `no answer to ${method} within ${limitMs / 1000} seconds`)
			),
		limitMs
	);
	try {
		return await Promise.race([answer, expired.promise]);
	} finally {
		clock.stop();
	}
}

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
	clientInfo: { name: string; version: string },
	limitMs?: number
): Promise<InitializeResponse> {
	const answer: Promise<InitializeResponse> = connection.agent.request(
		sdk.methods.agent.initialize,
		{
			protocolVersion: sdk.PROTOCOL_VERSION,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo,
		}
	);
	return withinHandshakeLimit('initialize', answer, limitMs);
}

export function assertAcpProtocolVersion(initialized: InitializeResponse): void {
	if (initialized.protocolVersion !== ACP_PROTOCOL_VERSION) {
		throw new AcpSetupError(
			'unsupported-version',
			`ACP agent selected unsupported protocol version ${initialized.protocolVersion}`
		);
	}
}

/** What a turn needs to know from `initialize` before it opens a session. */
export function acpAgentSupport(initialized: InitializeResponse): {
	loadSession: boolean;
	/** `session/resume`: like a load, but the agent does not send the old messages again. */
	resumeSession: boolean;
	imagePrompts: boolean;
} {
	const capabilities = initialized.agentCapabilities;
	return {
		loadSession: capabilities?.loadSession === true,
		resumeSession: isRecord(capabilities?.sessionCapabilities?.resume),
		imagePrompts: capabilities?.promptCapabilities?.image === true,
	};
}

/** Refuse a resume the agent cannot do. A new session would silently lose the conversation. */
export function assertAcpResumeSupported(supported: boolean): void {
	if (!supported) {
		throw new AcpSetupError(
			'resume-unsupported',
			'ACP agent does not support resume; use the current transport'
		);
	}
}

export interface OpenedAcpSession {
	sessionId: string;
	/** The raw answer: models, modes and config options are read from it. */
	response: unknown;
}

/**
 * Reopen `resumeSessionId` when given, else start a new session. Only `acp` passes
 * `resumeSession`: the other providers reopen a conversation with a load or not at all.
 */
export async function openAcpSession(
	sdk: AcpSdk,
	connection: ClientConnection,
	options: {
		cwd: string;
		resumeSessionId?: string;
		loadSession: boolean;
		resumeSession?: boolean;
		limitMs?: number;
	}
): Promise<OpenedAcpSession> {
	const { cwd, resumeSessionId, limitMs } = options;
	const { load, resume } = sdk.methods.agent.session;
	const reopen = options.loadSession ? load : resume;
	if (resumeSessionId) {
		assertAcpResumeSupported(options.loadSession || options.resumeSession === true);
	}
	const response: unknown = resumeSessionId
		? await withinHandshakeLimit(
				reopen,
				connection.agent.request(reopen, { sessionId: resumeSessionId, cwd, mcpServers: [] }),
				limitMs
			)
		: await withinHandshakeLimit(
				'session/new',
				connection.agent.request(sdk.methods.agent.session.new, { cwd, mcpServers: [] }),
				limitMs
			);
	// A load or resume answer carries no session id: success confirms the one we asked for.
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
