/**
 * What an Auto Run does when it has been through every document once: go round
 * again, or stop, and why. The desktop's loop and the library's both ask here.
 */

import type { AutoRunPolicy } from './policy';

export type PassEndCause =
	| 'single-pass'
	| 'max-loops'
	| 'stop-requested'
	| 'completed'
	| 'reset-only'
	| 'no-progress';

/** `reason` is the line the run's History shows for a stop. */
export type PassEnd = { again: true } | { again: false; cause: PassEndCause; reason: string };

export interface FinishedPass {
	loopEnabled: boolean;
	maxLoops?: number | null;
	/** 1 for the first pass. */
	passNumber: number;
	stopRequested: boolean;
	/** Whether any document gave this pass a task to work on. */
	workedOnTasks: boolean;
	documents: ReadonlyArray<{ filename: string; resetOnCompletion?: boolean }>;
	resetOnlyLoop: AutoRunPolicy['resetOnlyLoop'];
	/** Open tasks in a document as it is on disk now. */
	countOpenTasks: (filename: string) => Promise<number>;
}

const stop = (cause: PassEndCause, reason: string): PassEnd => ({ again: false, cause, reason });

/**
 * Documents that reset are open again after every pass, so only the others can
 * say the work is done. A pass that worked on nothing always ends the run: the
 * next one would read the same documents and do the same.
 */
export async function decidePassEnd(pass: FinishedPass): Promise<PassEnd> {
	const { maxLoops } = pass;
	if (!pass.loopEnabled) return stop('single-pass', 'Looping disabled');
	if (maxLoops !== null && maxLoops !== undefined && pass.passNumber >= maxLoops) {
		return stop('max-loops', `Reached max loop limit (${maxLoops})`);
	}
	if (pass.stopRequested) return stop('stop-requested', 'Stopped by user');

	const lasting = pass.documents.filter((doc) => !doc.resetOnCompletion);
	if (lasting.length === 0) {
		if (pass.resetOnlyLoop === 'single-pass') {
			return stop('reset-only', 'All documents have reset-on-completion');
		}
	} else if (!(await hasOpenTasks(lasting, pass.countOpenTasks))) {
		return stop('completed', 'All tasks completed');
	}

	if (!pass.workedOnTasks) return stop('no-progress', 'No tasks processed this iteration');
	return { again: true };
}

async function hasOpenTasks(
	documents: FinishedPass['documents'],
	countOpenTasks: FinishedPass['countOpenTasks']
): Promise<boolean> {
	for (const { filename } of documents) {
		if ((await countOpenTasks(filename)) > 0) return true;
	}
	return false;
}
