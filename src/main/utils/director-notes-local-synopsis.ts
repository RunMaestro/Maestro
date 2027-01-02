/**
 * Write a Director's Notes synopsis with a local model.
 *
 * The model is the `directors-notes` Local Models assignment: a catalog model
 * on this machine, Maestro's model server, Ollama, LM Studio or any other
 * OpenAI-compatible server the user added. It runs through the task router
 * (`runLocalTask`), so readiness, the run ledger and the "skipped" notice are
 * the ones every other Local Models task has.
 *
 * A local model has no file tools, so it cannot be handed the manifest of
 * history paths an agent reads. The history goes inline instead, cut to what
 * the source's context holds (`buildDirectorNotesLocalSynopsisPrompt`), and the
 * reply is held to the narrative's JSON Schema.
 */

import {
	DIRECTOR_NOTES_LOCAL_TASK_ID,
	LOCAL_SYNOPSIS_PROVIDER,
} from '../../shared/directorNotesProvider';
import { DIRECTOR_NOTES_NARRATIVE_JSON_SCHEMA } from '../../shared/directorNotesNarrative';
import type { LocalModelEndpoint } from '../../shared/local-models/endpoints';
import { taskAssignmentLocation } from '../../shared/local-models/settings-location';
import {
	LARGE_CONTEXT_TOKENS,
	SMALL_CONTEXT_TOKENS,
	sourceHoldsLargeContext,
} from '../../shared/local-models/source-context';
import {
	LOCAL_MODEL_TASKS,
	localModelAssignmentSourceLabel,
	resolveLocalModelAssignment,
	type LocalModelAssignment,
	type LocalModelAssignments,
} from '../../shared/local-models/tasks';
import { getConfiguredLocalModelEndpoints } from '../local-models/endpoint-service';
import { readLocalModelAssignments } from '../local-models/sources';
import { clearLocalTaskNotice, reportLocalTaskUnavailable } from '../local-models/task-notices';
import {
	runLocalTask,
	type LocalTaskInput,
	type LocalTaskResult,
} from '../local-models/task-router';
import { getPrompt } from '../prompt-manager';
import {
	buildDirectorNotesLocalSynopsisPrompt,
	type DirectorNotesInlineHistorySource,
	type DirectorNotesInlineSharedEntries,
} from './director-notes-prompt';
import { collectSharedHistoryEntries, sharedEntryAgentName } from './director-notes-shared-history';

const TASK_ID = DIRECTOR_NOTES_LOCAL_TASK_ID;

/** The refusal when no local model is assigned. */
const NO_MODEL_ERROR =
	`${LOCAL_MODEL_TASKS[TASK_ID].label} has no local model. Choose one in the Director's Notes ` +
	`settings or in ${taskAssignmentLocation(TASK_ID)}, or switch the synopsis back to an agent.`;

/**
 * What one synopsis call may read and write. The history budget is in
 * characters at about 3 per token (summaries carry paths and code), and leaves
 * room for the system prompt (about 1,800 tokens with its output contract), the
 * reply, and the Ideal End State, which is subtracted from it.
 */
export interface LocalSynopsisBudget {
	contextTokens: number;
	replyMaxTokens: number;
	historyChars: number;
}

/** For a source that runs at {@link LARGE_CONTEXT_TOKENS}: about 22,000 tokens of history. */
export const LARGE_SYNOPSIS_BUDGET: LocalSynopsisBudget = {
	contextTokens: LARGE_CONTEXT_TOKENS,
	replyMaxTokens: 4096,
	historyChars: 66_000,
};

/** For a source whose context is unknown: sized for {@link SMALL_CONTEXT_TOKENS}. */
export const SMALL_SYNOPSIS_BUDGET: LocalSynopsisBudget = {
	contextTokens: SMALL_CONTEXT_TOKENS,
	replyMaxTokens: 1024,
	historyChars: 3_000,
};

/** The least history a call reads, however long the Ideal End State is. */
const MIN_HISTORY_CHARS = 1_000;

/** The budget for the task's assignment. */
export function localSynopsisBudgetFor(
	source: LocalModelAssignment,
	endpoints: readonly LocalModelEndpoint[]
): LocalSynopsisBudget {
	return sourceHoldsLargeContext(source, endpoints) ? LARGE_SYNOPSIS_BUDGET : SMALL_SYNOPSIS_BUDGET;
}

/**
 * How long the call may take: a cold load of a large model and a long reply,
 * on a laptop. Someone is waiting, so it is not counted as background work.
 */
export const LOCAL_SYNOPSIS_TIMEOUT_MS = 10 * 60_000;

