/**
 * Crew IPC Handlers (`crew:*`, Phase 3-A).
 *
 * Thin validated pass-throughs to the single Electron-free `CrewService` facade,
 * lazy-loaded via `src/main/crew/lifecycle.ts` so disabled startup imports ZERO
 * Crew implementation modules and ZERO `better-sqlite3` bindings.
 *
 * Every channel is gated OUTSIDE error logging on `encoreFeatures.crew`, throwing
 * the exact sentinel `'CrewDisabled'` when disabled so expected off-state probes
 * are never logged as unexpected IPC failures (matching `plugins:*`).
 *
 * Event forwarding:
 * - `crew:state-changed` (coalesced <= 4 Hz / 250ms, <= 256 KB) via `safeSend`
 * - `crew:setup-progress` (DLP-scrubbed phased install/update progress) via `safeSend`
 * - `crew:set-visibility` pauses/resumes live watcher & coalesced broadcasts when parked/blurred.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import { ipcMain } from 'electron';
import { realpathThroughAncestor } from '../../../shared/pathUtils';
import { withErrorLogging, type CreateHandlerOptions } from '../../utils/ipcHandler';
import { markDesktopOnlyChannel } from '../desktop-only-channels';
import type { SafeSendFn } from '../../utils/safe-send';
import { resolveEncoreFeatures } from '../../../shared/encoreFeatureDefaults';
import {
	validateCrewAntigravityMode,
	validateCrewSetupPreset,
} from '../../../shared/crew/constants';
import {
	CREW_FEDERATION_IPC_CHANNELS,
	CREW_IPC_CHANNELS,
	CREW_IPC_EVENTS,
	type CrewAnalyticsRequest,
	type CrewBanterHistoryFilter,
	type CrewBanterRequest,
	type CrewDiagramExportRequest,
	type CrewDiffAttributionRequest,
	type CrewDossierExportRequest,
	type CrewDossierRequest,
	type CrewDraftSquadRequest,
	type CrewExecutiveReviewRequest,
	type CrewFederationSnapshotRequest,
	type CrewHighlightsRequest,
	type CrewLocalInferenceProbeRequest,
	type CrewMeterRequest,
	type CrewModelEfficacyRequest,
	type CrewPersonaPackToggleRequest,
	type CrewPostureGetRequest,
	type CrewPostureSetRequest,
	type CrewPushbackListRequest,
	type CrewRefreshHighlightRequest,
	type CrewResolveWorkspaceHashRequest,
	type CrewResolveWorkspaceHashResult,
	type CrewRosterFilter,
	type CrewSetVisibilityRequest,
	type CrewSetVisibilityResult,
	type CrewSettingsPatch,
	type CrewSetupUpdateOptions,
	type CrewStandupDigestRequest,
	type CrewStatusRequest,
	type CrewTaskGraphRequest,
	type CrewTasksFilter,
	type CrewTrophiesRequest,
	type CrewValidateRepoFilePathRequest,
	type CrewWatchdogAckRequest,
	type CrewYearbookRequest,
} from '../../../shared/crew/ipc';
import type {
	CrewFlashMobRuntimeConfigPatch,
	CrewModelProfilePatchRequest,
	CrewModelProfileResetRequest,
	CrewPlaybookExportRequest,
	CrewPushbackResolveRequest,
	CrewRosterAction,
	CrewSetupInstallOptions,
} from '../../../shared/crew/types';
import type { CrewService } from '../../crew/crew-service';
import {
	ensureCrewServiceAsync,
	getLoadedCrewService,
	isRegisteredMaestroWorkspaceRoot,
	onCrewServiceLifecycleChange,
	type RegisteredCrewWorkspace,
} from '../../crew/lifecycle';
import type { resolveRepoFilePathRemote as ResolveRepoFilePathRemoteFn } from '../../crew/remote-repo-path';
import type { SshRemoteConfig } from '../../../shared/types';
import { getSshRemoteById } from '../../stores/getters';
import {
	isBridgeInvokeEvent,
	isCliBridgeInvokeEvent,
} from '../../web-server/handlers/bridgeHandlers';

const LOG_CONTEXT = '[Crew]';

const DEFAULT_SETUP_INSTALL_OPTIONS: CrewSetupInstallOptions = {
	preset: 'all',
	antigravityMode: 'skills',
};

const handlerOpts = (operation: string): Pick<CreateHandlerOptions, 'context' | 'operation'> => ({
	context: LOG_CONTEXT,
	operation,
});

function normalizeRemoteWorkspacePath(rawPath: string): string {
	const winDriveMatch = /^([A-Za-z]:)([\\/].*)?$/.exec(rawPath);
	if (winDriveMatch) {
		const drive = winDriveMatch[1].toLowerCase();
		const parts = (winDriveMatch[2] ?? '\\').split(/[\\/]+/);
		const resolved: string[] = [];
		for (const part of parts) {
			if (!part || part === '.') continue;
			if (part === '..') resolved.pop();
			else resolved.push(part);
		}
		return resolved.length === 0 ? `${drive}\\` : `${drive}\\${resolved.join('\\')}`;
	}
	const normalized = path.posix.normalize(rawPath);
	return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function resolveCrewWorkspaceHashOnHost(
	req?: CrewResolveWorkspaceHashRequest
): CrewResolveWorkspaceHashResult {
	const raw = typeof req?.workspacePath === 'string' ? req.workspacePath.trim() : '';
	if (!raw || raw.includes('\0')) {
		return { workspaceHash: null };
	}
	const canonical = req?.isRemote
		? normalizeRemoteWorkspacePath(raw)
		: (() => {
				const resolved = realpathThroughAncestor(path.resolve(raw));
				return /^[A-Z]:[\\/]/.test(resolved)
					? `${resolved[0].toLowerCase()}${resolved.slice(1)}`
					: resolved;
			})();
	return {
		workspaceHash: crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16),
	};
}

interface CrewIpcDispatchOrigin {
	actor: 'human-desktop' | 'human-web' | 'human-cli';
	caller: 'desktop' | 'web' | 'cli';
}

/**
 * Derive audit actor and caller surface strictly from Electron/bridge dispatch context
 * (never from client-supplied request fields).
 */
