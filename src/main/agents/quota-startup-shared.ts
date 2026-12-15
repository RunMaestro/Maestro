/**
 * Shared discovery, target-collection, and sweep orchestration for provider
 * quota startup/manual samplers (`claude-usage-startup.ts`, `codex-usage-startup.ts`).
 */

import * as fs from 'fs';
import os from 'os';
import path from 'path';
import type Store from 'electron-store';

import type { AgentConfig } from '../../shared/types';
import { filterLiveAgents } from '../../shared/agentVisibility';
import { effectiveAgentCustomEnvVars, isAccountDirName } from '../../shared/providerProfiles';
import type { AgentConfigsData, SessionsData } from '../stores/types';
import type { MaestroSettings } from '../ipc/handlers/persistence';
import type { AgentDetector } from './detector';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

const RECOVERABLE_DISCOVERY_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'ENOTDIR']);

export function getFsErrorCode(err: unknown): string | undefined {
	if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
	const code = (err as { code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

export function getAgentLevelEnvVars(
	agentConfigsStore: Store<AgentConfigsData>,
	agentId: string
): Record<string, string> {
	const configs = agentConfigsStore.get('configs', {});
	const envVars = configs[agentId]?.customEnvVars;
	return envVars && typeof envVars === 'object' ? (envVars as Record<string, string>) : {};
}

export function isSshRemoteSession(session: Record<string, unknown>): boolean {
	const sshRemoteConfig = session.sessionSshRemoteConfig as { enabled?: boolean } | undefined;
	return sshRemoteConfig?.enabled === true;
}

export interface DiscoverProviderAccountDirsOptions {
	homeDir?: string;
	dirPrefix: string;
	markerFile: string;
	logContext: string;
	label: string;
	/**
	 * When set, unexpected filesystem errors (outside ENOENT/EACCES/ENOTDIR on
	 * readdir, or ENOENT/EACCES on access) are reported to Sentry under
	 * `${sentryOpPrefix}.readdir` / `.access` and rethrown.
	 */
	sentryOpPrefix?: string;
}

/**
 * Discover local provider account directories (e.g. `~/.claude-*`, `~/.codex-*`)
 * that contain `markerFile`, following symlinks and skipping backup/scratch dirs.
 */
export async function discoverProviderAccountDirs(
	opts: DiscoverProviderAccountDirsOptions
): Promise<string[]> {
	const homeDir = opts.homeDir ?? os.homedir();
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(homeDir, { withFileTypes: true });
	} catch (err) {
		if (opts.sentryOpPrefix) {
			const code = getFsErrorCode(err);
			if (!code || !RECOVERABLE_DISCOVERY_ERROR_CODES.has(code)) {
				void captureException(err, {
					operation: `${opts.sentryOpPrefix}.readdir`,
					homeDir,
				});
				throw err;
			}
		}
		logger.warn(`Failed to discover ${opts.label}`, opts.logContext, {
			homeDir,
			error: err instanceof Error ? err.message : String(err),
		});
		return [];
	}

	const dirs: string[] = [];
	for (const entry of entries) {
		// `Dirent.isDirectory()` is false for a symlink; the marker access check
		// below follows the link and settles whether it points at a valid dir.
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		if (!isAccountDirName(entry.name, opts.dirPrefix)) continue;

		const dir = path.join(homeDir, entry.name);
		const markerPath = path.join(dir, opts.markerFile);
		try {
			await fs.promises.access(markerPath, fs.constants.R_OK);
		} catch (err) {
			if (opts.sentryOpPrefix) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== 'ENOENT' && code !== 'EACCES') {
					void captureException(err, {
						operation: `${opts.sentryOpPrefix}.access`,
						codexHome: dir,
						authPath: markerPath,
					});
					throw err;
				}
			}
			continue;
		}
		dirs.push(dir);
	}

	return dirs.sort((a, b) => a.localeCompare(b));
}

