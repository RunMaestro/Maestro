/**
 * The pure rules behind the agent, group, and tab commands (gap L1a).
 *
 * The desktop spreads these rules across `useSessionCrud`, `useSessionLifecycle`,
 * `useGroupManagement`, `tabHelpers`, and a drifted duplicate in
 * `useAppRemoteEventListeners`. Here each one is a function of plain data: no
 * store, no IPC, no clock of its own (a `RuleContext` supplies ids, time, and
 * randomness). The repository (`repository.ts`) runs them under a mutation queue;
 * the desktop can call the same functions on its own state (L1b, Phase 9), and
 * the renderer's `validateNewSession` / `validateEditSession` and
 * `withWorkingDirectory` already do.
 *
 * Records are replaced, never mutated: every function returns new objects and
 * leaves its input alone, and keeps every key it was not asked to change
 * (DD-5), so a field this build has never heard of survives.
 */

import { parseAutoDriveEdit } from '../../autoDrive';
import { isEnvKeepList, stripBlankEnvVars, withKeptEnvVars } from '../../agentEnvironment';
import { isValidAgentId } from '../../agentIds';
import { isSameDirectory, rebasePathOntoRoot } from '../../agentWorkingDirectory';
import { canonicalJson } from '../../canonicalJson';
import { isCodexTransport } from '../../codexTransport';
import { isHarnessControlMode, supportsNativeControl } from '../providers/native-control';
import { PEER_GRANT_FIELDS, parsePeerAgentRows, parsePeerGrantValue } from '../../peerAgents';
import { validateGroupAppearance } from '../../groupAppearance';
import { canCreateGroupInside, removeGroupAndPromoteChildren } from '../../groupHierarchy';
import { PLAYBOOKS_DIR } from '../../maestro-paths';
import {
	asThinkingMode,
	type Group,
	type ThinkingMode,
	type ToolType,
	type UsageStats,
} from '../../types';
import { generateUUID } from '../../uuid';
import { normalizeMessagePins } from '../../messagePins';
import { addUsageStats } from '../streaming/usage-totals';
import type {
	AgentCreateInput,
	AgentImportInput,
	AgentImportTab,
	AgentPatch,
	AgentPatchField,
	AgentSshSettings,
	GroupCreateInput,
	TabPatch,
} from '../client/types';
import { readTurnEntryId } from '../client/types';
import type {
	AgentRecord,
	AgentSshRecord,
	AITabRecord,
	ClosedTabRecord,
	GroupRecord,
	TabRefRecord,
} from '../store/records';
import { TURN_CANCELED_NOTE, type LogEntryRecord } from '../store/transcript';
import { withoutSpentHandoff } from '../translation/plain-text';
import { switchTabProvider } from '../translation/session';
import {
	matchesNativeSessionBinding,
	switchAgentProvider,
	updateProviderSlot,
	type NativeSessionBinding,
	type ProviderSwitchAgent,
	type ProviderSwitchTab,
} from './providerSwap';
import { AGENT_RUN_SETTINGS, runSettingsIn, runSettingsProblem } from './run-settings';
import { isCodexCyberAccessProgram } from '../../codexCyberAccess';

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/** What a rule needs from outside: ids, the clock, and a random draw. Tests inject fixed ones. */
export interface RuleContext {
	newId(): string;
	now(): number;
	/** `[0, 1)`, like `Math.random`. */
	random(): number;
}

export const DEFAULT_RULE_CONTEXT: RuleContext = {
	newId: generateUUID,
	now: () => Date.now(),
	random: () => Math.random(),
};

/** The settings a new tab starts from (`defaultSaveToHistory`, `defaultShowThinking`, `newTabPlacement`). */
export interface TabDefaults {
	saveToHistory: boolean;
	showThinking: ThinkingMode;
	placement: 'end' | 'after-current';
}

/** The desktop's defaults: save to History, no thinking, a new tab at the end of the strip. */
export const DEFAULT_TAB_DEFAULTS: TabDefaults = {
	saveToHistory: true,
	showThinking: 'off',
	placement: 'end',
};

/** The tab defaults a settings document holds. A key the person never touched reads as the default. */
export function tabDefaultsFromSettings(
	settings: Record<string, unknown> | undefined
): TabDefaults {
	const placement = settings?.newTabPlacement;
	return {
		saveToHistory: settings?.defaultSaveToHistory !== false,
		showThinking:
			asThinkingMode(settings?.defaultShowThinking) ?? DEFAULT_TAB_DEFAULTS.showThinking,
		placement:
			placement === 'end' || placement === 'after-current'
				? placement
				: DEFAULT_TAB_DEFAULTS.placement,
	};
}

/** A rule's failure: a code the caller maps onto `ClientErrorCode`, and text safe to show. */
export type RuleFailure = { ok: false; code: 'invalid' | 'rejected'; message: string };
export type RuleResult<T> = { ok: true; value: T } | RuleFailure;

const invalid = (message: string): RuleFailure => ({ ok: false, code: 'invalid', message });

/**
 * An agent's SSH config, or undefined. A record read from disk is not trusted: a
 * value that is not an object (a hand edit, a build that stored something else) reads
 * as "no SSH config" rather than throwing in a rule.
 */
export function sshRecordOf(value: unknown): AgentSshRecord | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as AgentSshRecord)
		: undefined;
}

// ---------------------------------------------------------------------------
// Names and validation
// ---------------------------------------------------------------------------

export const MAX_AGENT_NAME_LENGTH = 100;

/** An agent name as typed: trimmed, present, and not longer than the Left Bar can hold. */
export function checkAgentName(name: unknown): RuleResult<string> {
	const trimmed = typeof name === 'string' ? name.trim() : '';
	if (!trimmed) return invalid('The agent needs a name.');
	if (trimmed.length > MAX_AGENT_NAME_LENGTH) {
		return invalid(`The name must be ${MAX_AGENT_NAME_LENGTH} characters or fewer.`);
	}
	return { ok: true, value: trimmed };
}

/** What `validateNewAgent` and `validateAgentRename` report. The renderer's `SessionValidationResult`. */
export interface AgentValidationResult {
	valid: boolean;
	error?: string;
	errorField?: 'name' | 'directory';
	/** A directory conflict the person can acknowledge and go on. */
	warning?: string;
	warningField?: 'directory';
	/** Names of the conflicting agents, for display. */
	conflictingAgents?: string[];
}

/** The fields of an existing agent the validators read. A renderer `Session` and an `AgentRecord` both fit. */
export interface ValidatedAgent {
	id: string;
	name: string;
	cwd?: string;
	projectRoot?: string;
	/** Read through `sshRecordOf`; typed `unknown` so an untrusted `AgentRecord` fits. */
	sessionSshRemoteConfig?: unknown;
	sshRemoteId?: unknown;
	sshRemote?: unknown;
}

/** The SSH remote an agent runs on, or null for a local one. */
function sshRemoteIdOf(agent: ValidatedAgent): string | null {
	const config = sshRecordOf(agent.sessionSshRemoteConfig);
	// `sessionSshRemoteConfig` is the canonical per-agent SSH config.
	if (config?.enabled && typeof config.remoteId === 'string' && config.remoteId) {
		return config.remoteId;
	}
	// Fall back to the flattened fields set during the agent lifecycle.
	const flat = typeof agent.sshRemoteId === 'string' ? agent.sshRemoteId : '';
	const nested = (agent.sshRemote as { id?: unknown } | null | undefined)?.id;
	return flat || (typeof nested === 'string' ? nested : '') || null;
}

/** Trailing slashes dropped and case folded, so `/A/b/` and `/a/b` name one directory. */
function comparableDirectory(dir: string): string {
	return dir.replace(/\/+$/, '').toLowerCase();
}

/**
 * The agent already using `name`, compared trimmed (both sides: a stored name
 * can keep surrounding spaces) and case-insensitively, the same way both
 * validators below reject a duplicate. A blank name matches nothing.
 * `excludeAgentId` skips the agent being renamed.
 *
 * Exported so a form can flag the clash while the user is still typing,
 * instead of only at submit (MAESTRO-199: the onboarding wizard took a
 * duplicate name on step 1 and refused it only at launch, after the whole
 * planning conversation).
 */
export function findAgentWithName<T extends Pick<ValidatedAgent, 'id' | 'name'>>(
	name: string,
	existing: readonly T[],
	excludeAgentId?: string
): T | undefined {
	const wanted = name.trim().toLowerCase();
	if (!wanted) return undefined;
	return existing.find(
		(agent) => agent.id !== excludeAgentId && agent.name.trim().toLowerCase() === wanted
	);
}

/**
 * Whether a new agent can be created with this name and directory.
 *
 * 1. Names are unique across agents, ignoring case (a hard error).
 * 2. A directory another agent on the SAME host already uses is a warning the
 *    person can acknowledge: two agents in one directory can clobber each
 *    other's work. Agents on different hosts (local, or different SSH remotes)
 *    never conflict.
 */
export function validateNewAgent(
	name: string,
	directory: string,
	existing: readonly ValidatedAgent[],
	sshRemoteId?: string | null
): AgentValidationResult {
	const duplicate = findAgentWithName(name, existing);
	if (duplicate) {
		return {
			valid: false,
			error: `An agent named "${duplicate.name}" already exists`,
			errorField: 'name',
		};
	}

	const wanted = comparableDirectory(directory);
	const remoteId = sshRemoteId || null;
	const conflicting = existing.filter(
		(agent) =>
			comparableDirectory(agent.projectRoot || agent.cwd || '') === wanted &&
			sshRemoteIdOf(agent) === remoteId
	);
	if (conflicting.length > 0) {
		const names = conflicting.map((agent) => agent.name);
		const list = names.length === 1 ? `"${names[0]}"` : names.map((n) => `"${n}"`).join(', ');
		return {
			valid: true,
			warning: `This directory is already used by ${list}. Running multiple agents in the same directory may cause them to clobber each other's work.`,
			warningField: 'directory',
			conflictingAgents: names,
		};
	}
	return { valid: true };
}

/** Whether an agent can take this name: unique across the OTHER agents, ignoring case. */
export function validateAgentRename(
	name: string,
	agentId: string,
	existing: readonly ValidatedAgent[]
): AgentValidationResult {
	const duplicate = findAgentWithName(name, existing, agentId);
	if (duplicate) {
		return {
			valid: false,
			error: `An agent named "${duplicate.name}" already exists`,
			errorField: 'name',
		};
	}
	return { valid: true };
}

/** The create input after its cheap checks: a name, a runnable provider, a directory. */
export interface CheckedCreateInput {
	name: string;
	provider: ToolType;
	cwd: string;
}

