import { create } from 'zustand';
import { formatUserFacingBridgeError, withBridgeReadRecovery } from '../../shared/bridgeError';
import type {
	EditableTodoDraftItem,
	OmpBackgroundJob,
	OmpLiveSessionState,
	OmpModelRoleEntry,
	OmpRuntimeBadge,
	OmpSessionSyncState,
	OmpSlashCommand,
	OmpStackConfig,
	OmpSubagentPreview,
	OmpWorkbenchRuntimeEvent,
} from '../../shared/ompWorkbench';
import { draftItemsToTodoPhases } from '../../shared/ompWorkbench';
import type { OmpWorkbenchSnapshot } from '../../main/omp-workbench/OmpWorkbenchRuntime';
import { notifyToast } from './notificationStore';
import { useSessionStore } from './sessionStore';
import { flushSessionPersistenceNow } from '../services/sessionPersistenceFlush';
import { interruptTurnFromUI } from '../services/turnInterrupt';
import { parseSessionId } from '../utils/sessionIdParser';

export interface OmpSessionRuntimeState {
	sessionId: string;
	tabId?: string;
	provider?: string;
	warm: boolean;
	mode: string | null;
	badges: OmpRuntimeBadge[];
	jobs: OmpBackgroundJob[];
	subagents: OmpSubagentPreview[];
	commands: OmpSlashCommand[];
	liveState: OmpLiveSessionState | null;
}

export type ComposerVimModeState = 'normal' | 'insert';

export interface ExternalSessionSyncEntry {
	agentSessionId: string;
	baselineFingerprint: string;
	baselineModifiedAt: number;
	baselineSizeBytes: number;
	outOfSync: boolean;
	externalModifiedAt: number;
	sourceFilePath?: string;
	refreshing: boolean;
}

export function externalSyncTabKey(maestroSessionId: string, tabId: string): string {
	return `${maestroSessionId}::${tabId}`;
}

interface OmpWorkbenchStoreState {
	bgJobsOpen: boolean;
	bgJobsInitialTab: 'jobs' | 'subagents';
	treeModalOpen: boolean;
	scratchpadLauncherOpen: boolean;
	importSessionsOpen: boolean;
	stackPopoverOpen: boolean;
	mobileToolsSheetOpen: boolean;
	sessions: Record<string, OmpSessionRuntimeState>;
	globalCommands: OmpSlashCommand[];
	commandsByProvider: Record<string, OmpSlashCommand[]>;
	stackConfig: OmpStackConfig | null;
	stackConfigByProvider: Record<string, OmpStackConfig | null>;
	stackConfigLoaded: boolean;
	stackConfigError: string | null;
	composerVimState: ComposerVimModeState;
	/** Per-tab live todo edits stored in renderer until synced/steered to the agent. */
	todoOverridesByTab: Record<string, EditableTodoDraftItem[]>;
	/** Per-tab disk sync baselines and external-drift flags. */
	externalSyncByTab: Record<string, ExternalSessionSyncEntry>;
	hydrated: boolean;

