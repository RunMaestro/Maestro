/**
 * What a person configures to start an Auto Run (AR-4, AR-5), and the rules
 * both kinds of run share before anything is sent.
 *
 * Spec-driven: documents in run order, loop, reset on completion, and for this
 * run only an optional model, effort, prompt, and whether to skip model hints.
 * Goal-driven: a goal, exit criteria, an iteration cap, and an optional
 * persistence window in hours (the fields of `GoalRunConfig`,
 * `src/shared/goalDriven/types.ts`). The host validates again;
 * checking here turns a mistake into a line beside the field instead of a round
 * trip and a refusal.
 */

import type { AutoResumeConfigFields } from '../../autorunAutoResume';
import { isTaskSelectionMode, type TaskSelectionMode } from '../../types';
import { parseRunOnTarget, type RunOnTarget } from '../../local-models/run-on';
import { goalPersistHoursProblem } from '../../goalDriven/goalPersistence';
import {
	goalVerifyCommandField,
	goalVerifyCommandProblem,
} from '../../goalDriven/goalVerification';

/** The cap the desktop's goal panel starts at when "Infinite" is turned off. */
export const DEFAULT_GOAL_MAX_ITERATIONS = 10;

export interface AutoRunDocumentChoice {
	/**
	 * The document's absolute path, as `maestro-cli` sends it. The host works out
	 * the name under the agent's Auto Run folder; a bare name for a document in a
	 * subfolder would lose the folder.
	 */
	file: string;
	/** Revert this document's tasks to unchecked when the run finishes it. */
	resetOnCompletion?: boolean;
}

/** With auto-resume after an error for this run only (`AutoResumeConfigFields`): absent fields use the defaults. */
export interface AutoRunLaunchInput extends AutoResumeConfigFields {
	/** Run order: the first document runs first. */
	documents: AutoRunDocumentChoice[];
	loop?: boolean;
	/** With `loop`: stop after this many passes. `null` or absent loops until stopped. */
	maxLoops?: number | null;
	/** This run only. Absent uses the agent's model, and a `MAESTRO:MODEL` marker may still apply. */
	model?: string;
	effort?: string;
	/**
	 * The instruction every task runs under, in place of the default Auto Run prompt
	 * (`maestro-cli auto-run --prompt`). This run only.
	 */
	prompt?: string;
	/** Skip the documents' `MAESTRO:MODEL` markers for this run (`--ignore-model-hints`). */
	ignoreModelHints?: boolean;
	/** Where this run's model runs, in place of the agent's own target (`--model-source`). */
	runOn?: RunOnTarget;
	/** `document` works a whole document per turn (`--per-document`); absent is one task per turn. */
	taskSelectionMode?: TaskSelectionMode;
}

export interface GoalRunLaunchInput {
	goal: string;
	exitCriteria?: string;
	/**
	 * Shell command the host runs when the agent claims completion; exit code 0 is the only result
	 * that counts as done (`goalVerification.ts`). Absent or blank = the agent's own report decides.
	 */
	verifyCommand?: string;
	/** `null` runs until the goal is met, a deadlock, a stall, or the engine's hard cap. */
	maxIterations?: number | null;
	/**
	 * Keep the run going this many days whatever the agent reports; the run then
	 * has no iteration cap. Absent or `null` = off (`goalPersistence.ts`).
	 */
	persistHours?: number | null;
	/** Per-run model/effort override - wins over the agent's model for this run only. */
	model?: string;
	effort?: string;
	/** Where this run's model runs, in place of the agent's own target (`--model-source`). */
	runOn?: RunOnTarget;
}

export type LaunchValidation<T> = { ok: true; value: T } | { ok: false; reason: string };

const blankToUndefined = (value: string | undefined): string | undefined => {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
};

function positiveInteger(value: number | null | undefined, field: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	return Number.isInteger(value) && value >= 1
		? undefined
		: `${field} must be a whole number of 1 or more.`;
}

