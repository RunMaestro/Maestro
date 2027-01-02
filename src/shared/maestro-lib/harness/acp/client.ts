/**
 * The steps of an ACP v1 turn that every Maestro client runs the same way: connect,
 * `initialize`, version check, a new or reopened session, prompt, cancel, and what a stop
 * reason means. The desktop's one-shot and warm turns and `maestro-cli` call these.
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
	ListSessionsResponse,
	McpServer,
	PromptResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
	StopReason,
} from '@agentclientprotocol/sdk';
import { createAwakeClock } from '../../../awakeClock';
import { asRecord, isRecord, nonEmptyString } from '../../../typeGuards';
import type { AcpEventTranslator, AcpTurnEnd } from './events';
import type { AcpTurnGuard } from './session-mode';
import type { AcpSshLaunch } from './ssh-launch';
import { acpStdioStream } from './stdio';

export type AcpSdk = typeof import('@agentclientprotocol/sdk');

/** The only protocol version Maestro speaks. */
export const ACP_PROTOCOL_VERSION = 1;

/** How long an agent may take to answer `initialize`. Long enough for a slow first start. */
export const ACP_INITIALIZE_TIMEOUT_MS = 60_000;
/** How long opening a session may take. A load can read a long conversation from disk. */
export const ACP_SESSION_TIMEOUT_MS = 120_000;
/**
 * How long a session that just opened can still be adding models. OpenCode 2.5.1 answered a
 * cold `session/new` with 32 models, and sent the other 8 within 4 seconds.
 */
export const ACP_LATE_MODELS_MS = 4_000;

/** ACP's JSON-RPC error code for "authentication required". */
export const ACP_AUTH_REQUIRED_CODE = -32000;

/** The code of an error the agent answered with. Node's own error codes are strings. */
export function rpcErrorCode(error: unknown): number | undefined {
	const code = asRecord(error)?.code;
	return typeof code === 'number' ? code : undefined;
}

/**
 * True when the agent answered a request with "no". A lost process, a timeout or a missing
 * sign-in is not an answer to the request, and explains itself.
 */
export function isAcpRefusal(error: unknown): boolean {
	const code = rpcErrorCode(error);
	return code !== undefined && code !== ACP_AUTH_REQUIRED_CODE;
}

/** Why a turn could not run, or go on, when Maestro is the one that ended the attempt. */
export type AcpSetupProblem =
	| 'timeout'
	| 'unsupported-version'
	| 'resume-unsupported'
	/** A Read-Only turn was refused, because no read-only mode of the agent is known. */
	| 'read-only-unknown'
	/** A Read-Only turn was refused, because the agent did not enter the mode it offers. */
	| 'read-only-unavailable'
	/** A turn was refused, because the session stayed in the mode of a Read-Only turn. */
	| 'read-only-stuck'
	/** The agent left the read-only mode while a Read-Only turn ran. */
	| 'read-only-left'
	/** The message has images, and the agent takes none. */
	| 'images-unsupported'
	| 'image-unreadable'
	/** The agent has additional directories set, and takes none. */
	| 'directories-unsupported'
	/** A directory is granted for reading only, which ACP cannot enforce. Names the directories. */
	| 'directory-read-only'
	/** The directories changed, and the agent cannot reopen its conversation with the new ones. */
	| 'directories-changed'
	/** The agent cannot list its conversations, or cannot send one again. */
	| 'history-unsupported';

/** Keeps the name `Error`: other providers show `String(error)` to the user. */
export class AcpSetupError extends Error {
	constructor(
		readonly problem: AcpSetupProblem,
		message: string,
		/** The error the agent answered with, when it refused. */
		readonly answer?: unknown
	) {
		super(message);
	}
}

