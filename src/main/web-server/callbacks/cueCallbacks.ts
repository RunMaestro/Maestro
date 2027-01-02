import * as path from 'path';
import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { app } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { toCueActivityEntries } from '../../cue/cue-activity-entries';
import { toCueSubscriptionInfos } from '../../cue/cue-subscription-entries';
import {
	createCueBackup,
	deleteCueBackup,
	getCueBackupDiffStatus,
	inspectCueBackup,
	listCueBackups,
	resolveCueBackupIdentifier,
	restoreCueBackupAll,
	restoreCueBackupFile,
} from '../../cue/backup/cue-backup-manager';
import { renamePipelineOnDisk } from '../../cue/cue-pipeline-rename';
import { readCueConfigFile } from '../../cue/config/cue-config-repository';
import { validateSettings } from '../../cue/config/cue-config-validator';
import { validateCueConfig } from '../../cue/cue-yaml-loader';
import {
	createSettingsStorePresetAdapter,
	ensureDesktopCuePolicyService,
} from '../../cue/policy/cue-policy-runtime';
import { requireEncoreFeature } from '../../../shared/encoreFeatureDefaults';
import { resolveHostProjectRoot } from '../../../shared/hostVisibleProjectRoot';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../../utils/real-path-containment';
import type { StoredSession } from '../../stores/types';
import type { CueSettings } from '../../../shared/cue/contracts';
import type { CueTriggerOrigin } from '../../../shared/cue/trigger-origin';

