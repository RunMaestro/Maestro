/**
 * Shared worktree session builder.
 *
 * Extracted from useWorktreeHandlers to allow reuse by useAutoRunHandlers
 * when spawning a worktree agent for Auto Run dispatch.
 */

import type { Session, AITab, ThinkingMode } from '../types';
import { useSessionStore } from '../stores/sessionStore';
import { generateId } from './ids';
import { resolveTabPermissionMode } from '../../shared/agentMetadata';
import { buildNewAgentRecord } from '../../shared/newAgentRecord';
import { recordAgentCreated } from './sessionHelpers';
import { permissionModeFields } from './tabHelpers/focusFields';

/** Extract SSH remote ID, optionally inheriting a worktree parent's comparison target. */
export function getWorktreeSshRemoteId(
	session: Session,
	inheritParent = false
): string | undefined {
	// Runtime SSH fields describe the last spawn and can survive a config change.
	// An explicit local config must also prevent inheritance from the parent.
	const config = session.sessionSshRemoteConfig;
	if (config) return config.enabled ? config.remoteId || undefined : undefined;
	const remoteId = session.sshRemoteId || undefined;
	if (remoteId || !inheritParent || !session.parentSessionId) return remoteId;
	const parent = useSessionStore.getState().sessions.find((s) => s.id === session.parentSessionId);
	// Generated children copy the parent's config. A child without one remains
	// local when its parent is later configured for SSH; only legacy state inherits.
	return parent && !parent.sessionSshRemoteConfig ? getWorktreeSshRemoteId(parent) : undefined;
}

/**
 * Parameters for building a worktree Session object.
 *
 * Two modes determined by the presence of `worktreeParentPath`:
 * - New model: sets `parentSessionId`, `worktreeBranch`, `customContextWindow`,
 *   `nudgeMessage`, `autoDrive`, `autoRunFolderPath`. Shell log says "Worktree Session Ready."
 *   `inputMode` derived from `toolType`.
 * - Legacy model: sets `worktreeParentPath` (no `parentSessionId`). Shell log says
 *   "Shell Session Ready." `inputMode` copied directly from parent. Does NOT set
 *   `customContextWindow`, `nudgeMessage`, `autoDrive`, `autoRunFolderPath`.
 */
export interface BuildWorktreeSessionParams {
	parentSession: Session;
	path: string;
	branch?: string | null;
	name: string;
	gitBranches?: string[];
	gitTags?: string[];
	gitRefsCacheTime?: number;
	defaultSaveToHistory: boolean;
	defaultShowThinking: ThinkingMode;
	/** Legacy worktreeParentPath to inherit - presence triggers legacy mode. */
	worktreeParentPath?: string;
}

