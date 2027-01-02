/**
 * useDocumentProcessor - Document processing logic hook for batch processing
 *
 * This hook extracts the core document reading and task processing logic from
 * useBatchProcessor, providing a reusable interface for:
 * - Reading documents and counting tasks
 * - Processing individual tasks with template variable substitution
 * - Spawning agents and tracking results
 * - Generating synopses for completed tasks
 *
 * The hook is designed to be used by useBatchProcessor for orchestration
 * while encapsulating the document-specific processing logic.
 */

import { useCallback } from 'react';
import type { Session, TaskSelectionMode, UsageStats } from '../../types';
import { substituteTemplateVariables, TemplateContext } from '../../utils/templateVariables';
import { prependNewSessionMessage } from '../../../shared/newSessionMessage';
import { countMarkdownTasks, prepareDesktopAutoRunPrompt } from './batchUtils';
import type {
	AgentSpawnErrorKind,
	SpawnAgentOptions,
	SpawnAgentRunOverrides,
} from '../agent/useAgentExecution';
import { logger } from '../../utils/logger';
import { beginSleepAwareSpan, sleepAwareElapsedMs } from '../../services/systemSleep';
import { extractTaskSynopsis } from '../../../shared/maestro-lib/autorun/synopsis';
import { findActiveModelHint, countTasksUnderActiveHint } from '../../../shared/autorunModelHints';
import {
	describeTurnSettings,
	resolveTurnSettings,
	type ResolvedTurnSettings,
} from '../../../shared/autorunTurnSettings';
import { isAutoModel } from '../../../shared/autoModel';
import { autoTurnNeedsRoute, resolveAutoTurn, type AutoTurnStamp } from '../../../shared/autoTurn';
import { MODEL_ROUTING_UNATTENDED_TIMEOUT_MS } from '../../../shared/local-models/model-routing-task';
import {
	autoRunRoutingPrompt,
	restoreTasksCheckedByFailedTurn,
} from '../../../shared/markdownTaskScan';
import { requestTurnRoute } from '../../services/autoTurn';
import { tierNeedsOfferedModels, type TierRouting } from '../../../shared/modelTiers';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';
import { useSettingsStore } from '../../stores/settingsStore';
import {
	isPairedStationRemoteId,
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../../shared/executionTarget';
import {
	formatSteeringNotesBlock,
	joinAutoRunPromptBlocks,
	type AutoRunSteeringNote,
} from '../../../shared/autorunSteering';
import {
	formatDelegationResultsBlock,
	type AutoRunDelegation,
} from '../../../shared/autoRunDelegation';

/**
 * Configuration for document processing
 */
export interface DocumentProcessorConfig {
	/**
	 * Folder path containing the Auto Run documents
	 */
	folderPath: string;

	/**
	 * Session to process documents for
	 */
	session: Session;

	/**
	 * Current git branch (for template variable substitution)
	 */
	gitBranch?: string;

	/**
	 * Session group name (for template variable substitution)
	 */
	groupName?: string;

	/**
	 * Current loop iteration (1-indexed, for template variables)
	 */
	loopIteration: number;

	/**
	 * Effective current working directory (may be worktree path)
	 */
	effectiveCwd: string;

	/**
	 * Custom prompt to use for task processing
	 */
	customPrompt: string;

	/**
	 * Selection mode used to resolve {{TASK_SELECTION_BLOCK}} inside customPrompt.
	 * Omitted → 'task' (legacy behavior).
	 */
	taskSelectionMode?: TaskSelectionMode;

	/**
	 * SSH remote ID for remote file operations (when session is SSH-enabled)
	 */
	sshRemoteId?: string;

	/**
	 * Run-scoped model/effort override from the BatchRunConfig. Absent (or with
	 * absent members) means the spawn falls back to the session's configured
	 * model/effort, then the agent default. `ignoreModelHints` drops the
	 * document's own markers from that chain.
	 */
	runOverrides?: DocumentRunOverrides;
	/**
	 * Notes the operator sent while the run was in flight. Prepended to this
	 * task's prompt so a course correction lands without stopping the run.
	 * Already consumed by the caller - this hook only formats them.
	 */
	steeringNotes?: readonly AutoRunSteeringNote[];
	/** The run this task belongs to; stamped on the spawn so its dispatches report back. */
	autoRunId?: string;
	/**
	 * Results of work earlier tasks delegated to other agents, settled since the
	 * last task. Prepended to this task's prompt. Already consumed by the caller.
	 */
	delegationResults?: readonly AutoRunDelegation[];
}

/**
 * Result of processing a single task
 */
export interface TaskResult {
	/**
	 * Whether the task completed successfully
	 */
	success: boolean;

	/**
	 * Agent session ID from the spawn result
	 */
	agentSessionId?: string;

	/**
	 * Token usage statistics from the agent run
	 */
	usageStats?: UsageStats;

	/**
	 * Context usage percentage estimated from the last usage event
	 */
	contextUsage?: number;

	/**
	 * Time elapsed processing this task (ms)
	 */
	elapsedTimeMs: number;

	/**
	 * When the task ended, taken together with `elapsedTimeMs`. The document reads
	 * that follow can be slow, and `completedAt - elapsedTimeMs` has to say when the
	 * task started.
	 */
	completedAt: number;

	/**
	 * Number of tasks completed in this run (can be 0 if stalled)
	 */
	tasksCompletedThisRun: number;

	/**
	 * Number of remaining unchecked tasks after this run
	 */
	newRemainingTasks: number;

	/**
	 * Short summary of work done (for history entry)
	 */
	shortSummary: string;

	/**
	 * Full synopsis of work done (for history entry)
	 */
	fullSynopsis: string;

	/**
	 * Whether the document content changed during processing
	 */
	documentChanged: boolean;

	/**
	 * The content of the document after processing
	 */
	contentAfterTask: string;

	/**
	 * New count of checked tasks
	 */
	newCheckedCount: number;

	/**
	 * Number of new unchecked tasks that were added during processing
	 */
	addedUncheckedTasks: number;

	/**
	 * Net change in total tasks (checked + unchecked) during processing.
	 * Can be negative if tasks were removed, positive if tasks were added.
	 * This correctly accounts for both completed tasks and newly added tasks.
	 */
	totalTasksChange: number;

	/**
	 * Optional failure detail from the agent run.
	 */
	errorMessage?: string;

	/**
	 * Structured failure category from the agent run.
	 */
	errorKind?: AgentSpawnErrorKind;
}

/**
 * Document read result with task count
 */
export interface DocumentReadResult {
	/**
	 * The document content
	 */
	content: string;

	/**
	 * Number of unchecked tasks in the document
	 */
	taskCount: number;

	/**
	 * Number of checked tasks in the document
	 */
	checkedCount: number;
}

/**
 * Per-task model/effort resolved from the document's `MAESTRO:MODEL` hint, and
 * the model source when the hint's tier names a place. Undefined on an axis
 * means the agent's configured value stands.
 */
export type AutoRunTurnOverrides = Pick<
	SpawnAgentOptions,
	'modelOverride' | 'effortOverride' | 'runOnOverride' | 'autoStamp' | 'autoRunId'
> & {
	/**
	 * Aborted when the run is force-ended while this turn is awaited (`abortAutoRunTurns`), so
	 * the spawn releases its listeners and waits. Set by `abortableAutoRunSpawn`, never by a runner.
	 */
	abortSignal?: AbortSignal;
};

/**
 * The run-scoped settings a BatchRunConfig hands the document processor: the
 * spawn overrides, plus whether this run ignores the document's MAESTRO:MODEL
 * markers. That flag never reaches a spawn - it decides which settings the spawn
 * is given - so it lives here rather than on SpawnAgentOptions.
 */
export type DocumentRunOverrides = SpawnAgentRunOverrides & { ignoreModelHints?: boolean };

/**
 * Spawn one Auto Run task.
 *
 * The canonical signature for the whole Auto Run callback chain
 * (`useBatchHandlers` -> `useBatchProcessor` -> `useBatchRunner` ->
 * `useDocumentProcessor`). It was declared separately at three of those levels,
 * which meant adding an argument here required finding and editing all three or
 * the value was silently dropped partway down. One type, imported by the rest.
 */
export type AutoRunSpawnAgentFn = (
	sessionId: string,
	prompt: string,
	cwdOverride?: string,
	turnSettings?: AutoRunTurnOverrides
) => Promise<{
	success: boolean;
	response?: string;
	agentSessionId?: string;
	usageStats?: UsageStats;
	contextUsage?: number;
	error?: string;
	errorKind?: AgentSpawnErrorKind;
}>;

/**
 * Callbacks required for document processing
 */
export interface DocumentProcessorCallbacks {
	/**
	 * Spawn an agent with a prompt
	 */
	onSpawnAgent: AutoRunSpawnAgentFn;
}

/**
 * Return type for the useDocumentProcessor hook
 */
export interface UseDocumentProcessorReturn {
	/**
	 * Read a document and count its tasks
	 * @param folderPath - Folder containing the document
	 * @param filename - Document filename (without .md extension)
	 * @param sshRemoteId - Optional SSH remote ID for remote file operations
	 * @returns Document content and task counts
	 */
	readDocAndCountTasks: (
		folderPath: string,
		filename: string,
		sshRemoteId?: string
	) => Promise<DocumentReadResult>;

	/**
	 * Process a single task in a document
	 * @param config - Document processing configuration
	 * @param filename - Document filename (without .md extension)
	 * @param previousCheckedCount - Number of checked tasks before this run
	 * @param previousRemainingTasks - Number of remaining tasks before this run
	 * @param contentBeforeTask - Document content before processing
	 * @param callbacks - Callbacks for agent spawning
	 * @returns Result of the task processing
	 */
	processTask: (
		config: DocumentProcessorConfig,
		filename: string,
		previousCheckedCount: number,
		previousRemainingTasks: number,
		contentBeforeTask: string,
		callbacks: DocumentProcessorCallbacks
	) => Promise<TaskResult>;
}

/**
 * Hook for document processing operations in batch processing
 *
 * This hook provides reusable document processing logic that was previously
 * embedded directly in useBatchProcessor. It handles:
 * - Reading documents and counting tasks
 * - Template variable expansion in prompts and documents
 * - Spawning agents to process tasks
 * - Generating synopses for completed work
 *
 * Usage:
 * ```typescript
 * const { readDocAndCountTasks, processTask } = useDocumentProcessor();
 *
 * // Read document and count tasks
 * const { content, taskCount, checkedCount } = await readDocAndCountTasks(folderPath, 'phase-1');
 *
 * // Process a task
 * const result = await processTask(config, 'phase-1', checkedCount, taskCount, content, callbacks);
 * ```
 */
export function useDocumentProcessor(): UseDocumentProcessorReturn {
	/**
	 * Read a document and count its tasks
	 */
	const readDocAndCountTasks = useCallback(
		async (
			folderPath: string,
			filename: string,
			sshRemoteId?: string
		): Promise<DocumentReadResult> => {
			if (isPairedStationRemoteId(sshRemoteId)) {
				return { content: '', taskCount: 0, checkedCount: 0 };
			}
			const result = await window.maestro.autorun.readDoc(
				folderPath,
				filename + '.md',
				sshRemoteId
			);

			if (!result.success || !result.content) {
				return { content: '', taskCount: 0, checkedCount: 0 };
			}
			const taskCounts = countMarkdownTasks(result.content);

			return {
				content: result.content,
				taskCount: taskCounts.unchecked,
				checkedCount: taskCounts.checked,
			};
		},
		[]
	);

	/**
	 * Process a single task in a document
	 */
	const processTask = useCallback(
		async (
			config: DocumentProcessorConfig,
			filename: string,
			previousCheckedCount: number,
			previousRemainingTasks: number,
			contentBeforeTask: string,
			callbacks: DocumentProcessorCallbacks
		): Promise<TaskResult> => {
			const {
				folderPath,
				session,
				gitBranch,
				groupName,
				loopIteration,
				effectiveCwd,
				customPrompt,
				taskSelectionMode,
				sshRemoteId,
				runOverrides,
				steeringNotes,
				autoRunId,
				delegationResults,
			} = config;

			const docFilePath = `${folderPath}/${filename}.md`;

			if (isPairedStationSession(session) || isPairedStationRemoteId(sshRemoteId)) {
				return {
					success: false,
					elapsedTimeMs: 0,
					completedAt: Date.now(),
					tasksCompletedThisRun: 0,
					newRemainingTasks: previousRemainingTasks,
					shortSummary: `[${filename}] Task failed`,
					fullSynopsis: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
					documentChanged: false,
					contentAfterTask: contentBeforeTask,
					newCheckedCount: previousCheckedCount,
					addedUncheckedTasks: 0,
					totalTasksChange: 0,
					errorMessage: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
				};
			}

			// Read document content (passes sshRemoteId for remote file operations)
			const docReadResult = await window.maestro.autorun.readDoc(
				folderPath,
				filename + '.md',
				sshRemoteId
			);

			// Build template context for this task
			const templateContext: TemplateContext = {
				session,
				gitBranch,
				groupName,
				groupId: session.groupId,
				activeTabId: session.activeTabId,
				autoRunFolder: folderPath,
				loopNumber: loopIteration, // Already 1-indexed from caller
				documentName: filename,
				documentPath: docFilePath,
			};

			let documentContent = '';
			if (docReadResult.success && docReadResult.content) {
				const expandedDocContent = substituteTemplateVariables(
					docReadResult.content,
					templateContext
				);
				documentContent = expandedDocContent;

				// Write the expanded content back to the document temporarily
				// (Agent will read this file, so it needs the expanded variables)
				if (expandedDocContent !== docReadResult.content) {
					await window.maestro.autorun.writeDoc(
						folderPath,
						filename + '.md',
						expandedDocContent,
						sshRemoteId
					);
				}
			}

			// Resolve this task's model hint from the document. Recomputed per
			// dispatch rather than tracked as run state, so editing the document
			// mid-run takes effect on the next task and there is nothing to get out
			// of sync. Mirrors the CLI engine, which reads the same helpers.
			// Three sources can name a model, narrowest first: the document's hint for
			// THIS phase, the override set on this run in the Auto Run config, then the
			// agent's own setting. `resolveTurnSettings` already prefers the hint over
			// whatever baseline it is handed, so the run-scoped override goes in as that
			// baseline. Passing the hint alone (or the run override alone) would make
			// starting a run with an explicit model silently do nothing on any document
			// that carries a MAESTRO:MODEL marker, or vice versa.
			// With hints ignored the document is not consulted at all: the run's own
			// pickers, then the agent's settings, decide every task.
			const ignoreModelHints = runOverrides?.ignoreModelHints === true;
			const baselineModel = runOverrides?.modelOverride ?? session.customModel;
			const baselineEffort = runOverrides?.effortOverride ?? session.customEffort;
			// The run's model source stands in for the agent's own, exactly as its
			// model does: the baseline a document's tier hint can still override.
			const runRunOn = runOverrides?.runOnOverride;
			const modelHint = ignoreModelHints ? null : findActiveModelHint(documentContent);
			// A tier model the account does not offer fails the task by name, so a
			// provider whose discovery is the account's catalogue is checked first
			// (cached in main; a failed read is no evidence and keeps the mapping).
			const offeredModels = tierNeedsOfferedModels(session.toolType, modelHint?.tier)
				? await Promise.resolve()
						.then(() =>
							window.maestro.agents.getModels(
								session.toolType,
								false,
								getSessionSshRemoteId(session)
							)
						)
						.catch(() => undefined)
				: undefined;
			// Where a tier launches for this agent: its own tier targets, then the
			// harness defaults. Read from the store per dispatch, not captured, so a
			// change made while the run is going applies to the next task.
			const tierRouting: TierRouting = {
				tierTargets: session.tierTargets,
				runOn: runRunOn ?? session.runOn,
				harnessDefaults: useSettingsStore.getState().harnessTierDefaults,
				offeredModels,
			};

			// Resolve the task-selection block placeholder before the generic template
			// substitution pass so any variables inside the swapped-in block are also
			// expanded.
			// In document mode, tell the agent to stop at the point where the
			// document asks for DIFFERENT settings: it is already running under
			// the settings resolved above, so it cannot honour a change it reads
			// halfway down. The loop comes back around and re-resolves for the
			// rest. Same content and baseline as the resolve above, so the two
			// cannot disagree about where the boundary is.
			// No hints means one setting for the whole document, so there is no
			// boundary to stop at. The baseline must include the run override: measured
			// against the agent's own model instead, a run that picked the model a
			// marker also names would split where the settings are identical.
			const hintSegment = ignoreModelHints
				? undefined
				: countTasksUnderActiveHint(
						documentContent,
						session.toolType,
						baselineModel,
						baselineEffort,
						tierRouting
					);
			// A playbook prompt that does not name {{DOCUMENT_PATH}} gets the default's
			// selection and document blocks appended. Throws, before anything is
			// spawned, when the Auto Run prompts cannot be loaded.
			const promptWithSelectionBlock = await prepareDesktopAutoRunPrompt(
				customPrompt,
				taskSelectionMode,
				hintSegment
			);

			// The settings this dispatch runs under. On a named model: the marker,
			// then the baseline. On the Auto model each dispatch is ROUTED: the
			// router reads the tasks the dispatch will work (not the playbook's
			// instructions, which are the same words for every task), and its tier
			// and effort apply. A `MAESTRO:MODEL` marker always wins on the axes it
			// sets, and one that sets both leaves the router nothing to ask. Each
			// task starts a fresh provider session, so there is no model to keep.
			let turnSettings: ResolvedTurnSettings;
			// What Auto did with this dispatch, for its stats row. Undefined on a named model.
			let autoStamp: AutoTurnStamp | undefined;
			if (isAutoModel(baselineModel)) {
				const route = autoTurnNeedsRoute(modelHint)
					? await requestTurnRoute({
							sessionId: session.id,
							prompt: autoRunRoutingPrompt(
								documentContent,
								taskSelectionMode === 'document' ? hintSegment?.count : 1
							),
							timeoutMs: MODEL_ROUTING_UNATTENDED_TIMEOUT_MS,
						})
					: undefined;
				const autoTurn = resolveAutoTurn({
					toolType: session.toolType,
					...(route ? { route } : {}),
					agentEffort: baselineEffort,
					routing: tierRouting,
					marker: modelHint,
				});
				turnSettings = autoTurn;
				autoStamp = autoTurn.stamp;
				const note = describeTurnSettings({ ...turnSettings, warnings: [] });
				if (note) logger.info(`[DocumentProcessor] ${note}`, undefined, { document: filename });
			} else {
				turnSettings = resolveTurnSettings(
					session.toolType,
					modelHint,
					baselineModel,
					baselineEffort,
					tierRouting
				);
			}
			for (const warning of turnSettings.warnings) {
				logger.warn(`[DocumentProcessor] ${warning}`, undefined, { document: filename });
			}

			// Substitute template variables in the prompt
			const substitutedPrompt = substituteTemplateVariables(
				promptWithSelectionBlock,
				templateContext
			);

			// Steering notes ride in FRONT of the prompt, and are prepended AFTER
			// substitution on purpose: a `{{...}}` the operator typed into a note is
			// their literal text, not a variable for Maestro to expand.
			const steeringBlock = formatSteeringNotesBlock(steeringNotes ?? []);
			// Delegated results ride in front too, for the same reason: another
			// agent's report is data, and a `{{...}}` inside it stays literal.
			const delegationBlock = formatDelegationResultsBlock(delegationResults ?? []);
			const steeredPrompt = joinAutoRunPromptBlocks([
				steeringBlock,
				delegationBlock,
				substitutedPrompt,
			]);
			if (steeringBlock) {
				logger.info(
					`[DocumentProcessor] Delivering ${steeringNotes?.length ?? 0} steering note(s)`,
					undefined,
					{ document: filename }
				);
			}

			// Each task spawns a fresh provider session, so prefix the agent's New
			// Session Message onto every spawn (matches interactive behavior). It
			// wraps the steered prompt rather than the bare one, so the session
			// message still opens the turn and the operator's note stays directly
			// ahead of the task it is steering.
			const finalPrompt = prependNewSessionMessage(steeredPrompt, session.newSessionMessage);

			// Capture start time for elapsed time tracking. Sleep-aware: a task that
			// spans a lid close must not report the sleep as agent work time.
			const taskSpan = beginSleepAwareSpan();

			// Spawn agent with the prompt, using effective cwd (may be worktree path).
			// A tier target that cannot be used fails the task by name. It is never
			// launched on the agent's own model in its place.
			const tierRefusal = turnSettings.refusal;
			const result: Awaited<ReturnType<AutoRunSpawnAgentFn>> = tierRefusal
				? { success: false, error: tierRefusal.message }
				: await callbacks.onSpawnAgent(
						session.id,
						finalPrompt,
						effectiveCwd !== session.cwd ? effectiveCwd : undefined,
						{
							modelOverride: turnSettings.model,
							effortOverride: turnSettings.effort,
							runOnOverride: turnSettings.runOn ?? runRunOn,
							...(autoStamp ? { autoStamp } : {}),
							...(autoRunId ? { autoRunId } : {}),
						}
					);

			// Capture elapsed time (machine sleep excluded)
			const elapsedTimeMs = sleepAwareElapsedMs(taskSpan);
			const completedAt = Date.now();

			// Register agent session origin for Auto Run tracking
			if (result.agentSessionId) {
				// Use effectiveCwd (worktree path when active) so session can be found later
				window.maestro.agentSessions
					.registerSessionOrigin(effectiveCwd, result.agentSessionId, 'auto')
					.catch((err) =>
						logger.error('[DocumentProcessor] Failed to register session origin:', undefined, err)
					);
			}

			// Re-read document to get updated task count and content
			let afterResult = await readDocAndCountTasks(folderPath, filename, sshRemoteId);

			// A failed or cancelled Grok turn finished nothing, whatever it ticked on
			// its way to the failure. Put those boxes back so the next pass runs the
			// task again; the rest of the document is left exactly as the turn left it.
			const isFailedGrokTurn = session.toolType === 'grok' && !result.success;
			if (isFailedGrokTurn && afterResult.content) {
				const contentAtDispatch = documentContent || contentBeforeTask;
				const restore = restoreTasksCheckedByFailedTurn(contentAtDispatch, afterResult.content);
				if (restore.restored > 0) {
					await window.maestro.autorun.writeDoc(
						folderPath,
						filename + '.md',
						restore.content,
						sshRemoteId
					);
					afterResult = await readDocAndCountTasks(folderPath, filename, sshRemoteId);
				}
				if (restore.restored > 0 || restore.unmatched > 0) {
					logger.warn(
						`[DocumentProcessor] Failed Grok turn: restored ${restore.restored} task checkbox(es), ${restore.unmatched} could not be matched to a task at dispatch`,
						undefined,
						{ document: filename, errorKind: result.errorKind }
					);
				}
			}

			const {
				content: contentAfterTask,
				taskCount: newRemainingTasks,
				checkedCount: newCheckedCount,
			} = afterResult;

			// Calculate tasks completed based on newly checked tasks
			// This remains accurate even if new unchecked tasks are added.
			// A failed Grok turn completes nothing, even a tick that could not be undone.
			const tasksCompletedThisRun = isFailedGrokTurn
				? 0
				: Math.max(0, newCheckedCount - previousCheckedCount);

			// Calculate the actual change in total tasks (checked + unchecked)
			// This correctly handles cases where tasks are both completed and added
			const previousTotal = previousRemainingTasks + previousCheckedCount;
			const newTotal = newRemainingTasks + newCheckedCount;
			const totalTasksChange = newTotal - previousTotal;

			// For backwards compatibility, still track unchecked additions separately
			const addedUncheckedTasks = Math.max(0, newRemainingTasks - previousRemainingTasks);

			// Detect if document content changed
			const documentChanged = contentBeforeTask !== contentAfterTask;

			// Generate synopsis for successful tasks
			// The autorun prompt instructs the agent to start with a specific synopsis,
			// so we extract it from the task response rather than making a separate call
			let shortSummary = `[${filename}] Task completed`;
			let fullSynopsis = shortSummary;

			if (result.success && result.response) {
				// The first paragraph is the synopsis per the prompt's instructions
				({ shortSummary, fullSynopsis } = extractTaskSynopsis(result.response, filename));
			} else if (!result.success) {
				shortSummary = `[${filename}] Task failed`;
				// A failed Grok turn's streamed text is a preamble, not a report of
				// work done: name the failure, never the partial answer.
				fullSynopsis = isFailedGrokTurn
					? result.error || shortSummary
					: result.error || result.response || shortSummary;
			}

			return {
				success: result.success,
				agentSessionId: result.agentSessionId,
				usageStats: result.usageStats,
				contextUsage: result.contextUsage,
				elapsedTimeMs,
				completedAt,
				tasksCompletedThisRun,
				newRemainingTasks,
				shortSummary,
				fullSynopsis,
				documentChanged,
				contentAfterTask,
				newCheckedCount,
				addedUncheckedTasks,
				totalTasksChange,
				errorMessage: result.error,
				errorKind: result.errorKind,
			};
		},
		[readDocAndCountTasks]
	);

	return {
		readDocAndCountTasks,
		processTask,
	};
}
