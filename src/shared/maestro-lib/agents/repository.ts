/**
 * The agent and group repository (gap L1a): the commands that create, change, and
 * remove agents, groups, and tabs, applied to the store files without a desktop.
 *
 * Each command is a pure rule (`rules.ts`) plus the executor here:
 *
 * - **One at a time.** Commands run through one queue, so two cannot interleave a
 *   read-modify-write on the in-memory documents.
 * - **Commit after write (RT5).** A command computes its next documents, performs
 *   its effects in order, writes through `store/io.ts`, and only then replaces the
 *   in-memory copy and emits. A failed write leaves memory and listeners as they
 *   were and answers `failed`, so `ok` means "applied and on disk".
 * - **Fenced (RT11).** Before every write the fence is asked whether this process is
 *   still the data directory's writer. A fenced repository answers `host-lost`
 *   instead of overwriting whoever took over.
 * - **Live process state (RT14).** Refusals read the process registry, never the
 *   stored `state` or `aiPid`: the desktop persists every agent as idle.
 * - **Events leave only after the commit (RT16)**, `tab.*` first and then one
 *   `agent.updated`.
 * - **Nothing is lost (DD-5).** The documents are kept whole: an entry this build
 *   does not recognize, or a key it has never heard of, is written back as read.
 *
 * Records handed out are projections without `aiTabs[].logs` (R6); a stored object
 * is never handed to a caller.
 */

import * as path from 'path';

import { workingDirectoryChangeBlocker } from '../../agentWorkingDirectory';
import { isValidAgentId } from '../../agentIds';
import type {
	AgentCreateInput,
	AgentImportInput,
	AgentPatch,
	AgentPatchField,
	AgentUpdateReceipt,
	ClientError,
	ClientErrorCode,
	ClientMethod,
	ClientResult,
	GroupCreateInput,
	MaestroEvent,
	TabPatch,
} from '../client/types';
import { readRequestedTabId } from '../client/types';
import { valuesEqual } from '../client/mirror';
import type { EventBus } from '../client/event-bus';
import { listAutoRunDocuments } from '../autorun/documents';
import { logger } from '../host';
import { unusableCwdReason } from '../launch/cwd';
import { planAgentImport } from './import-plan';
import { removeAgentFiles } from './removal-files';
import type { MaestroPaths } from '../paths/resolve';
import { hasInlineSessionImages, type SessionImageStore } from '../store/session-images';
import type { DataDirVerdict } from '../runtime/data-dir-lock';
import {
	GROUPS_REGISTRY,
	KNOWN_STORE_SCHEMA_VERSION,
	quarantineStoreFile,
	readStoreDocument,
	SESSIONS_REGISTRY,
	StoreWriteError,
	storeSchemaVersion,
	writeStoreDocument,
} from '../store/io';
import type {
	AgentRecord,
	AITabRecord,
	GroupRecord,
	GroupsDocument,
	SessionsDocument,
} from '../store/records';
import { agentsOf, groupsOf, optionalArrayShape, visibleAiTabsOf } from '../store/read-stores';
import { readHistory } from '../store/read-history';
import { formatSessionId, getTabDisplayName } from '../store/tab-display';
import type { createNativeHistoryReader } from '../runtime/history-resume';
import type { LogEntryRecord } from '../store/transcript';
import type { SteerBubbleState } from '../../chatSteering';
import { archiveClosedTab, closedTabsFile, readClosedTabs, takeClosedTab } from './closed-tabs';
import {
	ownedHistoryConversation,
	type ClosedTabSummary,
	type ClosedTabTarget,
} from '../../closedTabCommands';
import { matchesNativeSessionBinding } from './providerSwap';
import { readLiftedTo } from './lift-pointer';
import {
	activeAgentAfterRemoval,
	addTabRecord,
	agentsMovingWithParent,
	applyAgentConfigPatch,
	applyTabPatch,
	buildAgentConfigPatch,
	buildAgentRecord,
	buildGroupRecord,
	beginTurnRecord,
	openConsultTabRecord,
	recordConsultAnswerRecord,
	buildTabConfigPatch,
	checkAgentCreateInput,
	checkAgentName,
	closeTabRecord,
	reopenTabRecord,
	DEFAULT_RULE_CONTEXT,
	DEFAULT_TAB_DEFAULTS,
	groupsWithout,
	mergeSshPatch,
	normalizeGroupName,
	markTurnEnded,
	recordTabSession,
	relocateAgentPaths,
	sshRecordOf,
	renameTabRecord,
	switchAgentRecordProvider,
	tabDefaultsFromSettings,
	validateAgentRename,
	validateNewAgent,
	type RuleContext,
	type ConsultAnswerRecord,
	type ConsultTabOpen,
	type RuleResult,
	type TabDefaults,
	type TabSessionUpdate,
	type TurnBegin,
} from './rules';

const LOG_CONTEXT = '[AgentRepository]';

// ---------------------------------------------------------------------------
// Options and seams
// ---------------------------------------------------------------------------

/**
 * The part of the process registry the repository reads: whether an agent is
 * working right now, and a way to stop everything it runs. Empty until Phase 6
 * registers turns. The registry binds the terminate stage on `stopAgent` (lib-D5):
 * a deleted agent's output could no longer be recorded.
 */
export interface RepositoryProcesses {
	isBusy(agentId: string, tabId?: string): boolean;
	stopAgent(agentId: string): Promise<void>;
}

export const NO_PROCESSES: RepositoryProcesses = {
	isBusy: () => false,
	stopAgent: async () => undefined,
};

export interface AgentRepositoryOptions {
	paths: MaestroPaths;
	bus: EventBus;
	/** Is this process still the data directory's writer? Asked before every write. Default: always. */
	fence?: () => DataDirVerdict;
	processes?: RepositoryProcesses;
	/** Move a corrupt sessions or groups file aside and start empty, instead of refusing to load (RT8). */
	quarantineCorruptStores?: boolean;
	/** Ids, clock, randomness. */
	context?: Partial<RuleContext>;
	/** The settings a new tab starts from, read fresh. Default: the settings file. */
	readTabDefaults?: () => Promise<TabDefaults>;
	/** Verify and hydrate a native conversation on this host after its tab aged out. */
	readNativeHistory?: ReturnType<typeof createNativeHistoryReader>;
	/** Why a local working directory cannot be used, or null. Default: `unusableCwdReason`. */
	checkCwd?: (cwd: string) => string | null;
	/**
	 * The data directory's session image store. When given, every sessions write first moves an
	 * inline image (a transcript entry's, a draft's, a stored queue item's) into the store and keeps
	 * its `maestro-image://` ref, as the desktop's persistence does, so the sessions file never
	 * carries base64 and stays small enough to rewrite on each change.
	 */
	images?: Pick<SessionImageStore, 'relocateSessionImages'>;
}

/** Why the repository could not load its documents. The runtime unions these into `RuntimeRefusal`. */
export type RepositoryLoadFailure =
	| { reason: 'store-corrupt'; file: string; detail: string; message: string }
	| { reason: 'store-too-new'; file: string; version: number; message: string };

export type RepositoryLoadResult = { ok: true } | { ok: false; failure: RepositoryLoadFailure };

