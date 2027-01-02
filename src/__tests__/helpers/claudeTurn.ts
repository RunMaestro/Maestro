/**
 * One turn of the real Claude Code CLI, for the opt-in end-to-end suites: how it
 * is started, what its `stream-json` output says it did, and what the provider
 * said each request cost.
 *
 * NOT re-exported from `./index`: only suites that drive a real CLI need it.
 */

import { MCP_CONFIG_BY_AGENT, mergeMcpInjectionArgs } from '../../shared/plugins/mcp-agent-config';
import { providerCliEnv, runProviderCli } from './providerCli';

/** How long one turn may take unless the caller says otherwise. */
export const CLAUDE_TURN_TIMEOUT_MS = 4 * 60_000;

/** One request to the provider, by the provider's own count. */
export interface RequestUsage {
	/** `cache_creation_input_tokens`: prompt tokens written to the cache. */
	write: number;
	/** The part of `write` with the 1-hour lifetime. The rest has the 5-minute one. */
	write1h: number;
	/** `cache_read_input_tokens`: prompt tokens read from it. */
	read: number;
	/** Uncached prompt tokens. */
	input: number;
	output: number;
	/** The Bash commands this response asked for. */
	commands: string[];
}

export interface StreamLine {
	type?: string;
	subtype?: string;
	session_id?: string;
	is_error?: boolean;
	/** Why the CLI wrote an assistant line itself (`rate_limit`, `authentication_failed`). */
	error?: string;
	/** The turn's answer, on the `result` line. */
	result?: string;
	/** On the `system` `init` line: every tool the model is given, and the MCP servers. */
	tools?: string[];
	mcp_servers?: Array<{ name?: string; status?: string }>;
	message?: {
		id?: string;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_read_input_tokens?: number;
			cache_creation?: { ephemeral_1h_input_tokens?: number } | null;
		};
		content?: Array<{
			type?: string;
			id?: string;
			name?: string;
			input?: { command?: string } & Record<string, unknown>;
			/** On a `tool_result` block, in a `user` line. */
			tool_use_id?: string;
			content?: unknown;
			is_error?: boolean;
		}>;
	};
}

/** One tool call the model made, and what came back to it. */
export interface ToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
	result?: { text: string; isError: boolean };
}

/** One finished turn: its session, each request it made, and its answer. */
export interface ClaudeTurn {
	sessionId: string;
	requests: RequestUsage[];
	reply: string;
	/** Every tool call of the turn, in order. */
	toolCalls: ToolCall[];
	/** From the `init` line: the tools offered and each MCP server as `<name>:<status>`. */
	tools: string[];
	mcpServers: string[];
	/** Why the turn is not a finished one, or null. */
	failure: { code: string; message: string } | null;
	/** The CLI's output, as it was printed. */
	raw: string;
}

/**
 * One turn, as the stream of JSON lines `--output-format stream-json` prints.
 * Each assistant message is one request; a message printed in several lines
 * (one per content block) carries the same id and the same usage, so it is
 * counted once and its tool calls are gathered.
 */
export function parseTurn(stdout: string): ClaudeTurn {
	const byMessage = new Map<string, RequestUsage>();
	let sessionId = '';
	let failed = false;
	let errorCode = '';
	let reply = '';
	const toolCalls = new Map<string, ToolCall>();
	let tools: string[] = [];
	let mcpServers: string[] = [];
	for (const raw of stdout.split('\n')) {
		if (!raw.trim().startsWith('{')) continue;
		let line: StreamLine;
		try {
			line = JSON.parse(raw) as StreamLine;
		} catch {
			// The last line of a CLI that was killed can be cut anywhere.
			continue;
		}
		if (typeof line.error === 'string') errorCode = line.error;
		if (line.session_id) sessionId = line.session_id;
		if (line.type === 'result' && line.is_error) failed = true;
		if (line.type === 'result' && typeof line.result === 'string') reply = line.result;
		if (line.type === 'system' && line.subtype === 'init') {
			tools = line.tools ?? [];
			mcpServers = (line.mcp_servers ?? []).map((server) => `${server.name}:${server.status}`);
		}
		if (line.type === 'user') {
			for (const block of line.message?.content ?? []) {
				const call = block.tool_use_id ? toolCalls.get(block.tool_use_id) : undefined;
				if (block.type !== 'tool_result' || !call) continue;
				call.result = { text: blockText(block.content), isError: block.is_error === true };
			}
		}
		if (line.type !== 'assistant' || !line.message?.id) continue;
		const usage = line.message.usage;
		const request = byMessage.get(line.message.id) ?? {
			write: usage?.cache_creation_input_tokens ?? 0,
			write1h: usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0,
			read: usage?.cache_read_input_tokens ?? 0,
			input: usage?.input_tokens ?? 0,
			output: 0,
			commands: [],
		};
		// The last line of a message has its final output count.
		request.output = Math.max(request.output, usage?.output_tokens ?? 0);
		for (const block of line.message.content ?? []) {
			if (block.type === 'tool_use' && block.input?.command) {
				request.commands.push(block.input.command);
			}
			if (block.type === 'tool_use' && block.id && block.name && !toolCalls.has(block.id)) {
				toolCalls.set(block.id, { id: block.id, name: block.name, input: block.input ?? {} });
			}
		}
		byMessage.set(line.message.id, request);
	}
	return {
		sessionId,
		requests: [...byMessage.values()],
		reply,
		toolCalls: [...toolCalls.values()],
		tools,
		mcpServers,
		failure:
			failed || !sessionId
				? { code: errorCode || 'unknown', message: reply || stdout.slice(-2000) }
				: null,
		raw: stdout,
	};
}

