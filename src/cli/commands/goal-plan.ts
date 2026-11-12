// Goal Plan command
// Reads the Plan Doc of an agent's active or last Goal-Driven Auto Run, so a
// remote agent (or a script) can read the live plan and find the file to edit.
//
// Read-only. The Plan Doc is a plain Markdown file under the agent's Auto Run
// folder (`Goals/<date>-<slug>.plan.md`); a human edit to it is picked up by
// the run at the next iteration boundary, so editing needs no CLI verb.

import * as fs from 'fs';
import * as path from 'path';

import { parseGoalPlanDoc, planProgress } from '../../shared/goalDriven/goalPlan';
import { GOAL_PLAN_FOLDER, isGoalPlanPath } from '../../shared/goalDriven/goalPlanCycle';
import type { GoalPlanStatus } from '../../shared/goalDriven/types';
import {
	listAutoRunDocuments,
	resolveAutoRunFolder,
} from '../../shared/maestro-lib/autorun/documents';
import { formatError } from '../output/formatter';
import { getSessionById, resolveAgentId } from '../services/storage';

interface GoalPlanOptions {
	agent: string;
	json?: boolean;
}

/** One Plan Doc found on disk. */
export interface GoalPlanFile {
	/** Auto Run folder-relative path, for example `Goals/2026-11-12-ship-it.plan.md`. */
	relPath: string;
	/** Absolute path. */
	path: string;
	modifiedMs: number;
}

/** What `goal-plan show --json` and `goal-plan path --json` print. */
export interface GoalPlanReport {
	agentId: string;
	agentName: string;
	folder: string;
	relPath: string;
	path: string;
	modifiedAt: string;
	goalRun: string;
	status: GoalPlanStatus;
	iteration: number;
	maxIterations: number | null;
	progress: number;
	plan: { checked: number; total: number };
	updated: string;
	/** The file's full text. `show` only. */
	content?: string;
}

/**
 * The most recently written Plan Doc under `folder`, or `null` when there is
 * none. A live run rewrites its Plan Doc at every iteration boundary, so the
 * newest file is the active run's; with no run active it is the last run's.
 * Throws when the `Goals/` folder exists but cannot be read.
 */
export function findLatestGoalPlan(folder: string): GoalPlanFile | null {
	const goalsFolder = path.join(folder, GOAL_PLAN_FOLDER);
	const listing = listAutoRunDocuments(goalsFolder);
	if (listing.status === 'missing') return null;
	if (listing.status === 'unreadable') {
		throw new Error(`Could not read ${goalsFolder}: ${listing.reason}`);
	}
	let latest: GoalPlanFile | null = null;
	for (const document of listing.documents) {
		if (!isGoalPlanPath(document.name)) continue;
		const candidate: GoalPlanFile = {
			relPath: `${GOAL_PLAN_FOLDER}/${document.name}.md`,
			path: document.file,
			modifiedMs: document.modifiedMs,
		};
		// Same mtime: the later name wins (names start with the run's date).
		if (
			!latest ||
			candidate.modifiedMs > latest.modifiedMs ||
			(candidate.modifiedMs === latest.modifiedMs && candidate.relPath > latest.relPath)
		) {
			latest = candidate;
		}
	}
	return latest;
}

/** Resolve the agent and its latest Plan Doc, then describe it. Throws with a user-facing message. */
function loadGoalPlanReport(agentRef: string): { report: GoalPlanReport; content: string } {
	const agentId = resolveAgentId(agentRef);
	const agent = getSessionById(agentId);
	if (!agent) throw new Error(`Agent not found: ${agentRef}`);

	const folder = resolveAutoRunFolder(agent);
	if (!folder) throw new Error(`Agent "${agent.name}" has no Auto Run folder.`);

	const file = findLatestGoalPlan(folder);
	if (!file) {
		throw new Error(
			`Agent "${agent.name}" has no goal Plan Doc in ${path.join(folder, GOAL_PLAN_FOLDER)}. Start a goal run with "maestro-cli goal-run".`
		);
	}

	const content = fs.readFileSync(file.path, 'utf8');
	const doc = parseGoalPlanDoc(content);
	const fm = doc.frontMatter;
	return {
		content,
		report: {
			agentId,
			agentName: agent.name,
			folder,
			relPath: file.relPath,
			path: file.path,
			modifiedAt: new Date(file.modifiedMs).toISOString(),
			goalRun: fm.goalRun,
			status: fm.status,
			iteration: fm.iteration,
			maxIterations: fm.maxIterations,
			progress: fm.progress,
			plan: planProgress(doc),
			updated: fm.updated,
		},
	};
}

function fail(error: unknown, json: boolean | undefined): never {
	const message = error instanceof Error ? error.message : 'Unknown error';
	if (json) {
		console.error(JSON.stringify({ error: message }));
	} else {
		console.error(formatError(message));
	}
	process.exit(1);
}

/** `maestro-cli goal-plan show --agent <id>`: print the active or last Plan Doc. */
export function goalPlanShow(options: GoalPlanOptions): void {
	try {
		const { report, content } = loadGoalPlanReport(options.agent);
		if (options.json) {
			console.log(JSON.stringify({ ...report, content }, null, 2));
		} else {
			// The file as-is, so it can be piped, diffed, or edited and written back.
			console.log(content.replace(/\r?\n$/, ''));
		}
	} catch (error) {
		fail(error, options.json);
	}
}

/** `maestro-cli goal-plan path --agent <id>`: print the Plan Doc's absolute path. */
export function goalPlanPath(options: GoalPlanOptions): void {
	try {
		const { report } = loadGoalPlanReport(options.agent);
		if (options.json) {
			console.log(JSON.stringify(report, null, 2));
		} else {
			console.log(report.path);
		}
	} catch (error) {
		fail(error, options.json);
	}
}
