/**
 * Antigravity Usage Sampler
 *
 * Asks the Antigravity CLI for the signed-in account's plan quota with
 * `agy usage --json`, and stores the answer for the Usage Dashboard. agy answers
 * it itself: no model turn, no quota spent, no conversation left behind, and no
 * server left running (verified on agy 1.6.4). Maestro reads no credential: they
 * stay in the OS keyring, which only agy opens.
 *
 * agy keeps ONE login per computer (see `PROVIDER_PROFILE_CONFIGS`), so there is
 * one account to sample, keyed by agy's state directory.
 */

import * as fs from 'fs';
import os from 'os';
import type Store from 'electron-store';

import type { AgentDetector } from './detector';
import type { AgentConfigsData, SessionsData } from '../stores/types';
import type { MaestroSettings } from '../ipc/handlers/persistence';
import {
	parseAntigravityUsage,
	type AntigravityUsageSnapshot,
} from '../../shared/antigravityUsage';
import { compareVersions } from '../../shared/pathUtils';
import { soleAccountKey } from '../../shared/providerProfiles';
import { stripAnsiCodes } from '../../shared/stringUtils';
import { resolveAgentBinary } from '../../shared/maestro-lib/launch/agent-binary';
import { buildChildProcessEnv } from '../process-manager/utils/envBuilder';
import {
	getRetainedAntigravityUsageSnapshots,
	setAntigravityUsageSnapshot,
} from '../stores/antigravityUsageStore';
import { execFileNoThrow } from '../utils/execFile';
import { logger } from '../utils/logger';
import { readAgyResult, readAgyVersion } from './antigravity-cli';
import { collectLocalProviderTargets, runQuotaStartupSweep } from './quota-startup-shared';

const LOG_CONTEXT = '[AntigravityUsageSampler]';

/**
 * The first agy that leaves a missing quota out of its JSON instead of
 * reporting it as 0 left (changelog 1.5.28). `agy usage` itself is from 1.5.22;
 * an older agy takes the word for a prompt.
 */
export const MIN_AGY_USAGE_VERSION = '1.5.28';

const VERSION_TIMEOUT_MS = 10_000;
/** agy answers in one to two seconds; the budget covers a slow network. */
const USAGE_TIMEOUT_MS = 30_000;

export interface AntigravityUsageSamplingDeps {
	sessionsStore: Pick<Store<SessionsData>, 'get'>;
	agentConfigsStore: Store<AgentConfigsData>;
	agentDetector: AgentDetector;
	settingsStore?: Pick<Store<MaestroSettings>, 'get'>;
}

interface SamplingTarget {
	accountKey: string;
	commandPath: string;
	env: NodeJS.ProcessEnv;
}

/** Run agy once and describe what it said. Never throws. */
export async function sampleAntigravityUsage(
	target: SamplingTarget
): Promise<AntigravityUsageSnapshot> {
	const { accountKey, commandPath, env } = target;
	const run = (args: string[], timeout: number) =>
		execFileNoThrow(commandPath, args, os.homedir(), { timeout, env });
	const base = { sampledAt: new Date().toISOString(), accountKey, windows: [] };

	const versionResult = await run(['--version'], VERSION_TIMEOUT_MS);
	const version =
		versionResult.exitCode === 0 ? readAgyVersion(stripAnsiCodes(versionResult.stdout)) : null;
	if (!version) {
		return { ...base, authState: 'error', error: 'Could not run the Antigravity CLI.' };
	}
	if (compareVersions(version, MIN_AGY_USAGE_VERSION) < 0) {
		return {
			...base,
			authState: 'error',
			error: `Antigravity CLI ${version} cannot report quota. Run \`agy update\` (needs ${MIN_AGY_USAGE_VERSION} or newer).`,
		};
	}

	const result = await run(['usage', '--json'], USAGE_TIMEOUT_MS);
	const stdout = stripAnsiCodes(result.stdout);
	const windows = result.exitCode === 0 ? parseAntigravityUsage(readAgyResult(stdout)) : null;
	if (windows) return { ...base, authState: 'authenticated', windows };

	// "Error: Please sign in to view account usage."
	if (/\bsign in\b/i.test(`${result.stderr}\n${stdout}`)) {
		return {
			...base,
			authState: 'unauthenticated',
			error: 'Antigravity is signed out. Log in to see its quota.',
		};
	}
	logger.warn('agy usage gave no quota', LOG_CONTEXT, {
		exitCode: result.exitCode,
		stderr: result.stderr.substring(0, 500),
	});
	return { ...base, authState: 'error', error: 'The Antigravity CLI did not report its quota.' };
}

