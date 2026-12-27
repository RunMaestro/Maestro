/**
 * Constructs the Pianola supervised daemon and its scheduled re-learn job.
 *
 * Only construction and the pure rules-read helper live here
 * - the supervisor/scheduler instances themselves stay as `let`s in
 * main/index.ts because they're read and mutated from several other
 * unscoped locations there (start, stop, the first-party supervisor
 * cross-wire, IPC registration). See CLAUDE.md's decomposition plan for
 * src/main/index.ts (Phase 5 refactoring).
 */

import { PianolaSupervisor } from './pianola-supervisor';
import { PianolaRelearnScheduler } from './pianola-relearn-scheduler';
import { runRelearnJob } from './pianola-relearn';
import { initializePianolaMemory } from './memory-host';
import { configurePianolaDriver } from './pianola-driver-host';
import { PIANOLA_READER_SETTING, resolveReaderChoice } from './pianola-turn-reader';
import { discoverMemoryCliProviders, readMemoryCliEnvironments } from './memory-provider-discovery';
import type { AgentDetector } from '../agents/detector';
import type { PianolaMemoryHost } from './memory-host';
import { isEncoreFeatureEnabled } from '../../shared/encoreFeatureDefaults';
import {
	readRules,
	writeSuggestions,
	readSuggestions,
	getProfile,
	readDecisions,
	onHumanDecisionSettled,
} from './pianola-store-main';
import { settledDecisionPairs } from '../../shared/pianola/transcript-mining';
import type { PianolaRule } from '../../shared/pianola/types';
import type { getAgentConfigsStore, getSettingsStore, getSessionsStore } from '../stores';

/**
 * Read the user's live rules and global decision-profile markdown for the
 * re-learn baseline. A missing or malformed profiles file degrades to an empty
 * baseline (getProfile already returns a well-formed empty result), so the job
 * stages a fresh draft rather than crashing.
 */
export function readExistingForRelearn(): { rules: PianolaRule[]; profile: string } {
	return { rules: readRules(), profile: getProfile().entry?.profile ?? '' };
}

export interface PianolaLifecycleDependencies {
	settingsStore: ReturnType<typeof getSettingsStore>;
	sessionsStore: ReturnType<typeof getSessionsStore>;
	agentConfigsStore: ReturnType<typeof getAgentConfigsStore>;
	agentDetector: AgentDetector;
	logger: { info: (msg: string, tag: string) => void };
}

export interface PianolaLifecycle {
	supervisor: PianolaSupervisor;
	relearnScheduler: PianolaRelearnScheduler;
	memoryHost: PianolaMemoryHost;
}

export function createPianolaLifecycle(deps: PianolaLifecycleDependencies): PianolaLifecycle {
	// Initialize the Pianola supervised daemon. It owns Pianola's background
	// watchers and orchestrations as supervised child processes (restart on
	// crash, relaunch on app start, visible health), replacing the unmanaged
	// nohup model. It is started only while encoreFeatures.pianola is on (the
	// Encore lifecycle in main/index.ts), still self-gates on it, and reconciles
	// from a shared store file that both the CLI and renderer write.
	const supervisor = new PianolaSupervisor({
		getStoredSessions: () => deps.sessionsStore.get('sessions', []),
		isEnabled: () => isEncoreFeatureEnabled(deps.settingsStore, 'pianola'),
		getPianolaAgentId: () => {
			const sessions = deps.sessionsStore.get('sessions', []) as Array<{
				id?: string;
				isPianola?: boolean;
			}>;
			return sessions.find((s) => s?.isPianola === true)?.id;
		},
	});

	// Pianola scheduled re-learn: keeps the learned profile fresh as a PROPOSAL
	// (stages suggestions; never overwrites the live profile/rules) and
	// relaunches stale supervised targets, on a fixed cadence. Self-gates per
	// tick on encoreFeatures.pianola and immediately on a new native human decision.
	// The audit corpus has transport identity; raw CLI role=user text does not.
	const relearnScheduler = new PianolaRelearnScheduler({
		onHumanDecisionSettled,
		isEnabled: () => isEncoreFeatureEnabled(deps.settingsStore, 'pianola'),
		runJob: async () => {
			await runRelearnJob({
				isEnabled: () => isEncoreFeatureEnabled(deps.settingsStore, 'pianola'),
				// Raw CLI transcripts do not authenticate their user-role author.
				// Only settled, transport-attributed owner answers enter native learning.
				mine: async () => settledDecisionPairs(readDecisions(), { snapshots: true }),
				readExisting: () => ({
					...readExistingForRelearn(),
					minSamples: deps.settingsStore.get('pianolaLearningMinSamples'),
					suggestions: readSuggestions(),
				}),
				writeSuggestions,
				relaunchStale: () => supervisor?.relaunchStale() ?? 0,
				now: Date.now,
				log: (line) => deps.logger.info(line, '[PianolaRelearn]'),
			});
		},
	});

	configurePianolaDriver({
		choice: () =>
			resolveReaderChoice(
				deps.settingsStore.get(PIANOLA_READER_SETTING),
				deps.sessionsStore.get('sessions', []).find((session) => session?.isPianola === true)
			),
		discover: () => discoverMemoryCliProviders(deps.agentDetector, deps.agentConfigsStore),
		environment: (provider) => readMemoryCliEnvironments(deps.agentConfigsStore)[provider] ?? {},
	});

	return {
		supervisor,
		relearnScheduler,
		memoryHost: initializePianolaMemory(
			() => isEncoreFeatureEnabled(deps.settingsStore, 'pianola'),
			() => discoverMemoryCliProviders(deps.agentDetector, deps.agentConfigsStore),
			() => readMemoryCliEnvironments(deps.agentConfigsStore)
		),
	};
}
