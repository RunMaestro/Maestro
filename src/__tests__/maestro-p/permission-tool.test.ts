/**
 * @file permission-tool.test.ts
 * @description Tests for src/maestro-p/permission-tool.ts - finding the caller's
 * `--permission-prompt-tool` and asking it, as `claude -p` would.
 */

import { EventEmitter } from 'events';
import path from 'path';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';

import {
	parsePermissionToolResult,
	PermissionToolClient,
	readMcpConfigValues,
	readPermissionPromptTool,
	resolvePermissionToolServer,
	type PermissionToolServer,
} from '../../maestro-p/permission-tool';

const RELAY = 'mcp__maestro_permissions__approve';

describe('readPermissionPromptTool / readMcpConfigValues', () => {
	it('reads both flag spellings, and every --mcp-config value up to the next flag', () => {
		const args = [
			'--permission-prompt-tool',
			RELAY,
			'--mcp-config',
			'a.json',
			'{"x":1}',
			'--',
			'prompt',
		];
		expect(readPermissionPromptTool(args)).toBe(RELAY);
		expect(readPermissionPromptTool([`--permission-prompt-tool=${RELAY}`])).toBe(RELAY);
		expect(readMcpConfigValues(args)).toEqual(['a.json', '{"x":1}']);
		expect(readMcpConfigValues(['--mcp-config=b.json'])).toEqual(['b.json']);
	});

	it('reads no tool from a flag with no value', () => {
		expect(readPermissionPromptTool(['--permission-prompt-tool', '--model', 'x'])).toBeNull();
		expect(readPermissionPromptTool([])).toBeNull();
	});
});

describe('resolvePermissionToolServer', () => {
	const relayConfig = {
		mcpServers: {
			other: { command: 'other' },
			maestro_permissions: {
				command: '/app/electron',
				args: ['bridge.js'],
				env: { TOKEN: 't', N: 1 },
			},
		},
	};

	it('finds the stdio server a config file names for the tool', () => {
		const readFile = vi.fn(() => JSON.stringify(relayConfig));
		expect(resolvePermissionToolServer(RELAY, ['relay.json'], '/work', readFile)).toEqual({
			command: '/app/electron',
			args: ['bridge.js'],
			env: { TOKEN: 't' },
			tool: 'approve',
		});
		// Resolved against the cwd, which on Windows also gains a drive letter.
		expect(readFile).toHaveBeenCalledWith(path.resolve('/work', 'relay.json'));
	});

	// Claude turns every character of a server name outside [A-Za-z0-9_-] into `_`.
	it('matches an inline config whose server name claude rewrites', () => {
		const inline = JSON.stringify({
			mcpServers: { 'my.perm': { command: 'node', args: ['s.js'] } },
		});
		expect(resolvePermissionToolServer('mcp__my_perm__ok', [inline], '/work')?.tool).toBe('ok');
	});

	it('finds nothing for an unreadable config or a server it cannot start', () => {
		const unreadable = () => {
			throw new Error('ENOENT');
		};
		expect(resolvePermissionToolServer(RELAY, ['gone.json'], '/work', unreadable)).toBeNull();
		const http = JSON.stringify({
			mcpServers: { maestro_permissions: { type: 'http', url: 'x' } },
		});
		expect(resolvePermissionToolServer(RELAY, [http], '/work')).toBeNull();
	});
});

describe('parsePermissionToolResult', () => {
	const text = (value: string, isError?: boolean) => ({
		content: [{ type: 'text', text: value }],
		isError,
	});

	it('reads an allow and a deny', () => {
		expect(parsePermissionToolResult(text('{"behavior":"allow","updatedInput":{"a":1}}'))).toEqual({
			behavior: 'allow',
			updatedInput: { a: 1 },
		});
		expect(parsePermissionToolResult(text('{"behavior":"deny","message":"no"}'))).toEqual({
			behavior: 'deny',
			message: 'no',
		});
	});

	// A malformed answer must never approve.
	it('reads anything else as a denial', () => {
		for (const result of [null, text('not json'), text('{"behavior":"maybe"}'), { content: [] }]) {
			expect(parsePermissionToolResult(result).behavior).toBe('deny');
		}
		expect(parsePermissionToolResult(text('{"behavior":"allow"}', true))).toEqual({
			behavior: 'deny',
			message: '{"behavior":"allow"}',
		});
	});
});

