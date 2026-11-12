/**
 * The per-iteration Plan Doc cycle of a Goal-Driven Auto Run, shared by the
 * desktop runner (`useGoalRunner.ts`) and the CLI runner (`goal-runner.ts`).
 *
 * The engine is the Plan Doc's only writer (`.maestro/scratch/goal-live-plan.md`,
 * "Single writer: the engine"). Each iteration it:
 *
 * 1. reads the file and calls `beginIteration`, which snapshots it as `base`
 *    and returns the run config the human may have edited (Goal, Exit
 *    Criteria, `max-iterations`), and
 * 2. after the agent's turn, re-reads the file (the human may have edited it
 *    meanwhile) and calls `endIteration`, which merges the agent's plan block
 *    into it, stamps the engine front matter, appends one Iteration Log line,
 *    and returns the text to write back.
 *
 * Both functions are pure: the runners own the file IO, so SSH remotes and
 * the CLI's direct file access both work, and a failed read or write never
 * reaches this module.
 */

import {
	mergeGoalPlan,
	parseGoalPlanDoc,
	parsePlanMarker,
	planProgress,
	renderGoalPlanBody,
	renderGoalPlanDoc,
} from './goalPlan';
import { toLocalYmd } from '../localDay';
import { getBasename } from '../formatters';
import type {
	GoalExitReason,
	GoalMarkers,
	GoalPlanDoc,
	GoalPlanMergeResult,
	GoalPlanStatus,
	GoalRunConfig,
} from './types';

/** A `max-iterations:` line inside the front matter. */
const MAX_ITERATIONS_KEY_RE = /^max-iterations[ \t]*:/m;

/**
 * Whether the file's front matter carries a `max-iterations` key at all.
 * `parseGoalPlanDoc` reads both a missing key and `max-iterations: null` as
 * "no cap", but only the second is the human's choice; a file with no key
 * (no front matter, or the line deleted) must not lift the configured cap.
 */
function hasMaxIterationsKey(text: string): boolean {
	const lines = text.replace(/\r\n?/g, '\n').split('\n');
	if (lines[0] !== '---') return false;
	const close = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---');
	if (close === -1) return false;
	return MAX_ITERATIONS_KEY_RE.test(lines.slice(1, close).join('\n'));
}

/** Result of `beginIteration`. */
export interface GoalPlanIterationStart {
	/**
	 * The Plan Doc as read at iteration start. Inject it as `{{GOAL_PLAN}}`
	 * and keep it as the `base` of this iteration's merge.
	 */
	base: GoalPlanDoc;
	/**
	 * The config this iteration runs with: Goal, Exit Criteria and
	 * `maxIterations` from the file when present, otherwise the fallback.
	 * Use it for the prompt AND for the exit evaluator's iteration cap, so a
	 * human edit applies at this boundary.
	 */
	effectiveConfig: GoalRunConfig;
	/**
	 * `base` rendered in canonical form. When it differs from the file text
	 * the human typed something without an id (a new `- [ ]` line); write it
	 * back before the agent runs so those ids are fixed on disk and the
	 * end-of-iteration merge keys on the same ids `base` has.
	 */
	text: string;
	/** `base` without its front matter: the `{{GOAL_PLAN}}` value for this iteration. */
	body: string;
}

/**
 * Start one iteration from the Plan Doc text on disk.
 *
 * `fallbackConfig` is the config captured at run start (or the previous
 * iteration's effective config). A section the human emptied, or a
 * `max-iterations` key they deleted, falls back to it rather than running
 * with no goal or lifting the cap.
 */
export function beginIteration(
	fileText: string,
	fallbackConfig: GoalRunConfig
): GoalPlanIterationStart {
	const base = parseGoalPlanDoc(fileText);
	const effectiveConfig: GoalRunConfig = {
		goal: base.goal.trim() ? base.goal : fallbackConfig.goal,
		exitCriteria: base.exitCriteria.trim() ? base.exitCriteria : fallbackConfig.exitCriteria,
		maxIterations: hasMaxIterationsKey(fileText)
			? base.frontMatter.maxIterations
			: fallbackConfig.maxIterations,
	};
	return {
		base,
		effectiveConfig,
		text: renderGoalPlanDoc(base),
		body: renderGoalPlanBody(base),
	};
}

