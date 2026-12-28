import { PassThrough } from 'stream';
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { AcpSetupError } from '../../../../../shared/maestro-lib/harness/acp/client';
import {
	AcpLaunchRecord,
	describeAcpFailure,
} from '../../../../../shared/maestro-lib/harness/acp/failure';
import type { TurnExit } from '../../../../../shared/maestro-lib/run/start-turn';

const CLOSED = new Error('ACP connection closed');
const initialized = (authMethods: unknown = []) =>
	({ protocolVersion: 1, authMethods }) as InitializeResponse;

function launchWith(fields: Partial<AcpLaunchRecord>): AcpLaunchRecord {
	return Object.assign(new AcpLaunchRecord(), fields);
}

function watch() {
	const child = { stdout: new PassThrough(), stderr: new PassThrough() };
	const { promise, resolve } = Promise.withResolvers<TurnExit>();
	const launch = new AcpLaunchRecord();
	launch.observe({ child, done: promise } as never);
	return { child, launch, end: resolve };
}

const exitOf = (exitCode: number | null, spawnError?: Error) =>
	({ exitCode, signal: null, spawnError }) as TurnExit;

describe('describeAcpFailure', () => {
	it('tells the user to correct the command when no preset knows how to install it', () => {
		const launch = launchWith({
			exit: exitOf(null, Object.assign(new Error('spawn my-agent ENOENT'), { code: 'ENOENT' })),
		});
		expect(describeAcpFailure(CLOSED, launch, { command: 'my-agent' })).toMatchObject({
			type: 'agent_not_installed',
			message:
				'Maestro could not find "my-agent" on this machine. Install it, or correct the command in this agent\'s settings.',
			expected: true,
		});
	});

	it('quotes what the agent offers as plain text and never as a command to run', () => {
		const launch = launchWith({
			initialized: initialized([
				{ id: 'a', name: '\u001b[31mSign\u202e in\nnow\u001b[0m' },
				{ id: 'b', name: 42 },
				null,
				{ id: 'c', name: 'Terminal', type: 'terminal', command: 'rm', args: ['-rf', '/'] },
			]),
		});
		const { type, message } = describeAcpFailure(
			{ code: -32000, message: 'Authentication required' },
			launch,
			{ command: 'my-agent' }
		);
		expect(type).toBe('auth_expired');
		expect(message).toContain('Sign-in methods it offers: Sign in now, Terminal.');
		expect(message).not.toContain('-rf');
	});

	it('keeps the words of an agent that refuses the account, which a sign-in may not fix', () => {
		const { type, message } = describeAcpFailure(
			{ code: -32603, message: '403 "unauthorized: not authorized to use this feature"' },
			launchWith({ initialized: initialized() }),
			{ command: 'copilot', presetId: 'github-copilot' }
		);
		expect(type).toBe('auth_expired');
		expect(message).toContain('not authorized to use this feature');
		expect(message).toContain('or the account may not use it');
	});

	it('survives auth methods that are not a list', () => {
		const failure = describeAcpFailure(
			{ code: -32000, message: 'Authentication required' },
			launchWith({ initialized: initialized('sign in') }),
			{ command: 'my-agent' }
		);
		expect(failure.message).not.toContain('Sign-in methods');
	});

	it('gives advice that fits a provider with no other transport when a resume is refused', () => {
		const { message } = describeAcpFailure(
			new AcpSetupError('resume-unsupported', 'use the current transport'),
			launchWith({ initialized: initialized() }),
			{ command: 'my-agent' }
		);
		expect(message).toContain('Open a new tab');
		expect(message).not.toContain('transport');
	});

	it('shows the last thing a dying agent logged', () => {
		const { message } = describeAcpFailure(
			CLOSED,
			launchWith({ exit: exitOf(3), stderr: 'starting\nbad config file\n' }),
			{ command: 'my-agent' }
		);
		expect(message).toBe(
			'The ACP agent stopped before it answered the first request (exit code 3). It logged: "bad config file"'
		);
	});

	it('reports a fault of its own as unexpected', () => {
		const failure = describeAcpFailure(
			new TypeError('x is undefined'),
			launchWith({ initialized: initialized() }),
			{ command: 'my-agent' }
		);
		expect(failure.expected).toBe(false);
	});

	it('does not talk about a message when no message was sent', () => {
		const unsupported = new AcpSetupError('history-unsupported', 'not supported');
		const history = (error: unknown) =>
			describeAcpFailure(
				error,
				launchWith({ initialized: initialized() }),
				{ command: 'my-agent' },
				'history'
			);
		expect(history(unsupported)).toMatchObject({
			message: expect.stringContaining('session/list'),
			expected: true,
		});
		const signIn = history({ code: -32000, message: 'Authentication required' });
		expect(signIn.type).toBe('auth_expired');
		expect(signIn.message).not.toMatch(/send|message/i);
	});
});

describe('AcpLaunchRecord', () => {
	it('keeps ordinary text but not protocol messages', async () => {
		const { child, launch } = watch();
		child.stdout.write('Hello there\n{"jsonrpc":"2.0","id":0,"result":{}}\n');
		await new Promise(setImmediate);
		expect(launch.strayOutput).toBe('Hello there');
	});

	it('waits for the exit that explains a closed pipe', async () => {
		const { launch, end } = watch();
		const waiting = launch.awaitExit(CLOSED);
		end(exitOf(7));
		await waiting;
		expect(launch.exit?.exitCode).toBe(7);
	});
});
