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
import type { SynopsisProviderChoice } from '../../shared/directorNotesProvider';
import type { SynopsisProgressUpdate, SynopsisResult } from '../../shared/directorNotesTypes';
import {
	looksLikeStructuredOutput,
	parseDirectorNotesNarrative,
	recoverDirectorNotesNarrative,
} from '../../shared/directorNotesNarrative';
import { errorText } from '../../shared/serializeError';
import { logger } from './logger';
import { groomContext } from './context-groomer';
import { buildDirectorNotesSynopsisPrompt } from './director-notes-prompt';
import { resolveSynopsisProvider } from './director-notes-provider';
import { prepareSharedHistoryForSynopsis } from './director-notes-shared-history';
import { getPrompt } from '../prompt-manager';
import { archiveDirectorNotesSynopsisInBackground } from '../local-models/directors-notes-archive';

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
		//
		// Not routed through the Local Models `tab-summary` assignment on purpose:
		// the synopsis agent READS the history files it is given, which needs
		// tools a local model does not have, and a weak synopsis here is what the
		// user reads as the record of their work.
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

		if (!parseNarrative) {
			// Keep a copy for semantic search. A no-op unless that task is assigned
			// a source, and never a reason for this call to fail.
			archiveDirectorNotesSynopsisInBackground({ synopsis, lookbackDays, provider });
			return {
				success: true,
				synopsis,
				generatedAt: Date.now(),
				stats: { agentCount, entryCount, durationMs: result.durationMs },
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

		archiveDirectorNotesSynopsisInBackground({
			synopsis,
			narrative: narrativeFields.narrative,
			lookbackDays,
			provider,
		});

		return {
			success: true,
			synopsis,
			generatedAt: Date.now(),
			provider,
			stats: {
				agentCount,
				entryCount,
				durationMs: result.durationMs,
			},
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
