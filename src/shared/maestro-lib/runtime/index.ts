/**
 * `createMaestroRuntime()`: the object that owns writes to a Maestro data
 * directory when no desktop does.
 *
 * It composes the paths, the data-dir lock, store I/O, the agent repository, the
 * process registry, and the event bus, and implements the agent, group, tab, and
 * settings parts of `MaestroClient` in process (`./client`). Wrappers hold it: the
 * TUI directly, `maestro-cli host` behind the bridge (Phase 7), Electron main
 * behind a setting (Phase 9). It has no network in it.
 *
 * lib-D2: the runtime owns writes, process lifetime, and events. It does not own
 * completion policy, stream interpretation, or outcomes; those stay with the
 * callers that consume its events.
 *
 * Design: `Plans/maestro-tui-runtime.md`, sections 2 and 3 (the start rule).
 */

import * as fs from 'fs/promises';
import { mkdirSync, realpathSync, statSync } from 'fs';
import * as os from 'os';

import { createSleepTracker } from '../../sleepTracking';
import { createAgentRepository } from '../agents/repository';
import type { RepositoryLoadFailure } from '../agents/repository';
import type { RuleContext, TabDefaults } from '../agents/rules';
import { createEventBus } from '../client/event-bus';
import type { HostInfo, MaestroClient } from '../client/types';
import { logger, setMaestroLibImageRefResolver } from '../host';
import { grokInstallationId } from '../grok/host-seams';
import { createGroupChatTurnMetrics } from '../groupchat/turn-metrics';
import type { BinaryDetectionResult } from '../launch/path-prober';
import { assertUserDataDirExists, type UserDataDirOptions } from '../paths/userDataDir';
import { resolveMaestroPaths, type MaestroPaths } from '../paths/resolve';
import { readAgentConfigsStore } from '../store/read-stores';
import { errorText } from '../../serializeError';
import { createSessionImageStore, type SessionImageStore } from '../store/session-images';
import { createRuntimeClient, type RuntimePhase } from './client';
import {
	acquireDataDirLock,
	type DataDirLockDeps,
	type DataDirRefusal,
	type RuntimeLockInfo,
	type RuntimeLockMode,
} from './data-dir-lock';
import { createBackgroundTurns, type BackgroundTurnDeps } from './background-turns';
import { createRuntimeConsults } from './consults';
import { createRuntimeGroupChats } from './group-chats';
import { createRuntimeHistory, type SharedHistoryIdentity } from './history';
import { createProcessRegistry } from './processes';
import { createRuntimeAutoDrive } from './auto-drive';
import { createRuntimeAutoRun, type RuntimeAutoRun } from './autorun';
import { createProviderLister } from './providers';
import { createRuntimeMessageDelete } from './message-delete';
import { createRuntimePianola, type RuntimePianolaDeps } from './pianola';
import { closeInterruptedShellCards, createRuntimeShellCommands } from './shell-commands';
import { watchSettingsFile, type WatchDirectory } from './settings-watch';
import { createRuntimeTurns, type RuntimeTurnDeps, type RuntimeTurnOptions } from './turns';

const LOG_CONTEXT = '[MaestroRuntime]';

/** Test seams: the lock's clock, pid, and probes, plus the rest of the runtime's outside world. */
export type RuntimeDeps = DataDirLockDeps & {
	/** Ids, clock, and randomness for new records. */
	rules: Partial<RuleContext>;
	/** Why a local working directory cannot be used, or null. */
	checkCwd(cwd: string): string | null;
	/** The settings a new tab starts from. */
	readTabDefaults(): Promise<TabDefaults>;
	/** Is this provider binary, or the custom path set for it, runnable? */
	probeBinary(binaryName: string, customPath?: string): Promise<BinaryDetectionResult>;
	/** Watches the settings directory. */
	watchDirectory: WatchDirectory;
	/** The seams of the turn service: the provider launch and the probes a turn makes. */
	turns: Partial<RuntimeTurnDeps>;
	/** The seams of the group chat and consult runner: the provider launch and the binary probe. */
	background: Partial<BackgroundTurnDeps>;
	/** The seams of the consult service: the shortest wait a caller may ask for. */
	consults: { minTimeoutMs?: number };
	/** The seams of headless host Pianola: optional test turn reader. */
	pianola: RuntimePianolaDeps;
};

