/**
 * resumableSession - read a past provider conversation back into the shape a
 * tab is built from.
 *
 * Two callers reopen a conversation that has no tab: `handleResumeSession`
 * (History, the sessions browser, starred sessions), which focuses the tab it
 * makes, and Quick Chat's router, which makes one in the background for a
 * message that belongs in a closed conversation. Both need the same transcript
 * read, the same synopsis-turn stripping, and the same name / starred / context
 * lookup, or a conversation reopened one way would differ from the same one
 * reopened the other. What they do with the result (which tab, focused or not)
 * stays with each caller.
 */

import { FALLBACK_CONTEXT_WINDOW } from '../../shared/agentConstants';
import { canonicalJson } from '../../shared/canonicalJson';
import {
	matchesNativeSessionBinding,
	type NativeSessionBinding,
} from '../../shared/maestro-lib/agents/providerSwap';
import { mergeHandoffRows } from '../../shared/handoffRows';
import { normalizeMessagePins, type MessagePin } from '../../shared/messagePins';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import { sessionOriginStoreFor } from '../../shared/sessionOriginStore';
import type { AITab, LogEntry, Session, ToolType, UsageStats } from '../types';
import { isSessionIdLabel } from '../utils/tabHelpers';
import {
	TRANSCRIPT_RESUME_READ_LIMIT,
	stripSynopsisTurns,
	transcriptMessagesToLogEntries,
	type TranscriptMessage,
} from '../utils/transcriptMessages';
import { logger } from '../utils/logger';
import { readHandoffRows } from './handoffRows';

export { matchesNativeSessionBinding } from '../../shared/maestro-lib/agents/providerSwap';

export interface LoadResumableSessionOptions {
	/** Maestro owner whose selected account/host the main process must resolve. */
	ownerAgentId?: string;
	/** Ownership retained by the selected history record, never inferred from its ID. */
	nativeSessionBinding?: NativeSessionBinding;
	/** The agent's provider. Decides which transcript store is read. */
	toolType: ToolType | undefined;
	/** Where the provider keeps this agent's conversations (see `resolveSessionProjectPath`). */
	projectRoot: string;
	/** The SSH remote the transcript lives on, when the agent is remote. */
	sshRemoteId?: string;
	agentSessionId: string;
	/** Retained display messages. Grok still requires a scoped native read. */
	providedMessages?: LogEntry[];
	/** A RECORDED display name (a history entry's pill, a starred label). */
	sessionName?: string;
	starred?: boolean;
	usageStats?: UsageStats;
}

/** Everything `createTab` needs to bring a conversation back. */
export interface ResumableSession {
	nativeSessionBinding?: NativeSessionBinding;
	origin?: 'user' | 'auto' | 'relay';
	messages: LogEntry[];
	/** Null when the conversation was never named, so the tab can still be auto-named. */
	name: string | null;
	starred: boolean;
	usageStats?: UsageStats;
	/** Pins saved on the conversation's origin record (empty when none). */
	pinnedMessages: MessagePin[];
}

/** Expected refusal: callers must preserve history and must not start a new conversation. */
export class SessionResumeRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SessionResumeRefusedError';
	}
}

function resumeSelectionFields(session: Session) {
	return {
		id: session.id,
		provider: session.toolType,
		cwd: session.cwd,
		projectRoot: session.projectRoot,
		remoteCwd: session.remoteCwd,
		sshRemoteId: session.sshRemoteId,
		ssh: session.sessionSshRemoteConfig,
		customPath: session.customPath,
		customArgs: session.customArgs,
		customEnvVars: session.customEnvVars,
	};
}

