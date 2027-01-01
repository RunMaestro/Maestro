/**
 * Shared Director's Notes AI synopsis generation service.
 *
 * Used by both the desktop IPC handler (`src/main/ipc/handlers/director-notes.ts`)
 * and the web-server / CLI callback (`src/main/web-server/callbacks/directorNotesCallbacks.ts`)
 * so provider resolution, shared-history manifest building, batch agent invocation,
 * and structured narrative parsing stay in sync across every surface.
 */

import type Store from 'electron-store';
import type { AgentConfigsData } from '../stores/types';
import type { ProcessManager } from '../process-manager';
import type { AgentDetector } from '../agents';
import type { getHistoryManager } from '../history-manager';
import {
	isAutoSynopsisProvider,
	type SynopsisProviderChoice,
} from '../../shared/directorNotesProvider';
import type {
	SynopsisOptions,
	SynopsisProgressUpdate,
	SynopsisResult,
	SynopsisStats,
} from '../../shared/directorNotesTypes';
import {
	looksLikeStructuredOutput,
	parseDirectorNotesNarrative,
	recoverDirectorNotesNarrative,
} from '../../shared/directorNotesNarrative';
import { computerHistoryDir, resolveStorePath } from '../../shared/computer-history/paths';
import { overviewRange } from '../../shared/computer-history/overview';
import { listOverviewDigests } from '../../shared/computer-history/overviewReader';
import { MAX_SYNOPSIS_DIGESTS } from '../../shared/directorNotesComputerHistory';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { errorText } from '../../shared/serializeError';
import { getAppUserDataDir } from './app-user-data';
import { logger } from './logger';
import { groomContext } from './context-groomer';
import { buildDirectorNotesSynopsisPrompt } from './director-notes-prompt';
import { resolveSynopsisProvider } from './director-notes-provider';
import { prepareSharedHistoryForSynopsis } from './director-notes-shared-history';
import { getPrompt } from '../prompt-manager';

const LOG_CONTEXT = '[DirectorNotes]';

/**
 * Read the conductor's Ideal End State from a settings store, or '' when unset.
 */
export function readConfiguredIdealEndState(settingsStore: {
	get: (key: 'directorNotesSettings') => unknown;
}): string {
	const dn = (settingsStore.get('directorNotesSettings') ?? {}) as Record<string, unknown>;
	return typeof dn.idealEndState === 'string' ? dn.idealEndState : '';
}

/**
 * The binary, arguments and environment the user configured for Director's Notes,
 * for a caller that names only a provider (`maestro-cli`). They belong to the
 * MANUAL provider pick, so a run under auto-selection or on another provider gets
 * none: one provider's path or arguments on a different binary is worse than nothing.
 */
export function readConfiguredSynopsisOverrides(
	settingsStore: { get: (key: 'directorNotesSettings') => unknown },
	provider: SynopsisProviderChoice
): Pick<SynopsisOptions, 'customPath' | 'customArgs' | 'customEnvVars'> {
	const dn = (settingsStore.get('directorNotesSettings') ?? {}) as Partial<SynopsisOptions>;
	if (isAutoSynopsisProvider(provider) || provider !== (dn.provider ?? 'claude-code')) return {};
	return {
		customPath: dn.customPath,
		customArgs: dn.customArgs,
		customEnvVars: dn.customEnvVars,
	};
}

/**
 * Whether a reply holds a whole, valid narrative with something to read in it. The
 * parser allows a section with no items and an item with blank text.
 */
function isCompleteNarrative(reply: string): boolean {
	const parsed = parseDirectorNotesNarrative(reply);
	return (
		parsed.ok &&
		parsed.narrative.sections.some((section) => section.items.some((item) => item.text.trim()))
	);
}

/**
 * The Computer History digests a synopsis may read: none unless the user turned
 * `includeComputerHistory` on, Computer History is on, and the synopsis stays
 * on this machine: asked for by the desktop window or its own `maestro-cli`. One
 * built from screen history must never be handed to a browser or a Federation
 * peer (`computerHistory:*` is refused there too).
 */