/** A turn still owns the tab it originally observed. Checked inside the mutation queue. */
export type TabWriteGuard = () => boolean;

export interface AgentRepository {
	/** Read the sessions and groups documents. Call once before anything else. */
	load(): Promise<RepositoryLoadResult>;
	/** Every agent in stored order, without transcripts. */
	listAgents(): AgentRecord[];
	getAgent(agentId: string): AgentRecord | undefined;
	listGroups(): GroupRecord[];
	/** The AI tabs a person sees, in strip order, without transcripts. */
	listTabs(agentId: string): AITabRecord[] | undefined;
	/** One tab with its transcript, hidden consult tabs included. */
	getTab(agentId: string, tabId: string): AITabRecord | undefined;
	/** Survives edits and provider swaps, but never removal, same-ID recreation or reload. */
	captureTabIncarnation(agentId: string, tabId: string): TabWriteGuard;
	/**
	 * Hold the mutation queue across an external write, including its internal awaits.
	 * The callback must not call queued repository mutations, which would deadlock.
	 */
	withTabWriteGuard<T>(guard: TabWriteGuard, write: () => Promise<T>): Promise<ClientResult<T>>;
	/** After this, every command answers `host-lost` with `reason`. Reads still work. */
	fence(reason: string): void;
	/**
	 * Why this process may no longer write, or undefined while it may. The same verdict the write
	 * path applies (`fence(reason)` and the data-dir fence), for work that must not START when its
	 * records would be refused, such as a provider launch.
	 */
	writeRefusal(): string | undefined;
	/** Resolves once every command accepted so far has finished, written or failed. Shutdown awaits it before releasing the lock. */
	drain(): Promise<void>;

	createAgent(input: AgentCreateInput): Promise<ClientResult<{ agentId: string }>>;
	/**
	 * Create an agent another Maestro handed over, with its tabs, transcripts, and provider
	 * session ids (Federation lift). The working directory must be usable on this machine.
	 * Queued messages are not stored: the runtime's queue is in memory, so its caller sends them.
	 */
	importAgent(input: AgentImportInput): Promise<ClientResult<{ agentId: string }>>;
	updateAgent(agentId: string, patch: AgentPatch): Promise<ClientResult<AgentUpdateReceipt>>;
	renameAgent(agentId: string, name: string): Promise<ClientResult<void>>;
	removeAgent(agentId: string): Promise<ClientResult<void>>;

	createGroup(input: GroupCreateInput): Promise<ClientResult<{ groupId: string }>>;
	renameGroup(groupId: string, name: string): Promise<ClientResult<void>>;
	removeGroup(groupId: string): Promise<ClientResult<void>>;
	moveAgentToGroup(agentId: string, groupId: string | null): Promise<ClientResult<void>>;

	createTab(agentId: string, requestedId?: string): Promise<ClientResult<{ tabId: string }>>;
	renameTab(agentId: string, tabId: string, name: string): Promise<ClientResult<void>>;
	closeTab(agentId: string, tabId: string): Promise<ClientResult<void>>;
	/** The agent's closed-tab archive as summaries, newest first (`closed_tab_command` list). */
	listClosedTabs(agentId: string): Promise<ClientResult<ClosedTabSummary[]>>;
	/** Reopen one archived tab in the background: the newest, or the one closed as `tabId`. */
	reopenClosedTab(
		agentId: string,
		target: ClosedTabTarget
	): Promise<ClientResult<{ tabId: string; wasDuplicate?: boolean }>>;
	starTab(agentId: string, tabId: string, starred: boolean): Promise<ClientResult<void>>;
	updateTab(agentId: string, tabId: string, patch: TabPatch): Promise<ClientResult<void>>;
	/**
	 * Add entries to the end of a tab's transcript (CH-5). Append only: what the tab already
	 * holds is never rewritten, so a turn recorded here cannot cost the person an entry. A
	 * hidden consult tab takes entries like any other.
	 */
	appendTranscript(
		agentId: string,
		tabId: string,
		entries: readonly LogEntryRecord[],
		guard?: TabWriteGuard
	): Promise<ClientResult<void>>;
	/**
	 * Settle a progress line this host wrote itself (`/history`'s "Generating history synopsis..."):
	 * the entry with `entry.id` takes `entry`'s place, as the desktop's handler replaces its line's
	 * text. Appended when the tab no longer holds it. Never touches any other entry.
	 */
	replaceTranscriptEntry(
		agentId: string,
		tabId: string,
		entry: LogEntryRecord,
		guard?: TabWriteGuard
	): Promise<ClientResult<void>>;
	/**
	 * Stamp a turn's end on the entry `entryId` (`markTurnEnded()`) as that entry is when the write
	 * runs, so a change made to it since the turn began (the delivered tick) is kept. Nothing is
	 * written when the tab no longer holds it.
	 */
	stampTurnEnded(
		agentId: string,
		tabId: string,
		entryId: string,
		endedAt: number,
		guard?: TabWriteGuard
	): Promise<ClientResult<void>>;
	/**
	 * Record what the agent did with a steered message (`steerState`) on its entry `entryId`, as
	 * that entry is when the write runs. Nothing is written when the tab no longer holds it, or
	 * the entry is not a steered message.
	 */
	stampSteerState(
		agentId: string,
		tabId: string,
		entryId: string,
		state: SteerBubbleState,
		guard?: TabWriteGuard
	): Promise<ClientResult<void>>;
	/**
	 * Start a turn on a tab in one write: the person's message joins the transcript, the tab
	 * records which provider owns the turn, and a merged context the prompt carried is cleared.
	 * One write, so a crash cannot leave a message sent but its merge still pending.
	 */
	beginTurn(
		agentId: string,
		tabId: string,
		begin: TurnBegin,
		guard?: TabWriteGuard
	): Promise<ClientResult<void>>;
	/**
	 * Record what `provider` said about the tab's conversation (its session id, its usage), on
	 * the slot that provider owns. A turn that outlives a provider swap writes its resume token
	 * to the parked slot, never the current provider's.
	 */
	recordTabSession(
		agentId: string,
		tabId: string,
		provider: string,
		update: TabSessionUpdate,
		guard?: TabWriteGuard
	): Promise<ClientResult<void>>;
	/**
	 * Find or create the hidden consult tab an agent keeps for a (source agent, source tab) pairing
	 * and append the question (a consult is a background turn on the consulted agent). The tab is
	 * hidden, never active, raises no tab event and no unread. Answers the tab and the provider
	 * session id to resume, absent on the first consult.
	 */
	openConsultTab(
		agentId: string,
		open: ConsultTabOpen
	): Promise<ClientResult<{ tabId: string; resumeAgentSessionId?: string }>>;
	/**
	 * Record a finished consult on its consult tab in one write: the answer entry, and the
	 * provider session id only when the consult succeeded.
	 */
	recordConsultAnswer(
		agentId: string,
		tabId: string,
		answer: ConsultAnswerRecord
	): Promise<ClientResult<void>>;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** A command's whole outcome, computed before anything is written. */
interface Plan<T> {
	value: T;
	/** The next sessions document, when the command changes it. */
	sessions?: SessionsDocument;
	/** The next groups document, when the command changes it. */
	groups?: GroupsDocument;
	/** Runs after validation and before the writes: stop processes, archive a tab. A throw fails the command. */
	before?: () => Promise<void>;
	/** Runs after the writes landed. A failure is logged and never fails the command. */
	after?: () => Promise<void>;
	events: MaestroEvent[];
}

type Planned<T> = { ok: true; plan: Plan<T> } | { ok: false; error: ClientError };

/** Thrown by the write path when the fence says this process is no longer the writer. */
class FencedError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = 'FencedError';
	}
}

