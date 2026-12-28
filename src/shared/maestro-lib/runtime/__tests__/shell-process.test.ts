/** A Cue shell command another machine asked this host to run (`agent-run` with a `shell`). */

import * as fs from 'fs';
import * as os from 'os';
import { describe, expect, it, vi } from 'vitest';
import { isWindows } from '../../../platformDetection';
import { runShellAsk } from '../shell-process';

const cwd = fs.realpathSync(os.tmpdir());
const agent = { name: 'Archer', cwd };
const never = () => new AbortController().signal;

describe.skipIf(isWindows())('runShellAsk', () => {
	it('keeps stdout, stderr, and the exit code apart, with the variables the asker sent', async () => {
		const started = vi.fn();
		const answer = await runShellAsk(
			{
				command: 'echo "$CUE_TITLE"; echo bad >&2; echo "$MAESTRO_QUERY_SOURCE"; exit 7',
				// What a stranger wrote travels as a value, never as part of the command line.
				shell: { cwd, env: { CUE_TITLE: '$(touch pwned)' } },
				querySource: 'cue',
			},
			agent,
			never(),
			started
		);
		expect(answer).toMatchObject({
			ok: true,
			value: { shell: { exitCode: 7, stdout: '$(touch pwned)\ncue\n', stderr: 'bad\n' } },
		});
		expect(started).toHaveBeenCalledOnce();
	});

	it('answers with the output so far at the timeout, and with an error at a stop', async () => {
		const abortAfterOutput = async (reason?: unknown) => {
			const controller = new AbortController();
			return runShellAsk(
				{ command: 'echo up; exec sleep 30', shell: {} },
				agent,
				controller.signal,
				(running) =>
					running.child.stdout?.once('data', () => setImmediate(() => controller.abort(reason)))
			);
		};
		expect(await abortAfterOutput(new DOMException('late', 'TimeoutError'))).toMatchObject({
			ok: true,
			value: { shell: { stdout: 'up\n', timedOut: true } },
		});
		expect(await abortAfterOutput()).toMatchObject({ ok: false, error: { code: 'rejected' } });
	});

	it('ends a command whose shell exited and left a child in the background', async () => {
		const controller = new AbortController();
		let leftover = 0;
		const answer = await runShellAsk(
			{ command: 'sleep 60 & echo $!', shell: {} },
			agent,
			controller.signal,
			(running) => {
				running.child.stdout?.once('data', (text: string) => (leftover = Number(text)));
				running.child.once('exit', () =>
					setImmediate(() => controller.abort(new DOMException('late', 'TimeoutError')))
				);
			}
		);
		expect(answer).toMatchObject({
			ok: true,
			value: { shell: { exitCode: 0, stdout: `${leftover}\n`, timedOut: true } },
		});
		expect(leftover).toBeGreaterThan(0);
		await vi.waitFor(() => expect(() => process.kill(leftover, 0)).toThrow(), { interval: 5 });
	});
});

describe('runShellAsk refusals', () => {
	it.each([
		['a directory that is not there', { cwd: '/no/such/maestro/dir' }, agent],
		['an agent with no directory', {}, { name: 'Archer' }],
		[
			'an agent this host reaches over SSH',
			{},
			{ ...agent, sessionSshRemoteConfig: { enabled: true, remoteId: 'r' } },
		],
	])('starts nothing for %s', async (_name, shell, owner) => {
		const started = vi.fn();
		expect(await runShellAsk({ command: 'ls', shell }, owner, never(), started)).toMatchObject({
			ok: false,
			error: { code: 'invalid' },
		});
		expect(started).not.toHaveBeenCalled();
	});
});
