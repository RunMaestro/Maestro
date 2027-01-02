/**
 * What a Federation lift moves, and whether it may run at all.
 *
 * A lift hands an SSH agent to the `maestro-cli host` on its remote. The provider already ran on
 * that box as the SSH user, so its session files are there: the host gets an agent with the same
 * working directory (the REMOTE one, not the local placeholder in `cwd`), provider, model, effort
 * and arguments, plus every visible tab with its transcript and the SAME provider session id, so
 * the next turn resumes. Queued messages move with it.
 *
 * This module is the one rule both callers share (`maestro-cli lift` now, the desktop Lift action
 * later): {@link liftRefusal} says why an agent cannot be lifted, {@link planAgentLift} builds the
 * `import_agent` payload and the summary a person reads before anything moves, and
 * `liftBusyReason()` (in `lift-pointer.ts`, so the renderer can import it) is the "no running turn"
 * check.
 *
 * Pure. The reachability of the host and the opt-in of the remote are checked by the caller, which
 * owns the connection.
 */

import { asThinkingMode, type SshRemoteConfig, type UsageStats } from '../../types';
import { isPathAtOrUnderRoot } from '../../worktreePaths';
import { normalizeMessagePins } from '../../messagePins';
import type {
	AgentImportInput,
	AgentImportQueuedMessage,
	AgentImportTab,
	TurnOverrides,
} from '../client/types';
import { queuedTurnOverrides } from '../../queuedTurnSettings';
import { aiTabsOf, visibleAiTabsOf } from '../store/read-stores';
import type { AgentRecord, AITabRecord } from '../store/records';
import { transcriptOf } from '../store/transcript';
import { inlineEntryImages, inlineImageList } from '../launch/image-refs';
import { liftBusyReason, peerAgentRef, readLiftedTo } from './lift-pointer';
import { planLiftEnv, type SessionDirSelector } from './lift-env';
import { sshRecordOf } from './rules';
import { AGENT_RUN_SETTINGS, type AgentRunSetting } from './run-settings';
import { normalizeOriginHost, parseQueuedTurnSettings } from '../client/types';
import { isCodexCyberAccessProgram } from '../../codexCyberAccess';

/** Why an agent cannot be lifted. Stable: `--json` reports it as `LIFT_<CODE>`. */
export type LiftRefusalCode =
	/** The agent already moved; its pointer names where. */
	| 'already-lifted'
	/** The agent runs on this machine, so its provider sessions are not on any host. */
	| 'not-ssh'
	/** The agent names an SSH remote that is not configured here any more. */
	| 'remote-missing'
	/** A tab is running a turn. A running turn cannot move. */
	| 'busy'
	/** The agent has no AI tab to move. */
	| 'no-tabs';

export interface LiftRefusal {
	code: LiftRefusalCode;
	message: string;
}

/** The SSH remote an agent's turns run on, or undefined for a local agent. */
export function liftSshRemoteId(agent: AgentRecord): string | undefined {
	const ssh = sshRecordOf(agent.sessionSshRemoteConfig);
	return ssh?.enabled && typeof ssh.remoteId === 'string' && ssh.remoteId
		? ssh.remoteId
		: undefined;
}

/**
 * The directory the agent's provider runs in on the remote: the SSH override, else `cwd` (an agent
 * created on the remote's path keeps it in `cwd`). The same rule `buildDuplicateAgentInput()` uses.
 */
export function liftRemoteCwd(agent: { cwd?: string; sessionSshRemoteConfig?: unknown }): string {
	const ssh = sshRecordOf(agent.sessionSshRemoteConfig);
	const override =
		ssh?.enabled && typeof ssh.workingDirOverride === 'string' ? ssh.workingDirOverride.trim() : '';
	return override || (agent.cwd ?? '').trim();
}

/**
 * The playbook folder the host keeps for the agent, or undefined for the host's default. A folder
 * outside the working directory is a path on the remote the host may not mean the same way, so it
 * stays behind and the host uses `.maestro/playbooks` under `cwd`.
 */
