// Headless agent runner & SDK commands chunk (`dist/cli/maestro-cli-runners.cjs`).
// Isolates the heavy provider SDKs (`@anthropic-ai/claude-agent-sdk`,
// `@github/copilot-sdk`, `@agentclientprotocol/sdk`, `zod`) from all other CLI verbs.

export { send } from '../send';

export async function runPlaybookLazy(
	playbookId: string,
	options: Record<string, unknown>
): Promise<void> {
	const { runPlaybook } = await import('../run-playbook');
	return runPlaybook(playbookId, options);
}

export async function goalRunLazy(
	agentId: string,
	goal: string,
	options: Record<string, unknown>
): Promise<void> {
	const { goalRun } = await import('../goal-run');
	return goalRun(agentId, goal, options);
}

export async function goalVerifyLazy(
	agentId: string,
	command: string,
	options: Record<string, unknown>
): Promise<void> {
	const { goalVerify } = await import('../goal-verify');
	return goalVerify(agentId, command, options);
}

export async function runDocLazy(docs: string[], options: Record<string, unknown>): Promise<void> {
	const { runDoc } = await import('../run-doc');
	return runDoc(docs, options as never);
}