/** Trims, drops blanks, and refuses what the host would refuse. */
export function validateAutoRunLaunch(
	input: AutoRunLaunchInput
): LaunchValidation<AutoRunLaunchInput> {
	if (input.documents.length === 0) return { ok: false, reason: 'Pick at least one document.' };
	for (const document of input.documents) {
		if (typeof document.file !== 'string' || document.file.trim() === '') {
			return { ok: false, reason: 'A document has no file.' };
		}
	}
	const loopProblem = positiveInteger(input.maxLoops, 'Max loops');
	if (loopProblem) return { ok: false, reason: loopProblem };
	if (input.taskSelectionMode !== undefined && !isTaskSelectionMode(input.taskSelectionMode)) {
		return { ok: false, reason: 'Task selection must be "task" or "document".' };
	}
	const resumeProblem =
		positiveInteger(input.autoResumeAfterMin, 'Minutes before auto-resume') ??
		positiveInteger(input.maxAutoResumes, 'Max auto-resumes');
	if (resumeProblem) return { ok: false, reason: resumeProblem };
	const model = blankToUndefined(input.model);
	const effort = blankToUndefined(input.effort);
	const runOn = checkRunOn(input.runOn);
	if (!runOn.ok) return runOn;
	return {
		ok: true,
		value: {
			documents: input.documents.map((document) => ({
				file: document.file,
				...(document.resetOnCompletion ? { resetOnCompletion: true } : {}),
			})),
			...(input.loop ? { loop: true } : {}),
			...(input.loop && typeof input.maxLoops === 'number' ? { maxLoops: input.maxLoops } : {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			// Kept as written: a prompt's own line breaks and indentation are part of it.
			...(input.prompt?.trim() ? { prompt: input.prompt } : {}),
			...(input.ignoreModelHints === true ? { ignoreModelHints: true } : {}),
			...(runOn.value ? { runOn: runOn.value } : {}),
			// Only the non-default mode travels: an absent mode is one task per turn everywhere.
			...(input.taskSelectionMode === 'document' ? { taskSelectionMode: 'document' as const } : {}),
			...autoResumeFields(input),
		},
	};
}

/**
 * The auto-resume fields a launch carries, each only when set: absent means the default, and
 * `autoResumeOnError` defaults to on, so only `false` is worth sending (`autorunAutoResume.ts`).
 */
export function autoResumeFields(input: AutoResumeConfigFields): AutoResumeConfigFields {
	return {
		...(input.autoResumeOnError === false ? { autoResumeOnError: false } : {}),
		...(typeof input.autoResumeAfterMin === 'number'
			? { autoResumeAfterMin: input.autoResumeAfterMin }
			: {}),
		...(typeof input.maxAutoResumes === 'number' ? { maxAutoResumes: input.maxAutoResumes } : {}),
	};
}

export function validateGoalRunLaunch(
	input: GoalRunLaunchInput
): LaunchValidation<GoalRunLaunchInput> {
	const goal = input.goal.trim();
	if (!goal) return { ok: false, reason: 'Say what the run should achieve.' };
	const capProblem = positiveInteger(input.maxIterations, 'The iteration cap');
	if (capProblem) return { ok: false, reason: capProblem };
	const persistProblem = goalPersistHoursProblem(input.persistHours);
	if (persistProblem) return { ok: false, reason: persistProblem };
	const verifyProblem = goalVerifyCommandProblem(input.verifyCommand);
	if (verifyProblem) return { ok: false, reason: verifyProblem };
	const exitCriteria = blankToUndefined(input.exitCriteria);
	const model = blankToUndefined(input.model);
	const effort = blankToUndefined(input.effort);
	const runOn = checkRunOn(input.runOn);
	if (!runOn.ok) return runOn;
	return {
		ok: true,
		value: {
			goal,
			...(exitCriteria ? { exitCriteria } : {}),
			...goalVerifyCommandField(input.verifyCommand),
			// `null` is a real answer (no cap), so it survives; only an absent cap is left out.
			...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
			...(typeof input.persistHours === 'number' ? { persistHours: input.persistHours } : {}),
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			...(runOn.value ? { runOn: runOn.value } : {}),
		},
	};
}

/** A run's own target in its stored form. Refused, never dropped: dropping it runs the agent's own. */
function checkRunOn(
	value: unknown
): { ok: true; value: RunOnTarget | undefined } | { ok: false; reason: string } {
	if (value === undefined) return { ok: true, value: undefined };
	const parsed = parseRunOnTarget(value);
	return parsed.ok
		? { ok: true, value: parsed.target }
		: { ok: false, reason: `Model source: ${parsed.error}` };
}
