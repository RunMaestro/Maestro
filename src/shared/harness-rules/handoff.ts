// Harness rules: how the verified pack reaches maestro-p. The main process
// stores it under the data directory; every spawn of maestro-p (desktop, CLI
// spawner, Cue, group chat) names it in the environment, through
// applyClaudeSpawnDecision / buildRemoteInteractiveSpawn. An SSH remote cannot
// read this machine's files, so a remote spawn carries the pack itself.

import fs from 'fs';
import path from 'path';

import { resolveUserDataDir } from '../maestro-lib/paths/userDataDir';
import {
	HARNESS_RULES_DIR_NAME,
	HARNESS_RULES_FILE_ENV,
	HARNESS_RULES_PACK_ENV,
	HARNESS_RULES_PACK_FILE,
	HARNESS_RULES_SIG_FILE,
} from './contract';

/** A pack's text and its detached signature, unverified. */
export interface HarnessRulesPackSource {
	raw: string;
	sig: string;
}

let configuredDir: string | 'default' | null = null;

/**
 * Turn the handoff on for this process. The main process passes Electron's
 * userData folder (a dev build's isolated data differs from what
 * resolveUserDataDir() would guess); the CLI passes `default`, resolved at
 * each spawn so `--data-dir` is honored. Off (null, the default) hands nothing
 * over, which keeps tests and maestro-lib's outside users off the real data dir.
 */
export function setHarnessRulesDir(dir: string | 'default' | null): void {
	configuredDir = dir;
}

/** Where the verified pack lives, or null when the handoff is off. */
export function harnessRulesDir(): string | null {
	if (configuredDir === 'default') return path.join(resolveUserDataDir(), HARNESS_RULES_DIR_NAME);
	return configuredDir;
}

export function harnessRulesPackPath(dir: string): string {
	return path.join(dir, HARNESS_RULES_PACK_FILE);
}

export function harnessRulesSigPath(dir: string): string {
	return path.join(dir, HARNESS_RULES_SIG_FILE);
}

/** The stored pack and its signature, or null when either is missing or unreadable. */
export function readStoredHarnessRulesPack(dir: string): HarnessRulesPackSource | null {
	try {
		const raw = fs.readFileSync(harnessRulesPackPath(dir), 'utf8');
		const sig = fs.readFileSync(harnessRulesSigPath(dir), 'utf8').trim();
		return { raw, sig };
	} catch {
		return null;
	}
}

/**
 * The env a maestro-p spawn needs to read the stored pack: its path for a
 * local spawn, the pack itself for an SSH remote. Empty when no pack is stored
 * (the setting is off, nothing was ever downloaded, or this process never
 * turned the handoff on), so maestro-p answers
 * with its built-in rules.
 */
export function harnessRulesSpawnEnv(target: 'local' | 'remote'): Record<string, string> {
	const dir = harnessRulesDir();
	if (!dir) return {};
	if (target === 'local') {
		return fs.existsSync(harnessRulesPackPath(dir)) && fs.existsSync(harnessRulesSigPath(dir))
			? { [HARNESS_RULES_FILE_ENV]: harnessRulesPackPath(dir) }
			: {};
	}
	const stored = readStoredHarnessRulesPack(dir);
	if (!stored) return {};
	return { [HARNESS_RULES_PACK_ENV]: encodeHarnessRulesPackEnv(stored) };
}

export function encodeHarnessRulesPackEnv(source: HarnessRulesPackSource): string {
	return Buffer.from(JSON.stringify({ pack: source.raw, sig: source.sig }), 'utf8').toString(
		'base64'
	);
}

/**
 * The pack a maestro-p process was handed: the inline one (SSH) first, then
 * the file. Null when the env names none. Throws with a reason when it names
 * one that cannot be read, so maestro-p can say why it fell back to built-ins.
 */
export function readHarnessRulesPackFromEnv(
	env: NodeJS.ProcessEnv,
	readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8')
): HarnessRulesPackSource | null {
	const inline = env[HARNESS_RULES_PACK_ENV]?.trim();
	if (inline) {
		let decoded: unknown;
		try {
			decoded = JSON.parse(Buffer.from(inline, 'base64').toString('utf8'));
		} catch {
			throw new Error(`${HARNESS_RULES_PACK_ENV} is not base64 JSON`);
		}
		const value = decoded as { pack?: unknown; sig?: unknown } | null;
		if (!value || typeof value.pack !== 'string' || typeof value.sig !== 'string') {
			throw new Error(`${HARNESS_RULES_PACK_ENV} has no pack and sig`);
		}
		return { raw: value.pack, sig: value.sig };
	}
	const file = env[HARNESS_RULES_FILE_ENV]?.trim();
	if (!file) return null;
	try {
		return { raw: readFile(file), sig: readFile(`${file}.sig`).trim() };
	} catch {
		throw new Error(`${HARNESS_RULES_FILE_ENV} names ${file}, which (or its .sig) cannot be read`);
	}
}
