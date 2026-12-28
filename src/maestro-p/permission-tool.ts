// The caller's `--permission-prompt-tool`, asked from the TUI.
//
// `claude -p --permission-prompt-tool mcp__<server>__<tool>` asks that MCP tool
// for a decision whenever a tool call needs permission. Maestro's Standard mode
// uses it: the tool is its permission relay, which shows the call in the app and
// returns the user's answer. The TUI ignores the flag (measured on claude
// 2.1.353: the tool is never called, the native prompt appears instead), so
// without this a Standard-mode turn on the TUI had no one to answer it.
//
// maestro-p closes the gap the way `claude -p` would: it starts the tool's
// server from the same `--mcp-config`, calls the tool with the same arguments
// (`tool_name`, `input`, `tool_use_id`), and answers the TUI's prompt with the
// decision. Only a stdio server can be started this way; any other leaves the
// turn refusing its prompts, as a turn with no tool does.

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { isFlagToken } from './args';
import { VERSION } from './package-info';

/** The decision a permission prompt tool returns, as `claude -p` reads it. */
export type PermissionToolDecision =
	| { behavior: 'allow'; updatedInput?: Record<string, unknown> }
	| { behavior: 'deny'; message: string };

/** The arguments `claude -p` passes the tool. */
export interface PermissionToolRequest {
	tool_name: string;
	input: Record<string, unknown>;
	tool_use_id: string;
}

/** How to start the tool's MCP server, and the tool's name on that server. */
export interface PermissionToolServer {
	command: string;
	args: string[];
	env: Record<string, string>;
	tool: string;
}

/** Longest a decision may take. The relay itself denies after 5 minutes. */
export const PERMISSION_TOOL_TIMEOUT_MS = 10 * 60 * 1000;

const MCP_PROTOCOL_VERSION = '2025-06-18';

/** The value of `--permission-prompt-tool`, or null. */
export function readPermissionPromptTool(args: readonly string[]): string | null {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg.startsWith('--permission-prompt-tool=')) {
			return arg.slice('--permission-prompt-tool='.length) || null;
		}
		if (arg === '--permission-prompt-tool') {
			const value = args[i + 1];
			return value !== undefined && !isFlagToken(value) ? value : null;
		}
	}
	return null;
}

/** Every `--mcp-config` value (a file path or inline JSON), in order. */
export function readMcpConfigValues(args: readonly string[]): string[] {
	const values: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg.startsWith('--mcp-config=')) {
			values.push(arg.slice('--mcp-config='.length));
			continue;
		}
		if (arg !== '--mcp-config') continue;
		while (i + 1 < args.length && !isFlagToken(args[i + 1])) {
			values.push(args[i + 1]);
			i += 1;
		}
	}
	return values;
}

