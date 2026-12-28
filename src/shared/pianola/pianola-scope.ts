/**
 * Selection and ownership rules for agent/group Pianola watches.
 *
 * This module only resolves metadata. It does not start watches, read a
 * transcript, or authorize a send. The caller must recheck the result at the
 * delivery boundary against a current snapshot.
 */
import { isAbsolutePath } from '../formatters';
import { normalizeWorktreePath } from '../worktreePaths';

/** Scope IDs also name checkpoint files; never allow paths or arbitrary strings. */
export function isPianolaScopeId(id: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** Whole agents include every chat and all descendants by native parent identity. */
export interface PianolaAgentGroupSelection {
	label: string;
	mode: 'agents-and-groups';
	/** Explicit standing owner selection; baseline identities are stamped by the host. */
	futureLocalAgents?: boolean;
	futureAgentBaselineIds?: string[];
	agentIds: string[];
	groupIds: string[];
	excludedAgentIds: string[];
}

/**
 * All of Maestro, except what the owner left out. Agents, chats, worktrees and
 * groups created later are part of it without being named anywhere.
 */
export interface PianolaEverythingSelection {
	label: string;
	mode: 'everything';
	excludedAgentIds: string[];
	excludedGroupIds: string[];
}

/** A selection by native identity. Only these are ever watched. */
export type PianolaWatchSelection = PianolaAgentGroupSelection | PianolaEverythingSelection;

export const isPianolaWatchSelection = (
	selection: PianolaScopeSelection | undefined
): selection is PianolaWatchSelection =>
	selection?.mode === 'agents-and-groups' || selection?.mode === 'everything';

/** Readable for migration only. Path consent is never expanded into ID consent. */
export interface PianolaLegacyScopeSelection {
	label: string;
	mode: 'project' | 'agents';
	projectRoots: string[];
	/** The root each selected owner was explicitly enrolled under. */
	ownerRoots: Record<string, string>;
	includeWorktrees: boolean;
	excludedAgentIds: string[];
}

export type PianolaScopeSelection = PianolaWatchSelection | PianolaLegacyScopeSelection;

export interface PianolaScopeOwner {
	id: string;
	cwd: string;
	/** Native Session.groupId; undefined means an older, incomplete census. */
	groupId?: string | null;
	parentSessionId?: string | null;
	isPianola: boolean;
	/** Another machine. Excluded unless reachable over SSH or hosted through Federation. */
	remote: boolean;
	/** Auto Drive answers this agent's finished turns. Not part of its identity. */
	autoDrive?: boolean;
	/**
	 * This desktop runs its CLI through ssh, so the native turn, the transcript and the
	 * only queue that sends to it are here, and every fence holds as it does for a local
	 * agent. A lost connection pauses the chat like any other agent error.
	 */
	ssh?: true;
	/**
	 * Hosted on another Maestro through Federation: transcripts sync through the peer mirror
	 * and answers route through the host bridge.
	 */
	hosted?: true;
}

export interface PianolaScopeTab {
	agentId: string;
	tabId: string;
	paused: boolean;
	consult: boolean;
	ephemeral: boolean;
}

/** Standing observation authority; answer rules remain separately governed. */
export interface PianolaDelegationPolicy {
	version: 1;
	revision: number;
	enabled: boolean;
	managerAgentId: string;
	coverage: 'selected-agents';
	ruleSetRevision: string;
}

/**
 * Validate and normalize the supported delegation-policy shape, returning null on invalid
 * input. Structural validity alone does not prove owner consent or a matching current rule
 * revision.
 */
export function validatePianolaDelegationPolicy(raw: unknown): PianolaDelegationPolicy | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const p = raw as Record<string, unknown>;
	if (
		p.version !== 1 ||
		!Number.isSafeInteger(p.revision) ||
		(p.revision as number) < 1 ||
		typeof p.enabled !== 'boolean' ||
		p.coverage !== 'selected-agents' ||
		typeof p.managerAgentId !== 'string' ||
		!p.managerAgentId.trim() ||
		p.managerAgentId.length > 200 ||
		typeof p.ruleSetRevision !== 'string' ||
		!p.ruleSetRevision.trim() ||
		p.ruleSetRevision.length > 200
	)
		return null;
	return {
		version: 1,
		revision: p.revision as number,
		enabled: p.enabled,
		managerAgentId: p.managerAgentId,
		coverage: p.coverage,
		ruleSetRevision: p.ruleSetRevision,
	};
}

export interface PianolaScopeCandidate {
	id: string;
	enabled: boolean;
	createdAt: number;
	managerAgentId: string;
	selection: PianolaScopeSelection;
	/** The owner pressed the button: Pianola answers and continues these agents by itself. */
	drive?: true;
	/** The owner chose "Only watch": nothing is sent to these agents, not by a rule either. */
	onlyWatch?: true;
}

export interface PianolaExplicitWatch {
	migratedToScopeId?: string;
	agentId?: string;
	tabId?: string;
	enabled: boolean;
}

export type PianolaScopeOwnership =
	| { kind: 'scope'; scopeId: string }
	| { kind: 'explicit-watch' }
	| { kind: 'excluded'; reason: string };

