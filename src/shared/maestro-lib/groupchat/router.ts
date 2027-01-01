/**
 * @file groupchat/router.ts
 * @description The group chat engine: message routing for the Group Chat feature.
 *
 * Routes messages between:
 * - User -> Moderator
 * - Moderator -> Participants (via @mentions)
 * - Participants -> Moderator
 *
 * It also owns the round's progression. Nothing in here waits for a turn: a
 * surface reports each finished turn through `turnEnded`, and the engine decides
 * what comes next (route the moderator's text, mark a participant, start the
 * synthesis). The desktop reports from its process exit listener; the headless
 * runtime reports from the outcome of the turn it ran.
 *
 * Everything the engine reaches outside itself for is an input (`GroupChatEngineOptions`):
 * storage, the UI event sink, the agent directory, prompts, the power block, and
 * the turn clock. Per call, a `GroupChatLauncher` says how to start a turn.
 * No Electron, and nothing from `src/main`, `src/renderer`, or `src/cli`.
 */

import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { createIdleWatchdog, type IdleWatchdog } from '../control/idle-watchdog';
import {
	type GroupChatHistoryEntry,
	type GroupChatMessage as GroupChatRoomMessage,
	GROUP_CHAT_USER_NAME,
	MODERATOR_LIVE_OUTPUT_NAME,
	extractAllMentions,
	findAgentByGuidMention,
	findParticipantSourceAgent,
	findSessionForParticipantName,
	findUnmatchedMentions,
	findUniqueMentionMatch,
	getMentionNameForContext,
	isAgentGuid,
	normalizeMentionName,
	requiresIdleParticipants,
	splitAutoRunTarget,
	stripMarkdownFormatting,
} from '../../group-chat-types';
import { FALLBACK_CONTEXT_WINDOW, getContextWindowForAgent } from '../../agentConstants';
import { resolveGaugeTokenStats } from '../../contextOccupancy';
import { createKeyedWriteQueue } from '../../keyedWriteQueue';
import type { SteeringResultFrame } from '../../chatSteering';
import {
	GROUP_CHAT_STEER_BLOCKED_DETAILS,
	groupChatSteerResult,
	pickGroupChatSteerTarget,
	type GroupChatRunningTurns,
	type GroupChatSteerBlockedReason,
	type GroupChatSteerResult,
} from '../../groupChatSteering';
import { getClaudeTokenMode } from '../../claudeTokenMode';
import type { ToolType, UsageStats } from '../../types';
import { buildAgentArgs, applyAgentConfigOverrides, inheritedSpawnEnv } from '../launch/agent-args';
import { withEffortSupport } from '../launch/opencode-effort';
import { groupChatNativeTurn } from './spawn';
import { resolveAgentBinary } from '../launch/agent-binary';
import type { AgentConfig } from '../providers/definitions';
import { calculateContextTokens } from '../parsers/usage-aggregator';
import { logger, captureException } from '../host';
import { appendToLog, formatChatHistoryForPrompt, readLog, saveImage } from './log';
import {
	buildResumedModeratorTurnPrompt,
	buildResumedSynthesisTurnPrompt,
	formatDeltaHistory,
	scopeMessageForParticipant,
	stripUnusedAutoRunBoilerplate,
} from './prompt-context';
import { createGroupChatWorkflows } from './workflow/controller';
import type { WorkflowEditResult } from './workflow/actions';
import type { GroupChatWorkflowRun } from '../../group-chat-workflow-types';
import { createGroupChatModerators, type GroupChatProcessControl } from './moderator';
import { createGroupChatParticipants } from './participants';
import { createSessionRecovery, needsSessionRecovery } from './session-recovery';
import {
	GROUP_CHAT_PREFIX,
	REGEX_MODERATOR_SESSION_TIMESTAMP,
	parseModeratorSessionId,
	parseParticipantSessionId,
} from './session-ids';
import { extractFirstSentence, type GroupChatStore } from './storage';
import { GROUP_CHAT_MODERATOR_NAME, resolveGroupChatTurnKey } from './turn-metrics';
import type { GroupChatTurnMetrics } from './turn-metrics';
import { maskEnvVarValues } from '../../agentEnvironment';
import { mediaSubtype, parseBase64DataUrl } from '../../dataUrl';
import type {
	GroupChatAgentDirectory,
	GroupChatEventSink,
	GroupChatLauncher,
	GroupChatParticipant,
	GroupChatPromptId,
	GroupChatSessionInfo,
	GroupChatTurnEnd,
	GroupChatTurnRunner,
} from './types';

export type { GroupChatSessionInfo } from './types';

const LOG_CONTEXT = '[GroupChatRouter]';

/**
 * The binary a participant runs: its agent's own custom path when it has one,
 * else the provider's (`agent.path`, which already carries the provider override
 * or detection). The same order its tab spawn uses. Over SSH the agent's path
 * names a file on the remote, so it goes to `remoteCommand`, never `command`.
 */
async function participantBinary(
	agent: Pick<AgentConfig, 'path' | 'command'>,
	session: Pick<GroupChatSessionInfo, 'customPath' | 'sshRemoteConfig'> | undefined
): Promise<{ command: string; remoteCommand?: string }> {
	const providerCommand = agent.path || agent.command;
	const sshEnabled = !!session?.sshRemoteConfig?.enabled;
	const resolved = await resolveAgentBinary({
		sessionCustomPath: session?.customPath,
		sshEnabled,
		getDetectedPath: async () => providerCommand,
		onWarn: (message) => logger.warn(message, LOG_CONTEXT),
	});
	if (sshEnabled)
		return { command: providerCommand, ...(resolved ? { remoteCommand: resolved } : {}) };
	return { command: resolved ?? providerCommand };
}

type SshRemoteRef = { enabled?: boolean; workingDirOverride?: string } | null | undefined;

/**
 * Whether a resolved agent can run this turn. Local detection only speaks for
 * this machine: an agent that runs over SSH executes the remote's binary, so a
 * provider that is not installed locally must not block it (#1895).
 */
export function canSpawnGroupChatAgent<T extends { available: boolean }>(
	agent: T | null | undefined,
	sshRemoteConfig: SshRemoteRef
): agent is T {
	return !!agent && (agent.available || !!sshRemoteConfig?.enabled);
}

/**
 * The moderator's working directory. Locally it runs in the user's home. Over
 * SSH the local home names nothing on the remote, so it runs in the remote's
 * working directory override, or (empty string, no `cd`) the remote home (#1895).
 */
export function moderatorCwd(sshRemoteConfig: SshRemoteRef): string {
	if (sshRemoteConfig?.enabled) return sshRemoteConfig.workingDirOverride?.trim() || '';
	return os.homedir();
}

/**
 * Non-customizable protocol that connects moderator text to actual participant
 * processes. Keep this in the runtime prompt builder rather than the bundled
 * moderator prompt: users may have an older customized prompt, but routing still
 * depends on literal @mentions in every version.
 */
const MODERATOR_ROUTING_PROTOCOL = `## Required Routing Protocol

Participant work starts only when your response contains a literal \`@AgentName\` token matching a name in Current Participants. Describing a handoff in prose does not start an agent.

- If you want a participant to act now, include that participant's exact \`@AgentName\` and an actionable request in this response.
- Never claim that work was assigned, dispatched, addressed, or started unless the same response contains the matching \`@AgentName\`. Without it, zero participant processes start.
- When the user explicitly @mentions participants and asks them to work, relay an actionable request to each intended participant with its exact \`@AgentName\`. Do not merely acknowledge the assignments.
- If you are returning a final answer to the user, use no participant @mentions.

Before responding, verify that every participant you claim is working has a literal matching @mention in your response.`;

function isModeratorInactiveAutoAddRace(error: unknown, groupChatId: string): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.message ===
		`Moderator must be active before adding participants to group chat: ${groupChatId}`
	);
}

/**

 *
 * This is a silence budget, not a duration cap: it is restarted by every chunk
 * the participant emits (see `noteGroupChatActivity`). It used to be a plain
 * wall-clock timer armed at dispatch, which cannot tell a working agent from a
 * wedged one - a participant was declared dead at the ten-minute mark while its
 * transcript showed 19-41 events per minute straight through the cutoff, and the
 * room was told nothing had been implemented while the process went on to commit
 * four changes and start a push.
 *
 * It is also the value forwarded to maestro-p as `--max-wait`, which is itself an
 * idle budget - so the router's supervision and the wrapper's now agree in KIND
 * as well as in number. They did not before.
 */
const PARTICIPANT_RESPONSE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Absolute ceiling on one participant turn, regardless of how chatty it is
 * (30 minutes). A participant stuck in a tool loop emits output forever and can
 * never satisfy the idle budget, so silence alone cannot bound the run. Same
 * split, and the same value, as a cross-agent consult.
 */
export const PARTICIPANT_MAX_DURATION_MS = 30 * 60 * 1000;

/** How long the moderator may stay SILENT before it is treated as timed out (10 minutes). */
const MODERATOR_RESPONSE_TIMEOUT_MS = 10 * 60 * 1000;

/** Absolute ceiling on one moderator turn (30 minutes). See PARTICIPANT_MAX_DURATION_MS. */
const MODERATOR_MAX_DURATION_MS = 30 * 60 * 1000;

interface PendingExplicitParticipantHandoff {
	message: string;
	participantNames: string[];
	readOnly: boolean;
	savedImageFilenames?: string[];
	retryAttempted: boolean;
}

interface ModeratorRoutingRetry {
	previousResponse: string;
	participantNames: string[];
	savedImageFilenames?: string[];
}

/**
 * One line of the moderator's "Available Maestro Sessions" roster: the mention, the provider, and
 * where the agent sits in the org structure (its group, and whether it leads it), so the moderator
 * can pick the agent that owns the work rather than any agent with a matching name.
 */
export function formatAvailableSessionLine(
	session: Pick<GroupChatSessionInfo, 'toolType' | 'groupName' | 'isGroupLead'>,
	mentionName: string
): string {
	const details = [session.toolType];
	if (session.groupName) {
		details.push(
			session.isGroupLead ? `lead of group "${session.groupName}"` : `group "${session.groupName}"`
		);
	}
	return `- @${mentionName} (${details.join(', ')})`;
}

/**
 * Extracts @mentions from text that match known participants.
 * Supports hyphenated names matching participants with spaces.
 * Handles markdown-formatted mentions (e.g. **@name**, _@name_).
 *
 * @param text - The text to search for mentions
 * @param participants - List of valid participants
 * @returns Array of participant names that were mentioned (using original names, not hyphenated)
 */
export function extractMentions(
	text: string,
	participants: GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[] = []
): string[] {
	const mentions: string[] = [];
	for (const mentionedName of extractAllMentions(text, mentionableNames(participants, sessions))) {
		const matchingParticipant = findParticipantForMention(mentionedName, participants, sessions);
		if (matchingParticipant && !mentions.includes(matchingParticipant.name)) {
			mentions.push(matchingParticipant.name);
		}
	}
	return mentions;
}

// Re-exported for existing importers; the conservative rule lives in shared so
// the router and the chain of thought export reach the same answer.
export { findSessionForParticipantName };

/**
 * The participant a mention addresses: by the source agent's full GUID
 * (`@8dac9050-...`), by the participant's name, or by the CURRENT name of the
 * agent a participant was added from (so `@New-Name` still reaches a
 * participant that joined before its agent was renamed).
 */
export function findParticipantForMention(
	mentionedName: string,
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[] = []
): GroupChatParticipant | undefined {
	const cleaned = stripMarkdownFormatting(mentionedName);
	if (isAgentGuid(cleaned)) {
		const lower = cleaned.toLowerCase();
		return participants.find((p) => p.sourceSessionId?.toLowerCase() === lower);
	}
	const byName = findUniqueMentionMatch(mentionedName, participants, (p) => p.name);
	if (byName) return byName;
	const linked = sessions.filter((s) => participants.some((p) => p.sourceSessionId === s.id));
	const session = findUniqueMentionMatch(mentionedName, linked, (s) => s.name);
	return session ? participants.find((p) => p.sourceSessionId === session.id) : undefined;
}

/**
 * Resolve a moderator/user @mention to the session that should be auto-added.
 *
 * A full agent GUID (`@8dac9050-...`) names its agent directly. Otherwise the
 * mention resolves against existing participants AND available (non-terminal)
 * sessions together so a weak (safe-folded) participant match can't shadow a
 * stronger (exact/legacy) session match, e.g. an existing "Review Bot [Linux]"
 * participant must not block auto-adding a mentioned "Review Bot (Linux)"
 * session. Returns the session to add, or undefined when the mention is already
 * an existing participant (by name or by its linked agent) or resolves
 * ambiguously (a tie refuses to route).
 */
function resolveSessionToAutoAdd(
	mentionedName: string,
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[]
): GroupChatSessionInfo | undefined {
	const addable = sessions.filter((s) => s.toolType !== 'terminal');
	const linkedIds = new Set(participants.map((p) => p.sourceSessionId).filter(Boolean));
	const byGuid = findAgentByGuidMention(mentionedName, addable);
	if (byGuid) return linkedIds.has(byGuid.id) ? undefined : byGuid;

	type Candidate = { name: string; session: GroupChatSessionInfo | null };
	const candidates: Candidate[] = [
		...participants.map((p): Candidate => ({ name: p.name, session: null })),
		// An agent already in the chat under its old name counts as that participant.
		...addable.map((s): Candidate => ({ name: s.name, session: linkedIds.has(s.id) ? null : s })),
	];
	const best = findUniqueMentionMatch(mentionedName, candidates, (c) => c.name);
	return best?.session ?? undefined;
}

/**
 * Every name a mention in this chat may resolve to: its participants and the
 * agents that could be auto-added, by name and by GUID. Terminal agents are
 * left out, as in `resolveSessionToAutoAdd`.
 */
function mentionableNames(
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[]
): string[] {
	const addable = sessions.filter((s) => s.toolType !== 'terminal');
	return [
		...participants.map((p) => p.name),
		...addable.map((s) => s.name),
		// A full GUID is a valid mention too (`@8dac9050-...`).
		...addable.map((s) => s.id),
	];
}

// Re-exported for existing callers; the parser lives in shared so the CLI/web
// start path mentions agents exactly the way this router reads them.
export { extractAllMentions };

/**
 * Extracts !autorun directives from moderator output.
 * Matches `!autorun @AgentName` patterns.
 *
 * @param text - The moderator's message text
 * @returns Object with autorun participant names and cleaned message text
 */
export interface AutoRunDirective {
	participantName: string;
	/** Specific filename to run, if specified (e.g. `!autorun @Agent:plan.md`). When present,
	 *  only that document is executed instead of all docs in the folder. */
	filename?: string;
}

