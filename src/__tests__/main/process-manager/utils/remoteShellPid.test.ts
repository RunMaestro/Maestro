import { execFileSync } from 'child_process';
import { describe, it, expect, vi } from 'vitest';
import {
	REMOTE_SHELL_PID_REPORT,
	createRemoteShellPidReader,
} from '../../../../main/process-manager/utils/remoteShellPid';

const report = (pid: number | string) => `\x1b]7737;maestro-shell-pid=${pid}\x07`;

describe('createRemoteShellPidReader', () => {
	it('takes the pid out of the output and reports it', () => {
		const onPid = vi.fn();
		const read = createRemoteShellPidReader(onPid);

		expect(read(`banner\r\n${report(4242)}$ `)).toBe('banner\r\n$ ');
		expect(onPid).toHaveBeenCalledWith(4242);
	});

	it('joins a report split across output chunks without printing its pieces', () => {
		const onPid = vi.fn();
		const read = createRemoteShellPidReader(onPid);
		const whole = `hello ${report(31337)}prompt$ `;

		const pieces = [whole.slice(0, 8), whole.slice(8, 20), whole.slice(20, 33), whole.slice(33)];
		const out = pieces.map(read).join('');

		expect(out).toBe('hello prompt$ ');
		expect(onPid).toHaveBeenCalledOnce();
		expect(onPid).toHaveBeenCalledWith(31337);
	});

	it('passes output with no report through, releasing a held escape on the next chunk', () => {
		const onPid = vi.fn();
		const read = createRemoteShellPidReader(onPid);

		const first = read('colored \x1b');
		const second = read('[31mred\x1b[0m');

		expect(first + second).toBe('colored \x1b[31mred\x1b[0m');
		expect(onPid).not.toHaveBeenCalled();
	});

	it('takes only the first report and leaves a later one alone', () => {
		const onPid = vi.fn();
		const read = createRemoteShellPidReader(onPid);

		expect(read(report(100))).toBe('');
		expect(read(`cat file\r\n${report(200)}`)).toBe(`cat file\r\n${report(200)}`);
		expect(onPid).toHaveBeenCalledOnce();
		expect(onPid).toHaveBeenCalledWith(100);
	});

	it('stops looking once a long stretch of output went by without a report', () => {
		const onPid = vi.fn();
		const read = createRemoteShellPidReader(onPid);

		read('x'.repeat(70 * 1024));

		expect(read(report(7))).toBe(report(7));
		expect(onPid).not.toHaveBeenCalled();
	});
});

describe('REMOTE_SHELL_PID_REPORT', () => {
	it('never puts a backslash before a double quote, so Windows argv quoting keeps it intact', () => {
		expect(REMOTE_SHELL_PID_REPORT).not.toMatch(/\\"/);
	});

	it('runs in its own sh, so it does not depend on the login shell knowing $$', () => {
		expect(REMOTE_SHELL_PID_REPORT.startsWith("/bin/sh -c '")).toBe(true);
		expect(REMOTE_SHELL_PID_REPORT.endsWith("'")).toBe(true);
		expect(REMOTE_SHELL_PID_REPORT).not.toContain('$$');
	});

	it.skipIf(process.platform === 'win32')(
		'reports the pid of the shell that runs it, which exec keeps',
		() => {
			// The outer sh stands in for the remote login shell running the command
			// chain; its own pid is what the chain then `exec`s into the user's shell.
			const output = execFileSync('sh', ['-c', `${REMOTE_SHELL_PID_REPORT} && echo "shell=$$"`], {
				encoding: 'utf8',
			});
			const onPid = vi.fn();
			const rest = createRemoteShellPidReader(onPid)(output);
			const shellPid = Number(/shell=(\d+)/.exec(rest)?.[1]);

			expect(shellPid).toBeGreaterThan(0);
			expect(onPid).toHaveBeenCalledWith(shellPid);
			expect(rest).toBe(`shell=${shellPid}\n`);
		}
	);

	it.skipIf(process.platform === 'win32')(
		'does not depend on the PATH the env exports set before it',
		() => {
			// A custom PATH without the system folders must not stop the chain before
			// `exec "$SHELL"`: a bare `sh` is not found here and the step exits 127.
			const output = execFileSync(
				'/bin/sh',
				['-c', `export PATH=/nonexistent && ${REMOTE_SHELL_PID_REPORT} && echo "shell=$$"`],
				{ encoding: 'utf8' }
			);
			const onPid = vi.fn();
			const rest = createRemoteShellPidReader(onPid)(output);
			const shellPid = Number(/shell=(\d+)/.exec(rest)?.[1]);

			expect(shellPid).toBeGreaterThan(0);
			expect(onPid).toHaveBeenCalledWith(shellPid);
		}
	);
});