export interface LocalSynopsisParams {
	lookbackDays: number;
	historyManager: DirectorNotesInlineHistorySource;
	sessionNameMap: Map<string, string>;
	excludeSessionIds: ReadonlySet<string>;
	idealEndState: string;
}

/** Test seams. Each defaults to the app's own. */
export interface LocalSynopsisDeps {
	runTask?: (input: LocalTaskInput) => Promise<LocalTaskResult>;
	readAssignments?: () => LocalModelAssignments | undefined;
	readEndpoints?: () => LocalModelEndpoint[];
	readSharedEntries?: () => Promise<DirectorNotesInlineSharedEntries | null>;
}

export type LocalSynopsisOutcome =
	| { status: 'empty-history' }
	| {
			status: 'written';
			text: string;
			durationMs: number;
			/** The source as a person calls it. */
			writtenBy: string;
			agentCount: number;
			entryCount: number;
			omittedCount: number;
	  }
	| { status: 'failed'; error: string };

/** Foreign-host entries, named for a person. Never throws (see `collectSharedHistoryEntries`). */
async function readSharedEntries(): Promise<DirectorNotesInlineSharedEntries | null> {
	const collection = await collectSharedHistoryEntries();
	if (collection.entries.length === 0) return null;
	return {
		hosts: collection.hosts,
		entries: collection.entries.map((entry) => ({
			...entry,
			agentName: sharedEntryAgentName(entry),
		})),
	};
}

/**
 * Write one synopsis on the assigned local model. Every refusal is returned as
 * `failed` with text written for the person who pressed Generate; none falls
 * back to a provider agent, which would send the history somewhere the user
 * did not choose.
 */
export async function writeSynopsisWithLocalModel(
	params: LocalSynopsisParams,
	deps: LocalSynopsisDeps = {}
): Promise<LocalSynopsisOutcome> {
	const runTask = deps.runTask ?? ((input) => runLocalTask(TASK_ID, input));
	const endpoints = (deps.readEndpoints ?? getConfiguredLocalModelEndpoints)();
	const assignment = resolveLocalModelAssignment(
		(deps.readAssignments ?? readLocalModelAssignments)(),
		TASK_ID
	);
	// Read resolved: a Model Map slot on a local model or an endpoint is that
	// source, and one on a provider is `off` (the task has no agent path).
	if (assignment.type !== 'local' && assignment.type !== 'endpoint') {
		return { status: 'failed', error: NO_MODEL_ERROR };
	}

	const budget = localSynopsisBudgetFor(assignment, endpoints);
	const built = await buildDirectorNotesLocalSynopsisPrompt({
		historyManager: params.historyManager,
		sessionNameMap: params.sessionNameMap,
		lookbackDays: params.lookbackDays,
		historyChars: Math.max(
			MIN_HISTORY_CHARS,
			budget.historyChars - params.idealEndState.trim().length
		),
		idealEndState: params.idealEndState,
		sharedEntries: await (deps.readSharedEntries ?? readSharedEntries)(),
		excludeSessionIds: params.excludeSessionIds,
	});
	if (!built.prompt) return { status: 'empty-history' };

	const verdict = await runTask({
		system: getPrompt('director-notes-local'),
		prompt: built.prompt,
		maxTokens: budget.replyMaxTokens,
		contextTokens: budget.contextTokens,
		jsonSchema: DIRECTOR_NOTES_NARRATIVE_JSON_SCHEMA,
		signal: AbortSignal.timeout(LOCAL_SYNOPSIS_TIMEOUT_MS),
	});
	switch (verdict.status) {
		case 'off':
		case 'use-provider':
			// The assignment changed between the read above and the call. (A task
			// with no agent path never answers `use-provider`; it is `off`.)
			return { status: 'failed', error: NO_MODEL_ERROR };
		case 'cancelled':
			return {
				status: 'failed',
				error:
					'The local model took too long to write the synopsis. Try a shorter lookback period or a faster model.',
			};
		case 'unavailable':
			// Logged only: the person who pressed Generate reads the reason in
			// place, so no toast repeats it.
			reportLocalTaskUnavailable({ safeSend: undefined, taskId: TASK_ID, verdict });
			return { status: 'failed', error: verdict.reason };
		case 'ok':
			clearLocalTaskNotice(TASK_ID);
			return {
				status: 'written',
				text: verdict.text.trim(),
				durationMs: verdict.durationMs,
				writtenBy:
					localModelAssignmentSourceLabel(verdict.source, endpoints) ?? LOCAL_SYNOPSIS_PROVIDER,
				agentCount: built.agentCount,
				entryCount: built.entryCount,
				omittedCount: built.omittedCount,
			};
	}
}