export interface MaestroRuntimeOptions {
	/** The user data dir the caller resolved (`resolveUserDataDir`, `--data-dir`, `--dev`). Never read from the environment here. */
	dataDir: string;
	/** Where agent configs live in a dev run. Default: the production directory `dataDir` maps to. */
	productionDataDir?: string;
	/** Who hosts, written into the lock: `tui` (Phase 5), `host` (Phase 7), `desktop` (Phase 9). */
	mode: RuntimeLockMode;
	/** Create `dataDir` when it does not exist. Default false: a guessed directory must not become an empty database. */
	createDataDir?: boolean;
	/** Host on a `customSyncPath` anyway (a pid lock cannot see another machine). Default false. */
	allowSyncedDataDir?: boolean;
	/** Quarantine a corrupt sessions or groups file and start from defaults. Default false: refuse. */
	quarantineCorruptStores?: boolean;
	/** What the runtime needs to run turns: the SQLite loader, the CLI script, the bundled prompts. */
	turns?: RuntimeTurnOptions;
	/**
	 * Take part in the shared History of each agent's project (`.maestro/history/`) as this
	 * identity: a host's own entries are copied there, and the other writers' are read back with
	 * the agent's. Absent (the TUI): the agent's own History only.
	 */
	sharedHistory?: SharedHistoryIdentity;
	deps?: Partial<RuntimeDeps>;
}

export type RuntimeRefusal =
	| DataDirRefusal
	| { reason: 'data-dir-missing'; tried: string[]; message: string }
	| { reason: 'synced-data-dir'; syncDir: string; message: string }
	| RepositoryLoadFailure;

export type RuntimeStart =
	| { ok: true; runtime: MaestroRuntime }
	| { ok: false; refusal: RuntimeRefusal };

export interface MaestroRuntime extends MaestroClient {
	readonly paths: MaestroPaths;
	/** What this process wrote into `maestro-runtime.lock`. */
	readonly lock: RuntimeLockInfo;
	/**
	 * The Auto Runs in flight, for a host that reports them (`host status`, the refusal to stop with
	 * work in flight) and replays them to a client that connects mid-run.
	 */
	readonly runs: Pick<RuntimeAutoRun, 'activeRuns' | 'latestState'>;
	/** Chat turns running now. With the rest, the work `host stop` refuses to cut off. */
	turnsInFlight(): number;
	/**
	 * The agent's tabs with a process running now, and when each started (epoch ms). A host lays
	 * this over every agent record it sends (`withLiveTabState`), because the stored tab state is
	 * never busy: a client that attaches mid-turn still sees the tab working.
	 */
	liveTabs(agentId: string): ReadonlyMap<string, number>;
	/** The agent's tabs whose failed turn this host retries itself, laid over its records the same way. */
	retryingTabs(agentId: string): ReadonlySet<string>;
	/** Whether this host answers the turns of its agents that have Auto Drive on (`./auto-drive`). */
	autoDrives(): boolean;
	/** Group chats whose moderator or a participant is working (GD24). */
	roundsInFlight(): number;
	/** Consults waiting on another agent's answer (GD24). */
	consultsInFlight(): number;
	/** The agents with a turn running now, by name, for a hand-over that shows what it waits for. */
	busyAgents(): Array<{ agentId: string; name: string }>;
	/** An agent's name, for the same report. */
	agentName(agentId: string): string | undefined;
	/**
	 * Start no new chat turn and no new Auto Run while `held`: messages wait, on disk, and what runs
	 * now finishes. For a host that hands its data directory to the desktop. Consults and group chat
	 * rounds go on, because the work that finishes may be waiting on one.
	 */
	holdNewWork(held: boolean): void;
	/** Whether this headless host drives finished Pianola turns for `agentId`. */
	pianolaDrives(agentId: string): boolean;
}