export function extractAutoRunDirectives(
	text: string,
	knownNames?: readonly string[]
): {
	autoRunDirectives: AutoRunDirective[];
	/** @deprecated use autoRunDirectives */
	autoRunParticipants: string[];
	cleanedText: string;
} {
	const autoRunDirectives: AutoRunDirective[] = [];
	// Matches: !autorun @AgentName  OR  !autorun @AgentName:filename.md
	// The target is captured whole, colons included, and split by
	// splitAutoRunTarget: an agent name may itself hold a colon
	// (`@Tome:-RSSidian:plan.md`), so known names decide where the file starts.
	const autoRunPattern = /!autorun\s+@([^\s@,;!?'"<>]+)/g;
	let match;

	while ((match = autoRunPattern.exec(text)) !== null) {
		// splitAutoRunTarget trims unmatched trailing closers from the file, so
		// "(!autorun @Agent:plan.md)" yields "plan.md" not "plan.md)" while
		// balanced brackets in names like "Phase-01-(Setup).md" are preserved.
		const target = splitAutoRunTarget(match[1], knownNames);
		if (!target) continue;
		const { name: participantName, filename } = target;
		if (!autoRunDirectives.some((d) => d.participantName === participantName)) {
			autoRunDirectives.push({ participantName, filename });
		}
	}

	// Remove !autorun lines from the message for display
	const cleanedText = text
		.replace(/^.*!autorun\s+@[^\s@,;!?'"<>]+.*$/gm, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

	return {
		autoRunDirectives,
		autoRunParticipants: autoRunDirectives.map((d) => d.participantName),
		cleanedText,
	};
}

/**
 * Whether a delegation to this agent has to wait because the agent is already
 * working somewhere else.
 *
 * A group chat participant runs as its own process in the AGENT'S working
 * directory, so delegating to an agent the user is talking to directly puts two
 * writers in one repo. `requireIdleParticipants` (on by default) trades a
 * delayed turn for that collision; turning it off is the deliberate override.
 *
 * An agent with no matching Maestro agent can't be probed and is never blocked -
 * "unknown" must not read as "busy", or a participant whose agent was renamed
 * would become permanently unreachable.
 */
function isDelegationBlockedByBusyAgent(
	chat: { requireIdleParticipants?: boolean },
	matchingSession: GroupChatSessionInfo | undefined
): boolean {
	if (!requiresIdleParticipants(chat)) return false;
	return matchingSession?.isBusy === true;
}

/** How often a queued delegation re-checks whether its agent has gone idle. */
const QUEUED_DELEGATION_POLL_MS = 5 * 1000;

/**
 * How long a queued delegation waits for its agent before giving up. Long
 * enough to outlast an ordinary turn the user is having with that agent, short
 * enough that a room can't sit on 'agent-working' forever behind an agent that
 * is wedged.
 */
const QUEUED_DELEGATION_MAX_WAIT_MS = 15 * 60 * 1000;

/** The part of a runner a timeout needs: it only ever stops a turn. */
type TurnStopper = Pick<GroupChatTurnRunner, 'stop'>;

/**
 * True when routing a participant's response failed only because the group chat
 * no longer exists.
 *
 * Participants keep running after the user deletes their group chat, so the exit
 * that fires minutes later routes into a chat `loadGroupChat` can no longer
 * find. That is an expected outcome of a normal user action rather than a defect
 * worth reporting (MAESTRO-M4). Any other routing failure still reaches Sentry.
 */
export function isDeletedGroupChatFailure(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? '');
	return /^Group chat not found: /i.test(message);
}

/**
 * True when routing a participant's response failed only because the user
 * removed that participant while it was still working.
 *
 * `removeParticipant` kills the participant's process and drops it from the
 * chat; it is the only code path that removes a participant once added, and
 * `addParticipant` persists before anything is spawned. So the exit that the
 * kill produces routes into a chat that no longer lists the participant, and
 * `routeAgentResponse` throws `Participant '<name>' not found in group chat`.
 * The listener already recovers (participant marked done), and the fallback
 * path retried the same routing, so each removal produced two Sentry events
 * (MAESTRO-WJ).
 */
export function isRemovedParticipantFailure(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? '');
	return /^Participant '.*' not found in group chat$/i.test(message);
}

/** Routing failures caused by a user deleting the chat or removing the participant. */
function isExpectedRoutingFailure(error: unknown): boolean {
	return isDeletedGroupChatFailure(error) || isRemovedParticipantFailure(error);
}

/** What the engine is built over. */
export interface GroupChatEngineOptions {
	/** Chat storage. Only the functions the engine calls are required. */
	store: Pick<
		GroupChatStore,
		| 'loadGroupChat'
		| 'updateGroupChat'
		| 'updateParticipant'
		| 'addParticipantToChat'
		| 'removeParticipantFromChatWithResult'
		| 'getParticipant'
		| 'addGroupChatHistoryEntry'
		| 'getGroupChatDir'
		| 'loadWorkflowRun'
		| 'saveWorkflowRun'
		| 'writeWorkflowArtifact'
		| 'clearWorkflowArtifacts'
	> &
		Partial<Pick<GroupChatStore, 'loadGroupChatConsistent'>>;
	/** Where UI updates go. Called synchronously and may drop an update the host does not render. */
	events: GroupChatEventSink;
	/** Agents, their settings, and the host's SSH setup. */
	agents: GroupChatAgentDirectory;
	/** The prompt templates a round reads. Throws for an id that does not load. */
	prompts: { get(id: GroupChatPromptId): string };
	/** The sleep-block a running round holds. A host with no sleep blocker passes no-ops. */
	power: { block(reason: string): void; unblock(reason: string): void };
	/** The per-turn clock and usage ledger. The desktop and the runtime each build their own. */
	metrics: GroupChatTurnMetrics;
	/** Id for a new participant record. Defaults to a random UUID. */
	newId?: () => string;
	/**
	 * The Maestro system prompt each turn carries. Optional: a host that cannot
	 * build one passes none, and its turns start without it.
	 */
	systemPrompts?: {
		/**
		 * A participant: the full prompt of the Maestro agent it stands for, or
		 * just the enabled plugin sections when no stored agent matches.
		 */
		forParticipant(session: GroupChatSessionInfo | undefined): Promise<string | undefined>;
		/**
		 * The moderator and synthesis turns. No Maestro agent stands behind the
		 * moderator, so it carries only the enabled plugin sections (its role
		 * prompt is in the turn's own prompt).
		 */
		forModerator(input: { isSsh: boolean }): string | undefined;
	};
}

/**
 * A steered message a turn has, until the turn says what it did with it. At
 * module scope because the engine's inferred return type reaches it (through
 * `steeringVerdict` and `unsettledSteersOnExit`), and declaration emit cannot
 * name a type declared inside the function.
 */
interface SteeredMessage {
	groupChatId: string;
	text: string;
	readOnly: boolean;
}

export interface AddParticipantByAgentIdResult {
	participant: GroupChatParticipant;
	/** True when the agent was already a participant; nothing changed. */
	alreadyMember: boolean;
}

/**
 * Creates one group chat engine. Everything that used to be module state in the
 * desktop's router (pending participants, watchdogs, the moderator registry,
 * the delegation queue) is instance state here, so a test or a second host gets
 * its own.
 */
export function createGroupChatEngine(options: GroupChatEngineOptions) {
	const { store, events, agents, prompts, power, metrics, systemPrompts } = options;
	const { loadGroupChat, updateParticipant, addGroupChatHistoryEntry, getGroupChatDir } = store;
	const loadGroupChatForLaunch = (id: string) =>
		store.loadGroupChatConsistent ? store.loadGroupChatConsistent(id) : loadGroupChat(id);

	const moderators = createGroupChatModerators({ store, prompts, power });
	const {
		getModeratorSessionId,
		isModeratorActive,
		getModeratorSystemPrompt,
		getModeratorSynthesisPrompt,
	} = moderators;
	const participantRegistry = createGroupChatParticipants({
		store,
		prompts,
		isModeratorActive,
		newId: options.newId,
	});
	const {
		addParticipant,
		setActiveParticipantSession,
		clearActiveParticipantSession,
		getParticipantSessionId,
		wasParticipantRecentlyRemoved,
	} = participantRegistry;
	const recovery = createSessionRecovery({ store });
	// Staged workflows: a plan the user approves, run one stage per round. Every
	// routing step below asks it first, so a desktop and a headless host run alike.
	const workflows = createGroupChatWorkflows({
		store,
		prompts,
		announce: (groupChatId, logPath, content) => announceToChat(groupChatId, logPath, content),
		postModeratorMessage: async (groupChatId, logPath, content) => {
			await appendToLog(logPath, 'moderator', content);
			events.message(groupChatId, {
				timestamp: new Date().toISOString(),
				from: 'moderator',
				content,
			});
		},
		recordHistory: recordGroupChatHistory,
		runChanged: (groupChatId, run) => events.workflowRun?.(groupChatId, run),
		newRunId: options.newId ?? randomUUID,
	});
	// Keep provider lookups and card updates ordered, including across replacement turns.
	const usageUpdates = createKeyedWriteQueue();

	/**
	 * The moderator turn that is running for each chat, by its FULL process id and the
	 * runner that started it. The registry's `getModeratorSessionId` returns the per-chat
	 * PREFIX every turn appends a timestamp to, and a runner stops exact ids only, so
	 * stopping a moderator by the prefix kills nothing. This is what Stop kills.
	 */
	const runningModeratorTurns = new Map<string, { processId: string; runner: TurnStopper }>();

	/**
	 * Moderator turns that were stopped on purpose. The process exits and is reported
	 * like any other; its output is nobody's answer, so the report is dropped rather
	 * than routed (a stopped turn would otherwise dispatch participants after Stop).
	 */
	const stoppedModeratorTurns = new Set<string>();

	/**
	 * Tracks pending participant responses for each group chat.
	 * When all pending participants have responded, we spawn a moderator synthesis round.
	 * Maps groupChatId -> Set<participantName>
	 */
	const pendingParticipantResponses = new Map<string, Set<string>>();

	/**
	 * Tracks exact moderator processIds that are synthesis rounds so a failed,
	 * stopped, or timed-out synthesis can never misclassify the next user turn.
	 */
	const synthesisProcessIds = new Set<string>();

	/**
	 * Per-chat log index watermarks for resumed moderator and participant sessions.
	 * Tracks how many chat log entries the active provider session has actually
	 * consumed so follow-up turns send only unseen deltas instead of re-sending
	 * full history. Provisional watermarks are held per processId until the turn
	 * completes with confirmed output so crashed/stopped/failed turns never skip
	 * unseen messages.
	 */
	const moderatorLogWatermarks = new Map<string, number>();
	const participantLogWatermarks = new Map<string, number>();
	const pendingModeratorWatermarks = new Map<string, number>();
	const pendingParticipantWatermarks = new Map<string, number>();

	/**
	 * Moderator turn replay descriptors keyed by exact processId so a resumed turn
	 * that hits `session_not_found` replays its own request (never a newer turn's).
	 */
	const moderatorTurnReplays = new Map<
		string,
		| {
				kind: 'user';
				message: string;
				readOnly: boolean;
				savedImageFilenames?: string[];
				routingRetry?: ModeratorRoutingRetry;
		  }
		| {
				kind: 'synthesis';
				workflowCorrection?: string;
				savedImageFilenames?: string[];
		  }
	>();

	/**
	 * Saved image filenames from the most recent user turn in each chat so a
	 * synthesis recovery turn that spawns a fresh moderator retains image paths.
	 */
	const lastUserSavedImageFilenames = new Map<string, string[]>();

	/**
	 * Tracks the exact synthesis prompt template already sent to a resumed moderator
	 * session (`${groupChatId}:${providerSessionId}`) so customized synthesis prompts
	 * are always delivered on the first synthesis (and again if edited).
	 */
	const moderatorSynthesisPromptSent = new Map<string, string>();
	const pendingSynthesisPromptKey = new Map<string, { key: string; template: string }>();

	/**
	 * Chats currently inside a participant fan-out, mapped to the owning round
	 * generation so a cancelled fan-out's cleanup can never clear a replacement
	 * round's ownership or delete a replacement round's pending participants.
	 */
	const activeFanouts = new Map<string, number>();

	/**
	 * Monotonic per-chat round generation incremented synchronously on Stop All
	 * (`clearPendingParticipants`), plus per-chat pending owner and per-participant
	 * turn generation / stopped process tracking.
	 */
	const roundGeneration = new Map<string, number>();
	const pendingRoundGen = new Map<string, number>();
	const participantTurnRoundGen = new Map<string, number>();
	const stoppedParticipantTurns = new Set<string>();

	/**
	 * Monotonic timestamp allocator for process IDs so two turns spawned in the
	 * same millisecond (for example stop + immediate replacement in tests or fast
	 * retries) always receive distinct process IDs while preserving parser format.
	 */
	let lastProcessTimestamp = 0;
	function nextProcessTimestamp(): number {
		lastProcessTimestamp = Math.max(Date.now(), lastProcessTimestamp + 1);
		return lastProcessTimestamp;
	}

	/**
	 * Monotonic generation per chat for moderator session resets, moderator launch
	 * cancellation (bumped synchronously in killModerator without cancelling active
	 * participants), and the generation captured when each moderator process launched.
	 */
	const moderatorSessionGeneration = new Map<string, number>();
	const moderatorLaunchGeneration = new Map<string, number>();
	const moderatorTurnGeneration = new Map<string, number>();
	/**
	 * In-flight moderator launches (routing or synthesis), including those still
	 * awaiting metadata load, agent resolution, or runner.start(). Used so an
	 * aborted launch or invalidated exit only settles the room to idle when no
	 * replacement launch or running turn already owns it.
	 */
	interface ModeratorLaunchOwner {
		roundGen: number;
		modGen: number;
		modLaunchGen: number;
	}
	const activeModeratorLaunches = new Map<string, Map<symbol, ModeratorLaunchOwner>>();

	function beginModeratorLaunch(groupChatId: string, gens?: ModeratorLaunchOwner): symbol {
		const token = Symbol('moderator-launch');
		let tokens = activeModeratorLaunches.get(groupChatId);
		if (!tokens) {
			tokens = new Map();
			activeModeratorLaunches.set(groupChatId, tokens);
		}
		tokens.set(
			token,
			gens ?? {
				roundGen: roundGeneration.get(groupChatId) ?? 0,
				modGen: moderatorSessionGeneration.get(groupChatId) ?? 0,
				modLaunchGen: moderatorLaunchGeneration.get(groupChatId) ?? 0,
			}
		);
		return token;
	}

	function endModeratorLaunch(groupChatId: string, token: symbol): void {
		const tokens = activeModeratorLaunches.get(groupChatId);
		if (!tokens) return;
		tokens.delete(token);
		if (tokens.size === 0) activeModeratorLaunches.delete(groupChatId);
	}

	function hasOtherModeratorOwner(groupChatId: string, excludingToken?: symbol): boolean {
		if (runningModeratorTurns.has(groupChatId)) return true;
		const tokens = activeModeratorLaunches.get(groupChatId);
		if (!tokens) return false;
		const curRoundGen = roundGeneration.get(groupChatId) ?? 0;
		const curModGen = moderatorSessionGeneration.get(groupChatId) ?? 0;
		const curModLaunchGen = moderatorLaunchGeneration.get(groupChatId) ?? 0;
		for (const [token, owner] of tokens) {
			if (token === excludingToken) continue;
			// Ignore launch tokens already invalidated by Stop All or a moderator config edit.
			if (
				owner.roundGen === curRoundGen &&
				owner.modGen === curModGen &&
				owner.modLaunchGen === curModLaunchGen
			) {
				return true;
			}
		}
		return false;
	}

	function settleRoomIfUnowned(groupChatId: string, excludingToken?: symbol): void {
		if (hasOtherModeratorOwner(groupChatId, excludingToken)) return;
		if (
			(pendingParticipantResponses.get(groupChatId)?.size ?? 0) > 0 ||
			activeFanouts.has(groupChatId)
		) {
			return;
		}
		settleGroupChatToIdle(groupChatId);
	}

	/** Wakeup listeners for delegations waiting on a busy agent (replaces 5s dead-wait polling). */
	const delegationWaiterWakeups = new Set<() => void>();

	function notifyAgentIdle(): void {
		for (const wake of [...delegationWaiterWakeups]) {
			wake();
		}
	}

	function bumpRoundGeneration(groupChatId: string): void {
		roundGeneration.set(groupChatId, (roundGeneration.get(groupChatId) ?? 0) + 1);
	}

	function resetModeratorSessionState(groupChatId: string): void {
		moderatorLogWatermarks.delete(groupChatId);
		const prefix = `${groupChatId}:`;
		for (const key of [...moderatorSynthesisPromptSent.keys()]) {
			if (key.startsWith(prefix)) moderatorSynthesisPromptSent.delete(key);
		}
		moderatorSessionGeneration.set(
			groupChatId,
			(moderatorSessionGeneration.get(groupChatId) ?? 0) + 1
		);
		moderatorLaunchGeneration.set(
			groupChatId,
			(moderatorLaunchGeneration.get(groupChatId) ?? 0) + 1
		);
	}

	function resetParticipantWatermark(groupChatId: string, participantName: string): void {
		participantLogWatermarks.delete(`${groupChatId}:${participantName}`);
	}

	/**
	 * Writes a group chat history entry and emits it to the renderer. Centralizes the
	 * add + emit + failure-handling pattern shared by the moderator, participant, and
	 * error history-record sites. History logging is best-effort: a failure here is
	 * reported but never thrown, so it can't break the message flow.
	 *
	 * The entry also closes out the turn's measurement here rather than at each
	 * call site: this is the one place every finished turn passes through, and the
	 * duration and token totals a chat reports are only as complete as the entries
	 * that carry them. Values already on the entry win, so a caller that measured
	 * something itself is never overwritten.
	 */
	async function recordGroupChatHistory(
		groupChatId: string,
		entry: Omit<GroupChatHistoryEntry, 'id'>
	): Promise<void> {
		try {
			const measured = metrics.finish(groupChatId, entry.participantName);
			const historyEntry = await addGroupChatHistoryEntry(groupChatId, {
				...measured,
				...entry,
			});
			events.historyEntry(groupChatId, historyEntry);
			logger.debug(
				`[GroupChatRouter] Added ${entry.type} history entry for ${entry.participantName}: ${entry.summary.substring(0, 50)}...`
			);
		} catch (error) {
			logger.error(`Failed to add history entry for ${entry.participantName}`, LOG_CONTEXT, {
				error,
				groupChatId,
			});
			captureException(error, {
				operation: 'groupChat:addHistory',
				participantName: entry.participantName,
				groupChatId,
			});
			// Don't throw - history logging failure shouldn't break the message flow
		}
	}

	/**
 * Tracks which participants in each group chat were triggered via !autorun directives.
 * Used to gate emitAutoRunBatchComplete so it only fires for autorun participants,

 * Maps groupChatId -> Set<participantName>
 */
	const autoRunParticipantTracker = new Map<string, Set<string>>();

	/**
	 * Tracks per-participant silence budgets.
	 * Maps `${groupChatId}:${participantName}` -> IdleWatchdog
	 * Fires if a participant goes quiet for too long (hung process, lost IPC, etc.)
	 */
	const participantTimeouts = new Map<string, IdleWatchdog>();

	/**
	 * Tracks per-group-chat moderator silence budgets.
	 * Maps groupChatId -> IdleWatchdog
	 * Fires if the moderator process goes quiet and never exits (hang, API stall, etc.)
	 */
	const moderatorTimeouts = new Map<string, IdleWatchdog>();

	/**
	 * Records proof of life for whichever moderator or participant owns `sessionId`,
	 * restarting its silence budget.
	 *
	 * Called by whichever surface already sees every chunk a group chat process emits
	 * (the desktop's liveness listener, a runtime runner on each parsed event) and can
	 * resolve a session id back to a room. Routing liveness through it rather than attaching listeners
	 * here keeps the runner a start/stop interface: the engine never needed to
	 * observe output, and widening it to an EventEmitter for this would put a second
	 * output path beside the buffering one.
	 *
	 * Unknown or non-group-chat session ids are ignored, so the caller can hand over
	 * every chunk it sees without pre-filtering.
	 */
	function noteGroupChatActivity(sessionId: string): void {
		const key = resolveGroupChatTurnKey(sessionId);
		if (!key) return;
		if (key.participantName === GROUP_CHAT_MODERATOR_NAME) {
			moderatorTimeouts.get(key.groupChatId)?.touch();
			return;
		}
		participantTimeouts
			.get(getParticipantTimeoutKey(key.groupChatId, key.participantName))
			?.touch();
	}

	/**
	 * Puts a room back to rest: clears the running state and releases its power
	 * block. These two always belong together - a room left non-idle is reported as
	 * a running chat by `collectActiveOperations` (so quitting warns about work that
	 * finished, and Quit When Idle never fires again), and a leaked power block
	 * keeps the machine awake for the same phantom.
	 *
	 * Every path that decides the room is done goes through here, so no idle
	 * transition can fix half the bug by emitting the state change and leaving the
	 * block held.
	 */
	function settleGroupChatToIdle(groupChatId: string): void {
		events.stateChange(groupChatId, 'idle');
		power.unblock(`groupchat:${groupChatId}`);
	}

	/** Emit a transient system message to the UI without writing to the chat log. */
	function emitSystemMessage(groupChatId: string, content: string): void {
		events.message(groupChatId, {
			timestamp: new Date().toISOString(),
			from: 'system',
			content,
		});
	}

	/**
	 * Registers a silence budget for the moderator.
	 * If the moderator goes quiet for MODERATOR_RESPONSE_TIMEOUT_MS (or runs past
	 * MODERATOR_MAX_DURATION_MS while still talking), its process is killed and the
	 * state is force-reset to idle so the chat doesn't hang forever.
	 */
	function setModeratorResponseTimeout(
		groupChatId: string,
		runner?: TurnStopper,
		sessionId?: string
	): void {
		clearModeratorResponseTimeout(groupChatId);

		const giveUp = (reason: string, budgetMs: number): void => {
			moderatorTimeouts.delete(groupChatId);
			console.warn(
				`[GroupChat:Debug] Moderator ${reason} after ${budgetMs / 1000}s for ${groupChatId} - killing and resetting to idle`
			);
			logger.warn('[GroupChat] Moderator timed out - resetting to idle', LOG_CONTEXT, {
				groupChatId,
				reason,
				timeoutMs: budgetMs,
			});

			// Kill before reporting. A timeout that only changes Maestro's state
			// leaves the process running with write access: the room is told the turn
			// failed while the agent it gave up on keeps editing files, committing,
			// and pushing. Reporting a failure and leaving the cause running is worse
			// than either outcome alone.
			// The FULL spawned session id, not `getModeratorSessionId`, which returns the
			// per-chat PREFIX (`group-chat-<id>-moderator`) that every turn appends a
			// timestamp to. ProcessManager.kill looks its map up by exact key, so the
			// prefix silently kills nothing and the timeout goes back to being a report
			// with no teeth.
			// Mark the timed-out process stopped BEFORE killing so its delayed exit can
			// never route abandoned output, clear a replacement turn's watchdog, or trigger
			// session recovery against a newer turn.
			if (sessionId) {
				stoppedModeratorTurns.add(sessionId);
				synthesisProcessIds.delete(sessionId);
				moderatorTurnReplays.delete(sessionId);
				pendingModeratorWatermarks.delete(sessionId);
				pendingSynthesisPromptKey.delete(sessionId);
			}
			killTimedOutSession(sessionId, runner, 'moderator');
			if (!sessionId || runningModeratorTurns.get(groupChatId)?.processId === sessionId) {
				runningModeratorTurns.delete(groupChatId);
			}

			emitSystemMessage(
				groupChatId,
				`⚠️ Moderator ${reason} after ${budgetMs / 60000} minutes and was stopped. Resetting to idle. You can send another message to retry.`
			);
			settleGroupChatToIdle(groupChatId);
		};

		moderatorTimeouts.set(
			groupChatId,
			createIdleWatchdog({
				idleMs: MODERATOR_RESPONSE_TIMEOUT_MS,
				maxMs: MODERATOR_MAX_DURATION_MS,
				onIdle: () => giveUp('went silent', MODERATOR_RESPONSE_TIMEOUT_MS),
				onMax: () => giveUp('exceeded the single-turn limit', MODERATOR_MAX_DURATION_MS),
			})
		);
	}

	/**
	 * Cancels the moderator response timeout (called when the moderator process exits).
	 */
	function clearModeratorResponseTimeout(groupChatId: string): void {
		const watchdog = moderatorTimeouts.get(groupChatId);
		if (watchdog) {
			watchdog.disarm();
			moderatorTimeouts.delete(groupChatId);
		}
	}

	/**
	 * Kills the process behind a turn we have just given up on.
	 *
	 * Best-effort by design: the session may already be gone (that is the ordinary
	 * case for a genuinely dead process), and a kill that throws must not stop the
	 * room from settling back to idle - a timeout whose cleanup half-ran is how a
	 * chat ends up permanently stuck on 'agent-working'.
	 */
	function killTimedOutSession(
		sessionId: string | undefined,
		runner: TurnStopper | undefined,
		label: string
	): void {
		if (!sessionId || !runner) return;
		try {
			runner.stop(sessionId);
		} catch (err) {
			logger.warn(`[GroupChat] Failed to kill timed-out ${label} process`, LOG_CONTEXT, {
				sessionId,
				error: err,
			});
		}
	}

	function getParticipantTimeoutKey(groupChatId: string, participantName: string): string {
		return `${groupChatId}:${participantName}`;
	}

	/**
	 * Registers a silence budget for a participant.
	 * If the participant goes quiet for PARTICIPANT_RESPONSE_TIMEOUT_MS (or runs past
	 * PARTICIPANT_MAX_DURATION_MS while still talking), its process is killed and it is
	 * force-marked as responded so synthesis can proceed and the chat doesn't hang forever.
	 */
	function setParticipantResponseTimeout(
		groupChatId: string,
		participantName: string,
		launcher: GroupChatLauncher | undefined
	): void {
		const key = getParticipantTimeoutKey(groupChatId, participantName);
		// Clear any existing budget for this participant
		participantTimeouts.get(key)?.disarm();

		const giveUp = async (reason: string, budgetMs: number): Promise<void> => {
			participantTimeouts.delete(key);
			const myRoundGen = roundGeneration.get(groupChatId) ?? 0;
			const pending = pendingParticipantResponses.get(groupChatId);
			if (!pending?.has(participantName)) return; // Already responded

			console.warn(
				`[GroupChat:Debug] Participant ${participantName} ${reason} after ${budgetMs / 1000}s - killing and force-completing`
			);

			// Kill before reporting - see killTimedOutSession. An Auto Run participant
			// has no group-chat process of its own (the renderer drives the batch under
			// the agent's own session), so there is nothing to kill and nothing is: we
			// must never take down the user's actual agent to settle a room.
			const timedOutProcessId = getParticipantSessionId(groupChatId, participantName);
			if (timedOutProcessId) {
				stoppedParticipantTurns.add(timedOutProcessId);
				pendingParticipantWatermarks.delete(timedOutProcessId);
				participantTurnRoundGen.delete(timedOutProcessId);
				// Clear active session synchronously so steering never sees a dead process.
				clearActiveParticipantSession(groupChatId, participantName);
			}
			killTimedOutSession(timedOutProcessId, launcher?.runner, `participant ${participantName}`);

			emitSystemMessage(
				groupChatId,
				`⚠️ @${participantName} ${reason} after ${budgetMs / 60000} minutes and was stopped.`
			);

			// Log a timeout response so the moderator knows what happened
			try {
				const chat = await loadGroupChat(groupChatId);
				if (chat) {
					await appendToLog(
						chat.logPath,
						participantName,
						`[Stopped - ${reason} after ${budgetMs / 60000} minutes]`
					);
				}
			} catch (err) {
				// Non-critical - synthesize anyway, but log and report so we can diagnose
				logger.error('Failed to log timeout response', LOG_CONTEXT, {
					groupChatId,
					participantName,
					error: err,
				});
				captureException(err, {
					operation: 'groupChat:logTimeoutResponse',
					groupChatId,
					participantName,
				});
			}

			// Re-verify round ownership after async log write so a Stop All + replacement
			// round cannot be corrupted by this old timeout's cleanup.
			if ((roundGeneration.get(groupChatId) ?? 0) !== myRoundGen) return;

			// Reset participant state and force-complete the batch so the AUTO badge
			// and progress bar clear immediately - the batch loop may still be awaiting
			// a process exit that will never come.
			events.participantState(groupChatId, participantName, 'idle');
			// Only emit batch-complete for participants triggered via !autorun, not normal @mentions
			const autoRunSet = autoRunParticipantTracker.get(groupChatId);
			if (autoRunSet?.has(participantName)) {
				events.autoRunBatchComplete(groupChatId, participantName);
				autoRunSet.delete(participantName);
				if (autoRunSet.size === 0) autoRunParticipantTracker.delete(groupChatId);
			}

			// Same close-out as a normal reply, via the shared helper: a timed-out
			// participant still has to leave the pending set, or the room waits forever
			// on a turn that is already over.
			void finishParticipantTurn(groupChatId, participantName, launcher, {
				operation: 'groupChat:spawnSynthesisAfterTimeout',
				expectedRoundGen: myRoundGen,
			});
		};

		// The watchdog's callbacks are sync; `giveUp` is async because it appends to
		// the chat log. A rejection here can only come from the settle path itself, so
		// it is reported rather than left as an unhandled rejection.
		const fire = (reason: string, budgetMs: number): void => {
			giveUp(reason, budgetMs).catch((err) => {
				logger.error('Participant timeout handler failed', LOG_CONTEXT, {
					groupChatId,
					participantName,
					error: err,
				});
				captureException(err, {
					operation: 'groupChat:participantTimeout',
					groupChatId,
					participantName,
				});
				settleGroupChatToIdle(groupChatId);
			});
		};

		participantTimeouts.set(
			key,
			createIdleWatchdog({
				idleMs: PARTICIPANT_RESPONSE_TIMEOUT_MS,
				maxMs: PARTICIPANT_MAX_DURATION_MS,
				onIdle: () => fire('went silent', PARTICIPANT_RESPONSE_TIMEOUT_MS),
				onMax: () => fire('exceeded the single-turn limit', PARTICIPANT_MAX_DURATION_MS),
			})
		);
	}

	/**
	 * Cancels the response timeout for a participant (called when they do respond).
	 */
	function clearParticipantResponseTimeout(groupChatId: string, participantName: string): void {
		const key = getParticipantTimeoutKey(groupChatId, participantName);
		const watchdog = participantTimeouts.get(key);
		if (watchdog) {
			watchdog.disarm();
			participantTimeouts.delete(key);
		}
	}

	/**
	 * Tracks read-only mode state for each group chat.
	 * Set when user sends a message with readOnly flag, cleared on next non-readOnly message.
	 * Maps groupChatId -> boolean
	 */
	const groupChatReadOnlyState = new Map<string, boolean>();

	/**
	 * User turns that explicitly addressed one or more participants. The moderator
	 * must produce an executable handoff for every addressed participant before its
	 * response can be presented as final. One incomplete response gets a correction
	 * turn; a second is rejected with an explicit system error.
	 */
	const pendingExplicitParticipantHandoffs = new Map<string, PendingExplicitParticipantHandoff>();

	/**
	 * Gets the current read-only state for a group chat.
	 */
	function getGroupChatReadOnlyState(groupChatId: string): boolean {
		return groupChatReadOnlyState.get(groupChatId) ?? false;
	}

	/**
	 * Sets the read-only state for a group chat.
	 */
	function setGroupChatReadOnlyState(groupChatId: string, readOnly: boolean): void {
		groupChatReadOnlyState.set(groupChatId, readOnly);
	}

	/**
	 * Clears all pending participants for a group chat (and their timeouts).
	 */
	function clearPendingParticipants(groupChatId: string): void {
		// Invalidate any in-flight fan-out synchronously so deliveries awaiting async prep
		// cannot spawn or register processes after Stop All.
		bumpRoundGeneration(groupChatId);
		// Stop anything still waiting for a busy agent first: a waiter that wakes up
		// after the pending set is gone would deliver work into a stopped chat.
		cancelQueuedDelegations(groupChatId);
		// Cancel all timeouts for this chat before clearing
		const pending = pendingParticipantResponses.get(groupChatId);
		if (pending) {
			for (const name of pending) {
				clearParticipantResponseTimeout(groupChatId, name);
				const activeProcessId = getParticipantSessionId(groupChatId, name);
				if (activeProcessId) {
					stoppedParticipantTurns.add(activeProcessId);
					pendingParticipantWatermarks.delete(activeProcessId);
					participantTurnRoundGen.delete(activeProcessId);
				}
			}
		}
		pendingParticipantResponses.delete(groupChatId);
		pendingRoundGen.delete(groupChatId);
		activeFanouts.delete(groupChatId);
		autoRunParticipantTracker.delete(groupChatId);
		pendingExplicitParticipantHandoffs.delete(groupChatId);
	}

	/**
	 * Clears the active task session tracked for a participant.
	 */
	function clearActiveParticipantTaskSession(groupChatId: string, participantName: string): void {
		clearActiveParticipantSession(groupChatId, participantName);
	}

	/**
	 * Marks a participant as having responded (removes from pending, cancels timeout).
	 * Returns true if this was the last pending participant.
	 */
	function markParticipantResponded(
		groupChatId: string,
		participantName: string,
		expectedRoundGen?: number
	): boolean {
		if (
			expectedRoundGen !== undefined &&
			((roundGeneration.get(groupChatId) ?? 0) !== expectedRoundGen ||
				pendingRoundGen.get(groupChatId) !== expectedRoundGen)
		) {
			return false;
		}
		const pending = pendingParticipantResponses.get(groupChatId);
		if (!pending || !pending.has(participantName)) return false;

		clearParticipantResponseTimeout(groupChatId, participantName);

		// Clean up autorun tracking for this participant
		const autoRunSet = autoRunParticipantTracker.get(groupChatId);
		if (autoRunSet?.delete(participantName) && autoRunSet.size === 0) {
			autoRunParticipantTracker.delete(groupChatId);
		}

		pending.delete(participantName);

		if (pending.size === 0) {
			pendingParticipantResponses.delete(groupChatId);
			pendingRoundGen.delete(groupChatId);
			return true; // Last participant responded
		}
		return false;
	}

	/**
	 * Puts a user message in the room: the chat log, the live transcript (with the
	 * original data URLs for display), and history. One path for a routed message
	 * and a steered one, so the two read the same everywhere.
	 */
	async function recordUserMessage(
		groupChatId: string,
		logPath: string,
		message: string,
		opts: {
			readOnly?: boolean;
			images?: string[];
			savedImageFilenames?: string[];
			steeredTo?: string[];
		}
	): Promise<void> {
		const { readOnly, images, savedImageFilenames, steeredTo } = opts;
		await appendToLog(logPath, 'user', message, readOnly, savedImageFilenames, steeredTo);

		const userMessage: GroupChatRoomMessage = {
			timestamp: new Date().toISOString(),
			from: 'user',
			content: message,
			readOnly,
			...(images && images.length > 0 && { images }),
			...(steeredTo && steeredTo.length > 0 && { steeredTo }),
		};
		events.message(groupChatId, userMessage);

		// Record the prompt itself in history. Every other entry is something an
		// agent did in reaction to this line, so a history without it shows effects
		// with no causes - and the timestamp is what makes a click here jump the
		// transcript back to the message that started the round.
		await recordGroupChatHistory(groupChatId, {
			timestamp: Date.now(),
			summary: extractFirstSentence(message),
			participantName: GROUP_CHAT_USER_NAME,
			participantColor: '#808080',
			type: 'user',
			fullResponse: message,
		});
	}

	// ==========================================================================
	// Steering: a message into a round that is already running
	// ==========================================================================

	/**
	 * Delivered steers whose turn has not yet said what it did with them, by
	 * `${processId}:${steerId}`. A turn that drops one (its run ended first) hands
	 * the message back, so the caller can queue it again instead of losing it.
	 */
	const pendingSteers = new Map<string, SteeredMessage>();

	/**
	 * Turns a steer is being typed into right now, with what they reported before
	 * the socket answered. The transcript verdict and the exit travel on other
	 * channels than the socket reply and can beat it; dropped on the floor, a turn
	 * that ended mid-typing would leave a message nobody ever returns.
	 */
	const steersAwaitingSocket = new Map<
		string,
		{ verdicts: SteeringResultFrame[]; exited: boolean }
	>();

	/** The turns running in a room right now, by full process id. */
	function runningTurns(groupChatId: string): GroupChatRunningTurns {
		return {
			moderator: runningModeratorTurns.get(groupChatId)?.processId,
			participants: participantRegistry.getActiveParticipants(groupChatId).flatMap((name) => {
				const processId = getParticipantSessionId(groupChatId, name);
				return processId ? [{ name, processId }] : [];
			}),
		};
	}

	/**
	 * Type a user message into the round that is running, rather than waiting for
	 * it to end. The turn follows `pickGroupChatSteerTarget`. A message the turn
	 * took is recorded in the room as the user's, marked with who took it, so the
	 * moderator's synthesis and every later turn see it in the history.
	 *
	 * `steer` is the host's channel into one process (`ProcessManager.steer` on the
	 * desktop). It is expected to resolve with a verdict; a rejection counts as
	 * `unknown`, because the text may have been typed before it failed.
	 */
	async function steerRunningRound(
		groupChatId: string,
		message: { text: string; readOnly?: boolean },
		steer: (processId: string, text: string) => Promise<SteeringResultFrame>
	): Promise<GroupChatSteerResult> {
		const notSteerable = (reason: GroupChatSteerBlockedReason): GroupChatSteerResult => ({
			outcome: 'not-steerable',
			blockedReason: reason,
			detail: GROUP_CHAT_STEER_BLOCKED_DETAILS[reason],
		});
		const text = message.text.trim();
		const readOnly = message.readOnly === true;
		if (!text) return notSteerable('nothing-to-type');
		// A read-only message typed into a round that may write would run with more
		// access than the user gave it.
		if (readOnly && !getGroupChatReadOnlyState(groupChatId)) return notSteerable('read-only');

		const picked = pickGroupChatSteerTarget(text, runningTurns(groupChatId));
		if ('blocked' in picked) return notSteerable(picked.blocked);
		const { target } = picked;
		if (steersAwaitingSocket.has(target.processId)) return notSteerable('steer-in-flight');

		const early: { verdicts: SteeringResultFrame[]; exited: boolean } = {
			verdicts: [],
			exited: false,
		};
		steersAwaitingSocket.set(target.processId, early);
		let frame: SteeringResultFrame;
		try {
			frame = await steer(target.processId, text);
		} catch (error) {
			frame = {
				type: 'steering',
				id: '',
				verdict: 'unknown',
				detail: error instanceof Error ? error.message : String(error),
			};
		} finally {
			steersAwaitingSocket.delete(target.processId);
		}

		// Fold in what the turn reported while the socket was still answering.
		if (frame.verdict === 'delivered') {
			const later = early.verdicts.find(
				(v) => v.id === frame.id && v.verdict !== 'delivered' && v.verdict !== 'refused'
			);
			if (later?.verdict === 'dropped') {
				// The turn ended before it took the text. Nothing reached the room, so
				// the message is still the caller's to send normally.
				return {
					outcome: 'refused',
					verdict: 'dropped',
					refusal: 'not-running',
					detail: 'the turn ended before it took the message',
				};
			}
			if (later) frame = later;
			else if (early.exited) {
				// Gone without a verdict: nobody knows whether it saw the text.
				return {
					outcome: 'unconfirmed',
					verdict: 'unknown',
					detail: 'the turn ended without saying whether it took the message',
				};
			}
		}

		const result = groupChatSteerResult(target, frame);
		if (result.outcome !== 'delivered' && result.outcome !== 'settled') return result;

		if (result.outcome === 'delivered' && frame.id) {
			pendingSteers.set(`${target.processId}:${frame.id}`, { groupChatId, text, readOnly });
		}
		const chat = await loadGroupChat(groupChatId);
		if (chat) {
			await recordUserMessage(groupChatId, chat.logPath, text, {
				readOnly,
				steeredTo: result.targets,
			});
		}
		return result;
	}

	/**
	 * A steered turn said what it did with the message (maestro-p's transcript
	 * verdict). Returns the message when the turn never took it: the run ended
	 * first, the text is gone, and re-sending it is the caller's job.
	 */
	function steeringVerdict(processId: string, verdict: SteeringResultFrame): SteeredMessage | null {
		const key = `${processId}:${verdict.id}`;
		const steered = pendingSteers.get(key);
		if (!steered) {
			// Possibly the steer being typed right now, ahead of its own socket reply.
			// Only an unknown id is held: an earlier steer's verdict settles below.
			steersAwaitingSocket.get(processId)?.verdicts.push(verdict);
			return null;
		}
		switch (verdict.verdict) {
			case 'absorbed':
			case 'queued':
				pendingSteers.delete(key);
				return null;
			case 'dropped':
				pendingSteers.delete(key);
				return steered;
			default:
				// `delivered` repeated on stdout says nothing new.
				return null;
		}
	}

	/**
	 * A steered turn exited with steers it never settled. maestro-p reports every
	 * one as `dropped` before it exits, so anything left means that report never
	 * came (a crash, a kill), and nobody knows whether the agent saw the text.
	 * Returned so the caller can hold it, never send it twice without asking.
	 */
	function unsettledSteersOnExit(processId: string): SteeredMessage[] {
		const awaiting = steersAwaitingSocket.get(processId);
		if (awaiting) awaiting.exited = true;
		const returned: SteeredMessage[] = [];
		for (const [key, steered] of [...pendingSteers]) {
			if (!key.startsWith(`${processId}:`)) continue;
			pendingSteers.delete(key);
			returned.push(steered);
		}
		return returned;
	}

	/** Format current participants as `@mention` bullet lines for moderator prompts. */
	function formatParticipantContext(participants: readonly GroupChatParticipant[]): string {
		if (participants.length === 0) return '(No agents currently in this group chat)';
		const names = participants.map((p) => p.name);
		return participants
			.map((p) => `- @${getMentionNameForContext(p.name, names)} (${p.agentId} session)`)
			.join('\n');
	}

	/** Render the moderator system prompt with the active conductor profile substituted. */
	function renderModeratorBasePrompt(): string {
		return getModeratorSystemPrompt().replace(
			/\{\{CONDUCTOR_PROFILE\}\}/g,
			agents.conductorProfile() || '(No conductor profile set)'
		);
	}

	/** Format chat log entries for participant prompts (capped to last 15). */
	function formatParticipantHistoryContext(chatHistory: readonly GroupChatRoomMessage[]): string {
		if (chatHistory.length === 0) return '(No new messages since your last turn)';
		return formatChatHistoryForPrompt(chatHistory, { last: 15, maxContentChars: 500 });
	}

	/** Substitute shared placeholders into a participant prompt template. */
	function buildParticipantPrompt(opts: {
		templateId: 'group-chat-participant-request' | 'group-chat-participant-continuation';
		participantName: string;
		chatName: string;
		groupChatId: string;
		historyContext: string;
		message: string;
		readOnly: boolean;
		hasAutoRunFolder?: boolean;
		prefix?: string;
	}): string {
		const readOnlyNote = opts.readOnly
			? '\n\n**READ-ONLY MODE:** Do not make any file changes. Only analyze, review, or provide information.'
			: '';
		const readOnlyLabel = opts.readOnly ? ' (READ-ONLY MODE)' : '';
		const readOnlyInstruction = opts.readOnly
			? ' Remember: READ-ONLY mode is active, do not modify any files.'
			: ' If you need to perform any actions, do so and report your findings.';
		const rawTemplate = prompts.get(opts.templateId);
		const template =
			opts.templateId === 'group-chat-participant-continuation'
				? stripUnusedAutoRunBoilerplate(rawTemplate, {
						hasAutoRunFolder: opts.hasAutoRunFolder ?? false,
						message: opts.message,
					})
				: rawTemplate;
		const replacements: Record<string, string> = {
			PARTICIPANT_NAME: opts.participantName,
			GROUP_CHAT_NAME: opts.chatName,
			READ_ONLY_NOTE: readOnlyNote,
			GROUP_CHAT_FOLDER: getGroupChatDir(opts.groupChatId),
			HISTORY_CONTEXT: opts.historyContext,
			READ_ONLY_LABEL: readOnlyLabel,
			MESSAGE: opts.message,
			READ_ONLY_INSTRUCTION: readOnlyInstruction,
		};
		const rendered = template.replace(
			/\{\{(PARTICIPANT_NAME|GROUP_CHAT_NAME|READ_ONLY_NOTE|GROUP_CHAT_FOLDER|HISTORY_CONTEXT|READ_ONLY_LABEL|MESSAGE|READ_ONLY_INSTRUCTION)\}\}/g,
			(_, key: string) => replacements[key] ?? ''
		);
		return opts.prefix ? `${opts.prefix}\n\n${rendered}` : rendered;
	}

	/**
	 * Auto-add non-terminal Maestro agents referenced by @mention.
	 * User mentions always re-add; moderator mentions respect recent user removals (#1100).
	 */
	async function autoAddMentionedParticipants(
		groupChatId: string,
		mentions: readonly string[],
		existingParticipants: readonly GroupChatParticipant[],
		sessions: readonly GroupChatSessionInfo[],
		opts: { source: 'user' | 'moderator'; respectRecentRemoval: boolean }
	): Promise<boolean> {
		const knownParticipants = [...existingParticipants];
		let addedAny = false;
		for (const mentionedName of mentions) {
			// Resolve against existing participants AND available sessions together
			// so a weak participant match can't shadow a stronger session match.
			const matchingSession = resolveSessionToAutoAdd(mentionedName, knownParticipants, sessions);
			if (!matchingSession) continue;
			if (
				opts.respectRecentRemoval &&
				wasParticipantRecentlyRemoved(groupChatId, matchingSession.name)
			) {
				logger.debug(
					`[GroupChatRouter] Skipping auto-add of @${matchingSession.name}: recently removed by user`
				);
				continue;
			}
			try {
				logger.debug(
					`[GroupChatRouter] Auto-adding participant @${matchingSession.name} from ${opts.source} mention @${mentionedName} (session ${matchingSession.id})`
				);
				knownParticipants.push(await addParticipantFromSession(groupChatId, matchingSession));
				addedAny = true;
			} catch (error) {
				if (isModeratorInactiveAutoAddRace(error, groupChatId)) {
					logger.warn(
						`Skipped auto-adding participant ${mentionedName}: moderator is no longer active`,
						LOG_CONTEXT,
						{ groupChatId }
					);
					continue;
				}
				logger.error(
					`Failed to auto-add participant ${mentionedName} from ${opts.source} mention`,
					LOG_CONTEXT,
					{ error, groupChatId }
				);
				captureException(error, {
					operation: 'groupChat:autoAddParticipant',
					participantName: mentionedName,
					groupChatId,
				});
			}
		}
		return addedAny;
	}

	/**
	 * Resolve args, arm timeouts/tracking, and launch a moderator or synthesis turn.
	 * Shared by `routeUserMessage` and `spawnModeratorSynthesis`.
	 * Returns the spawned process id on success, or null when a synthesis start fails cleanly.
	 */
	async function spawnModeratorTurn(opts: {
		groupChatId: string;
		chat: NonNullable<Awaited<ReturnType<typeof loadGroupChat>>>;
		agent: AgentConfig;
		sessionIdPrefix: string;
		launcher: GroupChatLauncher;
		prompt: string;
		debugLabel: string;
		blockPower: boolean;
		isSynthesis: boolean;
		operation: string;
		isRecovery?: boolean;
		expectedRoundGen?: number;
		expectedModGen?: number;
		expectedModLaunchGen?: number;
		launchToken?: symbol;
	}): Promise<string | null> {
		const { groupChatId, chat, agent, sessionIdPrefix, launcher, prompt, debugLabel } = opts;
		const moderatorSsh = chat.moderatorConfig?.sshRemoteConfig;
		const moderatorWorkingDir = moderatorCwd(moderatorSsh);
		const command = chat.moderatorConfig?.customPath || agent.path || agent.command;
		const isResume = !opts.isRecovery && Boolean(chat.moderatorAgentSessionId && agent.resumeArgs);
		const resumeSessionId = isResume ? chat.moderatorAgentSessionId : undefined;
		const sessionId = `${sessionIdPrefix}${opts.isRecovery ? '-recovery' : ''}-${nextProcessTimestamp()}`;
		const launchGeneration =
			opts.expectedModGen ?? moderatorSessionGeneration.get(groupChatId) ?? 0;
		const launchModGen =
			opts.expectedModLaunchGen ?? moderatorLaunchGeneration.get(groupChatId) ?? 0;
		const launchRoundGen = opts.expectedRoundGen ?? roundGeneration.get(groupChatId) ?? 0;
		const isLaunchStale = (): boolean =>
			(moderatorSessionGeneration.get(groupChatId) ?? 0) !== launchGeneration ||
			(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== launchModGen ||
			(roundGeneration.get(groupChatId) ?? 0) !== launchRoundGen;

		if (isLaunchStale()) return null;

		const agentConfigValues = agents.providerConfig(chat.moderatorAgentId);
		const baseArgs = buildAgentArgs(agent, {
			baseArgs: [...agent.args],
			prompt,
			cwd: moderatorWorkingDir,
			readOnlyMode: true,
			...(resumeSessionId ? { agentSessionId: resumeSessionId } : {}),
		});
		const configOverrides = await withEffortSupport(
			agent.id,
			{ command, remote: !!moderatorSsh?.enabled },
			{
				agentConfigValues,
				sessionCustomModel: chat.moderatorConfig?.customModel,
				sessionCustomArgs: chat.moderatorConfig?.customArgs,
				sessionCustomEnvVars: chat.moderatorConfig?.customEnvVars,
				readOnlyMode: true,
				inheritedEnv: inheritedSpawnEnv({ remote: !!moderatorSsh?.enabled }),
			}
		);
		// Abort if Stop All or a moderator config/agent change happened during async prep.
		if (isLaunchStale()) return null;

		const configResolution = applyAgentConfigOverrides(agent, baseArgs, configOverrides);

		// For Gemini CLI: only disable workspace sandbox when read-only mode is CLI-enforced.
		const geminiNoSandbox =
			chat.moderatorAgentId === 'gemini-cli' && !!agent.readOnlyCliEnforced ? ['--no-sandbox'] : [];
		const finalArgs = [...configResolution.args, ...geminiNoSandbox];

		logger.debug(
			`[GroupChat:Debug] Spawning ${debugLabel} (${sessionId}, tool=${chat.moderatorAgentId}, resume=${isResume}, promptLen=${prompt.length})`
		);

		try {
			events.stateChange(groupChatId, 'moderator-thinking');
			setModeratorResponseTimeout(groupChatId, launcher.runner, sessionId);
			// Remember the FULL id of the turn that is running: Stop kills by exact id.
			runningModeratorTurns.set(groupChatId, { processId: sessionId, runner: launcher.runner });
			moderatorTurnGeneration.set(sessionId, launchGeneration);
			if (opts.blockPower) power.block(`groupchat:${groupChatId}`);
			if (opts.isSynthesis) synthesisProcessIds.add(sessionId);

			const spawnResult = await launcher.runner.start({
				processId: sessionId,
				providerId: chat.moderatorAgentId,
				agent,
				command,
				args: finalArgs,
				cwd: moderatorWorkingDir,
				prompt,
				customEnvVars:
					configResolution.effectiveCustomEnvVars ?? agents.providerEnvVars(chat.moderatorAgentId),
				agentConfigValues,
				sshRemoteConfig: moderatorSsh,
				tokenMode: getClaudeTokenMode(chat.moderatorConfig, {
					sshEnabled: !!moderatorSsh?.enabled,
				}),
				maestroPPath: chat.moderatorConfig?.maestroPPath,
				readOnlyMode: true,
				debugLabel,
				nativeTurn: groupChatNativeTurn(agent, configResolution, configOverrides, 'readonly'),
				// Match maestro-p's idle budget to the moderator supervising timeout
				// so a still-working moderator isn't killed at maestro-p's 300s default.
				maxWaitSeconds: Math.ceil(MODERATOR_RESPONSE_TIMEOUT_MS / 1000),
				appendSystemPrompt: systemPrompts?.forModerator({ isSsh: !!moderatorSsh?.enabled }),
				...(isResume && resumeSessionId
					? { isResume: true, resumeProviderSessionId: resumeSessionId }
					: {}),
			});
			logger.debug(`[GroupChat:Debug] ${debugLabel} spawn result: ${JSON.stringify(spawnResult)}`);
			if (spawnResult?.success === false) {
				throw new Error(spawnResult.error ?? `Could not start ${debugLabel}`);
			}
			// If Stop All or a moderator config change landed while runner.start() awaited,
			// stop the newly created process immediately without touching replacement state.
			if (isLaunchStale()) {
				stoppedModeratorTurns.add(sessionId);
				synthesisProcessIds.delete(sessionId);
				killTimedOutSession(sessionId, launcher.runner, 'moderator');
				if (runningModeratorTurns.get(groupChatId)?.processId === sessionId) {
					clearModeratorResponseTimeout(groupChatId);
					runningModeratorTurns.delete(groupChatId);
				}
				return null;
			}
			return sessionId;
		} catch (error) {
			logger.error(`Failed to spawn ${debugLabel} for ${groupChatId}`, LOG_CONTEXT, { error });
			captureException(error, { operation: opts.operation, groupChatId });
			synthesisProcessIds.delete(sessionId);
			// Only clear room-scoped watchdog/running slot when THIS failed launch still owns it.
			if (runningModeratorTurns.get(groupChatId)?.processId === sessionId) {
				clearModeratorResponseTimeout(groupChatId);
				runningModeratorTurns.delete(groupChatId);
			}
			moderatorTurnGeneration.delete(sessionId);
			if (isLaunchStale()) {
				return null;
			}
			if (opts.isSynthesis) {
				await recordGroupChatHistory(groupChatId, {
					timestamp: Date.now(),
					summary: 'Synthesis round failed to start.',
					participantName: 'Moderator',
					participantColor: '#808080',
					type: 'error',
				});
				settleRoomIfUnowned(groupChatId, opts.launchToken);
				return null;
			}
			settleRoomIfUnowned(groupChatId, opts.launchToken);
			throw new Error(
				`Failed to spawn moderator: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	/**
	 * Build args, emit working state, and launch a participant turn (normal or recovery).
	 */
	async function spawnParticipantTurn(opts: {
		groupChatId: string;
		participant: GroupChatParticipant;
		matchingSession: GroupChatSessionInfo | undefined;
		cwd: string;
		agent: AgentConfig;
		launcher: GroupChatLauncher;
		prompt: string;
		sessionId: string;
		readOnly: boolean;
		agentSessionId?: string;
		isResume?: boolean;
		debugLabel: string;
		isCancelled?: () => boolean;
	}) {
		const {
			groupChatId,
			participant,
			matchingSession,
			cwd,
			agent,
			launcher,
			prompt,
			sessionId,
			readOnly,
			debugLabel,
		} = opts;
		const agentConfigValues = agents.providerConfig(participant.agentId);
		// Note: Don't pass modelId to buildAgentArgs - handled by applyAgentConfigOverrides
		// via sessionCustomModel to avoid duplicate --model args.
		const baseArgs = buildAgentArgs(agent, {
			baseArgs: [...agent.args],
			prompt,
			cwd,
			readOnlyMode: readOnly,
			// Group Chat participant turns run unattended in batch mode (no interactive permission
			// relay), so non-read-only delegations explicitly request 'full' access.
			permissionMode: readOnly ? 'readonly' : 'full',
			...(opts.agentSessionId !== undefined ? { agentSessionId: opts.agentSessionId } : {}),
		});
		const binary = await participantBinary(agent, matchingSession);
		if (opts.isCancelled?.())
			return { success: false as const, cancelled: true as const, error: undefined };
		const configOverrides = await withEffortSupport(
			agent.id,
			{ command: binary.command, remote: !!matchingSession?.sshRemoteConfig?.enabled },
			{
				agentConfigValues,
				sessionCustomModel: matchingSession?.customModel,
				sessionCustomEffort: matchingSession?.customEffort,
				sessionCustomArgs: matchingSession?.customArgs,
				sessionCustomEnvVars: matchingSession?.customEnvVars,
				sessionCyberAccessProgram: matchingSession?.cyberAccessProgram,
				readOnlyMode: readOnly,
				inheritedEnv: inheritedSpawnEnv({ remote: !!matchingSession?.sshRemoteConfig?.enabled }),
			}
		);
		if (opts.isCancelled?.())
			return { success: false as const, cancelled: true as const, error: undefined };
		const configResolution = applyAgentConfigOverrides(agent, baseArgs, configOverrides);
		const appendSystemPrompt = await systemPrompts?.forParticipant(matchingSession);
		if (opts.isCancelled?.())
			return { success: false as const, cancelled: true as const, error: undefined };

		events.participantState(groupChatId, participant.name, 'working');

		logger.debug(
			`[GroupChat:Debug] Spawn ${debugLabel}: cmd=${binary.command}, promptLen=${prompt.length}`
		);
		logger.debug(
			`[GroupChat:Debug] CustomEnvVars: ${JSON.stringify(maskEnvVarValues(configResolution.effectiveCustomEnvVars || {}))}`
		);

		return launcher.runner.start({
			processId: sessionId,
			providerId: participant.agentId,
			agent,
			command: binary.command,
			...(binary.remoteCommand ? { remoteCommand: binary.remoteCommand } : {}),
			args: configResolution.args,
			cwd,
			prompt,
			customEnvVars:
				configResolution.effectiveCustomEnvVars ?? agents.providerEnvVars(participant.agentId),
			projectKnowledge: matchingSession?.projectKnowledge,
			agentConfigValues,
			sshRemoteConfig: matchingSession?.sshRemoteConfig,
			maestroAgentId: matchingSession?.id,
			tokenMode: getClaudeTokenMode(matchingSession, {
				sshEnabled: !!matchingSession?.sshRemoteConfig?.enabled,
			}),
			maestroPPath: matchingSession?.maestroPPath,
			readOnlyMode: readOnly,
			debugLabel,
			nativeTurn: groupChatNativeTurn(
				agent,
				configResolution,
				configOverrides,
				readOnly ? 'readonly' : 'full'
			),
			// Match maestro-p's idle budget to the participant supervising timeout
			// so a still-working participant isn't killed at maestro-p's 300s default.
			maxWaitSeconds: Math.ceil(PARTICIPANT_RESPONSE_TIMEOUT_MS / 1000),
			appendSystemPrompt,
			...(opts.isResume !== undefined ? { isResume: opts.isResume } : {}),
			...(opts.isResume && opts.agentSessionId
				? { resumeProviderSessionId: opts.agentSessionId }
				: {}),
			ownerAgentId: matchingSession?.id,
			launchFeature: 'group-chat-participant',
		});
	}

	/**
	 * Routes a user message to the moderator.
	 *
	 * Spawns a batch process for the moderator to handle this specific message.
	 * The chat history is included in the system prompt for context.
	 *
	 * @param groupChatId - The ID of the group chat
	 * @param message - The message from the user
	 * @param launcher - How to start the moderator's turn (optional; absent logs the message and starts nothing)
	 * @param readOnly - Optional flag indicating read-only mode
	 */
	async function routeUserMessage(
		groupChatId: string,
		message: string,
		launcher?: GroupChatLauncher,
		readOnly?: boolean,
		images?: string[],
		routingRetry?: ModeratorRoutingRetry,
		isRecovery?: boolean,
		recoverySavedImageFilenames?: string[]
	): Promise<void> {
		// Capture generations and register launch ownership BEFORE the first await so
		// Stop All, a moderator config edit, or an aborted earlier synthesis cannot
		// race with or clobber this turn's room state.
		const entryRoundGen = roundGeneration.get(groupChatId) ?? 0;
		const entryModGen = moderatorSessionGeneration.get(groupChatId) ?? 0;
		const entryModLaunchGen = moderatorLaunchGeneration.get(groupChatId) ?? 0;
		const launchToken = beginModeratorLaunch(groupChatId, {
			roundGen: entryRoundGen,
			modGen: entryModGen,
			modLaunchGen: entryModLaunchGen,
		});
		try {
			logger.debug(`[GroupChat:Debug] ========== ROUTE USER MESSAGE ==========`);
			logger.debug(`[GroupChat:Debug] Group Chat ID: ${groupChatId}`);
			logger.debug(`[GroupChat:Debug] Message length: ${message.length}`);
			logger.debug(`[GroupChat:Debug] Read-only: ${readOnly ?? false}`);
			logger.debug(`[GroupChat:Debug] Has launcher: ${!!launcher}`);

			let chat = await loadGroupChatForLaunch(groupChatId);
			if (!chat) {
				logger.debug(`[GroupChat:Debug] ERROR: Group chat not found!`);
				throw new Error(`Group chat not found: ${groupChatId}`);
			}

			logger.debug(`[GroupChat:Debug] Chat loaded: "${chat.name}"`);
			logger.debug(
				`[GroupChat:Debug] Current participants: ${chat.participants.map((p) => p.name).join(', ') || '(none)'}`
			);
			logger.debug(`[GroupChat:Debug] Moderator Agent ID: ${chat.moderatorAgentId}`);

			if (!isModeratorActive(groupChatId)) {
				logger.debug(`[GroupChat:Debug] ERROR: Moderator is not active!`);
				throw new Error(`Moderator is not active for group chat: ${groupChatId}`);
			}

			logger.debug(`[GroupChat:Debug] Moderator is active: true`);

			// A plan the user pasted, or a cancel, is the workflow's: it is recorded and
			// no moderator turn runs. An approval starts the run and falls through, so the
			// moderator's turn runs the first stage.
			if (
				!routingRetry &&
				!isRecovery &&
				(await workflows.onUserMessage(chat, message, readOnly))
			) {
				await recordUserMessage(groupChatId, chat.logPath, message, { readOnly });
				settleGroupChatToIdle(groupChatId);
				return;
			}
			// A message that names no mode (an approval from a button or the CLI) runs in
			// the mode its read-only plan was made in.
			readOnly = await workflows.readOnlyFor(groupChatId, readOnly);

			// Snapshot available sessions once for this routing turn instead of polling the store repeatedly.
			const sessions = agents.list();

			// Auto-add participants mentioned by the user if they match available sessions.
			// A routing retry or recovery replay reuses the already-resolved participant set.
			if (!routingRetry && !isRecovery && launcher) {
				if (await backfillParticipantSourceIds(groupChatId, chat, sessions)) {
					chat = (await loadGroupChatForLaunch(groupChatId)) ?? chat;
				}
				const userMentions = extractAllMentions(
					message,
					mentionableNames(chat.participants, sessions)
				);
				const addedAny = await autoAddMentionedParticipants(
					groupChatId,
					userMentions,
					chat.participants,
					sessions,
					{
						source: 'user',
						respectRecentRemoval: false,
					}
				);

				// Reload chat only when participants actually changed.
				if (addedAny) {
					chat = await loadGroupChatForLaunch(groupChatId);
					if (!chat) {
						throw new Error(`Group chat not found after participant update: ${groupChatId}`);
					}
				}
			}

			// Save images to disk and collect filenames for the log
			let savedImageFilenames = routingRetry?.savedImageFilenames ?? recoverySavedImageFilenames;
			if (!routingRetry && !isRecovery && images && images.length > 0) {
				savedImageFilenames = [];
				for (const dataUrl of images) {
					// Extract base64 data and extension from data URL
					const parsed = parseBase64DataUrl(dataUrl);
					const subtype = parsed ? mediaSubtype(parsed.mediaType) : null;
					if (parsed && subtype && /^\w+$/.test(subtype)) {
						const ext = subtype === 'jpeg' ? 'jpg' : subtype;
						const buffer = Buffer.from(parsed.base64, 'base64');
						const filename = await saveImage(chat.imagesDir, buffer, `image.${ext}`);
						savedImageFilenames.push(filename);
					}
				}
			}

			// Abort before mutating room-scoped state if Stop All or a moderator config edit
			// already superseded this launch during metadata/participant/image preparation.
			if ((roundGeneration.get(groupChatId) ?? 0) !== entryRoundGen) {
				return;
			}
			if (
				launcher &&
				((moderatorSessionGeneration.get(groupChatId) ?? 0) !== entryModGen ||
					(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== entryModLaunchGen)
			) {
				throw new Error('Moderator configuration changed before the message could be sent');
			}

			// Store the read-only state for this group chat so it can be propagated to participants
			setGroupChatReadOnlyState(groupChatId, readOnly ?? false);

			if (!routingRetry && !isRecovery) {
				await recordUserMessage(groupChatId, chat.logPath, message, {
					readOnly,
					images,
					savedImageFilenames,
				});

				// Without the agent list every non-participant would read as unmatched.
				await warnAboutUnmatchedMentions(
					groupChatId,
					chat.logPath,
					message,
					mentionableNames(chat.participants, sessions),
					'user'
				);

				const explicitParticipantNames = extractMentions(message, chat.participants, sessions);
				if (launcher && explicitParticipantNames.length > 0) {
					pendingExplicitParticipantHandoffs.set(groupChatId, {
						message,
						participantNames: explicitParticipantNames,
						readOnly: readOnly ?? false,
						savedImageFilenames,
						retryAttempted: false,
					});
				} else {
					pendingExplicitParticipantHandoffs.delete(groupChatId);
				}
			}

			// Spawn a batch process for the moderator to handle this message
			// The response will be captured via the process:data event handler in index.ts
			if (launcher) {
				const sessionIdPrefix = getModeratorSessionId(groupChatId);
				if (sessionIdPrefix) {
					const agent = await launcher.resolveAgent(chat.moderatorAgentId);
					if (!canSpawnGroupChatAgent(agent, chat.moderatorConfig?.sshRemoteConfig)) {
						throw new Error(`Agent '${chat.moderatorAgentId}' is not available`);
					}

					const participantNamesForMentions = chat.participants.map((p) => p.name);
					const participantContext = formatParticipantContext(chat.participants);

					let availableSessionsContext = '';
					const participantNames = new Set(participantNamesForMentions);
					const linkedIds = new Set(chat.participants.map((p) => p.sourceSessionId));
					// An agent in a hidden group is parked, not barred: it stays off the roster, and the
					// user (or the moderator) can still add it by name.
					const availableSessions = sessions.filter(
						(s) =>
							s.toolType !== 'terminal' &&
							!s.groupHidden &&
							!participantNames.has(s.name) &&
							!linkedIds.has(s.id)
					);
					if (availableSessions.length > 0) {
						const availableSessionNamesForMentions = [
							...participantNamesForMentions,
							...availableSessions.map((s) => s.name),
						];
						availableSessionsContext = `\n\n## Available Maestro Sessions (can be added via @mention):\n${availableSessions.map((s) => formatAvailableSessionLine(s, getMentionNameForContext(s.name, availableSessionNamesForMentions))).join('\n')}`;
					}

					const chatHistory = await readLog(chat.logPath);
					const workflowRun = await workflows.get(groupChatId);
					const canResumeModerator =
						!isRecovery && Boolean(chat.moderatorAgentSessionId && agent.resumeArgs);
					const watermark = canResumeModerator
						? moderatorLogWatermarks.get(groupChatId)
						: undefined;

					let imageContext = '';
					if (savedImageFilenames && savedImageFilenames.length > 0) {
						const imagePaths = savedImageFilenames.map((f) => path.join(chat.imagesDir, f));
						imageContext = `\n\n## Attached Images (${savedImageFilenames.length}):\nThe user attached ${savedImageFilenames.length} image(s) to this message. The images are saved at:\n${imagePaths.map((p, i) => `${i + 1}. ${p}`).join('\n')}\nPlease read/view these images to understand the user's request. When delegating to agents, mention the image paths so they can view them too.`;
					}

					const participantMentionNames = routingRetry?.participantNames.map((name) =>
						getMentionNameForContext(name, participantNamesForMentions)
					);
					const moderatorRequest = routingRetry
						? `## Routing Correction

Your previous response was rejected because it did not contain an executable @mention for every participant explicitly addressed by the user. No participant process started.

Participants explicitly addressed by the user: ${participantMentionNames?.map((name) => `@${name}`).join(', ')}

Reissue the handoff now with a literal matching @mention and an actionable request. Do not claim that work is assigned unless this response contains the mention that starts it.

Original user request:
${message}

Rejected response:
${routingRetry.previousResponse}`
						: message;

					let fullPrompt: string;
					if (canResumeModerator) {
						const activeWorkflowSection =
							workflowRun && workflowRun.status !== 'complete' && workflowRun.status !== 'aborted'
								? workflows.promptSection(workflowRun)
								: '';
						const deltaHistory =
							workflows.projectHistory(workflowRun, chatHistory, 20) ??
							formatDeltaHistory(chatHistory, watermark, 20);
						fullPrompt = buildResumedModeratorTurnPrompt({
							activeWorkflowSection,
							participantContext,
							availableSessionsContext,
							routingProtocol: MODERATOR_ROUTING_PROTOCOL,
							deltaHistory,
							moderatorRequest,
							imageContext,
							readOnly: readOnly ?? false,
						});
					} else {
						const historyContext =
							workflows.projectHistory(workflowRun, chatHistory, 20) ??
							formatChatHistoryForPrompt(chatHistory, { last: 20 });
						fullPrompt = `${renderModeratorBasePrompt()}

${workflows.promptSection(workflowRun)}

## Current Participants:
${participantContext}${availableSessionsContext}

${MODERATOR_ROUTING_PROTOCOL}

## Chat History:
${historyContext}

## User Request${readOnly ? ' (READ-ONLY MODE - do not make changes)' : ''}:
${moderatorRequest}${imageContext}

## Execution Mode:
${readOnly ? 'READ-ONLY MODE is active. You and all participants can only inspect, analyze, and plan - no file changes allowed.' : 'Participants have FULL READ-WRITE access and can create, modify, and delete files. You are in read-only/plan mode yourself, so delegate all file changes to participants. When the user asks for implementation, specs, or file creation, delegate those tasks to the appropriate participants - they can execute.'}`;
					}

					if (!isRecovery) {
						if (savedImageFilenames && savedImageFilenames.length > 0) {
							lastUserSavedImageFilenames.set(groupChatId, [...savedImageFilenames]);
						} else {
							lastUserSavedImageFilenames.delete(groupChatId);
						}
					}

					const startedProcessId = await spawnModeratorTurn({
						groupChatId,
						chat,
						agent,
						sessionIdPrefix,
						launcher,
						prompt: fullPrompt,
						debugLabel: isRecovery ? 'moderator recovery' : 'moderator',
						blockPower: true,
						isSynthesis: false,
						operation: 'groupChat:spawnModerator',
						isRecovery,
						expectedRoundGen: entryRoundGen,
						expectedModGen: entryModGen,
						expectedModLaunchGen: entryModLaunchGen,
						launchToken,
					});
					if (startedProcessId) {
						moderatorTurnReplays.set(startedProcessId, {
							kind: 'user',
							message,
							readOnly: readOnly ?? false,
							savedImageFilenames,
							routingRetry,
						});
						pendingModeratorWatermarks.set(startedProcessId, chatHistory.length);
					} else if ((roundGeneration.get(groupChatId) ?? 0) === entryRoundGen) {
						// Launch was aborted by a moderator configuration/agent reset (not Stop All):
						// throw so the execution queue does not silently mark the item delivered.
						throw new Error('Moderator configuration changed before the message could be sent');
					}
				} else {
					logger.debug(`[GroupChat:Debug] WARNING: No session ID prefix found for moderator`);
					if (
						(roundGeneration.get(groupChatId) ?? 0) === entryRoundGen &&
						((moderatorSessionGeneration.get(groupChatId) ?? 0) !== entryModGen ||
							(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== entryModLaunchGen)
					) {
						throw new Error('Moderator configuration changed before the message could be sent');
					}
				}
			} else {
				logger.debug(`[GroupChat:Debug] WARNING: No launcher provided, skipping spawn`);
			}
		} finally {
			endModeratorLaunch(groupChatId, launchToken);
		}
	}

	/**
	 * Registers a participant the room is waiting on.
	 *
	 * A turn builds its own set and hands it to the room, which was safe while
	 * every registration happened inside the turn that created it. A delegation
	 * held for a busy agent can register minutes later, by which time the user may
	 * have sent another message and a newer turn may own the room's set - so write
	 * to whichever set is live, not just the one this turn started with. Storing
	 * the stale set instead would drop everyone the newer turn is waiting on.
	 */
	function trackPendingParticipant(
		groupChatId: string,
		turnParticipants: Set<string>,
		participantName: string
	): void {
		turnParticipants.add(participantName);
		const live = pendingParticipantResponses.get(groupChatId);
		if (live && live !== turnParticipants) {
			live.add(participantName);
			return;
		}
		pendingParticipantResponses.set(groupChatId, turnParticipants);
		pendingRoundGen.set(groupChatId, roundGeneration.get(groupChatId) ?? 0);
	}

	/**
	 * Cancellation tokens for delegations currently waiting on a busy agent, keyed
	 * by group chat. A waiter is not a timer we can clear by handle - it is a poll
	 * loop - so stopping a chat (see {@link clearPendingParticipants}) flips these
	 * instead, and the loop returns 'cancelled' on its next tick.
	 */
	const queuedDelegationTokens = new Map<string, Set<{ cancelled: boolean }>>();

	/** Stops every delegation still waiting on a busy agent in this chat. */
	function cancelQueuedDelegations(groupChatId: string): void {
		const tokens = queuedDelegationTokens.get(groupChatId);
		if (!tokens) return;
		for (const token of tokens) token.cancelled = true;
		queuedDelegationTokens.delete(groupChatId);
		notifyAgentIdle();
	}

	/**
	 * Sleep up to `QUEUED_DELEGATION_POLL_MS` or wake immediately when an agent
	 * process exits / goes idle or the chat is stopped.
	 */
	function waitForNextAvailabilityCheck(): Promise<void> {
		return new Promise((resolve) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				delegationWaiterWakeups.delete(finish);
				resolve();
			};
			const timer = setTimeout(finish, QUEUED_DELEGATION_POLL_MS);
			delegationWaiterWakeups.add(finish);
		});
	}

	/**
	 * Blocks until the agent behind a participant stops working, so the request can
	 * be handed over the moment it frees up rather than being dropped.
	 *
	 * Polls the live session callback rather than listening for an exit: "busy" is
	 * a property of the whole agent (any AI tab, an Auto Run, a CLI run), not of one
	 * process, so there is no single event that means "free now".
	 *
	 * Prefers the agent's id over its name - a rename mid-wait must not silently
	 * re-point the wait at a different agent.
	 *
	 * Re-reads the chat's availability setting on every tick, so turning "Only work
	 * with agents that are free" off in Edit Group Chat releases a delegation that
	 * is already waiting ('released') instead of leaving it parked for up to the
	 * full wait budget under a setting the user just changed.
	 */
	async function waitForAgentToFree(
		groupChatId: string,
		participantName: string,
		sessionId: string | undefined
	): Promise<{
		outcome: 'free' | 'released' | 'timeout' | 'cancelled';
		session?: GroupChatSessionInfo;
	}> {
		const token = { cancelled: false };
		let tokens = queuedDelegationTokens.get(groupChatId);
		if (!tokens) {
			tokens = new Set();
			queuedDelegationTokens.set(groupChatId, tokens);
		}
		tokens.add(token);
		const deadline = Date.now() + QUEUED_DELEGATION_MAX_WAIT_MS;

		try {
			for (;;) {
				if (token.cancelled) return { outcome: 'cancelled' };
				const sessions = agents.list();
				// By id when we have one; otherwise rc's conservative name lookup, never a
				// loose mention match. The session found here is handed to `deliver()`,
				// which spawns in its cwd with its SSH config - a fuzzy hit would run the
				// delegation against a different agent's working directory.
				const session = sessionId
					? sessions.find((s) => s.id === sessionId)
					: findSessionForParticipantName(participantName, sessions);
				// A vanished agent counts as free, matching the delegation rule: an
				// agent we cannot probe is never treated as busy.
				if (session?.isBusy !== true) return { outcome: 'free', session };
				const chat = await loadGroupChat(groupChatId);
				if (token.cancelled) return { outcome: 'cancelled' };
				if (chat && !requiresIdleParticipants(chat)) return { outcome: 'released', session };
				if (Date.now() >= deadline) return { outcome: 'timeout', session };
				await waitForNextAvailabilityCheck();
			}
		} finally {
			tokens.delete(token);
			if (tokens.size === 0 && queuedDelegationTokens.get(groupChatId) === tokens) {
				queuedDelegationTokens.delete(groupChatId);
			}
		}
	}

	/**
	 * Marks a participant as done and, when it was the last one the room was waiting
	 * on, moves the turn along (spawning moderator synthesis or settling to idle).
	 * Shared by normal exits, autorun completion, timeouts, and queued delegations.
	 */
	async function finishParticipantTurn(
		groupChatId: string,
		participantName: string,
		launcher: GroupChatLauncher | undefined,
		opts: { operation: string; notifyOnError?: boolean; expectedRoundGen?: number }
	): Promise<void> {
		const isLast = markParticipantResponded(groupChatId, participantName, opts.expectedRoundGen);
		if (!isLast) return;
		// While THIS round's fan-out is still settling, the fan-out owns round completion so
		// a fast Auto Run or sibling exiting cannot start synthesis prematurely or twice.
		if (activeFanouts.get(groupChatId) === (roundGeneration.get(groupChatId) ?? 0)) return;
		// The room is done either way. Whether synthesis can run is a separate
		// question from whether the room is still working.
		if (launcher) {
			logger.info(
				'[GroupChat] All participants responded, spawning moderator synthesis',
				'ProcessListener',
				{ groupChatId }
			);
			await spawnModeratorSynthesis(groupChatId, launcher).catch((err) => {
				logger.error('Failed to spawn moderator synthesis', LOG_CONTEXT, {
					error: err,
					groupChatId,
					participantName,
					operation: opts.operation,
				});
				settleGroupChatToIdle(groupChatId);
				if (opts.notifyOnError) {
					emitSystemMessage(
						groupChatId,
						`⚠️ Synthesis failed. You can send another message to continue.`
					);
				}
				captureException(err, { operation: opts.operation, groupChatId, participantName });
			});
		} else {
			settleGroupChatToIdle(groupChatId);
		}
	}

	/** Posts a system line to the chat and to the log the moderator reads back. */
	async function announceToChat(
		groupChatId: string,
		logPath: string,
		content: string
	): Promise<void> {
		// Appended to the log as well as emitted: the moderator reads recent log
		// lines as context, so this is how it learns what happened to the handoff.
		await appendToLog(logPath, 'system', content);
		emitSystemMessage(groupChatId, content);
	}

	/**
	 * Report @mentions that match no participant and no agent. Before this, such a
	 * mention did nothing and said nothing, so a misread name looked like an agent
	 * that ignored the chat.
	 *
	 * Every unmatched mention is logged. Only the user's own message also gets a
	 * line in the chat: moderator prose often holds literal @tokens (`@example`,
	 * decorators), and commit 600b4b9ed1 removed the chat warning for those on
	 * purpose.
	 */
	async function warnAboutUnmatchedMentions(
		groupChatId: string,
		logPath: string,
		text: string,
		knownNames: readonly string[],
		source: 'user' | 'moderator'
	): Promise<void> {
		const unmatched = findUnmatchedMentions(text, knownNames);
		if (unmatched.length === 0) return;
		logger.warn(`Group chat ${source} @mention matched no agent`, LOG_CONTEXT, {
			groupChatId,
			unmatched,
		});
		if (source !== 'user') return;
		const list = unmatched.map((name) => `@${name}`).join(', ');
		await announceToChat(
			groupChatId,
			logPath,
			`⚠️ No agent matches ${list}. Mention an agent by its name as shown in the Left Bar, with spaces written as hyphens.`
		);
	}

	/**
	 * Add a Maestro agent to a group chat as a participant, carrying its cwd,
	 * model, custom args, env and SSH config, and linking it by GUID. The one path
	 * every add takes: a user @mention, a moderator @mention, and
	 * `maestro-cli group-chat add`.
	 */
	async function addParticipantFromSession(
		groupChatId: string,
		session: GroupChatSessionInfo
	): Promise<GroupChatParticipant> {
		const participant = await addParticipant(groupChatId, session.name, session.toolType, {
			sourceSessionId: session.id,
			customModel: session.customModel,
			customArgs: session.customArgs,
			customEnvVars: session.customEnvVars,
			sshRemoteName: session.sshRemoteName,
			sshRemoteConfig: session.sshRemoteConfig,
		});

		// Emit participant changed event so UI updates
		const updatedChat = await loadGroupChat(groupChatId);
		if (updatedChat) {
			events.participantsChanged(groupChatId, updatedChat.participants);
		}
		return participant;
	}

	/**
	 * Add the agent with this exact GUID to a group chat, without an @mention.
	 * Backs `maestro-cli group-chat add`. Posts a system line so the moderator,
	 * which reads the log, learns the agent joined.
	 */
	async function addParticipantByAgentId(
		groupChatId: string,
		agentId: string
	): Promise<AddParticipantByAgentIdResult> {
		const chat = await loadGroupChat(groupChatId);
		if (!chat) throw new Error(`Group chat not found: ${groupChatId}`);
		const sessions = agents.list();
		const session = sessions.find((s) => s.id === agentId);
		if (!session) throw new Error(`No agent with ID ${agentId}`);
		if (session.toolType === 'terminal') {
			throw new Error(`Agent ${session.name} is a terminal agent and cannot join a group chat`);
		}

		await backfillParticipantSourceIds(groupChatId, chat, sessions);
		const refreshed = (await loadGroupChat(groupChatId)) ?? chat;
		const existing = refreshed.participants.find((p) => p.sourceSessionId === session.id);
		if (existing) return { participant: existing, alreadyMember: true };

		const participant = await addParticipantFromSession(groupChatId, session);
		const peerNames = [...refreshed.participants.map((p) => p.name), participant.name];
		await announceToChat(
			groupChatId,
			refreshed.logPath,
			`@${getMentionNameForContext(participant.name, peerNames)} joined the chat.`
		);
		return { participant, alreadyMember: false };
	}

	/**
	 * Migration for chats saved before participants carried `sourceSessionId`:
	 * link each such participant to the agent its name matches (conservatively,
	 * see `findSessionForParticipantName`), once, so later lookups go by GUID and
	 * survive a rename. A participant whose agent was renamed or deleted before
	 * this ran stays unlinked and keeps resolving by name.
	 */
	async function backfillParticipantSourceIds(
		groupChatId: string,
		chat: { participants: readonly GroupChatParticipant[] },
		sessions: readonly GroupChatSessionInfo[]
	): Promise<boolean> {
		const unlinked = chat.participants.filter((p) => !p.sourceSessionId);
		if (unlinked.length === 0) {
			return false;
		}
		const addable = sessions.filter((s) => s.toolType !== 'terminal');
		const linked = new Set(chat.participants.map((p) => p.sourceSessionId).filter(Boolean));
		let updatedAny = false;
		for (const participant of unlinked) {
			const session = findSessionForParticipantName(participant.name, addable);
			if (!session || linked.has(session.id)) continue;
			linked.add(session.id);
			try {
				await updateParticipant(groupChatId, participant.name, { sourceSessionId: session.id });
				updatedAny = true;
			} catch (error) {
				// The participant was removed between load and write; nothing to link.
				logger.warn('Could not link group chat participant to its agent', LOG_CONTEXT, {
					groupChatId,
					participantName: participant.name,
					error: String(error),
				});
			}
		}
		return updatedAny;
	}

	/**
	 * Tells the chat (and, through the log, the moderator's next turn) which agents
	 * the turn is holding for. Emitted once per moderator turn rather than once per
	 * agent, so a fan-out to three busy agents is one line rather than three.
	 */
	async function reportQueuedForBusyAgents(
		groupChatId: string,
		logPath: string,
		queued: string[]
	): Promise<void> {
		if (queued.length === 0) return;
		const names = queued.map((name) => `@${normalizeMentionName(name)}`).join(', ');
		const content =
			`⏳ Waiting for ${names} - ${queued.length === 1 ? 'that agent is' : 'those agents are'} busy with ` +
			`their own work right now. This chat only engages agents that are free, so the request goes in ` +
			`as soon as they finish. Turn that off in Edit Group Chat to interrupt them instead.`;
		await announceToChat(groupChatId, logPath, content);
	}

	/**
	 * Parks a delegation until the participant's agent goes idle, then delivers it.
	 *
	 * The participant is registered as pending BEFORE the wait starts, so the room
	 * stays on 'agent-working' and the synthesis round waits for a reply that has
	 * not been handed out yet. The wait itself is deliberately not awaited by the
	 * caller: a moderator turn that fans out to a busy agent and a free one must
	 * not hold the free one hostage.
	 */
	function queueDelegationUntilAgentIsFree(opts: {
		groupChatId: string;
		logPath: string;
		participantName: string;
		sessionId: string | undefined;
		participantsToRespond: Set<string>;
		launcher: GroupChatLauncher | undefined;
		deliver: (session: GroupChatSessionInfo | undefined) => Promise<boolean>;
	}): void {
		const { groupChatId, logPath, participantName, participantsToRespond } = opts;
		const myRoundGen = roundGeneration.get(groupChatId) ?? 0;
		const isCancelled = (): boolean => (roundGeneration.get(groupChatId) ?? 0) !== myRoundGen;

		trackPendingParticipant(groupChatId, participantsToRespond, participantName);
		events.participantState(groupChatId, participantName, 'working');
		if (participantsToRespond.size === 1) {
			events.stateChange(groupChatId, 'agent-working');
		}

		void (async () => {
			const { outcome, session } = await waitForAgentToFree(
				groupChatId,
				participantName,
				opts.sessionId
			);
			// The chat was stopped or deleted while we waited - the pending set is
			// already gone, so there is nothing to close out and nobody to tell.
			if (outcome === 'cancelled' || isCancelled()) return;

			if (outcome === 'released') {
				// Logged like the original "Waiting for" line, so the moderator's next
				// turn knows the agent was interrupted rather than found free.
				await announceToChat(
					groupChatId,
					logPath,
					`▶️ No longer waiting for @${normalizeMentionName(participantName)} - this chat now ` +
						`hands work to busy agents, so the request goes in now.`
				);
				if (isCancelled()) return;
			}

			if (outcome === 'free' || outcome === 'released') {
				try {
					if (await opts.deliver(session)) return;
				} catch (error) {
					if (isCancelled()) return;
					logger.error(`Failed to deliver queued delegation to ${participantName}`, LOG_CONTEXT, {
						error,
						groupChatId,
					});
					captureException(error, {
						operation: 'groupChat:deliverQueuedDelegation',
						groupChatId,
						participantName,
					});
				}
				// If the round was cancelled during delivery, stop silently without
				// announcing failure or touching a replacement round's pending entry.
				if (isCancelled()) return;
				await announceToChat(
					groupChatId,
					logPath,
					`⚠️ @${normalizeMentionName(participantName)} freed up but could not be started.`
				);
			} else {
				await announceToChat(
					groupChatId,
					logPath,
					`⏳ Gave up waiting for @${normalizeMentionName(participantName)} after ` +
						`${QUEUED_DELEGATION_MAX_WAIT_MS / 60000} minutes - that agent is still busy with its own work.`
				);
			}

			if (isCancelled()) return;
			events.participantState(groupChatId, participantName, 'idle');
			void finishParticipantTurn(groupChatId, participantName, opts.launcher, {
				operation: 'groupChat:spawnSynthesisAfterQueuedDelegation',
				expectedRoundGen: myRoundGen,
			});
		})();
	}

	/**
	 * Routes a moderator response, forwarding to mentioned agents.
	 *
	 * - Logs the message as coming from 'moderator'
	 * - Extracts @mentions and auto-adds new participants from available sessions
	 * - Forwards message to mentioned participants
	 *
	 * @param groupChatId - The ID of the group chat
	 * @param message - The message from the moderator
	 * @param launcher - How to start participant turns (optional)
	 * @param readOnly - Optional flag indicating read-only mode (propagates to participants)
	 */
	async function routeModeratorResponse(
		groupChatId: string,
		message: string,
		launcher?: GroupChatLauncher,
		readOnly?: boolean,
		routingOpts?: {
			expectedRoundGen?: number;
			isSynthesis?: boolean;
			releaseExitOwner?: () => void;
		}
	): Promise<void> {
		logger.debug(`[GroupChat:Debug] ========== ROUTE MODERATOR RESPONSE ==========`);
		logger.debug(`[GroupChat:Debug] Group Chat ID: ${groupChatId}`);
		logger.debug(`[GroupChat:Debug] Message length: ${message.length}`);
		logger.debug(
			`[GroupChat:Debug] Message preview: "${message.substring(0, 300)}${message.length > 300 ? '...' : ''}"`
		);
		logger.debug(`[GroupChat:Debug] Read-only: ${readOnly ?? false}`);

		const myRoundGen = routingOpts?.expectedRoundGen ?? roundGeneration.get(groupChatId) ?? 0;
		const isRoundCancelled = (): boolean => (roundGeneration.get(groupChatId) ?? 0) !== myRoundGen;
		const isSynthesisRound =
			routingOpts?.isSynthesis ??
			(() => {
				const activeModProcessId = runningModeratorTurns.get(groupChatId)?.processId;
				return activeModProcessId ? synthesisProcessIds.delete(activeModProcessId) : false;
			})();

		let chat = await loadGroupChat(groupChatId);
		if (isRoundCancelled()) return;
		if (!chat) {
			// Benign race: the group chat was deleted while a moderator process was still
			// running. The exit handler routes here on process exit; nothing left to do.
			logger.info(
				`[GroupChat] Skipping moderator routing - chat ${groupChatId} no longer exists`,
				'GroupChatRouter'
			);
			return;
		}

		logger.debug(`[GroupChat:Debug] Chat loaded: "${chat.name}"`);

		// A plan or a stage directive is the workflow's: it posts the reply itself, and
		// either the room settles or the next stage's moderator turn starts.
		const workflowStep = await workflows.onModeratorResponse(
			chat,
			message,
			readOnly ?? getGroupChatReadOnlyState(groupChatId)
		);
		if (isRoundCancelled()) return;
		if (workflowStep.kind !== 'continue') {
			pendingExplicitParticipantHandoffs.delete(groupChatId);
			if (workflowStep.kind === 'next-stage' && launcher) {
				routingOpts?.releaseExitOwner?.();
				await spawnModeratorSynthesis(groupChatId, launcher);
			} else {
				settleGroupChatToIdle(groupChatId);
			}
			return;
		}

		// Strip internal !autorun directives from the message before logging/display.
		// These are machine-to-machine commands; storing them in the chat log causes
		// the synthesis moderator to see them in history and potentially re-trigger them.
		const moderatorSessions = agents.list();
		if (await backfillParticipantSourceIds(groupChatId, chat, moderatorSessions)) {
			chat = (await loadGroupChat(groupChatId)) ?? chat;
		}
		const moderatorKnownNames = mentionableNames(chat.participants, moderatorSessions);
		const { autoRunDirectives, cleanedText: displayMessage } = extractAutoRunDirectives(
			message,
			moderatorKnownNames
		);

		// Only persist/emit the moderator message if it has visible content after stripping directives
		const shouldPersistModeratorMessage = displayMessage.trim().length > 0;

		// The moderator history entry is written at the end of this function, once we know
		// whether this turn delegated work to participants ('delegation'), was a synthesis
		// summary ('synthesis'), or was a plain final response ('response').

		// Extract ALL mentions from the message
		const allMentions = extractAllMentions(message, moderatorKnownNames);
		logger.debug(`[GroupChat:Debug] Extracted @mentions: ${allMentions.join(', ') || '(none)'}`);

		// Check for mentions that aren't already participants but match available sessions
		let addedModeratorParticipants = false;
		if (launcher) {
			addedModeratorParticipants = await autoAddMentionedParticipants(
				groupChatId,
				allMentions,
				chat.participants,
				moderatorSessions,
				{ source: 'moderator', respectRecentRemoval: true }
			);
		}

		// Reload chat only if auto-add changed the participant roster.
		const updatedChat = addedModeratorParticipants ? await loadGroupChat(groupChatId) : chat;
		if (!updatedChat) {
			logger.debug(`[GroupChat:Debug] WARNING: Could not reload chat after participant updates`);
			return;
		}

		const mentions = extractMentions(message, updatedChat.participants, moderatorSessions);
		logger.debug(
			`[GroupChat:Debug] Valid participant mentions found: ${mentions.join(', ') || '(none)'}`
		);
		await workflows.noteOffRosterMentions(updatedChat, mentions);

		const pendingExplicitHandoff = pendingExplicitParticipantHandoffs.get(groupChatId);
		// `extractMentions` has already resolved these names against the live participant
		// list. When the user explicitly addressed participants, require the full set:
		// accepting a partial match would silently drop the omitted participant while
		// clearing the pending validation state.
		const hasExecutableHandoff = pendingExplicitHandoff
			? pendingExplicitHandoff.participantNames.every((name) => mentions.includes(name))
			: mentions.length > 0;
		if (pendingExplicitHandoff && !hasExecutableHandoff) {
			const participantMentionNames = pendingExplicitHandoff.participantNames.map((name) =>
				getMentionNameForContext(
					name,
					updatedChat.participants.map((participant) => participant.name)
				)
			);

			if (!pendingExplicitHandoff.retryAttempted && launcher) {
				pendingExplicitHandoff.retryAttempted = true;
				logger.warn(
					'Moderator omitted one or more explicitly addressed participants; retrying once',
					LOG_CONTEXT,
					{
						groupChatId,
						participantNames: pendingExplicitHandoff.participantNames,
					}
				);

				try {
					routingOpts?.releaseExitOwner?.();
					await routeUserMessage(
						groupChatId,
						pendingExplicitHandoff.message,
						launcher,
						pendingExplicitHandoff.readOnly,
						undefined,
						{
							previousResponse: displayMessage || message,
							participantNames: pendingExplicitHandoff.participantNames,
							savedImageFilenames: pendingExplicitHandoff.savedImageFilenames,
						}
					);
					return;
				} catch (error) {
					logger.error('Failed to spawn moderator routing retry', LOG_CONTEXT, {
						error,
						groupChatId,
					});
					captureException(error, {
						operation: 'groupChat:spawnModeratorRoutingRetry',
						groupChatId,
					});
				}
			}

			pendingExplicitParticipantHandoffs.delete(groupChatId);
			const names = participantMentionNames.map((name) => `@${name}`).join(', ');
			const errorMessage = pendingExplicitHandoff.retryAttempted
				? `⚠️ The moderator still did not produce an executable handoff for ${names} after one retry. No participant processes were started.`
				: `⚠️ The moderator did not produce an executable handoff for ${names}. No participant processes were started.`;
			await announceToChat(groupChatId, updatedChat.logPath, errorMessage);
			await recordGroupChatHistory(groupChatId, {
				timestamp: Date.now(),
				summary: 'Moderator failed to route explicitly addressed participants.',
				participantName: 'Moderator',
				participantColor: '#808080',
				type: 'error',
				fullResponse: displayMessage || message,
			});
			settleGroupChatToIdle(groupChatId);
			return;
		}

		if (hasExecutableHandoff) {
			pendingExplicitParticipantHandoffs.delete(groupChatId);
		}

		if (shouldPersistModeratorMessage) {
			// Persist only after validating an explicitly requested handoff. A prose-only
			// acknowledgement is retried or rejected instead of appearing as a final answer.
			await appendToLog(chat.logPath, 'moderator', displayMessage);
			logger.debug(`[GroupChat:Debug] Message appended to log`);

			const moderatorMessage: GroupChatRoomMessage = {
				timestamp: new Date().toISOString(),
				from: 'moderator',
				content: displayMessage,
			};
			events.message(groupChatId, moderatorMessage);
			logger.debug(`[GroupChat:Debug] Emitted moderator message to renderer`);

			await warnAboutUnmatchedMentions(
				groupChatId,
				chat.logPath,
				displayMessage,
				mentionableNames(updatedChat.participants, agents.list()),
				'moderator'
			);
		}

		// Track participants that will need to respond for synthesis round
		const participantsToRespond = new Set<string>();
		const autoRunParticipantNames = new Set<string>();
		let moderatorHistoryRecorded = false;
		let synthesisStartedByFanout = false;

		const recordModeratorHistoryNow = async (isDelegation: boolean): Promise<void> => {
			if (!shouldPersistModeratorMessage || moderatorHistoryRecorded) return;
			moderatorHistoryRecorded = true;
			const moderatorEntryType = isSynthesisRound
				? 'synthesis'
				: isDelegation
					? 'delegation'
					: 'response';
			await recordGroupChatHistory(groupChatId, {
				timestamp: Date.now(),
				summary: extractFirstSentence(displayMessage),
				participantName: 'Moderator',
				participantColor: '#808080', // Gray for moderator
				type: moderatorEntryType,
				fullResponse: displayMessage,
			});
		};

		// Agents whose handoff is parked until they finish what they are doing.
		// Reported once after the delegation loops below.
		const busyQueuedParticipants: string[] = [];
		let acceptedAnyWork = false;
		if (isRoundCancelled()) return;

		// Use the !autorun directives already extracted above (same `message` input)
		if (autoRunDirectives.length > 0) {
			logger.debug(
				`[GroupChat:Debug] Found !autorun directives for: ${autoRunDirectives.map((d) => (d.filename ? `${d.participantName}:${d.filename}` : d.participantName)).join(', ')}`
			);
		}

		// Own round completion across the ENTIRE dispatch phase (Auto Run triggers,
		// busy-agent queues, and parallel participant spawns) keyed by `myRoundGen`
		// so a fast Auto Run or sibling finishing during async prep can never trigger
		// premature synthesis, and a cancelled fan-out can never clear a replacement's flag.
		activeFanouts.set(groupChatId, myRoundGen);
		try {
			// Trigger Auto Run for participants via the renderer's batch processor
			// This delegates to the renderer so the full useBatchProcessor pipeline runs:
			// progress indicators, multi-document sequencing, task checking, achievements, etc.
			if (autoRunDirectives.length > 0 && !isRoundCancelled()) {
				logger.debug(`[GroupChat:Debug] ========== TRIGGERING AUTORUN VIA RENDERER ==========`);
				const sessions = agents.list();

				// Hands one Auto Run to the renderer's batch processor. Returns whether it
				// actually started, so a delegation parked behind a busy agent can replay
				// it later and still be closed out if it turns out to be unrunnable.
				const startAutoRunFor = (
					participant: GroupChatParticipant,
					matchingSession: GroupChatSessionInfo | undefined,
					targetFilename: string | undefined
				): boolean => {
					if (isRoundCancelled()) return false;
					if (!matchingSession?.autoRunFolderPath) {
						console.warn(
							`[GroupChat:Debug] No autoRunFolderPath configured for ${participant.name} - skipping`
						);
						emitSystemMessage(
							groupChatId,
							`⚠️ No Auto Run folder configured for @${participant.name}. Open the agent in Maestro, go to the Auto Run tab, and configure a folder first.`
						);
						return false;
					}

					// Emit event to renderer - the renderer will call startBatchRun via useBatchProcessor.
					// When the batch completes, the renderer calls groupChat:reportAutoRunComplete which
					// invokes routeAgentResponse to trigger the synthesis round.
					events.participantState(groupChatId, participant.name, 'working');
					// Register in the global pending map BEFORE emitting the trigger event to the renderer.
					// The renderer's batch processor could complete and call reportAutoRunComplete
					// before the post-loop registration - this prevents that race.
					trackPendingParticipant(groupChatId, participantsToRespond, participant.name);
					setParticipantResponseTimeout(groupChatId, participant.name, launcher);
					// Track as autorun so timeout path only emits batch-complete for autorun participants
					if (!autoRunParticipantTracker.has(groupChatId)) {
						autoRunParticipantTracker.set(groupChatId, new Set());
					}
					autoRunParticipantTracker.get(groupChatId)!.add(participant.name);
					// Emit 'agent-working' on first participant so UI indicators activate immediately
					if (participantsToRespond.size === 1) {
						events.stateChange(groupChatId, 'agent-working');
						logger.debug(`[GroupChat:Debug] Emitted state change: agent-working`);
					}
					// Now emit the trigger - renderer will start the batch run
					events.autoRunTriggered(
						groupChatId,
						participant.name,
						targetFilename,
						matchingSession.id
					);
					logger.debug(
						`[GroupChat:Debug] Emitted autoRunTriggered for @${participant.name}${targetFilename ? `:${targetFilename}` : ''} in chat ${groupChatId}`
					);
					return true;
				};

				for (const directive of autoRunDirectives) {
					if (isRoundCancelled()) break;
					const { participantName: autoRunName, filename: targetFilename } = directive;
					const participant = findParticipantForMention(
						autoRunName,
						updatedChat.participants,
						sessions
					);
					if (!participant) {
						console.warn(
							`[GroupChat:Debug] Autorun participant ${autoRunName} not found in chat - skipping`
						);
						emitSystemMessage(
							groupChatId,
							`⚠️ Could not find participant @${autoRunName} for !autorun. Make sure the agent is added to the group chat.`
						);
						continue;
					}

					// Multiple aliases can resolve to the same canonical participant
					// (e.g. "@CIA-Agent-Super-Cool" and "@CIA-Agent-(Super-Cool)").
					// extractAutoRunDirectives only dedupes raw aliases, so guard here to
					// avoid emitting duplicate autoRunTriggered events for one agent. The set
					// is also what keeps an !autorun target from being spawned a second time
					// as an ordinary @mention below.
					if (autoRunParticipantNames.has(participant.name)) {
						continue;
					}
					autoRunParticipantNames.add(participant.name);

					const matchingSession = findParticipantSourceAgent(participant, sessions);

					// An Auto Run batch runs INSIDE the user's agent, so a busy agent is an
					// even harder conflict here than a participant spawn is. Hold the batch
					// until that agent is done rather than dropping it.
					if (isDelegationBlockedByBusyAgent(updatedChat, matchingSession)) {
						logger.info(`Queuing !autorun for busy agent @${participant.name}`, LOG_CONTEXT, {
							groupChatId,
						});
						busyQueuedParticipants.push(participant.name);
						acceptedAnyWork = true;
						queueDelegationUntilAgentIsFree({
							groupChatId,
							logPath: updatedChat.logPath,
							participantName: participant.name,
							sessionId: matchingSession?.id,
							participantsToRespond,
							launcher,
							deliver: async (freedSession) =>
								startAutoRunFor(participant, freedSession ?? matchingSession, targetFilename),
						});
						continue;
					}

					if (startAutoRunFor(participant, matchingSession, targetFilename)) {
						acceptedAnyWork = true;
					}
				}
				logger.debug(`[GroupChat:Debug] =================================================`);
			}

			// Spawn batch processes for each mentioned participant (exclude autorun participants)
			const mentionsToSpawn = mentions.filter((name) => !autoRunParticipantNames.has(name));
			if (launcher && mentionsToSpawn.length > 0 && !isRoundCancelled()) {
				// Captured once: TypeScript does not carry the narrowing above into the
				// delivery closure below, and that closure may also run long after this
				// turn returns, when a queued delegation's agent finally frees up.
				const activeLauncher: GroupChatLauncher = launcher;
				logger.debug(`[GroupChat:Debug] ========== SPAWNING PARTICIPANT AGENTS ==========`);
				logger.debug(`[GroupChat:Debug] Will spawn ${mentionsToSpawn.length} participant agent(s)`);

				// Get available sessions for cwd lookup
				const sessions = agents.list();

				// Get chat history for context (O(1) cached read). Exclude the moderator handoff
				// message we just appended above so participants do not receive it twice (once raw
				// in history with other agents' instructions, and again sliced in Moderator's Request).
				const chatHistory = await readLog(updatedChat.logPath);
				if (!isRoundCancelled()) {
					const lastEntry = chatHistory[chatHistory.length - 1];
					const historyBeforeHandoff =
						shouldPersistModeratorMessage &&
						lastEntry?.from === 'moderator' &&
						lastEntry.content === displayMessage
							? chatHistory.slice(0, -1)
							: chatHistory;
					const fullHistoryContext = formatParticipantHistoryContext(historyBeforeHandoff);

					// One participant's delegation, from agent resolution through spawn. Lives
					// as a closure so a delegation held back by a busy agent can be replayed
					// verbatim later, once that agent frees up, without re-deriving the whole
					// turn's context. Returns whether the participant was actually started.
					const deliverToParticipant = async (
						participant: GroupChatParticipant,
						matchingSession: GroupChatSessionInfo | undefined,
						cwd: string,
						preRegistered = false
					): Promise<boolean> => {
						const participantName = participant.name;
						const removePreRegistered = (): void => {
							if (!preRegistered) return;
							// Never touch room-scoped pending sets or timeouts after cancellation:
							// clearPendingParticipants already cleared our round, and anything present
							// now belongs to a replacement round.
							if (isRoundCancelled() || pendingRoundGen.get(groupChatId) !== myRoundGen) return;
							clearParticipantResponseTimeout(groupChatId, participantName);
							participantsToRespond.delete(participantName);
							const live = pendingParticipantResponses.get(groupChatId);
							if (live) {
								live.delete(participantName);
								if (live.size === 0) {
									pendingParticipantResponses.delete(groupChatId);
									pendingRoundGen.delete(groupChatId);
								}
							}
						};

						try {
							if (isRoundCancelled()) {
								removePreRegistered();
								return false;
							}
							const agent = await activeLauncher.resolveAgent(participant.agentId);
							if (isRoundCancelled()) {
								removePreRegistered();
								return false;
							}
							if (!canSpawnGroupChatAgent(agent, matchingSession?.sshRemoteConfig)) {
								logger.error(
									`[GroupChat:Debug] ERROR: Agent '${participant.agentId}' not available for ${participantName}`
								);
								removePreRegistered();
								return false;
							}

							const isResume = Boolean(participant.agentSessionId && agent.resumeArgs);
							// Hosted Grok suppresses provider resume; keep full history for Grok turns.
							const canResumeDelta = isResume && participant.agentId !== 'grok';
							const watermarkKey = `${groupChatId}:${participantName}`;
							const watermark = canResumeDelta
								? participantLogWatermarks.get(watermarkKey)
								: undefined;
							const historyContext =
								watermark !== undefined && watermark <= historyBeforeHandoff.length
									? formatParticipantHistoryContext(historyBeforeHandoff.slice(watermark))
									: fullHistoryContext;
							const scopedMessage = scopeMessageForParticipant(
								message,
								participantName,
								updatedChat.participants,
								sessions
							);
							const participantPrompt = buildParticipantPrompt({
								templateId: isResume
									? 'group-chat-participant-continuation'
									: 'group-chat-participant-request',
								participantName,
								chatName: updatedChat.name,
								groupChatId,
								historyContext,
								message: scopedMessage,
								readOnly: readOnly ?? false,
								hasAutoRunFolder: Boolean(matchingSession?.autoRunFolderPath),
							});
							const sessionId = `group-chat-${groupChatId}-participant-${participantName}-${nextProcessTimestamp()}`;

							if (isRoundCancelled()) {
								removePreRegistered();
								return false;
							}
							const spawnResult = await spawnParticipantTurn({
								groupChatId,
								participant,
								matchingSession,
								cwd,
								agent,
								launcher: activeLauncher,
								prompt: participantPrompt,
								sessionId,
								readOnly: readOnly ?? false,
								agentSessionId: participant.agentSessionId,
								isResume,
								debugLabel: `participant: ${participantName}`,
								isCancelled: isRoundCancelled,
							});
							if ('cancelled' in spawnResult && spawnResult.cancelled) {
								removePreRegistered();
								return false;
							}
							// A start that is refused without throwing (an unusable working directory) is
							// still a failed start. Carrying on would register a participant nobody is
							// running and leave the room waiting for it until its silence budget fires.
							if (spawnResult?.success === false) {
								throw new Error(spawnResult.error ?? `Could not start ${participantName}`);
							}
							// If Stop All arrived while runner.start() was awaiting, kill the newly
							// spawned process immediately and skip all registration / watermark updates.
							if (isRoundCancelled()) {
								stoppedParticipantTurns.add(sessionId);
								killTimedOutSession(
									sessionId,
									activeLauncher.runner,
									`participant ${participantName}`
								);
								if (pendingRoundGen.get(groupChatId) === myRoundGen) {
									events.participantState(groupChatId, participantName, 'idle');
								}
								return false;
							}
							participantTurnRoundGen.set(sessionId, myRoundGen);
							pendingParticipantWatermarks.set(sessionId, chatHistory.length);
							setActiveParticipantSession(groupChatId, participantName, sessionId);

							// Register this participant in the global pending map when not already pre-registered.
							if (!preRegistered) {
								trackPendingParticipant(groupChatId, participantsToRespond, participantName);
								if (participantsToRespond.size === 1) {
									events.stateChange(groupChatId, 'agent-working');
								}
							}
							setParticipantResponseTimeout(groupChatId, participantName, activeLauncher);
							return true;
						} catch (error) {
							logger.error(`Failed to spawn participant ${participantName}`, LOG_CONTEXT, {
								error,
								groupChatId,
							});
							captureException(error, {
								operation: 'groupChat:spawnParticipant',
								participantName,
								groupChatId,
							});
							removePreRegistered();
							// The card was set to 'working' before the start; nothing will ever reset it.
							events.participantState(groupChatId, participantName, 'idle');
							await recordGroupChatHistory(groupChatId, {
								timestamp: Date.now(),
								summary: `Failed to start ${participantName}.`,
								participantName,
								participantColor: participant.color || '#808080',
								type: 'error',
							});
							return false;
						}
					};

					const readyDeliveries: Array<{
						participant: GroupChatParticipant;
						matchingSession: GroupChatSessionInfo | undefined;
						cwd: string;
					}> = [];

					for (const participantName of mentionsToSpawn) {
						logger.debug(`[GroupChat:Debug] --- Preparing participant: @${participantName} ---`);

						// Find the participant info
						const participant = updatedChat.participants.find((p) => p.name === participantName);
						if (!participant) {
							console.warn(
								`[GroupChat:Debug] Participant ${participantName} not found in chat - skipping`
							);
							continue;
						}

						logger.debug(`[GroupChat:Debug] Participant agent ID: ${participant.agentId}`);

						// Find matching session to get cwd
						const matchingSession = findParticipantSourceAgent(participant, sessions);
						const cwd = matchingSession?.cwd || os.homedir();
						logger.debug(`[GroupChat:Debug] CWD for participant: ${cwd}`);

						// Rather than run a second process in a working directory the user's own
						// conversation is already writing to, hold the handoff and deliver it
						// when that agent finishes.
						if (isDelegationBlockedByBusyAgent(updatedChat, matchingSession)) {
							logger.info(`Queuing delegation to busy agent @${participantName}`, LOG_CONTEXT, {
								groupChatId,
							});
							busyQueuedParticipants.push(participantName);
							acceptedAnyWork = true;
							queueDelegationUntilAgentIsFree({
								groupChatId,
								logPath: updatedChat.logPath,
								participantName,
								sessionId: matchingSession?.id,
								participantsToRespond,
								launcher,
								deliver: (freedSession) =>
									deliverToParticipant(
										participant,
										freedSession ?? matchingSession,
										freedSession?.cwd || cwd
									),
							});
							continue;
						}

						readyDeliveries.push({ participant, matchingSession, cwd });
					}

					// Pre-register every ready participant BEFORE parallel spawn begins so a fast
					// participant exiting first can never observe an empty pending set and launch
					// synthesis before its siblings finish spawning. Also close out the moderator's
					// delegation history entry before spawning so synthesis cannot steal its metrics.
					if (readyDeliveries.length > 0 && !isRoundCancelled()) {
						const hadPendingBefore = participantsToRespond.size > 0;
						for (const { participant } of readyDeliveries) {
							trackPendingParticipant(groupChatId, participantsToRespond, participant.name);
						}
						if (!hadPendingBefore && participantsToRespond.size > 0) {
							events.stateChange(groupChatId, 'agent-working');
						}
						await recordModeratorHistoryNow(true);

						const outcomes = await Promise.allSettled(
							readyDeliveries.map(({ participant, matchingSession, cwd }) =>
								deliverToParticipant(participant, matchingSession, cwd, true)
							)
						);
						const startedCount = outcomes.filter(
							(r) => r.status === 'fulfilled' && r.value === true
						).length;
						if (startedCount > 0) acceptedAnyWork = true;
					}
				}
				logger.debug(`[GroupChat:Debug] =================================================`);
			}
		} finally {
			if (activeFanouts.get(groupChatId) === myRoundGen) {
				activeFanouts.delete(groupChatId);
			}
		}

		// Single owner for round completion while fan-out was active: if work was accepted
		// (Auto Run, queued, or parallel participants), the round was not cancelled, and
		// zero pending participants or active busy-queue waiters remain, launch synthesis once.
		const hasActiveQueuedWaiters = (queuedDelegationTokens.get(groupChatId)?.size ?? 0) > 0;
		if (
			acceptedAnyWork &&
			!isRoundCancelled() &&
			!pendingParticipantResponses.has(groupChatId) &&
			!hasActiveQueuedWaiters &&
			launcher
		) {
			synthesisStartedByFanout = true;
			routingOpts?.releaseExitOwner?.();
			await spawnModeratorSynthesis(groupChatId, launcher).catch((err) => {
				logger.error('Failed to spawn moderator synthesis after fan-out', LOG_CONTEXT, {
					error: err,
					groupChatId,
				});
				settleRoomIfUnowned(groupChatId);
				captureException(err, {
					operation: 'groupChat:spawnSynthesisAfterPartialFanOut',
					groupChatId,
				});
			});
		}

		if (acceptedAnyWork || participantsToRespond.size > 0) {
			// Pending participants (including queued busy-agent waiters) now own the room.
			// Release the moderator exit token before the awaits below so if the last
			// participant finishes here and its synthesis is refused, cleanup settles cleanly.
			routingOpts?.releaseExitOwner?.();
		}

		// Tell the chat about anything that is waiting on a busy agent. Done before
		// the lifecycle cleanup below so the note lands in the log ahead of the turn
		// settling, whether or not any other participant was engaged.
		if (!isRoundCancelled()) {
			await reportQueuedForBusyAgents(groupChatId, updatedChat.logPath, busyQueuedParticipants);
		}

		// Add history entry for the moderator turn if not already recorded ahead of fan-out.
		await recordModeratorHistoryNow(acceptedAnyWork || participantsToRespond.size > 0);

		// If no actionable participant work was started (all directives invalid/skipped, no mentions),
		// clean up lifecycle state so power blocks don't leak. Skip when fan-out already launched
		// synthesis or when the round was cancelled by Stop All.
		const idleStep =
			!synthesisStartedByFanout &&
			!acceptedAnyWork &&
			!isRoundCancelled() &&
			participantsToRespond.size === 0 &&
			launcher
				? await workflows.onIdleModeratorTurn(updatedChat, {
						autoRunAttempted: autoRunDirectives.length > 0,
						queuedForBusyAgents: busyQueuedParticipants.length > 0,
					})
				: ({ kind: 'none' } as const);
		if (idleStep.kind === 'retry' && launcher) {
			routingOpts?.releaseExitOwner?.();
			await spawnModeratorSynthesis(groupChatId, launcher, idleStep.correction);
		} else if (
			!synthesisStartedByFanout &&
			!acceptedAnyWork &&
			!isRoundCancelled() &&
			participantsToRespond.size === 0
		) {
			logger.debug(
				`[GroupChat:Debug] No actionable participant work started - moderator response is final`
			);

			// Unknown @tokens should be treated as plain text, not as a system error.
			// Only emit a system warning here when explicit !autorun directives were present
			// but none could be activated.
			// A busy-agent skip already explained itself above; adding this vague retry
			// notice on top of it reads as a second, unrelated failure.
			if (
				autoRunDirectives.length > 0 &&
				mentions.length === 0 &&
				busyQueuedParticipants.length === 0
			) {
				emitSystemMessage(
					groupChatId,
					'⚠️ The moderator included !autorun directives but none could be activated. You may need to send another message to retry.'
				);
			}

			settleGroupChatToIdle(groupChatId);
		}

		// Log final pending state (registration now happens incrementally per-participant above)
		if (participantsToRespond.size > 0) {
			logger.debug(
				`[GroupChat:Debug] Waiting for ${participantsToRespond.size} participant(s) to respond: ${[...participantsToRespond].join(', ')}`
			);
		}
		logger.debug(`[GroupChat:Debug] ===================================================`);
	}

	/**
	 * Routes an agent's response back to the moderator.
	 *
	 * - Logs the message as coming from the participant
	 * - Notifies the moderator of the response
	 *
	 * @param groupChatId - The ID of the group chat
	 * @param participantName - The name of the responding participant
	 * @param message - The message from the participant
	 */
	async function routeAgentResponse(
		groupChatId: string,
		participantName: string,
		message: string
	): Promise<void> {
		logger.debug(`[GroupChat:Debug] ========== ROUTE AGENT RESPONSE ==========`);
		logger.debug(`[GroupChat:Debug] Group Chat ID: ${groupChatId}`);
		logger.debug(`[GroupChat:Debug] Participant: ${participantName}`);
		logger.debug(`[GroupChat:Debug] Message length: ${message.length}`);
		logger.debug(
			`[GroupChat:Debug] Message preview: "${message.substring(0, 200)}${message.length > 200 ? '...' : ''}"`
		);

		const chat = await loadGroupChat(groupChatId);
		if (!chat) {
			logger.debug(`[GroupChat:Debug] ERROR: Group chat not found!`);
			throw new Error(`Group chat not found: ${groupChatId}`);
		}

		// Verify participant exists
		const participant = chat.participants.find((p) => p.name === participantName);
		if (!participant) {
			logger.debug(`[GroupChat:Debug] ERROR: Participant '${participantName}' not found!`);
			throw new Error(`Participant '${participantName}' not found in group chat`);
		}

		logger.debug(
			`[GroupChat:Debug] Participant verified: ${participantName} (agent: ${participant.agentId})`
		);

		// A reply during a running stage is that stage's handoff to the next one.
		await workflows.recordStageResponse(groupChatId, participantName, message);

		// Log the message as coming from the participant
		await appendToLog(chat.logPath, participantName, message);
		logger.debug(`[GroupChat:Debug] Message appended to log`);

		// Emit message event to renderer so it shows immediately
		const agentMessage: GroupChatRoomMessage = {
			timestamp: new Date().toISOString(),
			from: participantName,
			content: message,
		};
		events.message(groupChatId, agentMessage);

		// Extract summary from first sentence (agents are prompted to start with a summary sentence)
		const summary = extractFirstSentence(message);

		// Update participant stats
		const currentParticipant = participant;
		const newMessageCount = (currentParticipant.messageCount || 0) + 1;

		try {
			await updateParticipant(groupChatId, participantName, {
				lastActivity: Date.now(),
				lastSummary: summary,
				messageCount: newMessageCount,
			});

			// Emit participants changed so UI updates
			const updatedChat = await loadGroupChat(groupChatId);
			if (updatedChat) {
				events.participantsChanged(groupChatId, updatedChat.participants);
			}
		} catch (error) {
			logger.error(`Failed to update participant stats for ${participantName}`, LOG_CONTEXT, {
				error,
				groupChatId,
			});
			captureException(error, {
				operation: 'groupChat:updateParticipantStats',
				participantName,
				groupChatId,
			});
			// Don't throw - stats update failure shouldn't break the message flow
		}

		// Add history entry for this response
		await recordGroupChatHistory(groupChatId, {
			timestamp: Date.now(),
			summary,
			participantName,
			participantColor: participant.color || '#808080', // Default gray if no color assigned
			type: 'response',
			fullResponse: message,
		});

		// Note: The moderator runs in batch mode (one-shot per message), so we can't write to it.
		// Instead, we track pending responses and spawn a synthesis round after all participants respond.
		// The synthesis is triggered from index.ts when the last pending participant exits.
	}

	/**
	 * End a chat's active workflow run: the user cancelled it, or stopped the room.
	 * The round in flight, if any, finishes as an ordinary round. Returns the ended
	 * run, or null when the chat held no active run.
	 */
	async function cancelWorkflow(
		groupChatId: string,
		reason = 'user-cancelled'
	): Promise<GroupChatWorkflowRun | null> {
		const chat = await loadGroupChat(groupChatId);
		return chat ? workflows.cancel(chat, reason) : null;
	}

	/** Change a stage of a chat's active workflow that has not started. */
	async function editWorkflowStage(
		groupChatId: string,
		edit: unknown
	): Promise<WorkflowEditResult> {
		const chat = await loadGroupChat(groupChatId);
		return chat ? workflows.editStage(chat, edit) : { error: `No group chat ${groupChatId}.` };
	}

	/** A participant left: warn when a workflow stage still lists it. */
	async function noteWorkflowParticipantRemoved(
		groupChatId: string,
		participantName: string
	): Promise<void> {
		const chat = await loadGroupChat(groupChatId);
		if (chat) await workflows.noteParticipantRemoved(chat, participantName);
	}

	/**
	 * Spawns a moderator synthesis round to summarize participant responses.
	 * Called from index.ts when the last pending participant has responded.
	 */
	async function spawnModeratorSynthesis(
		groupChatId: string,
		launcher: GroupChatLauncher,
		workflowCorrection?: string,
		isRecovery?: boolean
	): Promise<void> {
		const entryRoundGen = roundGeneration.get(groupChatId) ?? 0;
		const entryModGen = moderatorSessionGeneration.get(groupChatId) ?? 0;
		const entryModLaunchGen = moderatorLaunchGeneration.get(groupChatId) ?? 0;
		const launchToken = beginModeratorLaunch(groupChatId, {
			roundGen: entryRoundGen,
			modGen: entryModGen,
			modLaunchGen: entryModLaunchGen,
		});
		try {
			const chat = await loadGroupChatForLaunch(groupChatId);
			if ((roundGeneration.get(groupChatId) ?? 0) !== entryRoundGen) {
				return;
			}
			if (
				(moderatorSessionGeneration.get(groupChatId) ?? 0) !== entryModGen ||
				(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== entryModLaunchGen
			) {
				settleRoomIfUnowned(groupChatId, launchToken);
				return;
			}
			if (!chat) {
				logger.error(`Cannot spawn synthesis - chat not found: ${groupChatId}`, LOG_CONTEXT);
				settleRoomIfUnowned(groupChatId, launchToken);
				return;
			}
			if (!isModeratorActive(groupChatId)) {
				logger.error(
					`Cannot spawn synthesis - moderator not active for: ${groupChatId}`,
					LOG_CONTEXT
				);
				settleRoomIfUnowned(groupChatId, launchToken);
				return;
			}
			const sessionIdPrefix = getModeratorSessionId(groupChatId);
			if (!sessionIdPrefix) {
				logger.error(
					`Cannot spawn synthesis - no moderator session ID for: ${groupChatId}`,
					LOG_CONTEXT
				);
				settleRoomIfUnowned(groupChatId, launchToken);
				return;
			}

			const agent = await launcher.resolveAgent(chat.moderatorAgentId);
			if ((roundGeneration.get(groupChatId) ?? 0) !== entryRoundGen) {
				return;
			}
			if (
				(moderatorSessionGeneration.get(groupChatId) ?? 0) !== entryModGen ||
				(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== entryModLaunchGen
			) {
				settleRoomIfUnowned(groupChatId, launchToken);
				return;
			}
			if (!canSpawnGroupChatAgent(agent, chat.moderatorConfig?.sshRemoteConfig)) {
				logger.error(
					`Agent '${chat.moderatorAgentId}' is not available for synthesis`,
					LOG_CONTEXT
				);
				settleRoomIfUnowned(groupChatId, launchToken);
				return;
			}

			const chatHistory = await readLog(chat.logPath);
			const workflowRun = await workflows.get(groupChatId);
			const activeStageNeedsAutoRun = Boolean(
				workflowRun?.status === 'running' &&
				workflowRun.plan.stages[workflowRun.currentStageIndex]?.autoRun
			);
			const canResumeModerator =
				!isRecovery && Boolean(chat.moderatorAgentSessionId && agent.resumeArgs);
			const watermark = canResumeModerator ? moderatorLogWatermarks.get(groupChatId) : undefined;
			const synthesisTemplate = getModeratorSynthesisPrompt();
			const synthSessionKey =
				canResumeModerator && chat.moderatorAgentSessionId
					? `${groupChatId}:${chat.moderatorAgentSessionId}`
					: undefined;
			const needsSynthesisTemplate = Boolean(
				synthSessionKey && moderatorSynthesisPromptSent.get(synthSessionKey) !== synthesisTemplate
			);
			const roundImages = lastUserSavedImageFilenames.get(groupChatId);
			let recoveryImageContext = '';
			// Whenever synthesis cannot resume the moderator session that originally saw the
			// user's attachments (recovery OR mid-round moderator config/agent change), re-supply
			// the saved image paths so the fresh moderator can inspect them.
			if (!canResumeModerator && roundImages && roundImages.length > 0) {
				const imagePaths = roundImages.map((f) => path.join(chat.imagesDir, f));
				recoveryImageContext = `\n\n## Attached Images (${roundImages.length}):\nThe user attached ${roundImages.length} image(s) to this round. The images are saved at:\n${imagePaths.map((p, i) => `${i + 1}. ${p}`).join('\n')}\nReference them if needed while synthesizing.`;
			}

			let synthesisPrompt: string;
			if (canResumeModerator) {
				const activeWorkflowSection =
					workflowRun && workflowRun.status !== 'complete' && workflowRun.status !== 'aborted'
						? workflows.promptSection(workflowRun)
						: '';
				const deltaHistory =
					workflows.projectHistory(workflowRun, chatHistory, 30) ??
					formatDeltaHistory(chatHistory, watermark, 30);
				synthesisPrompt = buildResumedSynthesisTurnPrompt({
					activeWorkflowSection,
					workflowCorrection,
					synthesisInstructions: needsSynthesisTemplate ? synthesisTemplate : undefined,
					participantContext: formatParticipantContext(chat.participants),
					routingProtocol: MODERATOR_ROUTING_PROTOCOL,
					deltaHistory,
					allowAutoRunDirective: activeStageNeedsAutoRun,
				});
			} else {
				const historyContext =
					workflows.projectHistory(workflowRun, chatHistory, 30) ??
					formatChatHistoryForPrompt(chatHistory, { last: 30 });

				const taskBlock = activeStageNeedsAutoRun
					? `## Your Task:
Review the agent responses above and follow the active workflow stage instructions exactly (including any required \`!autorun\` directive).`
					: `## Your Task:
Review the agent responses above. Either:
1. Synthesize into a final answer for the user (NO @mentions, NO !autorun) if the question is fully answered
2. @mention specific agents for follow-up if you need more information

**IMPORTANT: Do NOT include any !autorun directives in this synthesis response.**`;

				synthesisPrompt = `${renderModeratorBasePrompt()}

${workflows.promptSection(workflowRun)}${workflowCorrection ? `\n\n${workflowCorrection}` : ''}

${synthesisTemplate}

## Current Participants (you can @mention these for follow-up):
${formatParticipantContext(chat.participants)}

${MODERATOR_ROUTING_PROTOCOL}

## Recent Chat History (including participant responses):
${historyContext}${recoveryImageContext}

${taskBlock}`;
			}

			const startedProcessId = await spawnModeratorTurn({
				groupChatId,
				chat,
				agent,
				sessionIdPrefix,
				launcher,
				prompt: synthesisPrompt,
				debugLabel: isRecovery ? 'synthesis moderator recovery' : 'synthesis moderator',
				blockPower: false,
				isSynthesis: true,
				operation: 'groupChat:spawnSynthesis',
				isRecovery,
				expectedRoundGen: entryRoundGen,
				expectedModGen: entryModGen,
				expectedModLaunchGen: entryModLaunchGen,
				launchToken,
			});
			if (startedProcessId) {
				moderatorTurnReplays.set(startedProcessId, {
					kind: 'synthesis',
					workflowCorrection,
					savedImageFilenames: roundImages ? [...roundImages] : undefined,
				});
				pendingModeratorWatermarks.set(startedProcessId, chatHistory.length);
				if (synthSessionKey && needsSynthesisTemplate) {
					pendingSynthesisPromptKey.set(startedProcessId, {
						key: synthSessionKey,
						template: synthesisTemplate,
					});
				}
			} else if (
				(roundGeneration.get(groupChatId) ?? 0) === entryRoundGen &&
				((moderatorSessionGeneration.get(groupChatId) ?? 0) !== entryModGen ||
					(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== entryModLaunchGen)
			) {
				// Synthesis launch was aborted by a moderator config/agent edit (not Stop All):
				// settle only if no replacement moderator launch or running turn already owns the room.
				settleRoomIfUnowned(groupChatId, launchToken);
			}
		} finally {
			endModeratorLaunch(groupChatId, launchToken);
		}
	}

	/**
	 * Re-spawn a participant with session recovery context.
	 */
	async function respawnParticipantWithRecovery(
		groupChatId: string,
		participantName: string,
		launcher: GroupChatLauncher,
		expectedRoundGen?: number
	): Promise<void> {
		const targetRoundGen = expectedRoundGen ?? roundGeneration.get(groupChatId) ?? 0;
		const isStale = (): boolean => (roundGeneration.get(groupChatId) ?? 0) !== targetRoundGen;

		const chat = await loadGroupChat(groupChatId);
		if (isStale()) return;
		if (!chat) throw new Error(`Group chat not found: ${groupChatId}`);

		const participant = chat.participants.find((p) => p.name === participantName);
		if (!participant) throw new Error(`Participant not found: ${participantName}`);

		const matchingSession = findParticipantSourceAgent(participant, agents.list());
		const agent = await launcher.resolveAgent(participant.agentId);
		if (isStale()) return;
		if (!canSpawnGroupChatAgent(agent, matchingSession?.sshRemoteConfig)) {
			throw new Error(`Agent not available: ${participant.agentId}`);
		}

		const recoveryContext = await recovery.buildRecoveryContext(groupChatId, participantName, 30);
		if (isStale()) return;
		resetParticipantWatermark(groupChatId, participantName);
		const readOnly = getGroupChatReadOnlyState(groupChatId);
		const chatHistory = await readLog(chat.logPath);
		if (isStale()) return;
		const historyContext = formatParticipantHistoryContext(chatHistory);
		const fullPrompt = buildParticipantPrompt({
			templateId: 'group-chat-participant-request',
			participantName,
			chatName: chat.name,
			groupChatId,
			historyContext,
			message: 'Please continue from where you left off based on the recovery context below.',
			readOnly,
			prefix: recoveryContext,
		});
		const sessionId = `group-chat-${groupChatId}-participant-${participantName}-recovery-${nextProcessTimestamp()}`;

		const spawnResult = await spawnParticipantTurn({
			groupChatId,
			participant,
			matchingSession,
			cwd: matchingSession?.cwd || os.homedir(),
			agent,
			launcher,
			prompt: fullPrompt,
			sessionId,
			readOnly,
			debugLabel: `recovery of ${participantName}`,
			isCancelled: isStale,
		});
		if ('cancelled' in spawnResult && spawnResult.cancelled) {
			return;
		}
		if (spawnResult?.success === false) {
			throw new Error(spawnResult.error ?? `Could not start recovery for ${participantName}`);
		}
		if (isStale()) {
			stoppedParticipantTurns.add(sessionId);
			killTimedOutSession(sessionId, launcher.runner, `recovery of ${participantName}`);
			return;
		}
		participantTurnRoundGen.set(sessionId, targetRoundGen);
		pendingParticipantWatermarks.set(sessionId, chatHistory.length);
		setActiveParticipantSession(groupChatId, participantName, sessionId);
	}
	/**
	 * Stops a chat's moderator: the turn that is running by its FULL process id, then
	 * the registration. Before this existed the registry killed the per-chat prefix,
	 * which no process answers to, so Stop, delete, archive, and a moderator change all
	 * left a running moderator to finish and dispatch participants after it was told to
	 * stop (GD23 a).
	 *
	 * Note: intentionally does NOT bump `roundGeneration` so changing moderator config
	 * while participants are working preserves the active participant round (Stop All
	 * calls `clearPendingParticipants`, which bumps `roundGeneration` and settles idle).
	 * Instead it bumps `moderatorLaunchGeneration` to cancel any moderator turn still
	 * in async preparation.
	 *
	 * @param control - The process manager the caller holds (optional); still handed the
	 *   registered prefix, as before, so a caller that watches that kill keeps seeing it
	 */
	async function killModerator(
		groupChatId: string,
		control?: Pick<GroupChatProcessControl, 'kill'>,
		opts?: { keepRegistration?: boolean }
	): Promise<void> {
		moderatorLaunchGeneration.set(
			groupChatId,
			(moderatorLaunchGeneration.get(groupChatId) ?? 0) + 1
		);
		const running = runningModeratorTurns.get(groupChatId);
		clearModeratorResponseTimeout(groupChatId);
		if (running) {
			runningModeratorTurns.delete(groupChatId);
			stoppedModeratorTurns.add(running.processId);
			synthesisProcessIds.delete(running.processId);
			moderatorTurnReplays.delete(running.processId);
			pendingModeratorWatermarks.delete(running.processId);
			pendingSynthesisPromptKey.delete(running.processId);
			killTimedOutSession(running.processId, running.runner, 'moderator');
		}
		if (!opts?.keepRegistration) {
			await moderators.killModerator(groupChatId, control);
		}
		// The stopped turn's exit is dropped, so nothing else will ever report this room idle.
		// Without this a moderator changed, archived or stopped mid-turn left the room on
		// `moderator-thinking`, and every later message queued behind a turn that no longer exists.
		if (running) settleGroupChatToIdle(groupChatId);
	}

	// ==========================================================================
	// Progression: a surface reports each finished turn here
	// ==========================================================================

	/** Loads a chat, retrying once for a transient I/O failure. */
	async function loadChatWithRetry(groupChatId: string) {
		try {
			return await loadGroupChat(groupChatId);
		} catch (firstErr) {
			void captureException(firstErr);
			logger.warn('[GroupChat] Chat load failed, retrying once', 'ProcessListener', {
				error: String(firstErr),
				groupChatId,
			});
			// Wait 100ms and retry once for transient I/O issues
			await new Promise((resolve) => setTimeout(resolve, 100));
			return await loadGroupChat(groupChatId);
		}
	}

	/**
	 * True when a structured `agent-error` signals a missing provider session,
	 * including native SDK spawners (`NativeTurnBase`) that report missing-session
	 * rejections as `agent_crashed` with the error detail in `message`.
	 */
	function hasStructuredSessionNotFoundError(
		agentError: GroupChatTurnEnd['agentError'],
		providerId?: string
	): boolean {
		if (!agentError) return false;
		if (agentError.type === 'session_not_found') return true;
		return (
			agentError.type === 'agent_crashed' &&
			Boolean(agentError.message) &&
			needsSessionRecovery(agentError.message, providerId)
		);
	}

	/**
	 * True only when a moderator turn actually failed with a missing-session error
	 * (non-zero exit code or a structured provider error JSON line), preventing
	 * normal moderator answers that merely discuss "session not found" from wiping
	 * a healthy session.
	 */
	function isModeratorSessionRecoveryFailure(end: GroupChatTurnEnd, providerId?: string): boolean {
		if (hasStructuredSessionNotFoundError(end.agentError, providerId)) return true;
		const raw = end.rawOutput ?? '';
		if (!needsSessionRecovery(raw || end.text || '', providerId)) return false;
		if (typeof end.exitCode === 'number' && end.exitCode !== 0) return true;
		for (const line of raw.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed.startsWith('{')) continue;
			try {
				const parsed = JSON.parse(trimmed) as Record<string, unknown>;
				if (parsed.is_error === true || parsed.type === 'error' || parsed.error) {
					if (needsSessionRecovery(trimmed, providerId)) return true;
				}
			} catch {
				// Ignore non-JSON lines
			}
		}
		return false;
	}

	/** What the moderator said, read once the turn is over. */
	async function moderatorTurnEnded(
		groupChatId: string,
		end: GroupChatTurnEnd,
		launcher: GroupChatLauncher | undefined
	): Promise<void> {
		logger.debug(`[GroupChat] Moderator exit: groupChatId=${groupChatId}`, 'ProcessListener', {
			sessionId: end.processId,
		});

		// Capture round and moderator generations BEFORE any await so Stop All or a
		// moderator config edit arriving while we load chat metadata is handled cleanly.
		const entryRoundGen = roundGeneration.get(groupChatId) ?? 0;
		const entryModLaunchGen = moderatorLaunchGeneration.get(groupChatId) ?? 0;
		const isSynthesis = synthesisProcessIds.delete(end.processId);
		const activeRunning = runningModeratorTurns.get(groupChatId);
		const isCurrentRunningTurn = !activeRunning || activeRunning.processId === end.processId;
		const turnGen = moderatorTurnGeneration.get(end.processId);
		const currentGen = moderatorSessionGeneration.get(groupChatId) ?? 0;
		moderatorTurnGeneration.delete(end.processId);

		const replay = moderatorTurnReplays.get(end.processId);
		moderatorTurnReplays.delete(end.processId);
		const provisionalWatermark = pendingModeratorWatermarks.get(end.processId);
		pendingModeratorWatermarks.delete(end.processId);
		const pendingSynth = pendingSynthesisPromptKey.get(end.processId);
		pendingSynthesisPromptKey.delete(end.processId);

		// Only disarm the room's moderator watchdog when THIS exiting turn owns it;
		// a delayed exit from an older stopped/timed-out turn must never leave its
		// replacement unsupervised.
		if (isCurrentRunningTurn) {
			clearModeratorResponseTimeout(groupChatId);
			if (activeRunning?.processId === end.processId) {
				runningModeratorTurns.delete(groupChatId);
			}
		}

		// A turn the user stopped, that timed out, that was superseded by a newer turn,
		// or that belonged to a pre-reset moderator generation has nothing to route.
		if (
			stoppedModeratorTurns.delete(end.processId) ||
			!isCurrentRunningTurn ||
			(turnGen !== undefined && turnGen !== currentGen)
		) {
			return;
		}

		// Hold launch ownership from clearing runningModeratorTurns until exit routing
		// finishes so a cancelled earlier synthesis unwinding mid-exit cannot clobber
		// this turn's room state.
		const exitOwnerToken = beginModeratorLaunch(groupChatId, {
			roundGen: entryRoundGen,
			modGen: currentGen,
			modLaunchGen: entryModLaunchGen,
		});
		try {
			const hasOutput = Boolean(end.rawOutput) || Boolean(end.text);
			if (!hasOutput && !end.agentError) {
				logger.warn('[GroupChat] Moderator exit with no buffered output', 'ProcessListener', {
					groupChatId,
					sessionId: end.processId,
				});
				emitSystemMessage(
					groupChatId,
					`⚠️ Moderator exited without producing output. You can send another message to retry.`
				);
				settleRoomIfUnowned(groupChatId, exitOwnerToken);
				return;
			}

			// routeModeratorResponse handles its own state transitions:
			// - 'agent-working' if @mentions start participants
			// - idle if no participant started (a final response)
			// Idle is only set here for the error and empty paths where routing does not run.
			try {
				const isRecoverySession = end.processId.includes('-recovery-');
				const chatForTurn =
					end.text === undefined || !isRecoverySession
						? await loadChatWithRetry(groupChatId)
						: null;
				if ((roundGeneration.get(groupChatId) ?? 0) !== entryRoundGen) {
					return;
				}
				if (
					(moderatorSessionGeneration.get(groupChatId) ?? 0) !== currentGen ||
					(moderatorLaunchGeneration.get(groupChatId) ?? 0) !== entryModLaunchGen
				) {
					// A moderator config/agent edit landed after runningModeratorTurns was cleared
					// for this exit, so killModerator() had nothing to settle. Settle now unless
					// a replacement turn already owns the room.
					settleRoomIfUnowned(groupChatId, exitOwnerToken);
					return;
				}

				// If a resumed moderator session expired on the provider side (including
				// structured `agent-error` session_not_found with empty stdout), clear its
				// stale id and replay THIS turn's own request once with a fresh session.
				if (
					!isRecoverySession &&
					launcher &&
					chatForTurn?.moderatorAgentSessionId &&
					isModeratorSessionRecoveryFailure(end, chatForTurn.moderatorAgentId)
				) {
					if (replay) {
						logger.info('[GroupChat] Moderator session recovery needed', 'ProcessListener', {
							groupChatId,
						});
						await store.updateGroupChat(groupChatId, { moderatorAgentSessionId: undefined });
						resetModeratorSessionState(groupChatId);
						if ((roundGeneration.get(groupChatId) ?? 0) !== entryRoundGen) return;
						endModeratorLaunch(groupChatId, exitOwnerToken);
						if (replay.kind === 'synthesis') {
							if (replay.savedImageFilenames && replay.savedImageFilenames.length > 0) {
								lastUserSavedImageFilenames.set(groupChatId, [...replay.savedImageFilenames]);
							}
							await spawnModeratorSynthesis(groupChatId, launcher, replay.workflowCorrection, true);
						} else {
							await routeUserMessage(
								groupChatId,
								replay.message,
								launcher,
								replay.readOnly,
								undefined,
								replay.routingRetry,
								true,
								replay.savedImageFilenames
							);
						}
						return;
					}
				}

				if (!hasOutput) {
					emitSystemMessage(
						groupChatId,
						`⚠️ Moderator exited without producing output. You can send another message to retry.`
					);
					settleRoomIfUnowned(groupChatId, exitOwnerToken);
					return;
				}

				let text = end.text;
				if (text === undefined) {
					text = end.readText?.(chatForTurn?.moderatorAgentId) ?? '';
				}
				if (text.trim()) {
					// Commit provisional watermark & synthesis-template marker ONLY on confirmed
					// successful provider consumption (no agentError, exitCode 0/omitted, no reset).
					const confirmedConsumption =
						end.agentError === undefined && (end.exitCode === undefined || end.exitCode === 0);
					if (
						confirmedConsumption &&
						(turnGen === undefined ||
							turnGen === (moderatorSessionGeneration.get(groupChatId) ?? 0)) &&
						(roundGeneration.get(groupChatId) ?? 0) === entryRoundGen
					) {
						if (provisionalWatermark !== undefined) {
							const prev = moderatorLogWatermarks.get(groupChatId) ?? 0;
							moderatorLogWatermarks.set(groupChatId, Math.max(prev, provisionalWatermark));
						}
						if (pendingSynth) {
							moderatorSynthesisPromptSent.set(pendingSynth.key, pendingSynth.template);
						}
					}
					logger.info(
						`[GroupChat] Routing moderator response (${text.length} chars)`,
						'ProcessListener',
						{ groupChatId }
					);
					// Await routing - it manages state transitions internally
					await routeModeratorResponse(
						groupChatId,
						text,
						launcher,
						getGroupChatReadOnlyState(groupChatId),
						{
							expectedRoundGen: entryRoundGen,
							isSynthesis,
							releaseExitOwner: () => endModeratorLaunch(groupChatId, exitOwnerToken),
						}
					);
				} else {
					logger.warn('[GroupChat] Moderator output parsed to empty string', 'ProcessListener', {
						groupChatId,
						rawLength: end.rawOutput?.length ?? 0,
					});
					emitSystemMessage(
						groupChatId,
						`⚠️ Moderator produced no visible output. You can send another message to retry.`
					);
					settleRoomIfUnowned(groupChatId, exitOwnerToken);
				}
			} catch (err) {
				let parsedTextForLog = '';
				try {
					parsedTextForLog = end.text ?? end.readText?.(undefined) ?? '';
				} catch {
					// Reading the text for a log line must not hide the failure being logged
				}
				logger.error('[GroupChat] Failed to process moderator response', 'ProcessListener', {
					error: String(err),
					groupChatId,
					bufferedLength: end.rawOutput?.length ?? 0,
					parsedTextPreview: parsedTextForLog.substring(0, 500),
					parsedTextLength: parsedTextForLog.length,
				});
				captureException(err, { operation: 'groupChat:processModeratorExit', groupChatId });
				if ((roundGeneration.get(groupChatId) ?? 0) === entryRoundGen) {
					emitSystemMessage(
						groupChatId,
						`⚠️ Failed to process moderator response. You can send another message to retry.`
					);
					settleRoomIfUnowned(groupChatId, exitOwnerToken);
				}
			}
		} finally {
			endModeratorLaunch(groupChatId, exitOwnerToken);
		}
	}

	/**
	 * A participant's turn is over. Whatever came back is its reply, whatever the exit
	 * code was (B1): a crash or a kill after text still counts as responded. A turn
	 * that returned nothing is closed out silently (B2), so one dead participant never
	 * holds the room.
	 */
	async function participantTurnEnded(
		owner: { groupChatId: string; participantName: string },
		end: GroupChatTurnEnd,
		launcher: GroupChatLauncher | undefined
	): Promise<void> {
		const { groupChatId, participantName } = owner;
		logger.debug(
			`[GroupChat] Participant exit: ${participantName} (groupChatId=${groupChatId})`,
			'ProcessListener',
			{ sessionId: end.processId }
		);

		const provisionalWatermark = pendingParticipantWatermarks.get(end.processId);
		pendingParticipantWatermarks.delete(end.processId);
		const pRoundGen = participantTurnRoundGen.get(end.processId);
		participantTurnRoundGen.delete(end.processId);
		const currentRoundGen = roundGeneration.get(groupChatId) ?? 0;
		const activeProcessId = getParticipantSessionId(groupChatId, participantName);

		/**
		 * Transcript-only logging for a stopped/superseded participant turn (preserves
		 * B1 partial replies in the chat log and UI without touching workflow handoffs,
		 * turn metrics, pending sets, watermarks, or recovery).
		 */
		const logStoppedParticipantOutput = async (): Promise<void> => {
			const hasPartialOutput = Boolean(end.rawOutput) || Boolean(end.text);
			if (!hasPartialOutput) return;
			try {
				const chat = await loadGroupChat(groupChatId);
				if (!chat) return;
				const providerId = chat.participants.find((p) => p.name === participantName)?.agentId;
				const parsedText = end.text ?? end.readText?.(providerId) ?? '';
				if (!parsedText.trim()) return;
				await appendToLog(chat.logPath, participantName, parsedText);
				events.message(groupChatId, {
					timestamp: new Date().toISOString(),
					from: participantName,
					content: parsedText,
				});
			} catch (err) {
				if (!isExpectedRoutingFailure(err)) {
					captureException(err, {
						operation: 'groupChat:logStoppedParticipantOutput',
						groupChatId,
						participantName,
					});
					logger.warn(
						'[GroupChat] Failed to log partial output from stopped participant turn',
						'ProcessListener',
						{ error: String(err), groupChatId, participant: participantName }
					);
				}
			}
		};

		// If a replacement turn is already active OR this turn was stopped/cancelled,
		// preserve any partial reply in the transcript only and return without touching
		// UI state, active sessions, workflow handoffs, pending sets, or recovery.
		const isSupersededByReplacement =
			activeProcessId !== undefined && activeProcessId !== end.processId;
		const wasStoppedOrCancelled =
			stoppedParticipantTurns.delete(end.processId) ||
			(pRoundGen !== undefined && pRoundGen !== currentRoundGen);
		if (isSupersededByReplacement || wasStoppedOrCancelled) {
			await logStoppedParticipantOutput();
			return;
		}

		// Show this participant is done working
		events.participantState(groupChatId, participantName, 'idle');
		clearActiveParticipantSession(groupChatId, participantName);

		// Mark the participant and, when it was the last one, start the synthesis.
		// Called explicitly on each path below (never from a finally): session recovery
		// must NOT mark the participant until the recovery turn ends.
		const markAndMaybeSynthesize = (): Promise<void> =>
			finishParticipantTurn(groupChatId, participantName, launcher, {
				operation: 'groupChat:spawnModeratorSynthesis',
				notifyOnError: true,
				expectedRoundGen: currentRoundGen,
			});

		// No output and no structured error -> participant is done immediately
		const hasOutput = Boolean(end.rawOutput) || Boolean(end.text);
		if (!hasOutput && !end.agentError) {
			await markAndMaybeSynthesize();
			return;
		}

		// The chat is loaded inside the error handling (GD23 e): an I/O failure here used
		// to leave the participant unmarked until its silence budget fired
		let providerId: string | undefined;
		let loadError: unknown;
		try {
			const chat = await loadGroupChat(groupChatId);
			providerId = chat?.participants.find((p) => p.name === participantName)?.agentId;
		} catch (err) {
			loadError = err;
		}
		if ((roundGeneration.get(groupChatId) ?? 0) !== currentRoundGen) return;

		// A session_not_found error is recovered and retried - unless this IS already a
		// recovery turn (no infinite loops). Require an actual error/failure (exitCode != 0
		// or null from hosted failures / undefined legacy) so healthy exit-0 prose discussing
		// "session not found" never wipes a healthy participant session.
		const isRecoverySession = end.processId.includes('-recovery-');
		const isParticipantRecoveryError =
			end.exitCode == null
				? hasStructuredSessionNotFoundError(end.agentError, providerId) ||
					needsSessionRecovery(end.rawOutput ?? end.text ?? '', providerId)
				: isModeratorSessionRecoveryFailure(end, providerId);
		if (loadError === undefined && !isRecoverySession && isParticipantRecoveryError) {
			logger.info('[GroupChat] Session recovery needed', 'ProcessListener', {
				groupChatId,
				participantName,
			});

			// Clears the stored provider session so the respawn starts fresh
			await recovery.initiateSessionRecovery(groupChatId, participantName);
			if ((roundGeneration.get(groupChatId) ?? 0) !== currentRoundGen) return;

			if (launcher) {
				// Tell the UI recovery is in progress
				emitSystemMessage(
					groupChatId,
					`Session expired for ${participantName}. Creating a new session...`
				);
				try {
					await respawnParticipantWithRecovery(
						groupChatId,
						participantName,
						launcher,
						currentRoundGen
					);
					// Not marked yet: the recovery turn's own end marks it
				} catch (respawnErr) {
					void captureException(respawnErr);
					logger.error(
						'[GroupChat] Failed to respawn participant for recovery',
						'ProcessListener',
						{ error: String(respawnErr), participant: participantName }
					);
					emitSystemMessage(
						groupChatId,
						`⚠️ Failed to create new session for ${participantName}: ${String(respawnErr)}`
					);
					// Recovery failed, so the participant is done
					await markAndMaybeSynthesize();
				}
			} else {
				await markAndMaybeSynthesize();
			}
			return;
		}

		if (!hasOutput) {
			await markAndMaybeSynthesize();
			return;
		}

		// Normal processing: read the reply and route it
		const commitParticipantWatermark = (replyText: string): void => {
			if (provisionalWatermark === undefined) return;
			if (end.agentError !== undefined) return;
			if (end.exitCode !== undefined && end.exitCode !== 0) return;
			if (replyText.startsWith('[This turn did not finish:')) return;
			if ((roundGeneration.get(groupChatId) ?? 0) !== currentRoundGen) return;
			const key = `${groupChatId}:${participantName}`;
			const prev = participantLogWatermarks.get(key) ?? 0;
			participantLogWatermarks.set(key, Math.max(prev, provisionalWatermark));
		};
		try {
			if (loadError !== undefined) throw loadError;
			const parsedText = end.text ?? end.readText?.(providerId) ?? '';
			if (parsedText.trim()) {
				commitParticipantWatermark(parsedText);
				// Await the logging before marking: synthesis reads the log, and marking first
				// would let it read before the response is written
				await routeAgentResponse(groupChatId, participantName, parsedText);
			}
			// Mark AFTER routing completes. No text means no response to route: done.
			await markAndMaybeSynthesize();
		} catch (err) {
			if (!isExpectedRoutingFailure(err)) void captureException(err);
			logger.error(
				'[GroupChat] Failed to load chat for participant output parsing',
				'ProcessListener',
				{ error: String(err), participant: participantName }
			);
			try {
				const parsedText = end.text ?? end.readText?.(undefined) ?? '';
				if (parsedText.trim()) {
					commitParticipantWatermark(parsedText);
					await routeAgentResponse(groupChatId, participantName, parsedText);
				}
				await markAndMaybeSynthesize();
			} catch (routeErr) {
				if (!isExpectedRoutingFailure(routeErr)) void captureException(routeErr);
				logger.error('[GroupChat] Failed to route agent response', 'ProcessListener', {
					error: String(routeErr),
					participant: participantName,
				});
				// Mark the participant done even after an error (it cannot be retried)
				await markAndMaybeSynthesize();
			}
		}
	}

	/**
	 * A group chat turn has ended: decide what comes next.
	 *
	 * The one entry for a finished turn. A surface reports it once the process is over
	 * and the reply is in hand, and the engine routes a moderator's text, marks a
	 * participant, or starts the synthesis. It never reads an exit code: whether a
	 * participant responded is "did any text come back" (B1).
	 *
	 * Resolves when the work the end triggered (routing, recovery, the synthesis start)
	 * has finished, so a caller that owns a buffer can release it afterwards.
	 *
	 * @param end - The turn that ended
	 * @param launcher - How to start the next turn (absent: the round settles instead)
	 */
	async function turnEnded(end: GroupChatTurnEnd, launcher?: GroupChatLauncher): Promise<void> {
		const moderatorChatId = parseModeratorSessionId(end.processId);
		if (moderatorChatId) {
			await moderatorTurnEnded(moderatorChatId, end, launcher);
			return;
		}

		const participant = parseParticipantSessionId(end.processId);
		if (participant) {
			await participantTurnEnded(participant, end, launcher);
			return;
		}

		// Domain containment: a group-chat-shaped id nothing recognizes is dropped, never
		// treated as an ordinary agent turn.
		logger.warn(
			'[GroupChat] Dropping unrecognized group-chat session exit (containment guard)',
			'ProcessListener',
			{ sessionId: end.processId, exitCode: end.exitCode }
		);
	}

	/**
	 * A participant's Auto Run (started by a `!autorun` directive) ended. The run is another agent
	 * session, so no group chat process exits to report it: the surface that ran it says so here, with
	 * what it amounted to. The summary is logged as the participant's reply, the participant's card
	 * and Auto Run badge are cleared, and the round continues exactly as it does when a participant's
	 * process ends (the last one releases the synthesis).
	 */
	async function autoRunCompleted(
		groupChatId: string,
		participantName: string,
		summary: string,
		launcher?: GroupChatLauncher
	): Promise<void> {
		// Log the autorun summary as the participant's response
		await routeAgentResponse(groupChatId, participantName, summary);

		// Reset participant state to idle (mirrors what the turn end does for regular participants).
		// Without this the participant card stays "Working" because no process exit fires for
		// autorun participants.
		events.participantState(groupChatId, participantName, 'idle');

		// Tell the UI to definitively complete the batch run for this participant, so the AUTO badge
		// and progress bar are always cleared.
		events.autoRunBatchComplete(groupChatId, participantName);

		await finishParticipantTurn(groupChatId, participantName, launcher, {
			operation: 'groupChat:spawnModeratorSynthesis',
			notifyOnError: true,
		});
	}

	// -----------------------------------------------------------------------
	// Observations of a running turn
	//
	// What a surface that watches the process (the desktop's listeners, the headless runner) tells
	// the engine while a turn runs. None of them decides what comes next; that is `turnEnded`.
	// -----------------------------------------------------------------------

	/**
	 * A group chat process announced its provider session id: store it where the chat can resume it,
	 * and tell the UI. A participant's id continues that participant's conversation; a moderator
	 * turn's id (a plain turn, not a synthesis) is the chat's `moderatorAgentSessionId`, which is not
	 * `moderatorSessionId`, the routing prefix.
	 *
	 * Never rejects: a failed write is logged and the round goes on without a resume id.
	 */
	async function sessionAnnounced(processId: string, agentSessionId: string): Promise<void> {
		if (!processId.startsWith(GROUP_CHAT_PREFIX)) return;

		const participant = parseParticipantSessionId(processId);
		if (participant) {
			const pRoundGen = participantTurnRoundGen.get(processId);
			const currentRoundGen = roundGeneration.get(participant.groupChatId) ?? 0;
			const activeProcessId = getParticipantSessionId(
				participant.groupChatId,
				participant.participantName
			);
			if (
				stoppedParticipantTurns.has(processId) ||
				(pRoundGen !== undefined && pRoundGen !== currentRoundGen) ||
				(activeProcessId !== undefined && activeProcessId !== processId)
			) {
				return;
			}
			try {
				const updated = await updateParticipant(
					participant.groupChatId,
					participant.participantName,
					{
						agentSessionId,
					}
				);
				// `updateParticipant` answers the updated chat, so no extra read is needed.
				events.participantsChanged(participant.groupChatId, updated.participants);
			} catch (error) {
				logger.error('[GroupChat] Failed to update participant agentSessionId', LOG_CONTEXT, {
					error: String(error),
					participant: participant.participantName,
				});
			}
			return;
		}

		const moderator = processId.match(REGEX_MODERATOR_SESSION_TIMESTAMP);
		if (moderator) {
			const groupChatId = moderator[1];
			// Reject late session announcements from stopped turns or turns launched before a reset.
			const turnGen = moderatorTurnGeneration.get(processId);
			const currentGen = moderatorSessionGeneration.get(groupChatId) ?? 0;
			if (
				stoppedModeratorTurns.has(processId) ||
				(turnGen !== undefined ? turnGen !== currentGen : currentGen > 0)
			) {
				logger.debug(
					`[GroupChat] Ignoring stale moderator session announcement for ${groupChatId} (turnGen=${String(turnGen)}, currentGen=${currentGen})`
				);
				return;
			}
			try {
				await store.updateGroupChat(groupChatId, { moderatorAgentSessionId: agentSessionId });
				events.moderatorSessionIdChanged(groupChatId, agentSessionId);
			} catch (error) {
				logger.error('[GroupChat] Failed to update moderator agent session ID', LOG_CONTEXT, {
					error: String(error),
					groupChatId,
				});
			}
		}
	}

	/**
	 * A group chat process reported usage. Folds it into the turn's ledger (the chat's totals need
	 * how many tokens the turn BURNED, which is not the context snapshot below), then updates the
	 * participant's card or the moderator's.
	 *
	 * Context is measured from the last call's snapshot where the provider's parser attaches one, as
	 * a normal tab measures it: the top-level fields sum every call of the turn. Without a snapshot,
	 * context usage is skipped when that sum exceeds the window, since a percentage over 100 is not a
	 * measurement.
	 * An unknown window clears the previous measurement instead of reusing another model's window.
	 * Card updates are queued; the ledger is recorded immediately so turn completion cannot miss it.
	 *
	 * A context window correction is ignored: its token and cost fields are zeroed because the turn
	 * was already counted, so reading it as a measurement would drop the card to 0% and $0.
	 */
	function usageReported(processId: string, usage: UsageStats): void {
		if (!processId.startsWith(GROUP_CHAT_PREFIX)) return;
		if (usage.contextWindowCorrectionOnly) return;
		metrics.recordUsage(processId, usage);

		// Read now: the turn can finish while its card update is still queued.
		const turnProviderId = metrics.agentTypeOf(processId);
		const participant = parseParticipantSessionId(processId);
		const moderatorChatId = parseModeratorSessionId(processId);
		const groupChatId = participant?.groupChatId ?? moderatorChatId;
		if (!groupChatId) return;

		void usageUpdates
			.enqueue(groupChatId, async () => {
				let effectiveWindow = usage.contextWindow;
				const windowReported = Number.isFinite(effectiveWindow) && effectiveWindow > 0;
				let providerId = turnProviderId;
				// The provider decides the fallback window and how the tokens add up, so it is always needed.
				if (!providerId) {
					const chat = await loadGroupChat(groupChatId);
					providerId = participant
						? chat?.participants.find((p) => p.name === participant.participantName)?.agentId
						: chat?.moderatorAgentId;
					if (!providerId) return;
				}
				if (!windowReported) {
					// Preserve other providers' existing group-chat fallback, without inventing a Grok window.
					effectiveWindow =
						providerId === 'grok' ? getContextWindowForAgent(providerId) : FALLBACK_CONTEXT_WINDOW;
				}
				const occupancy = resolveGaugeTokenStats(usage);
				// The provider decides whether cached input is on top of the input or inside it.
				const totalContextTokens = calculateContextTokens(
					{
						inputTokens: occupancy.inputTokens ?? 0,
						outputTokens: occupancy.outputTokens ?? 0,
						cacheReadInputTokens: occupancy.cacheReadInputTokens ?? 0,
						cacheCreationInputTokens: occupancy.cacheCreationInputTokens ?? 0,
						inputCacheWriteTokens: occupancy.inputCacheWriteTokens,
					},
					providerId as ToolType | undefined
				);
				const windowKnown = effectiveWindow > 0;
				const fits = windowKnown && totalContextTokens <= effectiveWindow;

				if (participant) {
					const update: { contextUsage?: number; tokenCount?: number; totalCost: number } = {
						totalCost: usage.totalCostUsd,
					};
					if (fits) {
						update.contextUsage = Math.round((totalContextTokens / effectiveWindow) * 100);
						update.tokenCount = totalContextTokens;
					} else if (!windowKnown) {
						// Explicit undefined removes stale fields; omission would preserve the old percentage.
						update.contextUsage = undefined;
						update.tokenCount = undefined;
					}
					const updated = await updateParticipant(groupChatId, participant.participantName, update);
					events.participantsChanged(groupChatId, updated.participants);
				} else if (moderatorChatId) {
					// -1 preserves an accumulated turn's last measurement; -2 clears an unknown window.
					const unavailable = windowKnown ? -1 : -2;
					events.moderatorUsage(groupChatId, {
						contextUsage: fits
							? Math.round((totalContextTokens / effectiveWindow) * 100)
							: unavailable,
						totalCost: usage.totalCostUsd,
						tokenCount: fits ? totalContextTokens : unavailable,
					});
				}
			})
			.catch((error) => {
				if (!isDeletedGroupChatFailure(error)) void captureException(error);
				logger.error('[GroupChat] Failed to update usage', LOG_CONTEXT, {
					error: String(error),
					groupChatId,
					participant: participant?.participantName,
				});
			});
	}

	/** A participant's or the moderator's output as it streams, for its peek panel. */
	function liveOutput(processId: string, chunk: string): void {
		if (!processId.startsWith(GROUP_CHAT_PREFIX)) return;
		const participant = parseParticipantSessionId(processId);
		if (participant) {
			events.participantLiveOutput(participant.groupChatId, participant.participantName, chunk);
			return;
		}
		const moderatorChatId = parseModeratorSessionId(processId);
		if (moderatorChatId) {
			events.participantLiveOutput(moderatorChatId, MODERATOR_LIVE_OUTPUT_NAME, chunk);
		}
	}

	return {
		// Moderator registry
		spawnModerator: moderators.spawnModerator,
		sendToModerator: moderators.sendToModerator,
		killModerator,
		getModeratorSessionId,
		isModeratorActive,
		clearAllModeratorSessions: moderators.clearAllModeratorSessions,
		getModeratorChatLog: moderators.getModeratorChatLog,
		getModeratorSystemPrompt,
		getModeratorSynthesisPrompt,
		// Participant registry
		...participantRegistry,
		// Routing
		routeUserMessage,
		routeModeratorResponse,
		routeAgentResponse,
		spawnModeratorSynthesis,
		respawnParticipantWithRecovery,
		addParticipantByAgentId,
		// Progression
		turnEnded,
		autoRunCompleted,
		noteActivity: noteGroupChatActivity,
		notifyAgentIdle,
		resetModeratorSessionState,
		resetParticipantWatermark,
		sessionAnnounced,
		usageReported,
		// Hosts must drain queued card writes before draining/releasing the backing store.
		drainUsageUpdates: usageUpdates.idle,
		liveOutput,
		// Steering
		runningTurns,
		steerRunningRound,
		steeringVerdict,
		unsettledSteersOnExit,
		// Round state
		settleGroupChatToIdle,
		setModeratorResponseTimeout,
		clearModeratorResponseTimeout,
		getGroupChatReadOnlyState,
		clearPendingParticipants,
		clearActiveParticipantTaskSession,
		markParticipantResponded,
		// Staged workflows
		getWorkflowRun: (groupChatId: string) => workflows.get(groupChatId),
		cancelWorkflow,
		editWorkflowStage,
		dismissWorkflow: (groupChatId: string) => workflows.dismiss(groupChatId),
		forgetWorkflow: (groupChatId: string) => workflows.forget(groupChatId),
		noteWorkflowParticipantRemoved,
	};
}

export type GroupChatEngine = ReturnType<typeof createGroupChatEngine>;