	setBgJobsOpen: (open: boolean, initialTab?: 'jobs' | 'subagents') => void;
	setTreeModalOpen: (open: boolean) => void;
	setScratchpadLauncherOpen: (open: boolean) => void;
	setImportSessionsOpen: (open: boolean) => void;
	setStackPopoverOpen: (open: boolean) => void;
	setMobileToolsSheetOpen: (open: boolean) => void;
	setComposerVimState: (state: ComposerVimModeState) => void;
	hydrate: () => Promise<void>;
	preloadCommands: (provider?: string, cwd?: string, force?: boolean) => Promise<OmpSlashCommand[]>;
	loadStackConfig: (toolType?: string, force?: boolean) => Promise<OmpStackConfig | null>;
	applyEvent: (event: OmpWorkbenchRuntimeEvent) => void;
	cancelJob: (sessionId: string, jobId: string) => Promise<boolean>;
	cancelSubagent: (sessionId: string, subagentId: string) => Promise<boolean>;
	stopActiveTurn: (sessionId: string, tabId?: string) => Promise<boolean>;
	compactSession: (sessionId: string, tabId?: string) => Promise<boolean>;
	syncTodosToOmp: (
		sessionId: string,
		tabId: string | undefined,
		items: EditableTodoDraftItem[]
	) => Promise<boolean>;
	switchModelRole: (
		sessionId: string,
		tabId: string | undefined,
		role: OmpModelRoleEntry
	) => Promise<boolean>;
	setMode: (sessionId: string, tabId: string | undefined, modeId: string) => Promise<boolean>;
	setConfigOption: (
		sessionId: string,
		tabId: string | undefined,
		configId: string,
		value: string
	) => Promise<boolean>;
	setThinkingLevel: (
		sessionId: string,
		tabId: string | undefined,
		level: string
	) => Promise<boolean>;
	setFastMode: (sessionId: string, tabId: string | undefined, enabled: boolean) => Promise<boolean>;
	setSlowMode: (sessionId: string, tabId: string | undefined, enabled: boolean) => Promise<boolean>;
	navigateTree: (sessionId: string, tabId: string | undefined, entryId: string) => Promise<boolean>;
	forkTree: (sessionId: string, tabId: string | undefined, entryId?: string) => Promise<boolean>;
	resetWarmSession: (tabId?: string, agentId?: string) => Promise<boolean>;
	setTodoOverride: (tabKey: string, items: EditableTodoDraftItem[] | null) => void;
	recordSessionSyncCheck: (
		tabKey: string,
		agentSessionId: string,
		diskState: OmpSessionSyncState,
		treatAsBaseline: boolean,
		lastLoadedLogTimestamp?: number
	) => void;
	setTabSyncRefreshing: (tabKey: string, refreshing: boolean) => void;
	clearAll: () => void;
}

function emptySession(sessionId: string, tabId?: string): OmpSessionRuntimeState {
	return {
		sessionId,
		tabId,
		warm: false,
		mode: null,
		badges: [],
		jobs: [],
		subagents: [],
		commands: [],
		liveState: null,
	};
}

function fromSnapshot(snapshot: OmpWorkbenchSnapshot): Record<string, OmpSessionRuntimeState> {
	const next: Record<string, OmpSessionRuntimeState> = {};
	for (const s of snapshot.sessions) {
		next[s.sessionId] = {
			sessionId: s.sessionId,
			tabId: s.tabId,
			provider: s.provider,
			warm: s.warm,
			mode: s.mode,
			badges: s.badges,
			jobs: s.jobs,
			subagents: s.subagents,
			commands: s.commands,
			liveState: s.liveState ?? null,
		};
	}
	return next;
}