export function liftedAutoRunFolder(agent: AgentRecord, cwd: string): string | undefined {
	const folder = stringField(agent.autoRunFolderPath);
	return folder && cwd && isPathAtOrUnderRoot(folder, cwd) ? folder : undefined;
}

/**
 * The first reason the agent cannot be lifted, from its record alone, or null. Checked in the
 * order a person fixes them. `remotes` is this machine's SSH remote list.
 */
export function liftRefusal(
	agent: AgentRecord,
	remotes: readonly SshRemoteConfig[]
): LiftRefusal | null {
	const pointer = readLiftedTo(agent.liftedTo);
	if (pointer) {
		return {
			code: 'already-lifted',
			message: `"${agent.name}" was already lifted to peer "${pointer.peer}". Send to ${peerAgentRef(pointer.peer, pointer.agentId)} instead.`,
		};
	}
	const remoteId = liftSshRemoteId(agent);
	if (!remoteId) {
		return {
			code: 'not-ssh',
			message: `"${agent.name}" runs on this machine, not on an SSH remote. Only an SSH remote agent can be lifted onto its host.`,
		};
	}
	if (!remotes.some((remote) => remote.id === remoteId)) {
		return {
			code: 'remote-missing',
			message: `"${agent.name}" runs on SSH remote ${remoteId}, which is not configured here. Check it with: maestro-cli list ssh-remotes`,
		};
	}
	const busy = liftBusyReason(agent);
	if (busy) return { code: 'busy', message: busy };
	if (visibleAiTabsOf(agent).length === 0) {
		return { code: 'no-tabs', message: `"${agent.name}" has no AI tab to move.` };
	}
	return null;
}

/** One tab as the plan reports it. The transcript itself rides only in the payload. */
export interface LiftPlanTab {
	id: string;
	name: string | null;
	/** The provider session the host resumes, or null for a tab that never sent a turn. */
	agentSessionId: string | null;
	/** Transcript entries that move. */
	entries: number;
}

/** Something that stays on this machine, and why. */
export interface LiftPlanStay {
	kind:
		| 'secret-env'
		| 'queued-command'
		| 'queued-image'
		| 'queued-held'
		| 'transcript-image'
		| 'hidden-tab'
		| 'auto-run-folder'
		| 'parked-env'
		| 'run-setting';
	/** The env key, queue item id, or tab id. */
	ref: string;
	reason: string;
	/** `transcript-image`: how many images of that tab's transcript stay. */
	count?: number;
}

/** What a lift sends and keeps. Holds no env value and no transcript text: safe to print. */
export interface LiftPlanSummary {
	agent: { id: string; name: string; provider: string };
	peer: string;
	remote: { id: string; name: string };
	/** The working directory on the host: the agent's remote cwd. */
	cwd: string;
	model?: string;
	effort?: string;
	customArgs?: string;
	customPath?: string;
	env: {
		/** Every key sent, sorted. Values are never shown. */
		sent: string[];
		/** Secret keys sent because `--with-env` was given. */
		secretsSent: string[];
		/** Secret keys kept here because `--with-env` was not given. */
		withheld: string[];
		/** The provider's session-dir selector: always sent, and the host checks the dir exists. */
		sessionDir?: SessionDirSelector;
	};
	tabs: LiftPlanTab[];
	activeTabId?: string;
	/** Queued messages that move, by queue item id, in queue order. */
	queued: string[];
	stays: LiftPlanStay[];
	/**
	 * `peer:agentId` of the copy an earlier Move Back left on this host, which this lift replaces
	 * (`runLift()`). Absent for a plain lift.
	 */
	replaces?: string;
	/**
	 * With `replaces`: what the copy's tabs become (`keepDivergentHostTabs()`). `merged` tabs are a
	 * local tab's conversation and merge into it; `copies` went on on both sides and stay as their
	 * own "(on the host)" tab; `added` only the host had.
	 */
	tabMerge?: { merged: number; copies: number; added: number };
}

