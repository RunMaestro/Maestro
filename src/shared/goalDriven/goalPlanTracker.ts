/**
 * The Plan Doc file lifecycle of one Goal-Driven Auto Run, shared by the
 * desktop runner (`useGoalRunner.ts`) and the CLI runner.
 *
 * `goalPlanCycle.ts` holds the pure per-iteration rules; this module adds the
 * file IO around them through an injected port, so each runner supplies its
 * own file access (the desktop goes through the `autorun:*` IPC so SSH
 * remotes work; the CLI reads the disk) and the sequence stays in one place.
 *
 * File IO never fails the run. A failed or empty read uses the text this
 * tracker last wrote (the in-memory copy, which starts as the run-start
 * config), and a failed write is logged and retried on the next write. A
 * deleted Plan Doc is therefore recreated at the next iteration boundary.
 */

import { joinPath } from '../formatters';
import { createGoalPlanDoc, renderGoalPlanDoc } from './goalPlan';
import {
	beginIteration,
	endIteration,
	finishGoalPlan,
	goalPlanFileName,
	goalPlanStatusForExit,
} from './goalPlanCycle';
import type {
	GoalExitReason,
	GoalMarkers,
	GoalPlanDoc,
	GoalPlanMergeResult,
	GoalRunConfig,
} from './types';

/** File access a runner gives the tracker. Paths are Auto Run folder-relative. */
export interface GoalPlanFilePort {
	/** Every document in the Auto Run folder, folder-relative, with or without `.md`. Throws on failure. */
	list(): Promise<string[]>;
	/** The file's text, or `null` when it does not exist. Throws on failure. */
	read(relPath: string): Promise<string | null>;
	/** Write the file, creating the `Goals/` folder when needed. Throws on failure. */
	write(relPath: string, text: string): Promise<void>;
}

/** Where the tracker reports a failed read or write. */
export interface GoalPlanTrackerLog {
	warn(message: string, data?: Record<string, unknown>): void;
}

/** Options for `openGoalPlan`. */
export interface OpenGoalPlanOptions {
	port: GoalPlanFilePort;
	/** The config captured at run start. */
	config: GoalRunConfig;
	/** Id stamped as `goal-run` in the front matter. */
	runId: string;
	/** The Auto Run folder (absolute), for `{{GOAL_PLAN_PATH}}`. */
	folderPath: string;
	now: Date;
	log: GoalPlanTrackerLog;
}

/** What a runner needs from the Plan Doc at the start of an iteration. */
export interface GoalPlanTurn {
	/** Run config for this iteration: the prompt AND the exit evaluator's cap. */
	effectiveConfig: GoalRunConfig;
	/** The `{{GOAL_PLAN}}` value. */
	body: string;
	/**
	 * The Goal or Exit Criteria differ from the previous iteration's (a human
	 * edit). The runner restarts stall detection here (decision Q4).
	 */
	goalEdited: boolean;
}

/** One run's Plan Doc. */
export interface GoalPlanTracker {
	/** Folder-relative path, for example `Goals/2026-11-12-ship-it.plan.md`. */
	readonly relPath: string;
	/** Absolute path, the `{{GOAL_PLAN_PATH}}` value. */
	readonly absPath: string;
	/** Read the file and start an iteration from it. */
	begin(): Promise<GoalPlanTurn>;
	/** Merge the agent's plan block into the file and record the iteration. */
	end(input: { agentText: string; iteration: number; markers: GoalMarkers; now: Date }): Promise<{
		conflicts: GoalPlanMergeResult['conflicts'];
		warnings: string[];
		/** Checked items over all items in the merged Plan. */
		planProgress: { checked: number; total: number };
	}>;
	/** Stamp the run's final status. */
	finish(reason: GoalExitReason, now: Date): Promise<void>;
}

/**
 * Create a run's Plan Doc and return the tracker that drives it. Never
 * throws for file IO: when the folder cannot be listed the base name is used,
 * and when the first write fails the run continues on the in-memory copy.
 */
export async function openGoalPlan(options: OpenGoalPlanOptions): Promise<GoalPlanTracker> {
	const { port, config, runId, folderPath, now, log } = options;

	let existing: string[] = [];
	try {
		existing = await port.list();
	} catch (error) {
		log.warn('Could not list the Auto Run folder; using the base Plan Doc name', {
			error: String(error),
		});
	}
	const relPath = goalPlanFileName(config.goal, now, existing);
	const absPath = joinPath(folderPath, relPath);

	// The in-memory copy: what this tracker last wrote (or tried to write).
	let lastText = renderGoalPlanDoc(createGoalPlanDoc(config, runId, now));
	// Config of the previous iteration, for the Q4 goal-edit check.
	let previousConfig: GoalRunConfig = config;
	// The doc the current iteration started from: the merge base.
	let base: GoalPlanDoc | null = null;

	const write = async (text: string): Promise<void> => {
		lastText = text;
		try {
			await port.write(relPath, text);
		} catch (error) {
			log.warn('Could not write the Plan Doc', { path: relPath, error: String(error) });
		}
	};

	const read = async (): Promise<string> => {
		try {
			const text = await port.read(relPath);
			if (text?.trim()) return text;
			log.warn('Plan Doc is missing or empty; using the last written copy', { path: relPath });
		} catch (error) {
			log.warn('Could not read the Plan Doc; using the last written copy', {
				path: relPath,
				error: String(error),
			});
		}
		return lastText;
	};

	await write(lastText);

	return {
		relPath,
		absPath,
		async begin() {
			const fileText = await read();
			const start = beginIteration(fileText, previousConfig);
			// Fix the ids of lines the human typed without one, so the end-of-
			// iteration merge keys on the same ids this base has.
			if (start.text !== fileText) await write(start.text);
			// The first iteration has nothing to compare against: the file's text
			// differs from the raw run-start config only by normalization.
			const goalEdited =
				base !== null &&
				(start.effectiveConfig.goal !== previousConfig.goal ||
					start.effectiveConfig.exitCriteria !== previousConfig.exitCriteria);
			base = start.base;
			previousConfig = start.effectiveConfig;
			return { effectiveConfig: start.effectiveConfig, body: start.body, goalEdited };
		},
		async end({ agentText, iteration, markers, now: endedAt }) {
			if (!base) throw new Error('GoalPlanTracker.end called before begin');
			const result = endIteration({
				base,
				oursText: await read(),
				agentText,
				iteration,
				markers,
				now: endedAt,
			});
			await write(result.text);
			return {
				conflicts: result.conflicts,
				warnings: result.warnings,
				planProgress: result.planProgress,
			};
		},
		async finish(reason, finishedAt) {
			await write(finishGoalPlan(await read(), goalPlanStatusForExit(reason), finishedAt));
		},
	};
}
