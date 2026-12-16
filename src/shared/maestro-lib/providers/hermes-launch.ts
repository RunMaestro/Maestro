import { existsSync } from 'fs';
import { delimiter, dirname, join } from 'path';

export interface HermesGatewayLaunchConfig {
	command: string;
	args?: string[];
	customEnvVars?: Record<string, string>;
}

/** The Python module that serves Hermes' headless gateway. */
export const HERMES_GATEWAY_MODULE = 'tui_gateway.entry';

function venvPython(codeDir: string): string {
	return join(
		codeDir,
		'venv',
		process.platform === 'win32' ? 'Scripts' : 'bin',
		process.platform === 'win32' ? 'python.exe' : 'python'
	);
}

/**
 * Resolve Hermes' headless gateway independently of its interactive `hermes --tui` launcher.
 *
 * A checkout install keeps a `venv` beside the code, so the gateway runs on that Python
 * directly. Hermes v1.0.0 and later ship a bundled Python and no `venv`: there the
 * `hermes` launcher itself runs the module (`hermes --run-module tui_gateway.entry`),
 * picking its own Python and the user's Hermes home. HERMES_HOME is the user's profile
 * (config and memory), never the code folder, so it passes through untouched.
 */
export function resolveHermesGatewayLaunch<T extends HermesGatewayLaunchConfig>(config: T): T {
	if (config.args?.includes(HERMES_GATEWAY_MODULE)) return config;
	const command = config.command ?? '';
	const installRoot = /[\\/]bin[\\/][^\\/]+$/.test(command) ? dirname(dirname(command)) : '';
	const userHome = config.customEnvVars?.HERMES_HOME || process.env.HERMES_HOME || '';
	const candidates = [
		userHome,
		userHome ? join(userHome, 'hermes-agent') : '',
		installRoot ? join(installRoot, 'hermes-agent') : '',
	].filter(Boolean);
	const codeDir = candidates.find((dir) => existsSync(venvPython(dir)));
	if (codeDir) {
		return {
			...config,
			command: venvPython(codeDir),
			args: ['-m', HERMES_GATEWAY_MODULE],
			customEnvVars: {
				...config.customEnvVars,
				PYTHONPATH: [codeDir, config.customEnvVars?.PYTHONPATH, process.env.PYTHONPATH]
					.filter(Boolean)
					.join(delimiter),
			},
		};
	}
	if (!command) {
		throw new Error('Cannot locate the Hermes command for native gateway mode');
	}
	return { ...config, args: ['--run-module', HERMES_GATEWAY_MODULE] };
}