/** The checks a client can make without the filesystem. The WebSocket client runs them before it sends. */
export function checkAgentCreateInput(input: AgentCreateInput): RuleResult<CheckedCreateInput> {
	const name = checkAgentName(input.name);
	if (!name.ok) return name;
	const provider = input.provider;
	if (!provider || provider === 'terminal' || !isValidAgentId(provider)) {
		return invalid(`Unknown provider "${provider}".`);
	}
	const cwd = input.cwd?.trim();
	if (!cwd) return invalid('The agent needs a working directory.');
	return { ok: true, value: { name: name.value, provider: provider as ToolType, cwd } };
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

/** A fresh AI tab: no provider session yet, the settings defaults, an empty transcript. */
export function buildTabRecord(ctx: RuleContext, defaults: TabDefaults): AITabRecord {
	return {
		id: ctx.newId(),
		agentSessionId: null,
		name: null,
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: ctx.now(),
		state: 'idle',
		saveToHistory: defaults.saveToHistory,
		showThinking: defaults.showThinking,
	};
}

function countOf(value: unknown): number {
	return Array.isArray(value) ? value.length : 0;
}

/** The index of the tab the person is looking at in `unifiedTabOrder`, by the renderer's precedence. */
function activeOrderIndex(agent: AgentRecord, order: readonly TabRefRecord[]): number {
	const find = (type: string, id: unknown): number =>
		typeof id === 'string' && id
			? order.findIndex((ref) => ref.type === type && ref.id === id)
			: -1;
	if (typeof agent.activeGroupId === 'string' && agent.activeGroupId) {
		const group = find('group', agent.activeGroupId);
		if (group !== -1) return group;
	}
	if (agent.activeTerminalTabId) return find('terminal', agent.activeTerminalTabId);
	if (agent.activeFileTabId) return find('file', agent.activeFileTabId);
	if (agent.activeBrowserTabId) return find('browser', agent.activeBrowserTabId);
	if (agent.activeSketchTabId) return find('sketch', agent.activeSketchTabId);
	return find('ai', agent.activeTabId);
}

/**
 * Where a new tab's ref goes in `unifiedTabOrder`: at the end, or directly to the
 * right of the tab the person is looking at (`newTabPlacement`). When the active
 * tab cannot be located the ref is appended either way.
 */
export function insertAfterActiveInUnifiedTabOrder(
	agent: AgentRecord,
	ref: TabRefRecord,
	placement: TabDefaults['placement']
): TabRefRecord[] {
	const order = Array.isArray(agent.unifiedTabOrder) ? agent.unifiedTabOrder : [];
	if (placement === 'end') return [...order, ref];
	const active = activeOrderIndex(agent, order);
	if (active === -1) return [...order, ref];
	return [...order.slice(0, active + 1), ref, ...order.slice(active + 1)];
}

/**
 * Add a fresh AI tab. It is inserted by the placement setting and never made the
 * active one: a create from a script must not move what the person is looking at
 * (CO-4), so `activeTabId` and every other active id stay as they were.
 */
export function addTabRecord(
	agent: AgentRecord,
	ctx: RuleContext,
	defaults: TabDefaults,
	requestedId?: string
): { agent: AgentRecord; tab: AITabRecord } {
	const tab = buildTabRecord(ctx, defaults);
	// The id a client already drew the tab under, when no tab of the agent has it (R15).
	const taken = (agent.aiTabs ?? []).some((existing) => existing.id === requestedId);
	if (requestedId && !taken) tab.id = requestedId;
	const next: AgentRecord = {
		...agent,
		aiTabs: [...(Array.isArray(agent.aiTabs) ? agent.aiTabs : []), tab],
		unifiedTabOrder: insertAfterActiveInUnifiedTabOrder(
			agent,
			{ type: 'ai', id: tab.id },
			defaults.placement
		),
	};
	// An agent that had no AI tab to point at (only non-AI tabs were open) now has one.
	if (!agent.activeTabId) next.activeTabId = tab.id;
	return { agent: next, tab };
}

/** The pairing a consult tab belongs to: which agent, and which of its tabs, asked. */
export interface ConsultTabKey {
	sourceSessionId: string;
	sourceTabId: string;
}

/** The consult tab an agent keeps for `key`, if one exists. A hidden tab is found like any other. */
export function findConsultTabRecord(
	agent: AgentRecord,
	key: ConsultTabKey
): AITabRecord | undefined {
	return agent.aiTabs?.find(
		(tab) =>
			tab.consultOrigin?.sourceSessionId === key.sourceSessionId &&
			tab.consultOrigin?.sourceTabId === key.sourceTabId
	);
}

/**
 * How many hidden consult tabs one agent keeps. Each (asking agent, asking tab) pairing gets its
 * own, and a remote asker sends a key of its own per conversation, so without a cap a peer that
 * sends many keys grows the agent's tab list without bound. Past the cap the least recently used
 * idle one gives up its slot to the new pairing.
 */
export const MAX_CONSULT_TABS_PER_AGENT = 50;

/** The fields of a tab, desktop (`AITab`) or headless (`AITabRecord`), the consult cap reads. */
export interface ConsultCapTab {
	id: string;
	hidden?: boolean;
	consultOrigin?: ConsultTabKey;
	state?: string;
	logs?: unknown[];
	createdAt?: number;
}

/** When a consult tab was last used: its newest transcript entry, or its creation. */
export function consultTabLastUsedAt(tab: ConsultCapTab): number {
	let latest = typeof tab.createdAt === 'number' ? tab.createdAt : 0;
	for (const entry of Array.isArray(tab.logs) ? tab.logs : []) {
		const at = (entry as { timestamp?: unknown } | null)?.timestamp;
		if (typeof at === 'number' && at > latest) latest = at;
	}
	return latest;
}

/** What the consult cap must leave alone, and the cap itself. */
export interface ConsultCapOptions {
	/**
	 * Consult tabs a consult is running in now. Neither host stores a consult tab as busy while
	 * its consult runs (the consult is a background process, not a turn of the tab), so the
	 * caller names them: the desktop from its in-flight consults, a headless host from its own.
	 */
	inUseTabIds?: ReadonlySet<string>;
	cap?: number;
}

/**
 * The hidden consult tab a NEW pairing replaces, or `undefined` when the agent is under the cap
 * and the new tab is simply added. Only hidden consult tabs count: a consult tab the person
 * revealed is theirs now. A consult tab in use (named in `inUseTabIds`, or stored busy) is never
 * chosen, so a consult in flight keeps its tab and its answer lands; when every one is in use the
 * new tab is added past the cap rather than refused. Both host kinds (the desktop's
 * `ensureConsultTab` and the headless `openConsultTabRecord`) call this one rule.
 */
export function consultTabToReplace<T extends ConsultCapTab>(
	tabs: readonly T[] | undefined,
	options: ConsultCapOptions = {}
): T | undefined {
	const cap = options.cap ?? MAX_CONSULT_TABS_PER_AGENT;
	const consultTabs = (tabs ?? []).filter((tab) => tab.consultOrigin && tab.hidden === true);
	if (consultTabs.length < cap) return undefined;
	let oldest: T | undefined;
	for (const tab of consultTabs) {
		if (tab.state === 'busy' || options.inUseTabIds?.has(tab.id)) continue;
		if (!oldest || consultTabLastUsedAt(tab) < consultTabLastUsedAt(oldest)) oldest = tab;
	}
	return oldest;
}

/** What opening a consult tab writes: who asked, what the tab is called, and the question. */
export interface ConsultTabOpen {
	key: ConsultTabKey;
	/** The tab's label (`↩ <source agent>`), used only when the tab is created. */
	name: string;
	/** The question, as the first (or next) user entry of the consult tab. */
	question: LogEntryRecord;
	/** Consult tabs of this agent a consult is running in now: the cap never replaces them. */
	inUseTabIds?: ReadonlySet<string>;
}

/**
 * Find or create the HIDDEN consult tab for a (source agent, source tab) pairing and append the
 * question to it. A repeat consult from the same pairing reuses the tab, and its captured provider
 * session id comes back so the target resumes it.
 *
 * A consult is background work on the consulted agent, so this changes nothing the person sees
 * there: the tab is hidden (no chip), it is never made the active tab and no other active id moves,
 * and it is not saved to History as a conversation of its own (the consult records its own entry).
 * Its ref still joins `unifiedTabOrder`, which is what restores its place if it is ever revealed.
 */
export function openConsultTabRecord(
	agent: AgentRecord,
	open: ConsultTabOpen,
	ctx: RuleContext,
	defaults: TabDefaults
): { agent: AgentRecord; tab: AITabRecord; resumeAgentSessionId?: string; created: boolean } {
	const existing = findConsultTabRecord(agent, open.key);
	if (existing) {
		const tab = {
			...existing,
			logs: [...(Array.isArray(existing.logs) ? existing.logs : []), open.question],
		};
		return {
			agent: {
				...agent,
				aiTabs: (agent.aiTabs ?? []).map((entry) => (entry.id === tab.id ? tab : entry)),
			},
			tab,
			resumeAgentSessionId: existing.agentSessionId ?? undefined,
			created: false,
		};
	}
	const tab: AITabRecord = {
		...buildTabRecord(ctx, { ...defaults, saveToHistory: false }),
		name: open.name,
		logs: [open.question],
		hidden: true,
		consultOrigin: { ...open.key },
	};
	// At the cap, the least recently used hidden consult tab gives up its slot. The new pairing
	// gets a fresh tab (never the old one's provider session), so no asker resumes another's.
	const replaced = consultTabToReplace(agent.aiTabs, { inUseTabIds: open.inUseTabIds });
	const tabs = Array.isArray(agent.aiTabs) ? agent.aiTabs : [];
	const order = Array.isArray(agent.unifiedTabOrder) ? agent.unifiedTabOrder : [];
	return {
		agent: {
			...agent,
			aiTabs: [...tabs.filter((entry) => entry.id !== replaced?.id), tab],
			unifiedTabOrder: [
				...order.filter((ref) => !(ref.type === 'ai' && ref.id === replaced?.id)),
				{ type: 'ai', id: tab.id },
			],
		},
		tab,
		created: true,
	};
}

/** What a finished consult writes onto its consult tab. */
export interface ConsultAnswerRecord {
	/** The answer, or the failure with its termination note, as one transcript entry. */
	entry: LogEntryRecord;
	/** The provider the consult ran under, so the resume token lands on that provider's slot. */
	provider: string;
	/** The target's provider session id. Present only for a consult that SUCCEEDED (B18). */
	agentSessionId?: string;
}

/**
 * The consult tab after its answer: the entry appended, and the provider session id stored only
 * when the consult succeeded, so a run that auth, usage or CLI errored is never resumed. The tab's
 * `hasUnread` is never touched: a consult is answered in the background.
 */
export function recordConsultAnswerRecord(
	tab: AITabRecord,
	agent: AgentRecord,
	answer: ConsultAnswerRecord
): AITabRecord {
	const appended: AITabRecord = {
		...tab,
		logs: [...(Array.isArray(tab.logs) ? tab.logs : []), answer.entry],
	};
	return answer.agentSessionId
		? recordTabSession(withoutSpentHandoff(appended, answer.provider), agent, answer.provider, {
				agentSessionId: answer.agentSessionId,
			})
		: appended;
}

export interface CloseTabOutcome {
	agent: AgentRecord;
	/** What the archive receives. */
	closed: ClosedTabRecord;
	/** Created because no tab of any kind survived: an agent always has something to type into. */
	freshTab?: AITabRecord;
}

/**
 * Close one AI tab (CH-1). A tab the strip does not draw (a hidden consult tab)
 * is not closable from here and answers `null`, as does an unknown id.
 *
 * - When the closed tab was the active one, `activeTabId` moves to the AI tab to
 *   its left in strip order, or the one that was to its right when it led the strip.
 * - A fresh tab is created only when no tab of ANY kind survives. When only
 *   file, terminal, browser, or sketch tabs survive, `activeTabId` becomes `''`.
 * - The file, terminal, browser, and sketch active ids and `inputMode` are never touched
 *   (CO-4): the desktop helper may switch the view to a neighbouring terminal
 *   tab, and a script closing a tab must not do that.
 */
export function closeTabRecord(
	agent: AgentRecord,
	tabId: string,
	ctx: RuleContext,
	defaults: TabDefaults
): CloseTabOutcome | null {
	const tabs = Array.isArray(agent.aiTabs) ? agent.aiTabs : [];
	const index = tabs.findIndex((tab) => tab.id === tabId);
	if (index === -1 || tabs[index].hidden === true) return null;

	const closed: ClosedTabRecord = {
		tab: { ...tabs[index] },
		index,
		closedAt: ctx.now(),
		...(typeof agent.toolType === 'string' ? { toolType: agent.toolType } : {}),
	};
	let aiTabs = tabs.filter((tab) => tab.id !== tabId);
	const visible = aiTabs.filter((tab) => tab.hidden !== true);
	const otherTabs =
		countOf(agent.filePreviewTabs) +
		countOf(agent.terminalTabs) +
		countOf(agent.browserTabs) +
		countOf(agent.sketchTabs);

	let order = (Array.isArray(agent.unifiedTabOrder) ? agent.unifiedTabOrder : []).filter(
		(ref) => !(ref.type === 'ai' && ref.id === tabId)
	);
	let activeTabId = typeof agent.activeTabId === 'string' ? agent.activeTabId : '';
	let freshTab: AITabRecord | undefined;

	if (visible.length === 0 && otherTabs === 0) {
		// Hidden consult tabs stay beside the replacement: they are the person's data.
		freshTab = buildTabRecord(ctx, defaults);
		aiTabs = [...aiTabs, freshTab];
		order = [...order, { type: 'ai', id: freshTab.id }];
		activeTabId = freshTab.id;
	} else if (visible.length === 0) {
		activeTabId = '';
	} else if (activeTabId === tabId) {
		activeTabId = neighbourTabId(agent, tabs, tabId, visible);
	}

	return {
		agent: { ...agent, aiTabs, unifiedTabOrder: order, activeTabId },
		closed,
		...(freshTab ? { freshTab } : {}),
	};
}

export interface ReopenTabOutcome {
	agent: AgentRecord;
	/** The tab that is open now. */
	tabId: string;
	/** The conversation already had a tab: nothing was added, and `tabId` names that tab. */
	wasDuplicate?: boolean;
}

/**
 * Reopen one archived tab (Cmd+Shift+T, a Federation peer's reopen): back where it sat in
 * `aiTabs`, at the end of the strip order, in the background (the active tab, the other active
 * ids, and `inputMode` are never touched). A conversation that already has a visible tab is not
 * opened twice (same session id, and the same observed binding when it has one). The tab keeps its
 * id unless another tab took it since.
 */
export function reopenTabRecord(
	agent: AgentRecord,
	closed: ClosedTabRecord,
	ctx: RuleContext
): ReopenTabOutcome {
	const tabs = Array.isArray(agent.aiTabs) ? agent.aiTabs : [];
	// The live session fields belong to the provider the tab closed under. After a provider switch
	// they are parked under it, so the next turn never resumes another provider's session.
	const owner = typeof closed.toolType === 'string' ? closed.toolType : agent.toolType;
	// The record's fields are the translation tab's, with `agentSessionId` optional on disk.
	type ParkableTab = Parameters<typeof switchTabProvider>[0];
	const archived: AITabRecord =
		typeof owner === 'string' && typeof agent.toolType === 'string'
			? (switchTabProvider(
					closed.tab as unknown as ParkableTab,
					owner as ToolType,
					agent.toolType as ToolType
				) as unknown as AITabRecord)
			: closed.tab;
	const sessionId = archived.agentSessionId;
	// A native session id alone does not prove the same conversation: an archived tab that carries
	// a binding is a duplicate only of a tab with the same observed binding.
	const binding = archived.nativeSessionBinding;
	const open = sessionId
		? tabs.find(
				(tab) =>
					tab.hidden !== true &&
					tab.agentSessionId === sessionId &&
					(binding === undefined
						? tab.nativeSessionBinding === undefined
						: matchesNativeSessionBinding(tab.nativeSessionBinding, binding))
			)
		: undefined;
	if (open) return { agent, tabId: open.id, wasDuplicate: true };
	const id = tabs.some((tab) => tab.id === archived.id) ? ctx.newId() : archived.id;
	const tab: AITabRecord = { ...archived, id, state: 'idle' };
	const at = Math.max(
		0,
		Math.min(Number.isInteger(closed.index) ? closed.index : tabs.length, tabs.length)
	);
	const order = Array.isArray(agent.unifiedTabOrder) ? agent.unifiedTabOrder : [];
	return {
		agent: {
			...agent,
			aiTabs: [...tabs.slice(0, at), tab, ...tabs.slice(at)],
			unifiedTabOrder: [...order, { type: 'ai', id }],
		},
		tabId: id,
	};
}

/** The AI tab to activate after `closedId` leaves: the chip to its left, or the new first one. */
function neighbourTabId(
	agent: AgentRecord,
	before: readonly AITabRecord[],
	closedId: string,
	survivors: readonly AITabRecord[]
): string {
	const alive = new Set(survivors.map((tab) => tab.id));
	// The strip's order: the `ai` refs of unifiedTabOrder that still name a drawn tab, or the closed one.
	let strip = (Array.isArray(agent.unifiedTabOrder) ? agent.unifiedTabOrder : [])
		.filter((ref) => ref.type === 'ai' && (alive.has(ref.id) || ref.id === closedId))
		.map((ref) => ref.id);
	if (!strip.includes(closedId)) {
		// An order that does not name the tab: fall back to the stored tab order.
		strip = before.filter((tab) => alive.has(tab.id) || tab.id === closedId).map((tab) => tab.id);
	}
	const position = strip.indexOf(closedId);
	const remaining = strip.filter((id) => id !== closedId);
	if (remaining.length === 0) return survivors[0].id;
	return remaining[Math.min(Math.max(0, position - 1), remaining.length - 1)];
}

/**
 * A tab's name from what was typed. An empty name clears it to `null` so the
 * provider session id label shows again; `isGeneratingName` is cleared because a
 * person naming a tab ends any auto-naming in flight.
 */
export function renameTabRecord(tab: AITabRecord, name: string): AITabRecord {
	const trimmed = name.trim();
	return { ...tab, name: trimmed ? trimmed : null, isGeneratingName: false };
}

/** What starting a turn on a tab writes: the message, whose provider owns the turn, and a consumed merge. */
export interface TurnBegin {
	/** Runtime attempt identity, independent of the provider session ID. */
	turnId?: string;
	/** The person's message, as it will read in the transcript. Written before the provider runs. */
	userEntry: LogEntryRecord;
	/** The provider the turn was sent under (settings are codified at send). */
	provider: ToolType;
	/** `pendingMergedContext` went into the prompt, so it is spent (PA17). */
	consumedMergedContext: boolean;
	/** `pendingProviderHandoff` went into the prompt, so it is spent too. */
	consumedProviderHandoff?: boolean;
}

/** A user message as a resend names it (`TurnInput.entryId`): its entry id, text, and images. */
export interface SentUserEntry {
	id: string;
	text: string;
	images?: readonly string[];
}

/**
 * Whether `candidate` is the user message `entry`: the same id, a user entry, and the same text and
 * images. A resend of it is that entry. A stored entry is not checked on load: a malformed
 * `images` reads as another message. An id alone never matches.
 */
export function isSameUserEntry(candidate: unknown, entry: SentUserEntry): boolean {
	const existing = candidate as Partial<LogEntryRecord> | null;
	if (!existing || existing.id !== entry.id || existing.source !== 'user') return false;
	if (existing.images !== undefined && !Array.isArray(existing.images)) return false;
	const held = existing.images ?? [];
	const sent = entry.images ?? [];
	return (
		existing.text === entry.text &&
		held.length === sent.length &&
		held.every((image, i) => image === sent[i])
	);
}

/**
 * The entry id a message may take (`TurnInput.entryId`): one the tab does not hold yet, or the user
 * entry of this same message (a resend: the same text and images), which then stands for it. An id
 * that names another entry is dropped, and the message gets a new one: a send never hides or
 * replaces what is there. Asked when the turn starts, against the entry it writes: a command's
 * expanded prompt, and a message edited or merged while it waited. Both host kinds read it: a
 * headless host's turn start and a desktop host's queued message (`markTabRunningQueuedItem()`).
 */
export function turnEntryIdFor(
	tab: { logs?: unknown } | undefined,
	raw: unknown,
	text: string,
	images: readonly string[] | undefined
): string | undefined {
	const entryId = readTurnEntryId(raw);
	if (!entryId) return undefined;
	const logs = Array.isArray(tab?.logs) ? (tab.logs as LogEntryRecord[]) : [];
	const existing = logs.find((entry) => entry?.id === entryId);
	if (!existing) return entryId;
	return isSameUserEntry(existing, { id: entryId, text, images }) ? entryId : undefined;
}

/**
 * How the turn of one user message ended, as its host's transcript records it: `answered`, ended on
 * its own error (`errored`), stopped by the person (`stopped`), or `unended`: still running, or
 * lost with a host that died mid-turn.
 */
export type TurnFate = 'answered' | 'errored' | 'stopped' | 'unended';

/**
 * Which kind of host wrote a transcript: what the entries of a turn with no end stamp mean
 * (`turnFateAfter()`). A headless host writes a turn's answer only when the turn ends; a desktop
 * host writes streamed text as it arrives.
 */
export type TranscriptHostKind = 'headless' | 'desktop';

/**
 * The one writer of a turn's end stamp (`LogEntryRecord.turnEnded`): `entries` with the last of
 * them stamped. Every host calls it when a turn ends (answered, on its own error, or stopped):
 * a headless host on the entries the turn appends, a desktop host on the tab's logs when the
 * turn's process exits. With no entry from `from` on, nothing is stamped (the same array).
 */
export function markTurnEnded<T extends object>(
	entries: readonly T[],
	from = 0,
	endedAt?: number
): T[] {
	const stampAt = (i: number): T[] => {
		const next = [...entries];
		const entry = entries[i] as Partial<LogEntryRecord>;
		// A queued steer stamped as its own turn's message: that follow-up ended with nothing of its
		// own that stays. Its stamp may already be the end of the turn it was steered into
		// (`steerParentEnd()`): that end stays as it was, and the follow-up's has its own fields, so
		// neither moves the other's boundary (R63 a; CodeRabbit on #2177).
		const ownSteerEnd = i === from && queuedSteer(entry);
		if (ownSteerEnd && entry.turnEnded === true) {
			next[i] = {
				...entries[i],
				steerTurnEnded: true,
				...(endedAt !== undefined ? { steerTurnEndedAt: endedAt } : {}),
			};
			return next;
		}
		// Timed, so the reader tells a card of this attempt written after its last text from one of
		// a retry that came after the end (`turnFateAfter()`).
		next[i] = {
			...entries[i],
			turnEnded: true,
			...(endedAt !== undefined ? { turnEndedAt: endedAt } : {}),
			...(ownSteerEnd
				? { steerTurnEnded: true, ...(endedAt !== undefined ? { steerTurnEndedAt: endedAt } : {}) }
				: {}),
		};
		return next;
	};
	for (let i = entries.length - 1; i >= Math.max(from, 0); i -= 1) {
		const entry = entries[i] as Partial<LogEntryRecord>;
		// Thinking and tool cards are dropped by a later exit in a tab that does not keep them
		// (`logsKeptAtTurnEnd()`): the stamp goes on an entry that stays (CodeRabbit on #2167).
		if (entry.source === 'thinking' || entry.source === 'tool') continue;
		if (entry.turnEnded !== true) return stampAt(i);
		// Already stamped: this attempt wrote nothing that stays (a retry into the same entry that
		// answered empty). With `endedAt`, its message at `from` records the end, timed after the
		// attempt before it, so the reader takes this attempt as the last (CodeRabbit on #2167).
		if (endedAt === undefined || from < 0 || from >= entries.length) return entries as T[];
		return stampAt(from);
	}
	return entries as T[];
}

/**
 * Whether `entry` starts a user turn of its own: a message steered into the running turn does
 * not, unless the agent ran it as a turn of its own after that one (`steerState: 'queued'`, the
 * steer it could not fold in: its follow-up is its own turn, with its own end). Such a steer is
 * written while the turn it was steered into still runs, so its turn begins only after that
 * turn's end stamp: read a turn's entries with `userTurnSpan()`, never by this alone.
 */
export function isUserTurnStart(
	entry: Pick<Partial<LogEntryRecord>, 'source' | 'steered' | 'steerState'> | null | undefined
): boolean {
	return entry?.source === 'user' && (entry.steered !== true || queuedSteer(entry));
}

function queuedSteer(
	entry: Pick<Partial<LogEntryRecord>, 'source' | 'steered' | 'steerState'> | null | undefined
): boolean {
	return entry?.source === 'user' && entry.steered === true && entry.steerState === 'queued';
}

/**
 * The entries of the turn of the user message at `at` in `logs`, `from` (inclusive) to `to`
 * (exclusive), or null when that turn has not begun. The one reader of where a turn's entries end
 * (R51; CodeRabbit on #2171):
 *
 * - A turn runs to the next message the person sent. A message steered into it is part of it.
 * - A steer the agent ran as a turn of its own (`steerState: 'queued'`) is written while the turn
 *   it was steered into still runs: that turn runs on past it to its next end stamp, and the
 *   steer's own turn begins right after that stamp (null while it has not). The stamp may sit on
 *   the steer itself (it was that turn's last entry): it is that turn's end, never the steer's.
 */
export function userTurnSpan(
	logs: readonly unknown[],
	at: number
): { from: number; to: number } | null {
	const entries = logs as readonly (Partial<LogEntryRecord> | null)[];
	let from = at + 1;
	if (queuedSteer(entries[at])) {
		const parentEnd = steerParentEnd(entries, at);
		if (parentEnd === 'running') return null;
		if (typeof parentEnd === 'number') from = parentEnd + 1;
	}
	for (let i = from; i < entries.length; i += 1) {
		const entry = entries[i];
		if (entry?.source === 'user' && entry.steered !== true) return { from, to: i };
		if (!queuedSteer(entry)) continue;
		const parentEnd = steerParentEnd(entries, i);
		// This turn had ended when the steer was written: the steer starts its own turn there.
		if (parentEnd === 'before') return { from, to: i };
		// This turn's end landed on the steer.
		if (parentEnd === 'on') return { from, to: i + 1 };
		// This turn ran past the steer to its stamp.
		if (typeof parentEnd === 'number') return { from, to: parentEnd + 1 };
	}
	return { from, to: entries.length };
}

/**
 * The index of the user message whose turn runs now in `logs`, or -1. The latest message the
 * person sent, unless the agent ran steers into its turn as follow-ups of their own (`queued`):
 * once that turn has ended, the earliest such steer whose follow-up has no end yet (they run in
 * the order they were sent), so a host stamps that follow-up's end on its own steer, never on the
 * earlier turn or a later steer (R63 a; CodeRabbit on #2177).
 */
export function runningTurnMessageIndex(logs: readonly unknown[]): number {
	const entries = logs as readonly (Partial<LogEntryRecord> | null)[];
	let message = -1;
	const steers: number[] = [];
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (queuedSteer(entry)) steers.unshift(i);
		else if (isUserTurnStart(entry)) {
			message = i;
			break;
		}
	}
	if (steers.length === 0) return message;
	// The turn the steers were sent into has ended: one of them starts its turn after that end, or
	// that end landed on one of them.
	const ended = steers.some(
		(at) => userTurnSpan(entries, at) !== null || parentEndedOnSteer(entries[at])
	);
	if (!ended) return message;
	for (const at of steers) {
		if (entries[at]?.steerTurnEnded === true) continue;
		const span = userTurnSpan(entries, at);
		const stamped =
			span !== null &&
			entries
				.slice(span.from, span.to)
				.some((entry) => entry?.turnEnded === true && !queuedSteer(entry));
		if (!stamped) return at;
	}
	return steers[steers.length - 1];
}