/** What the status bar prints after `host: `. */
function hostLabel(mode: RuntimeLockMode, pid: number): string {
	switch (mode) {
		case 'tui':
			return 'this TUI';
		case 'host':
			return `this host (pid ${pid})`;
		case 'desktop':
			return `this desktop (pid ${pid})`;
	}
}

/** The refusal for a directory that is not there (or not a directory), with the message the CLI gives. */
function missingDataDir(userDataDir: string, env: UserDataDirOptions['env']): RuntimeRefusal {
	let message = `Maestro data directory not found at ${userDataDir}.`;
	try {
		assertUserDataDirExists(userDataDir, { env });
	} catch (error) {
		message = errorText(error);
	}
	return { reason: 'data-dir-missing', tried: [userDataDir], message };
}

async function isDirectory(dir: string): Promise<boolean> {
	try {
		return (await fs.stat(dir)).isDirectory();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return false;
		throw error;
	}
}

/**
 * Start a runtime on `options.dataDir`, or say why not. The first failing step
 * refuses and nothing is written before the lock is held (the start rule, section
 * 3 of the design).
 */
/**
 * The runtime's session image store over `paths.sessionImagesDir` (created on first use), registered
 * as the library's image ref resolver so a spawn can read a stored image back.
 */
function createRuntimeImageStore(paths: MaestroPaths): SessionImageStore {
	let ready = false;
	const store = createSessionImageStore(() => {
		if (!ready) {
			mkdirSync(paths.sessionImagesDir, { recursive: true });
			ready = true;
		}
		return paths.sessionImagesDir;
	});
	setMaestroLibImageRefResolver(store.resolveToBytesSync);
	return store;
}