/** Reject ambiguous paths instead of normalizing away an authorization boundary. */
function localPath(value: unknown): string | null {
	if (typeof value !== 'string' || !value || !isAbsolutePath(value)) return null;
	if (value.split(/[\\/]/).some((part) => part === '.' || part === '..')) return null;
	return normalizeWorktreePath(value);
}

/** IDs are opaque native identities, never paths, names, or provider tool IDs. */
function selectionIds(value: unknown): string[] | null {
	if (
		!Array.isArray(value) ||
		value.length > 500 ||
		value.some((id) => typeof id !== 'string' || !id.trim() || id.length > 200)
	)
		return null;
	return [...new Set(value as string[])];
}

/** Validate an untrusted selection before it is admitted to a registry. */
export function validatePianolaScopeSelection(raw: unknown): PianolaScopeSelection | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const value = raw as Record<string, unknown>;
	if (typeof value.label !== 'string' || !value.label.trim() || value.label.length > 200)
		return null;
	const excludedAgentIds = selectionIds(value.excludedAgentIds);
	if (!excludedAgentIds) return null;
	if (value.mode === 'everything') {
		const excludedGroupIds = selectionIds(value.excludedGroupIds);
		// A list of agents beside "everything" would be two answers to one question.
		if (
			!excludedGroupIds ||
			['agentIds', 'groupIds', 'futureLocalAgents', 'projectRoots', 'ownerRoots'].some(
				(key) => value[key] !== undefined
			)
		)
			return null;
		return { label: value.label.trim(), mode: value.mode, excludedAgentIds, excludedGroupIds };
	}
	if (value.mode === 'agents-and-groups') {
		const agentIds = selectionIds(value.agentIds);
		const groupIds = selectionIds(value.groupIds);
		if (value.futureLocalAgents !== undefined && typeof value.futureLocalAgents !== 'boolean')
			return null;
		const futureAgentBaselineIds =
			value.futureAgentBaselineIds === undefined
				? undefined
				: selectionIds(value.futureAgentBaselineIds);
		if (
			futureAgentBaselineIds === null ||
			(!value.futureLocalAgents && value.futureAgentBaselineIds !== undefined)
		)
			return null;
		if (
			!agentIds ||
			!groupIds ||
			(agentIds.length + groupIds.length === 0 && value.futureLocalAgents !== true)
		)
			return null;
		// Worktrees are inherent to whole-agent selection. Reject mixed schemas
		// rather than silently accepting a path or a legacy worktree opt-out.
		if (
			value.projectRoots !== undefined ||
			value.ownerRoots !== undefined ||
			value.includeWorktrees !== undefined
		)
			return null;
		return {
			label: value.label.trim(),
			mode: value.mode,
			agentIds,
			groupIds,
			...(value.futureLocalAgents === true
				? { futureLocalAgents: true, ...(futureAgentBaselineIds ? { futureAgentBaselineIds } : {}) }
				: {}),
			excludedAgentIds,
		};
	}
	// Retain old records and their enabled/disabled state verbatim in meaning.
	// Only an explicit replacement selection can enable identity-based coverage.
	if (value.mode !== 'project' && value.mode !== 'agents') return null;
	if (value.agentIds !== undefined || value.groupIds !== undefined) return null;
	if (typeof value.includeWorktrees !== 'boolean') return null;
	if (
		!Array.isArray(value.projectRoots) ||
		value.projectRoots.length === 0 ||
		value.projectRoots.length > 100
	)
		return null;
	const roots = value.projectRoots.map(localPath);
	if (roots.some((root) => root === null)) return null;
	const projectRoots = [...new Set(roots as string[])];
	if (!value.ownerRoots || typeof value.ownerRoots !== 'object' || Array.isArray(value.ownerRoots))
		return null;
	const entries = Object.entries(value.ownerRoots as Record<string, unknown>);
	if (entries.length > 500 || (value.mode === 'agents' && entries.length === 0)) return null;
	const ownerRoots: Record<string, string> = Object.create(null);
	for (const [id, rawRoot] of entries) {
		const root = localPath(rawRoot);
		if (!id.trim() || id.length > 200 || !root || !projectRoots.includes(root)) return null;
		ownerRoots[id] = root;
	}
	return {
		label: value.label.trim(),
		mode: value.mode,
		projectRoots,
		ownerRoots,
		includeWorktrees: value.includeWorktrees,
		excludedAgentIds,
	};
}

/** Whether this desktop can read and answer the owner's chats (local, SSH, or hosted). */
const isWithinReach = (_selection: PianolaScopeSelection, owner: PianolaScopeOwner): boolean =>
	owner.remote === false || owner.ssh === true || owner.hosted === true;