/**
 * Whether the stamp on a queued steer is the end of the turn it was steered into (that turn's last
 * entry then): stamped, and not by its own follow-up alone (`steerTurnEnded`, timed after it).
 */
function parentEndedOnSteer(steer: Partial<LogEntryRecord> | null | undefined): boolean {
	if (steer?.turnEnded !== true) return false;
	if (steer.steerTurnEnded !== true) return true;
	return (
		typeof steer.turnEndedAt === 'number' &&
		typeof steer.steerTurnEndedAt === 'number' &&
		steer.turnEndedAt < steer.steerTurnEndedAt
	);
}

/** When a queued steer's own follow-up ended on it (`steerTurnEnded`), or undefined. */
function steerOwnEndAt(steer: Partial<LogEntryRecord> | null | undefined): number | undefined {
	if (steer?.steerTurnEnded !== true) return undefined;
	return typeof steer.steerTurnEndedAt === 'number' ? steer.steerTurnEndedAt : stampedAt(steer);
}

/**
 * Where the turn a queued steer at `at` was steered into ended, relative to the steer: `before`
 * (it had ended when the steer was written: its last entry before the steer is stamped), the
 * index of its stamp after the steer (it ran on past the steer, the usual order), `on` (its end
 * landed on the steer, its last entry then), or `running` (no end yet). A stamp on the steer is
 * always that turn's end: a later stamp is the steer's own turn's, so it never moves the earlier
 * turn's boundary (CodeRabbit on #2171).
 */