export async function readSynopsisDigests(params: {
	settingsStore: { get: (key: 'directorNotesSettings' | 'encoreFeatures') => unknown };
	lookbackDays: number;
	/** The caller is a browser or another machine. */
	remoteCaller: boolean;
	userDataDir?: string;
	nowMs?: number;
}): Promise<string[]> {
	const { settingsStore, lookbackDays, remoteCaller } = params;
	if (remoteCaller || !synopsisReadsComputerHistory(settingsStore)) return [];
	const nowMs = params.nowMs ?? Date.now();
	const storeDir = computerHistoryDir(params.userDataDir ?? getAppUserDataDir());
	const range = overviewRange(
		{ sinceMs: lookbackDays > 0 ? nowMs - lookbackDays * 86_400_000 : undefined },
		nowMs
	);
	const digests = await listOverviewDigests(storeDir, range, MAX_SYNOPSIS_DIGESTS);
	return digests.map((d) => resolveStorePath(storeDir, d.file));
}

function synopsisReadsComputerHistory(settingsStore: {
	get: (key: 'directorNotesSettings' | 'encoreFeatures') => unknown;
}): boolean {
	const dn = (settingsStore.get('directorNotesSettings') ?? {}) as Record<string, unknown>;
	return (
		dn.includeComputerHistory === true &&
		resolveEncoreFeatures(settingsStore.get('encoreFeatures')).computerHistory === true
	);
}

export interface GenerateDirectorNotesSynopsisParams {
	lookbackDays: number;
	provider: SynopsisProviderChoice;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	processManager: ProcessManager;
	agentDetector: AgentDetector;
	agentConfigsStore: Store<AgentConfigsData>;
	historyManager: ReturnType<typeof getHistoryManager>;
	sessionNameMap: Map<string, string>;
	excludeSessionIds: Set<string>;
	idealEndState: string;
	/** From {@link readSynopsisDigests}. */
	computerHistoryDigests?: readonly string[];
	/** Optional streaming progress callback (desktop IPC forwards via safeSend). */
	onProgress?: (update: SynopsisProgressUpdate) => void;
	/** Parse structured JSON narrative (with salvage fallback) into narrative* fields. */
	parseNarrative?: boolean;
	/** Caller-specific empty-response error message. */
	emptyResponseError?: string;
	/** Emit structured info/warn/error logs (enabled on desktop IPC path). */
	log?: boolean;
}

/**
 * Run a batch-mode synopsis generation pass over local + shared history files.
 */