/** Input of `endIteration`. */
export interface GoalPlanIterationEndInput {
	/** The doc `beginIteration` returned for this iteration. */
	base: GoalPlanDoc;
	/** The Plan Doc text on disk now, after the agent's turn. */
	oursText: string;
	/** The agent's full output for this iteration. */
	agentText: string;
	/** 1-based number of the iteration that just finished. */
	iteration: number;
	/** The iteration's parsed markers (`parseGoalMarkers(agentText)`). */
	markers: GoalMarkers;
	/** Timestamp stamped as `updated`. */
	now: Date;
}

/** Result of `endIteration`. */
export interface GoalPlanIterationEnd {
	/** The Plan Doc text to write back. */
	text: string;
	/** Agent changes the merge refused because the human wins. */
	conflicts: GoalPlanMergeResult['conflicts'];
	/** Non-fatal oddities, including a missing plan block. */
	warnings: string[];
	/** Checked items over all items in the merged Plan, for the `plan n/m` readout. */
	planProgress: { checked: number; total: number };
}

/** Front-matter status for an iteration that ended with these markers. */
function statusFor(markers: GoalMarkers): GoalPlanStatus {
	if (markers.complete) return 'done';
	if (markers.deadlock) return 'deadlock';
	return 'running';
}

/** One Iteration Log line: `it:<n> <progress>% <rationale>`. */
function iterationLogLine(iteration: number, progress: number, rationale: string | null): string {
	const reason = rationale?.replace(/\s+/g, ' ').trim();
	return reason ? `it:${iteration} ${progress}% ${reason}` : `it:${iteration} ${progress}%`;
}

/**
 * Finish one iteration: merge the agent's plan block into the file on disk,
 * update the engine front matter, and append the Iteration Log line.
 *
 * The engine keys (`goal-run`, `status`, `iteration`, `progress`, `updated`)
 * come from `base` and this iteration, so a human edit to them is
 * overwritten. `max-iterations` is the human's: it comes from the file on
 * disk when that has the key. A missing plan block keeps the Plan section as
 * the human has it and adds a warning; it never fails the iteration.
 */
export function endIteration(input: GoalPlanIterationEndInput): GoalPlanIterationEnd {
	const { base, oursText, agentText, iteration, markers, now } = input;
	const ours = parseGoalPlanDoc(oursText);
	const theirs = parsePlanMarker(agentText, [
		...base.items.map((item) => item.id),
		...ours.items.map((item) => item.id),
	]);
	const merge = mergeGoalPlan(base, ours, theirs, { iteration });

	const progress = markers.progress ?? base.frontMatter.progress;
	const doc: GoalPlanDoc = {
		...merge.doc,
		frontMatter: {
			...base.frontMatter,
			maxIterations: hasMaxIterationsKey(oursText)
				? ours.frontMatter.maxIterations
				: base.frontMatter.maxIterations,
			iteration,
			progress,
			status: statusFor(markers),
			updated: now.toISOString(),
		},
		iterationLog: [
			...merge.doc.iterationLog,
			iterationLogLine(iteration, progress, markers.rationale),
		],
	};

	return {
		text: renderGoalPlanDoc(doc),
		conflicts: merge.conflicts,
		warnings: merge.warnings,
		planProgress: planProgress(doc),
	};
}

/** Folder under the Auto Run folder that holds every run's Plan Doc. */
export const GOAL_PLAN_FOLDER = 'Goals';

/** File-name suffix that marks a Plan Doc, after the goal slug. */
export const GOAL_PLAN_SUFFIX = '.plan.md';

/**
 * Whether a folder-relative Auto Run path is a Plan Doc. Accepts the path with
 * or without `.md` (the `autorun:listDocs` form drops it), case-insensitively.
 * A Plan Doc is not a checkbox playbook, so the document picker and the batch
 * runner keep it out of the spec-driven list.
 */