export function buildWorktreeSession(params: BuildWorktreeSessionParams): Session {
	const newId = generateId();
	const isLegacy = !!params.worktreeParentPath;
	const parentTab = params.parentSession.aiTabs?.find(
		(tab) => tab.id === params.parentSession.activeTabId
	);
	// Runtime-only SSH state predates the session config. Preserve that target,
	// but an explicit local config always wins over a previous remote spawn.
	const parentSshConfig: Session['sessionSshRemoteConfig'] =
		params.parentSession.sessionSshRemoteConfig ??
		(params.parentSession.sshRemoteId
			? { enabled: true, remoteId: params.parentSession.sshRemoteId }
			: undefined);
	const sessionSshRemoteConfig = parentSshConfig ? { ...parentSshConfig } : undefined;
	if (sessionSshRemoteConfig?.enabled && sessionSshRemoteConfig.workingDirOverride) {
		sessionSshRemoteConfig.workingDirOverride = params.path;
	}

	const baseRecord = buildNewAgentRecord(
		{
			id: newId,
			name: params.name,
			toolType: params.parentSession.toolType,
			cwd: params.path,
			groupId: params.parentSession.groupId,
			saveToHistory: params.defaultSaveToHistory,
			showThinking: params.defaultShowThinking,
		},
		{ generateId }
	);

	const initialTab: AITab = {
		...baseRecord.aiTabs[0],
		// Carry selections, never conversation IDs, bindings, logs or usage.
		customModel: parentTab?.customModel,
		customEffort: parentTab?.customEffort,
		cyberAccessProgram: parentTab?.cyberAccessProgram,
		...permissionModeFields(resolveTabPermissionMode(parentTab)),
	};

	const shellLogs = isLegacy
		? baseRecord.shellLogs
		: [{ ...baseRecord.shellLogs[0], text: 'Worktree Session Ready.' }];

	return {
		...baseRecord,
		isGitRepo: true,
		gitBranches: params.gitBranches,
		gitTags: params.gitTags,
		gitRefsCacheTime: params.gitRefsCacheTime,
		// New model: link to parent via parentSessionId
		// Legacy model: no parentSessionId (uses worktreeParentPath instead)
		parentSessionId: isLegacy ? undefined : params.parentSession.id,
		worktreeBranch: isLegacy ? undefined : params.branch || undefined,
		worktreeParentPath: params.worktreeParentPath,
		// Inherit SSH configuration from parent session
		sessionSshRemoteConfig,
		shellLogs,
		// Legacy: inherits inputMode directly from parent
		// New model: derives from toolType (already computed by buildNewAgentRecord)
		inputMode: isLegacy ? params.parentSession.inputMode : baseRecord.inputMode,
		aiTabs: [initialTab],
		customPath: params.parentSession.customPath,
		customArgs: params.parentSession.customArgs,
		customEnvVars: params.parentSession.customEnvVars
			? { ...params.parentSession.customEnvVars }
			: undefined,
		// Parked vars come along too, or the worktree agent silently loses the
		// switched-off entries the user is keeping for later.
		customEnvVarsDisabled: params.parentSession.customEnvVarsDisabled
			? { ...params.parentSession.customEnvVarsDisabled }
			: undefined,
		// Same provider, same environment, so the same gateway: a worktree agent
		// that went direct while its parent was proxied would be a silent change.
		gatewayUrl: params.parentSession.gatewayUrl,
		tokenProxyMode: params.parentSession.tokenProxyMode,
		tokenProxyRetrieval: params.parentSession.tokenProxyRetrieval,
		// And the same model source: a worktree agent on the provider's cloud
		// model while its parent runs on a local one would spend money the user
		// chose not to spend.
		runOn: params.parentSession.runOn,
		// And the same tier targets, for the same reason: a `low` task the parent
		// sends to a local model must not reach the cloud from its worktree.
		tierTargets: params.parentSession.tierTargets,
		// And the same background requests target: it is read with the gateway
		// and the proxy mode above, which the worktree agent already shares.
		backgroundRequests: params.parentSession.backgroundRequests,
		// And the same System One switch: an agent the user switched off must not
		// start asking, and spending, from a worktree of the same project.
		systemOneOptOut: params.parentSession.systemOneOptOut,
		customModel: params.parentSession.customModel,
		customEffort: params.parentSession.customEffort,
		// Travels with the model: a model without Daybreak needs the parent's
		// Standard, or config.toml's `daybreak = true` fails every turn.
		cyberAccessProgram: params.parentSession.cyberAccessProgram,
		// New model inherits these; legacy does not
		customContextWindow: isLegacy ? undefined : params.parentSession.customContextWindow,
		// Provenance travels WITH the value it describes (finding AD1). Copying
		// the number alone would demote a parent's deliberate budget to unknown
		// provenance in the worktree, so a provider report would override it there
		// while still being outranked in the parent - the same agent's gauge,
		// timeline and compaction threshold disagreeing across a worktree split.
		contextWindowSource: isLegacy ? undefined : params.parentSession.contextWindowSource,
		nudgeMessage: isLegacy ? undefined : params.parentSession.nudgeMessage,
		autoDrive: isLegacy ? undefined : params.parentSession.autoDrive,
		newSessionMessage: isLegacy ? undefined : params.parentSession.newSessionMessage,
		autoRunFolderPath: isLegacy ? undefined : params.parentSession.autoRunFolderPath,
	} as Session;
}

/**
 * Record that worktree agents were just added to the Left Bar, in the stats
 * `session_lifecycle` table. Call it once the agents are in the store, with the
 * agents that were added.
 *
 * Every other creation path (new agent, wizard, CLI, Symphony) records its row;
 * worktree agents never did, so the Usage Dashboard's "Agents Over Time" could
 * not see a worktree agent once it was deleted, and undercounted every day it
 * existed. A repeat row for one id is harmless: the timeline keeps one lifespan
 * per agent.
 */
export function recordWorktreeAgentsCreated(sessions: readonly Session[]): void {
	for (const session of sessions) {
		recordAgentCreated(session, { isWorktree: true, projectPath: session.cwd });
	}
}