function steerParentEnd(
	entries: readonly (Partial<LogEntryRecord> | null)[],
	at: number
): 'before' | 'on' | 'running' | number {
	const steer = entries[at];
	// The newest thinking or tool card stepped over: one written after the stamp below it is a
	// retry of that turn running, never a turn that had ended (Greptile and CodeRabbit on #2177).
	let cardAt = Number.NEGATIVE_INFINITY;
	for (let i = at - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		// A note this machine or the host writes is about a turn, never part of one; a thinking or
		// tool card is never stamped (`markTurnEnded()` steps over it), so the stamp is before it
		// (R63 b).
		if (entry?.source === 'system' && entry.turnEnded !== true) continue;
		if ((entry?.source === 'thinking' || entry?.source === 'tool') && entry.turnEnded !== true) {
			if (typeof entry.timestamp === 'number') cardAt = Math.max(cardAt, entry.timestamp);
			continue;
		}
		if (entry?.turnEnded === true) {
			if (typeof entry.turnEndedAt === 'number' && cardAt > entry.turnEndedAt) break;
			// A steer queued before this one, its own follow-up ended: when the turn both were sent
			// into ended on this steer, that is where it ended (CodeRabbit on #2177).
			if (queuedSteer(entry) && steerOwnEndAt(entry) !== undefined && parentEndedOnSteer(steer)) {
				return 'on';
			}
			return 'before';
		}
		break;
	}
	if (parentEndedOnSteer(steer)) return 'on';
	// The steer's own follow-up ended on it (`steerTurnEnded`), the turn before it not: that turn
	// ended at a stamp after the steer from before the follow-up's end, or on the steer (R63 a).
	const ownEndAt = steerOwnEndAt(steer);
	for (let i = at + 1; i < entries.length; i += 1) {
		const entry = entries[i];
		if (entry?.source === 'user' && entry.steered !== true) break;
		if (entry?.turnEnded === true && !queuedSteer(entry)) {
			// A stamp after the steer's own end belongs to a later turn.
			return ownEndAt !== undefined && stampedAt(entry) > ownEndAt ? 'on' : i;
		}
	}
	return ownEndAt !== undefined ? 'on' : 'running';
}

