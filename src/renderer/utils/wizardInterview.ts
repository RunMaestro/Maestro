import type { AgentConfig } from '../../shared/types';

/**
 * Spawn fields that keep a wizard interview (onboarding and inline) read-only.
 *
 * The interview reads the project and must not change it, so it asks for the
 * same read-only turn a chat does and the main process adds the provider's own
 * `readOnlyArgs`. Do not add those args, or `batchModeArgs`, in the renderer.
 *
 * A provider whose CLI enforces no read-only mode (Hermes, Antigravity) keeps
 * its normal launch. Asking would not stop a write, and it drops the flags that
 * let the turn finish: Hermes then waits for an approval nobody can give.
 */
export function wizardInterviewSpawnFields(
	agent: Pick<AgentConfig, 'readOnlyCliEnforced'> | null | undefined
): { readOnlyMode?: true } {
	return agent?.readOnlyCliEnforced === true ? { readOnlyMode: true } : {};
}