class TabOwnerChangedError extends Error {
	constructor() {
		super('The original tab or turn owner changed before the record could be written.');
		this.name = 'TabOwnerChangedError';
	}
}

/** A tab the person can see: it exists and is not a hidden consult tab. */
function visibleTab(agent: AgentRecord, tabId: string): AITabRecord | undefined {
	return visibleAiTabsOf(agent).find((tab) => tab.id === tabId);
}

/** A record without its transcripts (R6). */
function project(agent: AgentRecord): AgentRecord {
	if (!Array.isArray(agent.aiTabs)) return agent;
	return { ...agent, aiTabs: agent.aiTabs.map(projectTab) };
}

function projectTab(tab: AITabRecord): AITabRecord {
	if (!('logs' in tab)) return tab;
	const { logs: _logs, ...rest } = tab;
	return rest;
}

function isAgentEntry(entry: unknown): entry is AgentRecord {
	const candidate = entry as Partial<AgentRecord> | null;
	return (
		typeof candidate === 'object' &&
		candidate !== null &&
		typeof candidate.id === 'string' &&
		typeof candidate.name === 'string' &&
		typeof candidate.toolType === 'string'
	);
}

const DEFAULT_SESSIONS: SessionsDocument = { sessions: [] };
const DEFAULT_GROUPS: GroupsDocument = { groups: [] };

