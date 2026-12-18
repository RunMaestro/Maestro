/**
 * Claude Usage Startup Sampler
 *
 * Fires a one-shot `maestro-p --status` per unique CLAUDE_CONFIG_DIR account
 * referenced by any recent Claude Code session, and persists each result into
 * `claudeUsageStore`.
 */

import * as fs from 'fs';
import os from 'os';
import path from 'path';
import type Store from 'electron-store';

import type { AgentDetector } from './detector';
import type { AgentConfigsData, SessionsData } from '../stores/types';
import type { MaestroSettings } from '../ipc/handlers/persistence';
import { logger } from '../utils/logger';
import { isMaestroPBinaryPath } from './claudeSpawnCore';
import { sampleUsage } from './claude-usage-sampler';
import {
	getAllSnapshots,
	getStoredExplicitConfigDir,
	resolveConfigDirKey,
	setSnapshot,
} from '../stores/claudeUsageStore';
import { getRememberedQuotaAccountKeys, rememberQuotaAccounts } from '../stores/quotaAccountsStore';
import { resolveAgentBillingCredential } from '../../shared/providerProfiles';
import {
	collectLocalProviderTargets,
	discoverProviderAccountDirs,
	runQuotaStartupSweep,
} from './quota-startup-shared';

const LOG_CONTEXT = '[ClaudeUsageStartup]';

/** Only consider Claude sessions touched within the last week. */
export const STARTUP_SESSION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Snapshots older than this are refreshed inline by the spawner before
 * running the mode selector.
 */
export const USAGE_SNAPSHOT_STALE_MS = 5 * 60 * 1000;

export interface StartupUsageSamplingDeps {
	sessionsStore: Pick<Store<SessionsData>, 'get'>;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
	agentDetector: AgentDetector;
	/** Override for tests; defaults to `Date.now()`. */
	now?: () => number;
	/** 'startup' (default) filters to recent maestro-p sessions; 'manual' samples all configured Claude accounts. */
	mode?: 'startup' | 'manual';
}

interface SamplingTarget {
	configDir?: string;
	configDirKey: string;
	explicitConfigDir?: boolean;
	customEnvVars: Record<string, string>;
}

/**
 * Discover local Claude Code account directories (`~/.claude-*`) containing `.claude.json`.
 */
export async function discoverClaudeConfigDirs(homeDir = os.homedir()): Promise<string[]> {
	return discoverProviderAccountDirs({
		homeDir,
		dirPrefix: '.claude',
		markerFile: '.claude.json',
		logContext: LOG_CONTEXT,
		label: 'Claude config dirs',
	});
}

async function isReadableDir(dir: string): Promise<boolean> {
	try {
		const stat = await fs.promises.stat(dir);
		return stat.isDirectory();
	} catch {
		return false;
	}
}

/**
 * Locate the bundled `maestro-p.js` script. Returns null when no candidate exists.
 */
export function getMaestroPBinPath(): string | null {
	const candidates: string[] = [];

	if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
		candidates.push(path.join(process.resourcesPath, 'maestro-p.js'));
	}

	candidates.push(path.resolve(__dirname, '..', 'cli', 'maestro-p.js'));
	candidates.push(path.resolve(process.cwd(), 'dist', 'cli', 'maestro-p.js'));

	for (const candidate of candidates) {
		try {
			fs.accessSync(candidate, fs.constants.R_OK);
			logger.debug('Resolved bundled maestro-p.js', LOG_CONTEXT, { path: candidate });
			return candidate;
		} catch {
			continue;
		}
	}

	logger.warn('No bundled maestro-p.js candidate was readable', LOG_CONTEXT, { candidates });
	return null;
}

export { isMaestroPBinaryPath };

function getAgentLevelCustomPath(agentConfigsStore: Store<AgentConfigsData>): string | null {
	const configs = agentConfigsStore.get('configs', {});
	const customPath = configs['claude-code']?.customPath;
	return typeof customPath === 'string' && customPath.length > 0 ? customPath : null;
}

/**
 * Sample `maestro-p --status` for every unique CLAUDE_CONFIG_DIR account
 * referenced by an eligible Claude Code session, and write each result to
 * `claudeUsageStore`. Never throws.
 */