/**
 * What the host copy's tabs become in the agent that moves, in one sentence (the plan the user
 * confirms), naming only the parts that hold a tab; undefined when the plan does not say or the
 * copy has no tab.
 */
export function formatHostTabMerge(merge: LiftPlanSummary['tabMerge']): string | undefined {
	if (!merge) return undefined;
	const tabs = (n: number, one: string, many: string) =>
		`${n} tab${n === 1 ? '' : 's'} ${n === 1 ? one : many}`;
	const parts: string[] = [];
	if (merge.merged > 0) {
		parts.push(tabs(merge.merged, 'merges', 'merge') + ' into the tab of the same conversation');
	}
	if (merge.copies > 0) {
		parts.push(
			tabs(merge.copies, 'stays', 'stay') +
				' as a copy named "(on the host)" (both sides went on after the Move Back)'
		);
	}
	if (merge.added > 0)
		parts.push(tabs(merge.added, 'comes', 'come') + ' in that only the host had');
	if (parts.length === 0) return undefined;
	return `The host copy's tabs: ${parts.join('; ')}.`;
}

export interface LiftPlan {
	summary: LiftPlanSummary;
	/** What `import_agent` receives. */
	input: AgentImportInput;
	/** The local queue items that moved, so the caller can take them off this machine's queue. */
	movedQueueItemIds: string[];
}

export interface PlanAgentLiftInput {
	agent: AgentRecord;
	remote: SshRemoteConfig;
	/** The peer id the host is addressed by (`peerIdFor()`). */
	peer: string;
	/** The provider-level env (Settings -> Agents), which an agent with no record of its own inherits. */
	providerEnvVars?: Record<string, string>;
	/** Settings -> Environment, which an SSH turn sends beneath the agent's env (`planLiftEnv()`). */
	globalEnvVars?: Record<string, string>;
	/** Send secret env vars too (`--with-env`). */
	withEnv: boolean;
	/**
	 * Whether the host keeps a moved held message held (`import-held` in its capabilities). False:
	 * a held message stays on this machine, held, and the plan says so, since that host would run
	 * it at once (R57). Absent: it does.
	 */
	hostKeepsHeld?: boolean;
	/**
	 * Whether the host stores the run settings (`agent-run-settings` in its capabilities). False:
	 * the ones the agent sets stay here and the plan names them. Absent: it does.
	 */
	hostTakesRunSettings?: boolean;
	/** Whether the host is headless: it keeps Codex auto reset, and has no app to spend a reset. */
	hostIsHeadless?: boolean;
}

function stringField(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

const RUN_SETTING_LABELS: Record<AgentRunSetting, string> = {
	additionalDirectories: 'Additional directories',
	retryOnAvailabilityErrors: 'Agent Resilience for outages (off)',
	retryOnTokenExhaustion: 'Agent Resilience for quota (off)',
	codexAutoResetOnExhaustion: 'Codex auto reset',
	cyberAccessProgram: 'Cyber access program',
};

/** Whether the agent sets this run setting to something other than its default. */
function setsRunSetting(agent: AgentRecord, key: AgentRunSetting): boolean {
	const value = agent[key];
	switch (key) {
		case 'additionalDirectories':
			return Array.isArray(value) && value.length > 0;
		case 'cyberAccessProgram':
			return agent.toolType === 'codex' && isCodexCyberAccessProgram(value);
		case 'codexAutoResetOnExhaustion':
			return value === true;
		default:
			return value === false;
	}
}

/** The settings the hosted agent runs without, by name. A parked env var's value is never read. */
function planSettingStays(input: PlanAgentLiftInput): LiftPlanStay[] {
	const { agent } = input;
	const parked = agent.customEnvVarsDisabled;
	const stays: LiftPlanStay[] = (
		parked && typeof parked === 'object' && !Array.isArray(parked) ? Object.keys(parked) : []
	)
		.sort()
		.map((key) => ({
			kind: 'parked-env',
			ref: key,
			reason: 'Switched off here, so no turn uses it. Switch it on to send it to the host.',
		}));
	for (const key of AGENT_RUN_SETTINGS) {
		if (!setsRunSetting(agent, key)) continue;
		if (input.hostTakesRunSettings === false) {
			stays.push({
				kind: 'run-setting',
				ref: RUN_SETTING_LABELS[key],
				reason:
					'The Maestro on the host is too old to keep it. Update Maestro there, and it is sent.',
			});
		} else if (key === 'codexAutoResetOnExhaustion' && input.hostIsHeadless) {
			stays.push({
				kind: 'run-setting',
				ref: RUN_SETTING_LABELS[key],
				reason:
					'The host keeps the setting, but it runs no desktop app, and only the app spends a reset.',
			});
		}
	}
	return stays;
}

function usageStatsOf(value: unknown): UsageStats | undefined {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as UsageStats)
		: undefined;
}