function resolveIpcDispatchOrigin(event: unknown): CrewIpcDispatchOrigin {
	if (isCliBridgeInvokeEvent(event)) {
		return { actor: 'human-cli', caller: 'cli' };
	}
	if (isBridgeInvokeEvent(event)) {
		return { actor: 'human-web', caller: 'web' };
	}
	return { actor: 'human-desktop', caller: 'desktop' };
}

function hasLocalInferenceEndpointMutation(patch: unknown): boolean {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
	const localInference = (patch as Record<string, unknown>).localInference;
	if (!localInference || typeof localInference !== 'object' || Array.isArray(localInference)) {
		return false;
	}
	return 'endpoint' in (localInference as Record<string, unknown>);
}

export interface CrewHandlerDependencies {
	settingsStore: {
		get: (key: string) => unknown;
	};
	safeSend: SafeSendFn;
	/** Optional service getter override (defaults to lazy `ensureCrewServiceAsync`). */
	getService?: () => CrewService | null;
	/** Optional SSH remote lookup override for tests (defaults to `getSshRemoteById`). */
	getSshRemoteById?: (id: string) => SshRemoteConfig | undefined;
	/** Optional remote repo file path validator override for tests. */
	resolveRepoFilePathRemote?: typeof ResolveRepoFilePathRemoteFn;
	/** Optional registered Maestro workspaces lookup override for tests. */
	getRegisteredWorkspaces?: () => readonly RegisteredCrewWorkspace[];
}

/** True only when `encoreFeatures.crew` is explicitly enabled. Read live per call. */
function isCrewEnabled(settingsStore: { get: (key: string) => unknown }): boolean {
	return resolveEncoreFeatures(settingsStore.get('encoreFeatures')).crew === true;
}

let activeRegistrationCleanup: (() => void) | null = null;

/**
 * Register all Encore-gated `crew:*` IPC handlers and forward throttled state/setup events.
 * Idempotent on re-register (removes prior handlers & subscriptions cleanly), zero-load while
 * Crew is disabled, and resilient to window reloads or late `CrewService` initialization.
 * Returns a cleanup function that detaches event subscriptions (used in tests/re-registration).
 */