export async function generateDirectorNotesSynopsis(
	params: GenerateDirectorNotesSynopsisParams
): Promise<SynopsisResult> {
	const {
		lookbackDays,
		provider: requestedProvider,
		customPath,
		customArgs,
		customEnvVars,
		processManager,
		agentDetector,
		agentConfigsStore,
		historyManager,
		sessionNameMap,
		excludeSessionIds,
		idealEndState,
		computerHistoryDigests,
		onProgress,
		parseNarrative = false,
		emptyResponseError = 'Agent returned an empty response.',
		log = false,
	} = params;

	// Resolve 'auto' to a concrete agent and verify it is available.
	const resolved = await resolveSynopsisProvider(requestedProvider, agentDetector);
	if ('error' in resolved) {
		return { success: false, synopsis: '', error: resolved.error };
	}
	const provider = resolved.provider;
	if (log && resolved.auto) {
		logger.info(`Auto-selected synopsis provider: ${provider}`, LOG_CONTEXT);
	}

	// Build the synopsis prompt: a manifest of history file paths scoped to the
	// lookback window so the batch agent only reads files it needs.
	const cutoffTime = lookbackDays > 0 ? Date.now() - lookbackDays * 24 * 60 * 60 * 1000 : 0;
	const { prompt, agentCount, entryCount } = await buildDirectorNotesSynopsisPrompt({
		historyManager,
		sessionNameMap,
		lookbackDays,
		basePrompt: getPrompt('director-notes'),
		idealEndState,
		computerHistoryDigests,
		sharedHistoryFile: await prepareSharedHistoryForSynopsis(cutoffTime),
		excludeSessionIds,
	});

	if (!prompt) {
		return {
			success: true,
			synopsis: `# Director's Notes\n\n*Generated for the past ${lookbackDays} days*\n\nNo history files found.`,
			generatedAt: Date.now(),
			stats: { agentCount: 0, entryCount: 0, durationMs: 0 },
		};
	}

	if (log) {
		logger.info(`Generating synopsis from ${agentCount} session files`, LOG_CONTEXT, {
			promptLength: prompt.length,
			sessionCount: agentCount,
		});
	}

	try {
		const allConfigs = agentConfigsStore.get('configs', {});
		const dnAgentConfigValues = allConfigs[provider] || {};

		// Intentionally local: the synopsis prompt is a manifest of history file
		// paths on THIS machine, so no `sessionSshRemoteConfig` is passed and
		// groomContext spawns locally (issue #1416).
		const result = await groomContext(
			{
				projectRoot: process.cwd(),
				agentType: provider,
				prompt,
				readOnlyMode: true,
				...(customPath !== undefined ? { sessionCustomPath: customPath } : {}),
				...(customArgs !== undefined ? { sessionCustomArgs: customArgs } : {}),
				...(customEnvVars !== undefined ? { sessionCustomEnvVars: customEnvVars } : {}),
				agentConfigValues: dnAgentConfigValues,
				acceptFlaggedReply: isCompleteNarrative,
				...(onProgress ? { onProgress } : {}),
			},
			processManager,
			agentDetector
		);

		const synopsis = result.response.trim();
		if (!synopsis) {
			return {
				success: false,
				synopsis: '',
				error: emptyResponseError,
			};
		}

		if (log) {
			logger.info('Synopsis generation complete', LOG_CONTEXT, {
				responseLength: synopsis.length,
				durationMs: result.durationMs,
				completionReason: result.completionReason,
			});
		}

		const stats: SynopsisStats = {
			agentCount,
			entryCount,
			...(computerHistoryDigests?.length ? { digestCount: computerHistoryDigests.length } : {}),
			durationMs: result.durationMs,
		};

		if (!parseNarrative) {
			return {
				success: true,
				synopsis,
				generatedAt: Date.now(),
				stats,
			};
		}

		// Parse the raw output into the structured narrative every reading surface
		// renders. `synopsis` stays the verbatim raw string. Prose (user-edited
		// markdown prompt) ships with neither error field; only JSON-shaped output
		// that yields nothing usable reports `narrativeError`, after a best-effort
		// salvage pass.
		const parsed = parseDirectorNotesNarrative(synopsis);
		let narrativeFields: Partial<SynopsisResult>;
		if (parsed.ok) {
			narrativeFields = { narrative: parsed.narrative };
		} else if (!looksLikeStructuredOutput(synopsis)) {
			if (log) {
				logger.info('Synopsis is prose, not a structured narrative', LOG_CONTEXT, {
					responseLength: synopsis.length,
				});
			}
			narrativeFields = {};
		} else {
			const recovered = recoverDirectorNotesNarrative(synopsis);
			if (log) {
				logger.warn('Synopsis narrative parse failed', LOG_CONTEXT, {
					narrativeError: parsed.error,
					recovered: recovered.ok,
					lossless: recovered.ok ? recovered.lossless : undefined,
					recoveryReason: recovered.ok ? recovered.reason : undefined,
				});
			}
			if (recovered.ok && recovered.lossless) {
				narrativeFields = { narrative: recovered.narrative };
			} else if (recovered.ok) {
				narrativeFields = {
					narrative: recovered.narrative,
					narrativeError: parsed.error,
					narrativeRecovery: recovered.reason,
				};
			} else {
				narrativeFields = { narrativeError: parsed.error };
			}
		}

		return {
			success: true,
			synopsis,
			generatedAt: Date.now(),
			provider,
			stats,
			...narrativeFields,
		};
	} catch (err) {
		const errorMsg = errorText(err);
		if (log) {
			logger.error('Synopsis generation failed', LOG_CONTEXT, { error: errorMsg });
		}
		return {
			success: false,
			synopsis: '',
			error: `Synopsis generation failed: ${errorMsg}`,
		};
	}
}