export function isGoalPlanPath(relPath: string): boolean {
	return /\.plan(\.md)?$/i.test(relPath);
}

/** Longest goal slug in a Plan Doc file name, before the date and suffix. */
const GOAL_SLUG_MAX_LENGTH = 48;

/** Lowercase, hyphen-separated, ASCII-only slug of the goal's first line. */
function goalSlug(goal: string): string {
	const firstLine = goal.trim().split('\n')[0] ?? '';
	const slug = firstLine
		.normalize('NFKD')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (slug.length <= GOAL_SLUG_MAX_LENGTH) return slug || 'goal';
	const cut = slug.slice(0, GOAL_SLUG_MAX_LENGTH);
	const lastHyphen = cut.lastIndexOf('-');
	return (lastHyphen > 0 ? cut.slice(0, lastHyphen) : cut).replace(/-+$/, '');
}

/** A path compared case-insensitively and without its `.md` extension. */
function comparablePath(relPath: string): string {
	return relPath.replace(/\\/g, '/').replace(/\.md$/i, '').toLowerCase();
}

/**
 * Folder-relative path of a new run's Plan Doc:
 * `Goals/<YYYY-MM-DD>-<goal-slug>.plan.md`, with `-2`, `-3` before
 * `.plan.md` when that name is taken. Old Plan Docs are never overwritten.
 *
 * `existingPaths` are the Auto Run folder's documents, folder-relative, with
 * or without `.md` (the `autorun:listDocs` form drops it). The date is the
 * local calendar day of `now`.
 */
export function goalPlanFileName(goal: string, now: Date, existingPaths: Iterable<string>): string {
	const taken = new Set([...existingPaths].map(comparablePath));
	const stem = `${GOAL_PLAN_FOLDER}/${toLocalYmd(now)}-${goalSlug(goal)}`;
	for (let n = 1; ; n++) {
		const candidate = `${stem}${n === 1 ? '' : `-${n}`}${GOAL_PLAN_SUFFIX}`;
		if (!taken.has(comparablePath(candidate))) return candidate;
	}
}

/** The Plan Doc `status` a finished run leaves behind. */
export function goalPlanStatusForExit(reason: GoalExitReason): GoalPlanStatus {
	switch (reason) {
		case 'completed':
			return 'done';
		case 'deadlock':
			return 'deadlock';
		case 'stalled':
			return 'stalled';
		case 'max-iterations':
		case 'stopped-by-user':
			return 'stopped';
	}
}

/**
 * Stamp the final `status` (and `updated`) into the Plan Doc text on disk,
 * keeping everything else, human edits included, as it is.
 */
export function finishGoalPlan(fileText: string, status: GoalPlanStatus, now: Date): string {
	const doc = parseGoalPlanDoc(fileText);
	return renderGoalPlanDoc({
		...doc,
		frontMatter: { ...doc.frontMatter, status, updated: now.toISOString() },
	});
}

/**
 * Markdown block for an iteration's History entry listing the Plan merge's
 * conflicts and warnings. Empty when there is nothing to report.
 */
export function formatGoalPlanNotes(
	conflicts: GoalPlanMergeResult['conflicts'],
	warnings: string[]
): string {
	if (conflicts.length === 0 && warnings.length === 0) return '';
	return [
		'**Plan Doc**',
		'',
		...conflicts.map((conflict) => `- Conflict (${conflict.id}): ${conflict.reason}`),
		...warnings.map((warning) => `- Warning: ${warning}`),
	].join('\n');
}

/**
 * The final History summary's line that links the run's Plan Doc. The
 * destination is in angle brackets so a folder with spaces still links; the
 * History renderer turns an absolute href into a link that opens the file. A
 * path markdown cannot hold as a destination is written out plain instead.
 */
export function formatGoalPlanHistoryLink(absPath: string): string {
	if (/[<>\r\n]/.test(absPath)) return `- **Plan Doc:** ${absPath}`;
	const name = getBasename(absPath).replace(/([\\[\]])/g, '\\$1');
	return `- **Plan Doc:** [${name}](<${absPath}>)`;
}