export async function runStartupUsageSampling(deps: StartupUsageSamplingDeps): Promise<void> {
	const now = (deps.now ?? Date.now)();
	const mode = deps.mode ?? 'startup';
	let resolvedBinPath: string | null = null;

	await runQuotaStartupSweep<SamplingTarget>({
		agentId: 'claude-code',
		providerLabel: 'Claude',
		logContext: LOG_CONTEXT,
		logMeta: { mode },
		agentDetector: deps.agentDetector,
		resolveTargets: async () => {
			const agentLevelIsMaestroP = isMaestroPBinaryPath(
				getAgentLevelCustomPath(deps.agentConfigsStore)
			);
			const binPath = getMaestroPBinPath();
			if (!binPath) {
				logger.warn('Skipping Claude usage sampling: bundled maestro-p.js not found', LOG_CONTEXT, {
					mode,
				});
				return null;
			}
			resolvedBinPath = binPath;

			const { storedSessions, agentLevelEnvVars, targetsByKey } =
				collectLocalProviderTargets<SamplingTarget>({
					agentId: 'claude-code',
					sessionsStore: deps.sessionsStore,
					agentConfigsStore: deps.agentConfigsStore,
					settingsStore: deps.settingsStore,
					sessionFilter:
						mode === 'manual'
							? undefined
							: (s) => {
									const sessionPath = typeof s.customPath === 'string' ? s.customPath : null;
									const usesMaestroP =
										s.enableMaestroP === true ||
										isMaestroPBinaryPath(sessionPath) ||
										(sessionPath === null && agentLevelIsMaestroP);
									if (!usesMaestroP) return false;
									const createdAt = typeof s.createdAt === 'number' ? s.createdAt : null;
									return createdAt !== null && createdAt >= now - STARTUP_SESSION_WINDOW_MS;
								},
					buildTarget: (_session, customEnvVars) => {
						if (resolveAgentBillingCredential('claude-code', customEnvVars)) return null;
						// Sample only explicitly-configured accounts so we never pop an OAuth browser
						// against an unconfigured default `~/.claude`.
						const explicitConfigDir = customEnvVars.CLAUDE_CONFIG_DIR;
						if (!explicitConfigDir) return null;
						const configDirKey = resolveConfigDirKey({ CLAUDE_CONFIG_DIR: explicitConfigDir });
						return {
							key: configDirKey,
							target: {
								configDir: explicitConfigDir,
								configDirKey,
								explicitConfigDir: true,
								customEnvVars,
							},
						};
					},
				});

			rememberQuotaAccounts('claude-code', targetsByKey.keys());

			// In manual mode, also refresh accounts Maestro already cached or remembered
			// so accounts whose agents moved off (or run over SSH) stay fresh.
			if (mode === 'manual') {
				const knownKeys = new Set([
					...Object.keys(getAllSnapshots()),
					...getRememberedQuotaAccountKeys('claude-code'),
				]);
				const knownOnlyKeys = Array.from(knownKeys).filter((key) => !targetsByKey.has(key));
				if (knownOnlyKeys.length > 0) {
					const onDiskDirsByKey = new Map(
						(await discoverClaudeConfigDirs()).map((dir) => [
							resolveConfigDirKey({ CLAUDE_CONFIG_DIR: dir }),
							dir,
						])
					);
					for (const configDirKey of knownOnlyKeys) {
						let configDir = onDiskDirsByKey.get(configDirKey);
						if (!configDir) {
							if (!(await isReadableDir(configDirKey))) continue;
							configDir = configDirKey;
						}
						const explicitConfigDir = getStoredExplicitConfigDir(configDirKey);
						const targetEnvVars = { ...agentLevelEnvVars };
						if (explicitConfigDir !== true) {
							delete targetEnvVars.CLAUDE_CONFIG_DIR;
						}
						targetsByKey.set(configDirKey, {
							...(explicitConfigDir === true ? { configDir } : {}),
							configDirKey,
							explicitConfigDir,
							customEnvVars: targetEnvVars,
						});
					}
				}
			}

			if (targetsByKey.size === 0) {
				logger.info('Skipping Claude usage sampling: no eligible accounts to sample', LOG_CONTEXT, {
					mode,
					totalSessions: storedSessions.length,
				});
				return null;
			}

			return targetsByKey;
		},
		sampleTarget: async (target, claudeAgent) => {
			const claudeRealBinPath = claudeAgent.path || claudeAgent.command;
			const sampleEnv: Record<string, string> = { ...target.customEnvVars };
			if (claudeRealBinPath) {
				sampleEnv.MAESTRO_CLAUDE_BIN = claudeRealBinPath;
			}

			const snapshot = await sampleUsage({
				binPath: resolvedBinPath!,
				...(target.configDir !== undefined
					? { configDir: target.configDir }
					: { configDirKey: target.configDirKey }),
				...('explicitConfigDir' in target ? { explicitConfigDir: target.explicitConfigDir } : {}),
				customEnvVars: sampleEnv,
			});

			if (!snapshot) {
				logger.warn('maestro-p --status sample failed; skipping account', LOG_CONTEXT, {
					configDirKey: target.configDirKey,
				});
				return;
			}

			try {
				setSnapshot(snapshot);
				logger.info('Stored Claude usage snapshot', LOG_CONTEXT, {
					configDirKey: snapshot.configDirKey,
					sessionPercent: snapshot.session?.percent,
					weekAllPercent: snapshot.weekAllModels.percent,
				});
			} catch (err) {
				logger.warn('Failed to persist Claude usage snapshot', LOG_CONTEXT, {
					configDirKey: target.configDirKey,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		},
	});
}
