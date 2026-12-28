/**
 * The in-process `MaestroClient`: the agent, group, tab, and settings parts of
 * the client contract answered by the runtime itself instead of a desktop.
 *
 * It is a thin shell. Every state change is a repository command (so a command
 * written here and one written by the desktop's rules cannot differ), every read
 * is served from the repository's memory or a fresh read of a store file, and
 * every event comes from the one bus both client implementations share (RT15).
 *
 * Turns are answered by the runtime's turn service (`./turns`), Auto Run by its run service
 * (`./autorun`), group chats by the library's group chat engine (`./group-chats`), and consults by
 * the consult service (`./consults`). What a host cannot do answers `unsupported`: a value, not a
 * throw, so a TUI written against the contract degrades the same way it does against an older
 * desktop.
 *
 * Design: `Plans/maestro-tui-runtime.md` section 8.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import type { AgentRepository } from '../agents/repository';
import type { EventBus } from '../client/event-bus';
import type {
	AgentImportInput,
	AgentImportReceipt,
	AutoRunApi,
	ClientMethod,
	ClientResult,
	ConnectionState,
	ConsultsApi,
	HistoryApi,
	GroupChatsApi,
	HostInfo,
	MaestroClient,
	ProviderInfo,
	SettingsChange,
	TranscriptOptions,
	TurnsApi,
	Unsubscribe,
} from '../client/types';
import { HOST_CAPABILITIES } from '../client/types';
import { isAgentRunAskerKey } from '../client/agent-run';
import type { SshRemoteConfig } from '../../types';
import { parseWireAskerKey, remoteAskerConsultKey } from '../../crossAgentTypes';
import { isTranscriptParked, PARKED_TRANSCRIPT_UNREADABLE } from '../../parkedTranscript';
import type { MaestroPaths } from '../paths/resolve';
import { readStoreDocument } from '../store/io';
import type { StoreReadResult } from '../store/read-stores';
import { fail, ok } from './result';
import type { RuntimeMessageDelete } from './message-delete';
import type { RuntimeShellCommand } from './shell-commands';
import { withInlineEntryImages } from '../launch/image-refs';
import { sliceTranscript, transcriptOf, type LogEntryRecord } from '../store/transcript';

/** Where the runtime is in its life, which decides what a call may do. */
export type RuntimePhase =
	/** Serving: reads and commands work. */
	| 'open'
	/** Another process took over the data directory: reads still work, commands answer `host-lost`. */
	| 'fenced'
	/** `close()` ran: everything answers `host-unavailable`. */
	| 'closed';

export interface RuntimeClientDeps {
	paths: MaestroPaths;
	repository: AgentRepository;
	bus: EventBus;
	host: HostInfo;
	phase(): RuntimePhase;
	/** Why the runtime was fenced, for the answer to a call made after it. */
	fencedReason(): string;
	/** Flush, stop what the runtime started, release the lock. Safe to call twice. */
	shutdown(): Promise<void>;
	listProviders(): Promise<ProviderInfo[]>;
	/** Send, interrupt, queue, and the per-tab event stream. */
	turns: TurnsApi;
	/** Launch, stop, resume, skip, and abort a spec-driven or goal-driven run. */
	autoRun: AutoRunApi;
	/** Create, read, send into, stop, rename, and delete group chats. */
	groupChats: GroupChatsApi;
	/** Ask another agent. `cancelForSource` is how Stop on the asker reaches the consults it started. */
	consults: {
		api: ConsultsApi;
		cancelForSource(agentId: string): number;
		/** Stop on an asker on another machine, including what waits in this host's queue. */
		cancelForRemoteAsker(sourceSessionId: string): number;
		/** Stop the agent run an asker key names. */
		cancelAgentRun(askerKey: string): number;
	};
	/** An agent's History, with the shared History of its project. */
	history: HistoryApi;
	/** A message's Delete: the turn leaves the provider session, then the tab. */
	deleteMessage: RuntimeMessageDelete;
	/** Command mode (`!`) of a tab: run, read, or stop a shell command here. */
	shellCommand: RuntimeShellCommand;
}

interface SettingsFileFingerprint {
	mtimeMs: number;
	size: number;
	ctimeMs: number;
	ino: number;
}

interface SettingsCacheEntry {
	fingerprint: SettingsFileFingerprint;
	data: Record<string, unknown>;
}

const MAX_SETTINGS_CACHE_ENTRIES = 32;
const settingsDocumentCache = new Map<string, SettingsCacheEntry>();