export function registerCrewHandlers(deps: CrewHandlerDependencies): () => void {
	const { settingsStore, safeSend } = deps;

	if (activeRegistrationCleanup) {
		activeRegistrationCleanup();
		activeRegistrationCleanup = null;
	}

	let disposed = false;
	let attachedService: CrewService | null = null;
	let currentEventUnsub: (() => void) | null = null;
	let directModuleServiceUnsub: (() => void) | null = null;
	let directModuleSubStarted = false;
	const visibleWindowIds = new Set<number>();
	const senderDestroyedCleanups = new Map<number, () => void>();

	const ensureEventForwarding = (candidate?: CrewService | null): void => {
		if (disposed) return;
		const current =
			candidate !== undefined
				? candidate
				: deps.getService
					? deps.getService()
					: getLoadedCrewService();
		if (!current) {
			if (currentEventUnsub) {
				currentEventUnsub();
				currentEventUnsub = null;
				attachedService = null;
			}
			return;
		}
		if (attachedService === current && currentEventUnsub) {
			return;
		}
		if (currentEventUnsub) {
			currentEventUnsub();
			currentEventUnsub = null;
		}
		const unsubState = current.onChange((delta) => {
			if (disposed || !isCrewEnabled(settingsStore)) return;
			safeSend(CREW_IPC_EVENTS.stateChanged, delta);
		});
		const unsubProgress = current.onSetupProgress((event) => {
			if (disposed || !isCrewEnabled(settingsStore)) return;
			safeSend(CREW_IPC_EVENTS.setupProgress, event);
		});
		attachedService = current;
		currentEventUnsub = () => {
			unsubState();
			unsubProgress();
		};
	};

	const ensureDirectServiceSubscriptionWhenEnabled = (): void => {
		if (disposed || directModuleSubStarted || !isCrewEnabled(settingsStore)) return;
		directModuleSubStarted = true;
		void import('../../crew/crew-service')
			.then((mod) => {
				if (disposed) return;
				directModuleServiceUnsub = mod.onCrewServiceChanged((nextService) => {
					ensureEventForwarding(deps.getService ? deps.getService() : nextService);
				});
				ensureEventForwarding(deps.getService ? deps.getService() : mod.getCrewService());
			})
			.catch(() => {
				directModuleSubStarted = false;
			});
	};

	const requireService = async (): Promise<CrewService> => {
		const service = deps.getService ? deps.getService() : await ensureCrewServiceAsync();
		if (!service) {
			throw new Error('CrewServiceUnavailable');
		}
		ensureEventForwarding(service);
		return service;
	};

	const registerGated = <TArgs extends unknown[], TResult>(
		channel: string,
		operation: string,
		handler: (origin: CrewIpcDispatchOrigin, ...args: TArgs) => Promise<TResult> | TResult
	): void => {
		const wrapped = withErrorLogging(
			handlerOpts(operation),
			async (origin: CrewIpcDispatchOrigin, ...args: TArgs) => handler(origin, ...args)
		);
		if (typeof ipcMain.removeHandler === 'function') {
			ipcMain.removeHandler(channel);
		}
		// Encore gate runs OUTSIDE error logging so `'CrewDisabled'` is never
		// logged as an unexpected IPC error and loads zero Crew modules while off.
		ipcMain.handle(channel, async (event, ...args: unknown[]): Promise<TResult> => {
			if (!isCrewEnabled(settingsStore)) {
				throw new Error('CrewDisabled');
			}
			const origin = resolveIpcDispatchOrigin(event);
			return wrapped(origin, ...(args as TArgs));
		});
	};

	// Core Status, Roster, Dossier & Highlights
	registerGated(CREW_IPC_CHANNELS.status, 'status', async (_origin, req?: CrewStatusRequest) =>
		(await requireService()).getStatus(req ?? {})
	);
	registerGated(CREW_IPC_CHANNELS.roster, 'roster', async (_origin, filter?: CrewRosterFilter) =>
		(await requireService()).getRoster(filter ?? {})
	);
	registerGated(CREW_IPC_CHANNELS.dossier, 'dossier', async (_origin, req: CrewDossierRequest) =>
		(await requireService()).getDossier(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.dossierExport,
		'dossierExport',
		async (_origin, req: CrewDossierExportRequest) => (await requireService()).exportDossier(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.highlights,
		'highlights',
		async (_origin, req: CrewHighlightsRequest) => (await requireService()).getHighlights(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.refreshHighlight,
		'refreshHighlight',
		async (_origin, req: CrewRefreshHighlightRequest) =>
			(await requireService()).refreshHighlight(req)
	);

	// Live Tasks & Deterministic UML Graphs
	registerGated(CREW_IPC_CHANNELS.tasks, 'tasks', async (_origin, filter?: CrewTasksFilter) =>
		(await requireService()).listTasks(filter ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.taskGraph,
		'taskGraph',
		async (_origin, req: CrewTaskGraphRequest) => (await requireService()).getTaskGraph(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.diagramExport,
		'diagramExport',
		async (_origin, req: CrewDiagramExportRequest) => (await requireService()).exportDiagram(req)
	);

	// Roster Mutations & Playful Banter (INV-CREW-FUN-01)
	registerGated(
		CREW_IPC_CHANNELS.rosterAction,
		'rosterAction',
		async (_origin, action: CrewRosterAction) => (await requireService()).applyRosterAction(action)
	);
	registerGated(CREW_IPC_CHANNELS.banter, 'banter', async (_origin, req: CrewBanterRequest) =>
		(await requireService()).triggerBanter(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.banterHistory,
		'banterHistory',
		async (_origin, filter?: CrewBanterHistoryFilter) =>
			(await requireService()).getBanterHistory(filter ?? {})
	);

	// Settings, Chaos Drill, Refresh & UI Visibility Pause
	registerGated(CREW_IPC_CHANNELS.settingsGet, 'settingsGet', async () =>
		(await requireService()).getSettings()
	);
	registerGated(
		CREW_IPC_CHANNELS.settingsSet,
		'settingsSet',
		async (origin, patch: CrewSettingsPatch) => {
			if (origin.caller === 'web' && hasLocalInferenceEndpointMutation(patch)) {
				throw new Error('Refused Crew localInference.endpoint mutation from remote web caller');
			}
			return (await requireService()).updateSettings(patch ?? {}, { caller: origin.caller });
		}
	);
	registerGated(CREW_IPC_CHANNELS.flashmobConfigGet, 'flashmobConfigGet', async () =>
		(await requireService()).getFlashMobConfig()
	);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.flashmobConfigSet);
	registerGated(
		CREW_IPC_CHANNELS.flashmobConfigSet,
		'flashmobConfigSet',
		async (origin, patch: CrewFlashMobRuntimeConfigPatch) =>
			(await requireService()).updateFlashMobConfig(patch ?? {}, origin.actor)
	);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.probeLocalInference);
	registerGated(
		CREW_IPC_CHANNELS.probeLocalInference,
		'probeLocalInference',
		async (_origin, req?: CrewLocalInferenceProbeRequest) =>
			(await requireService()).probeLocalInference(req ?? {})
	);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.chaosDrill);
	registerGated(CREW_IPC_CHANNELS.chaosDrill, 'chaosDrill', async () =>
		(await requireService()).runChaosDrill()
	);
	registerGated(CREW_IPC_CHANNELS.refresh, 'refresh', async () =>
		(await requireService()).refresh()
	);
	registerGated(
		CREW_IPC_CHANNELS.resolveWorkspaceHash,
		'resolveWorkspaceHash',
		async (_origin, req?: CrewResolveWorkspaceHashRequest) => resolveCrewWorkspaceHashOnHost(req)
	);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.setVisibility);
	{
		const channel = CREW_IPC_CHANNELS.setVisibility;
		const wrapped = withErrorLogging(
			handlerOpts('setVisibility'),
			async (
				sender: {
					id?: number;
					once?: (event: string, listener: () => void) => void;
					removeListener?: (event: string, listener: () => void) => void;
					off?: (event: string, listener: () => void) => void;
				} | null,
				req?: CrewSetVisibilityRequest
			): Promise<CrewSetVisibilityResult> => {
				const senderId = typeof sender?.id === 'number' ? sender.id : -1;
				const wantsPaused = Boolean(req?.paused);
				if (wantsPaused) {
					visibleWindowIds.delete(senderId);
					const detach = senderDestroyedCleanups.get(senderId);
					if (detach) {
						senderDestroyedCleanups.delete(senderId);
						detach();
					}
				} else {
					visibleWindowIds.add(senderId);
					if (
						sender &&
						typeof sender.once === 'function' &&
						!senderDestroyedCleanups.has(senderId)
					) {
						const onDestroyed = (): void => {
							senderDestroyedCleanups.delete(senderId);
							if (visibleWindowIds.delete(senderId) && !disposed) {
								const svc = deps.getService
									? deps.getService()
									: (attachedService ?? getLoadedCrewService());
								if (svc && isCrewEnabled(settingsStore)) {
									try {
										svc.setVisibilityPaused(visibleWindowIds.size === 0);
									} catch {
										// Best-effort pause re-evaluation on window close
									}
								}
							}
						};
						sender.once('destroyed', onDestroyed);
						senderDestroyedCleanups.set(senderId, () => {
							if (typeof sender.removeListener === 'function') {
								sender.removeListener('destroyed', onDestroyed);
							} else if (typeof sender.off === 'function') {
								sender.off('destroyed', onDestroyed);
							}
						});
					}
				}
				const effectivePaused = visibleWindowIds.size === 0;
				(await requireService()).setVisibilityPaused(effectivePaused);
				return { paused: effectivePaused };
			}
		);
		if (typeof ipcMain.removeHandler === 'function') {
			ipcMain.removeHandler(channel);
		}
		ipcMain.handle(channel, async (event, req?: CrewSetVisibilityRequest) => {
			if (!isCrewEnabled(settingsStore)) {
				throw new Error('CrewDisabled');
			}
			const sender =
				event && typeof event === 'object' && 'sender' in event
					? ((event as { sender?: unknown }).sender as {
							id?: number;
							once?: (ev: string, listener: () => void) => void;
							removeListener?: (ev: string, listener: () => void) => void;
							off?: (ev: string, listener: () => void) => void;
						} | null)
					: null;
			return wrapped(sender, req);
		});
	}

	// Enablement Readiness & One-Click Crew Setup (Post #19)
	registerGated(CREW_IPC_CHANNELS.setupStatus, 'setupStatus', async () =>
		(await requireService()).getSetupStatus()
	);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.setupPreview);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.setupInstall);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.setupUpdate);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.setupCancel);
	registerGated(
		CREW_IPC_CHANNELS.setupPreview,
		'setupPreview',
		async (_origin, opts?: Partial<CrewSetupInstallOptions>) => {
			const merged = { ...DEFAULT_SETUP_INSTALL_OPTIONS, ...opts };
			validateCrewSetupPreset(merged.preset);
			validateCrewAntigravityMode(merged.antigravityMode);
			return (await requireService()).previewSetupInstall(merged);
		}
	);
	registerGated(
		CREW_IPC_CHANNELS.setupInstall,
		'setupInstall',
		async (_origin, opts?: Partial<CrewSetupInstallOptions>) => {
			const merged = { ...DEFAULT_SETUP_INSTALL_OPTIONS, ...opts };
			validateCrewSetupPreset(merged.preset);
			validateCrewAntigravityMode(merged.antigravityMode);
			return (await requireService()).installCrew(merged);
		}
	);
	registerGated(
		CREW_IPC_CHANNELS.setupUpdate,
		'setupUpdate',
		async (_origin, opts?: CrewSetupUpdateOptions) => {
			if (opts?.antigravityMode !== undefined) {
				validateCrewAntigravityMode(opts.antigravityMode);
			}
			return (await requireService()).updateCrew(opts);
		}
	);
	registerGated(CREW_IPC_CHANNELS.setupValidate, 'setupValidate', async () =>
		(await requireService()).validateCrewSetup()
	);
	registerGated(CREW_IPC_CHANNELS.setupCancel, 'setupCancel', async () =>
		(await requireService()).cancelSetupInstall()
	);

	// Phase 6 Operational Control Loop & Watchdog (CP-07-03)
	registerGated(
		CREW_IPC_CHANNELS.draftSquad,
		'draftSquad',
		async (_origin, req?: CrewDraftSquadRequest) => (await requireService()).draftSquad(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.pushbackList,
		'pushbackList',
		async (_origin, req?: CrewPushbackListRequest) =>
			(await requireService()).listPushbacks(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.pushbackResolve,
		'pushbackResolve',
		async (origin, req: CrewPushbackResolveRequest) =>
			(await requireService()).resolvePushback(req, origin.actor)
	);
	registerGated(
		CREW_IPC_CHANNELS.postureGet,
		'postureGet',
		async (_origin, req?: CrewPostureGetRequest) => (await requireService()).getPosture(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.postureSet,
		'postureSet',
		async (origin, req: CrewPostureSetRequest) =>
			(await requireService()).setPosture(req ?? {}, origin.actor)
	);
	registerGated(CREW_IPC_CHANNELS.meterGet, 'meterGet', async (_origin, req?: CrewMeterRequest) =>
		(await requireService()).getMeter(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.watchdogAck,
		'watchdogAck',
		async (_origin, req: CrewWatchdogAckRequest) =>
			(await requireService()).acknowledgeWatchdogAlert(req)
	);

	// Phase 7 Local Analytics, Diff Attribution & Trophy Case (CP-08-03)
	registerGated(
		CREW_IPC_CHANNELS.diffAttribution,
		'diffAttribution',
		async (_origin, req?: CrewDiffAttributionRequest) =>
			(await requireService()).getDiffAttribution(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.validateRepoFilePath,
		'validateRepoFilePath',
		async (_origin, req: CrewValidateRepoFilePathRequest) => {
			const service = await requireService();
			service.assertCrewEnabled();
			const relPath = typeof req?.relPath === 'string' ? req.relPath : '';
			const sshRemoteId =
				typeof req?.sshRemoteId === 'string' && req.sshRemoteId.trim().length > 0
					? req.sshRemoteId.trim()
					: null;
			const workspaces = deps.getRegisteredWorkspaces?.();
			if (!isRegisteredMaestroWorkspaceRoot(req?.repoRoot, { sshRemoteId, workspaces })) {
				return {
					ok: false,
					relPath,
					reason: 'outside_root' as const,
					detail: 'Repository root is not a registered Maestro workspace',
				};
			}
			if (!sshRemoteId) {
				return service.validateRepoFilePath(req);
			}
			const lookupRemote = deps.getSshRemoteById ?? getSshRemoteById;
			const sshRemote = lookupRemote(sshRemoteId);
			if (!sshRemote) {
				return {
					ok: false,
					relPath,
					reason: 'io_error' as const,
					detail: `Unknown SSH remote "${sshRemoteId}"`,
				};
			}
			const validateRemote =
				deps.resolveRepoFilePathRemote ??
				(await import('../../crew/remote-repo-path')).resolveRepoFilePathRemote;
			return validateRemote(req.repoRoot, req.relPath, sshRemote);
		}
	);
	registerGated(
		CREW_IPC_CHANNELS.analyticsQuadrant,
		'analyticsQuadrant',
		async (_origin, req?: CrewAnalyticsRequest) =>
			(await requireService()).getEfficiencyQuadrant(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.analyticsChemistry,
		'analyticsChemistry',
		async (_origin, req?: CrewAnalyticsRequest) =>
			(await requireService()).getChemistryMatrix(req ?? {})
	);
	registerGated(CREW_IPC_CHANNELS.trophies, 'trophies', async (_origin, req: CrewTrophiesRequest) =>
		(await requireService()).getTrophyCase(req)
	);

	// Model Efficacy Analytics & Desktop-Only Harness Profile Overrides (CREW-ME-02)
	registerGated(
		CREW_IPC_CHANNELS.modelEfficacy,
		'modelEfficacy',
		async (_origin, req?: CrewModelEfficacyRequest) =>
			(await requireService()).getModelEfficacyReport(req ?? {})
	);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.modelProfileUpdate);
	markDesktopOnlyChannel(CREW_IPC_CHANNELS.modelProfileReset);
	registerGated(
		CREW_IPC_CHANNELS.modelProfileUpdate,
		'modelProfileUpdate',
		async (_origin, req: CrewModelProfilePatchRequest) =>
			(await requireService()).updateModelProfile(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.modelProfileReset,
		'modelProfileReset',
		async (_origin, req: CrewModelProfileResetRequest | string) => {
			const service = await requireService();
			if (typeof req === 'string') {
				return service.resetModelProfile(req);
			}
			return service.resetModelProfile(req ?? { modelKey: '' });
		}
	);

	// Phase 8 Workflow Reuse & Sanitized Executive Exports (CP-09-02)
	registerGated(
		CREW_IPC_CHANNELS.standupDigest,
		'standupDigest',
		async (_origin, req?: CrewStandupDigestRequest) =>
			(await requireService()).getStandupDigest(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.exportPlaybook,
		'exportPlaybook',
		async (_origin, req: CrewPlaybookExportRequest) =>
			(await requireService()).exportDagAsPlaybook(req)
	);
	registerGated(
		CREW_IPC_CHANNELS.exportReview,
		'exportReview',
		async (_origin, req?: CrewExecutiveReviewRequest) =>
			(await requireService()).exportExecutiveReview(req ?? {})
	);
	registerGated(
		CREW_IPC_CHANNELS.exportYearbook,
		'exportYearbook',
		async (_origin, req?: CrewYearbookRequest) => (await requireService()).exportYearbook(req ?? {})
	);

	// Phase 9 Tier-0 Community Persona Flavor Packs (CP-10-01)
	registerGated(CREW_IPC_CHANNELS.packsList, 'packsList', async () =>
		(await requireService()).listPersonaPacks()
	);
	registerGated(
		CREW_IPC_CHANNELS.packOptIn,
		'packOptIn',
		async (origin, req: CrewPersonaPackToggleRequest) =>
			(await requireService()).setPersonaPackOptIn(req, true, origin.actor)
	);
	registerGated(
		CREW_IPC_CHANNELS.packOptOut,
		'packOptOut',
		async (origin, req: CrewPersonaPackToggleRequest) =>
			(await requireService()).setPersonaPackOptIn(req, false, origin.actor)
	);

	// Phase 9 Cross-Machine Read-Only Federation Crew Mirror (CP-10-02, Floor #7 P0: desktop-only)
	markDesktopOnlyChannel(CREW_FEDERATION_IPC_CHANNELS.federationPeers);
	markDesktopOnlyChannel(CREW_FEDERATION_IPC_CHANNELS.federationSnapshot);
	registerGated(CREW_FEDERATION_IPC_CHANNELS.federationPeers, 'federationPeers', async () =>
		(await requireService()).listFederationPeers()
	);
	registerGated(
		CREW_FEDERATION_IPC_CHANNELS.federationSnapshot,
		'federationSnapshot',
		async (_origin, req: CrewFederationSnapshotRequest) =>
			(await requireService()).getFederationPeerSnapshot(req)
	);

	// Forward throttled state deltas and setup progress events to renderer windows
	// without eagerly importing Crew modules while Crew is disabled.
	const unsubLifecycleChanges = onCrewServiceLifecycleChange((nextService) => {
		if (!isCrewEnabled(settingsStore)) return;
		ensureEventForwarding(deps.getService ? deps.getService() : nextService);
	});
	if (isCrewEnabled(settingsStore)) {
		ensureEventForwarding();
		ensureDirectServiceSubscriptionWhenEnabled();
	}

	const cleanup = (): void => {
		if (disposed) return;
		disposed = true;
		unsubLifecycleChanges();
		if (directModuleServiceUnsub) {
			directModuleServiceUnsub();
			directModuleServiceUnsub = null;
		}
		for (const detach of senderDestroyedCleanups.values()) {
			try {
				detach();
			} catch {
				// Best-effort listener cleanup
			}
		}
		senderDestroyedCleanups.clear();
		visibleWindowIds.clear();
		if (currentEventUnsub) {
			currentEventUnsub();
			currentEventUnsub = null;
		}
		attachedService = null;
		if (activeRegistrationCleanup === cleanup) {
			activeRegistrationCleanup = null;
		}
	};
	activeRegistrationCleanup = cleanup;

	return cleanup;
}