export interface CollectLocalProviderTargetsOptions<TTarget> {
	agentId: string;
	sessionsStore: Pick<Store<SessionsData>, 'get'>;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore?: Pick<Store<MaestroSettings>, 'get'>;
	sessionFilter?: (session: Record<string, unknown>) => boolean;
	buildTarget: (
		session: Record<string, unknown>,
		customEnvVars: Record<string, string>
	) => { key: string; target: TTarget } | null;
	/** Optional extractor to record canonical keys skipped because a session is SSH-remote. */
	getRemoteKey?: (
		session: Record<string, unknown>,
		customEnvVars: Record<string, string>
	) => string | null;
}

export interface CollectedProviderTargets<TTarget> {
	storedSessions: Array<Record<string, unknown>>;
	agentLevelEnvVars: Record<string, string>;
	targetsByKey: Map<string, TTarget>;
	remoteKeys: Set<string>;
}

/**
 * Filter live sessions for a provider, merge agent/session custom env vars,
 * skip SSH-remote sessions (optionally collecting their keys), and deduplicate
 * local sampling targets by canonical key (first session wins).
 */
export function collectLocalProviderTargets<TTarget>(
	opts: CollectLocalProviderTargetsOptions<TTarget>
): CollectedProviderTargets<TTarget> {
	const storedSessions = filterLiveAgents(
		opts.sessionsStore.get('sessions', []) as Array<Record<string, unknown>>,
		opts.settingsStore?.get('encoreFeatures')
	);
	const agentLevelEnvVars = getAgentLevelEnvVars(opts.agentConfigsStore, opts.agentId);
	const targetsByKey = new Map<string, TTarget>();
	const remoteKeys = new Set<string>();

	for (const session of storedSessions) {
		if (session?.toolType !== opts.agentId) continue;
		if (opts.sessionFilter && !opts.sessionFilter(session)) continue;

		const sessionEnvVars =
			session.customEnvVars && typeof session.customEnvVars === 'object'
				? (session.customEnvVars as Record<string, string>)
				: undefined;
		const customEnvVars = effectiveAgentCustomEnvVars(sessionEnvVars, agentLevelEnvVars);

		if (isSshRemoteSession(session)) {
			const remoteKey = opts.getRemoteKey?.(session, customEnvVars);
			if (remoteKey) remoteKeys.add(remoteKey);
			continue;
		}

		const built = opts.buildTarget(session, customEnvVars);
		if (!built) continue;
		if (!targetsByKey.has(built.key)) {
			targetsByKey.set(built.key, built.target);
		}
	}

	return { storedSessions, agentLevelEnvVars, targetsByKey, remoteKeys };
}

export interface RunQuotaStartupSweepOptions<TTarget> {
	agentId: string;
	providerLabel: string;
	logContext: string;
	logMeta?: Record<string, unknown>;
	agentDetector: AgentDetector;
	resolveTargets: (agent: AgentConfig) => Promise<Map<string, TTarget> | null>;
	sampleTarget: (target: TTarget, agent: AgentConfig) => Promise<void>;
	/** When true, rethrows the first rejection from `sampleTarget` after all targets settle. */
	rethrowUnexpected?: boolean;
}

/**
 * Detect the provider agent, resolve deduplicated account targets, and sample
 * them concurrently.
 */
export async function runQuotaStartupSweep<TTarget>(
	opts: RunQuotaStartupSweepOptions<TTarget>
): Promise<void> {
	const agent = await opts.agentDetector.getAgent(opts.agentId);
	if (!agent) {
		logger.warn(
			`Skipping ${opts.providerLabel} usage sampling: ${opts.agentId} agent not detected`,
			opts.logContext,
			opts.logMeta
		);
		return;
	}

	const targetsByKey = await opts.resolveTargets(agent);
	if (!targetsByKey || targetsByKey.size === 0) {
		return;
	}

	logger.info(
		`Sampling ${opts.providerLabel} usage for ${targetsByKey.size} account(s)`,
		opts.logContext,
		{ accounts: Array.from(targetsByKey.keys()) }
	);

	const results = await Promise.allSettled(
		Array.from(targetsByKey.values()).map((target) => opts.sampleTarget(target, agent))
	);

	if (opts.rethrowUnexpected) {
		const unexpectedFailure = results.find(
			(result): result is PromiseRejectedResult => result.status === 'rejected'
		);
		if (unexpectedFailure) {
			throw unexpectedFailure.reason;
		}
	}
}
