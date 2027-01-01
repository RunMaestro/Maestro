/**
 * Companion Desktop App & Tool Detector.
 *
 * Detects installed desktop apps or local provider configuration directories
 * (e.g. Claude Desktop, ChatGPT, Google Antigravity, VS Code / GitHub CLI) so
 * Maestro can proactively offer 1-click CLI installation when a user has the
 * desktop app installed but not yet its command-line binary.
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
			path.join(home, '.claude'),
		],
		linuxPaths: (home) => [path.join(home, '.claude'), path.join(home, '.config', 'Claude')],
		win32Paths: (home, env) => [
			path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'AnthropicClaude'),
			path.join(home, '.claude'),
		],
	},
	codex: {
		label: 'ChatGPT / Codex',
		darwinPaths: (home) => [
			'/Applications/Codex.app',
			'/Applications/ChatGPT.app',
			path.join(home, 'Applications', 'Codex.app'),
			path.join(home, 'Applications', 'ChatGPT.app'),
			path.join(home, '.codex'),
		],
		linuxPaths: (home) => [path.join(home, '.codex')],
		win32Paths: (home) => [path.join(home, '.codex')],
	},
	antigravity: {
		label: 'Google Antigravity',
		darwinPaths: (home) => [
			'/Applications/Antigravity.app',
			path.join(home, 'Applications', 'Antigravity.app'),
			path.join(home, '.gemini', 'antigravity'),
		],
		linuxPaths: (home) => [path.join(home, '.gemini', 'antigravity')],
		win32Paths: (home) => [path.join(home, '.gemini', 'antigravity')],
	},
	'copilot-cli': {
		label: 'GitHub / VS Code',
		darwinPaths: (home) => [
			'/Applications/Visual Studio Code.app',
			path.join(home, '.config', 'github-copilot'),
			path.join(home, '.config', 'gh', 'hosts.yml'),
		],
		linuxPaths: (home) => [
			path.join(home, '.config', 'github-copilot'),
			path.join(home, '.config', 'gh', 'hosts.yml'),
		],
		win32Paths: (home, env) => [
			path.join(
				env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
				'Programs',
				'Microsoft VS Code'
			),
			path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'GitHub CLI', 'hosts.yml'),
		],
	},
	opencode: {
		label: 'OpenCode',
		darwinPaths: (home) => [
			'/Applications/OpenCode.app',
			path.join(home, '.opencode'),
			path.join(home, '.config', 'opencode'),
		],
		linuxPaths: (home) => [path.join(home, '.opencode'), path.join(home, '.config', 'opencode')],
		win32Paths: (home) => [path.join(home, '.opencode')],
	},
	'factory-droid': {
		label: 'Factory',
		darwinPaths: (home) => ['/Applications/Factory.app', path.join(home, '.factory')],
		linuxPaths: (home) => [path.join(home, '.factory')],
		win32Paths: (home) => [path.join(home, '.factory')],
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
