import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import {
	HERMES_GATEWAY_MODULE,
	resolveHermesGatewayLaunch,
} from '../../../../shared/maestro-lib/providers/hermes-launch';

const isWin = process.platform === 'win32';

function venvPython(codeDir: string): string {
	return join(codeDir, 'venv', isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');
}

function touch(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, '');
}

describe('resolveHermesGatewayLaunch', () => {
	let root = '';

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'maestro-hermes-launch-'));
		vi.stubEnv('HERMES_HOME', '');
		vi.stubEnv('PYTHONPATH', '');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it('runs the gateway through the hermes launcher when no venv exists (Hermes v1.0.0)', () => {
		const command = join(root, '.local', 'bin', 'hermes');
		touch(command);
		const hermesHome = join(root, '.hermes');
		mkdirSync(join(hermesHome, 'hermes-agent'), { recursive: true });

		for (const customEnvVars of [undefined, { HERMES_HOME: hermesHome }]) {
			const launch = resolveHermesGatewayLaunch({ command, args: ['--yolo'], customEnvVars });
			expect(launch.command).toBe(command);
			expect(launch.args).toEqual(['--run-module', HERMES_GATEWAY_MODULE]);
			expect(launch.customEnvVars).toEqual(customEnvVars);
		}
	});

	it('finds the venv under the user HERMES_HOME without repointing HERMES_HOME at the code', () => {
		const hermesHome = join(root, '.hermes');
		const codeDir = join(hermesHome, 'hermes-agent');
		touch(venvPython(codeDir));

		const launch = resolveHermesGatewayLaunch({
			command: 'hermes',
			args: [],
			customEnvVars: { HERMES_HOME: hermesHome },
		});
		expect(launch.command).toBe(venvPython(codeDir));
		expect(launch.args).toEqual(['-m', HERMES_GATEWAY_MODULE]);
		expect(launch.customEnvVars).toEqual({ HERMES_HOME: hermesHome, PYTHONPATH: codeDir });
	});

	it('finds the venv beside an installed launcher and leaves HERMES_HOME unset', () => {
		const command = join(root, 'opt', 'bin', 'hermes');
		touch(command);
		const codeDir = join(root, 'opt', 'hermes-agent');
		touch(venvPython(codeDir));

		const launch = resolveHermesGatewayLaunch({
			command,
			customEnvVars: { PYTHONPATH: 'extra' },
		});
		expect(launch.command).toBe(venvPython(codeDir));
		expect(launch.customEnvVars).toEqual({ PYTHONPATH: [codeDir, 'extra'].join(delimiter) });
		expect(launch.customEnvVars).not.toHaveProperty('HERMES_HOME');
	});

	it('passes an already-resolved gateway launch through', () => {
		const config = { command: 'python', args: ['-m', HERMES_GATEWAY_MODULE] };
		expect(resolveHermesGatewayLaunch(config)).toBe(config);
	});

	it('refuses when there is neither a venv nor a command', () => {
		expect(() => resolveHermesGatewayLaunch({ command: '' })).toThrow(
			/Cannot locate the Hermes command/
		);
	});
});