/**
 * Store a sample without losing what the last good one knew. A failure that
 * says nothing about the account (a timeout, no network) keeps the last bars,
 * whose age is on screen; a signed-out account keeps its windows, so the tab
 * stays up to offer the login.
 */
function storeSample(snapshot: AntigravityUsageSnapshot): void {
	const previous = getRetainedAntigravityUsageSnapshots()[snapshot.accountKey];
	if (snapshot.authState === 'error' && previous) return;
	setAntigravityUsageSnapshot(
		snapshot.authState === 'authenticated'
			? snapshot
			: { ...snapshot, windows: previous?.windows ?? [] }
	);
}

async function directoryExists(dir: string): Promise<boolean> {
	try {
		return (await fs.promises.stat(dir)).isDirectory();
	} catch {
		return false;
	}
}

/** Sample this computer's Antigravity account, if agy has ever run here. */
export async function runAntigravityUsageSampling(
	deps: AntigravityUsageSamplingDeps
): Promise<void> {
	const accountKey = soleAccountKey('antigravity', os.homedir());
	// agy creates its state directory on first run. Without it there is no login
	// to read, and starting agy would be the first the user hears of it.
	if (!accountKey || !(await directoryExists(accountKey))) return;

	await runQuotaStartupSweep<SamplingTarget>({
		agentId: 'antigravity',
		providerLabel: 'Antigravity',
		logContext: LOG_CONTEXT,
		agentDetector: deps.agentDetector,
		resolveTargets: async (agent) => {
			const { agentLevelEnvVars, targetsByKey: customPaths } = collectLocalProviderTargets<string>({
				agentId: 'antigravity',
				sessionsStore: deps.sessionsStore,
				agentConfigsStore: deps.agentConfigsStore,
				settingsStore: deps.settingsStore,
				// An agy found only at an agent's own custom path still counts.
				buildTarget: ({ customPath }) =>
					typeof customPath === 'string' && customPath
						? { key: accountKey, target: customPath }
						: null,
			});
			const providerCustomPath = deps.agentConfigsStore.get('configs', {}).antigravity?.customPath;
			const detectedPath = agent.available ? agent.path || agent.command : undefined;
			const commandPath = await resolveAgentBinary({
				sessionCustomPath: detectedPath ? undefined : customPaths.get(accountKey),
				providerCustomPath:
					typeof providerCustomPath === 'string' && providerCustomPath
						? providerCustomPath
						: undefined,
				sshEnabled: false,
				getDetectedPath: async () => detectedPath,
				onWarn: (message) => logger.warn(message, LOG_CONTEXT),
			});
			if (!commandPath) return null;
			const env = buildChildProcessEnv(
				agentLevelEnvVars,
				false,
				deps.settingsStore?.get('shellEnvVars', {})
			);
			return new Map([[accountKey, { accountKey, commandPath, env }]]);
		},
		sampleTarget: async (target) => {
			const snapshot = await sampleAntigravityUsage(target);
			storeSample(snapshot);
			logger.info('Sampled Antigravity usage', LOG_CONTEXT, {
				authState: snapshot.authState,
				windows: snapshot.windows.length,
			});
		},
	});
}
