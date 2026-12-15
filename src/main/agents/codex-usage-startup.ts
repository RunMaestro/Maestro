/**
 * Codex Usage Manual Sampler
 *
 * Builds one quota sampling target per CODEX_HOME referenced by Codex sessions
 * or agent-level custom env vars, then persists the snapshots for the Usage
 * Dashboard.
 */

import os from 'os';
import path from 'path';
import * as fs from 'fs';
import type Store from 'electron-store';

import type { AgentDetector } from './detector';
import type { AgentConfigsData, SessionsData } from '../stores/types';
import type { MaestroSettings } from '../ipc/handlers/persistence';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import {
	forgetCodexUsageSnapshots,
	resolveCodexHomeKey,
	setCodexUsageSnapshot,
} from '../stores/codexUsageStore';
import { getRememberedQuotaAccountKeys, rememberQuotaAccounts } from '../stores/quotaAccountsStore';
import { sampleCodexUsage } from './codex-usage-sampler';
import {
	collectLocalProviderTargets,
	discoverProviderAccountDirs,
	getFsErrorCode,
	runQuotaStartupSweep,
} from './quota-startup-shared';

const LOG_CONTEXT = '[CodexUsageSampler]';

export interface CodexUsageSamplingDeps {
	sessionsStore: Pick<Store<SessionsData>, 'get'>;
	agentConfigsStore: Store<AgentConfigsData>;
	agentDetector: AgentDetector;
	/** Read for the Encore flags, so a dormant agent (Pianola, flag off) is skipped. */
	settingsStore?: Pick<Store<MaestroSettings>, 'get'>;
}

interface SamplingTarget {
	codexHome: string;
	codexHomeKey: string;
}

const RECOVERABLE_SAMPLE_ERROR_CODES = new Set([
	'ENOENT',
	'EACCES',
	'ENOTDIR',
	'ECONNRESET',
	'ECONNREFUSED',
	'ENOTFOUND',
	'ETIMEDOUT',
	'EAI_AGAIN',
]);

function isRecoverableSampleError(err: unknown): boolean {
	const code = getFsErrorCode(err);
	if (code && RECOVERABLE_SAMPLE_ERROR_CODES.has(code)) return true;
	return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/**
 * Discover local Codex account homes (`~/.codex-*`) containing `auth.json`.
 */
export async function discoverCodexHomes(homeDir = os.homedir()): Promise<string[]> {
	return discoverProviderAccountDirs({
		homeDir,
		dirPrefix: '.codex',
		markerFile: 'auth.json',
		logContext: LOG_CONTEXT,
		label: 'Codex homes',
		sentryOpPrefix: 'codexUsage:discoverCodexHomes',
	});
}

async function hasReadableAuth(codexHome: string): Promise<boolean> {
	try {
		await fs.promises.access(path.join(codexHome, 'auth.json'), fs.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

function resolveCodexTarget(envVars: Record<string, string>): SamplingTarget {
	const configuredCodexHome =
		typeof envVars.CODEX_HOME === 'string' && envVars.CODEX_HOME.length > 0
			? envVars.CODEX_HOME
			: null;
	const codexHome = configuredCodexHome ?? path.join(os.homedir(), '.codex');
	return { codexHome, codexHomeKey: resolveCodexHomeKey({ CODEX_HOME: codexHome }) };
}

export async function runCodexUsageSampling(deps: CodexUsageSamplingDeps): Promise<void> {
	await runQuotaStartupSweep<SamplingTarget>({
		agentId: 'codex',
		providerLabel: 'Codex',
		logContext: LOG_CONTEXT,
		agentDetector: deps.agentDetector,
		rethrowUnexpected: true,
		resolveTargets: async () => {
			const { agentLevelEnvVars, targetsByKey, remoteKeys } =
				collectLocalProviderTargets<SamplingTarget>({
					agentId: 'codex',
					sessionsStore: deps.sessionsStore,
					agentConfigsStore: deps.agentConfigsStore,
					settingsStore: deps.settingsStore,
					getRemoteKey: (_session, envVars) => resolveCodexTarget(envVars).codexHomeKey,
					buildTarget: (_session, envVars) => {
						const target = resolveCodexTarget(envVars);
						return { key: target.codexHomeKey, target };
					},
				});

			for (const codexHome of await discoverCodexHomes()) {
				const codexHomeKey = resolveCodexHomeKey({ CODEX_HOME: codexHome });
				if (!targetsByKey.has(codexHomeKey)) {
					targetsByKey.set(codexHomeKey, { codexHome, codexHomeKey });
				}
			}

			for (const codexHomeKey of getRememberedQuotaAccountKeys('codex')) {
				if (targetsByKey.has(codexHomeKey)) continue;
				if (!(await hasReadableAuth(codexHomeKey))) continue;
				targetsByKey.set(codexHomeKey, { codexHome: codexHomeKey, codexHomeKey });
			}

			if (targetsByKey.size === 0) {
				const fallback = resolveCodexTarget(agentLevelEnvVars);
				targetsByKey.set(fallback.codexHomeKey, fallback);
			}

			// Clear any rows earlier builds stored for remote-only homes.
			forgetCodexUsageSnapshots(Array.from(remoteKeys).filter((key) => !targetsByKey.has(key)));
			rememberQuotaAccounts('codex', targetsByKey.keys());

			return targetsByKey;
		},
		sampleTarget: async (target) => {
			try {
				const snapshot = await sampleCodexUsage({ codexHome: target.codexHome });
				setCodexUsageSnapshot(snapshot);
				logger.info('Stored Codex usage snapshot', LOG_CONTEXT, {
					codexHomeKey: snapshot.codexHomeKey,
					authState: snapshot.authState,
					sessionPercent: snapshot.session?.percent,
					weeklyPercent: snapshot.weekly?.percent,
				});
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				const context = {
					codexHomeKey: target.codexHomeKey,
					error: error.message,
				};
				if (isRecoverableSampleError(err)) {
					logger.warn('Failed to sample Codex usage snapshot', LOG_CONTEXT, context);
					return;
				}
				logger.warn('Unexpected failure while sampling Codex usage snapshot', LOG_CONTEXT, context);
				void captureException(error, {
					operation: 'codexUsage:runCodexUsageSampling.sample',
					codexHome: target.codexHome,
					codexHomeKey: target.codexHomeKey,
				});
				throw error;
			}
		},
	});
}
