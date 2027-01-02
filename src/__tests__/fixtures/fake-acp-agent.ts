import { EventEmitter } from 'events';
import { PassThrough, Writable } from 'stream';
import type {
	ListSessionsResponse,
	PermissionOption,
	SessionUpdate,
	StopReason,
} from '@agentclientprotocol/sdk';

import {
	SSH_PROTOCOL_START_MARKER,
	type RemoteAgentStart,
} from '../../shared/maestro-lib/launch/ssh-protocol-start';

export type ClientMessage = {
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: unknown;
};

/** An ACP v1 agent in this process, shaped like the child `spawn()` returns. */
export class FakeAcpAgent extends EventEmitter {
	pid: number | undefined = 4242;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	stdout = new PassThrough();
	stderr = new PassThrough();
	stdin: Writable;
	written: ClientMessage[] = [];
	/** Be an ssh process: take the environment line first, print a greeting, then start here. */
	remote?: RemoteAgentStart;
	/** The environment line a remote was sent. */
	prelude?: string;
	holdSession = false;
	protocolVersion = 1;
	stopReason: StopReason = 'end_turn';
	authMethods: unknown[] = [];
	/** The id `session/new` answers with, and every update names. */
	sessionId = 'acp-session';
	/** Advertise `session/resume`, and answer it. */
	resumeSession = false;
	/** Advertise `session/list`, and answer with these pages. A cursor is the index of a page. */
	sessionPages?: ListSessionsResponse[];
	/** What `session/load` sends again, by session id. Without an entry, `openingUpdates`. */
	conversations: Record<string, SessionUpdate[]> = {};
	/** Advertise that a prompt can hold images. */
	imagePrompts = true;
	/** Advertise that a session can have additional directories. */
	additionalDirectories = false;
	/** Refuse to open a session that names an MCP server. */
	refusesMcpServers = false;
	/** Stay after its input ends, as an agent that does not watch it does. */
	staysAfterInput = false;
	/** The requests this agent never answers. */
	ignores: string[] = [];
	/** Answer every request that opens a session with this error. */
	sessionError?: { code: number; message: string; data?: unknown };
	/** What it reports while it opens a session: its state, or an old conversation again. */
	openingUpdates: SessionUpdate[] = [];
	/** More fields of the answer that opens a session. */
	sessionFields: Record<string, unknown> = {};
	/** What it reports during a prompt, after its text. */
	promptUpdates: SessionUpdate[] = [];
	/** The unstable `usage` field of its prompt answer. */
	promptUsage?: unknown;
	/** What it offers when it asks for permission. */
	permissionOptions: PermissionOption[] = [
		{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
		{ optionId: 'deny', name: 'Deny', kind: 'reject_once' },
	];
	/** How it answers `session/set_mode`: does it, refuses, or accepts and stays in this mode. */
	modeAnswer: 'accept' | { code: number; message: string } | { staysIn: string } = 'accept';
	/** How it answers a new model or config option: does it, or refuses. */
	settingAnswer: 'accept' | { code: number; message: string } = 'accept';
	/** Config options it sends by itself, a moment after it opened a session. */
	lateConfigOptions?: unknown[];
	private heldSession?: ClientMessage;

	releaseSession(): void {
		if (!this.heldSession) return;
		const request = this.heldSession;
		this.heldSession = undefined;
		this.send({ id: request.id, result: { sessionId: this.sessionId } });
	}

	constructor(
		private readonly permission = true,
		private readonly loadSession = true
	) {
		super();
		let pending = '';
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				pending += chunk.toString();
				let index = pending.indexOf('\n');
				while (index !== -1) {
					const line = pending.slice(0, index);
					pending = pending.slice(index + 1);
					if (this.remote && this.prelude === undefined) this.startOnRemote(line, this.remote);
					else if (line.trim()) this.handle(JSON.parse(line));
					index = pending.indexOf('\n');
				}
				callback();
			},
			final: (callback) => {
				callback();
				if (!this.staysAfterInput && this.pid !== undefined) this.exit(0);
			},
		});
	}

	private startOnRemote(prelude: string, { home, cwd }: RemoteAgentStart): void {
		this.prelude = prelude;
		this.stdout.write('Welcome to the remote\n{"not":"acp"}\n');
		this.stdout.write(`\n${SSH_PROTOCOL_START_MARKER}\n${home}\n${cwd}\n`);
	}

	send(msg: ClientMessage): void {
		this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
	}

	update(update: SessionUpdate, sessionId = this.sessionId): void {
		this.send({ method: 'session/update', params: { sessionId, update } });
	}

	private answerPrompt(id: ClientMessage['id']): void {
		const usage = this.promptUsage === undefined ? {} : { usage: this.promptUsage };
		this.send({ id, result: { stopReason: this.stopReason, ...usage } });
	}

	responseTo(id: string | number): ClientMessage | undefined {
		return this.written.find((msg) => msg.id === id && msg.method === undefined);
	}

	/** The requests and notifications the client sent, without JSON-RPC ids. */
	sentCalls(): Array<Pick<ClientMessage, 'method' | 'params'>> {
		return this.written
			.filter((msg) => msg.method !== undefined)
			.map(({ method, params }) => ({ method, params }));
	}

	/** An executable that is not there: no process, so nothing reads stdin or answers. */
	static notInstalled(): FakeAcpAgent {
		const agent = new FakeAcpAgent(false);
		agent.pid = undefined;
		return agent;
	}

	/** What Node reports for {@link notInstalled}: only an error. */
	failToStart(command: string): void {
		this.emit('error', Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' }));
		this.stdout.end();
		this.stderr.end();
	}

	exit(code: number): void {
		if (this.exitCode !== null) return;
		this.exitCode = code;
		this.stdout.end();
		this.stderr.end();
		setImmediate(() => this.emit('close', code, null));
	}

	private handle(msg: ClientMessage): void {
		if (this.pid === undefined) return;
		this.written.push(msg);
		if (msg.method && this.ignores.includes(msg.method)) return;
		if (msg.method === 'initialize') {
			this.send({
				id: msg.id,
				result: {
					protocolVersion: this.protocolVersion,
					agentCapabilities: {
						loadSession: this.loadSession,
						promptCapabilities: { image: this.imagePrompts },
						sessionCapabilities: {
							...(this.resumeSession ? { resume: {} } : {}),
							...(this.sessionPages ? { list: {} } : {}),
							...(this.additionalDirectories ? { additionalDirectories: {} } : {}),
						},
					},
					agentInfo: { name: 'fixture-acp', version: '1.0.0' },
					authMethods: this.authMethods,
				},
			});
			return;
		}
		if (msg.method === 'session/list' && this.sessionPages) {
			this.send({ id: msg.id, result: this.sessionPages[Number(msg.params?.cursor ?? 0)] });
			return;
		}
		if (
			msg.method === 'session/new' ||
			msg.method === 'session/load' ||
			(msg.method === 'session/resume' && this.resumeSession)
		) {
			if (!Array.isArray(msg.params?.mcpServers)) {
				throw new Error('mcpServers is required');
			}
			if (this.holdSession) {
				this.heldSession = msg;
				return;
			}
			if (this.refusesMcpServers && msg.params.mcpServers.length > 0) {
				// Agents repeat what they were sent, so this must never reach the user or a log.
				const message = `bad request ${JSON.stringify(msg.params.mcpServers)}`;
				this.send({ id: msg.id, error: { code: -32602, message } });
				return;
			}
			if (this.sessionError) {
				this.send({ id: msg.id, error: this.sessionError });
				return;
			}
			const loaded = msg.method === 'session/load' ? String(msg.params.sessionId) : undefined;
			const replayed = loaded === undefined ? undefined : this.conversations[loaded];
			for (const update of replayed ?? this.openingUpdates) {
				this.update(update, replayed ? loaded : undefined);
			}
			// ACP answers a load or a resume without a session id.
			this.send({
				id: msg.id,
				result: {
					...(msg.method === 'session/new' ? { sessionId: this.sessionId } : {}),
					...this.sessionFields,
				},
			});
			const configOptions = this.lateConfigOptions;
			if (configOptions) {
				setTimeout(() => {
					this.sessionFields = { ...this.sessionFields, configOptions };
					this.update({ sessionUpdate: 'config_option_update', configOptions } as never);
				}, 10);
			}
			return;
		}
		if (msg.method === 'session/set_mode') {
			const answer = this.modeAnswer;
			if (answer !== 'accept' && 'code' in answer) {
				this.send({ id: msg.id, error: answer });
				return;
			}
			if (answer !== 'accept') {
				this.update({ sessionUpdate: 'current_mode_update', currentModeId: answer.staysIn });
			}
			this.send({ id: msg.id, result: {} });
			return;
		}
		if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
			if (this.settingAnswer !== 'accept') {
				this.send({ id: msg.id, error: this.settingAnswer });
				return;
			}
			if (msg.method === 'session/set_model') {
				this.send({ id: msg.id, result: {} });
				return;
			}
			// ACP answers with every option of the session, as it is now.
			const { configId, value } = msg.params ?? {};
			const options = (this.sessionFields.configOptions ?? []) as Array<Record<string, unknown>>;
			const configOptions = options.map((option) =>
				option.id === configId ? { ...option, currentValue: value } : option
			);
			this.sessionFields = { ...this.sessionFields, configOptions };
			this.send({ id: msg.id, result: { configOptions } });
			return;
		}
		if (msg.method === 'session/prompt') {
			this.update({
				sessionUpdate: 'agent_message_chunk',
				content: { type: 'text', text: 'NATIVE_OK' },
			});
			for (const update of this.promptUpdates) this.update(update);
			if (this.permission) {
				this.send({
					id: 'permission-1',
					method: 'session/request_permission',
					params: {
						sessionId: this.sessionId,
						toolCall: {
							toolCallId: 'call-1',
							title: 'Run tests?',
							name: 'Bash',
							status: 'pending',
						},
						options: this.permissionOptions,
					},
				});
			} else {
				this.answerPrompt(msg.id);
			}
			return;
		}
		if (msg.id === 'permission-1' && msg.method === undefined) {
			this.update({
				sessionUpdate: 'tool_call_update',
				toolCallId: 'call-1',
				status: 'completed',
			});
			const prompt = this.written.findLast((item) => item.method === 'session/prompt');
			this.answerPrompt(prompt?.id);
		}
	}
}