// Claude names a server's tools `mcp__<server>__<tool>`, with every character
// outside [A-Za-z0-9_-] of the server's name turned into `_`.
function toolPrefix(serverName: string): string {
	return `mcp__${serverName.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
}

function stringRecord(value: unknown): Record<string, string> {
	if (!value || typeof value !== 'object') return {};
	const out: Record<string, string> = {};
	for (const [key, v] of Object.entries(value)) {
		if (typeof v === 'string') out[key] = v;
	}
	return out;
}

/**
 * The stdio server that serves `toolName`, from the `--mcp-config` values.
 * Null when no config names it, a config cannot be read, or the server is not
 * started from a command.
 */
export function resolvePermissionToolServer(
	toolName: string,
	configValues: readonly string[],
	cwd: string,
	readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8')
): PermissionToolServer | null {
	for (const value of configValues) {
		let config: unknown;
		try {
			const text = value.trim().startsWith('{') ? value : readFile(path.resolve(cwd, value));
			config = JSON.parse(text);
		} catch {
			continue;
		}
		const servers = (config as { mcpServers?: unknown } | null)?.mcpServers;
		if (!servers || typeof servers !== 'object') continue;
		for (const [name, spec] of Object.entries(servers as Record<string, unknown>)) {
			const prefix = toolPrefix(name);
			if (!toolName.startsWith(prefix) || toolName.length === prefix.length) continue;
			const server = spec as { type?: unknown; command?: unknown; args?: unknown; env?: unknown };
			if (typeof server?.command !== 'string') return null;
			if (server.type !== undefined && server.type !== 'stdio') return null;
			const args = Array.isArray(server.args)
				? server.args.filter((a): a is string => typeof a === 'string')
				: [];
			return {
				command: server.command,
				args,
				env: stringRecord(server.env),
				tool: toolName.slice(prefix.length),
			};
		}
	}
	return null;
}

/**
 * Read a decision from a `tools/call` result: the first text block holds it as
 * JSON. Anything else is a denial, so a malformed answer never approves.
 */
export function parsePermissionToolResult(result: unknown): PermissionToolDecision {
	const malformed: PermissionToolDecision = {
		behavior: 'deny',
		message: 'The permission tool gave no readable decision, so this call was refused.',
	};
	if (!result || typeof result !== 'object') return malformed;
	const { content, isError } = result as { content?: unknown; isError?: unknown };
	if (!Array.isArray(content)) return malformed;
	const text = content.find(
		(block): block is { type: 'text'; text: string } =>
			!!block && block.type === 'text' && typeof block.text === 'string'
	)?.text;
	if (text === undefined) return malformed;
	if (isError === true) return { behavior: 'deny', message: text || malformed.message };
	let decision: unknown;
	try {
		decision = JSON.parse(text);
	} catch {
		return malformed;
	}
	const { behavior, message, updatedInput } = (decision ?? {}) as Record<string, unknown>;
	if (behavior === 'allow') {
		return updatedInput && typeof updatedInput === 'object' && !Array.isArray(updatedInput)
			? { behavior: 'allow', updatedInput: updatedInput as Record<string, unknown> }
			: { behavior: 'allow' };
	}
	if (behavior === 'deny') {
		return { behavior: 'deny', message: typeof message === 'string' ? message : '' };
	}
	return malformed;
}

interface PendingRpc {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
}

export interface PermissionToolClientOptions {
	cwd: string;
	/** The environment the server starts in, before the config's own `env`. */
	env: NodeJS.ProcessEnv;
	timeoutMs?: number;
	spawnImpl?: typeof spawn;
}

/**
 * A minimal MCP client for one stdio server: started on the first decision,
 * kept for the rest of the turn, and started again if it exits.
 */
export class PermissionToolClient {
	private child: ChildProcess | null = null;
	private ready: Promise<void> | null = null;
	private nextId = 1;
	private buffer = '';
	private readonly pending = new Map<number, PendingRpc>();

	constructor(
		private readonly server: PermissionToolServer,
		private readonly options: PermissionToolClientOptions
	) {}

	/** Ask the tool about one call. A failure of any kind is a denial. */
	async decide(request: PermissionToolRequest): Promise<PermissionToolDecision> {
		try {
			await this.start();
			const result = await this.rpc('tools/call', {
				name: this.server.tool,
				arguments: request,
			});
			return parsePermissionToolResult(result);
		} catch (error) {
			return {
				behavior: 'deny',
				message: `The permission tool could not be asked (${(error as Error).message}), so this call was refused.`,
			};
		}
	}

	close(): void {
		const child = this.child;
		this.reset(new Error('closed'));
		child?.kill();
	}

	private start(): Promise<void> {
		if (this.ready) return this.ready;
		const spawnImpl = this.options.spawnImpl ?? spawn;
		const child = spawnImpl(this.server.command, this.server.args, {
			cwd: this.options.cwd,
			env: { ...this.options.env, ...this.server.env },
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		this.child = child;
		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => this.onData(chunk));
		child.on('error', (error) => this.onGone(child, error));
		child.on('exit', (code) => this.onGone(child, new Error(`server exited with code ${code}`)));
		child.stdin?.on('error', () => {
			// An exit or spawn error follows and fails the pending calls.
		});
		this.ready = this.rpc('initialize', {
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: 'maestro-p', version: VERSION },
		}).then(() => {
			this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
		});
		// A failed start is retried on the next decision.
		this.ready.catch(() => {
			if (this.child === child) this.ready = null;
		});
		return this.ready;
	}

	private rpc(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error('no answer in time'));
			}, this.options.timeoutMs ?? PERMISSION_TOOL_TIMEOUT_MS);
			this.pending.set(id, {
				resolve: (result) => {
					clearTimeout(timer);
					resolve(result);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.send({ jsonrpc: '2.0', id, method, params });
		});
	}

	private send(message: unknown): void {
		this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		for (let newline = this.buffer.indexOf('\n'); newline >= 0; ) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			newline = this.buffer.indexOf('\n');
			if (!line) continue;
			let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			if (typeof message.id !== 'number') continue;
			const call = this.pending.get(message.id);
			if (!call) continue;
			this.pending.delete(message.id);
			if (message.error) {
				const text = typeof message.error.message === 'string' ? message.error.message : 'error';
				call.reject(new Error(text));
			} else {
				call.resolve(message.result);
			}
		}
	}

	private onGone(child: ChildProcess, error: Error): void {
		if (this.child !== child) return;
		this.reset(error);
	}

	private reset(error: Error): void {
		this.child = null;
		this.ready = null;
		this.buffer = '';
		const calls = [...this.pending.values()];
		this.pending.clear();
		for (const call of calls) call.reject(error);
	}
}
