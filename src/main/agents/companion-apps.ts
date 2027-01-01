/**
 * Companion Desktop App Detector.
 *
 * Detects installed companion desktop applications (e.g. Claude Desktop,
 * ChatGPT / Codex, Google Antigravity) by checking known application install
 * paths so the CLI install dialog can clarify that Maestro runs the provider's
 * separate CLI binary.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isLinux, isMacOS, isWindows } from '../../shared/platformDetection';

export interface CompanionAppRule {
	label: string;
	darwinPaths?: (homeDir: string) => string[];
	linuxPaths?: (homeDir: string) => string[];
	win32Paths?: (homeDir: string, env: NodeJS.ProcessEnv) => string[];
}

const COMPANION_APP_RULES: Record<string, CompanionAppRule> = {
	'claude-code': {
		label: 'Claude Desktop',
		darwinPaths: (home) => [
			'/Applications/Claude.app',
			path.join(home, 'Applications', 'Claude.app'),
		],
		win32Paths: (home, env) => [
			path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'AnthropicClaude'),
		],
	},
	codex: {
		label: 'ChatGPT / Codex',
		darwinPaths: (home) => [
			'/Applications/Codex.app',
			'/Applications/ChatGPT.app',
			path.join(home, 'Applications', 'Codex.app'),
			path.join(home, 'Applications', 'ChatGPT.app'),
		],
	},
	antigravity: {
		label: 'Google Antigravity',
		darwinPaths: (home) => [
			'/Applications/Antigravity.app',
			path.join(home, 'Applications', 'Antigravity.app'),
		],
	},
	opencode: {
		label: 'OpenCode',
		darwinPaths: (home) => [
			'/Applications/OpenCode.app',
			path.join(home, 'Applications', 'OpenCode.app'),
		],
	},
	'factory-droid': {
		label: 'Factory',
		darwinPaths: (home) => [
			'/Applications/Factory.app',
			path.join(home, 'Applications', 'Factory.app'),
		],
	},
	grok: {
		label: 'Grok',
		darwinPaths: (home) => [
			'/Applications/Grok.app',
			'/Applications/Grok Bot.app',
			path.join(home, 'Applications', 'Grok.app'),
		],
	},
};

export interface CompanionAppDetectOptions {
	platform?: NodeJS.Platform;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	existsSync?: (p: string) => boolean;
}

/**
 * Return the human-readable companion desktop app name if one is installed for
 * `agentId` on this machine, or `undefined` otherwise.
 */
export function detectCompanionApp(
	agentId: string,
	options: CompanionAppDetectOptions = {}
): string | undefined {
	const rule = COMPANION_APP_RULES[agentId];
	if (!rule) return undefined;

	const platform =
		options.platform ??
		(isMacOS() ? 'darwin' : isWindows() ? 'win32' : isLinux() ? 'linux' : undefined);
	const homeDir = options.homeDir ?? os.homedir();
	const env = options.env ?? process.env;
	const exists = options.existsSync ?? fs.existsSync;

	let candidates: string[] = [];
	if (platform === 'darwin' && rule.darwinPaths) {
		candidates = rule.darwinPaths(homeDir);
	} else if (platform === 'linux' && rule.linuxPaths) {
		candidates = rule.linuxPaths(homeDir);
	} else if (platform === 'win32' && rule.win32Paths) {
		candidates = rule.win32Paths(homeDir, env);
	}

	for (const candidate of candidates) {
		try {
			if (exists(candidate)) {
				return rule.label;
			}
		} catch {
			// Ignore permission errors on individual probe paths.
		}
	}

	return undefined;
}