export async function createMaestroRuntime(options: MaestroRuntimeOptions): Promise<RuntimeStart> {
	const deps = options.deps ?? {};
	const env = { MAESTRO_USER_DATA: options.dataDir };
	const paths = resolveMaestroPaths({
		env,
		...(options.productionDataDir ? { productionDataPath: options.productionDataDir } : {}),
	});

	// B: the directory is there. Creating one is the caller's explicit choice.
	try {
		if (!(await isDirectory(paths.userDataDir))) {
			if (!options.createDataDir) {
				return { ok: false, refusal: missingDataDir(paths.userDataDir, env) };
			}
			await fs.mkdir(paths.userDataDir, { recursive: true });
		}
	} catch (error) {
		return {
			ok: false,
			refusal: {
				reason: 'data-dir-missing',
				tried: [paths.userDataDir],
				message: `Cannot use ${paths.userDataDir}: ${errorText(error)}`,
			},
		};
	}

	// C: a synced directory is shared with machines this lock cannot see (risk R3).
	if (paths.syncDirSource === 'customSyncPath' && !options.allowSyncedDataDir) {
		return {
			ok: false,
			refusal: {
				reason: 'synced-data-dir',
				syncDir: paths.syncDir,
				message: `Settings and agents sync through ${paths.syncDir}. A lock on this machine cannot see another one writing there, so it is not hosted headless.`,
			},
		};
	}

	// D, E, F: a live desktop or host, then the lock, then a second look for a desktop.
	const locked = acquireDataDirLock(paths, options.mode, deps);
	if (!locked.ok) return { ok: false, refusal: locked.refusal };
	const lock = locked.lock;

	const bus = createEventBus(LOG_CONTEXT);
	const registry = createProcessRegistry();
	let phase: RuntimePhase = 'open';
	let fencedText = 'Another Maestro took over this data directory.';
	/** Filled in once the runtime is up; the fence and the shutdown both close them. */
	const running: { stopHeartbeat?: () => void; settingsWatcher?: { close(): void } } = {};

	/** Lost the directory: no more writes, stop what the runtime started, tell the listeners (RT11). */
	const fenceRuntime = (reason: string): void => {
		if (phase !== 'open') return;
		phase = 'fenced';
		fencedText = reason;
		repository.fence(reason);
		running.stopHeartbeat?.();
		running.settingsWatcher?.close();
		pianola.dispose();
		consults.dispose();
		groupChats.stopAll().catch((error) => {
			logger.warn(
				`Stopping group chats after losing the data directory failed: ${errorText(error)}`,
				LOG_CONTEXT
			);
		});
		autoRun.stopAll().catch((error) => {
			logger.warn(
				`Stopping Auto Runs after losing the data directory failed: ${errorText(error)}`,
				LOG_CONTEXT
			);
		});
		registry.stopAll().catch((error) => {
			logger.warn(
				`Stopping processes after losing the data directory failed: ${errorText(error)}`,
				LOG_CONTEXT
			);
		});
		bus.emit({ type: 'host.lost', reason });
	};

	/** Is this process still the data directory's writer? Losing it fences the whole runtime. */
	const fence = () => {
		const verdict = lock.verify();
		if (!verdict.ok) fenceRuntime(verdict.reason);
		return verdict;
	};

	// The data directory's image store, the folder the desktop uses (`<syncDir>/session-images`). A
	// pasted image is kept there and its ref on the transcript and the queue, as on the desktop, and a
	// provider spawn reads a ref back through the resolver registered here (M10).
	const images = createRuntimeImageStore(paths);

	const repository = createAgentRepository({
		paths,
		bus,
		images,
		processes: registry,
		fence,
		quarantineCorruptStores: options.quarantineCorruptStores,
		context: deps.rules,
		readTabDefaults: deps.readTabDefaults,
		checkCwd: deps.checkCwd,
	});

	try {
		if (paths.syncDir !== paths.userDataDir) await fs.mkdir(paths.syncDir, { recursive: true });
		const loaded = await repository.load();
		if (!loaded.ok) {
			lock.release();
			return { ok: false, refusal: loaded.failure };
		}
	} catch (error) {
		lock.release();
		return {
			ok: false,
			refusal: {
				reason: 'lock-failed',
				file: lock.file,
				detail: errorText(error),
				message: `Could not start on ${paths.userDataDir}: ${errorText(error)}`,
			},
		};
	}

	running.stopHeartbeat = lock.startHeartbeat(fenceRuntime);
	running.settingsWatcher = watchSettingsFile({
		file: paths.settingsFile,
		onChange: (keys) => bus.emit({ type: 'settings.changed', keys }),
		watch: deps.watchDirectory,
	});

	const listProviders = createProviderLister({
		readCustomPaths: () => {
			const configs = readAgentConfigsStore(paths.agentConfigsFile);
			const out: Record<string, string | undefined> = {};
			if (configs.status !== 'ok') return out;
			for (const [id, config] of Object.entries(configs.data.configs ?? {})) {
				const customPath = (config as { customPath?: unknown }).customPath;
				if (typeof customPath === 'string') out[id] = customPath;
			}
			return out;
		},
		probe: deps.probeBinary,
		now: deps.now,
	});

	// The run has the chat queue looked at again when it starts holding the tree (a hand-over ends,
	// U9) and releases what it held back when it ends, and the turn service asks whether a run holds
	// an agent: each needs the other, so the run reaches `turns`, declared below, only when a run
	// starts or ends.
	// One History writer for every kind of turn, so each entry is copied to the project's shared
	// History the same way, whether a chat turn, an Auto Run task, or a consult wrote it.
	const history = createRuntimeHistory({
		paths,
		repository,
		fence,
		...(options.sharedHistory ? { shared: options.sharedHistory } : {}),
		// A synopsis is written after its turn's end: a client that read the History then reads again.
		onChanged: (agentId) => bus.emit({ type: 'history.changed', agentId }),
	});
	const historyWriter = history.writer;

	let newWorkHeld = false;
	const autoRun = createRuntimeAutoRun({
		paths,
		repository,
		bus,
		registry,
		fence,
		historyWriter,
		options: options.turns,
		deps: { probeBinary: deps.probeBinary, ...deps.turns },
		holdsAll: () => newWorkHeld,
		onRunEnded: (agentId) => turns.drain(agentId),
		onRunStarted: (agentId) => turns.drain(agentId),
	});
	// The host identity a Grok native session is bound to, computed as the desktop computes it.
	const grokInstallation = grokInstallationId({
		hostname: os.hostname(),
		productionDataDir: paths.productionDataDir,
	});
	const turns = createRuntimeTurns({
		paths,
		repository,
		images,
		bus,
		registry,
		fence,
		historyWriter,
		rules: deps.rules,
		autoRunHolds: (agentId) => autoRun.holds(agentId),
		holdsAll: () => newWorkHeld,
		options: {
			...options.turns,
			grokLaunchScope: options.turns?.grokLaunchScope ?? {
				local: {
					homedir: () => os.homedir(),
					realpath: (directory) => fs.realpath(directory),
					stat: (directory) => fs.stat(directory),
					realpathSync: (directory) => {
						const resolved = realpathSync(directory);
						return statSync(resolved).isDirectory() ? resolved : '';
					},
					isExpectedError: (error) =>
						['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR'].includes(
							(error as NodeJS.ErrnoException | null)?.code ?? ''
						),
					installationId: () => grokInstallation,
				},
				// The headless host has no qualified SSH directory observer. Unknown
				// scope must refuse resume; an SSH config alias is not a host identity.
				remote: {
					observe: async () => ({
						success: false,
						errorCode: 'unavailable',
						error: 'This host cannot observe Grok SSH launch ownership.',
					}),
					qualify: async () => undefined,
					isExpectedError: () => false,
				},
			},
		},
		deps: { probeBinary: deps.probeBinary, ...deps.turns },
	});

	// Group chats and consults: the processes a round and a question are made of (GD20). The metrics are
	// one instance because the spawn path starts a turn's clock and the engine finishes it.
	const sleepTracker = createSleepTracker();
	const groupChatMetrics = createGroupChatTurnMetrics({
		spans: { begin: sleepTracker.beginSpan, elapsedMs: sleepTracker.elapsedMs },
	});
	const background = createBackgroundTurns({
		paths,
		registry,
		host: options.turns ?? {},
		beginTurn: groupChatMetrics.begin,
		deps: { probeBinary: deps.probeBinary, ...deps.background },
	});
	const groupChats = createRuntimeGroupChats({
		paths,
		repository,
		bus,
		registry,
		fence,
		background,
		metrics: groupChatMetrics,
		autoRun,
		options: options.turns,
	});
	const consults = createRuntimeConsults({
		paths,
		repository,
		registry,
		fence,
		historyWriter,
		background,
		rules: deps.rules,
		// Where the prompts and the CLI script are, as the chat turns are told.
		...(options.turns ? { options: options.turns } : {}),
		// `/btw` forks one of this host's tabs, which is the chat turns' work.
		sideQuestions: turns.sideQuestions,
		agentRuns: turns.agentRuns,
		...(deps.consults?.minTimeoutMs !== undefined
			? { minTimeoutMs: deps.consults.minTimeoutMs }
			: {}),
	});
	const pianola = createRuntimePianola({
		paths,
		repository,
		bus,
		turns: turns.api,
		background,
		promptOptions: options.turns,
		isTabBusy: (agentId, tabId) =>
			registry.runningTabs(agentId).has(tabId) || turns.retryingTabs(agentId).has(tabId),
		deps: deps.pianola,
	});

	// Unattended, so only a detached host does it: a TUI has a person in front of it.
	const autoDrive =
		options.mode === 'host'
			? createRuntimeAutoDrive({
					paths,
					repository,
					bus,
					models: turns.helperModels,
					turns: turns.api,
					isTabBusy: turns.isTabBusy,
				})
			: undefined;

	// NF-7: a crash or a plain exit must not leave a held lock or an orphan it could have stopped.
	const onExit = (): void => {
		registry.terminateAllNow();
		lock.release();
	};
	process.once('exit', onExit);

	let shutdownDone: Promise<void> | undefined;
	const shutdown = (): Promise<void> => {
		shutdownDone ??= (async () => {
			phase = 'closed';
			running.stopHeartbeat?.();
			running.settingsWatcher?.close();
			try {
				// Nothing new starts; the turns that run are stopped and finish recording themselves
				// (their records are repository commands), and only then is the write queue drained.
				autoDrive?.dispose();
				pianola.dispose();
				turns.dispose();
				// Rounds first: stopping one records how it ended in the chat's log while the lock is
				// still held. Then the runs (History, stats), then every process that is left, a
				// consult's included.
				consults.dispose();
				await groupChats.stopAll();
				await autoRun.stopAll();
				await registry.stopAll();
				// What a stopped consult writes down about how it ended, before the lock goes.
				await consults.settled();
				await groupChats.drain();
				await repository.drain();
				await turns.saved();
				// A History edit still in flight renames its rewrite into place; it must land while
				// the lock is held, or it could replace entries the next owner appended.
				await historyWriter.drain();
			} finally {
				process.off('exit', onExit);
				lock.release();
			}
		})();
		return shutdownDone;
	};

	const host: HostInfo = {
		kind: 'in-process',
		startedAt: Date.parse(lock.info.startedAt),
		label: hostLabel(options.mode, lock.info.pid),
	};

	// A message's Delete (`delete_message`): clients read the tab again once it left.
	const transcriptChanged = (agentId: string, tabId: string): void =>
		bus.emit({
			type: 'turn',
			agentId,
			tabId,
			event: { kind: 'gap', at: Date.now(), transcriptChanged: true },
		});
	const deleteMessage = createRuntimeMessageDelete({ paths, repository, transcriptChanged });
	const shellCommand = createRuntimeShellCommands({
		paths,
		repository,
		registry,
		bus,
		transcriptChanged,
	});
	await closeInterruptedShellCards({ repository, transcriptChanged });

	const client = createRuntimeClient({
		paths,
		repository,
		bus,
		host,
		phase: () => phase,
		fencedReason: () => fencedText,
		shutdown,
		listProviders,
		turns: turns.api,
		autoRun: autoRun.api,
		groupChats: groupChats.api,
		consults: {
			api: consults.api,
			cancelForSource: consults.cancelForSource,
			cancelForRemoteAsker: consults.cancelForRemoteAsker,
			cancelAgentRun: consults.cancelAgentRun,
		},
		history: history.api,
		deleteMessage,
		shellCommand,
	});

	// Last: a restored message may start at once, and needs everything above.
	try {
		await turns.restore();
	} catch (error) {
		// Unreadable is not lost: the file stays, and the host serves without what waited in it.
		logger.error(`The waiting messages were not restored: ${errorText(error)}`, LOG_CONTEXT);
	}

	return {
		ok: true,
		runtime: {
			...client,
			paths,
			lock: lock.info,
			runs: { activeRuns: autoRun.activeRuns, latestState: autoRun.latestState },
			// The registry holds every process the runtime owns; the background ones are counted apart.
			turnsInFlight: () => registry.size() - background.registeredCount(),
			liveTabs: (agentId) => registry.runningTabs(agentId),
			retryingTabs: turns.retryingTabs,
			autoDrives: () => autoDrive?.enabled() ?? false,
			roundsInFlight: groupChats.roundsInFlight,
			consultsInFlight: consults.inFlight,
			pianolaDrives: pianola.drivesAgent,
			busyAgents: () =>
				repository
					.listAgents()
					.filter((agent) => registry.runningTabs(agent.id).size > 0)
					.map((agent) => ({ agentId: agent.id, name: String(agent.name ?? agent.id) })),
			agentName: (agentId) => {
				const name = repository.getAgent(agentId)?.name;
				return typeof name === 'string' ? name : undefined;
			},
			holdNewWork: (held) => {
				if (newWorkHeld === held) return;
				newWorkHeld = held;
				turns.drainAll();
			},
		},
	};
}