/** True when the prompt was never sent and the session is as good as before. */
export function isAcpTurnRefusal(error: unknown): boolean {
	if (!(error instanceof AcpSetupError)) return false;
	switch (error.problem) {
		case 'read-only-unknown':
		case 'read-only-unavailable':
		case 'read-only-stuck':
		case 'images-unsupported':
		case 'image-unreadable':
		case 'directories-unsupported':
		case 'directory-read-only':
		case 'directories-changed':
			return true;
		default:
			return false;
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
	/** `signal` aborts when the agent takes the request back or the connection closes. */
	onPermission: (
		request: RequestPermissionRequest,
		signal: AbortSignal
	) => Promise<RequestPermissionResponse>;
	onSessionUpdate: (notification: SessionNotification) => void;
}

/**
 * Speak ACP over a child's stdio. Throws when the child has no piped stdin and stdout.
 *
 * With `ssh` the child is that launch. Its remote shell waits for the environment before it
 * starts the agent, so that goes first.
 */
export function connectAcpClient(
	sdk: AcpSdk,
	child: ChildProcess,
	clientName: string,
	handlers: AcpClientHandlers,
	ssh?: Pick<AcpSshLaunch, 'stdinPrelude'>
): ClientConnection {
	const stream = acpStdioStream(child, ssh !== undefined);
	if (ssh) child.stdin?.write(ssh.stdinPrelude);
	return sdk
		.client({ name: clientName })
		.onRequest(sdk.methods.client.session.requestPermission, ({ params, signal }) =>
			handlers.onPermission(params, signal)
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
export interface AcpAgentSupport {
	loadSession: boolean;
	/** `session/resume`: like a load, but the agent does not send the old messages again. */
	resumeSession: boolean;
	/** `session/list`: the agent tells which conversations it has. */
	listSessions: boolean;
	imagePrompts: boolean;
	additionalDirectories: boolean;
	/** MCP servers over these transports. Every agent takes stdio ones. */
	mcpHttp: boolean;
	mcpSse: boolean;
}

export function acpAgentSupport(initialized: InitializeResponse): AcpAgentSupport {
	const capabilities = initialized.agentCapabilities;
	return {
		loadSession: capabilities?.loadSession === true,
		resumeSession: isRecord(capabilities?.sessionCapabilities?.resume),
		listSessions: isRecord(capabilities?.sessionCapabilities?.list),
		imagePrompts: capabilities?.promptCapabilities?.image === true,
		additionalDirectories: isRecord(capabilities?.sessionCapabilities?.additionalDirectories),
		mcpHttp: capabilities?.mcpCapabilities?.http === true,
		mcpSse: capabilities?.mcpCapabilities?.sse === true,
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
	/** The agent refused the MCP servers, and opened the session without them. */
	mcpServersRefused: boolean;
}

/**
 * Reopen `resumeSessionId` when given, else start a new session. Only `acp` passes
 * `resumeSession`, and then a resume goes before a load: the tab already shows the old
 * messages, so the agent need not send them again. The other providers load.
 *
 * MCP servers are an extra. An agent that refuses the request is asked once more without
 * them, because a session with fewer tools is better than none.
 */
export async function openAcpSession(
	sdk: AcpSdk,
	connection: ClientConnection,
	options: {
		cwd: string;
		resumeSessionId?: string;
		loadSession: boolean;
		resumeSession?: boolean;
		/** Set only for an agent that advertises them: another would ignore the field. */
		additionalDirectories?: string[];
		mcpServers?: McpServer[];
		limitMs?: number;
	}
): Promise<OpenedAcpSession> {
	const { cwd, resumeSessionId, additionalDirectories, mcpServers = [], limitMs } = options;
	const { load, resume } = sdk.methods.agent.session;
	const reopen = options.resumeSession ? resume : load;
	if (resumeSessionId) {
		assertAcpResumeSupported(options.loadSession || options.resumeSession === true);
	}
	const open = (servers: McpServer[]): Promise<unknown> => {
		const workspace = {
			cwd,
			...(additionalDirectories?.length ? { additionalDirectories } : {}),
			mcpServers: servers,
		};
		return resumeSessionId
			? withinHandshakeLimit(
					reopen,
					connection.agent.request(reopen, { sessionId: resumeSessionId, ...workspace }),
					limitMs
				)
			: withinHandshakeLimit(
					'session/new',
					connection.agent.request(sdk.methods.agent.session.new, workspace),
					limitMs
				);
	};
	let mcpServersRefused = false;
	let response: unknown;
	try {
		response = await open(mcpServers);
	} catch (error) {
		if (mcpServers.length === 0 || !isAcpRefusal(error)) throw error;
		response = await open([]);
		mcpServersRefused = true;
	}
	// A load or resume answer carries no session id: success confirms the one we asked for.
	const sessionId = nonEmptyString(asRecord(response)?.sessionId) ?? resumeSessionId;
	if (!sessionId) throw new Error('ACP session did not return a session id');
	return { sessionId, response, mcpServersRefused };
}

/** One page of the conversations the agent has for `cwd`, from `cursor` on. */
export function listAcpSessionPage(
	sdk: AcpSdk,
	connection: ClientConnection,
	page: { cwd: string; cursor?: string },
	limitMs?: number
): Promise<ListSessionsResponse> {
	const { list } = sdk.methods.agent.session;
	const answer: Promise<ListSessionsResponse> = connection.agent.request(list, page);
	return withinHandshakeLimit(list, answer, limitMs);
}

/** Ask the agent to change the session's mode. Its answer means that it did. */
export function setAcpSessionMode(
	sdk: AcpSdk,
	connection: ClientConnection,
	sessionId: string,
	modeId: string,
	limitMs?: number
): Promise<unknown> {
	const { setMode } = sdk.methods.agent.session;
	return withinHandshakeLimit(
		setMode,
		connection.agent.request(setMode, { sessionId, modeId }),
		limitMs
	);
}

/** Ask the agent to change one of the session's config options. It answers with all of them. */
export function setAcpConfigOption(
	sdk: AcpSdk,
	connection: ClientConnection,
	sessionId: string,
	configId: string,
	value: string,
	limitMs?: number
): Promise<unknown> {
	const { setConfigOption } = sdk.methods.agent.session;
	return withinHandshakeLimit(
		setConfigOption,
		connection.agent.request(setConfigOption, { sessionId, configId, value }),
		limitMs
	);
}

/** The same for a model, in agents older than config options. The SDK does not know this one. */
export function setAcpModel(
	connection: ClientConnection,
	sessionId: string,
	modelId: string,
	limitMs?: number
): Promise<unknown> {
	const method = 'session/set_model';
	const answer = (
		connection.agent.request as (method: string, params: unknown) => Promise<unknown>
	)(method, { sessionId, modelId });
	return withinHandshakeLimit(method, answer, limitMs);
}

/** Exit code of a turn that ended with this stop reason. A cancelled turn is not a failure. */
export function acpStopReasonExitCode(stopReason: StopReason): number {
	return stopReason === 'end_turn' || stopReason === 'cancelled' ? 0 : 1;
}

/** Sends one `session/prompt` into the turn's session. */
export type SendAcpPrompt = (prompt: ContentBlock[]) => Promise<PromptResponse>;

/**
 * Send one prompt and wait for the turn to end. `translator` holds the text it streamed,
 * and says what the answer means. `stopRequested` is asked once the answer is there.
 * `guard` comes from `applyAcpTurnMode()`: a Read-Only turn must not run without it.
 * `awaitAnswer` sends the prompt itself, for a turn that can take another one while it runs.
 */
export async function submitAcpPrompt(
	sdk: AcpSdk,
	connection: ClientConnection,
	turn: {
		sessionId: string;
		prompt: ContentBlock[];
		translator: AcpEventTranslator;
		stopRequested?: () => boolean;
		guard?: AcpTurnGuard;
		awaitAnswer?: (send: SendAcpPrompt) => Promise<PromptResponse>;
	}
): Promise<AcpTurnEnd> {
	const { sessionId, translator, guard } = turn;
	const send: SendAcpPrompt = (prompt) =>
		connection.agent.request(sdk.methods.agent.session.prompt, { sessionId, prompt });
	const submit = () => (turn.awaitAnswer ? turn.awaitAnswer(send) : send(turn.prompt));
	const response = await (guard ? guard(submit) : submit());
	return translator.finish(sessionId, response, turn.stopRequested?.() ?? false);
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