function fingerprintsMatch(a: SettingsFileFingerprint, b: SettingsFileFingerprint): boolean {
	if (a.mtimeMs !== b.mtimeMs || a.size !== b.size || a.ctimeMs !== b.ctimeMs) {
		return false;
	}
	if ((a.ino !== 0 || b.ino !== 0) && a.ino !== b.ino) {
		return false;
	}
	return true;
}

function cloneSettingValue<T>(value: T): T {
	if (value === null || typeof value !== 'object') {
		return value;
	}
	return structuredClone(value);
}

/** Clear cached settings documents (intended for tests). */
export function clearSettingsDocumentCache(): void {
	settingsDocumentCache.clear();
}

async function readCachedSettingsDocument(
	settingsFile: string
): Promise<StoreReadResult<Record<string, unknown>>> {
	const resolvedPath = path.resolve(settingsFile);
	let fingerprint: SettingsFileFingerprint | null = null;
	try {
		const stats = await fs.stat(resolvedPath);
		fingerprint = {
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			ctimeMs: stats.ctimeMs,
			ino: stats.ino,
		};
		const cached = settingsDocumentCache.get(resolvedPath);
		if (cached && fingerprintsMatch(cached.fingerprint, fingerprint)) {
			return { status: 'ok', file: settingsFile, data: cached.data };
		}
	} catch {
		settingsDocumentCache.delete(resolvedPath);
	}

	const read = await readStoreDocument<Record<string, unknown>>(settingsFile);
	if (read.status === 'ok' && fingerprint !== null) {
		if (
			!settingsDocumentCache.has(resolvedPath) &&
			settingsDocumentCache.size >= MAX_SETTINGS_CACHE_ENTRIES
		) {
			const oldestKey = settingsDocumentCache.keys().next().value;
			if (oldestKey !== undefined) {
				settingsDocumentCache.delete(oldestKey);
			}
		}
		settingsDocumentCache.set(resolvedPath, {
			fingerprint,
			data: read.data,
		});
	} else {
		settingsDocumentCache.delete(resolvedPath);
	}
	return read;
}