export function createAgentRepository(options: AgentRepositoryOptions): AgentRepository {
	const { paths, bus } = options;
	const processes = options.processes ?? NO_PROCESSES;
	const ctx: RuleContext = { ...DEFAULT_RULE_CONTEXT, ...options.context };
	const checkCwd = options.checkCwd ?? unusableCwdReason;

	let sessionsDoc: SessionsDocument = DEFAULT_SESSIONS;
	let groupsDoc: GroupsDocument = DEFAULT_GROUPS;
	let fencedReason: string | undefined;
	let chain: Promise<unknown> = Promise.resolve();
	const tabIncarnations = new Map<string, Map<string, symbol>>();

	const readTabDefaults =
		options.readTabDefaults ??
		(async (): Promise<TabDefaults> => {
			const read = await readStoreDocument<Record<string, unknown>>(paths.settingsFile);
			return read.status === 'ok' ? tabDefaultsFromSettings(read.data) : DEFAULT_TAB_DEFAULTS;
		});

	const agents = (): AgentRecord[] => agentsOf(sessionsDoc);
	const groups = (): GroupRecord[] => groupsOf(groupsDoc);
	const findAgent = (agentId: string): AgentRecord | undefined =>
		agents().find((agent) => agent.id === agentId);
	const captureTabIncarnation = (agentId: string, tabId: string): TabWriteGuard => {
		if (!findAgent(agentId)?.aiTabs?.some((tab) => tab.id === tabId)) return () => false;
		let tabs = tabIncarnations.get(agentId);
		if (!tabs) tabIncarnations.set(agentId, (tabs = new Map()));
		let token = tabs.get(tabId);
		if (!token) tabs.set(tabId, (token = Symbol()));
		return () => tabIncarnations.get(agentId)?.get(tabId) === token;
	};

	// -----------------------------------------------------------------------
	// Failures
	// -----------------------------------------------------------------------

	const failure = (
		method: ClientMethod,
		code: ClientErrorCode,
		message: string,
		extra: Partial<ClientError> = {}
	): { ok: false; error: ClientError } => ({
		ok: false,
		error: { code, message, method, ...extra },
	});

	const noAgent = (method: ClientMethod, agentId: string) =>
		failure(method, 'not-found', `No agent ${agentId}.`);
	const noTab = (method: ClientMethod, tabId: string) =>
		failure(method, 'not-found', `No tab ${tabId}.`);
	const noGroup = (method: ClientMethod, groupId: string) =>
		failure(method, 'not-found', `No group ${groupId}.`);

	/** A thrown error mapped to the failure a caller can act on. */
	function failFromThrown(method: ClientMethod, error: unknown): { ok: false; error: ClientError } {
		if (error instanceof FencedError) return failure(method, 'host-lost', error.reason);
		if (error instanceof TabOwnerChangedError) return failure(method, 'rejected', error.message);
		if (error instanceof StoreWriteError) return failure(method, 'failed', error.message);
		const message = error instanceof Error ? error.message : String(error);
		logger.error(`${method} failed: ${message}`, LOG_CONTEXT);
		return failure(method, 'failed', message);
	}

	// -----------------------------------------------------------------------
	// Writes
	// -----------------------------------------------------------------------

	/** Throws when this process may no longer write. */
	function guardWrite(tabGuard?: TabWriteGuard): void {
		if (fencedReason !== undefined) throw new FencedError(fencedReason);
		const verdict = options.fence?.();
		if (verdict && !verdict.ok) {
			fencedReason = verdict.reason;
			throw new FencedError(verdict.reason);
		}
		if (tabGuard && !tabGuard()) throw new TabOwnerChangedError();
	}

	/** The sessions document with every inline image moved into the image store (`options.images`). */
	async function withStoredImages(doc: SessionsDocument): Promise<SessionsDocument> {
		const entries = doc.sessions;
		if (!options.images || !Array.isArray(entries) || !hasInlineSessionImages(entries)) return doc;
		const { sessions } = await options.images.relocateSessionImages(entries);
		return { ...doc, sessions };
	}

	async function run<T>(
		method: ClientMethod,
		planner: () => Promise<Planned<T>> | Planned<T>,
		guard?: TabWriteGuard
	): Promise<ClientResult<T>> {
		const next = chain.then(async (): Promise<ClientResult<T>> => {
			try {
				if (fencedReason !== undefined) throw new FencedError(fencedReason);
				if (guard) guardWrite(guard);
				const planned = await planner();
				if (!planned.ok) return planned;
				const { plan } = planned;

				if (guard || plan.sessions || plan.groups || plan.before) guardWrite(guard);
				await plan.before?.();

				// Each file's in-memory copy is replaced as soon as ITS write lands, so a
				// failure on the second file leaves memory describing what is on disk.
				if (plan.sessions) {
					plan.sessions = await withStoredImages(plan.sessions);
					guardWrite(guard);
					await writeStoreDocument(paths.sessionsFile, plan.sessions, {
						registry: SESSIONS_REGISTRY,
					});
					sessionsDoc = plan.sessions;
					// Invalidate only after persistence succeeds. IDs may be reused immediately.
					for (const event of plan.events) {
						if (event.type === 'agent.removed') tabIncarnations.delete(event.agentId);
						else if (event.type === 'agent.added') tabIncarnations.delete(event.agent.id);
						else if (event.type === 'tab.removed')
							tabIncarnations.get(event.agentId)?.delete(event.tabId);
						else if (event.type === 'tab.added')
							tabIncarnations.get(event.agentId)?.delete(event.tab.id);
					}
				}
				if (plan.groups) {
					guardWrite(guard);
					await writeStoreDocument(paths.groupsFile, plan.groups, { registry: GROUPS_REGISTRY });
					groupsDoc = plan.groups;
				}

				if (plan.after) {
					try {
						await plan.after();
					} catch (error) {
						logger.warn(
							`${method}: cleanup after the write failed: ${error instanceof Error ? error.message : String(error)}`,
							LOG_CONTEXT
						);
					}
				}
				bus.emitAll(plan.events);
				return { ok: true, value: plan.value };
			} catch (error) {
				return failFromThrown(method, error);
			}
		});
		chain = next.catch(() => undefined);
		return next;
	}

	// -----------------------------------------------------------------------
	// Document edits
	// -----------------------------------------------------------------------

	/** The sessions document with `updates` swapped in by id. Entries this build does not recognize stay put. */
	function withAgents(updates: ReadonlyMap<string, AgentRecord>): SessionsDocument {
		const entries = Array.isArray(sessionsDoc.sessions) ? sessionsDoc.sessions : [];
		return {
			...sessionsDoc,
			sessions: entries.map((entry) =>
				isAgentEntry(entry) && updates.has(entry.id) ? updates.get(entry.id) : entry
			),
		};
	}

	const withGroups = (next: readonly GroupRecord[]): GroupsDocument => ({
		...groupsDoc,
		groups: [...next],
	});

	/** `tab.updated` for each visible tab that changed, then one `agent.updated`. */
	function updateEvents(before: AgentRecord, after: AgentRecord): MaestroEvent[] {
		const events: MaestroEvent[] = [];
		const was = new Map(visibleAiTabsOf(before).map((tab) => [tab.id, tab]));
		for (const tab of visibleAiTabsOf(after)) {
			const old = was.get(tab.id);
			if (old && old !== tab && !valuesEqual(old, tab)) {
				events.push({ type: 'tab.updated', agentId: after.id, tab: projectTab(tab) });
			}
		}
		events.push({ type: 'agent.updated', agent: project(after) });
		return events;
	}

	// -----------------------------------------------------------------------
	// Loading
	// -----------------------------------------------------------------------

	async function loadDocument<T extends Record<string, unknown>>(
		file: string,
		key: 'sessions' | 'groups',
		defaults: T
	): Promise<{ ok: true; doc: T } | { ok: false; failure: RepositoryLoadFailure }> {
		const read = await readStoreDocument<T>(file, optionalArrayShape(key));
		if (read.status === 'missing') return { ok: true, doc: defaults };
		if (read.status === 'ok') {
			const version = storeSchemaVersion(read.data);
			if (version > KNOWN_STORE_SCHEMA_VERSION) {
				return {
					ok: false,
					failure: {
						reason: 'store-too-new',
						file,
						version,
						message: `${path.basename(file)} uses store schema ${version}, newer than this build knows. Update maestro-cli.`,
					},
				};
			}
			return { ok: true, doc: read.data };
		}
		if (read.status === 'corrupt' && options.quarantineCorruptStores) {
			const sidecar = await quarantineStoreFile(file);
			logger.warn(`${path.basename(file)} was not valid; kept as ${sidecar}`, LOG_CONTEXT);
			return { ok: true, doc: defaults };
		}
		return {
			ok: false,
			failure: {
				reason: 'store-corrupt',
				file,
				detail: read.reason,
				message: `${path.basename(file)} could not be read: ${read.reason}`,
			},
		};
	}

	async function loadDocuments(): Promise<RepositoryLoadResult> {
		const sessions = await loadDocument<SessionsDocument>(
			paths.sessionsFile,
			'sessions',
			DEFAULT_SESSIONS
		);
		if (!sessions.ok) return sessions;
		const loadedGroups = await loadDocument<GroupsDocument>(
			paths.groupsFile,
			'groups',
			DEFAULT_GROUPS
		);
		if (!loadedGroups.ok) return loadedGroups;
		sessionsDoc = sessions.doc;
		groupsDoc = loadedGroups.doc;
		tabIncarnations.clear();
		return { ok: true };
	}
	const load = (): Promise<RepositoryLoadResult> => {
		const next = chain.then(loadDocuments);
		chain = next.catch(() => undefined);
		return next;
	};

	// -----------------------------------------------------------------------
	// Agents
	// -----------------------------------------------------------------------

	function createAgent(input: AgentCreateInput): Promise<ClientResult<{ agentId: string }>> {
		const method: ClientMethod = 'agents.create';
		return run(method, async () => {
			const checked = checkAgentCreateInput(input);
			if (!checked.ok) return failure(method, checked.code, checked.message);

			const ssh = input.ssh?.enabled ? input.ssh : undefined;
			const validation = validateNewAgent(
				checked.value.name,
				checked.value.cwd,
				agents(),
				ssh?.remoteId ?? null
			);
			if (!validation.valid) {
				return failure(method, 'invalid', validation.error ?? 'The agent cannot be created.');
			}
			if (input.groupId && !groups().some((group) => group.id === input.groupId)) {
				return noGroup(method, input.groupId);
			}
			// A directory that only exists on another machine is the SSH remote's business.
			if (!ssh) {
				const reason = checkCwd(checked.value.cwd);
				if (reason) return failure(method, 'invalid', reason);
			}

			const defaults = await readTabDefaults();
			const { agent } = buildAgentRecord(input, checked.value, ctx, defaults);
			return {
				ok: true,
				plan: {
					value: { agentId: agent.id },
					sessions: {
						...sessionsDoc,
						sessions: [...(sessionsDoc.sessions ?? []), agent],
					},
					events: [{ type: 'agent.added', agent: project(agent) }],
				},
			};
		});
	}

	function importAgent(input: AgentImportInput): Promise<ClientResult<{ agentId: string }>> {
		const method: ClientMethod = 'agents.import';
		return run(method, async () => {
			// The one import rule every host applies (the desktop app runs it too).
			const planned = planAgentImport(input, {
				agents: agents(),
				groupIds: groups().map((group) => group.id),
				defaults: await readTabDefaults(),
				ctx,
				checkCwd,
			});
			if (!planned.ok) return failure(method, planned.code, planned.message);
			const { agent, replaces } = planned;
			if (replaces && processes.isBusy(replaces)) {
				return failure(
					method,
					'rejected',
					`The copy this import replaces (${replaces}) is running a turn. Wait for it to finish, or stop it, then move again.`
				);
			}
			// The agent's earlier copy goes in the same write the new record lands in, cleaned up
			// as a removal cleans it up (`removalSteps()`).
			const entries = sessionsDoc.sessions ?? [];
			const kept = replaces
				? entries.filter((entry) => !(isAgentEntry(entry) && entry.id === replaces))
				: entries;
			const removal = replaces ? removalSteps(replaces) : undefined;
			const next: SessionsDocument = { ...sessionsDoc, sessions: [...kept, agent] };
			// The selection follows the agent onto its new record, as it would stay on it.
			if (replaces && sessionsDoc.activeSessionId === replaces) next.activeSessionId = agent.id;
			return {
				ok: true,
				plan: {
					value: { agentId: agent.id },
					sessions: next,
					...(removal ? { before: removal.before, after: removal.after } : {}),
					events: [
						...(replaces ? [{ type: 'agent.removed' as const, agentId: replaces }] : []),
						{ type: 'agent.added', agent: project(agent) },
					],
				},
			};
		});
	}

	function updateAgent(
		agentId: string,
		patch: AgentPatch
	): Promise<ClientResult<AgentUpdateReceipt>> {
		const method: ClientMethod = 'agents.update';
		return run(method, async () => {
			const before = findAgent(agentId);
			if (!before) return noAgent(method, agentId);

			// Every check that needs no state runs before any change: one transaction (RT12).
			if (
				patch.provider !== undefined &&
				(patch.provider === 'terminal' || !isValidAgentId(patch.provider))
			) {
				return failure(method, 'invalid', `Unknown provider "${patch.provider}".`);
			}
			let name: string | undefined;
			if (patch.name !== undefined) {
				const checkedName = checkAgentName(patch.name);
				if (!checkedName.ok) return failure(method, checkedName.code, checkedName.message);
				const taken = validateAgentRename(checkedName.value, agentId, agents());
				if (!taken.valid) return failure(method, 'invalid', taken.error ?? 'That name is taken.');
				name = checkedName.value;
			}
			if (patch.cwd !== undefined && !patch.cwd.trim()) {
				return failure(method, 'invalid', 'The working directory cannot be empty.');
			}
			if (patch.autoRunFolderPath !== undefined && !patch.autoRunFolderPath.trim()) {
				return failure(method, 'invalid', 'The Auto Run folder cannot be empty.');
			}
			if (patch.groupId && !groups().some((group) => group.id === patch.groupId)) {
				return noGroup(method, patch.groupId);
			}

			const busy = processes.isBusy(agentId);
			const applied: AgentPatchField[] = [];
			let notices: string[] | undefined;
			let next: AgentRecord = before;

			if (patch.cwd !== undefined) {
				// A spawned process keeps the directory it launched with.
				const blocker = workingDirectoryChangeBlocker({ state: busy ? 'busy' : undefined });
				if (blocker) return failure(method, 'rejected', blocker);
				const remote = sshRecordOf(before.sessionSshRemoteConfig)?.enabled === true;
				const unusable = remote ? null : checkCwd(patch.cwd.trim());
				if (unusable) return failure(method, 'invalid', unusable);
				next = relocateAgentPaths(next, patch.cwd);
				applied.push('cwd');
			}

			if (patch.ssh !== undefined) {
				if (busy) {
					return failure(
						method,
						'rejected',
						'Agent process is running; stop it before changing SSH config.'
					);
				}
				next = {
					...next,
					sessionSshRemoteConfig: mergeSshPatch(
						sshRecordOf(next.sessionSshRemoteConfig),
						patch.ssh
					),
				};
				applied.push('ssh');
			}

			// The provider swap runs before the config fields, so a model or path in the
			// same update lands on the new provider's slot. A turn in flight finishes
			// under the provider that started it, so a busy agent may switch.
			if (patch.provider !== undefined && patch.provider !== next.toolType) {
				const switched = switchAgentRecordProvider(next, patch.provider);
				next = switched.agent;
				if (switched.notices.length > 0) notices = switched.notices;
				applied.push('provider');
			}

			const config = buildAgentConfigPatch(patch);
			if (config.fields.length > 0) {
				const result = applyAgentConfigPatch(next, config.patch);
				if (!result.ok) return failure(method, result.code, result.message);
				next = result.value;
				applied.push(...config.fields);
			}

			if (name !== undefined) {
				next = { ...next, name };
				applied.push('name');
			}

			const changed = new Map<string, AgentRecord>();
			if (patch.groupId !== undefined) {
				for (const id of agentsMovingWithParent(agents(), agentId)) {
					const member = id === agentId ? next : findAgent(id);
					if (!member) continue;
					const moved = { ...member };
					if (patch.groupId) moved.groupId = patch.groupId;
					else delete moved.groupId;
					if (id === agentId) next = moved;
					else changed.set(id, moved);
				}
				applied.push('groupId');
			}

			if (patch.autoRunFolderPath !== undefined) {
				if (sshRecordOf(next.sessionSshRemoteConfig)?.enabled) {
					return failure(
						method,
						'unsupported',
						'Changing the Auto Run folder of an SSH agent needs the desktop.'
					);
				}
				const root = next.projectRoot || next.cwd || '';
				const requested = patch.autoRunFolderPath.trim();
				const folder = path.isAbsolute(requested) ? requested : path.resolve(root, requested);
				const listing = listAutoRunDocuments(folder);
				if (listing.status !== 'ok') {
					return failure(
						method,
						'invalid',
						listing.status === 'missing'
							? `The Auto Run folder does not exist: ${folder}`
							: `The Auto Run folder cannot be read: ${listing.reason}`
					);
				}
				const { autoRunSelectedFile: _selected, autoRunContent: _content, ...rest } = next;
				next = {
					...rest,
					autoRunFolderPath: folder,
					...(listing.documents[0] ? { autoRunSelectedFile: listing.documents[0].name } : {}),
					// The cached document belonged to the old folder: the desktop reloads it.
					autoRunContentVersion:
						(typeof next.autoRunContentVersion === 'number' ? next.autoRunContentVersion : 0) + 1,
				} as AgentRecord;
				applied.push('autoRunFolderPath');
			}

			const receipt: AgentUpdateReceipt = { applied, ...(notices ? { notices } : {}) };
			if (applied.length === 0) {
				return { ok: true, plan: { value: receipt, events: [] } };
			}

			changed.set(agentId, next);
			const events = updateEvents(before, next);
			for (const [id, member] of changed) {
				if (id !== agentId) {
					const original = findAgent(id);
					if (original) events.push(...updateEvents(original, member));
				}
			}
			return {
				ok: true,
				plan: { value: receipt, sessions: withAgents(changed), events },
			};
		});
	}

	function renameAgent(agentId: string, name: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'agents.rename';
		return run(method, () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			const checked = checkAgentName(name);
			if (!checked.ok) return failure(method, checked.code, checked.message);
			const taken = validateAgentRename(checked.value, agentId, agents());
			if (!taken.valid) return failure(method, 'invalid', taken.error ?? 'That name is taken.');
			if (agent.name === checked.value) return { ok: true, plan: { value: undefined, events: [] } };
			const next = { ...agent, name: checked.value };
			return {
				ok: true,
				plan: {
					value: undefined,
					sessions: withAgents(new Map([[agentId, next]])),
					events: [{ type: 'agent.updated', agent: project(next) }],
				},
			};
		});
	}

	function removeAgent(agentId: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'agents.remove';
		return run(method, () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			const entries = Array.isArray(sessionsDoc.sessions) ? sessionsDoc.sessions : [];
			const survivors = entries.filter((entry) => !(isAgentEntry(entry) && entry.id === agentId));
			const active = activeAgentAfterRemoval(
				survivors.filter(isAgentEntry),
				agentId,
				sessionsDoc.activeSessionId
			);
			const next: SessionsDocument = { ...sessionsDoc, sessions: survivors };
			if (active !== undefined) next.activeSessionId = active;
			return {
				ok: true,
				plan: {
					value: undefined,
					sessions: next,
					...removalSteps(agentId),
					events: [{ type: 'agent.removed', agentId }],
				},
			};
		});
	}

	/** What removing an agent does besides dropping its record: one rule for a remove and a replace. */
	function removalSteps(agentId: string) {
		return {
			// Every process of the agent, every tab's, not only the legacy `-ai` id (G6).
			before: () => processes.stopAgent(agentId),
			// Its playbooks and closed-tab archive; History and the working directory stay (AG-5).
			after: () => removeAgentFiles(paths, agentId),
		};
	}

	// -----------------------------------------------------------------------
	// Groups
	// -----------------------------------------------------------------------

	function createGroup(input: GroupCreateInput): Promise<ClientResult<{ groupId: string }>> {
		const method: ClientMethod = 'groups.create';
		return run(method, () => {
			const built = buildGroupRecord(input, groups(), ctx);
			if (!built.ok) return failure(method, built.code, built.message);
			const next = [...groups(), built.value];
			return {
				ok: true,
				plan: {
					value: { groupId: built.value.id },
					groups: withGroups(next),
					events: [{ type: 'groups.changed', groups: next }],
				},
			};
		});
	}

	function renameGroup(groupId: string, name: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'groups.rename';
		return run(method, () => {
			if (!groups().some((group) => group.id === groupId)) return noGroup(method, groupId);
			const normalized = normalizeGroupName(name);
			if (!normalized) return failure(method, 'invalid', 'The group needs a name.');
			const next = groups().map((group) =>
				group.id === groupId ? { ...group, name: normalized } : group
			);
			return {
				ok: true,
				plan: {
					value: undefined,
					groups: withGroups(next),
					events: [{ type: 'groups.changed', groups: next }],
				},
			};
		});
	}

	/** Members become ungrouped and child groups move up a level. No agent is deleted (GR-1). */
	function removeGroup(groupId: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'groups.remove';
		return run(method, () => {
			if (!groups().some((group) => group.id === groupId)) return noGroup(method, groupId);
			const members = agents().filter((agent) => agent.groupId === groupId);
			const ungrouped = new Map<string, AgentRecord>();
			for (const member of members) {
				const { groupId: _gone, ...rest } = member;
				ungrouped.set(member.id, rest as AgentRecord);
			}
			const next = groupsWithout(groups(), groupId);
			return {
				ok: true,
				plan: {
					value: undefined,
					// Members first: if the groups write then fails, nothing is lost, the group is just empty.
					...(ungrouped.size > 0 ? { sessions: withAgents(ungrouped) } : {}),
					groups: withGroups(next),
					events: [
						...[...ungrouped.values()].map(
							(agent): MaestroEvent => ({ type: 'agent.updated', agent: project(agent) })
						),
						{ type: 'groups.changed', groups: next },
					],
				},
			};
		});
	}

	/** `null` is ungrouped. Worktree children follow their parent. */
	function moveAgentToGroup(agentId: string, groupId: string | null): Promise<ClientResult<void>> {
		const method: ClientMethod = 'groups.moveAgent';
		return run(method, () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			if (groupId && !groups().some((group) => group.id === groupId))
				return noGroup(method, groupId);

			const moved = new Map<string, AgentRecord>();
			for (const id of agentsMovingWithParent(agents(), agentId)) {
				const member = findAgent(id);
				if (!member || (member.groupId ?? null) === groupId) continue;
				const next = { ...member };
				if (groupId) next.groupId = groupId;
				else delete next.groupId;
				moved.set(id, next);
			}
			if (moved.size === 0) return { ok: true, plan: { value: undefined, events: [] } };
			return {
				ok: true,
				plan: {
					value: undefined,
					sessions: withAgents(moved),
					events: [...moved.values()].map(
						(next): MaestroEvent => ({ type: 'agent.updated', agent: project(next) })
					),
				},
			};
		});
	}

	// -----------------------------------------------------------------------
	// Tabs
	// -----------------------------------------------------------------------

	/** One tab-level change on one agent: find both, apply `change`, emit `tab.updated` then `agent.updated`. */
	function changeTab(
		method: ClientMethod,
		agentId: string,
		tabId: string,
		change: (tab: AITabRecord) => RuleResult<AITabRecord>
	): Promise<ClientResult<void>> {
		return run(method, () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			const tab = visibleTab(agent, tabId);
			if (!tab) return noTab(method, tabId);
			const result = change(tab);
			if (!result.ok) return failure(method, result.code, result.message);
			const changed = result.value;
			if (changed === tab || valuesEqual(changed, tab)) {
				return { ok: true, plan: { value: undefined, events: [] } };
			}
			const next: AgentRecord = {
				...agent,
				aiTabs: (agent.aiTabs ?? []).map((entry) => (entry.id === tabId ? changed : entry)),
			};
			return {
				ok: true,
				plan: {
					value: undefined,
					sessions: withAgents(new Map([[agentId, next]])),
					events: updateEvents(agent, next),
				},
			};
		});
	}

	function createTab(
		agentId: string,
		requestedId?: string
	): Promise<ClientResult<{ tabId: string }>> {
		const method: ClientMethod = 'tabs.create';
		return run(method, async () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			const requested = readRequestedTabId(requestedId);
			// A client draws the tab under a fresh id before it asks (R15), so a tab already under
			// that id is the one this same request made (its answer was lost): answer it, make no
			// second one (R25).
			if (requested && (agent.aiTabs ?? []).some((existing) => existing.id === requested)) {
				return { ok: true, plan: { value: { tabId: requested }, events: [] } };
			}
			const { agent: next, tab } = addTabRecord(agent, ctx, await readTabDefaults(), requested);
			return {
				ok: true,
				plan: {
					value: { tabId: tab.id },
					sessions: withAgents(new Map([[agentId, next]])),
					events: [
						{ type: 'tab.added', agentId, tab: projectTab(tab) },
						{ type: 'agent.updated', agent: project(next) },
					],
				},
			};
		});
	}

	const renameTab = (agentId: string, tabId: string, name: string) =>
		changeTab('tabs.rename', agentId, tabId, (tab) => ({
			ok: true,
			value: renameTabRecord(tab, name),
		}));

	const starTab = (agentId: string, tabId: string, starred: boolean) =>
		changeTab('tabs.star', agentId, tabId, (tab) => applyTabPatch(tab, { starred }));

	const updateTab = (agentId: string, tabId: string, patch: TabPatch) => {
		const record = buildTabConfigPatch(patch);
		return changeTab('tabs.update', agentId, tabId, (tab) =>
			Object.keys(record).length === 0 ? { ok: true, value: tab } : applyTabPatch(tab, record)
		);
	};

	/**
	 * Rewrite one tab, hidden consult tabs included, and say so: `tab.updated` (for a tab a person
	 * can see) then `agent.updated`. These are internal writes that report under the tab update
	 * they amount to. Not `updateEvents`: it compares the old and new tab deeply, and a transcript
	 * is the one field that is large and known to have changed.
	 */
	function rewriteTab(
		agentId: string,
		tabId: string,
		rewrite: (tab: AITabRecord, agent: AgentRecord) => AITabRecord,
		guard?: TabWriteGuard
	): Promise<ClientResult<void>> {
		const method: ClientMethod = 'tabs.update';
		return run(
			method,
			() => {
				const agent = findAgent(agentId);
				if (!agent) return noAgent(method, agentId);
				const tab = agent.aiTabs?.find((candidate) => candidate.id === tabId);
				if (!tab) return noTab(method, tabId);
				const changed = rewrite(tab, agent);
				if (changed === tab) return { ok: true, plan: { value: undefined, events: [] } };
				const next: AgentRecord = {
					...agent,
					aiTabs: (agent.aiTabs ?? []).map((entry) => (entry.id === tabId ? changed : entry)),
				};
				const events: MaestroEvent[] = visibleTab(agent, tabId)
					? [{ type: 'tab.updated', agentId, tab: projectTab(changed) }]
					: [];
				events.push({ type: 'agent.updated', agent: project(next) });
				return {
					ok: true,
					plan: { value: undefined, sessions: withAgents(new Map([[agentId, next]])), events },
				};
			},
			guard
		);
	}

	const appendTranscript = (
		agentId: string,
		tabId: string,
		entries: readonly LogEntryRecord[],
		guard?: TabWriteGuard
	) =>
		rewriteTab(
			agentId,
			tabId,
			(tab) =>
				entries.length === 0
					? tab
					: { ...tab, logs: [...(Array.isArray(tab.logs) ? tab.logs : []), ...entries] },
			guard
		);

	const replaceTranscriptEntry = (
		agentId: string,
		tabId: string,
		entry: LogEntryRecord,
		guard?: TabWriteGuard
	) =>
		rewriteTab(
			agentId,
			tabId,
			(tab) => {
				const logs = Array.isArray(tab.logs) ? tab.logs : [];
				const at = logs.findIndex(
					(existing) =>
						!!existing &&
						typeof existing === 'object' &&
						(existing as { id?: unknown }).id === entry.id
				);
				return {
					...tab,
					logs:
						at === -1 ? [...logs, entry] : logs.map((existing, i) => (i === at ? entry : existing)),
				};
			},
			guard
		);

	const stampTurnEnded = (
		agentId: string,
		tabId: string,
		entryId: string,
		endedAt: number,
		guard?: TabWriteGuard
	) =>
		rewriteTab(
			agentId,
			tabId,
			(tab) => {
				const logs = Array.isArray(tab.logs) ? (tab.logs as LogEntryRecord[]) : [];
				const at = logs.findIndex((existing) => existing?.id === entryId);
				if (at === -1) return tab;
				const stamped = markTurnEnded([logs[at]], 0, endedAt)[0];
				return { ...tab, logs: logs.map((existing, i) => (i === at ? stamped : existing)) };
			},
			guard
		);

	const stampSteerState = (
		agentId: string,
		tabId: string,
		entryId: string,
		state: SteerBubbleState,
		guard?: TabWriteGuard
	) =>
		rewriteTab(
			agentId,
			tabId,
			(tab) => {
				const logs = Array.isArray(tab.logs) ? (tab.logs as LogEntryRecord[]) : [];
				const at = logs.findIndex((existing) => existing?.id === entryId);
				if (at === -1 || logs[at].steered !== true || logs[at].steerState === state) return tab;
				const stamped = { ...logs[at], steerState: state };
				return { ...tab, logs: logs.map((existing, i) => (i === at ? stamped : existing)) };
			},
			guard
		);

	const beginTurn = (agentId: string, tabId: string, begin: TurnBegin, guard?: TabWriteGuard) =>
		rewriteTab(agentId, tabId, (tab) => beginTurnRecord(tab, begin), guard);

	const recordSession = (
		agentId: string,
		tabId: string,
		provider: string,
		update: TabSessionUpdate,
		guard?: TabWriteGuard
	) =>
		rewriteTab(
			agentId,
			tabId,
			(tab, agent) => recordTabSession(tab, agent, provider, update),
			guard
		);

	function openConsultTab(
		agentId: string,
		open: ConsultTabOpen
	): Promise<ClientResult<{ tabId: string; resumeAgentSessionId?: string }>> {
		const method: ClientMethod = 'tabs.create';
		return run(method, async () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			const opened = openConsultTabRecord(agent, open, ctx, await readTabDefaults());
			const value = {
				tabId: opened.tab.id,
				...(opened.resumeAgentSessionId
					? { resumeAgentSessionId: opened.resumeAgentSessionId }
					: {}),
			};
			// No `tab.added` or `tab.updated`: the tab is hidden, and a client's view of the agent does
			// not change. `agent.updated` keeps a mirror's copy of the record current.
			return {
				ok: true,
				plan: {
					value,
					sessions: withAgents(new Map([[agentId, opened.agent]])),
					events: [{ type: 'agent.updated', agent: project(opened.agent) }],
				},
			};
		});
	}

	const recordConsultAnswer = (agentId: string, tabId: string, answer: ConsultAnswerRecord) =>
		rewriteTab(agentId, tabId, (tab, agent) => recordConsultAnswerRecord(tab, agent, answer));

	/**
	 * Close a tab into the closed-tab archive (RT6), never deleting its transcript.
	 * The archive is written first: a failure between the two writes leaves the tab
	 * open and also archived. A tab with a turn running is refused until it stops,
	 * since closing it would orphan a process whose output nothing could record.
	 */
	function closeTab(agentId: string, tabId: string): Promise<ClientResult<void>> {
		const method: ClientMethod = 'tabs.close';
		return run(method, async () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			if (!visibleTab(agent, tabId)) return noTab(method, tabId);
			if (processes.isBusy(agentId, tabId)) {
				return failure(
					method,
					'rejected',
					'The tab has a turn running. Stop it before closing the tab.'
				);
			}
			const outcome = closeTabRecord(agent, tabId, ctx, await readTabDefaults());
			if (!outcome) return noTab(method, tabId);
			const events: MaestroEvent[] = [{ type: 'tab.removed', agentId, tabId }];
			if (outcome.freshTab) {
				events.push({ type: 'tab.added', agentId, tab: projectTab(outcome.freshTab) });
			}
			events.push({ type: 'agent.updated', agent: project(outcome.agent) });
			return {
				ok: true,
				plan: {
					value: undefined,
					before: () => archiveClosedTab(paths.syncDir, agentId, outcome.closed),
					sessions: withAgents(new Map([[agentId, outcome.agent]])),
					events,
				},
			};
		});
	}

	async function listClosedTabs(agentId: string): Promise<ClientResult<ClosedTabSummary[]>> {
		if (!findAgent(agentId)) return noAgent('tabs.closed', agentId);
		const archive = await readClosedTabs(closedTabsFile(paths.syncDir, agentId));
		return {
			ok: true,
			value: archive.map((entry, index) => ({
				index,
				type: 'ai' as const,
				label: getTabDisplayName(entry.tab),
				tabId: entry.tab.id,
				closedAt: entry.closedAt,
				...(entry.tab.agentSessionId ? { agentSessionId: entry.tab.agentSessionId } : {}),
				...(entry.tab.nativeSessionBinding?.state === 'bound'
					? { nativeSessionBinding: entry.tab.nativeSessionBinding }
					: {}),
			})),
		};
	}

	/**
	 * Reopen an archived tab: the archive loses the entry only once the tab is back in the record
	 * (`after`, so a failed write leaves it archived, never lost), and a conversation
	 * that already has a tab is answered with that tab, its entry dropped, as the desktop does.
	 */
	function reopenClosedTab(
		agentId: string,
		target: ClosedTabTarget
	): Promise<ClientResult<{ tabId: string; wasDuplicate?: boolean }>> {
		const method: ClientMethod = 'tabs.reopen';
		return run(method, async () => {
			const agent = findAgent(agentId);
			if (!agent) return noAgent(method, agentId);
			if (target.historyEntryId !== undefined) return restoreHistoryTab(agent, target);
			const taken = await takeClosedTab(paths.syncDir, agentId, (archive) =>
				target.tabId
					? archive.findIndex((entry) => entry.tab.id === target.tabId)
					: (target.index ?? 0)
			);
			if (!taken) {
				return failure(method, 'not-found', 'There is no closed tab to reopen.');
			}
			const expected = target.expectedNativeSessionBinding;
			if (
				expected &&
				(expected.state !== 'bound' ||
					!target.tabId ||
					agent.toolType !== expected.provider ||
					(taken.closed.toolType !== undefined && taken.closed.toolType !== expected.provider) ||
					taken.closed.tab.agentSessionId !== expected.nativeSessionId ||
					!matchesNativeSessionBinding(taken.closed.tab.nativeSessionBinding, expected))
			) {
				return failure(
					method,
					'rejected',
					'The retained conversation no longer matches its History entry.'
				);
			}
			const outcome = reopenTabRecord(agent, taken.closed, ctx);
			const value = {
				tabId: outcome.tabId,
				...(outcome.wasDuplicate ? { wasDuplicate: true } : {}),
			};
			if (outcome.wasDuplicate) {
				// No record changes, so `before` carries the archive write: it is fenced like any write.
				return { ok: true, plan: { value, before: taken.commit, events: [] } };
			}
			const tab = outcome.agent.aiTabs?.find((candidate) => candidate.id === outcome.tabId);
			return {
				ok: true,
				plan: {
					value,
					// Fenced too: a process that lost the directory after its write must not take an
					// entry a newer writer archived under the same tab id.
					after: async () => {
						guardWrite();
						await taken.commit();
					},
					sessions: withAgents(new Map([[agentId, outcome.agent]])),
					events: [
						...(tab ? [{ type: 'tab.added' as const, agentId, tab: projectTab(tab) }] : []),
						{ type: 'agent.updated', agent: project(outcome.agent) },
					],
				},
			};
		});
	}

	async function restoreHistoryTab(
		agent: AgentRecord,
		target: ClosedTabTarget
	): Promise<Planned<{ tabId: string; wasDuplicate?: boolean }>> {
		const method: ClientMethod = 'tabs.reopen';
		const binding = target.expectedNativeSessionBinding;
		if (
			binding?.state !== 'bound' ||
			agent.toolType !== binding.provider ||
			readLiftedTo(agent.liftedTo) ||
			target.tabId !== undefined ||
			target.index !== undefined
		) {
			return failure(
				method,
				'rejected',
				'The History conversation does not belong to this host agent and provider.'
			);
		}
		if (
			!options.readNativeHistory ||
			binding.provider !== 'grok' ||
			binding.host.kind !== 'local'
		) {
			return failure(
				method,
				'unsupported',
				'This host cannot verify native History ownership for this provider or execution target.'
			);
		}
		const ownEntry = () => {
			const own = readHistory(paths, agent.id, { limit: Number.MAX_SAFE_INTEGER });
			return own.status === 'ok'
				? ownedHistoryConversation(own.entries, agent.id, target)
				: undefined;
		};
		const entry = ownEntry();
		if (!entry) {
			return failure(
				method,
				'rejected',
				'The host has no matching History record for this agent and native conversation.'
			);
		}
		const defaults = await readTabDefaults();
		const logs = await options.readNativeHistory(agent, binding);
		if (!logs?.length) {
			return failure(
				method,
				'rejected',
				'The host could not verify a displayable native History transcript in the agent’s selected account and directory.'
			);
		}
		if (!ownEntry()) {
			return failure(
				method,
				'rejected',
				'The matching History record changed during the native transcript read.'
			);
		}
		const existing = visibleAiTabsOf(agent).find(
			(tab) =>
				tab.agentSessionId === binding.nativeSessionId &&
				matchesNativeSessionBinding(tab.nativeSessionBinding, binding)
		);
		if (existing)
			return { ok: true, plan: { value: { tabId: existing.id, wasDuplicate: true }, events: [] } };

		const { agent: next, tab } = addTabRecord(agent, ctx, defaults);
		tab.agentSessionId = binding.nativeSessionId;
		tab.nativeSessionBinding = structuredClone(binding);
		tab.name =
			entry.sessionName && entry.sessionName !== formatSessionId(binding.nativeSessionId)
				? entry.sessionName
				: null;
		tab.logs = logs;
		return {
			ok: true,
			plan: {
				value: { tabId: tab.id },
				sessions: withAgents(new Map([[agent.id, next]])),
				events: [
					{ type: 'tab.added', agentId: agent.id, tab: projectTab(tab) },
					{ type: 'agent.updated', agent: project(next) },
				],
			},
		};
	}

	return {
		load,
		listClosedTabs,
		reopenClosedTab,
		listAgents: () => agents().map(project),
		getAgent: (agentId) => {
			const agent = findAgent(agentId);
			return agent ? project(agent) : undefined;
		},
		listGroups: () => groups(),
		listTabs: (agentId) => {
			const agent = findAgent(agentId);
			return agent ? visibleAiTabsOf(agent).map(projectTab) : undefined;
		},
		getTab: (agentId, tabId) => {
			const agent = findAgent(agentId);
			return agent?.aiTabs?.find((tab) => tab.id === tabId);
		},
		captureTabIncarnation,
		withTabWriteGuard: (guard, write) =>
			run(
				'tabs.update',
				async () => ({
					ok: true,
					plan: { value: await write(), events: [] },
				}),
				guard
			),
		fence: (reason) => {
			fencedReason ??= reason;
		},
		writeRefusal: () => {
			try {
				guardWrite();
				return undefined;
			} catch (error) {
				if (error instanceof FencedError) return error.reason;
				throw error;
			}
		},
		drain: async () => {
			await chain;
		},
		createAgent,
		importAgent,
		updateAgent,
		renameAgent,
		removeAgent,
		createGroup,
		renameGroup,
		removeGroup,
		moveAgentToGroup,
		createTab,
		renameTab,
		closeTab,
		starTab,
		updateTab,
		appendTranscript,
		replaceTranscriptEntry,
		stampTurnEnded,
		stampSteerState,
		beginTurn,
		recordTabSession: recordSession,
		openConsultTab,
		recordConsultAnswer,
	};
}
