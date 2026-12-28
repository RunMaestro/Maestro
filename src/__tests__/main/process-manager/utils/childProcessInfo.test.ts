import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecFile = vi.fn();
let mockIsWindows = true;

vi.mock('child_process', () => ({
	execFile: (...args: unknown[]) => mockExecFile(...args),
}));

vi.mock('../../../../shared/platformDetection', () => ({
	isWindows: () => mockIsWindows,
}));

import {
	getChildProcesses,
	parsePowerShellCimJson,
	parseWmicCsv,
} from '../../../../main/process-manager/utils/childProcessInfo';

describe('childProcessInfo', () => {
	beforeEach(() => {
		mockExecFile.mockReset();
		mockIsWindows = true;
	});

	it('parses wmic CSV output on Windows', async () => {
		const wmicSample =
			'Node,CommandLine,ProcessId\r\n' +
			'WORKSTATION,node.exe C:\\repo\\build.js --watch,4201\r\n' +
			'WORKSTATION,"npm.cmd" run test,4202\r\n';
		expect(parseWmicCsv(wmicSample)).toEqual([
			{ pid: 4201, command: 'node.exe C:\\repo\\build.js --watch' },
			{ pid: 4202, command: '"npm.cmd" run test' },
		]);

		mockExecFile.mockImplementationOnce(
			(
				cmd: string,
				_args: string[],
				_opts: unknown,
				cb: (err: Error | null, stdout: string) => void
			) => {
				expect(cmd).toBe('wmic');
				cb(null, wmicSample);
			}
		);

		const result = await getChildProcesses(1000, { reportUnknown: true });
		expect(result).toEqual([
			{ pid: 4201, command: 'node.exe C:\\repo\\build.js --watch' },
			{ pid: 4202, command: '"npm.cmd" run test' },
		]);
	});

	it('keeps an elevated wmic child by its Name when CommandLine is hidden', () => {
		const wmicSample =
			'\r\nNode,CommandLine,Name,ProcessId\r\n' +
			'WORKSTATION,node.exe build.js --out a,b,node.exe,4201\r\n' +
			'WORKSTATION,,msbuild.exe,4203\r\n';
		expect(parseWmicCsv(wmicSample)).toEqual([
			{ pid: 4201, command: 'node.exe build.js --out a,b' },
			{ pid: 4203, command: 'msbuild.exe' },
		]);
	});

	it('falls back to PowerShell CIM on Windows when wmic fails (single object, array, and empty)', async () => {
		expect(
			parsePowerShellCimJson('{"ProcessId":5100,"CommandLine":"cargo build --release"}')
		).toEqual([{ pid: 5100, command: 'cargo build --release' }]);
		expect(
			parsePowerShellCimJson(
				'[{"ProcessId":5100,"CommandLine":"cargo build"},{"ProcessId":5101,"CommandLine":"rustc"}]'
			)
		).toEqual([
			{ pid: 5100, command: 'cargo build' },
			{ pid: 5101, command: 'rustc' },
		]);
		expect(parsePowerShellCimJson('   \r\n')).toEqual([]);
		expect(
			parsePowerShellCimJson('{"ProcessId":5102,"Name":"elevated-build.exe","CommandLine":null}')
		).toEqual([{ pid: 5102, command: 'elevated-build.exe' }]);

		mockExecFile
			.mockImplementationOnce(
				(
					cmd: string,
					_args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string) => void
				) => {
					expect(cmd).toBe('wmic');
					cb(Object.assign(new Error('spawn wmic ENOENT'), { code: 'ENOENT' }), '');
				}
			)
			.mockImplementationOnce(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string) => void
				) => {
					expect(cmd).toBe('powershell.exe');
					expect(args).toContain('-NoProfile');
					expect(args).toContain('-NonInteractive');
					cb(null, '{"ProcessId":5100,"CommandLine":"cargo build --release"}');
				}
			);

		const result = await getChildProcesses(1000, { reportUnknown: true });
		expect(result).toEqual([{ pid: 5100, command: 'cargo build --release' }]);
	});

	it('returns null with reportUnknown (and [] by default) when both wmic and PowerShell fail', async () => {
		const failBoth = () => {
			mockExecFile
				.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
					cb(new Error('wmic ENOENT'))
				)
				.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
					cb(new Error('powershell failed'))
				);
		};

		failBoth();
		expect(await getChildProcesses(1000, { reportUnknown: true })).toBeNull();

		failBoth();
		expect(await getChildProcesses(1000)).toEqual([]);
	});

	it('distinguishes pgrep no-match (exit code 1) from enumeration failure on POSIX', async () => {
		mockIsWindows = false;

		// pgrep exit code 1 -> confirmed idle ([]) even with reportUnknown: true
		mockExecFile
			.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
				cb(Object.assign(new Error('ps --ppid unsupported'), { code: 1 }))
			)
			.mockImplementationOnce(
				(_c: string, _a: string[], _o: unknown, cb: (e: null, s: string) => void) => cb(null, '')
			)
			.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
				cb(Object.assign(new Error('no matching processes'), { code: 1 }))
			);
		expect(await getChildProcesses(1000, { reportUnknown: true })).toEqual([]);

		// pgrep spawn failure (ENOENT) -> null with reportUnknown: true, [] by default
		const failPgrep = (err: Error) => {
			mockExecFile
				.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
					cb(Object.assign(new Error('ps --ppid failed'), { code: 2 }))
				)
				.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
					cb(new Error('ps failed'))
				)
				.mockImplementationOnce((_c: string, _a: string[], _o: unknown, cb: (e: Error) => void) =>
					cb(err)
				);
		};

		failPgrep(Object.assign(new Error('spawn pgrep ENOENT'), { code: 'ENOENT' }));
		expect(await getChildProcesses(1000, { reportUnknown: true })).toBeNull();

		failPgrep(Object.assign(new Error('pgrep timed out'), { killed: true }));
		expect(await getChildProcesses(1000, { reportUnknown: true })).toBeNull();

		failPgrep(Object.assign(new Error('spawn pgrep ENOENT'), { code: 'ENOENT' }));
		expect(await getChildProcesses(1000)).toEqual([]);
	});
});
