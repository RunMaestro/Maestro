/**
 * Cue IPC Handlers
 *
 * Provides IPC handlers for the Maestro Cue event-driven automation system:
 * - Engine runtime controls (enable/disable, stop runs)
 * - Status and activity log queries
 * - YAML configuration management (read, write, validate)
 *
 * This module is a thin transport layer: business logic and filesystem I/O
 * live in domain modules (cue-engine, cue-config-repository,
 * pipeline-layout-store). Each handler should be a 1-line delegation.
 */

import { ipcMain } from 'electron';
import * as path from 'path';
import { withIpcErrorLogging, createHandlerOpts } from '../../utils/ipcHandler';
import { cueDebugLog } from '../../../shared/cueDebug';
import { collectPromptFileRefs } from '../../../shared/cue/foreign-subscriptions';
import type { ScheduledTaskAgent } from '../../cue/cue-scheduled-tasks';
import { getLiveSessions, getSessionsStore, getSettingsStore } from '../../stores';
import {
	hostVisibleProjectRoot,
	resolveHostProjectRoot,
} from '../../../shared/hostVisibleProjectRoot';
import type { RenamePipelineResult } from '../../cue/cue-pipeline-rename';
import type { SetCuePipelinesEnabledResult } from '../../cue/cue-pipeline-suspend';
import { captureException } from '../../utils/sentry';
import {
	isEncoreFeatureEnabled,
	requireEncoreFeature,
	type EncoreSettingsReader,
} from '../../../shared/encoreFeatureDefaults';
import { parseCueAutoRunCompletion } from '../../../shared/cue/contracts';
import {
	parseCueOnBattery,
	type CueOnBattery,
	type CueOnBatteryWriteResult,
} from '../../../shared/cue/battery-hold';
import type { CueBatteryList } from '../../../shared/cue/battery-list';
import type { CueEngine } from '../../cue/cue-engine';
import type {
	CueGraphSession,
	CueRunResult,
	CueSessionStatus,
	CueSettings,
} from '../../cue/cue-types';
import type { ClearableCueSettingKey, CueSaveSettingsResult } from '../../../shared/cue/contracts';
import type { CueScreenStatus } from '../../../shared/cue/screen-status';
import type { CueRunProgress, CueRunStory } from '../../../shared/cue/run-story';
import type { CueFleetRunGroup, CueFleetSummary } from '../../../shared/cue/fleet-summary';
import type { PipelineLayoutState } from '../../../shared/cue-pipeline-types';
import type {
	ScheduledTask,
	ScheduledTaskCreateInput,
	ScheduledTaskUpdateInput,
} from '../../../shared/cue/scheduled-tasks';

const LOG_CONTEXT = '[Cue]';

// Helper to create handler options with consistent context
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

/**
 * Every agent, in the shape the scheduled-task module wants. Read straight
 * from the sessions store rather than from `CueEngine.getStatus()`: creating a
 * task must work for an agent that has no cue.yaml yet, and `getStatus()` only
 * knows about agents that already have one. Live agents only: a dormant
 * Pianola (flag off) cannot be given a scheduled task.
 */
function readTaskAgents(): ScheduledTaskAgent[] {
	const stored = getLiveSessions();
	const remotes = getSettingsStore().get('sshRemotes', []);
	return stored.flatMap((session) => {
		if (session.toolType === 'terminal') return [];
		const projectRoot = hostVisibleProjectRoot(session, remotes);
		return projectRoot ? [{ id: session.id, name: session.name, projectRoot }] : [];
	});
}

function filesystemRoot(options: { projectRoot: string; sessionId?: string }): string {
	return resolveHostProjectRoot(
		options.projectRoot,
		getSessionsStore().get('sessions', []),
		getSettingsStore().get('sshRemotes', []),
		options.sessionId
	);
}
/**
 * Ids of every agent on THIS install. A cue.yaml subscription whose owner is
 * not in this set belongs to another machine and must survive every write
 * (see `src/shared/cue/foreign-subscriptions.ts`).
 */
function readKnownAgentIds(): Set<string> {
	const stored = getSessionsStore().get('sessions', []);
	return new Set(stored.map((session) => session.id).filter(Boolean));
}

/** Read a root's cue.yaml text, or `null` when it is missing or unreadable. */
function readExistingCueYaml(
	readCueConfigFileFn: typeof import('../../cue/config/cue-config-repository').readCueConfigFile,
	projectRoot: string
): string | null {
	try {
		return readCueConfigFileFn(projectRoot)?.raw ?? null;
	} catch {
		return null;
	}
}

/**
 * Dependencies required for Cue handler registration
 */
export interface CueHandlerDependencies {
	getCueEngine: () => CueEngine | null;
	/** Read for the `maestroCue` Encore flag: every write refuses while it is off. */
	settingsStore: EncoreSettingsReader;
}