/** Match current membership and verify the entire native ancestry before admission. */
function ownerSelectionState(
	selection: PianolaScopeSelection,
	owner: PianolaScopeOwner,
	owners: ReadonlyMap<string, PianolaScopeOwner>,
	excluded: ReadonlySet<string>,
	requireGroupMetadata: boolean
): 'selected' | 'unselected' | 'unknown' {
	if (!isPianolaWatchSelection(selection)) return 'unknown';
	const seen = new Set<string>();
	let current: PianolaScopeOwner | undefined = owner;
	let selected = false;
	while (current) {
		if (
			seen.has(current.id) ||
			seen.size >= 100 ||
			excluded.has(current.id) ||
			selection.excludedAgentIds.includes(current.id) ||
			!isWithinReach(selection, current) ||
			current.isPianola !== false
		)
			return 'unknown';
		seen.add(current.id);
		// Check only this lineage. Incomplete unrelated owners must not prevent
		// other agents from running, or let a paused group be bypassed here.
		if (
			requireGroupMetadata &&
			current.groupId !== null &&
			(typeof current.groupId !== 'string' ||
				!current.groupId.trim() ||
				current.groupId.length > 200)
		)
			return 'unknown';
		if (selection.mode === 'everything') {
			if (current.groupId && selection.excludedGroupIds.includes(current.groupId)) return 'unknown';
			selected = true;
		}
		// Missing group metadata is never interpreted as current membership.
		else if (
			selection.agentIds.includes(current.id) ||
			(selection.futureLocalAgents === true &&
				Array.isArray(selection.futureAgentBaselineIds) &&
				!selection.futureAgentBaselineIds.includes(current.id)) ||
			(typeof current.groupId === 'string' && selection.groupIds.includes(current.groupId))
		)
			selected = true;
		if (!current.parentSessionId) return selected ? 'selected' : 'unselected';
		current = owners.get(current.parentSessionId);
	}
	return 'unknown';
}

/** Whether group membership decides anything, so that a missing one must not be guessed. */
const usesGroups = (selection: PianolaScopeSelection): boolean =>
	(selection.mode === 'agents-and-groups' && selection.groupIds.length > 0) ||
	(selection.mode === 'everything' && selection.excludedGroupIds.length > 0);

/** Passive hint suppression only. Incomplete census/ancestry must continue to wake. */
export function pianolaOwnerSelectionState(
	selection: PianolaWatchSelection,
	owner: PianolaScopeOwner,
	owners: ReadonlyMap<string, PianolaScopeOwner>
): 'selected' | 'unselected' | 'unknown' {
	// Certain on their own, so Pianola's own chat, an agent on another machine and one
	// that was left out never wake the worker while they talk.
	if (
		owner.isPianola === true ||
		(owner.remote === true && !isWithinReach(selection, owner)) ||
		selection.excludedAgentIds.includes(owner.id)
	)
		return 'unselected';
	return ownerSelectionState(selection, owner, owners, new Set(), usesGroups(selection));
}

/**
 * Resolve one owner for a tab. Explicit legacy watches take precedence; a
 * disabled watch or matching disabled scope vetoes automatic coverage.
 */
export function resolvePianolaScopeOwnership(
	tab: PianolaScopeTab,
	ownerList: readonly PianolaScopeOwner[],
	scopes: readonly PianolaScopeCandidate[],
	watches: readonly PianolaExplicitWatch[]
): PianolaScopeOwnership {
	const owners = new Map(ownerList.map((owner) => [owner.id, owner]));
	const owner = owners.get(tab.agentId);
	if (
		owners.size !== ownerList.length ||
		!owner ||
		owner.isPianola !== false ||
		(owner.remote !== false && owner.ssh !== true && owner.hosted !== true) ||
		tab.paused !== false ||
		tab.consult !== false ||
		tab.ephemeral !== false
	) {
		return { kind: 'excluded', reason: 'owner or tab is unavailable or ineligible' };
	}
	const excluded = new Set(scopes.map((scope) => scope.managerAgentId));
	if (excluded.has(owner.id)) {
		return { kind: 'excluded', reason: 'manager agent' };
	}
	const explicit = watches.filter(
		(watch) =>
			!watch.migratedToScopeId && watch.agentId === tab.agentId && watch.tabId === tab.tabId
	);
	if (explicit.some((watch) => !watch.enabled))
		return { kind: 'excluded', reason: 'disabled watch' };
	// A single-chat watch never covered another machine, and still does not.
	if (explicit.length && owner.remote)
		return { kind: 'excluded', reason: 'owner or tab is unavailable or ineligible' };
	if (explicit.length) return { kind: 'explicit-watch' };
	// null explicitly means no group. An absent value cannot rule out a paused
	// group overlapping a direct selection, so require the relevant ancestry.
	const requireGroupMetadata = scopes.some((scope) => usesGroups(scope.selection));
	const matching = scopes.filter(
		(scope) =>
			ownerSelectionState(scope.selection, owner, owners, excluded, requireGroupMetadata) ===
			'selected'
	);
	if (matching.some((scope) => !scope.enabled))
		return { kind: 'excluded', reason: 'disabled scope' };
	// A stable single winner owns every overlapping agent/group/worktree match.
	matching.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	return matching[0]
		? { kind: 'scope', scopeId: matching[0].id }
		: { kind: 'excluded', reason: 'outside selected scope' };
}
