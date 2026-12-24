/**
 * The agent settings a host learned to take after `agents.update` first shipped: what the provider
 * may read beyond its working directory, Agent Resilience, and two Codex choices. Each has the same
 * name on the stored record and in `AgentPatch`.
 *
 * They are one group because an older host drops a config key it does not know and still answers
 * that the update worked. A conductor that believed it would settle on a value the host never
 * stored, read the host's missing one as a change made there, and clear its own. So nothing here
 * is sent to, or taken from, a host without the `agent-run-settings` capability.
 */

import { readAdditionalDirectories } from '../../additionalDirectories';
import { isCodexCyberAccessProgram } from '../../codexCyberAccess';
import type { AgentPatch, AgentPatchField } from '../client/types';

export const AGENT_RUN_SETTINGS = [
	'additionalDirectories',
	'retryOnAvailabilityErrors',
	'retryOnTokenExhaustion',
	'codexAutoResetOnExhaustion',
	'cyberAccessProgram',
] as const satisfies readonly AgentPatchField[];

export type AgentRunSetting = (typeof AGENT_RUN_SETTINGS)[number];

/** What a caller is told when a host without `agent-run-settings` is asked to change one. */
export const AGENT_RUN_SETTINGS_UNSUPPORTED =
	'This host runs an older Maestro that does not keep additional directories, Agent Resilience, Codex auto reset, or the cyber access program. Update Maestro there first.';

export function isAgentRunSetting(key: string): key is AgentRunSetting {
	return (AGENT_RUN_SETTINGS as readonly string[]).includes(key);
}

/** The run settings `patch` carries. */
export function runSettingsIn(patch: AgentPatch): AgentRunSetting[] {
	return AGENT_RUN_SETTINGS.filter((key) => patch[key] !== undefined);
}

/** `patch` without its run settings, for a host that cannot take them. */
export function withoutRunSettings(patch: AgentPatch): AgentPatch {
	const next = { ...patch };
	for (const key of AGENT_RUN_SETTINGS) delete next[key];
	return next;
}

/** Whether `value` may be stored under `key`. `null` clears any of them. */
export function isRunSettingValue(key: AgentRunSetting, value: unknown): boolean {
	if (value === null) return true;
	switch (key) {
		case 'additionalDirectories':
			// Every row must read: a list with one bad row would be stored short.
			return (
				Array.isArray(value) && (readAdditionalDirectories(value)?.length ?? 0) === value.length
			);
		case 'cyberAccessProgram':
			return isCodexCyberAccessProgram(value);
		default:
			return typeof value === 'boolean';
	}
}

/**
 * Why a record-keyed config patch cannot be stored on an agent of `toolType`, or null. An unknown
 * cyber access program makes Codex refuse every turn, and no other provider has one.
 */
export function runSettingsProblem(
	patch: Readonly<Record<string, unknown>>,
	toolType: string
): string | null {
	for (const key of AGENT_RUN_SETTINGS) {
		const value = patch[key];
		if (value === undefined) continue;
		if (key === 'cyberAccessProgram' && value !== null && toolType !== 'codex') {
			return 'Cyber access program only applies to Codex agents';
		}
		if (!isRunSettingValue(key, value)) return `Invalid value for field '${key}'`;
	}
	return null;
}
