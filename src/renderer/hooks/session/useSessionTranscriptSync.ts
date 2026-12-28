import { useEffect } from 'react';
import { generateUUID } from '../../../shared/uuid';
import type { AITab, LogEntry, Session } from '../../types';
import { mapSessionTab, updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import { useOwnedSideEffectGate } from '../agent/internal/useOwnedSessionGate';
import { isWebDesktop } from '../../utils/runtimeContext';
import { writeCachedTabTail } from '../../services/webTranscriptCache';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { isExpectedBridgeError } from '../../../shared/bridgeError';
import {
	applySessionTranscriptPatch,
	consumeEmptyTranscriptCreation,
	type SessionTranscriptPatch,
	type SessionRuntimeSnapshot,
} from '../../../shared/sessionTranscript';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import { getRepairedUnifiedTabOrder, settleAgentStateFromTabs } from '../../utils/tabHelpers';
import { getBaseSessionId } from '../../utils/sessionIdParser';
import {
	applyWizardMirrorPatch,
	buildWizardMirrorPatch,
	isStreamingWizardPatch,
	tabMetadataOf,
} from '../../utils/wizardMirror';
import type { PendingPermissionSnapshot } from '../../../shared/pendingPermissions';
import { isAiTabHidden } from '../../utils/unifiedTabOrderUtils';
import { isTranscriptParked } from '../../../shared/parkedTranscript';
import { readTabTranscript } from '../../services/parkedTranscripts';
import {
	flushBatchedOutputNow,
	registerSessionTranscriptFlush,
} from '../../services/sessionPersistenceFlush';

const runtimeFields = [
	'state',
	'thinkingStartTime',
	'busySource',
	'statusMessage',
	'agentSessionId',
	'awaitingSessionId',
	'usageStats',
	'agentError',
	'agentErrorPaused',
	'agentErrorTabId',
	'pid',
	'currentCycleTokens',
	'currentCycleBytes',
] as const;
const rootRuntimeFields = [
	...runtimeFields,
	'browserTabs',
	'terminalTabs',
	'claudeInteractive',
] as const;
const fieldsFor = (row: Session | AITab) => ('aiTabs' in row ? rootRuntimeFields : runtimeFields);

/** Coalesce streaming transcript updates per (sessionId, tabId) before IPC. */
const TRANSCRIPT_COALESCE_MS = 150;

/** Runtime fields whose transitions flush immediately (excludes streaming counters). */
const immediateRuntimeFields = [
	'state',
	'thinkingStartTime',
	'busySource',
	'statusMessage',
	'agentSessionId',
	'awaitingSessionId',
	'agentError',
	'agentErrorPaused',
	'agentErrorTabId',
	'pid',
] as const;
const immediateRootRuntimeFields = [
	...immediateRuntimeFields,
	'browserTabs',
	'terminalTabs',
	'claudeInteractive',
] as const;

function hasImmediateRuntimeTransition(row: Session | AITab, previous: Session | AITab): boolean {
	const fields = 'aiTabs' in row ? immediateRootRuntimeFields : immediateRuntimeFields;
	const curr = row as unknown as Record<string, unknown>;
	const prev = previous as unknown as Record<string, unknown>;
	for (let i = 0; i < fields.length; i++) {
		const f = fields[i];
		if (curr[f] !== prev[f]) return true;
	}
	return false;
}

function hasUserRowChange(logs: LogEntry[], previousLogs: LogEntry[]): boolean {
	if (logs === previousLogs) return false;
	if (
		logs.length > 0 &&
		logs.length === previousLogs.length &&
		logs[logs.length - 1]?.source !== 'user' &&
		previousLogs[previousLogs.length - 1]?.source !== 'user'
	) {
		let prefixEqual = true;
		for (let i = 0; i < logs.length - 1; i++) {
			if (logs[i] !== previousLogs[i]) {
				prefixEqual = false;
				break;
			}
		}
		if (prefixEqual) return false;
	}
	if (logs.length === previousLogs.length + 1 && logs[logs.length - 1]?.source !== 'user') {
		let prefixEqual = true;
		for (let i = 0; i < previousLogs.length; i++) {
			if (logs[i] !== previousLogs[i]) {
				prefixEqual = false;
				break;
			}
		}
		if (prefixEqual) return false;
	}
	const prevUsersById = new Map<string, LogEntry>();
	for (let i = 0; i < previousLogs.length; i++) {
		const row = previousLogs[i];
		if (row.source === 'user') prevUsersById.set(row.id, row);
	}
	for (let i = 0; i < logs.length; i++) {
		const row = logs[i];
		if (row.source !== 'user') continue;
		const prev = prevUsersById.get(row.id);
		if (prev !== row) return true;
		prevUsersById.delete(row.id);
	}
	return prevUsersById.size > 0;
}

function runtimeOf(row: Session | AITab): Record<string, unknown> {
	const source = row as unknown as Record<string, unknown>;
	return Object.fromEntries(
		fieldsFor(row)
			.filter((field) => source[field] !== undefined)
			.map((field) => [field, source[field]])
	);
}

/** Apply live runtime, or a private snapshot only if its captured turn is still current. */
export function applyRuntime<T extends Session | AITab>(
	row: T,
	patch: SessionRuntimeSnapshot,
	baseline?: T
): T {
	if (
		baseline &&
		fieldsFor(row).some(
			(field) => !Object.is(Reflect.get(row, field), Reflect.get(baseline, field))
		)
	)
		return row;
	const runtime = { ...patch.runtime };
	for (const field of ['browserTabs', 'terminalTabs'] as const) {
		if (!Array.isArray(runtime[field])) continue;
		const localRows = (row as unknown as Record<string, { id: string }[]>)[field] ?? [];
		const localById = new Map(localRows.map((item) => [item.id, item]));
		runtime[field] = (runtime[field] as { id: string }[]).map((incoming) => {
			const local = localById.get(incoming.id);
			const merged = local
				? mergeSessionPersistenceChanges(incoming, local, local, true)
				: { ...incoming };
			if (field === 'terminalTabs') {
				const record = merged as Record<string, unknown>;
				const flag = (incoming as Record<string, unknown>).ptyInitialized;
				if (flag === undefined) delete record.ptyInitialized;
				else record.ptyInitialized = flag;
			}
			return merged;
		});
	}
	const result = { ...row, ...runtime };
	for (const field of patch.clearRuntimeFields ?? [])
		delete (result as unknown as Record<string, unknown>)[field];
	return result;
}

/** Process log construction belongs to the same full renderer that owns completion. */
export function useSessionTranscriptSync(whenSessionsLoaded: () => Promise<void>): void {
	const ownsTranscript = useOwnedSideEffectGate();
	useEffect(() => {
		const api = window.maestro.sessions;
		if (!api.onTranscriptSync || !api.publishTranscript) return;
		let disposed = false;
		let queue = Promise.resolve();
		let queueGeneration = useSessionStore.getState().sessionReconciliationGeneration;
		const unsubscribeSync = api.onTranscriptSync((patch) => {
			if (ownsTranscript.current?.(patch.sessionId)) return;
			const generation = useSessionStore.getState().sessionReconciliationGeneration;
			if (generation !== queueGeneration) {
				queueGeneration = generation;
				queue = Promise.resolve();
			}
			const applied = queue.then(async () => {
				if (generation !== useSessionStore.getState().sessionReconciliationGeneration) return;
				await whenSessionsLoaded();
				if (disposed || generation !== useSessionStore.getState().sessionReconciliationGeneration)
					return;
				updateSessionWith(patch.sessionId, (stored) => {
					// Only a web client mirrors a wizard: another desktop window never draws this agent.
					const session = isWebDesktop() ? applyWizardMirrorPatch(stored, patch) : stored;
					if (patch.tabId) {
						return {
							...session,
							aiTabs: mapSessionTab(session.aiTabs, patch.tabId, (tab) => {
								const logs =
									patch.orderIds.length ||
									patch.upserts.length ||
									patch.removedIds.length ||
									patch.snapshot
										? applySessionTranscriptPatch(tab.logs, patch)
										: tab.logs;
								const newOutput =
									!patch.snapshot &&
									patch.upserts.some(
										(row) =>
											row.source === 'stdout' &&
											tab.logs.find((previous) => previous.id === row.id)?.text !== row.text
									);
								const unread =
									tab.id !== session.activeTabId ||
									session.id !== useSessionStore.getState().activeSessionId ||
									tab.isAtBottom === false;
								const hasUnread =
									newOutput && (!unread || !isAiTabHidden(tab)) ? unread : tab.hasUnread;
								if (isWebDesktop() && logs !== tab.logs && logs.length > 0) {
									writeCachedTabTail(patch.sessionId, tab.id, logs);
								}
								return { ...applyRuntime(tab, patch), logs, hasUnread };
							}),
						};
					}
					const logs = (session as unknown as Record<string, LogEntry[]>)[patch.field] ?? [];
					const updated = {
						...applyRuntime(session, patch),
						[patch.field]: applySessionTranscriptPatch(logs, patch),
					};
					return { ...updated, unifiedTabOrder: getRepairedUnifiedTabOrder(updated) };
				});
			});
			queue = applied.catch((error) =>
				logger.error('Failed to apply owning host transcript', 'Sessions', error)
			);
			return applied;
		});
		if (isWebDesktop())
			return () => {
				disposed = true;
				unsubscribeSync();
			};

		const sourceGeneration = generateUUID();
		const sequences = new Map<string, number>();
		const publications = new Map<string, { logs: LogEntry[]; ack: Promise<boolean> }>();
		const lastStreamPublishedAt = new Map<string, number>();
		// Default true so unit test mocks that omit `hasTranscriptSubscribers` keep receiving patches.
		let subscribersActive = true;
		let hasSubscriberPush = false;
		const pendingPublishes = new Map<
			string,
			{
				session: Session;
				row: Session | AITab;
				baseline: Session | AITab;
				field: SessionTranscriptPatch['field'];
				tabId?: string;
				timer: ReturnType<typeof setTimeout>;
			}
		>();
		const clearPendingPublish = (key: string) => {
			const entry = pendingPublishes.get(key);
			if (!entry) return;
			clearTimeout(entry.timer);
			pendingPublishes.delete(key);
		};
		const clearPendingPublishes = () => {
			for (const entry of pendingPublishes.values()) clearTimeout(entry.timer);
			pendingPublishes.clear();
		};
		const unsubscribeSubscribers = api.onTranscriptSubscribersChanged?.((active) => {
			if (disposed || typeof active !== 'boolean') return;
			hasSubscriberPush = true;
			subscribersActive = active;
			if (!active) clearPendingPublishes();
		});
		if (typeof api.hasTranscriptSubscribers === 'function') {
			void Promise.resolve(api.hasTranscriptSubscribers())
				.then((active) => {
					if (disposed || hasSubscriberPush || typeof active !== 'boolean') return;
					subscribersActive = active;
					if (!active) clearPendingPublishes();
				})
				.catch(() => {});
		}
		const unsubscribeExitFlush = window.maestro.process?.onExit?.((processSessionId) => {
			if (disposed) return;
			flushPendingPublish(processSessionId);
			const baseId = getBaseSessionId(processSessionId);
			flushPendingPublish(`${baseId}-aiLogs`);
			flushPendingPublish(`${baseId}-shellLogs`);
		});
		registerSessionTranscriptFlush(async (sessionId, tabId, boundaryId) => {
			if (disposed || !ownsTranscript.current?.(sessionId))
				throw new Error('DispatchTranscriptOwnerUnavailable');
			flushPendingPublish(`${sessionId}-ai-${tabId}`);
			const tab = useSessionStore
				.getState()
				.sessions.find((session) => session.id === sessionId)
				?.aiTabs.find((tab) => tab.id === tabId);
			const published = publications.get(`${sessionId}-ai-${tabId}`);
			if (
				!tab ||
				published?.logs !== tab.logs ||
				!tab.logs.some((row) => row.id === boundaryId && row.source === 'user')
			)
				throw new Error('DispatchTranscriptBoundaryUnavailable');
			if (
				!(await published.ack) ||
				disposed ||
				!ownsTranscript.current?.(sessionId) ||
				!useSessionStore
					.getState()
					.sessions.find((session) => session.id === sessionId)
					?.aiTabs.find((current) => current.id === tabId && current.createdAt === tab.createdAt)
					?.logs.some((row) => row.id === boundaryId && row.source === 'user')
			)
				throw new Error('DispatchTranscriptCommitFailed');
		});
		let pendingVersion = -1;
		let pendingAgents = new Set<string>();
		const projectPendingPermissions = () => {
			if (disposed || pendingVersion < 0) return;
			useSessionStore.getState().setSessions((sessions) => {
				let changed = false;
				const next = sessions.map((session) => {
					if (pendingAgents.has(session.id)) {
						if (session.state === 'waiting_input' || session.state === 'error') return session;
						changed = true;
						return { ...session, state: 'waiting_input' as const };
					}
					if (session.state !== 'waiting_input') return session;
					changed = true;
					return settleAgentStateFromTabs(session);
				});
				return changed ? next : sessions;
			});
		};
		const acceptPendingPermissions = (snapshot: PendingPermissionSnapshot) => {
			queue = queue
				.then(async () => {
					await whenSessionsLoaded();
					if (disposed || snapshot.version <= pendingVersion) return;
					pendingVersion = snapshot.version;
					pendingAgents = new Set(snapshot.processIds.map(getBaseSessionId));
					projectPendingPermissions();
				})
				.catch((error) =>
					logger.error('Failed to apply pending permission runtime', 'Sessions', error)
				);
		};
		const unsubscribePending =
			window.maestro.process.onPendingPermissionsChanged?.(acceptPendingPermissions);
		const unsubscribeProjection = useSessionStore.subscribe((state, previous) => {
			if (state.sessions !== previous.sessions) projectPendingPermissions();
		});
		void window.maestro.process
			.getPendingPermissions?.()
			.then(acceptPendingPermissions)
			.catch((error) => logger.warn('Pending permission runtime unavailable', 'Sessions', error));

		const buildSnapshotPatch = (
			session: Session,
			row: Session | AITab,
			field: SessionTranscriptPatch['field'],
			tabId?: string,
			metadataOnly = false
		): SessionTranscriptPatch<LogEntry> => {
			const logs = metadataOnly
				? []
				: ((row as unknown as Record<string, LogEntry[]>)[field] ?? []);
			const runtime = tabId || field === 'shellLogs' ? runtimeOf(row) : undefined;
			return {
				sessionId: session.id,
				tabId,
				field,
				upserts: logs,
				removedIds: [],
				orderIds: logs.map((log) => log.id),
				snapshot: true,
				...(metadataOnly &&
					!tabId && {
						tabInventory: session.aiTabs.map((tab) => ({
							...tabMetadataOf(tab),
							agentSessionId: tab.agentSessionId,
							state: tab.state,
							...runtimeOf(tab),
							...(tab.wizardState && {
								wizardState: { ...tab.wizardState, mirrored: true },
							}),
							clearRuntimeFields: fieldsFor(tab).filter(
								(key) => Reflect.get(tab, key) === undefined
							),
						})),
					}),
				...(runtime && {
					runtime,
					clearRuntimeFields: fieldsFor(row).filter((key) => !(key in runtime)),
				}),
			};
		};
		const publishNow = (
			session: Session,
			row: Session | AITab,
			previous: Session | AITab | undefined,
			field: SessionTranscriptPatch['field'],
			tabId?: string,
			requestId?: string,
			metadataOnly = false,
			forceBinding = false
		) => {
			if (requestId) {
				const patch = buildSnapshotPatch(session, row, field, tabId, metadataOnly);
				const ack = api.publishTranscript(patch, requestId);
				void ack.catch((error) =>
					logger.error('Failed to publish owning host transcript', 'Sessions', error)
				);
				return;
			}
			const logs = metadataOnly
				? []
				: ((row as unknown as Record<string, LogEntry[]>)[field] ?? []);
			const previousLogs =
				!metadataOnly && previous
					? ((previous as unknown as Record<string, LogEntry[]>)[field] ?? [])
					: [];
			const runtime = tabId || field === 'shellLogs' ? runtimeOf(row) : undefined;
			const runtimeChanged =
				runtime &&
				fieldsFor(row).some(
					(field) =>
						(row as unknown as Record<string, unknown>)[field] !==
						(previous as unknown as Record<string, unknown> | undefined)?.[field]
				);
			const wizard = tabId
				? buildWizardMirrorPatch(row as AITab, previous as AITab | undefined)
				: undefined;
			if (logs === previousLogs && !runtimeChanged && !wizard && !forceBinding) return;
			const previousById = new Map(previousLogs.map((log) => [log.id, log]));
			const ids = new Set(logs.map((log) => log.id));
			const patch: SessionTranscriptPatch<LogEntry> = {
				sessionId: session.id,
				tabId,
				field,
				...(tabId && {
					observation: {
						sourceGeneration,
						sequence: (sequences.get(tabId) ?? 0) + 1,
						createdAt: (row as AITab).createdAt,
						provider: session.toolType,
						...(!previous &&
							!logs.length &&
							!(row as AITab).agentSessionId &&
							consumeEmptyTranscriptCreation(logs) && { emptyCreation: true }),
					},
					// A parked tab's rows are not all here, so they are never the whole transcript.
					...(!previous && !isTranscriptParked(row as AITab) && { snapshot: true }),
				}),
				upserts: logs.filter((log) => previousById.get(log.id) !== log),
				removedIds: previousLogs.filter((log) => !ids.has(log.id)).map((log) => log.id),
				orderIds: logs === previousLogs ? [] : logs.map((log) => log.id),
				...(runtime && {
					runtime,
					clearRuntimeFields: fieldsFor(row).filter((key) => !(key in runtime)),
				}),
				...(wizard && { wizard }),
			};
			if (patch.observation) sequences.set(tabId!, patch.observation.sequence);
			const ack = api.publishTranscript(patch);
			if (tabId) publications.set(`${session.id}-ai-${tabId}`, { logs, ack });
			void ack.catch((error) =>
				logger.error('Failed to publish owning host transcript', 'Sessions', error)
			);
		};
		const flushPendingPublish = (key: string) => {
			const entry = pendingPublishes.get(key);
			if (!entry) return;
			clearTimeout(entry.timer);
			pendingPublishes.delete(key);
			if (!disposed && subscribersActive) {
				lastStreamPublishedAt.set(key, Date.now());
				publishNow(entry.session, entry.row, entry.baseline, entry.field, entry.tabId);
			}
		};
		const publish = (
			session: Session,
			row: Session | AITab,
			previous: Session | AITab | undefined,
			field: SessionTranscriptPatch['field'],
			tabId?: string,
			requestId?: string,
			metadataOnly = false,
			forceBinding = false
		) => {
			const key = tabId ? `${session.id}-ai-${tabId}` : `${session.id}-${field}`;
			if (requestId) {
				flushPendingPublish(key);
				publishNow(session, row, previous, field, tabId, requestId, metadataOnly, forceBinding);
				return;
			}
			if (!subscribersActive) return;
			const logs = (row as unknown as Record<string, LogEntry[]>)[field] ?? [];
			const previousLogs = previous
				? ((previous as unknown as Record<string, LogEntry[]>)[field] ?? [])
				: [];
			const runtime = tabId || field === 'shellLogs' ? runtimeOf(row) : undefined;
			const runtimeChanged =
				runtime &&
				fieldsFor(row).some(
					(runtimeField) =>
						(row as unknown as Record<string, unknown>)[runtimeField] !==
						(previous as unknown as Record<string, unknown> | undefined)?.[runtimeField]
				);
			const wizard = tabId
				? buildWizardMirrorPatch(row as AITab, previous as AITab | undefined)
				: undefined;
			if (logs === previousLogs && !runtimeChanged && !wizard && !forceBinding) return;
			// Flush immediately on initial snapshots, provider bindings, and user-row boundaries.
			// Flush any prior coalesced streaming patch first so user-row boundaries land cleanly,
			// and reset the streaming throttle window so the new turn's first output ships promptly.
			if (!previous || forceBinding || hasUserRowChange(logs, previousLogs)) {
				flushPendingPublish(key);
				lastStreamPublishedAt.delete(key);
				publishNow(session, row, previous, field, tabId, undefined, false, forceBinding);
				return;
			}
			// Flush immediately on discrete lifecycle/runtime transitions (idle/busy, session ID, etc.),
			// and on every wizard step that is not streamed text.
			if (
				hasImmediateRuntimeTransition(row, previous) ||
				(wizard && !isStreamingWizardPatch(wizard))
			) {
				const existing = pendingPublishes.get(key);
				if (existing) {
					clearTimeout(existing.timer);
					pendingPublishes.delete(key);
					publishNow(session, row, existing.baseline, field, tabId);
				} else {
					publishNow(session, row, previous, field, tabId);
				}
				return;
			}
			// Streaming log chunks and high-frequency cycle counters coalesce per (sessionId, tabId)
			// using leading+trailing 150ms throttling: the first chunk after idle/turn-start ships
			// immediately, and bursts within 150ms collapse into a single trailing patch.
			const existing = pendingPublishes.get(key);
			if (existing) {
				existing.session = session;
				existing.row = row;
				return;
			}
			const now = Date.now();
			const lastAt = lastStreamPublishedAt.get(key);
			const remainingMs =
				lastAt === undefined ? 0 : Math.max(0, TRANSCRIPT_COALESCE_MS - (now - lastAt));
			if (remainingMs === 0) {
				lastStreamPublishedAt.set(key, now);
				publishNow(session, row, previous, field, tabId);
				return;
			}
			pendingPublishes.set(key, {
				session,
				row,
				baseline: previous,
				field,
				tabId,
				timer: setTimeout(() => flushPendingPublish(key), remainingMs),
			});
		};
		const unsubscribeRequest = api.onTranscriptRequest?.(
			({ sessionId, tabId, requestId, metadataOnly }) => {
				if (!ownsTranscript.current?.(sessionId)) return;
				void (async () => {
					// Requests can arrive while the native owner is still hydrating. Do
					// not drop that request permanently: answer once its tree is ready.
					if (!useSessionStore.getState().sessions.some((item) => item.id === sessionId))
						await whenSessionsLoaded();
					if (disposed || !ownsTranscript.current?.(sessionId)) return;
					// The output batch first: a turn's end reaches the asking client before this
					// window's exit listener lands its reply, so a read begun at that end would miss
					// the reply and the client would drop its live copy for a blank (R29).
					flushBatchedOutputNow();
					const find = () => {
						const session = useSessionStore
							.getState()
							.sessions.find((item) => item.id === sessionId);
						return { session, tab: session?.aiTabs.find((item) => item.id === tabId) };
					};
					let { session, tab } = find();
					// The client gets the whole transcript or no answer (it then reports the failure),
					// never a parked tab's empty rows. The store changed during the read: look again.
					while (tab && !metadataOnly && isTranscriptParked(tab)) {
						const parked = tab;
						const whole = await readTabTranscript(parked);
						if (disposed || !ownsTranscript.current?.(sessionId)) return;
						({ session, tab } = find());
						if (tab === parked) tab = whole;
					}
					if (session && tab)
						publish(session, tab, undefined, 'logs', tabId, requestId, metadataOnly);
					else if (session && !tabId)
						publish(session, session, undefined, 'shellLogs', undefined, requestId, metadataOnly);
				})().catch((error) => {
					if (isExpectedBridgeError(error)) return;
					logger.error('Failed to answer owning host snapshot', 'Sessions', error);
					captureException(error, {
						extra: { operation: 'useSessionTranscriptSync.answerSnapshot' },
					});
				});
			}
		);
		const batchApi = window.maestro.agentSessions as
			| {
					onTranscriptBatchRequest?: (
						handler: (request: {
							sessionIds: string[];
							requestId: string;
							metadataOnly?: boolean;
						}) => void
					) => () => void;
					sendTranscriptBatchResponse?: (
						requestId: string,
						patches: SessionTranscriptPatch<LogEntry>[]
					) => Promise<boolean>;
			  }
			| undefined;
		const sessionsBatchApi = api as unknown as typeof batchApi;
		const onBatchRequest =
			sessionsBatchApi?.onTranscriptBatchRequest ?? batchApi?.onTranscriptBatchRequest;
		const sendBatchResponse =
			sessionsBatchApi?.sendTranscriptBatchResponse ?? batchApi?.sendTranscriptBatchResponse;
		const unsubscribeBatchRequest =
			typeof onBatchRequest === 'function' && typeof sendBatchResponse === 'function'
				? onBatchRequest(({ sessionIds, requestId, metadataOnly }) => {
						if (!Array.isArray(sessionIds)) return;
						const ownedIds = sessionIds.filter((id) => ownsTranscript.current?.(id));
						void (async () => {
							if (ownedIds.length === 0) {
								if (!disposed) await sendBatchResponse(requestId, []);
								return;
							}
							const currentSessions = useSessionStore.getState().sessions;
							const loadedIds = new Set(currentSessions.map((item) => item.id));
							if (ownedIds.some((id) => !loadedIds.has(id))) {
								await whenSessionsLoaded();
							}
							if (disposed) return;
							flushBatchedOutputNow();
							const sessionsById = new Map(
								useSessionStore.getState().sessions.map((item) => [item.id, item])
							);
							const patches: SessionTranscriptPatch<LogEntry>[] = [];
							for (const id of ownedIds) {
								if (!ownsTranscript.current?.(id)) continue;
								const session = sessionsById.get(id);
								if (!session) continue;
								flushPendingPublish(`${session.id}-shellLogs`);
								patches.push(
									buildSnapshotPatch(
										session,
										session,
										'shellLogs',
										undefined,
										metadataOnly !== false
									)
								);
							}
							if (!disposed) {
								await sendBatchResponse(requestId, patches);
							}
						})().catch((error) => {
							if (isExpectedBridgeError(error)) return;
							logger.error('Failed to answer owning host batch snapshot', 'Sessions', error);
							captureException(error, {
								extra: { operation: 'useSessionTranscriptSync.answerBatchSnapshot' },
							});
						});
					})
				: undefined;
		const unsubscribeStore = useSessionStore.subscribe((state, previousState) => {
			// A prior runtime projection subscriber may have superseded this frame.
			if (state.sessions !== useSessionStore.getState().sessions) return;
			if (state.sessions === previousState.sessions) return;
			const previousById = new Map(previousState.sessions.map((session) => [session.id, session]));
			for (const session of state.sessions) {
				if (!ownsTranscript.current?.(session.id)) continue;
				const previous = previousById.get(session.id);
				previousById.delete(session.id);
				if (session === previous) continue;
				publish(session, session, previous, 'aiLogs');
				publish(session, session, previous, 'shellLogs');
				const previousTabs = new Map(previous?.aiTabs.map((tab) => [tab.id, tab]));
				const openTabIds = new Set(session.aiTabs.map((tab) => tab.id));
				for (const old of previous?.aiTabs ?? []) {
					if (openTabIds.has(old.id)) continue;
					const tabKey = `${session.id}-ai-${old.id}`;
					flushPendingPublish(tabKey);
					publications.delete(tabKey);
					if (!subscribersActive) continue;
					const sequence = (sequences.get(old.id) ?? 0) + 1;
					sequences.set(old.id, sequence);
					void api
						.publishTranscript({
							sessionId: session.id,
							tabId: old.id,
							field: 'logs',
							upserts: [],
							removedIds: [],
							orderIds: [],
							observation: {
								sourceGeneration,
								sequence,
								createdAt: old.createdAt,
								provider: session.toolType,
								closed: true,
							},
						})
						.catch((error) =>
							logger.error('Failed to publish closed transcript', 'Sessions', error)
						);
				}
				for (const tab of session.aiTabs) {
					let before = previousTabs.get(tab.id);
					if (before && isTranscriptParked(tab) && !isTranscriptParked(before)) {
						// The rows went to disk. They were not deleted, so no client is told to drop them.
						const tabKey = `${session.id}-ai-${tab.id}`;
						flushPendingPublish(tabKey);
						const published = publications.get(tabKey);
						if (published) publications.set(tabKey, { ...published, logs: tab.logs });
						before = { ...before, logs: tab.logs };
					}
					if (tab !== before || session.toolType !== previous?.toolType)
						publish(
							session,
							tab,
							before,
							'logs',
							tab.id,
							undefined,
							false,
							session.toolType !== previous?.toolType
						);
				}
			}
			for (const removed of previousById.values()) {
				clearPendingPublish(`${removed.id}-aiLogs`);
				clearPendingPublish(`${removed.id}-shellLogs`);
				lastStreamPublishedAt.delete(`${removed.id}-aiLogs`);
				lastStreamPublishedAt.delete(`${removed.id}-shellLogs`);
				for (const tab of removed.aiTabs) {
					const tabKey = `${removed.id}-ai-${tab.id}`;
					clearPendingPublish(tabKey);
					lastStreamPublishedAt.delete(tabKey);
					publications.delete(tabKey);
				}
			}
		});
		return () => {
			// Flush any coalesced trailing transcript updates BEFORE marking disposed so
			// unmount or dependency re-runs never drop pending patches.
			for (const key of [...pendingPublishes.keys()]) {
				flushPendingPublish(key);
			}
			disposed = true;
			clearPendingPublishes();
			registerSessionTranscriptFlush(null);
			unsubscribeSubscribers?.();
			unsubscribeExitFlush?.();
			unsubscribeSync();
			unsubscribeRequest?.();
			unsubscribeBatchRequest?.();
			unsubscribePending?.();
			unsubscribeProjection();
			unsubscribeStore();
		};
	}, [ownsTranscript, whenSessionsLoaded]);
}