describe('PermissionToolClient', () => {
	const server: PermissionToolServer = {
		command: 'node',
		args: ['s.js'],
		env: { TOKEN: 't' },
		tool: 'approve',
	};

	/** A fake stdio MCP server: answers initialize, then `onCall` for tools/call. */
	function fakeSpawn(onCall: (args: unknown) => unknown) {
		const children: EventEmitter[] = [];
		const spawnImpl = vi.fn(() => {
			const child = new EventEmitter() as EventEmitter & {
				stdin: PassThrough;
				stdout: PassThrough;
				kill: () => void;
			};
			child.stdin = new PassThrough();
			child.stdout = new PassThrough();
			child.kill = vi.fn();
			let pending = '';
			child.stdin.on('data', (chunk: Buffer) => {
				pending += chunk.toString();
				for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) {
					const message = JSON.parse(pending.slice(0, i));
					pending = pending.slice(i + 1);
					if (message.id === undefined) continue;
					const result =
						message.method === 'tools/call' ? onCall(message.params) : { capabilities: {} };
					child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
				}
			});
			children.push(child);
			return child;
		});
		return { spawnImpl, children };
	}

	it('starts the server once and asks it with the arguments claude -p sends', async () => {
		const calls: unknown[] = [];
		const { spawnImpl } = fakeSpawn((params) => {
			calls.push(params);
			return { content: [{ type: 'text', text: '{"behavior":"allow"}' }] };
		});
		const client = new PermissionToolClient(server, {
			cwd: '/work',
			env: { HOME: '/h' },
			spawnImpl: spawnImpl as never,
		});
		const request = { tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' };

		expect(await client.decide(request)).toEqual({ behavior: 'allow' });
		expect(await client.decide(request)).toEqual({ behavior: 'allow' });
		expect(spawnImpl).toHaveBeenCalledTimes(1);
		expect(spawnImpl).toHaveBeenCalledWith('node', ['s.js'], {
			cwd: '/work',
			env: { HOME: '/h', TOKEN: 't' },
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		expect(calls).toEqual([
			{ name: 'approve', arguments: request },
			{ name: 'approve', arguments: request },
		]);
		client.close();
	});

	// A server that dies or never answers refuses the call, never approves it.
	it('denies when the server exits or does not answer in time', async () => {
		const { spawnImpl, children } = fakeSpawn(() => new Promise(() => {}));
		const silent = fakeSpawn(() => undefined);
		const request = { tool_name: 'Bash', input: {}, tool_use_id: 'toolu_1' };

		const dying = new PermissionToolClient(server, {
			cwd: '/w',
			env: {},
			spawnImpl: (() => {
				const child = spawnImpl();
				setTimeout(() => child.emit('exit', 1), 0);
				return child;
			}) as never,
		});
		expect((await dying.decide(request)).behavior).toBe('deny');
		expect(children).toHaveLength(1);

		vi.useFakeTimers();
		try {
			const slow = new PermissionToolClient(server, {
				cwd: '/w',
				env: {},
				timeoutMs: 50,
				spawnImpl: (() => {
					const child = silent.spawnImpl();
					child.stdin.removeAllListeners('data');
					return child;
				}) as never,
			});
			const decision = slow.decide(request);
			await vi.advanceTimersByTimeAsync(60);
			expect(await decision).toMatchObject({ behavior: 'deny' });
		} finally {
			vi.useRealTimers();
		}
	});
});
