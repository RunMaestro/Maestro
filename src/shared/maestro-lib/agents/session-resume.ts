/**
 * Whether a past provider conversation may be resumed for an agent.
 *
 * Reopening one waits for its transcript, and the agent can change during the wait. Resuming it
 * anyway would continue the conversation under another account, on another host or in another
 * folder, so a caller takes the agent's selection key before the read and compares it after.
 *
 * No Node here: the desktop runs it in a renderer.
 */

import { canonicalJson } from '../../canonicalJson';
import { getProviderProfileConfig } from '../../providerProfiles';
import type { AgentSshRemoteConfig, ToolType } from '../../types';
import type { ProviderAgentOverrides } from './providerOverrides';
import { matchesNativeSessionBinding, type NativeSessionBinding } from './providerSwap';

/** Expected refusal: callers must preserve history and must not start a new conversation. */
export class SessionResumeRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SessionResumeRefusedError';
	}
}

/** The fields of an agent that decide which conversations it can resume. */
export interface ResumeSelectionAgent extends Pick<
	ProviderAgentOverrides,
	'customPath' | 'customArgs' | 'customEnvVars'
> {
	id: string;
	toolType: ToolType;
	cwd?: string;
	projectRoot?: string;
	remoteCwd?: string;
	sshRemoteId?: string;
	sessionSshRemoteConfig?: AgentSshRemoteConfig;
}

function resumeSelectionFields(agent: ResumeSelectionAgent) {
	return {
		id: agent.id,
		provider: agent.toolType,
		cwd: agent.cwd,
		projectRoot: agent.projectRoot,
		remoteCwd: agent.remoteCwd,
		sshRemoteId: agent.sshRemoteId,
		ssh: agent.sessionSshRemoteConfig,
		customPath: agent.customPath,
		customArgs: agent.customArgs,
		customEnvVars: agent.customEnvVars,
	};
}

/** An in-memory selection fence, not an account identity. Never log or persist it. */
export function resumeSelectionKey(agent: ResumeSelectionAgent): string {
	return canonicalJson(resumeSelectionFields(agent));
}

/** How a refusal names each selection field. `customEnvVars` is named per variable. */
const SELECTION_FIELD_LABELS: Partial<
	Record<keyof ReturnType<typeof resumeSelectionFields>, string>
> = {
	id: 'agent',
	provider: 'provider',
	cwd: 'working directory',
	projectRoot: 'working directory',
	remoteCwd: 'working directory',
	sshRemoteId: 'SSH host',
	ssh: 'SSH host',
	customPath: 'binary path',
	customArgs: 'launch arguments',
};

const sameValue = (a: unknown, b: unknown) => canonicalJson({ v: a }) === canonicalJson({ v: b });

/**
 * What changed between a recorded `resumeSelectionKey` and the agent now, in
 * words a refusal can show: "account (CLAUDE_CONFIG_DIR), working directory".
 * Null when nothing changed.
 *
 * Names fields and env var NAMES only, never values: the key can hold secrets.
 * A difference no label covers still reads as "settings", so a field added to
 * the key later can never make a real change look like none.
 */
export function describeSelectionChange(
	previousKey: string,
	agent: ResumeSelectionAgent
): string | null {
	if (previousKey === resumeSelectionKey(agent)) return null;
	let previous: Record<string, unknown>;
	try {
		previous = JSON.parse(previousKey) as Record<string, unknown>;
	} catch {
		return 'settings';
	}
	const current = resumeSelectionFields(agent);
	const changes = new Set<string>();
	for (const [field, label] of Object.entries(SELECTION_FIELD_LABELS)) {
		if (!sameValue(previous[field], current[field as keyof typeof current])) changes.add(label);
	}
	const before = (previous.customEnvVars ?? {}) as Record<string, unknown>;
	const after: Record<string, unknown> = current.customEnvVars ?? {};
	const changedVars = [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((name) => !sameValue(before[name], after[name]))
		.sort();
	const accountVar = getProviderProfileConfig(agent.toolType)?.envVar;
	if (accountVar && changedVars.includes(accountVar)) changes.add(`account (${accountVar})`);
	const otherVars = changedVars.filter((name) => name !== accountVar);
	if (otherVars.length) changes.add(`environment (${otherVars.join(', ')})`);
	return changes.size ? [...changes].join(', ') : 'settings';
}

/** The recorded owner of a past conversation. */
export interface ResumeOwnership {
	provider: ToolType | undefined;
	agentSessionId: string;
	/** The agent whose History recorded it. */
	ownerAgentId?: string;
	/** Ownership kept with the record, never inferred from its id. */
	nativeSessionBinding?: NativeSessionBinding;
}

/**
 * Refuse a conversation whose recorded owner is unknown, or is another conversation's. Throws
 * {@link SessionResumeRefusedError}, and must pass before the transcript is read.
 */
export function assertResumeOwnership(conversation: ResumeOwnership): void {
	const { provider, agentSessionId, ownerAgentId, nativeSessionBinding: binding } = conversation;
	if (
		binding !== undefined &&
		(binding?.state !== 'bound' ||
			!matchesNativeSessionBinding(binding, binding) ||
			binding.provider !== provider ||
			binding.nativeSessionId !== agentSessionId)
	) {
		throw new SessionResumeRefusedError(
			'The selected history has unknown or mismatched ownership.'
		);
	}
	if (provider !== 'grok') return;
	if (!ownerAgentId) {
		throw new SessionResumeRefusedError(
			'Select the owning Grok agent before reopening its history.'
		);
	}
	if (!binding) {
		throw new SessionResumeRefusedError(
			'Grok history ownership is unknown. Select a verified native history record first.'
		);
	}
}