export function createRuntimeClient(deps: RuntimeClientDeps): MaestroClient {
	const { repository, bus, host, paths } = deps;
	let announced = false;

	/** A closed runtime answers nothing. `strict` also refuses a fenced one (connect). */
	const gate = (method: ClientMethod, strict = false): ClientResult<never> | undefined => {
		const phase = deps.phase();
		if (phase === 'closed') return fail(method, 'host-unavailable', 'The runtime was closed.');
		if (phase === 'fenced' && strict) return fail(method, 'host-lost', deps.fencedReason());
		return undefined;
	};

	/** A call that reads or commands: refused only once the runtime is closed. */
	function guarded<T>(
		method: ClientMethod,
		call: () => Promise<ClientResult<T>> | ClientResult<T>
	): Promise<ClientResult<T>> {
		return Promise.resolve(gate(method) ?? call());
	}

	const unsupported = <T>(method: ClientMethod, what: string): Promise<ClientResult<T>> =>
		Promise.resolve(
			gate(method) ?? fail<T>(method, 'unsupported', `${what} needs a later phase of the runtime.`)
		);

	function connect(method: ClientMethod): Promise<ClientResult<HostInfo>> {
		return Promise.resolve(
			gate(method, true) ??
				(() => {
					if (!announced) {
						announced = true;
						bus.emit({ type: 'host.connected', host, resumed: false });
						bus.emit({
							type: 'snapshot',
							agents: repository.listAgents(),
							groups: repository.listGroups(),
						});
					}
					return ok(host);
				})()
		);
	}

	async function settingsDocument(
		method: ClientMethod
	): Promise<ClientResult<Record<string, unknown>>> {
		const read = await readCachedSettingsDocument(paths.settingsFile);
		if (read.status === 'ok') return ok(read.data);
		if (read.status === 'missing') return ok({});
		return fail(method, 'failed', `The settings file could not be read: ${read.reason}`);
	}

	/**
	 * Store the agent, then hand its queued messages to the turn service in order: the queue is the
	 * turn service's to hold, and it answers once the message is on disk or running. The first starts as soon as the agent is free,
	 * the rest wait behind it. A message the service refuses is reported, never retried: the agent
	 * is already here.
	 */
	async function importAgent(input: AgentImportInput): Promise<ClientResult<AgentImportReceipt>> {
		const imported = await repository.importAgent(input);
		if (!imported.ok) return imported;
		const { agentId } = imported.value;
		let queued = 0;
		const notices: string[] = [];
		const refusedQueue: number[] = [];
		for (const [place, item] of (input.queue ?? []).entries()) {
			const sent = await deps.turns.send(agentId, item.tabId, {
				text: item.text,
				...(item.images && item.images.length > 0 ? { images: item.images } : {}),
				// Held where it came from: it waits paused here too (R50).
				...(item.held === true ? { held: true } : {}),
				// The settings it was queued with, not the tab's (R55).
				...(item.overrides ? { overrides: item.overrides } : {}),
				...(item.originHost ? { originHost: item.originHost } : {}),
			});
			if (sent.ok) queued += 1;
			else {
				refusedQueue.push(place);
				notices.push(
					`A queued message for tab ${item.tabId} was not queued: ${sent.error.message}`
				);
			}
		}
		return ok({
			agentId,
			queued,
			...(notices.length > 0 ? { notices } : {}),
			...(refusedQueue.length > 0 ? { refusedQueue } : {}),
		});
	}

	return {
		connection: {
			discover: () => guarded('connection.discover', () => ok(host)),
			connect: () => connect('connection.connect'),
			reconnect: () => connect('connection.reconnect'),
			close: () => deps.shutdown(),
			state: (): ConnectionState => (deps.phase() === 'open' ? 'connected' : 'idle'),
			host: () => (deps.phase() === 'open' ? host : undefined),
			// The runtime is the host: it has every capability of this build.
			capabilities: () => guarded('connection.capabilities', () => ok([...HOST_CAPABILITIES])),
		},

		agents: {
			list: () => guarded('agents.list', () => ok(repository.listAgents())),
			get: (agentId) =>
				guarded('agents.get', () => {
					const agent = repository.getAgent(agentId);
					return agent ? ok(agent) : fail('agents.get', 'not-found', `No agent ${agentId}.`);
				}),
			create: (input) => guarded('agents.create', () => repository.createAgent(input)),
			import: (input) => guarded('agents.import', () => importAgent(input)),
			update: (agentId, patch) =>
				guarded('agents.update', () => repository.updateAgent(agentId, patch)),
			rename: (agentId, name) =>
				guarded('agents.rename', () => repository.renameAgent(agentId, name)),
			remove: (agentId) => guarded('agents.remove', () => repository.removeAgent(agentId)),
		},

		groups: {
			list: () => guarded('groups.list', () => ok(repository.listGroups())),
			create: (input) => guarded('groups.create', () => repository.createGroup(input)),
			rename: (groupId, name) =>
				guarded('groups.rename', () => repository.renameGroup(groupId, name)),
			remove: (groupId) => guarded('groups.remove', () => repository.removeGroup(groupId)),
			moveAgent: (agentId, groupId) =>
				guarded('groups.moveAgent', () => repository.moveAgentToGroup(agentId, groupId)),
		},

		tabs: {
			list: (agentId) =>
				guarded('tabs.list', () => {
					const tabs = repository.listTabs(agentId);
					return tabs ? ok(tabs) : fail('tabs.list', 'not-found', `No agent ${agentId}.`);
				}),
			create: (agentId, opts) =>
				guarded('tabs.create', () => repository.createTab(agentId, opts?.tabId)),
			rename: (agentId, tabId, name) =>
				guarded('tabs.rename', () => repository.renameTab(agentId, tabId, name)),
			close: (agentId, tabId) => guarded('tabs.close', () => repository.closeTab(agentId, tabId)),
			closed: (agentId) => guarded('tabs.closed', () => repository.listClosedTabs(agentId)),
			// A reopened tab is a record write, which a fenced runtime could not keep.
			reopen: (agentId, target) =>
				Promise.resolve(gate('tabs.reopen', true) ?? repository.reopenClosedTab(agentId, target)),
			star: (agentId, tabId, starred) =>
				guarded('tabs.star', () => repository.starTab(agentId, tabId, starred)),
			update: (agentId, tabId, patch) =>
				guarded('tabs.update', () => repository.updateTab(agentId, tabId, patch)),
			deleteMessage: (agentId, tabId, messageId) =>
				guarded('tabs.deleteMessage', () => deps.deleteMessage(agentId, tabId, messageId)),
			// A command a fenced runtime started could not be recorded; reading and stopping still work.
			shellCommand: (agentId, request) =>
				Promise.resolve(
					gate('tabs.shellCommand', request.action === 'run') ?? deps.shellCommand(agentId, request)
				),
			transcript: (agentId: string, tabId: string, options?: TranscriptOptions) =>
				guarded('tabs.transcript', (): ClientResult<LogEntryRecord[]> => {
					if (!repository.getAgent(agentId)) {
						return fail('tabs.transcript', 'not-found', `No agent ${agentId}.`);
					}
					const tab = repository.getTab(agentId, tabId);
					if (!tab) return fail('tabs.transcript', 'not-found', `No tab ${tabId}.`);
					if (isTranscriptParked(tab)) {
						return fail('tabs.transcript', 'failed', PARKED_TRANSCRIPT_UNREADABLE);
					}
					// A copy: the stored entries belong to the repository (R6). An entry's images are
					// refs into this machine's image store, which the reader cannot open: it gets the
					// bytes, as a lift sends them (M10).
					return ok(
						structuredClone(sliceTranscript(transcriptOf(tab), options)).map(withInlineEntryImages)
					);
				}),
		},

		turns: {
			// A fenced runtime reads but does not start work: a turn it started could not be recorded.
			send: (agentId, tabId, input) =>
				Promise.resolve(gate('turns.send', true) ?? deps.turns.send(agentId, tabId, input)),
			// Stopping and tidying the queue stay available when fenced: they only reduce what runs.
			// Stop is agent-level: it ends the turn on the tab AND every consult the agent started (B20).
			interrupt: (agentId, tabId) =>
				guarded('turns.interrupt', async () => {
					const stopped = await deps.turns.interrupt(agentId, tabId);
					const consults = deps.consults.cancelForSource(agentId);
					return stopped.ok && consults > 0 ? ok({ stopped: true }) : stopped;
				}),
			queue: {
				list: (agentId) => guarded('turns.queue.list', () => deps.turns.queue.list(agentId)),
				remove: (agentId, itemId) =>
					guarded('turns.queue.remove', () => deps.turns.queue.remove(agentId, itemId)),
				setPaused: (agentId, itemId, paused) =>
					guarded('turns.queue.setPaused', () =>
						deps.turns.queue.setPaused(agentId, itemId, paused)
					),
				merge: (agentId, itemId) =>
					guarded('turns.queue.merge', () => deps.turns.queue.merge(agentId, itemId)),
				steer: (agentId, itemId) =>
					guarded('turns.queue.steer', () => deps.turns.queue.steer(agentId, itemId)),
				edit: (agentId, itemId, edit) =>
					guarded('turns.queue.edit', () => deps.turns.queue.edit(agentId, itemId, edit)),
				move: (agentId, itemId, toIndex, tabId) =>
					guarded('turns.queue.move', () => deps.turns.queue.move(agentId, itemId, toIndex, tabId)),
				sendNow: (agentId, itemId) =>
					guarded('turns.queue.sendNow', () => deps.turns.queue.sendNow(agentId, itemId)),
			},
			subscribe: (agentId, tabId, listener): Unsubscribe =>
				deps.turns.subscribe(agentId, tabId, listener),
		},

		autoRun: {
			// A fenced runtime reads but does not start work: a run it started could not be recorded.
			launch: (agentId, input) =>
				Promise.resolve(gate('autoRun.launch', true) ?? deps.autoRun.launch(agentId, input)),
			launchGoal: (agentId, input) =>
				Promise.resolve(
					gate('autoRun.launchGoal', true) ?? deps.autoRun.launchGoal(agentId, input)
				),
			// Stopping and answering a pause only reduce what runs, so they stay available when fenced.
			stop: (agentId) => guarded('autoRun.stop', () => deps.autoRun.stop(agentId)),
			resume: (agentId) => guarded('autoRun.resume', () => deps.autoRun.resume(agentId)),
			skip: (agentId) => guarded('autoRun.skip', () => deps.autoRun.skip(agentId)),
			abort: (agentId) => guarded('autoRun.abort', () => deps.autoRun.abort(agentId)),
			// A note only steers a run already going, so it stays available when fenced too.
			steer: (agentId, input) => guarded('autoRun.steer', () => deps.autoRun.steer(agentId, input)),
		},

		groupChats: {
			list: () => guarded('groupChats.list', () => deps.groupChats.list()),
			get: (chatId) => guarded('groupChats.get', () => deps.groupChats.get(chatId)),
			// A fenced runtime reads but does not start work: a message it sent could not be recorded.
			create: (input) =>
				Promise.resolve(gate('groupChats.create', true) ?? deps.groupChats.create(input)),
			send: (chatId, message) =>
				Promise.resolve(gate('groupChats.send', true) ?? deps.groupChats.send(chatId, message)),
			// A steer types into a running turn and writes the chat's log, as a send does.
			steer: (chatId, request) =>
				Promise.resolve(gate('groupChats.steer', true) ?? deps.groupChats.steer(chatId, request)),
			// Stopping only reduces what runs, so it stays available when fenced.
			stop: (chatId) => guarded('groupChats.stop', () => deps.groupChats.stop(chatId)),
			// Reading the run is always allowed; approving sends a message, and the others write the run.
			workflow: (chatId, action, edit) =>
				Promise.resolve(
					(action === 'show' ? undefined : gate('groupChats.workflow', true)) ??
						deps.groupChats.workflow(chatId, action, edit)
				),
			rename: (chatId, name) =>
				Promise.resolve(gate('groupChats.rename', true) ?? deps.groupChats.rename(chatId, name)),
			remove: (chatId) =>
				Promise.resolve(gate('groupChats.remove', true) ?? deps.groupChats.remove(chatId)),
		},

		// A fenced runtime does not start a consult: its answer could not be recorded.
		consults: {
			ask: (input) => Promise.resolve(gate('consults.ask', true) ?? deps.consults.api.ask(input)),
			// Stop only reduces what runs, so it stays available when fenced. An asker key that is not
			// one stops nothing: it must never reach the stand-in tab other askers share.
			cancel: (input) =>
				guarded<{ canceled: number }>('consults.cancel', () => {
					const askerKey = parseWireAskerKey(input.askerKey);
					if (!askerKey) return fail('consults.cancel', 'invalid', 'The asker key is not valid.');
					if (isAgentRunAskerKey(askerKey)) {
						return ok({ canceled: deps.consults.cancelAgentRun(askerKey) });
					}
					const key = remoteAskerConsultKey(askerKey);
					return ok({ canceled: deps.consults.cancelForRemoteAsker(key.sourceSessionId) });
				}),
		},

		history: {
			list: (agentId, options) =>
				guarded('history.list', () => deps.history.list(agentId, options)),
			// A fenced runtime does not write: the data directory belongs to another process.
			remove: (agentId, entryId) =>
				Promise.resolve(gate('history.remove', true) ?? deps.history.remove(agentId, entryId)),
			update: (agentId, entryId, updates) =>
				Promise.resolve(
					gate('history.update', true) ?? deps.history.update(agentId, entryId, updates)
				),
		},

		settings: {
			get: (keys) =>
				guarded('settings.get', async () => {
					const document = await settingsDocument('settings.get');
					if (!document.ok) return document;
					const values: Record<string, unknown> = {};
					for (const key of keys) {
						if (Object.prototype.hasOwnProperty.call(document.value, key)) {
							values[key] = cloneSettingValue(document.value[key]);
						}
					}
					return ok(values);
				}),
			subscribe: (keys, listener: (change: SettingsChange) => void): Unsubscribe => {
				const wanted = new Set(keys);
				return bus.subscribe(
					(event) => {
						if (event.type !== 'settings.changed') return;
						if (event.keys === 'unknown' || event.keys.some((key) => wanted.has(key))) {
							listener({ keys: event.keys });
						}
					},
					{ types: ['settings.changed'] }
				);
			},
			sshRemotes: () =>
				guarded('settings.sshRemotes', async () => {
					const document = await settingsDocument('settings.sshRemotes');
					if (!document.ok) return document;
					const remotes = document.value.sshRemotes;
					return ok(Array.isArray(remotes) ? cloneSettingValue(remotes as SshRemoteConfig[]) : []);
				}),
		},

		providers: {
			list: (options) =>
				guarded('providers.list', async () => {
					if (options?.sshRemoteId) {
						return fail<ProviderInfo[]>(
							'providers.list',
							'unsupported',
							'Probing an SSH remote needs the desktop or a later phase of the runtime.'
						);
					}
					return ok(await deps.listProviders());
				}),
			models: () => unsupported('providers.models', 'Listing models'),
		},

		events: {
			subscribe: (listener, filter) => bus.subscribe(listener, filter),
		},
	};
}
