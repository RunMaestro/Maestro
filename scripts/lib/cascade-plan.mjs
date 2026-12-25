/**
 * The decisions `cascade.mjs` makes, kept free of git and CLI calls so they can
 * be tested: what each branch still needs, and why the cascade may not go on.
 */

/**
 * Lowest branch first. Changes only ever move down this list. The last branch is
 * the bleeding edge that Pedram's build comes from. To rename a branch, change it
 * here: the checkout and the agent are looked up from the branch name.
 * `takesPrs` marks the branches whose recent pull requests are reviewed and merged.
 */
export const STAGES = [
	{ branch: 'main', source: null, takesPrs: true, sync: null, build: null },
	{
		branch: 'rc',
		source: 'main',
		takesPrs: true,
		sync: '/maestro-sync-with-main',
		build: null,
	},
	{
		branch: 'acappella',
		source: 'rc',
		takesPrs: false,
		sync: '/maestro-sync-with-rc',
		build: '/maestro-build',
	},
];

/** /commit is mechanical, so it runs cheap. Every other command keeps the agent's own model. */
export const COMMAND_TURN = { '/commit': { model: 'haiku', effort: 'low' } };

/**
 * @typedef {object} BranchState
 * @property {boolean} hasChanges   Anything uncommitted, untracked files included
 * @property {boolean} trackedDirty Uncommitted edits to tracked files
 * @property {string} head          The local commit
 * @property {number} ahead         Local commits origin does not have
 * @property {number} behind        Commits on origin that the checkout does not have
 * @property {boolean} hasSource    origin/<branch> contains the pinned source commit
 */

const PUSH_PROCESS = /^(\d+) (?:\S*\/)?git (?:.* )?push(?: |$)/;

/**
 * The pids of `git push` processes in a `ps -axo pid=,command=` listing. A push
 * can run in any checkout, so the caller still checks each one's directory.
 * @param {string} psOutput
 * @returns {string[]}
 */
export function pushPids(psOutput) {
	return psOutput
		.split('\n')
		.map((line) => line.trim().match(PUSH_PROCESS)?.[1])
		.filter(Boolean);
}

/** @param {BranchState} state */
export function needsCommit(state) {
	return state.hasChanges || state.ahead > 0;
}

/** @param {BranchState} state */
export function needsSync(stage, state) {
	return stage.sync !== null && !state.hasSource;
}

/** The slash commands a stage would run right now, in order. */
export function planStage(stage, state) {
	return [
		needsCommit(state) && '/commit',
		needsSync(stage, state) && stage.sync,
		stage.build,
	].filter(Boolean);
}

/**
 * Why /commit did not do its job, or null. Changes left over after a new commit
 * are allowed: another tab may have started work in the meantime. The cascade
 * reports them (see `leftoverNote`), and the next one picks them up.
 */
export function commitProblem(stage, before, after) {
	if (before.trackedDirty && after.trackedDirty && before.head === after.head) {
		return `${stage.branch} still has uncommitted changes`;
	}
	return unpushedProblem(stage, after);
}

/** Why commits made in the checkout did not reach origin, or null. */
export function unpushedProblem(stage, state) {
	return state.ahead > 0 ? `${stage.branch} has ${state.ahead} unpushed commit(s)` : null;
}

/** What the final report says about work that is not in the cascade, or null. */
export function leftoverNote(stage, state) {
	return needsCommit(state) ? `${stage.branch} has newer work that is not included` : null;
}

/**
 * What the final report says about a checkout that could not take origin's
 * commits, or null. The later stages read origin, so this does not stop them.
 */
export function behindNote(stage, state) {
	return state.behind > 0
		? `The ${stage.branch} checkout is ${state.behind} commit(s) behind origin.`
		: null;
}

/** Why the back-merge did not land, or null. */
export function syncProblem(stage, state) {
	if (state.hasSource) return null;
	return `origin/${stage.branch} does not contain origin/${stage.source}`;
}
