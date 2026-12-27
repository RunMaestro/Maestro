import path from 'node:path';

/**
 * Which agents work in a checkout. Several can share one (a second provider on
 * the rc worktree, for example). The runners are the Claude Code ones: the
 * cascade and the release runbook send them Claude slash commands and models.
 *
 * @template {{ cwd?: string, toolType?: string }} A
 * @param {string | null} dir
 * @param {A[]} agents
 * @returns {{ runners: A[], neighbors: A[] }}
 */
export function agentsIn(dir, agents) {
	const here = agents.filter(
		(agent) => dir && agent.cwd && path.resolve(agent.cwd) === path.resolve(dir)
	);
	const isRunner = (agent) => agent.toolType === 'claude-code';
	return { runners: here.filter(isRunner), neighbors: here.filter((agent) => !isRunner(agent)) };
}