/** An in-memory selection fence, not an account identity. Never log or persist it. */
export function resumeSelectionKey(session: Session): string {
	return canonicalJson(resumeSelectionFields(session));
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
export function describeSelectionChange(previousKey: string, session: Session): string | null {
	if (previousKey === resumeSelectionKey(session)) return null;
	let previous: Record<string, unknown>;
	try {
		previous = JSON.parse(previousKey) as Record<string, unknown>;
	} catch {
		return 'settings';
	}
	const current = resumeSelectionFields(session);
	const changes = new Set<string>();
	for (const [field, label] of Object.entries(SELECTION_FIELD_LABELS)) {
		if (!sameValue(previous[field], current[field as keyof typeof current])) changes.add(label);
	}
	const before = (previous.customEnvVars ?? {}) as Record<string, unknown>;
	const after: Record<string, unknown> = current.customEnvVars ?? {};
	const changedVars = [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((name) => !sameValue(before[name], after[name]))
		.sort();
	const accountVar = getProviderProfileConfig(session.toolType)?.envVar;
	if (accountVar && changedVars.includes(accountVar)) changes.add(`account (${accountVar})`);
	const otherVars = changedVars.filter((name) => name !== accountVar);
	if (otherVars.length) changes.add(`environment (${otherVars.join(', ')})`);
	return changes.size ? [...changes].join(', ') : 'settings';
}

/**
 * Whether continuing a conversation must prove who owns its native session
 * (account, host, cwd), not only that its tab is still open. Grok always must;
 * any provider must once a binding has been observed for the conversation.
 *
 * An unscoped conversation follows its tab the way the composer does, even
 * after the agent's settings change: account rebalancing rewrites
 * `CLAUDE_CONFIG_DIR` between turns, and the next message still belongs there.
 */
export function requiresNativeOwnership(
	toolType: ToolType,
	binding: NativeSessionBinding | null | undefined
): boolean {
	return toolType === 'grok' || binding !== undefined;
}

/**
 * The ownership record an open tab can be held to, or undefined when it has none.
 *
 * Provider translation stamps the tab it moves with `unknown`: nobody observed
 * which account owns the new native session. Only Grok turns ever replace that
 * with a bound record, and `matchesNativeSessionBinding` never accepts an
 * unknown one, even against itself. So for any other provider the stamp would
 * refuse the tab for good. It proves nothing, and the tab is followed the way an
 * unscoped one is.
 *
 * For a LIVE tab only. An unknown record on a History entry still refuses.
 */
export function liveTabBinding(
	session: Pick<Session, 'toolType'>,
	tab: Pick<AITab, 'nativeSessionBinding'> | undefined
): NativeSessionBinding | undefined {
	const binding = tab?.nativeSessionBinding;
	return session.toolType !== 'grok' && binding?.state === 'unknown' ? undefined : binding;
}

/**
 * Load a conversation for resuming.
 *
 * @returns Null when it has no displayable messages (empty, aged out, or removed
 * from disk). Throws when the transcript cannot be read at all; the caller owns
 * how that is reported.
 */
export async function loadResumableSession(
	options: LoadResumableSessionOptions
): Promise<ResumableSession | null> {
	const { toolType, projectRoot, sshRemoteId, agentSessionId, providedMessages, sessionName } =
		options;
	const binding =
		options.nativeSessionBinding === undefined
			? undefined
			: structuredClone(options.nativeSessionBinding);
	if (
		binding !== undefined &&
		(binding?.state !== 'bound' ||
			!matchesNativeSessionBinding(binding, binding) ||
			binding.provider !== toolType ||
			binding.nativeSessionId !== agentSessionId)
	) {
		throw new SessionResumeRefusedError(
			'The selected history has unknown or mismatched ownership.'
		);
	}
	if (toolType === 'grok' && !options.ownerAgentId) {
		throw new SessionResumeRefusedError(
			'Select the owning Grok agent before reopening its history.'
		);
	}
	if (toolType === 'grok' && !binding) {
		throw new SessionResumeRefusedError(
			'Grok history ownership is unknown. Select a verified native history record first.'
		);
	}

	let messages: LogEntry[];
	let readWhole = false;
	if (toolType !== 'grok' && providedMessages && providedMessages.length > 0) {
		messages = providedMessages;
	} else {
		// Use projectRoot (not cwd) for consistent session storage access, and
		// pass sshRemoteId so SSH-remote sessions read from the correct host.
		const result = await window.maestro.agentSessions.read(
			toolType || 'claude-code',
			projectRoot,
			agentSessionId,
			{
				offset: 0,
				limit: TRANSCRIPT_RESUME_READ_LIMIT,
				// The tab keeps only text and images (transcriptMessagesToLogEntries).
				omitToolUse: true,
				...(options.ownerAgentId === undefined ? {} : { ownerAgentId: options.ownerAgentId }),
				...(toolType === 'grok' && binding
					? { nativeSessionBinding: structuredClone(binding) }
					: {}),
			},
			sshRemoteId
		);
		if (toolType === 'grok') {
			if (result.source?.provider !== 'grok' || result.source.status !== 'available') {
				throw new SessionResumeRefusedError(
					'Grok history is unavailable or incomplete. Retained history was kept.'
				);
			}
			if (!matchesNativeSessionBinding(binding, result.nativeSessionBinding)) {
				throw new SessionResumeRefusedError(
					'Grok history ownership could not be verified. Retained history was kept.'
				);
			}
		}

		// Strip the Auto Run synopsis turns, then convert. Shared with the
		// scroll-to-top backfill (issue #1407), which matches what it reads
		// against these entries to find where to splice older history in -
		// so both paths must build entries the same way.
		messages = transcriptMessagesToLogEntries(
			stripSynopsisTurns(result.messages as TranscriptMessage[])
		);
		readWhole = !result.hasMore;
	}

	if (messages.length === 0) return null;

	// Delegation pills and @mention answers are Maestro's own rows, so no provider transcript has
	// them. Rows older than a partial read wait for the scroll-to-top backfill to reach them.
	messages = mergeHandoffRows(messages, await readHandoffRows(agentSessionId), {
		since: readWhole ? undefined : messages[0].timestamp,
	});

	let isStarred = options.starred ?? false;
	// A caller's `sessionName` is a RECORDED display name (a history entry's
	// pill, a starred session's label), so an unnamed tab recorded its own id
	// fallback. Writing that back as `tab.name` would look identical while
	// permanently opting the tab out of auto-naming, so drop it and let the
	// tab stay genuinely unnamed.
	let name = sessionName && !isSessionIdLabel(sessionName, agentSessionId) ? sessionName : null;
	let storedContextUsage: number | undefined;
	let usageStats = options.usageStats;
	if (toolType === 'grok') {
		// Only the selected record's metadata is scoped by the validated binding.
		// The origins store is keyed by ID/project, so another account can own it.
		return {
			messages,
			name,
			starred: isStarred,
			usageStats,
			nativeSessionBinding: binding,
			pinnedMessages: [],
		};
	}

	let origin: ResumableSession['origin'];
	let pinnedMessages: MessagePin[] = [];
	try {
		// Claude and Codex origins share the legacy store; other providers use
		// the generic store. Supplied transcript/name/star fields must not skip provenance.
		const origins =
			toolType && sessionOriginStoreFor(toolType) === 'generic'
				? await window.maestro.agentSessions.getOrigins(toolType, projectRoot)
				: await window.maestro.claude.getSessionOrigins(projectRoot);
		const originData = origins[agentSessionId];
		origin = typeof originData === 'string' ? originData : originData?.origin;
		if (originData && typeof originData === 'object') {
			if (sessionName === undefined && originData.sessionName) name = originData.sessionName;
			if (options.starred === undefined && originData.starred !== undefined)
				isStarred = originData.starred;
			if ('contextUsage' in originData && typeof originData.contextUsage === 'number')
				storedContextUsage = originData.contextUsage;
			if ('pinnedMessages' in originData)
				pinnedMessages = normalizeMessagePins(originData.pinnedMessages);
		}
	} catch (error) {
		logger.warn('[handleResumeSession] Failed to lookup session metadata:', undefined, error);
	}

	// If we have stored contextUsage, set token values to reproduce that percentage
	// The context calculation is: (inputTokens + cacheRead + cacheCreation) / contextWindow * 100
	// So we set inputTokens = contextUsage * contextWindow / 100 to get the correct percentage
	// The window of an ACP agent has no default to reproduce it with: its next turn tells.
	if (storedContextUsage !== undefined && storedContextUsage > 0 && toolType !== 'acp') {
		const contextWindow = usageStats?.contextWindow || FALLBACK_CONTEXT_WINDOW;
		usageStats = {
			inputTokens: Math.round((storedContextUsage * contextWindow) / 100),
			outputTokens: usageStats?.outputTokens || 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: usageStats?.totalCostUsd || 0,
			contextWindow,
			reasoningTokens: usageStats?.reasoningTokens,
		};
	}

	return {
		messages,
		name,
		starred: isStarred,
		usageStats,
		origin,
		nativeSessionBinding: binding,
		pinnedMessages,
	};
}