export const useOmpWorkbenchStore = create<OmpWorkbenchStoreState>((set, get) => ({
	bgJobsOpen: false,
	bgJobsInitialTab: 'jobs',
	treeModalOpen: false,
	scratchpadLauncherOpen: false,
	importSessionsOpen: false,
	stackPopoverOpen: false,
	mobileToolsSheetOpen: false,
	sessions: {},
	globalCommands: [],
	commandsByProvider: {},
	stackConfig: null,
	stackConfigByProvider: {},
	stackConfigLoaded: false,
	stackConfigError: null,
	composerVimState: 'insert',
	todoOverridesByTab: {},
	externalSyncByTab: {},
	hydrated: false,

	setBgJobsOpen: (open, initialTab) =>
		set((state) => {
			if (!open) return { bgJobsOpen: false, bgJobsInitialTab: 'jobs' };
			if (initialTab) return { bgJobsOpen: true, bgJobsInitialTab: initialTab };
			const sessions = Object.values(state.sessions);
			const workersOnly =
				sessions.some((s) => s.subagents.some((worker) => worker.status === 'running')) &&
				!sessions.some((s) => s.jobs.some((job) => job.status === 'running'));
			return { bgJobsOpen: true, bgJobsInitialTab: workersOnly ? 'subagents' : 'jobs' };
		}),
	setTreeModalOpen: (open) => set({ treeModalOpen: open }),
	setScratchpadLauncherOpen: (open) => set({ scratchpadLauncherOpen: open }),
	setImportSessionsOpen: (open) => set({ importSessionsOpen: open }),
	setStackPopoverOpen: (open) => set({ stackPopoverOpen: open }),
	setMobileToolsSheetOpen: (open) => set({ mobileToolsSheetOpen: open }),
	setComposerVimState: (composerVimState) => set({ composerVimState }),

	hydrate: async () => {
		ensureSessionStorePruneSubscription();
		try {
			const snapshot = await withBridgeReadRecovery(
				() => window.maestro?.ompWorkbench?.getSnapshot() ?? Promise.resolve(undefined)
			);
			if (snapshot) {
				const globalCommands = snapshot.globalCommands ?? [];
				const commandsByProvider: Record<string, OmpSlashCommand[]> = {
					...(snapshot.commandsByProvider ?? {}),
					...(globalCommands.length > 0 ? { omp: globalCommands } : {}),
				};
				set({
					sessions: fromSnapshot(snapshot),
					globalCommands,
					commandsByProvider,
					hydrated: true,
				});
				if (!commandsByProvider.omp?.length) {
					void get().preloadCommands('omp');
				}
				if (!commandsByProvider.antigravity?.length) {
					void get().preloadCommands('antigravity');
				}
			}
		} catch {
			// Leave hydrated=false on transient disconnect so a follow-up hydrate can succeed.
		}
	},

	preloadCommands: async (provider = 'omp', cwd, force = false) => {
		try {
			const commands =
				(await withBridgeReadRecovery(
					() =>
						window.maestro?.ompWorkbench?.preloadCommands({ provider, cwd, force }) ??
						Promise.resolve([])
				)) ?? [];
			if (commands.length > 0) {
				set((state) => ({
					...(provider === 'omp' ? { globalCommands: commands } : {}),
					commandsByProvider: {
						...state.commandsByProvider,
						[provider]: commands,
					},
				}));
			}
			return commands;
		} catch {
			return [];
		}
	},

	loadStackConfig: async (toolType = 'omp', force = false) => {
		const key = toolType || 'omp';
		if (!force && key in get().stackConfigByProvider) {
			const cached = get().stackConfigByProvider[key] ?? null;
			set({ stackConfig: cached, stackConfigLoaded: true, stackConfigError: null });
			return cached;
		}
		set({ stackConfigError: null });
		try {
			const config =
				(await withBridgeReadRecovery(
					() => window.maestro?.ompWorkbench?.getConfig(key) ?? Promise.resolve(null)
				)) ?? null;
			set((state) => ({
				stackConfig: config,
				stackConfigByProvider: { ...state.stackConfigByProvider, [key]: config },
				stackConfigLoaded: true,
				stackConfigError: null,
			}));
			return config;
		} catch (err) {
			set({
				stackConfigLoaded: true,
				stackConfigError: formatUserFacingBridgeError(
					err,
					'Failed to load harness config from host.'
				),
			});
			return null;
		}
	},

	applyEvent: (event) => {
		ensureSessionStorePruneSubscription();
		if (event.kind === 'notify' && event.text) {
			notifyToast({
				type: event.level === 'error' ? 'error' : event.level === 'warning' ? 'warning' : 'info',
				title: 'OMP',
				message: event.text,
			});
			return;
		}
		if (event.kind === 'compaction' && event.text) {
			notifyToast({
				type: 'info',
				title: 'OMP Context',
				message: event.text,
			});
		}

		if (
			event.kind === 'commands' &&
			(event.sessionId === '__global__' || event.sessionId.startsWith('__provider__:')) &&
			Array.isArray(event.commands)
		) {
			if (event.commands.length > 0) {
				const provider =
					event.provider ??
					(event.sessionId.startsWith('__provider__:')
						? event.sessionId.slice('__provider__:'.length)
						: 'omp');
				set((state) => ({
					...(provider === 'omp' ? { globalCommands: event.commands } : {}),
					commandsByProvider: {
						...state.commandsByProvider,
						[provider]: event.commands!,
					},
				}));
			}
			return;
		}

		if (event.kind === 'session_cleared') {
			set((state) => {
				const nextSessions = { ...state.sessions };
				delete nextSessions[event.sessionId];
				const nextSync = { ...state.externalSyncByTab };
				const nextTodos = { ...state.todoOverridesByTab };
				const baseSessionId = event.sessionId.replace(/-ai(?:-.+)?$/, '');
				if (event.tabId) {
					const tabKey = externalSyncTabKey(baseSessionId, event.tabId);
					delete nextSync[tabKey];
					delete nextTodos[tabKey];
				} else if (baseSessionId === event.sessionId) {
					const prefix = `${baseSessionId}::`;
					for (const key of Object.keys(nextSync)) {
						if (key.startsWith(prefix)) delete nextSync[key];
					}
					for (const key of Object.keys(nextTodos)) {
						if (key.startsWith(prefix)) delete nextTodos[key];
					}
				}
				return {
					sessions: nextSessions,
					externalSyncByTab: nextSync,
					todoOverridesByTab: nextTodos,
				};
			});
			return;
		}

		set((state) => {
			const current = state.sessions[event.sessionId] ?? emptySession(event.sessionId, event.tabId);
			const nextSession: OmpSessionRuntimeState = {
				...current,
				tabId: event.tabId ?? current.tabId,
				provider: event.provider ?? current.provider,
			};
			let nextGlobalCommands = state.globalCommands;
			let nextCommandsByProvider = state.commandsByProvider;

			switch (event.kind) {
				case 'warm_state':
					nextSession.warm = event.warm === true;
					break;
				case 'mode':
					nextSession.mode = event.mode && event.mode !== 'none' ? event.mode : null;
					break;
				case 'status':
				case 'widget': {
					const badgeKey = event.key || event.kind;
					const filtered = current.badges.filter((b) => b.key !== badgeKey);
					if (event.text && event.text.trim()) {
						filtered.push({
							key: badgeKey,
							text: event.text.trim().slice(0, 180),
							updatedAt: event.timestamp,
						});
					}
					nextSession.badges = filtered;
					break;
				}
				case 'job':
					if (event.job) {
						const incoming = event.job;
						const existingIdx = current.jobs.findIndex((j) => j.id === incoming.id);
						const jobs = [...current.jobs];
						if (existingIdx >= 0) {
							const prev = jobs[existingIdx];
							jobs[existingIdx] = {
								...prev,
								...incoming,
								startedAt: prev.startedAt || incoming.startedAt,
								outputTail: incoming.outputTail
									? incoming.outputTail.startsWith(prev.outputTail)
										? incoming.outputTail
										: prev.outputTail
											? `${prev.outputTail}\n${incoming.outputTail}`.slice(-24_000)
											: incoming.outputTail
									: prev.outputTail,
							};
						} else {
							jobs.unshift(incoming);
						}
						nextSession.jobs = jobs.slice(0, 40);
					}
					break;
				case 'subagent':
					if (event.subagent) {
						const incoming = event.subagent;
						const existingIdx = current.subagents.findIndex((s) => s.id === incoming.id);
						const subagents = [...current.subagents];
						if (existingIdx >= 0) {
							subagents[existingIdx] = {
								...subagents[existingIdx],
								...incoming,
								startedAt: subagents[existingIdx].startedAt || incoming.startedAt,
							};
						} else {
							subagents.unshift(incoming);
						}
						nextSession.subagents = subagents.slice(0, 32);
					}
					break;
				case 'commands':
					if (Array.isArray(event.commands)) {
						nextSession.commands = event.commands;
						if (event.commands.length > 0) {
							const provider = event.provider ?? current.provider ?? 'omp';
							if (provider === 'omp') {
								nextGlobalCommands = event.commands;
							}
							nextCommandsByProvider = {
								...state.commandsByProvider,
								[provider]: event.commands,
							};
						}
					}
					break;
				case 'state':
					if (event.liveState) {
						nextSession.liveState = {
							...(current.liveState ?? {}),
							...event.liveState,
						};
					}
					break;
				default:
					break;
			}

			return {
				globalCommands: nextGlobalCommands,
				commandsByProvider: nextCommandsByProvider,
				sessions: {
					...state.sessions,
					[event.sessionId]: nextSession,
				},
			};
		});
	},

	cancelJob: async (sessionId, jobId) => {
		try {
			const ok = (await window.maestro?.ompWorkbench?.cancelJob(sessionId, jobId)) ?? false;
			if (!ok) {
				notifyToast({
					type: 'warning',
					title: 'Individual Job Cancel Unavailable',
					message:
						'This harness cannot cancel that job individually. Use Stop Turn to abort the active turn.',
				});
			}
			return ok;
		} catch {
			return false;
		}
	},

	cancelSubagent: async (sessionId, subagentId) => {
		try {
			const ok =
				(await window.maestro?.ompWorkbench?.cancelSubagent(sessionId, subagentId)) ?? false;
			if (!ok) {
				notifyToast({
					type: 'warning',
					title: 'Individual Subagent Cancel Unavailable',
					message:
						'This harness does not support cancelling a single worker. Use Stop Turn instead.',
				});
			}
			return ok;
		} catch {
			return false;
		}
	},

	stopActiveTurn: async (sessionId, tabId) => {
		try {
			const owner = parseSessionId(sessionId);
			const target = tabId ?? owner.tabId;
			if (!target) throw new Error('This job has no associated tab.');
			const result = await interruptTurnFromUI(owner.actualSessionId, target);
			if (!result.success) throw new Error(result.error);
			return result.interrupted;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Stop Turn Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	compactSession: async (sessionId, tabId) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'compact',
			});
			notifyToast({
				type: 'info',
				title: 'Context Compacted',
				message: 'Requested live context compaction on the warm session.',
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Context Compaction Unavailable',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	syncTodosToOmp: async (sessionId, tabId, items) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'set_todos',
				params: { phases: draftItemsToTodoPhases(items) },
			});
			return true;
		} catch {
			return false;
		}
	},

	switchModelRole: async (sessionId, tabId, role) => {
		try {
			if (role.provider && role.modelId) {
				await window.maestro?.ompWorkbench?.sendRpc({
					sessionId,
					tabId,
					method: 'set_model',
					params: { provider: role.provider, modelId: role.modelId },
				});
			} else if (role.modelId) {
				await window.maestro?.ompWorkbench?.sendRpc({
					sessionId,
					tabId,
					method: 'set_model',
					params: { model: role.modelId },
				});
			}
			if (role.effort) {
				await window.maestro?.ompWorkbench?.sendRpc({
					sessionId,
					tabId,
					method: 'set_thinking_level',
					params: { level: role.effort },
				});
			}
			notifyToast({
				type: 'info',
				title: `Role: ${role.role}`,
				message: `Switched warm session to ${role.spec}`,
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Model Switch Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	setMode: async (sessionId, tabId, modeId) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'set_mode',
				params: { modeId },
			});
			notifyToast({
				type: 'info',
				title: 'Mode Switched',
				message: `Switched live session mode to ${modeId}`,
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Mode Switch Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	setConfigOption: async (sessionId, tabId, configId, value) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'set_config_option',
				params: { configId, value },
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Option Switch Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	setThinkingLevel: async (sessionId, tabId, level) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'set_thinking_level',
				params: { level },
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Thinking Level Switch Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	setFastMode: async (sessionId, tabId, enabled) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'set_fast_mode',
				params: { enabled },
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Fast Mode Unavailable',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	setSlowMode: async (sessionId, tabId, enabled) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'set_slow_mode',
				params: { enabled },
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Slow Mode Unavailable',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	navigateTree: async (sessionId, tabId, entryId) => {
		try {
			await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'navigate_tree',
				params: { entryId },
			});
			notifyToast({
				type: 'info',
				title: 'Branch Switched',
				message: `Navigated warm session tree to node ${entryId.slice(0, 8)}.`,
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Tree Navigation Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	forkTree: async (sessionId, tabId, entryId) => {
		try {
			const result = await window.maestro?.ompWorkbench?.sendRpc({
				sessionId,
				tabId,
				method: 'fork',
				...(entryId ? { params: { entryId } } : {}),
			});
			const record =
				result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
			const nested =
				record?.data && typeof record.data === 'object'
					? (record.data as Record<string, unknown>)
					: null;
			const rawNewId =
				record?.sessionId ??
				record?.newSessionId ??
				record?.session_id ??
				nested?.sessionId ??
				nested?.newSessionId;
			const newSessionId =
				typeof rawNewId === 'string' && rawNewId.trim().length > 0 ? rawNewId.trim() : null;
			if (newSessionId) {
				const baseSessionId = sessionId.replace(/-ai(?:-.+)?$/, '');
				const sessionState = useSessionStore.getState();
				let updated = false;
				const nextSessions = sessionState.sessions.map((s) => {
					if (s.id !== sessionId && s.id !== baseSessionId) return s;
					const targetTabId = tabId ?? s.activeTabId;
					const nextAiTabs = (s.aiTabs ?? []).map((t) => {
						if (t.id !== targetTabId) return t;
						updated = true;
						return { ...t, agentSessionId: newSessionId };
					});
					const isActiveTab = !targetTabId || targetTabId === s.activeTabId;
					return {
						...s,
						...(isActiveTab ? { agentSessionId: newSessionId } : {}),
						aiTabs: nextAiTabs,
					};
				});
				if (updated) {
					sessionState.setSessions(nextSessions);
					await flushSessionPersistenceNow(nextSessions);
				}
			}
			notifyToast({
				type: 'info',
				title: 'Session Forked',
				message: entryId
					? `Forked warm session from node ${entryId.slice(0, 8)}.`
					: newSessionId
						? `Forked warm session (${newSessionId.slice(0, 8)}).`
						: 'Forked warm session in place.',
			});
			return true;
		} catch (error) {
			notifyToast({
				type: 'warning',
				title: 'Session Fork Failed',
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	},

	resetWarmSession: async (tabId, agentId) => {
		try {
			return (await window.maestro?.ompWorkbench?.closeWarmSession(tabId, agentId)) ?? false;
		} catch {
			return false;
		}
	},

	setTodoOverride: (tabKey, items) => {
		ensureSessionStorePruneSubscription();
		set((state) => {
			const next = { ...state.todoOverridesByTab };
			if (items === null) {
				delete next[tabKey];
			} else {
				next[tabKey] = items;
			}
			return { todoOverridesByTab: next };
		});
	},

	recordSessionSyncCheck: (
		tabKey,
		agentSessionId,
		diskState,
		treatAsBaseline,
		lastLoadedLogTimestamp
	) => {
		ensureSessionStorePruneSubscription();
		if (!diskState.found || !diskState.fingerprint) return;
		set((state) => {
			const existing = state.externalSyncByTab[tabKey];
			const fingerprint = diskState.fingerprint!;
			if (!existing || existing.agentSessionId !== agentSessionId || treatAsBaseline) {
				// On the very first check after page load/tab open, compare the disk mtime
				// against the tab's latest loaded message so updates written before the user
				// opened Maestro are detected instead of silently swallowed as baseline.
				const staleOnFirstCheck =
					!treatAsBaseline &&
					typeof lastLoadedLogTimestamp === 'number' &&
					lastLoadedLogTimestamp > 0 &&
					diskState.modifiedAt > lastLoadedLogTimestamp + 2_000;
				if (
					existing &&
					existing.agentSessionId === agentSessionId &&
					existing.baselineFingerprint === fingerprint &&
					existing.outOfSync === staleOnFirstCheck &&
					existing.sourceFilePath === (diskState.sourceFilePath ?? existing.sourceFilePath)
				) {
					return state;
				}
				const nextMap = { ...state.externalSyncByTab };
				const keys = Object.keys(nextMap);
				if (!(tabKey in nextMap) && keys.length >= 64) {
					delete nextMap[keys[0]];
				}
				nextMap[tabKey] = {
					agentSessionId,
					baselineFingerprint: fingerprint,
					baselineModifiedAt: diskState.modifiedAt,
					baselineSizeBytes: diskState.sizeBytes,
					outOfSync: staleOnFirstCheck,
					externalModifiedAt: diskState.modifiedAt,
					sourceFilePath: diskState.sourceFilePath ?? existing?.sourceFilePath,
					refreshing: existing?.refreshing ?? false,
				};
				return { externalSyncByTab: nextMap };
			}
			const drifted =
				fingerprint !== existing.baselineFingerprint &&
				(diskState.sizeBytes !== existing.baselineSizeBytes ||
					diskState.modifiedAt > existing.baselineModifiedAt);
			if (existing.outOfSync === drifted && existing.externalModifiedAt === diskState.modifiedAt) {
				return state;
			}
			return {
				externalSyncByTab: {
					...state.externalSyncByTab,
					[tabKey]: {
						...existing,
						outOfSync: drifted,
						externalModifiedAt: diskState.modifiedAt,
						sourceFilePath: diskState.sourceFilePath ?? existing.sourceFilePath,
					},
				},
			};
		});
	},

	setTabSyncRefreshing: (tabKey, refreshing) =>
		set((state) => {
			const existing = state.externalSyncByTab[tabKey];
			if (!existing || existing.refreshing === refreshing) return state;
			return {
				externalSyncByTab: {
					...state.externalSyncByTab,
					[tabKey]: { ...existing, refreshing },
				},
			};
		}),

	clearAll: () =>
		set({
			sessions: {},
			globalCommands: [],
			commandsByProvider: {},
			bgJobsOpen: false,
			treeModalOpen: false,
			scratchpadLauncherOpen: false,
			importSessionsOpen: false,
			stackPopoverOpen: false,
			externalSyncByTab: {},
		}),
}));

// Prune per-session runtime, disk-sync, and todo-override entries whenever
// sessions are removed from sessionStore so deleted agents never leak RAM.
// Guarded lazily because circular imports can evaluate ompWorkbenchStore
// before sessionStore finishes initializing its export.
let sessionStorePruneSubscribed = false;

/**
 * Whether sessionStore's export is initialized. Reading an import binding that
 * is still in its temporal dead zone THROWS (`typeof` guards only an undeclared
 * name), so the check has to catch it.
 */
function sessionStoreReady(): boolean {
	try {
		return typeof useSessionStore.subscribe === 'function';
	} catch {
		return false;
	}
}

function ensureSessionStorePruneSubscription(): void {
	if (sessionStorePruneSubscribed || !sessionStoreReady()) return;
	sessionStorePruneSubscribed = true;
	useSessionStore.subscribe((state, prevState) => {
		if (state.sessions === prevState.sessions) return;
		if (state.sessions.length === prevState.sessions.length) {
			let sameIds = true;
			for (let i = 0; i < state.sessions.length; i++) {
				if (state.sessions[i].id !== prevState.sessions[i].id) {
					sameIds = false;
					break;
				}
			}
			if (sameIds) return;
		}

		const liveIds = new Set(state.sessions.map((s) => s.id));
		const removedIds = new Set<string>();
		for (const prev of prevState.sessions) {
			if (!liveIds.has(prev.id)) {
				removedIds.add(prev.id);
			}
		}
		if (removedIds.size === 0) return;

		useOmpWorkbenchStore.setState((ompState) => {
			let sessionsChanged = false;
			const nextSessions = { ...ompState.sessions };
			for (const key of Object.keys(nextSessions)) {
				const baseId = key.replace(/-ai(?:-.+)?$/, '');
				if (removedIds.has(key) || removedIds.has(baseId)) {
					delete nextSessions[key];
					sessionsChanged = true;
				}
			}

			let syncChanged = false;
			const nextSync = { ...ompState.externalSyncByTab };
			for (const key of Object.keys(nextSync)) {
				const sepIdx = key.indexOf('::');
				const baseId = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
				if (removedIds.has(baseId)) {
					delete nextSync[key];
					syncChanged = true;
				}
			}

			let todosChanged = false;
			const nextTodos = { ...ompState.todoOverridesByTab };
			for (const key of Object.keys(nextTodos)) {
				const sepIdx = key.indexOf('::');
				const baseId = sepIdx >= 0 ? key.slice(0, sepIdx) : key;
				if (removedIds.has(baseId)) {
					delete nextTodos[key];
					todosChanged = true;
				}
			}

			if (!sessionsChanged && !syncChanged && !todosChanged) return ompState;
			return {
				...(sessionsChanged ? { sessions: nextSessions } : {}),
				...(syncChanged ? { externalSyncByTab: nextSync } : {}),
				...(todosChanged ? { todoOverridesByTab: nextTodos } : {}),
			};
		});
	});
}

if (sessionStoreReady()) {
	ensureSessionStorePruneSubscription();
} else {
	queueMicrotask(ensureSessionStorePruneSubscription);
}

/** The Studio indicator counts the same cross-agent work as Background Jobs. */
export function selectRunningWorkCount(state: OmpWorkbenchStoreState): number {
	let count = 0;
	for (const key in state.sessions) {
		const session = state.sessions[key];
		for (const job of session.jobs) if (job.status === 'running') count++;
		for (const worker of session.subagents) if (worker.status === 'running') count++;
	}
	return count;
}

/** Find runtime state matching either a process key (`agent-ai-tab`) or tabId. */
export function selectOmpRuntimeForTab(
	sessions: Record<string, OmpSessionRuntimeState>,
	agentId: string | undefined,
	tabId: string | undefined
): OmpSessionRuntimeState | undefined {
	if (!agentId) return undefined;
	if (tabId) {
		const exact = sessions[`${agentId}-ai-${tabId}`];
		if (exact) return exact;
		for (const item of Object.values(sessions)) {
			if (item.tabId === tabId) return item;
		}
	}
	return sessions[`${agentId}-ai`] ?? sessions[agentId];
}