/**
 * One tab as the host imports it, and how many images of its transcript this machine's image store
 * could not read: those are left out of the host's copy (the refs stay on this machine's record).
 */
function importTabOf(tab: AITabRecord): { tab: AgentImportTab; unresolvedImages: number } {
	const showThinking = asThinkingMode(tab.showThinking);
	const usageStats = usageStatsOf(tab.usageStats);
	let unresolvedImages = 0;
	const logs = transcriptOf(tab).map((entry) => {
		const inlined = inlineEntryImages(entry);
		unresolvedImages += inlined.unresolved;
		return inlined.entry;
	});
	return {
		tab: {
			id: tab.id,
			...(tab.name !== undefined ? { name: tab.name } : {}),
			...(typeof tab.starred === 'boolean' ? { starred: tab.starred } : {}),
			...(tab.pinnedMessages !== undefined
				? { pinnedMessages: normalizeMessagePins(tab.pinnedMessages) }
				: {}),
			agentSessionId: stringField(tab.agentSessionId) ?? null,
			...(typeof tab.createdAt === 'number' ? { createdAt: tab.createdAt } : {}),
			...(typeof tab.saveToHistory === 'boolean' ? { saveToHistory: tab.saveToHistory } : {}),
			...(showThinking ? { showThinking } : {}),
			...(typeof tab.readOnlyMode === 'boolean' ? { readOnlyMode: tab.readOnlyMode } : {}),
			...(stringField(tab.customModel) ? { model: tab.customModel } : {}),
			...(stringField(tab.customEffort) ? { effort: tab.customEffort } : {}),
			...(isCodexCyberAccessProgram(tab.cyberAccessProgram)
				? { cyberAccessProgram: tab.cyberAccessProgram }
				: {}),
			...(usageStats ? { usageStats } : {}),
			logs,
		},
		unresolvedImages,
	};
}

interface StoredQueueItem {
	id?: unknown;
	tabId?: unknown;
	type?: unknown;
	text?: unknown;
	images?: unknown;
	command?: unknown;
	originHost?: unknown;
	paused?: unknown;
	turnSettings?: unknown;
	readOnlyMode?: unknown;
	turnReadOnly?: unknown;
	turnSaveToHistory?: unknown;
	autoDrive?: unknown;
}

/** The choices a stored queued item froze when it was queued, as a host's per-turn overrides. */
function storedQueueItemOverrides(item: StoredQueueItem): TurnOverrides | undefined {
	const bool = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
	return queuedTurnOverrides({
		turnSettings: parseQueuedTurnSettings(item.turnSettings),
		readOnlyMode: bool(item.readOnlyMode),
		turnReadOnly: bool(item.turnReadOnly),
		turnSaveToHistory: bool(item.turnSaveToHistory),
		autoDrive: item.autoDrive === true,
	});
}

