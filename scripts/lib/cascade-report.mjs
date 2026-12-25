/**
 * What the cascade shows in its agent modal (`maestro-cli modal`): one report
 * while it runs, and one when it is done or has stopped. Free of git and CLI
 * calls so it can be tested.
 */

import { prNote } from './cascade-prs.mjs';

const MINUTE_MS = 60_000;
const MAX_PROBLEM_CHARS = 200;

/**
 * @typedef {object} StageRun
 * @property {string} branch
 * @property {'todo' | 'active' | 'done' | 'error'} status
 * @property {string | null} activity What it is doing now
 * @property {string[]} did           The commands it sent, in order
 * @property {number | null} startedAt
 * @property {number | null} endedAt
 * @property {{ merged: object[], declined: object[], held: object[] }} prs
 * @property {string[]} notes         Leftovers the maintainer should know about
 */

/**
 * @typedef {object} CascadeRun
 * @property {number} startedAt
 * @property {number | null} endedAt
 * @property {StageRun[]} stages
 * @property {string | null} problem  Why it stopped. The report shows its first line
 */

/**
 * A run that has not started. A retry passes the run it follows, so the final
 * report still names the PRs that the earlier attempt merged.
 * @returns {CascadeRun}
 */
export function newRun(branches, now, previous = null) {
	const mergedBefore = (branch) =>
		previous?.stages.find((stage) => stage.branch === branch)?.prs.merged ?? [];
	return {
		startedAt: now,
		endedAt: null,
		problem: null,
		stages: branches.map((branch) => ({
			branch,
			status: 'todo',
			activity: null,
			did: [],
			startedAt: null,
			endedAt: null,
			prs: { merged: mergedBefore(branch), declined: [], held: [] },
			notes: [],
		})),
	};
}

/** Every line the plain-text report carries: the PRs, then what was left over. */
export function runNotes(run) {
	return [
		...run.stages.map((stage) => prNote(stage.branch, stage.prs)),
		...run.stages.flatMap((stage) => stage.notes),
	].filter(Boolean);
}

function duration(ms) {
	const minutes = Math.round(ms / MINUTE_MS);
	if (minutes < 1) return 'under a minute';
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function stageText(stage) {
	if (stage.status === 'todo') return '';
	if (stage.status === 'active') return stage.activity ?? '';
	const did = stage.did.length > 0 ? stage.did.join(', ') : 'nothing to do';
	return `${duration(stage.endedAt - stage.startedAt)}: ${did}`;
}

/**
 * A PR title is a stranger's text, so none of it may act as Markdown. Character
 * references, not backslashes: chat Markdown reads `\(cue\)` and `\[draft\]` as
 * math before it parses anything, and the second one breaks the table.
 */
const plain = (text) =>
	text
		.replace(/\s+/g, ' ')
		.replace(/[\\`*_{}[\]()<>#+!|~:&@$]/g, (char) => `&#${char.charCodeAt(0)};`);

function prBlocks({ stages }) {
	const rows = stages.flatMap(({ branch, prs }) => {
		const row = (pr, outcome) =>
			`| [#${pr.number}](${pr.url}) | ${plain(pr.title)} | ${branch} | ${outcome} |`;
		return [
			...prs.merged.map((pr) => row(pr, '**Merged**')),
			...prs.declined.map((pr) => row(pr, 'Held in review')),
			...prs.held.map((pr) => row(pr, `Held: ${pr.hold}`)),
		];
	});
	if (rows.length === 0) return [];
	const reviewed = stages.some((stage) => stage.prs.declined.length > 0);
	const hint = reviewed
		? "\n\nThe reasons for a PR held in review are in its branch's Cascade tab."
		: '';
	const table = ['| PR | Title | Into | Result |', '| --- | --- | --- | --- |', ...rows].join('\n');
	return [
		{ kind: 'heading', text: 'Pull requests', level: 3 },
		{ kind: 'text', content: table + hint },
	];
}

function stats(run) {
	const count = (key) => run.stages.reduce((sum, stage) => sum + stage.prs[key].length, 0);
	const held = count('declined') + count('held');
	const took = run.endedAt - run.startedAt;
	return {
		kind: 'stats',
		cards: [
			{ label: 'Took', value: Math.round(took / MINUTE_MS), displayValue: duration(took) },
			{ label: 'PRs merged', value: count('merged') },
			{ label: 'PRs held', value: held, ...(held > 0 ? { color: 'warning' } : {}) },
		],
	};
}

function verdict(run) {
	const failed = run.stages.find((stage) => stage.status === 'error');
	if (failed) {
		const rest = run.stages.filter((stage) => stage.status === 'todo').map(({ branch }) => branch);
		const skipped = rest.length > 0 ? `Not reached: ${rest.join(', ')}. ` : '';
		return {
			kind: 'callout',
			color: 'error',
			title: run.problem.split('\n')[0].slice(0, MAX_PROBLEM_CHARS),
			text: `${skipped}The next run picks up at ${failed.branch}.`,
		};
	}
	return {
		kind: 'callout',
		color: 'success',
		title: `${run.stages.map(({ branch }) => branch).join(', ')} are in step`,
		text: 'Every branch is committed, pushed and synced, and the build is fresh.',
	};
}

/**
 * The report as blocks for `maestro-cli modal --body`.
 * @param {CascadeRun} run
 */
export function reportBlocks(run) {
	const steps = {
		kind: 'steps',
		items: run.stages.map((stage) => ({
			title: stage.branch,
			text: stageText(stage),
			...(stage.status === 'todo' ? {} : { status: stage.status }),
		})),
	};
	if (run.endedAt === null) {
		const since = new Date(run.startedAt).toTimeString().slice(0, 5);
		const intro = `Running since ${since}. You can close this. The cascade goes on, and a report comes up when it ends.`;
		return [{ kind: 'text', content: intro }, steps, ...prBlocks(run)];
	}
	const notes = run.stages.flatMap((stage) => stage.notes);
	const leftover = { kind: 'callout', color: 'warning', title: 'Left over', text: notes.join(' ') };
	return [
		verdict(run),
		stats(run),
		...(notes.length > 0 ? [leftover] : []),
		steps,
		...prBlocks(run),
	];
}