/**
 * Register all Cue IPC handlers.
 *
 * These handlers provide:
 * - Engine status and activity log queries
 * - Runtime engine controls (enable/disable)
 * - Run management (stop individual or all)
 * - YAML configuration management
 */
export function registerCueHandlers(deps: CueHandlerDependencies): void {
	const { getCueEngine } = deps;

	const requireEngine = (): CueEngine => {
		const engine = getCueEngine();
		if (!engine) {
			throw new Error('Cue engine not initialized');
		}
		return engine;
	};

	// A switched-off Cue has no effect: nothing starts the engine, fires a
	// subscription, arms a session's triggers, or writes a cue.yaml, prompt,
	// scheduled task, or layout. `maestro-cli cue` reaches these same channels.
	// Reads, stop/disable, and session removal stay open.
	const requireCue = (): void =>
		requireEncoreFeature(deps.settingsStore, 'maestroCue', 'CueDisabled');

	// Get global Cue settings (merged from engine state)
	ipcMain.handle(
		'cue:getSettings',
		withIpcErrorLogging(handlerOpts('getSettings'), async (): Promise<CueSettings> => {
			return requireEngine().getSettings();
		})
	);

	// Which check screens outside text now (the Safety tab, and
	// `maestro-cli cue quarantine status` through the same reader).
	ipcMain.handle(
		'cue:getScreenStatus',
		withIpcErrorLogging(handlerOpts('getScreenStatus'), async (): Promise<CueScreenStatus> => {
			const { readCueScreenStatus } = await import('../../cue/cue-screen-status');
			return readCueScreenStatus(getCueEngine());
		})
	);

	// Persist global Cue settings to every known cue.yaml on disk + refresh
	// engine in-memory state. Used by Settings → Encore Features → Maestro Cue.
	ipcMain.handle(
		'cue:saveSettings',
		withIpcErrorLogging(
			handlerOpts('saveSettings'),
			async (options: {
				settings: CueSettings;
				clearKeys?: ClearableCueSettingKey[];
			}): Promise<CueSaveSettingsResult> => {
				requireCue();
				const { validateSettings } = await import('../../cue/config/cue-config-validator');
				const validationErrors = validateSettings(options.settings);
				if (validationErrors.length > 0) {
					throw new Error(`Invalid Cue settings: ${validationErrors.join('; ')}`);
				}
				return requireEngine().saveSettings(options.settings, options.clearKeys);
			}
		)
	);

	// Get status of all Cue-enabled sessions
	ipcMain.handle(
		'cue:getStatus',
		withIpcErrorLogging(handlerOpts('getStatus'), async (): Promise<CueSessionStatus[]> => {
			return requireEngine().getStatus();
		})
	);

	// Why the engine is idle while Cue is on. An engine locked out by a peer is
	// indistinguishable from a broken one without this.
	ipcMain.handle(
		'cue:getLeaseBlockedReason',
		withIpcErrorLogging(
			handlerOpts('getLeaseBlockedReason'),
			async (): Promise<string | null> => requireEngine().getLeaseBlockedReason()
		)
	);

	// Get currently active Cue runs
	ipcMain.handle(
		'cue:getActiveRuns',
		withIpcErrorLogging(handlerOpts('getActiveRuns'), async (): Promise<CueRunResult[]> => {
			return requireEngine().getActiveRuns();
		})
	);

	// Where each active run is now, for the status line of its row.
	ipcMain.handle(
		'cue:getActiveRunProgress',
		withIpcErrorLogging(
			handlerOpts('getActiveRunProgress'),
			async (): Promise<CueRunProgress[]> => requireEngine().getActiveRunProgress()
		)
	);

	// What an active run's agent has said and done, for its expanded row.
	ipcMain.handle(
		'cue:getRunStory',
		withIpcErrorLogging(
			handlerOpts('getRunStory'),
			async (options: { runId: string }): Promise<CueRunStory | null> =>
				requireEngine().getRunStory(options.runId)
		)
	);

	// Snapshot the in-flight stdout/stderr for an active Cue run. Returns null
	// when the runId isn't currently active. Powers the dashboard's
	// expand-active-run-row "live logs" UX (renderer polls this while expanded).
	ipcMain.handle(
		'cue:getRunLiveOutput',
		withIpcErrorLogging(
			handlerOpts('getRunLiveOutput'),
			async (options: { runId: string }): Promise<{ stdout: string; stderr: string } | null> => {
				const live = requireEngine().getRunLiveOutput(options.runId);
				if (!live) return null;
				const { CUE_LIVE_OUTPUT_IPC_MAX_BYTES, sliceLiveOutputTail } =
					await import('../../cue/cue-ring-buffer');
				return {
					stdout: sliceLiveOutputTail(live.stdout, CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
					stderr: sliceLiveOutputTail(live.stderr, CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
				};
			}
		)
	);

	// Get activity log (recent completed/failed runs)
	ipcMain.handle(
		'cue:getActivityLog',
		withIpcErrorLogging(
			handlerOpts('getActivityLog'),
			async (options: { limit?: number }): Promise<CueRunResult[]> => {
				return requireEngine().getActivityLog(options?.limit);
			}
		)
	);

	// Fleet summary for the Dashboard tab: runs by hour, upcoming fires,
	// chains and what needs attention. Same call as `maestro-cli cue fleet`.
	ipcMain.handle(
		'cue:getFleetSummary',
		withIpcErrorLogging(handlerOpts('getFleetSummary'), async (): Promise<CueFleetSummary> => {
			return requireEngine().getFleetSummary();
		})
	);

	// What every subscription does on battery, and why: the Battery tab. Same
	// call as `maestro-cli cue battery`.
	ipcMain.handle(
		'cue:getBatteryList',
		withIpcErrorLogging(handlerOpts('getBatteryList'), async (): Promise<CueBatteryList> => {
			return requireEngine().getBatteryList();
		})
	);

	// Set or remove (`null`) a subscription's `on_battery` in its cue.yaml.
	ipcMain.handle(
		'cue:setSubscriptionOnBattery',
		withIpcErrorLogging(
			handlerOpts('setSubscriptionOnBattery'),
			async (options: {
				subscriptionId: string;
				onBattery: CueOnBattery | null;
			}): Promise<CueOnBatteryWriteResult> => {
				requireCue();
				const onBattery = parseCueOnBattery(options.onBattery);
				if (!onBattery && options.onBattery !== null) {
					return { ok: false, error: 'Unknown On battery choice.' };
				}
				return requireEngine().setSubscriptionOnBattery(options.subscriptionId, onBattery);
			}
		)
	);

	// What ran in one window of the fleet chart ("click an hour").
	ipcMain.handle(
		'cue:getFleetHourRuns',
		withIpcErrorLogging(
			handlerOpts('getFleetHourRuns'),
			async (options: {
				startMs: number;
				endMs: number;
				includeHeartbeats: boolean;
			}): Promise<CueFleetRunGroup[]> => {
				return requireEngine().getFleetHourRuns(options);
			}
		)
	);

	// Enable the Cue engine (runtime control)
	ipcMain.handle(
		'cue:enable',
		withIpcErrorLogging(handlerOpts('enable'), async (): Promise<void> => {
			requireCue();
			await requireEngine().start('system-boot');
		})
	);

	// Disable the Cue engine (runtime control)
	ipcMain.handle(
		'cue:disable',
		withIpcErrorLogging(handlerOpts('disable'), async (): Promise<void> => {
			requireEngine().stop();
		})
	);

	// The renderer flips this on visibilitychange. No trigger source reads it:
	// a trigger skipped while the window is hidden is lost. Different from
	// enable/disable, which fully starts/stops the engine.
	ipcMain.handle(
		'cue:setActive',
		withIpcErrorLogging(handlerOpts('setActive'), async (active: boolean): Promise<void> => {
			// Strict type check rather than Boolean(active) coercion. Coercion
			// would silently accept truthy strings / numbers / objects from a
			// misbehaving caller, hiding the bug. withIpcErrorLogging surfaces
			// thrown TypeErrors to Sentry so we get a real signal.
			if (typeof active !== 'boolean') {
				throw new TypeError(
					`cue:setActive expected boolean, got ${typeof active} (${String(active)})`
				);
			}
			const { setCueActive } = await import('../../cue/cue-active-state');
			setCueActive(active);
		})
	);

	// Stop a specific running Cue execution
	ipcMain.handle(
		'cue:stopRun',
		withIpcErrorLogging(
			handlerOpts('stopRun'),
			async (options: { runId: string }): Promise<boolean> => {
				return requireEngine().stopRun(options.runId);
			}
		)
	);

	// Stop all running Cue executions
	ipcMain.handle(
		'cue:stopAll',
		withIpcErrorLogging(handlerOpts('stopAll'), async (): Promise<void> => {
			requireEngine().stopAll();
		})
	);

	// Manually trigger a subscription by name (Run Now)
	ipcMain.handle(
		'cue:triggerSubscription',
		withIpcErrorLogging(
			handlerOpts('triggerSubscription'),
			async (options: {
				subscriptionName: string;
				prompt?: string;
				sourceAgentId?: string;
			}): Promise<boolean> => {
				requireCue();
				return requireEngine().triggerSubscription(
					options.subscriptionName,
					options.prompt,
					options.sourceAgentId
				);
			}
		)
	);

	// An agent's Auto Run ended (fires `autorun.completed` subscriptions). Every
	// Auto Run reports here whether or not Cue is on, so a switched-off or absent
	// engine answers 0 instead of throwing. Returns how many subscriptions fired.
	//
	// The flag is checked BEFORE the engine is asked for: `getCueEngine` builds
	// the engine on first use, and a switched-off Cue must not load it because an
	// Auto Run ended. Answering early leaves nothing a later run could pick up:
	// a launch record is claimed only by the run that launch started, and the
	// engine drops them all when it stops, which turning Cue off makes it do.
	ipcMain.handle(
		'cue:notifyAutoRunCompleted',
		withIpcErrorLogging(
			handlerOpts('notifyAutoRunCompleted'),
			async (report: unknown): Promise<number> => {
				if (!isEncoreFeatureEnabled(deps.settingsStore, 'maestroCue')) return 0;
				const completion = parseCueAutoRunCompletion(report);
				if (!completion) {
					throw new Error('cue:notifyAutoRunCompleted: malformed Auto Run completion');
				}
				return getCueEngine()?.notifyAutoRunCompleted(completion) ?? 0;
			}
		)
	);

	// Get queue status per session
	ipcMain.handle(
		'cue:getQueueStatus',
		withIpcErrorLogging(
			handlerOpts('getQueueStatus'),
			async (): Promise<Record<string, number>> => {
				const queueMap = requireEngine().getQueueStatus();
				const result: Record<string, number> = {};
				for (const [sessionId, count] of queueMap) {
					result[sessionId] = count;
				}
				return result;
			}
		)
	);

	// Get engine metrics snapshot (runsStarted, eventsDropped, etc.)
	ipcMain.handle(
		'cue:getMetrics',
		withIpcErrorLogging(handlerOpts('getMetrics'), async () => {
			return requireEngine().getMetrics();
		})
	);

	// Get fan-in health - stalled trackers > 50% timeout (empty = healthy).
	ipcMain.handle(
		'cue:getFanInHealth',
		withIpcErrorLogging(handlerOpts('getFanInHealth'), async () => {
			return requireEngine().getFanInHealth();
		})
	);

	// Refresh a session's Cue configuration
	ipcMain.handle(
		'cue:refreshSession',
		withIpcErrorLogging(
			handlerOpts('refreshSession'),
			async (options: { sessionId: string; projectRoot: string }): Promise<void> => {
				requireCue();
				await requireEngine().refreshSession(options.sessionId, filesystemRoot(options));
			}
		)
	);

	// Remove a session from Cue tracking
	ipcMain.handle(
		'cue:removeSession',
		withIpcErrorLogging(
			handlerOpts('removeSession'),
			async (options: { sessionId: string }): Promise<void> => {
				requireEngine().removeSession(options.sessionId);
			}
		)
	);

	// Get all sessions with their subscriptions (for graph visualization)
	ipcMain.handle(
		'cue:getGraphData',
		withIpcErrorLogging(handlerOpts('getGraphData'), async (): Promise<CueGraphSession[]> => {
			return requireEngine().getGraphData();
		})
	);

	// ── Scheduled Tasks ──────────────────────────────────────────────────────
	// The clock-driven slice of Cue (time.once / time.scheduled / time.heartbeat),
	// surfaced by the Cue modal's Scheduled Tasks tab. Filesystem work and
	// validation live in `cue-scheduled-tasks.ts`, shared byte-for-byte with
	// `maestro-cli cue schedule` so both surfaces write identical YAML.

	ipcMain.handle(
		'cue:listScheduledTasks',
		withIpcErrorLogging(
			handlerOpts('listScheduledTasks'),
			async (): Promise<{ tasks: ScheduledTask[]; warnings: string[] }> => {
				const { collectScheduledTasks } = await import('../../cue/cue-scheduled-tasks');
				return collectScheduledTasks(readTaskAgents());
			}
		)
	);

	ipcMain.handle(
		'cue:createScheduledTask',
		withIpcErrorLogging(
			handlerOpts('createScheduledTask'),
			async (options: { input: ScheduledTaskCreateInput }): Promise<{ names: string[] }> => {
				requireCue();
				const agent = readTaskAgents().find((entry) => entry.id === options.input.agentId);
				if (!agent) throw new Error(`Agent ${options.input.agentId} not found`);
				const { createScheduledTask } = await import('../../cue/cue-scheduled-tasks');
				const { names } = await createScheduledTask(agent, options.input);
				return { names };
			}
		)
	);

	ipcMain.handle(
		'cue:updateScheduledTask',
		withIpcErrorLogging(
			handlerOpts('updateScheduledTask'),
			async (options: {
				projectRoot: string;
				name: string;
				patch: ScheduledTaskUpdateInput;
			}): Promise<{ updated: boolean; reason?: string }> => {
				requireCue();
				const { updateScheduledTask } = await import('../../cue/cue-scheduled-tasks');
				return updateScheduledTask(filesystemRoot(options), options.name, options.patch);
			}
		)
	);

	ipcMain.handle(
		'cue:cancelScheduledTask',
		withIpcErrorLogging(
			handlerOpts('cancelScheduledTask'),
			async (options: {
				projectRoot: string;
				name: string;
			}): Promise<{ removed: boolean; reason?: string }> => {
				requireCue();
				const { cancelScheduledTask } = await import('../../cue/cue-scheduled-tasks');
				return cancelScheduledTask(filesystemRoot(options), options.name);
			}
		)
	);

	// Read raw YAML content from a session's cue config (checks .maestro/cue.yaml then legacy)
	ipcMain.handle(
		'cue:readYaml',
		withIpcErrorLogging(
			handlerOpts('readYaml'),
			async (options: { projectRoot: string; sessionId?: string }): Promise<string | null> => {
				const { readCueConfigFile } = await import('../../cue/config/cue-config-repository');
				const file = readCueConfigFile(filesystemRoot(options));
				return file ? file.raw : null;
			}
		)
	);

	// Write YAML content to .maestro/cue.yaml (canonical path, creates .maestro/ if needed)
	// Optionally writes external prompt files alongside the YAML.
	//
	// `preserveForeign` (default true) carries every subscription the existing
	// file holds for an agent on ANOTHER install into the written file, so the
	// pipeline editor's full-overwrite save never drops them or prunes their
	// prompt files. Only the raw Edit YAML editor passes false: it shows the
	// whole file and writes exactly what the user typed. The result's `content`
	// is the text now on disk, for the caller's read-back check.
	//
	// `baseContent` is the cue.yaml text the caller's document was built from
	// (`null`: no file existed). When it is given and the file on disk no longer
	// holds it, nothing is written and the result carries `conflict: true`, so an
	// editor opened before another writer changed the file cannot overwrite that
	// change. The body runs synchronously from the read to the write, so no other
	// writer in this process can land in between.
	ipcMain.handle(
		'cue:writeYaml',
		withIpcErrorLogging(
			handlerOpts('writeYaml'),
			async (options: {
				projectRoot: string;
				sessionId?: string;
				content: string;
				promptFiles?: Record<string, string>;
				preserveForeign?: boolean;
				baseContent?: string | null;
			}): Promise<{ changed: boolean; content: string; conflict?: boolean }> => {
				requireCue();
				const projectRoot = filesystemRoot(options);
				cueDebugLog('main:writeYaml:received', {
					projectRoot,
					yamlBytes: options.content.length,
					promptFileCount: Object.keys(options.promptFiles ?? {}).length,
				});
				// Validate prompt-file keys up front so malformed keys abort before
				// touching disk or acquiring the lock.
				const normalizedPromptFiles: Array<[string, string]> = [];
				if (options.promptFiles) {
					const promptsBase = path.resolve(projectRoot, '.maestro/prompts');
					for (const [relativePath, content] of Object.entries(options.promptFiles)) {
						// Reject obviously malformed keys before path.resolve - empty
						// strings would resolve to the project root itself, and
						// pre-normalized `..` segments make the containment check
						// harder to reason about even though resolve normalizes them.
						if (typeof relativePath !== 'string' || relativePath.length === 0) {
							throw new Error('cue:writeYaml: promptFiles key must be a non-empty string');
						}
						if (path.isAbsolute(relativePath)) {
							throw new Error(
								`cue:writeYaml: promptFiles key must be a relative path, got "${relativePath}"`
							);
						}
						// Normalize backslashes to forward-slashes BEFORE path.resolve on
						// non-Windows. A Windows-authored YAML shipping with a key like
						// `prompts\sub.md` would otherwise create a literal file called
						// `prompts\sub.md` on macOS/Linux, silently orphaning the real
						// prompts/ directory next save.
						const normalizedKey =
							path.sep === '/' ? relativePath.replace(/\\/g, '/') : relativePath;
						// Reject both '..' (escapes the prompts dir) and '.' (harmless
						// but ambiguous - `foo/.` and `foo` refer to the same file,
						// so accepting both breaks the keep-set invariant that
						// distinct keys map to distinct files on disk).
						if (
							normalizedKey.split(/[/\\]/).some((segment) => segment === '..' || segment === '.')
						) {
							throw new Error(
								`cue:writeYaml: promptFiles key "${relativePath}" contains "." or ".." segment`
							);
						}
						const target = path.resolve(projectRoot, normalizedKey);
						// Must resolve strictly INSIDE .maestro/prompts/. The earlier
						// check allowed `target === promptsBase` which would attempt
						// to write to the directory path itself.
						if (!target.startsWith(promptsBase + path.sep)) {
							throw new Error(
								`cue:writeYaml: promptFiles key "${relativePath}" resolves outside the .maestro/prompts directory`
							);
						}
						// Must be a .md file. pruneOrphanedPromptFiles only deletes
						// .md files, so accepting other extensions here would let
						// non-markdown junk accumulate forever (it's never on the
						// prune keep-set's enforcement path).
						if (path.extname(target).toLowerCase() !== '.md') {
							throw new Error(`cue:writeYaml: promptFiles key "${relativePath}" must end with .md`);
						}
						normalizedPromptFiles.push([normalizedKey, content]);
					}
				}

				// Parse and validate YAML BEFORE writing any files to disk so
				// malformed or schema-invalid configs cannot overwrite a valid
				// cue.yaml or orphan prompt files.
				const [
					yaml,
					{ validateCueConfig },
					{ withCueYamlLock },
					{
						CueYamlConflictError,
						guardedCueYamlWriteSync,
						lockedCueYamlWriteSync,
						readCurrentCueYaml,
					},
					{
						readCueConfigFile,
						readCuePromptFile,
						pruneOrphanedPromptFiles,
						removeEmptyPromptsDir,
						writeCueConfigFile,
						writeCuePromptFile,
					},
					{ mergeForeignSubscriptions },
				] = await Promise.all([
					import('js-yaml'),
					import('../../cue/cue-yaml-loader'),
					import('../../cue/config/cue-yaml-lock'),
					import('../../cue/cue-yaml-write'),
					import('../../cue/config/cue-config-repository'),
					import('../../cue/config/cue-foreign-preservation'),
				]);

				let parsed:
					| { subscriptions?: Array<Record<string, unknown>>; settings?: Record<string, unknown> }
					| null
					| undefined;
				try {
					parsed = yaml.load(options.content) as
						| { subscriptions?: Array<Record<string, unknown>>; settings?: Record<string, unknown> }
						| null
						| undefined;
				} catch (parseErr) {
					captureException(parseErr, {
						operation: 'cue:writeYaml.parse',
						projectRoot,
					});
					const message = parseErr instanceof Error ? parseErr.message : String(parseErr);
					throw new Error(`cue:writeYaml: invalid YAML: ${message}`);
				}

				const validation = validateCueConfig(parsed);
				if (validation && !validation.valid) {
					throw new Error(
						`cue:writeYaml: invalid Cue configuration: ${validation.errors.join('; ')}`
					);
				}

				return withCueYamlLock(projectRoot, () => {
					// Snapshot what's already on disk BEFORE writing so we can tell the
					// caller whether this save actually changed anything. A pipeline-
					// editor save that only moved nodes (layout) emits byte-identical
					// YAML and prompt files; in that case we skip the rewrites entirely
					// (no mtime bump -> the cue.yaml/prompt watchers don't fire a reload)
					// and report `changed: false` so the renderer skips the engine
					// refresh that would otherwise re-arm triggers and re-execute the
					// pipeline.
					// An unreadable existing file reads as null -> assume changed so the
					// write proceeds and the engine refreshes (conservative default).
					let existingYaml: string | null;
					try {
						existingYaml = readCurrentCueYaml(projectRoot);
					} catch {
						// Unreadable is not absent. A checked save cannot prove its base is
						// still current, so it is a conflict; a null base must not pass here.
						if (options.baseContent !== undefined) {
							cueDebugLog('main:writeYaml:conflict', { projectRoot });
							return { changed: false, content: '', conflict: true };
						}
						existingYaml = null; // unchecked save: assume changed, the write proceeds
					}
					// The document was built from text that is no longer on disk: another
					// writer changed the file since, so refuse rather than overwrite it.
					if (options.baseContent !== undefined && options.baseContent !== existingYaml) {
						cueDebugLog('main:writeYaml:conflict', { projectRoot });
						return { changed: false, content: existingYaml ?? '', conflict: true };
					}
					const content =
						options.preserveForeign === false
							? options.content
							: mergeForeignSubscriptions(existingYaml, options.content, readKnownAgentIds())
									.content;
					const yamlChanged = existingYaml !== content;
					let promptsChanged = false;
					const keepPaths = new Set<string>();
					// Prompt files are written with the cue.yaml write, under the same guard,
					// so a conflict leaves both the YAML and the prompt files unchanged.
					const pendingPromptWrites: Array<[string, string]> = [];

					for (const [normalizedKey, promptContent] of normalizedPromptFiles) {
						// Skip the write when the prompt file already holds identical
						// content - avoids an mtime bump that would wake the prompt
						// watcher and trigger a needless reload/re-execution.
						if (readCuePromptFile(projectRoot, normalizedKey) !== promptContent) {
							pendingPromptWrites.push([normalizedKey, promptContent]);
							promptsChanged = true;
						}
						keepPaths.add(normalizedKey);
					}

					// Every prompt the written YAML references survives the prune,
					// including each positional `fan_out_prompt_files` entry and
					// every file a preserved foreign subscription points at.
					let writtenParsed = parsed;
					if (content !== options.content) {
						try {
							writtenParsed = yaml.load(content) as
								| {
										subscriptions?: Array<Record<string, unknown>>;
										settings?: Record<string, unknown>;
								  }
								| null
								| undefined;
						} catch {
							writtenParsed = parsed;
						}
					}
					const subs = writtenParsed?.subscriptions;
					if (Array.isArray(subs)) {
						for (const ref of collectPromptFileRefs(subs)) {
							if (!path.isAbsolute(ref)) keepPaths.add(ref);
						}
					}

					// Only rewrite cue.yaml when its content actually changed. Writing
					// identical bytes still bumps mtime and wakes the config watcher,
					// which refreshes the session and re-arms its triggers.
					const saveFiles = (): void => {
						for (const [key, text] of pendingPromptWrites) {
							writeCuePromptFile(projectRoot, key, text);
						}
						if (yamlChanged) writeCueConfigFile(projectRoot, content);
					};
					if (yamlChanged || pendingPromptWrites.length > 0) {
						// The check above runs before any write; re-check under the cross-process
						// lock so a CLI or scheduler write landing since then is reported as a
						// conflict. The prompt files and cue.yaml are written under that same guard.
						try {
							if (options.baseContent === undefined) {
								// An unchecked save (the pipeline editor) has no base to compare, but it
								// still takes the cross-process lock so it cannot land between a
								// guarded writer's check and its rename.
								lockedCueYamlWriteSync(projectRoot, saveFiles);
							} else {
								guardedCueYamlWriteSync(projectRoot, options.baseContent, saveFiles);
							}
						} catch (err) {
							if (!(err instanceof CueYamlConflictError)) throw err;
							cueDebugLog('main:writeYaml:conflict', { projectRoot });
							return {
								changed: false,
								content: readExistingCueYaml(readCueConfigFile, projectRoot) ?? '',
								conflict: true,
							};
						}
					}

					try {
						const subList = Array.isArray(writtenParsed?.subscriptions)
							? writtenParsed!.subscriptions!
							: [];
						cueDebugLog('main:writeYaml:parsed', {
							projectRoot,
							parseSucceeded: true,
							validation,
							subscriptionCount: subList.length,
							subscriptions: subList.map((s) => {
								const r = s as Record<string, unknown>;
								return {
									name: r.name,
									event: r.event,
									enabled: r.enabled,
									agent_id: r.agent_id,
									source_session: r.source_session,
									fan_out: r.fan_out,
									forward_output_from: r.forward_output_from,
								};
							}),
							settings: writtenParsed?.settings ?? null,
						});
					} catch (err) {
						cueDebugLog('main:writeYaml:parsed:error', {
							projectRoot,
							message: err instanceof Error ? err.message : String(err),
						});
					}

					const prunedCount = pruneOrphanedPromptFiles(projectRoot, keepPaths).length;
					// If the user saved an empty pipeline state (no prompts left)
					// collapse `.maestro/prompts/` too so the on-disk footprint
					// matches the empty UI. Non-empty dirs are left alone.
					if (keepPaths.size === 0) {
						removeEmptyPromptsDir(projectRoot);
					}

					// `changed` drives whether the renderer refreshes the affected
					// session(s). Deleting an orphaned prompt is itself a content change
					// (a downstream agent's prompt_file vanished), so a prune counts.
					return { changed: yamlChanged || promptsChanged || prunedCount > 0, content };
				});
			}
		)
	);

	// Delete a session's cue.yaml config file. Also prunes every `.md` file
	// under `.maestro/prompts/` (keep-set is empty since there are no
	// subscriptions left to reference any prompt) and removes the prompts
	// directory if it ends up empty. Without this, "Remove Cue configuration"
	// left orphaned prompt files behind and the `.maestro` footprint never
	// shrank.
	//
	// A file that holds subscriptions for an agent on ANOTHER install is never
	// deleted: only this install's subscriptions are removed (the file is left
	// byte-for-byte when it has none), and only prompts no foreign
	// subscription references are pruned. `preservedForeign` counts the
	// subscriptions kept, so the caller can tell "kept on purpose" from "the
	// delete silently failed".
	ipcMain.handle(
		'cue:deleteYaml',
		withIpcErrorLogging(
			handlerOpts('deleteYaml'),
			async (options: {
				projectRoot: string;
				sessionId?: string;
			}): Promise<{ deleted: boolean; preservedForeign: number }> => {
				requireCue();
				const projectRoot = filesystemRoot(options);
				const [
					{ withCueYamlLock },
					{
						deleteCueConfigFile,
						readCueConfigFile,
						pruneOrphanedPromptFiles,
						removeEmptyMaestroDir,
						removeEmptyPromptsDir,
						writeCueConfigFile,
					},
					{ planForeignAwareDelete },
				] = await Promise.all([
					import('../../cue/config/cue-yaml-lock'),
					import('../../cue/config/cue-config-repository'),
					import('../../cue/config/cue-foreign-preservation'),
				]);
				return withCueYamlLock(projectRoot, () => {
					const plan = planForeignAwareDelete(
						readExistingCueYaml(readCueConfigFile, projectRoot),
						readKnownAgentIds()
					);
					if (plan.action === 'keep') {
						return { deleted: false, preservedForeign: plan.foreignCount };
					}
					if (plan.action === 'rewrite') {
						writeCueConfigFile(projectRoot, plan.content);
						pruneOrphanedPromptFiles(projectRoot, plan.keepPromptFiles);
						return { deleted: false, preservedForeign: plan.foreignCount };
					}
					const deleted = deleteCueConfigFile(projectRoot);
					// Run prompt cleanup regardless of whether the yaml file was
					// present - if the user deleted cue.yaml by hand and then
					// invokes this, we still want orphaned prompts cleaned up.
					pruneOrphanedPromptFiles(projectRoot, []);
					removeEmptyPromptsDir(projectRoot);
					// Collapse .maestro/ itself if nothing else lives there.
					removeEmptyMaestroDir(projectRoot);
					return { deleted, preservedForeign: 0 };
				});
			}
		)
	);

	// Rename a pipeline in place, across every cue.yaml it spans.
	//
	// The roots are enumerated here rather than taken from the caller: a
	// cross-agent pipeline is physically N files at N project roots, and the
	// engine is the only side that knows the full set. A caller passing "the
	// root of the agent I clicked" would silently rename half a pipeline.
	ipcMain.handle(
		'cue:renamePipeline',
		withIpcErrorLogging(
			handlerOpts('renamePipeline'),
			async (options: { oldName: string; newName: string }): Promise<RenamePipelineResult> => {
				requireCue();
				const roots = requireEngine()
					.getStatus()
					.map((s) => s.projectRoot)
					.filter((root): root is string => typeof root === 'string' && root.length > 0);
				const { renamePipelineOnDisk } = await import('../../cue/cue-pipeline-rename');
				return renamePipelineOnDisk(roots, options.oldName, options.newName);
			}
		)
	);

	// Suspend (enabled: false) or resume whole pipelines, across every cue.yaml
	// they span. Same disk write `maestro-cli cue suspend|resume` runs. The
	// roots come from every agent on this install, not from the caller, for the
	// same reason as rename above. The touched agents are refreshed right away so
	// the dashboard does not wait on the YAML watcher's debounce. Suspending is a
	// stop, so it stays open while Cue is switched off; resuming arms triggers.
	ipcMain.handle(
		'cue:setPipelinesEnabled',
		withIpcErrorLogging(
			handlerOpts('setPipelinesEnabled'),
			async (options: {
				pipelineNames: string[];
				enabled: boolean;
			}): Promise<SetCuePipelinesEnabledResult> => {
				if (options.enabled) requireCue();
				const agents = readTaskAgents();
				const { setCuePipelinesEnabled } = await import('../../cue/cue-pipeline-suspend');
				const result = await setCuePipelinesEnabled({
					projectRoots: agents.map((agent) => agent.projectRoot),
					pipelineNames: options.pipelineNames,
					enabled: options.enabled,
					knownAgentIds: readKnownAgentIds(),
				});
				const engine = getCueEngine();
				if (engine) {
					const written = new Set(result.rootsWritten);
					for (const agent of agents) {
						if (!written.has(agent.projectRoot)) continue;
						// The write already landed; a failed refresh is reported, not
						// turned into a failed suspend. The YAML watcher catches up.
						void engine.refreshSession(agent.id, agent.projectRoot).catch((error) => {
							void captureException(error, {
								operation: 'cue:setPipelinesEnabled:refresh',
								sessionId: agent.id,
							});
						});
					}
				}
				return result;
			}
		)
	);

	// Validate YAML content as a Cue configuration
	ipcMain.handle(
		'cue:validateYaml',
		withIpcErrorLogging(
			handlerOpts('validateYaml'),
			async (options: { content: string }): Promise<{ valid: boolean; errors: string[] }> => {
				const [yaml, { validateCueConfig }] = await Promise.all([
					import('js-yaml'),
					import('../../cue/cue-yaml-loader'),
				]);
				try {
					const parsed = yaml.load(options.content);
					return validateCueConfig(parsed);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					return { valid: false, errors: [`YAML parse error: ${message}`] };
				}
			}
		)
	);

	// Save pipeline layout (node positions, viewport, selected pipeline)
	ipcMain.handle(
		'cue:savePipelineLayout',
		withIpcErrorLogging(
			handlerOpts('savePipelineLayout'),
			async (options: { layout: PipelineLayoutState }): Promise<void> => {
				requireCue();
				const { savePipelineLayout } = await import('../../cue/pipeline-layout-store');
				savePipelineLayout(options.layout);
			}
		)
	);

	// Load saved pipeline layout
	ipcMain.handle(
		'cue:loadPipelineLayout',
		withIpcErrorLogging(
			handlerOpts('loadPipelineLayout'),
			async (): Promise<PipelineLayoutState | null> => {
				const { loadPipelineLayout } = await import('../../cue/pipeline-layout-store');
				return loadPipelineLayout();
			}
		)
	);
}