/** When a stamped entry's turn ended: its `turnEndedAt`, else its own time. */
function stampedAt(entry: Partial<LogEntryRecord>): number {
	return typeof entry.turnEndedAt === 'number'
		? entry.turnEndedAt
		: typeof entry.timestamp === 'number'
			? entry.timestamp
			: Number.NEGATIVE_INFINITY;
}

/**
 * The one reader of how the turn of the user message at `at` in `logs` ended. Its entries run to
 * the next user message (a steer into it is part of it): an answer after a LATER message is that
 * message's, never this one's.
 *
 * Each stamp (`markTurnEnded()`, on any of them or on the message itself) ends one attempt: a
 * retry runs into the same entry, so the LAST attempt says how the message stands (CodeRabbit on
 * #2167). An ended attempt is what its entries say: its own error, the Stop note, or else
 * answered. Entries after the last stamp are an attempt with no end yet (or the turn of a host too
 * old to stamp): an error or the Stop note says how it ended; otherwise a headless host's text is
 * its answer (it writes the answer only when the turn ends, stamped or not, so a turn written
 * before the host stamped still reads answered), and a desktop host's text is a turn it lost
 * unless a later message started after it. With nothing after the last stamp, that stamp decides.
 */
export function turnFateAfter(
	logs: readonly unknown[],
	at: number,
	hostKind: TranscriptHostKind = 'headless'
): TurnFate {
	const entries = logs as readonly (Partial<LogEntryRecord> | null)[];
	// A queued steer's stamp is the end of the turn it was steered into when that turn's end
	// landed on it (`steerParentEnd()`), never its own then; its own follow-up's end is its own
	// field (`steerTurnEnded`, R63 a).
	const steerOwnEnd = steerOwnEndAt(entries[at]);
	const ownStamp =
		steerOwnEnd !== undefined ||
		(entries[at]?.turnEnded === true &&
			!(queuedSteer(entries[at]) && steerParentEnd(entries, at) === 'on'));
	let ended: TurnFate | undefined = ownStamp ? 'answered' : undefined;
	// The message itself stamped as ended after every entry of its turn: an attempt that answered
	// with nothing that stays, after the attempts before it (`markTurnEnded()` with `endedAt`).
	const ownEndAt = steerOwnEnd ?? entries[at]?.turnEndedAt;
	const emptyEndAt = ownStamp ? ownEndAt : undefined;
	let latestAt = Number.NEGATIVE_INFINITY;
	// When the last stamped end was, and whether anything of a later attempt came after it: a retry's
	// thinking or tool card after an end is that retry running (or lost), never the earlier end.
	let lastEndAt =
		ended !== undefined
			? (ownEndAt ?? entries[at]?.timestamp ?? Number.NEGATIVE_INFINITY)
			: Number.NEGATIVE_INFINITY;
	let pending = false;
	// What the attempt being read says so far; each stamp ends one, and the next starts clean.
	let errored = false;
	let stopped = false;
	let output = false;
	// A queued steer whose turn has not begun has nothing of its own yet.
	const span = userTurnSpan(entries, at);
	if (!span) return 'unended';
	let next = span.from;
	for (; next < span.to; next += 1) {
		const entry = entries[next];
		// A queued steer is not this turn's output; a stamp on it still ends this turn's attempt
		// when this turn's end landed on it (its span then ends there).
		if (queuedSteer(entry) && !(entry?.turnEnded === true && next === span.to - 1)) continue;
		// What an attempt wrote, for the empty end on the message: never a note about the turn.
		if (typeof entry?.timestamp === 'number' && entry.source !== 'system' && !queuedSteer(entry)) {
			latestAt = Math.max(latestAt, entry.timestamp);
		}
		// Only what a provider writes starts a later attempt: a thinking or tool card here (text and
		// errors set their own flags). A note this machine or the host writes after a turn (a
		// steering note, a retry card) is about a turn, never an attempt (CodeRabbit on #2167).
		if (
			ended !== undefined &&
			entry?.turnEnded !== true &&
			(entry?.source === 'thinking' || entry?.source === 'tool') &&
			!(typeof entry.timestamp === 'number' && entry.timestamp <= lastEndAt)
		) {
			pending = true;
		}
		if (entry?.source === 'error') errored = true;
		else if (entry?.source === 'system' && entry.text === TURN_CANCELED_NOTE) stopped = true;
		else if (entry?.source === 'stdout' || entry?.source === 'ai') output = true;
		if (entry?.turnEnded === true) {
			ended = errored ? 'errored' : stopped ? 'stopped' : 'answered';
			errored = stopped = output = pending = false;
			lastEndAt = stampedAt(entry);
		}
	}
	if (typeof emptyEndAt === 'number' && emptyEndAt >= latestAt) return 'answered';
	if (errored) return 'errored';
	if (stopped) return 'stopped';
	if (!output) return pending ? 'unended' : (ended ?? 'unended');
	return hostKind === 'headless' || span.to < entries.length ? 'answered' : 'unended';
}

/** Whether the turn of the user message at `at` in `logs` ended (`turnFateAfter()`). */
export function turnEndedAfter(
	logs: readonly unknown[],
	at: number,
	hostKind?: TranscriptHostKind
): boolean {
	return turnFateAfter(logs, at, hostKind) !== 'unended';
}

/**
 * Whether the turn of the user message at `at` in `logs` is held by the host's OWN automatic retry
 * (its Agent Resilience): its latest entry of note is that retry's card
 * (`LogEntryRecord.retryOutageId`), with no answer or error after it before the next user message.
 * Such a turn's message is the host's to send again; a client that kept a copy sends nothing. A
 * card the user stopped on the host (`retryStopped`) holds nothing: the message waits paused in
 * the host's queue, and is the user's to send (R45).
 *
 * `reported` is the host tab's own word on whether its retry holds a failed turn right now
 * (`AITabRecord.retryPending`): when the host says, a card with no retry behind it (one lost to a
 * restart of the host) holds nothing. Undefined for a host that does not report it: the card
 * alone decides (R56).
 */
export function hostRetriesTurn(logs: readonly unknown[], at: number, reported?: boolean): boolean {
	if (reported === false) return false;
	const card = standingRetryCard(logs, at);
	return !!card && card.retryStopped !== true;
}

/**
 * Whether the turn of the user message at `at` in `logs` ended on the host's OWN retry card, still
 * the turn's last word (no answer, error, or Stop note after it), whether that retry still runs or
 * not (stopped there, or lost to a restart of the host). The host's retry put the message back in
 * the host's queue, where it waits: a client's kept copy is not retried automatically from here.
 * A deliberate Force Send of the copy still goes (CodeRabbit on #2171).
 */
export function hostRetryCardStands(logs: readonly unknown[], at: number): boolean {
	return standingRetryCard(logs, at) !== undefined;
}

/** The host retry card that is the turn's last word (`hostRetriesTurn()`), or undefined. */
function standingRetryCard(
	logs: readonly unknown[],
	at: number
): Partial<LogEntryRecord> | undefined {
	const entries = logs as readonly (Partial<LogEntryRecord> | null)[];
	let card: Partial<LogEntryRecord> | undefined;
	const span = userTurnSpan(entries, at);
	if (!span) return undefined;
	for (let next = span.from; next < span.to; next += 1) {
		const entry = entries[next];
		if (typeof entry?.retryOutageId === 'string' && entry.retryOutageId) {
			card = entry;
		} else if (
			entry?.source === 'stdout' ||
			entry?.source === 'ai' ||
			entry?.source === 'error' ||
			(entry?.source === 'system' && entry.text === TURN_CANCELED_NOTE)
		) {
			card = undefined;
		}
	}
	return card;
}

/**
 * How the turn of the user message `entry` in `logs` ended (`turnFateAfter()`), or undefined when
 * `logs` do not hold it.
 */
export function userEntryFate(
	logs: readonly unknown[],
	entry: SentUserEntry,
	hostKind?: TranscriptHostKind
): TurnFate | undefined {
	const at = logs.findIndex((candidate) => isSameUserEntry(candidate, entry));
	return at === -1 ? undefined : turnFateAfter(logs, at, hostKind);
}

/**
 * Whether `logs` hold the user message `entry` whose own turn answered it or was stopped by the
 * person: that message already ran, so a resend of it must not run again. A turn that ended on its
 * own error is not: its resend is the retry of that error, sent by the error's own rule as a local
 * agent's is (a client routes it through its retry), and it runs into the same entry.
 */
export function userEntryAnswered(
	logs: readonly unknown[],
	entry: SentUserEntry,
	hostKind?: TranscriptHostKind
): boolean {
	const fate = userEntryFate(logs, entry, hostKind);
	return fate === 'answered' || fate === 'stopped';
}

/**
 * Whether a tab runs the turn of the user message `entry` right now: a resend that arrives then is
 * the message running (its sender lost the link and cannot see it), and never runs a second time.
 * Both host kinds ask it before they take a resend. `running.busy`: the tab runs a turn. With
 * `running.itemId` (a headless host knows the item its queue runs on the tab), the entry must name
 * that item; without it (a desktop host), the entry must be the tab's newest turn start, its turn
 * not ended.
 */
export function tabRunsUserEntry(
	logs: readonly unknown[],
	entry: SentUserEntry,
	running: { busy: boolean; itemId?: string; startedAt?: number }
): boolean {
	if (!running.busy) return false;
	const at = logs.findIndex((candidate) => isSameUserEntry(candidate, entry));
	if (at === -1) return false;
	if (running.itemId !== undefined) {
		return (logs[at] as LogEntryRecord).queuedItemId === running.itemId;
	}
	// A later turn began after this one: the tab runs that one, not this.
	if (userTurnSpan(logs, at)?.to !== logs.length) return false;
	// The running turn began with this message, not after it: a turn that writes no message of its
	// own (a command) started later is not this one (CodeRabbit on #2167). A desktop writes the
	// message at the turn's start, on the same clock (`markTabRunningQueuedItem()`).
	const written = (logs[at] as LogEntryRecord).timestamp;
	if (
		running.startedAt !== undefined &&
		typeof written === 'number' &&
		written < running.startedAt - RUNNING_ENTRY_START_SLACK_MS
	) {
		return false;
	}
	return turnFateAfter(logs, at, 'desktop') === 'unended';
}