/** Queued messages that move, and the queue entries that stay with the reason. */
function planQueue(
	agent: AgentRecord,
	tabIds: ReadonlySet<string>,
	hostKeepsHeld: boolean
): { queue: AgentImportQueuedMessage[]; moved: string[]; stays: LiftPlanStay[] } {
	const items = Array.isArray(agent.executionQueue) ? (agent.executionQueue as unknown[]) : [];
	const queue: AgentImportQueuedMessage[] = [];
	const moved: string[] = [];
	const stays: LiftPlanStay[] = [];
	for (const raw of items) {
		if (!raw || typeof raw !== 'object') continue;
		const item = raw as StoredQueueItem;
		const id = typeof item.id === 'string' ? item.id : '';
		if (!id) continue;
		if (item.type !== 'message' || typeof item.text !== 'string') {
			// A slash command is expanded by this machine's command list, which the host does not share.
			const command = typeof item.command === 'string' ? item.command : 'a command';
			stays.push({
				kind: 'queued-command',
				ref: id,
				reason: `Queued ${command} is a command, which only this machine expands.`,
			});
			continue;
		}
		if (typeof item.tabId !== 'string' || !tabIds.has(item.tabId)) {
			stays.push({
				kind: 'queued-command',
				ref: id,
				reason: 'Queued for a tab that does not move.',
			});
			continue;
		}
		// A host too old to keep it held would run it at once: it stays here, held (R57).
		if (item.paused === true && !hostKeepsHeld) {
			stays.push({
				kind: 'queued-held',
				ref: id,
				reason:
					'The host runs a moved message at once, so a held one stays on this machine, held. Update Maestro on the host to move it.',
			});
			continue;
		}
		const images = Array.isArray(item.images)
			? item.images.filter((image): image is string => typeof image === 'string')
			: [];
		// A stored image reference names this machine's image store, which the host cannot read:
		// it moves as its bytes. Only one that cannot be read here stays.
		const { inline, unresolved } = inlineImageList(images);
		if (unresolved > 0) {
			stays.push({
				kind: 'queued-image',
				ref: id,
				reason: `${unresolved} image(s) on this queued message could not be read from this machine's image store and do not move.`,
			});
		}
		const overrides = storedQueueItemOverrides(item);
		const originHost = normalizeOriginHost(item.originHost);
		queue.push({
			tabId: item.tabId,
			text: item.text,
			...(inline.length > 0 ? { images: inline } : {}),
			// A message the person held stays held on the host, until they resume it (R50).
			...(item.paused === true ? { held: true } : {}),
			// The model, effort, read-only and save to History choices it was queued with: settings
			// are codified at send, so it runs on the host as it would have here (R55).
			...(overrides ? { overrides } : {}),
			...(originHost ? { originHost } : {}),
		});
		moved.push(id);
	}
	return { queue, moved, stays };
}

/**
 * The payload and the readable plan of a lift. Call it after {@link liftRefusal} returned null.
 * Hidden consult tabs stay: they belong to the consult that opened them, on this machine.
 */