export function registerCueCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		| 'getCueEngine'
		| 'settingsStore'
		| 'sessionsStore'
		| 'getCueStatus'
		| 'getCueGraphData'
		| 'setCueSubscriptionEnabled'
		| 'setCueSubscriptionGate'
		| 'setCueSubscriptionInjectionScreen'
		| 'setCueSubscriptionOnBattery'
		| 'getCueActivityLog'
		| 'triggerCueSubscription'
		| 'getCueSubscriptionTriggerStats'
		| 'getCueFailureStreaks'
		| 'getCueFleet'
		| 'getCueBattery'
	>
): void {
	server.registerCallbacks({
		getCueStatus: async () => {
			if (!deps.getCueStatus) {
				return { enabled: false, leaseBlockedReason: null, battery: null };
			}
			return deps.getCueStatus();
		},

		// Get Cue subscriptions - calls engine directly in the main process.
		getCueSubscriptions: async (sessionId?: string) => {
			if (!deps.getCueGraphData) {
				logger.warn('getCueGraphData dependency not available', 'WebServer');
				return [];
			}
			return toCueSubscriptionInfos(
				deps.getCueGraphData(),
				sessionId,
				deps.getCueSubscriptionTriggerStats?.() ?? [],
				deps.getCueFailureStreaks?.() ?? [],
				deps.getCueStatus?.().battery?.waiting ?? []
			);
		},

		// Toggle Cue subscription - calls engine directly in the main process.
		toggleCueSubscription: async (subscriptionId: string, enabled: boolean) => {
			if (!deps.setCueSubscriptionEnabled) {
				logger.warn('setCueSubscriptionEnabled dependency not available', 'WebServer');
				return false;
			}
			return deps.setCueSubscriptionEnabled(subscriptionId, enabled);
		},

		// Set or remove a subscription's gate - the engine writes cue.yaml, as it
		// does for the toggle above. A missing dependency is an answer the caller
		// can print, not a silent `false`.
		setCueSubscriptionGate: async (subscriptionId, gate) => {
			if (!deps.setCueSubscriptionGate) {
				logger.warn('setCueSubscriptionGate dependency not available', 'WebServer');
				return { ok: false, error: 'Cue gate editing is not available.' };
			}
			return deps.setCueSubscriptionGate(subscriptionId, gate);
		},

		// Set a subscription's prompt-injection screen, through the same engine
		// writer as the gate.
		setCueSubscriptionInjectionScreen: async (subscriptionId, setting) => {
			if (!deps.setCueSubscriptionInjectionScreen) {
				logger.warn('setCueSubscriptionInjectionScreen dependency not available', 'WebServer');
				return { ok: false, error: 'Cue injection screen editing is not available.' };
			}
			return deps.setCueSubscriptionInjectionScreen(subscriptionId, setting);
		},

		// Set whether a subscription waits for power, through the same writer.
		setCueSubscriptionOnBattery: async (subscriptionId, onBattery) => {
			if (!deps.setCueSubscriptionOnBattery) {
				logger.warn('setCueSubscriptionOnBattery dependency not available', 'WebServer');
				return { ok: false, error: 'Cue battery editing is not available.' };
			}
			return deps.setCueSubscriptionOnBattery(subscriptionId, onBattery);
		},

		// Get Cue activity log - calls engine directly in the main process.
		getCueActivity: async (sessionId?: string, limit?: number) => {
			if (!deps.getCueActivityLog) {
				logger.warn('getCueActivityLog dependency not available', 'WebServer');
				return [];
			}
			return toCueActivityEntries(deps.getCueActivityLog(), { sessionId, limit });
		},

		// The Cue Dashboard's fleet summary (and one hour's runs) for `maestro-cli cue fleet`.
		getCueFleet: async (request) => deps.getCueFleet?.(request) ?? null,

		// What every subscription does on battery, for `maestro-cli cue battery`.
		getCueBattery: async () => deps.getCueBattery?.() ?? null,

		// Trigger a Cue subscription by name - calls engine directly in the main process.
		triggerCueSubscription: async (
			subscriptionName: string,
			prompt?: string,
			sourceAgentId?: string,
			origin?: CueTriggerOrigin
		) => {
			if (!deps.triggerCueSubscription) {
				logger.warn('triggerCueSubscription dependency not available', 'WebServer');
				return { success: false };
			}
			return deps.triggerCueSubscription(subscriptionName, prompt, sourceAgentId, origin);
		},

		// Unified Cue CLI parity actions sharing the same main-process services as
		// `src/main/ipc/handlers/cue.ts` and `src/main/ipc/handlers/cue-backup.ts`.
		cueParityAction: async (action, payload, actor) => {
			const requireEngine = () => {
				const engine = deps.getCueEngine?.() ?? null;
				if (!engine) {
					throw new Error('Cue engine not initialized');
				}
				return engine;
			};
			const requireCue = () => {
				requireEncoreFeature(deps.settingsStore, 'maestroCue', 'CueDisabled');
			};
			const backupOpts = () => ({
				backupsDir: path.join(app.getPath('userData'), 'cue-backups'),
			});
			const readStoredSessions = (): StoredSession[] =>
				deps.sessionsStore.get<StoredSession[]>('sessions', []);
			const resolveProjectRootForAgent = (agentId: string): string => {
				const sessions = readStoredSessions();
				const match = sessions.find((s) => s.id === agentId || s.name === agentId);
				if (!match) {
					throw new Error(`Agent "${agentId}" not found`);
				}
				const remotes = deps.settingsStore.get('sshRemotes', []) as Parameters<
					typeof resolveHostProjectRoot
				>[2];
				const root = resolveHostProjectRoot(
					match.projectRoot || match.cwd,
					sessions,
					remotes,
					match.id
				);
				if (!root) {
					throw new Error(`Agent "${match.name}" has no project root`);
				}
				return root;
			};
			const getAllowedProjectRoots = (): string[] => {
				const roots = new Set<string>();
				const sessions = readStoredSessions();
				const remotes = deps.settingsStore.get('sshRemotes', []) as Parameters<
					typeof resolveHostProjectRoot
				>[2];
				for (const s of sessions) {
					const resolved = resolveHostProjectRoot(s.projectRoot || s.cwd, sessions, remotes, s.id);
					if (resolved) roots.add(resolved);
					if (typeof s.projectRoot === 'string' && s.projectRoot.length > 0)
						roots.add(s.projectRoot);
					if (typeof s.cwd === 'string' && s.cwd.length > 0) roots.add(s.cwd);
				}
				const engine = deps.getCueEngine?.() ?? null;
				if (engine) {
					for (const s of engine.getStatus()) {
						if (typeof s.projectRoot === 'string' && s.projectRoot.length > 0) {
							roots.add(s.projectRoot);
						}
					}
				}
				return Array.from(roots);
			};

			switch (action) {
				case 'cue_settings_get': {
					return requireEngine().getSettings();
				}
				case 'cue_screen_status': {
					const { readCueScreenStatus } = await import('../../cue/cue-screen-status');
					return readCueScreenStatus(deps.getCueEngine?.() ?? null);
				}
				case 'cue_settings_set': {
					requireCue();
					const engine = requireEngine();
					const patch =
						payload.settings && typeof payload.settings === 'object'
							? (payload.settings as Partial<CueSettings>)
							: null;
					if (!patch) {
						throw new Error('Missing settings payload');
					}
					const merged: CueSettings = { ...engine.getSettings(), ...patch };
					const errors = validateSettings(merged);
					if (errors.length > 0) {
						throw new Error(`Invalid Cue settings: ${errors.join('; ')}`);
					}
					const result = await engine.saveSettings(merged);
					return {
						settings: engine.getSettings(),
						writtenRoots: result.writtenRoots,
					};
				}
				case 'cue_engine_enable': {
					requireCue();
					const engine = requireEngine();
					await engine.start('system-boot');
					return { enabled: engine.isEnabled() };
				}
				case 'cue_engine_disable': {
					const engine = requireEngine();
					engine.stop();
					return { enabled: engine.isEnabled() };
				}
				case 'cue_run_list': {
					const engine = requireEngine();
					const progress = new Map(engine.getActiveRunProgress().map((p) => [p.runId, p]));
					return engine
						.getActiveRuns()
						.map((run) => ({ ...run, progress: progress.get(run.runId) ?? null }));
				}
				case 'cue_run_show': {
					const runId = typeof payload.runId === 'string' ? payload.runId.trim() : '';
					if (!runId) throw new Error('Missing runId');
					const engine = requireEngine();
					const run = engine.getActiveRuns().find((candidate) => candidate.runId === runId);
					if (!run) return null;
					return {
						run,
						progress: engine.getActiveRunProgress().find((p) => p.runId === runId) ?? null,
						story: engine.getRunStory(runId),
					};
				}
				case 'cue_run_stop': {
					const runId = typeof payload.runId === 'string' ? payload.runId.trim() : '';
					if (!runId) throw new Error('Missing runId');
					const stopped = requireEngine().stopRun(runId);
					return { runId, stopped };
				}
				case 'cue_run_stop_all': {
					const engine = requireEngine();
					const activeBefore = engine.getActiveRuns().length;
					engine.stopAll();
					return { stoppedCount: activeBefore };
				}
				case 'cue_backup_create': {
					const sessions = readStoredSessions();
					return createCueBackup(sessions, {
						...backupOpts(),
						appVersion: app.getVersion(),
					});
				}
				case 'cue_backup_list': {
					return listCueBackups(backupOpts());
				}
				case 'cue_backup_inspect': {
					const id = typeof payload.id === 'string' ? payload.id : '';
					const filePath = resolveCueBackupIdentifier(id, backupOpts());
					const manifest = inspectCueBackup(filePath, backupOpts());
					return { filePath, fileName: path.basename(filePath), manifest };
				}
				case 'cue_backup_diff': {
					const id = typeof payload.id === 'string' ? payload.id : '';
					const filePath = resolveCueBackupIdentifier(id, backupOpts());
					const manifest = inspectCueBackup(filePath, backupOpts());
					const diffStatus = getCueBackupDiffStatus(filePath, backupOpts());
					return { filePath, fileName: path.basename(filePath), manifest, diffStatus };
				}
				case 'cue_backup_restore': {
					const id = typeof payload.id === 'string' ? payload.id : '';
					const filePath = resolveCueBackupIdentifier(id, backupOpts());
					if (
						payload.relativePath !== undefined &&
						(typeof payload.relativePath !== 'string' || payload.relativePath.trim().length === 0)
					) {
						throw new Error('relativePath must be a non-empty string when provided');
					}
					const relativePath =
						typeof payload.relativePath === 'string' ? payload.relativePath.trim() : undefined;
					if (relativePath) {
						const manifest = inspectCueBackup(filePath, backupOpts());
						const requestedWorkspace =
							typeof payload.workspaceId === 'string' && payload.workspaceId.trim().length > 0
								? payload.workspaceId.trim()
								: undefined;
						let workspaceId = requestedWorkspace;
						if (!workspaceId) {
							const matching = manifest.workspaces.filter((ws) =>
								ws.files.some((f) => f.relativePath === relativePath)
							);
							if (matching.length === 0) {
								throw new Error(
									`File "${relativePath}" not found in backup ${path.basename(filePath)}`
								);
							}
							if (matching.length > 1) {
								const ids = matching.map((ws) => `${ws.id} (${ws.cwd})`).join(', ');
								throw new Error(
									`File "${relativePath}" exists in multiple workspaces (${ids}); pass --workspace <id>`
								);
							}
							workspaceId = matching[0].id;
						}
						await restoreCueBackupFile(filePath, workspaceId, relativePath, backupOpts());
						return {
							mode: 'file' as const,
							filePath,
							fileName: path.basename(filePath),
							workspaceId,
							relativePath,
							written: 1,
							skipped: [],
						};
					}
					const restored = await restoreCueBackupAll(filePath, backupOpts());
					return {
						mode: 'all' as const,
						filePath,
						fileName: path.basename(filePath),
						...restored,
					};
				}
				case 'cue_backup_delete': {
					const id = typeof payload.id === 'string' ? payload.id : '';
					const filePath = resolveCueBackupIdentifier(id, backupOpts());
					deleteCueBackup(filePath, backupOpts());
					return { deleted: true, filePath, fileName: path.basename(filePath) };
				}
				case 'cue_pipeline_rename': {
					requireCue();
					const oldName = typeof payload.oldName === 'string' ? payload.oldName : '';
					const newName = typeof payload.newName === 'string' ? payload.newName : '';
					if (!oldName || !newName) {
						throw new Error('Missing oldName or newName');
					}
					const engine = requireEngine();
					const roots = new Set<string>();
					for (const s of engine.getStatus()) {
						if (typeof s.projectRoot === 'string' && s.projectRoot.length > 0) {
							roots.add(s.projectRoot);
						}
					}
					for (const s of readStoredSessions()) {
						const root = s.projectRoot || s.cwd;
						if (typeof root === 'string' && root.length > 0) {
							roots.add(root);
						}
					}
					return renamePipelineOnDisk(Array.from(roots), oldName, newName);
				}
				case 'cue_config_show': {
					let projectRoot =
						typeof payload.projectRoot === 'string' && payload.projectRoot.trim().length > 0
							? payload.projectRoot.trim()
							: undefined;
					if (
						!projectRoot &&
						typeof payload.agentId === 'string' &&
						payload.agentId.trim().length > 0
					) {
						projectRoot = resolveProjectRootForAgent(payload.agentId.trim());
					}
					if (!projectRoot) {
						throw new Error('Missing agentId or projectRoot');
					}
					const file = readCueConfigFile(projectRoot);
					return {
						projectRoot,
						configPath: file ? file.filePath : null,
						exists: file !== null,
						raw: file ? file.raw : null,
					};
				}
				case 'cue_config_validate': {
					let projectRoot =
						typeof payload.projectRoot === 'string' && payload.projectRoot.trim().length > 0
							? payload.projectRoot.trim()
							: undefined;
					let configPath: string | null =
						typeof payload.filePath === 'string' && payload.filePath.trim().length > 0
							? payload.filePath.trim()
							: null;
					let rawContent = typeof payload.content === 'string' ? payload.content : null;

					if (
						!projectRoot &&
						!rawContent &&
						!configPath &&
						typeof payload.agentId === 'string' &&
						payload.agentId.trim().length > 0
					) {
						projectRoot = resolveProjectRootForAgent(payload.agentId.trim());
					}
					if (rawContent === null) {
						if (configPath) {
							const targetConfigPath = path.isAbsolute(configPath)
								? path.resolve(configPath)
								: projectRoot
									? path.resolve(projectRoot, configPath)
									: path.resolve(configPath);
							let readConfigPath = targetConfigPath;
							if (!actor.cli) {
								const allowedRoots = getAllowedProjectRoots();
								const realTarget = realpathThroughAncestor(targetConfigPath);
								const foldedTarget = foldPathCase(realTarget);
								const withinAllowedRoot = allowedRoots.some((root) =>
									isPathWithin(foldedTarget, foldPathCase(realpathThroughAncestor(root)))
								);
								const withinExplicitRoot =
									!projectRoot ||
									isPathWithin(foldedTarget, foldPathCase(realpathThroughAncestor(projectRoot)));
								if (!withinAllowedRoot || !withinExplicitRoot) {
									throw new Error(
										'Access denied: filePath must be contained within an allowed project or agent root'
									);
								}
								readConfigPath = realTarget;
							}
							if (!fs.existsSync(readConfigPath)) {
								throw new Error(`Cue config file not found: ${configPath}`);
							}
							rawContent = fs.readFileSync(readConfigPath, 'utf-8');
							configPath = targetConfigPath;
							if (!projectRoot) {
								const dir = path.dirname(targetConfigPath);
								projectRoot = path.basename(dir) === '.maestro' ? path.dirname(dir) : dir;
							}
						} else if (projectRoot) {
							const file = readCueConfigFile(projectRoot);
							if (!file) {
								throw new Error(`No .maestro/cue.yaml found in ${projectRoot}`);
							}
							configPath = file.filePath;
							rawContent = file.raw;
						} else {
							throw new Error('Missing content, filePath, projectRoot, or agentId');
						}
					}

					let parsed: unknown;
					try {
						parsed = yaml.load(rawContent);
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						return {
							valid: false,
							errors: [`YAML parse error: ${message}`],
							policyEvaluation: null,
							configPath,
							projectRoot: projectRoot ?? null,
						};
					}

					const validation = validateCueConfig(parsed);
					const policyService = await ensureDesktopCuePolicyService({
						useWorker: true,
						presetStore: createSettingsStorePresetAdapter(deps.settingsStore),
					});
					const parsedObj =
						parsed && typeof parsed === 'object' && !Array.isArray(parsed)
							? (parsed as {
									settings?: CueSettings;
									subscriptions?: Array<Record<string, unknown>>;
								})
							: {};
					const rawSessionId =
						typeof payload.sessionId === 'string' && payload.sessionId.trim().length > 0
							? payload.sessionId.trim()
							: undefined;
					const rawAgentId =
						typeof payload.agentId === 'string' && payload.agentId.trim().length > 0
							? payload.agentId.trim()
							: undefined;
					const resolvedSessionId =
						rawSessionId ??
						(rawAgentId
							? (readStoredSessions().find((s) => s.id === rawAgentId || s.name === rawAgentId)
									?.id ?? rawAgentId)
							: undefined);
					const policyEvaluation = await policyService.evaluateConfig({
						chokePoint: 'config-load',
						actorSurface: actor.cli ? 'cli-ws' : 'web-desktop',
						projectRoot,
						...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
						yamlText: rawContent,
						config: {
							settings: (parsedObj.settings ?? {}) as Partial<CueSettings> &
								Record<string, unknown>,
							subscriptions: Array.isArray(parsedObj.subscriptions)
								? (parsedObj.subscriptions as NonNullable<
										Parameters<typeof policyService.evaluateConfig>[0]['config']
									>['subscriptions'])
								: [],
						},
					});
					const policyBlocking = policyEvaluation.violations.filter((v) => v.outcome !== 'warn');
					return {
						valid: validation.valid && policyBlocking.length === 0,
						schemaValid: validation.valid,
						errors: validation.errors,
						policyEvaluation,
						configPath,
						projectRoot: projectRoot ?? null,
					};
				}
				default:
					throw new Error(`Unsupported Cue parity action: ${action}`);
			}
		},
	});
}