/** How far before a running turn's start its message may be written (`tabRunsUserEntry()`). */
export const RUNNING_ENTRY_START_SLACK_MS = 2_000;

/**
 * `logs` with the message a turn starts on. A resend of a message the transcript already holds
 * (`TurnInput.entryId`: the same id, and the same user message, text and images) is that entry:
 * the transcript stays as it is, except that the entry now names the turn that runs it
 * (`queuedItemId`), so a resend while that turn runs is known as the message it runs (R31). An id
 * alone never drops a message.
 */
function withUserEntry(logs: readonly unknown[], entry: LogEntryRecord): unknown[] {
	const sent: SentUserEntry = { id: entry.id, text: entry.text, images: entry.images };
	const at = logs.findIndex((candidate) => isSameUserEntry(candidate, sent));
	if (at === -1) return [...logs, entry];
	const held = logs[at] as LogEntryRecord;
	if (entry.queuedItemId === undefined || held.queuedItemId === entry.queuedItemId)
		return [...logs];
	const next = [...logs];
	next[at] = { ...held, queuedItemId: entry.queuedItemId };
	return next;
}

/**
 * A tab with a turn started on it: the message is in the transcript (so a crash cannot cost the
 * person what they typed), `turnProvider` names who owns the turn's late events, and a merged
 * context the prompt carried is cleared in the same write that sends it.
 */
export function beginTurnRecord(tab: AITabRecord, begin: TurnBegin): AITabRecord {
	const base = { ...tab };
	if (begin.consumedMergedContext) delete base.pendingMergedContext;
	if (begin.consumedProviderHandoff) delete base.pendingProviderHandoff;
	return {
		...base,
		turnProvider: begin.provider,
		turnSessionId: tab.agentSessionId || undefined,
		runtimeTurnId: begin.turnId,
		logs: withUserEntry(Array.isArray(tab.logs) ? tab.logs : [], begin.userEntry),
	};
}

/** What a provider told the runtime about a tab's conversation. Absent fields are left as they are. */
export interface TabSessionUpdate {
	/** Null: the provider no longer has the session, so the next turn starts a new one. */
	agentSessionId?: string | null;
	/** Observed provenance, written atomically with the ID through updateProviderSlot. */
	nativeSessionBinding?: NativeSessionBinding;
	/** Compare inside the repository mutation queue, including the parked provider slot. */
	expected?: {
		turnId: string;
		agentSessionId: string | null;
		nativeSessionBinding?: NativeSessionBinding;
	};
	/** One finished turn's usage, folded into the provider's running total on the tab. */
	addUsage?: UsageStats;
}

/**
 * Record a provider's session id and usage on the slot that provider owns: the live fields when it
 * is the agent's current provider, its parked entry otherwise. A turn that outlives a provider
 * swap must not write its resume token into the new provider's slot (`updateProviderSlot`).
 */
export function recordTabSession(
	tab: AITabRecord,
	agent: AgentRecord,
	owningProvider: string,
	update: TabSessionUpdate
): AITabRecord {
	// The live fields belong to the tab's own provider (a tab may run on a
	// provider other than the agent's default); every other provider is parked.
	const slot = (
		owningProvider === (tab.tabProvider ?? agent.toolType)
			? tab
			: (tab.providerSessions as Record<string, unknown>)?.[owningProvider]
	) as ProviderSwitchTab | undefined;
	if (
		update.expected &&
		(tab.runtimeTurnId !== update.expected.turnId ||
			(slot?.agentSessionId ?? null) !== update.expected.agentSessionId ||
			canonicalJson(slot?.nativeSessionBinding ?? null) !==
				canonicalJson(update.expected.nativeSessionBinding ?? null))
	) {
		throw new Error('The native session owner changed before the turn could be recorded.');
	}
	const fields: Record<string, unknown> = {};
	if (update.agentSessionId !== undefined) fields.agentSessionId = update.agentSessionId;
	if (update.nativeSessionBinding !== undefined)
		fields.nativeSessionBinding = structuredClone(update.nativeSessionBinding);
	if (update.addUsage !== undefined) {
		fields.usageStats = addUsageStats(slot?.usageStats, update.addUsage);
	}
	if (Object.keys(fields).length === 0) return tab;
	return updateProviderSlot(
		tab as unknown as ProviderSwitchTab,
		agent as unknown as ProviderSwitchAgent,
		owningProvider as ToolType,
		fields
	) as unknown as AITabRecord;
}

/** The tab fields a client may edit, and the type each accepts. */
export const TAB_EDITABLE_KEYS: Readonly<
	Record<string, 'boolean' | 'string' | 'thinking' | 'cyber' | 'pins'>
> = {
	starred: 'boolean',
	hasUnread: 'boolean',
	saveToHistory: 'boolean',
	readOnlyMode: 'boolean',
	enterToSend: 'boolean',
	showThinking: 'thinking',
	customModel: 'string',
	customEffort: 'string',
	cyberAccessProgram: 'cyber',
	agentSessionId: 'string',
	pendingMergedContext: 'string',
	pinnedMessages: 'pins',
};

/** The record-keyed form of a `TabPatch`: the keys the tab stores, with `null` still meaning "clear". */
export function buildTabConfigPatch(patch: TabPatch): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (patch.readOnly !== undefined) out.readOnlyMode = patch.readOnly;
	if (patch.thinking !== undefined) out.showThinking = patch.thinking;
	if (patch.model !== undefined) out.customModel = patch.model;
	if (patch.effort !== undefined) out.customEffort = patch.effort;
	if (patch.cyberAccessProgram !== undefined) out.cyberAccessProgram = patch.cyberAccessProgram;
	if (patch.saveToHistory !== undefined) out.saveToHistory = patch.saveToHistory;
	if (patch.enterToSend !== undefined) out.enterToSend = patch.enterToSend;
	if (patch.agentSessionId !== undefined) out.agentSessionId = patch.agentSessionId;
	if (patch.mergedContext !== undefined) out.pendingMergedContext = patch.mergedContext;
	if (patch.pinnedMessages !== undefined) out.pinnedMessages = patch.pinnedMessages;
	return out;
}

/**
 * Apply a record-keyed patch to a tab. Only the `TAB_EDITABLE_KEYS` are read, and
 * each value must be of the type its key accepts: these land straight in the
 * persisted tab, so a string in `readOnlyMode` or a mistyped thinking mode would be
 * a permanently wrong chip rather than a rejected command. `null` drops the field
 * so the tab inherits again, which is distinct from `false`.
 */