/** A turn that did not finish, with whatever it did before that. */
export class ClaudeTurnError extends Error {
	constructor(
		message: string,
		readonly kind: 'timeout' | 'reported' | 'exit',
		readonly turn: ClaudeTurn
	) {
		super(message);
		this.name = 'ClaudeTurnError';
	}
}

export async function claudeTurn(
	prompt: string,
	options: {
		cwd: string;
		baseUrl: string;
		resume?: string;
		allowedTools?: string[];
		/** Tools the turn may not use, even ones an earlier turn of the session allowed. */
		disallowedTools?: string[];
		/** Run the turn in Claude Code's TUI, through this `maestro-p.js`. */
		maestroP?: string;
		/** The MCP bridge arguments a launch was given (`buildMcpInjection`). */
		mcpArgs?: string[];
		/** Defaults to `haiku`. */
		model?: string;
		/** Further CLI options, such as `--settings` or `--plugin-dir`. */
		extraArgs?: string[];
		env?: Record<string, string>;
		timeoutMs?: number;
		/** `--strict-mcp-config` also drops the servers of a `--plugin-dir` plugin. */
		keepPluginMcpServers?: boolean;
	}
): Promise<ClaudeTurn> {
	const base = [
		// Only the MCP servers this turn names: the user's own would add tools
		// and requests that differ between machines.
		...(options.mcpArgs && !options.keepPluginMcpServers ? ['--strict-mcp-config'] : []),
		'--print',
		'--verbose',
		'--model',
		options.model ?? 'haiku',
		// No user hooks or plugins: the request is the CLI's own, the same for every mode.
		'--setting-sources',
		'local',
		'--output-format',
		'stream-json',
		// One argument: maestro-p gives an option it does not know one value.
		'--allowedTools',
		(options.allowedTools ?? ['Bash(cat:*)']).join(','),
		...(options.disallowedTools ? ['--disallowedTools', options.disallowedTools.join(',')] : []),
		...(options.resume ? ['--resume', options.resume] : []),
		...(options.extraArgs ?? []),
	];
	// Where the spawn puts them: `--mcp-config` takes several values, so it goes first.
	const args = mergeMcpInjectionArgs(
		MCP_CONFIG_BY_AGENT['claude-code'],
		base,
		options.mcpArgs ?? []
	);
	// The prompt goes on stdin: `--allowedTools` takes a list, so a prompt placed
	// after it is read as one more tool name.
	const tui = options.maestroP;
	const result = await runProviderCli(
		tui ? process.execPath : 'claude',
		tui ? [tui, ...args] : args,
		{
			cwd: options.cwd,
			timeoutMs: options.timeoutMs ?? CLAUDE_TURN_TIMEOUT_MS,
			env: providerCliEnv({
				ANTHROPIC_BASE_URL: options.baseUrl,
				// A scratch directory is one the TUI has never been told to trust.
				...(tui ? { MAESTRO_P_ACCEPT_WORKSPACE_TRUST: '1' } : {}),
				...options.env,
			}),
			stdin: prompt,
		}
	);
	const turn = parseTurn(result.stdout);
	const name = tui ? 'maestro-p' : 'claude';
	if (result.timedOut) {
		throw new ClaudeTurnError(`${name} ran past ${result.wallMs} ms`, 'timeout', turn);
	}
	if (turn.failure && turn.sessionId) {
		throw new ClaudeTurnError(
			`${name} reported an error: ${turn.failure.message}`,
			'reported',
			turn
		);
	}
	if (result.code !== 0 || turn.failure) {
		throw new ClaudeTurnError(
			`${name} exited ${result.code}: ${(result.stderr || result.stdout).slice(-2000)}`,
			'exit',
			turn
		);
	}
	return turn;
}

/** The text of a `system` or `content` value: a string, or the text blocks of a list. */
export function blockText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) return '';
	return value
		.map((block: { type?: string; text?: string }) => (block?.type === 'text' ? block.text : ''))
		.filter(Boolean)
		.join(' | ');
}

type StatedUsage = NonNullable<NonNullable<StreamLine['message']>['usage']>;

/**
 * What the provider (or a target that speaks its API) said one request cost.
 * A streamed answer states the prompt on `message_start` and the final output
 * on the last `message_delta`; a plain one states both in its `usage`.
 */
export function answeredUsage(responseBody: string): { usage: RequestUsage; text: string } {
	const usage: RequestUsage = {
		write: 0,
		write1h: 0,
		read: 0,
		input: 0,
		output: 0,
		commands: [],
	};
	let text = '';
	const read = (value: StatedUsage | undefined): void => {
		if (!value) return;
		usage.write = Math.max(usage.write, value.cache_creation_input_tokens ?? 0);
		usage.write1h = Math.max(usage.write1h, value.cache_creation?.ephemeral_1h_input_tokens ?? 0);
		usage.read = Math.max(usage.read, value.cache_read_input_tokens ?? 0);
		usage.input = Math.max(usage.input, value.input_tokens ?? 0);
		usage.output = Math.max(usage.output, value.output_tokens ?? 0);
	};
	const events = responseBody.trimStart().startsWith('{')
		? [responseBody]
		: responseBody
				.split('\n')
				.filter((line) => line.startsWith('data: {'))
				.map((line) => line.slice('data: '.length));
	for (const raw of events) {
		let event: {
			usage?: StatedUsage;
			message?: { usage?: StatedUsage };
			content?: unknown;
			delta?: { type?: string; text?: string };
		};
		try {
			event = JSON.parse(raw);
		} catch {
			continue;
		}
		read(event.message?.usage);
		read(event.usage);
		text += blockText(event.content);
		if (event.delta?.type === 'text_delta') text += event.delta.text ?? '';
	}
	return { usage, text };
}