export function planAgentLift(input: PlanAgentLiftInput): LiftPlan {
	const { agent, remote, peer } = input;
	const cwd = liftRemoteCwd(agent);
	const env = planLiftEnv({
		provider: agent.toolType,
		customEnvVars: agent.customEnvVars,
		providerEnvVars: input.providerEnvVars,
		globalEnvVars: input.globalEnvVars,
		withEnv: input.withEnv,
	});

	const tabs = visibleAiTabsOf(agent);
	const tabIds = new Set(tabs.map((tab) => tab.id));
	const imported = tabs.map(importTabOf);
	const importTabs = imported.map(({ tab }) => tab);
	const activeTabId =
		typeof agent.activeTabId === 'string' && tabIds.has(agent.activeTabId)
			? agent.activeTabId
			: undefined;
	const {
		queue,
		moved,
		stays: queueStays,
	} = planQueue(agent, tabIds, input.hostKeepsHeld !== false);

	const stays: LiftPlanStay[] = env.withheld.map((key) => ({
		kind: 'secret-env' as const,
		ref: key,
		reason: 'Secret. Pass --with-env to send it.',
	}));
	for (const tab of aiTabsOf(agent)) {
		if (tabIds.has(tab.id)) continue;
		stays.push({
			kind: 'hidden-tab',
			ref: tab.id,
			reason: 'A hidden consult tab belongs to the consult that opened it on this machine.',
		});
	}
	// An image of a transcript that this machine's image store cannot read does not move: said
	// per tab, with the count, so the plan the person confirms names it (R52).
	imported.forEach(({ tab, unresolvedImages }) => {
		if (unresolvedImages === 0) return;
		// Named with its id too: two tabs may share a name, and each must show in the plan.
		const name = tab.name ? `"${tab.name}" (${tab.id})` : tab.id;
		stays.push({
			kind: 'transcript-image',
			ref: tab.id,
			count: unresolvedImages,
			reason: `${unresolvedImages} image(s) in the conversation ${name} could not be read from this machine's image store and do not move. They stay in this machine's copy.`,
		});
	});
	stays.push(...queueStays, ...planSettingStays(input));

	const autoRunFolder = stringField(agent.autoRunFolderPath);
	const keepAutoRun = liftedAutoRunFolder(agent, cwd) !== undefined;
	if (autoRunFolder && !keepAutoRun) {
		stays.push({
			kind: 'auto-run-folder',
			ref: autoRunFolder,
			reason: 'Outside the working directory. The host uses .maestro/playbooks under it.',
		});
	}

	const model = stringField(agent.customModel);
	const effort = stringField(agent.customEffort);
	const customArgs = stringField(agent.customArgs);
	const customPath = stringField(agent.customPath);
	const nudgeMessage = stringField(agent.nudgeMessage);
	const newSessionMessage = stringField(agent.newSessionMessage);
	const contextWindow =
		typeof agent.customContextWindow === 'number' && agent.customContextWindow > 0
			? agent.customContextWindow
			: undefined;

	const importInput: AgentImportInput = {
		agent: {
			name: agent.name,
			provider: agent.toolType,
			cwd,
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(customPath ? { customPath } : {}),
			...(customArgs ? { customArgs } : {}),
			...(Object.keys(env.send).length > 0 ? { env: env.send } : {}),
			...(keepAutoRun ? { autoRunFolderPath: autoRunFolder } : {}),
			...(nudgeMessage ? { nudgeMessage } : {}),
			...(newSessionMessage ? { newSessionMessage } : {}),
		},
		tabs: importTabs,
		...(activeTabId ? { activeTabId } : {}),
		...(queue.length > 0 ? { queue } : {}),
		// The host stores it, and replaces a copy a Move Back left only when it carries this id.
		liftedFromAgentId: agent.id,
	};

	const summary: LiftPlanSummary = {
		agent: { id: agent.id, name: agent.name, provider: agent.toolType },
		peer,
		remote: { id: remote.id, name: remote.name },
		cwd,
		...(model ? { model } : {}),
		...(effort ? { effort } : {}),
		...(customArgs ? { customArgs } : {}),
		...(customPath ? { customPath } : {}),
		env: {
			sent: Object.keys(env.send).sort(),
			secretsSent: env.secretsSent,
			withheld: env.withheld,
			...(env.sessionDir ? { sessionDir: env.sessionDir } : {}),
		},
		tabs: importTabs.map((tab) => ({
			id: tab.id,
			name: tab.name ?? null,
			agentSessionId: tab.agentSessionId ?? null,
			entries: tab.logs.length,
		})),
		...(activeTabId ? { activeTabId } : {}),
		queued: moved,
		stays,
	};

	return { summary, input: importInput, movedQueueItemIds: moved };
}