export function applyTabPatch(
	tab: AITabRecord,
	patch: Record<string, unknown>
): RuleResult<AITabRecord> {
	if ('tabProvider' in patch || 'providerSessions' in patch || 'pendingTranslation' in patch)
		return invalid('Use tab provider to select a provider through the parking operation.');
	const next: AITabRecord = { ...tab };
	let touched = 0;
	for (const key of Object.keys(patch)) {
		const kind = TAB_EDITABLE_KEYS[key];
		if (!kind) continue;
		const value = patch[key];
		touched += 1;
		// It described the context being replaced (`AITab.pendingContextInLogs`).
		if (key === 'pendingMergedContext' && value !== tab.pendingMergedContext) {
			delete next.pendingContextInLogs;
		}
		if (value === null) {
			delete next[key];
			continue;
		}
		const valid =
			kind === 'boolean'
				? typeof value === 'boolean'
				: kind === 'string'
					? typeof value === 'string'
					: kind === 'cyber'
						? isCodexCyberAccessProgram(value)
						: kind === 'pins'
							? Array.isArray(value)
							: asThinkingMode(value) !== undefined;
		if (!valid) return invalid(`Invalid value for tab field '${key}'.`);
		// The binding proves where the old session came from; it says nothing about a new one.
		if (key === 'agentSessionId' && value !== tab.agentSessionId) delete next.nativeSessionBinding;
		next[key] = kind === 'pins' ? normalizeMessagePins(value) : value;
	}
	if (touched === 0) return invalid('No editable tab fields in the patch.');
	return { ok: true, value: next };
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/** Normalize an SSH settings object the way every writer must: `enabled` and `remoteId` are always present. */
function normalizeSsh(ssh: Partial<AgentSshSettings> | AgentSshRecord): AgentSshRecord {
	return {
		...ssh,
		enabled: ssh.enabled ?? false,
		remoteId: ssh.remoteId ?? null,
	};
}

/**
 * Merge a partial SSH patch onto an agent's stored config. The two always-present
 * fields are normalized so the persisted config is well formed even when the patch
 * touched only an optional flag on an agent that never had SSH config.
 */
export function mergeSshPatch(
	existing: AgentSshRecord | undefined,
	patch: Partial<AgentSshSettings>
): AgentSshRecord {
	return normalizeSsh({ ...(existing ?? {}), ...patch });
}

/**
 * A new agent, as the desktop's "new agent" flow writes it: one fresh AI tab, the
 * settings defaults, every path field the directory, the default Auto Run folder.
 * `input` has passed `checkAgentCreateInput`.
 */
export function buildAgentRecord(
	input: AgentCreateInput,
	checked: CheckedCreateInput,
	ctx: RuleContext,
	defaults: TabDefaults
): { agent: AgentRecord; tab: AITabRecord } {
	const tab = buildTabRecord(ctx, defaults);
	const { name, provider, cwd } = checked;
	const env = input.env ? stripBlankEnvVars(input.env) : undefined;
	const effort = input.effort?.trim();
	const ssh = input.ssh ? normalizeSsh(input.ssh) : undefined;
	const now = ctx.now();

	const agent: AgentRecord = {
		id: ctx.newId(),
		name,
		toolType: provider,
		state: 'idle',
		cwd,
		fullPath: cwd,
		projectRoot: cwd,
		createdAt: now,
		isGitRepo: false,
		aiLogs: [],
		shellLogs: [
			{ id: ctx.newId(), timestamp: now, source: 'system', text: 'Shell Session Ready.' },
		],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 3000 + Math.floor(ctx.random() * 100),
		isLive: false,
		changedFiles: [],
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		fileTreeAutoRefreshInterval: 180,
		shellCwd: cwd,
		aiCommandHistory: [],
		shellCommandHistory: [],
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [tab],
		activeTabId: tab.id,
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: [{ type: 'ai', id: tab.id }],
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		autoRunFolderPath: input.autoRunFolderPath?.trim() || `${cwd}/${PLAYBOOKS_DIR}`,
	};
	if (input.groupId) agent.groupId = input.groupId;
	if (input.sessionKind === 'conversation') agent.sessionKind = 'conversation';
	if (input.autoDrive) {
		const autoDrive = parseAutoDriveEdit(input.autoDrive);
		if (autoDrive.ok && autoDrive.autoDrive) agent.autoDrive = autoDrive.autoDrive;
	}
	if (input.nudgeMessage) agent.nudgeMessage = input.nudgeMessage;
	if (input.newSessionMessage) agent.newSessionMessage = input.newSessionMessage;
	if (input.customPath) agent.customPath = input.customPath;
	if (input.customArgs) agent.customArgs = input.customArgs;
	if (env && Object.keys(env).length > 0) agent.customEnvVars = env;
	if (input.model) agent.customModel = input.model;
	if (effort) agent.customEffort = effort;
	if (input.contextWindow) {
		agent.customContextWindow = input.contextWindow;
		agent.contextWindowSource = 'user-edited';
	}
	if (ssh) agent.sessionSshRemoteConfig = ssh;
	// Stored as the desktop's create_session stores it: native only, and only where it applies.
	if (input.harnessControlMode === 'native' && supportsNativeControl(provider)) {
		agent.harnessControlMode = 'native';
	}
	if (provider === 'claude-code') {
		agent.claudeInteractive = { mode: 'api', modeReason: 'auto' };
	}
	return { agent, tab };
}

// ---------------------------------------------------------------------------
// Imported agents (Federation lift)
// ---------------------------------------------------------------------------

/**
 * The checks an import can make without the filesystem: the create checks on the agent, then tabs
 * the record can hold and queued messages that name one of them. The WebSocket client runs them
 * before it sends, the repository again before it writes.
 */
export function checkAgentImportInput(input: AgentImportInput): RuleResult<CheckedCreateInput> {
	// The type leaves `ssh` out, but a wire message is not typed: an agent that runs on this host
	// cannot also run its turns on an SSH remote.
	if ((input.agent as AgentCreateInput).ssh?.enabled) {
		return invalid(
			'An imported agent runs on this host, so it cannot carry an SSH remote. Send it without one.'
		);
	}
	const checked = checkAgentCreateInput(input.agent);
	if (!checked.ok) return checked;
	const tabs = Array.isArray(input.tabs) ? input.tabs : [];
	if (tabs.length === 0) return invalid('An imported agent needs at least one tab.');
	const ids = new Set<string>();
	for (const tab of tabs) {
		const id = typeof tab?.id === 'string' ? tab.id : '';
		if (!id.trim()) return invalid('Every imported tab needs an id.');
		if (ids.has(id)) return invalid(`Two imported tabs share the id ${id}.`);
		ids.add(id);
		if (!Array.isArray(tab.logs)) return invalid(`Imported tab ${id} has no transcript.`);
	}
	for (const item of input.queue ?? []) {
		if (!ids.has(item?.tabId)) {
			return invalid(`A queued message is for tab ${String(item?.tabId)}, which is not imported.`);
		}
		if (typeof item.text !== 'string' || !item.text.trim()) {
			return invalid(`A queued message for tab ${item.tabId} has no text.`);
		}
	}
	return checked;
}

/**
 * An imported tab: the host's new-tab record under the tab's own id, name, chips, transcript, and
 * provider session id. Never busy: a turn cannot move between machines.
 */
export function buildImportedTabRecord(
	tab: AgentImportTab,
	ctx: RuleContext,
	defaults: TabDefaults
): AITabRecord {
	const base = buildTabRecord(ctx, defaults);
	const record: AITabRecord = {
		...base,
		id: tab.id,
		agentSessionId: tab.agentSessionId || null,
		name: tab.name || null,
		starred: tab.starred === true,
		logs: [...tab.logs],
		createdAt: typeof tab.createdAt === 'number' ? tab.createdAt : base.createdAt,
	};
	if (typeof tab.saveToHistory === 'boolean') record.saveToHistory = tab.saveToHistory;
	const thinking = asThinkingMode(tab.showThinking);
	if (thinking !== undefined) record.showThinking = thinking;
	if (typeof tab.readOnlyMode === 'boolean') record.readOnlyMode = tab.readOnlyMode;
	if (tab.model) record.customModel = tab.model;
	if (tab.effort) record.customEffort = tab.effort;
	if (tab.cyberAccessProgram) record.cyberAccessProgram = tab.cyberAccessProgram;
	if (tab.usageStats) record.usageStats = tab.usageStats;
	if (tab.pinnedMessages) record.pinnedMessages = tab.pinnedMessages;
	return record;
}

/**
 * The record an imported agent is stored as: the record `create` builds for the same agent input,
 * with the imported tabs in place of its fresh one, in the order given.
 */
export function buildImportedAgentRecord(
	input: AgentImportInput,
	checked: CheckedCreateInput,
	ctx: RuleContext,
	defaults: TabDefaults
): AgentRecord {
	const { agent } = buildAgentRecord(input.agent, checked, ctx, defaults);
	const tabs = input.tabs.map((tab) => buildImportedTabRecord(tab, ctx, defaults));
	const active = tabs.find((tab) => tab.id === input.activeTabId) ?? tabs[0];
	return {
		...agent,
		aiTabs: tabs,
		activeTabId: active.id,
		unifiedTabOrder: tabs.map((tab) => ({ type: 'ai', id: tab.id })),
	};
}

/**
 * The agent-level fields a record-keyed config patch may write: the Edit Agent
 * fields, plus the UI state a person would otherwise toggle in the Left Bar.
 * Anything else in a patch is ignored, so a client cannot write arbitrary
 * internals.
 */
export const AGENT_EDITABLE_KEYS: ReadonlySet<string> = new Set([
	'nudgeMessage',
	'newSessionMessage',
	'customPath',
	'customArgs',
	'customEnvVars',
	'customModel',
	'customEffort',
	'customContextWindow',
	// Provenance of the window above. Without it a deliberate edit is silently outranked by the provider's report.
	'contextWindowSource',
	'enableMaestroP',
	'maestroPMode',
	'maestroPPath',
	// Validated in `applyAgentConfigPatch`: an unknown transport must never reach the spawner.
	'codexTransport',
	'harnessControlMode',
	'bookmarked',
	// Peer Agents. Validated in `applyAgentConfigPatch`: a malformed row must never reach a roster.
	'peerAgents',
	...PEER_GRANT_FIELDS,
	'peerDescription',
	'sessionKind',
	// Validated in `applyAgentConfigPatch`, against what the agent has.
	'autoDrive',
	'remoteBrowserTunnel',
	// Validated by `runSettingsProblem()`.
	...AGENT_RUN_SETTINGS,
]);

/** The record-keyed form of an `AgentPatch`'s config fields, and the `AgentPatchField`s it carries. */
export function buildAgentConfigPatch(patch: AgentPatch): {
	fields: AgentPatchField[];
	patch: Record<string, unknown>;
} {
	const fields: AgentPatchField[] = [];
	const out: Record<string, unknown> = {};
	const put = (field: AgentPatchField, key: string, value: unknown): void => {
		fields.push(field);
		out[key] = value;
	};
	if (patch.model !== undefined) put('model', 'customModel', patch.model);
	if (patch.effort !== undefined) put('effort', 'customEffort', patch.effort);
	if (patch.contextWindow !== undefined) {
		fields.push('contextWindow');
		out.customContextWindow = patch.contextWindow;
		out.contextWindowSource = patch.contextWindow === null ? null : 'user-edited';
	}
	// A stated provenance outranks the one a window edit implies. Clearing the window still clears it.
	if (patch.contextWindowSource !== undefined) {
		put('contextWindowSource', 'contextWindowSource', patch.contextWindowSource);
	}
	if (patch.customPath !== undefined) put('customPath', 'customPath', patch.customPath);
	if (patch.customArgs !== undefined) put('customArgs', 'customArgs', patch.customArgs);
	if (patch.env !== undefined) {
		put('env', 'customEnvVars', patch.env === null ? null : stripBlankEnvVars(patch.env));
		if (patch.envKeep !== undefined) out.customEnvVarsKeep = patch.envKeep;
	}
	if (patch.nudgeMessage !== undefined) put('nudgeMessage', 'nudgeMessage', patch.nudgeMessage);
	if (patch.newSessionMessage !== undefined) {
		put('newSessionMessage', 'newSessionMessage', patch.newSessionMessage);
	}
	if (patch.bookmarked !== undefined) put('bookmarked', 'bookmarked', patch.bookmarked);
	if (patch.enableMaestroP !== undefined) {
		put('enableMaestroP', 'enableMaestroP', patch.enableMaestroP);
	}
	if (patch.maestroPMode !== undefined) put('maestroPMode', 'maestroPMode', patch.maestroPMode);
	if (patch.maestroPPath !== undefined) put('maestroPPath', 'maestroPPath', patch.maestroPPath);
	if (patch.codexTransport !== undefined) {
		put('codexTransport', 'codexTransport', patch.codexTransport);
	}
	if (patch.harnessControlMode !== undefined)
		put('harnessControlMode', 'harnessControlMode', patch.harnessControlMode);
	if (patch.peerAgents !== undefined) put('peerAgents', 'peerAgents', patch.peerAgents);
	for (const key of PEER_GRANT_FIELDS) {
		if (patch[key] !== undefined) put(key, key, patch[key]);
	}
	if (patch.peerDescription !== undefined) {
		put('peerDescription', 'peerDescription', patch.peerDescription);
	}
	if (patch.sessionKind !== undefined) put('sessionKind', 'sessionKind', patch.sessionKind);
	if (patch.autoDrive !== undefined) put('autoDrive', 'autoDrive', patch.autoDrive);
	if (patch.remoteBrowserTunnel !== undefined) {
		put('remoteBrowserTunnel', 'remoteBrowserTunnel', patch.remoteBrowserTunnel);
	}
	for (const key of runSettingsIn(patch)) put(key, key, patch[key]);
	return { fields, patch: out };
}

/**
 * Apply a record-keyed config patch. A `null` value clears the field; anything
 * else is written as is. Clearing the context window clears its provenance too:
 * otherwise a stale `user-edited` outlives the value it described and the next
 * window set without provenance inherits a precedence nobody asked for. A blank
 * `customEffort` clears, since an effort of whitespace names no effort.
 *
 * `codexTransport` is validated: only a known transport is written, and `exec`,
 * the default, is stored the way the Edit Agent form stores it, as an unset
 * field. The peer rows and the peer grants are read the way the Peers tab
 * saves them (`parsePeerAgentRows()`, `parsePeerGrantValue()`). Anything else
 * fails the whole patch, before any key is applied.
 *
 * `customEnvVarsKeep` says how `customEnvVars` is written (`withKeptEnvVars()`):
 * against the record as it is now, so a var the writer could not see is never
 * dropped.
 */
export function applyAgentConfigPatch(
	agent: AgentRecord,
	patch: Record<string, unknown>
): RuleResult<AgentRecord> {
	const transport = patch.codexTransport;
	if (transport !== undefined && transport !== null && !isCodexTransport(transport)) {
		return invalid("Invalid value for field 'codexTransport'");
	}
	const controlMode = patch.harnessControlMode;
	if (controlMode !== undefined && controlMode !== null && !isHarnessControlMode(controlMode)) {
		return invalid("Invalid value for field 'harnessControlMode'");
	}
	// Peer rows and grants are read the way a form save writes them, or the whole patch fails.
	const peerValues: Record<string, unknown> = {};
	if (patch.peerAgents !== undefined) {
		const rows = parsePeerAgentRows(patch.peerAgents);
		if (!rows.ok) return invalid(rows.error);
		peerValues.peerAgents = rows.peerAgents;
	}
	for (const key of PEER_GRANT_FIELDS) {
		if (patch[key] === undefined) continue;
		const grant = parsePeerGrantValue(patch[key]);
		if (!grant.ok) return invalid(`${key}: ${grant.error}`);
		peerValues[key] = grant.access;
	}
	if (
		patch.peerDescription !== undefined &&
		patch.peerDescription !== null &&
		typeof patch.peerDescription !== 'string'
	) {
		return invalid("Invalid value for field 'peerDescription'");
	}
	const sessionKind = patch.sessionKind;
	if (
		sessionKind !== undefined &&
		sessionKind !== null &&
		sessionKind !== 'agent' &&
		sessionKind !== 'conversation'
	) {
		return invalid("Invalid value for field 'sessionKind'");
	}
	const autoDrive = parseAutoDriveEdit(patch.autoDrive, agent.autoDrive);
	if (!autoDrive.ok) return invalid(autoDrive.error);
	const tunnel = patch.remoteBrowserTunnel;
	if (tunnel !== undefined && tunnel !== null && typeof tunnel !== 'boolean') {
		return invalid("Invalid value for field 'remoteBrowserTunnel'");
	}
	const runProblem = runSettingsProblem(patch, agent.toolType);
	if (runProblem) return invalid(runProblem);
	const keepEnv = patch.customEnvVarsKeep;
	if (keepEnv !== undefined && !isEnvKeepList(keepEnv)) {
		return invalid("Invalid value for field 'customEnvVarsKeep'");
	}
	const next: AgentRecord = { ...agent };
	let touched = 0;
	for (const key of Object.keys(patch)) {
		if (!AGENT_EDITABLE_KEYS.has(key)) continue;
		touched += 1;
		let value = key in peerValues ? peerValues[key] : patch[key];
		if (key === 'peerDescription' && typeof value === 'string') value = value.trim() || null;
		if (key === 'customEffort' && typeof value === 'string') value = value.trim() || null;
		if (key === 'harnessControlMode' && value === 'current') value = null;
		if (key === 'sessionKind' && value === 'agent') value = null;
		if (key === 'autoDrive') value = autoDrive.autoDrive ?? null;
		if (key === 'remoteBrowserTunnel' && value === true) value = null;
		if (key === 'customEnvVars' && keepEnv) {
			value = withKeptEnvVars(value as Record<string, string> | null, agent.customEnvVars, keepEnv);
		}
		if (value === null) delete next[key];
		else next[key] = value;
	}
	if (touched === 0) return invalid('No editable config fields in the patch.');
	if (patch.customContextWindow === null) delete next.contextWindowSource;
	return { ok: true, value: next };
}

/** The fields `relocateAgentPaths` reads and writes. */
export interface RelocatableAgent {
	cwd?: string;
	fullPath?: string;
	shellCwd?: string;
	projectRoot?: string;
	autoRunFolderPath?: string;
	sessionSshRemoteConfig?: unknown;
}

/**
 * Move an agent to `newDir`: `cwd`, `fullPath`, `shellCwd`, `projectRoot`, an Auto
 * Run folder that lived under the old root, and over SSH the remote working
 * directory, all together. Moving `cwd` alone leaves the Files panel listing one
 * folder while the agent runs in another (#1565).
 *
 * Returns the agent itself when `newDir` is blank or every field that says where
 * the agent lives already names it. `shellCwd` is not compared, because a `cd` in
 * the command terminal moves it on purpose. State that described the OLD
 * directory (a remote cwd the agent last reported, git refs, changed files) is
 * cleared; the desktop renderer clears its file tree caches on top of this.
 */
export function relocateAgentPaths<A extends RelocatableAgent>(agent: A, newDir: string): A {
	const dir = newDir.trim();
	if (!dir) return agent;

	const oldRoot = agent.projectRoot || agent.cwd || '';
	const ssh = sshRecordOf(agent.sessionSshRemoteConfig);
	const alreadyThere =
		isSameDirectory(oldRoot, dir) &&
		isSameDirectory(agent.cwd, dir) &&
		isSameDirectory(agent.fullPath, dir) &&
		(!ssh?.enabled || !ssh.workingDirOverride || isSameDirectory(ssh.workingDirOverride, dir));
	if (alreadyThere) return agent;

	return {
		...agent,
		cwd: dir,
		fullPath: dir,
		shellCwd: dir,
		projectRoot: dir,
		autoRunFolderPath: agent.autoRunFolderPath
			? rebasePathOntoRoot(agent.autoRunFolderPath, oldRoot, dir)
			: agent.autoRunFolderPath,
		// Over SSH the remote spawn cwd is read from the override, so it moves too.
		sessionSshRemoteConfig: ssh?.enabled
			? { ...ssh, workingDirOverride: dir }
			: agent.sessionSshRemoteConfig,
		remoteCwd: undefined,
		changedFiles: [],
		isGitRepo: false,
		gitBranches: undefined,
		gitTags: undefined,
		gitRefsCacheTime: undefined,
	};
}

/** What a provider switch hands back: the agent, and what it could not park, one line each. */
export interface ProviderSwitchOutcome {
	agent: AgentRecord;
	notices: string[];
}

/** Switch an agent's provider through the library's one implementation (PS-5). Nothing is dropped. */
export function switchAgentRecordProvider(
	agent: AgentRecord,
	provider: string
): ProviderSwitchOutcome {
	const { agent: switched, unparked } = switchAgentProvider(
		agent as unknown as ProviderSwitchAgent,
		provider as ToolType
	);
	return {
		agent: switched as unknown as AgentRecord,
		notices: unparked.map((item) => item.message),
	};
}

/**
 * The agent that is active after `removedId` leaves: unchanged unless it was the
 * removed one, then the first survivor in stored order, or `''` when none survive.
 * A pointer naming some other agent is left alone (CO-4).
 */
export function activeAgentAfterRemoval(
	survivors: readonly { id: string }[],
	removedId: string,
	activeAgentId: string | undefined
): string | undefined {
	if (activeAgentId !== removedId) return activeAgentId;
	return survivors[0]?.id ?? '';
}

/** Worktree children (`parentSessionId`) travel with their parent when it changes group. */
export function agentsMovingWithParent(
	agents: readonly { id: string; parentSessionId?: string }[],
	agentId: string
): Set<string> {
	const ids = new Set<string>([agentId]);
	for (const agent of agents) {
		if (agent.parentSessionId === agentId) ids.add(agent.id);
	}
	return ids;
}

/**
 * Put an agent, and the worktree children that travel with it, in `groupId`
 * (`null`, `undefined`, or `''` is Ungrouped, which stores NO `groupId` key).
 *
 * The one write behind every Left Bar move: drag onto a group or Ungrouped, the
 * context menu, the command palette, "create group and move", and
 * `maestro-cli update-agent --group`. Returns the input unchanged when nothing
 * moves, so a caller can tell a no-op from a write by identity.
 */
export function withAgentInGroup<
	T extends { id: string; parentSessionId?: string; groupId?: string },
>(agents: T[], agentId: string, groupId: string | null | undefined): T[] {
	const target = groupId || undefined;
	const moving = agentsMovingWithParent(agents, agentId);
	if (!agents.some((agent) => moving.has(agent.id) && agent.groupId !== target)) return agents;
	return agents.map((agent) => {
		if (!moving.has(agent.id) || agent.groupId === target) return agent;
		const next = { ...agent };
		if (target) next.groupId = target;
		else delete next.groupId;
		return next;
	});
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

/** A group name as the Left Bar shows it: trimmed and upper-cased. `null` when nothing is left. */
export function normalizeGroupName(name: unknown): string | null {
	const trimmed = typeof name === 'string' ? name.trim() : '';
	return trimmed ? trimmed.toUpperCase() : null;
}

/** The default group emoji, a folder. */
export const DEFAULT_GROUP_EMOJI = '\u{1F4C2}';

/**
 * A new user group. The parent must be a root group (one level of nesting), the
 * appearance is validated before anything is built, and the id is `group-<id>`.
 */
export function buildGroupRecord(
	input: GroupCreateInput,
	existing: readonly GroupRecord[],
	ctx: RuleContext
): RuleResult<GroupRecord> {
	const name = normalizeGroupName(input.name);
	if (!name) return invalid('The group needs a name.');
	const parent = input.parentGroupId || undefined;
	if (!canCreateGroupInside(existing as unknown as Group[], parent)) {
		return invalid('A group can only be created inside a top-level group.');
	}
	const appearance = validateGroupAppearance({ emoji: input.emoji });
	if (!appearance.ok) return invalid(appearance.error);
	return {
		ok: true,
		value: {
			id: `group-${ctx.newId()}`,
			name,
			emoji: appearance.value.emoji || DEFAULT_GROUP_EMOJI,
			kind: 'user',
			...(parent ? { parentGroupId: parent } : {}),
			collapsed: false,
		},
	};
}

/**
 * The groups after `groupId` leaves: its child groups move up a level, and no
 * agent is touched. A group the removal did not change is returned as is (same
 * object, same keys), and a promoted child drops its `parentGroupId` key rather
 * than carrying an undefined one.
 */
export function groupsWithout(groups: readonly GroupRecord[], groupId: string): GroupRecord[] {
	const original = new Map(groups.map((group) => [group.id, group]));
	return removeGroupAndPromoteChildren(groups as unknown as Group[], groupId).map((group) => {
		const before = original.get(group.id)!;
		if (before.parentGroupId !== groupId) return before;
		const { parentGroupId: _promoted, ...rest } = before;
		return rest;
	});
}
