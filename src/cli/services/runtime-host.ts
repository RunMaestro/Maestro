/**
 * The detached host: the library runtime, served over the desktop bridge's WebSocket, with Cue
 * beside it when the rules allow.
 *
 * `maestro-cli host start` runs this in a process that outlives its parent, so an Auto Run or a chat
 * turn survives the TUI quitting or an SSH drop. The runtime owns the data directory (its lock says
 * `host`); the server (`runtime/server.ts`) is the only way in. The discovery file is published
 * LAST, once the socket is listening, and removed FIRST on the way out, so a client that finds it
 * always finds a host that answers.
 */

import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';

import {
	createMaestroRuntime,
	createPromptLoaderFor,
	deleteCliServerInfoFrom,
	hostHasWork,
	readStoreDocument,
	resolveRuntimeTurnOptions,
	setMaestroLibCrewMirrorProvider,
	startRuntimeServer,
	writeCliServerInfoTo,
	type CrewMirrorProvider,
	type HostWork,
	type MaestroPaths,
	type MaestroRuntime,
	type RuntimeRefusal,
	type RuntimeServer,
} from '../../shared/maestro-lib';
import { CREW_MIRROR_REQUEST_TYPE } from '../../shared/crew/types';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { PROMPT_IDS } from '../../shared/promptDefinitions';
import { hostSharedHistoryLabel } from '../../shared/maestro-lib/store/shared-history';
import { cueEngineLockOwnerToken } from '../../main/cue/cue-engine-lock';
import { startHostCue, type HostCue } from './host-cue';
import {
	createHeadlessTokenUsageReader,
	createHostTokenUsageAnswer,
	headlessAccountSources,
	type HostTokenUsageAnswer,
} from './host-token-usage';
import { createHostSleepGuard, type HostSleepGuard } from './host-sleep-guard';

/** The runtime refused the directory: another host, a desktop, a held lock, a corrupt store. */
export class HostStartError extends Error {
	constructor(readonly refusal: RuntimeRefusal) {
		super(refusal.message);
		this.name = 'HostStartError';
	}
}

export interface RuntimeHostOptions {
	paths: Pick<MaestroPaths, 'userDataDir' | 'productionDataDir' | 'settingsFile' | 'cliServerFile'>;
	/** The folder the running bundle sits in: where `maestro-cli.js` and `maestro-p.js` are looked for. */
	moduleDirectory: string;
	/** The build version, published in the discovery file and in `status`. */
	version?: string;
	/** Port to listen on. Default 0: any free one. */
	port?: number;
	/**
	 * Hold the Mac awake while work is in flight (`caffeinate`). Default `true`; `false` for
	 * `host start --no-prevent-sleep`. No effect on other platforms.
	 */
	preventSleep?: boolean;
	log(line: string): void;
}

/**
 * The bundle was copied without its prompts. The runtime would start anyway and then send every
 * turn without its system prompt and end every Auto Run in the log, so the host says so first.
 */
export class HostPromptsMissingError extends Error {
	constructor(moduleDirectory: string) {
		super(
			`The bundled prompts were not found from ${moduleDirectory} (no readable ${PROMPT_IDS.MAESTRO_SYSTEM_PROMPT}.md). ` +
				'Without them a turn has no Maestro system prompt and an Auto Run cannot run. ' +
				'Keep the prompts directory beside maestro-cli.js (prompts/core), or reinstall Maestro.'
		);
		this.name = 'HostPromptsMissingError';
	}
}

export interface RuntimeHostDeps {
	createRuntime: typeof createMaestroRuntime;
	startServer: typeof startRuntimeServer;
	startCue: typeof startHostCue;
	createSleepGuard: typeof createHostSleepGuard;
	/** Answers `get_project_token_usage` from this machine's transcripts, with the runtime's account sources. */
	createTokenUsage(
		runtime: MaestroRuntime,
		productionDataDir: string,
		log: (line: string) => void
	): HostTokenUsageAnswer;
	/** Can the runtime load its bundled prompts, looked for the way it looks for them? */
	promptsLoad(moduleDirectory: string, userDataDir: string): boolean;
	/** Lazily create the read-only Crew mirror provider bound to this host instance. */
	createCrewMirror(
		paths: RuntimeHostOptions['paths'],
		runtime: MaestroRuntime,
		log: (line: string) => void
	): { provider: CrewMirrorProvider; stop(): void };
	randomToken(): string;
	now(): number;
	pid: number;
}

export interface RunningHost {
	readonly runtime: MaestroRuntime;
	readonly server: RuntimeServer;
	readonly cue: HostCue;
	readonly token: string;
	/** The work a stop would cut off now: what `host status` reports and a draining host waits on. */
	work(): HostWork;
	/** Settles once the host has fully stopped. */
	readonly stopped: Promise<void>;
	/** Stop everything in order and release the data directory. Idempotent. */
	stop(): Promise<void>;
}

const defaultDeps: RuntimeHostDeps = {
	createRuntime: createMaestroRuntime,
	startServer: startRuntimeServer,
	startCue: startHostCue,
	createSleepGuard: createHostSleepGuard,
	createTokenUsage: (runtime, productionDataDir, log) =>
		createHostTokenUsageAnswer(
			createHeadlessTokenUsageReader(() => headlessAccountSources(runtime, productionDataDir)),
			{ log }
		),
	promptsLoad: (moduleDirectory, userDataDir) =>
		createPromptLoaderFor({ userDataDir, moduleDirectory })?.get(
			PROMPT_IDS.MAESTRO_SYSTEM_PROMPT
		) !== undefined,
	createCrewMirror: createHeadlessCrewMirror,
	randomToken: () => crypto.randomBytes(24).toString('hex'),
	now: () => Date.now(),
	pid: process.pid,
};

const UNSUPPORTED_CREW_MIRROR_PROVIDER: CrewMirrorProvider = () => ({ supported: false });

/**
 * Per-host Crew mirror provider registry so multiple `startRuntimeHost` instances using
 * different data directories in the same process never clobber each other's provider on
 * startup failure or shutdown, and cleanly restore the remaining active host on `stop()`.
 */
const activeCrewMirrorHosts: Array<{ id: symbol; provider: CrewMirrorProvider }> = [];

function syncActiveCrewMirrorProvider(): void {
	const current = activeCrewMirrorHosts[activeCrewMirrorHosts.length - 1];
	setMaestroLibCrewMirrorProvider(current ? current.provider : UNSUPPORTED_CREW_MIRROR_PROVIDER);
}

function registerRuntimeHostCrewMirror(id: symbol, provider: CrewMirrorProvider): void {
	const idx = activeCrewMirrorHosts.findIndex((entry) => entry.id === id);
	if (idx !== -1) {
		activeCrewMirrorHosts.splice(idx, 1);
	}
	activeCrewMirrorHosts.push({ id, provider });
	syncActiveCrewMirrorProvider();
}

function unregisterRuntimeHostCrewMirror(id: symbol): void {
	const idx = activeCrewMirrorHosts.findIndex((entry) => entry.id === id);
	if (idx === -1) return;
	activeCrewMirrorHosts.splice(idx, 1);
	syncActiveCrewMirrorProvider();
}

const CREW_MIRROR_CACHE_TTL_MS = 1_000;
const CREW_MIRROR_IDLE_DISPOSE_MS = 5 * 60 * 1_000;

/**
 * Floor #7: Lazy, strictly read-only Crew mirror provider for standalone headless `maestro-cli host`
 * peers. Loads `CrewService` only on the first mirror request while `encoreFeatures.crew` is on,
 * keeps the read-only `CrewService` warm across polls (throttling snapshot rebuilds with a short
 * TTL instead of cold-starting SQLite on every poll), releases idle resources automatically, and
 * disposes cleanly on disable or host stop.
 */
function createHeadlessCrewMirror(
	paths: Pick<MaestroPaths, 'userDataDir' | 'settingsFile'>,
	runtime: MaestroRuntime,
	log: (line: string) => void
): { provider: CrewMirrorProvider; stop: () => void } {
	let disposed = false;
	let crewService: import('../../main/crew/crew-service').CrewService | null = null;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let latestSettings: Record<string, unknown> = {};
	let latestWorkspaces: Array<{ workspaceId: string; workspaceRoot: string }> = [];
	let latestProviders: string[] = [];
	let cachedSnapshot: {
		key: string;
		snapshot: Record<string, unknown>;
		computedAtMs: number;
	} | null = null;
	let inFlight: Promise<import('../../shared/maestro-lib').CrewMirrorProviderResponse> | null =
		null;

	const clearIdleTimer = (): void => {
		if (idleTimer !== null) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
	};

	const stopCrewService = (): void => {
		clearIdleTimer();
		cachedSnapshot = null;
		if (!crewService) return;
		try {
			crewService.stopAll();
		} catch (error) {
			log(
				`Stopping headless Crew mirror failed: ${error instanceof Error ? error.message : String(error)}`
			);
		} finally {
			crewService = null;
		}
	};

	const touchIdleTimer = (): void => {
		clearIdleTimer();
		if (disposed || !crewService) return;
		idleTimer = setTimeout(() => {
			idleTimer = null;
			stopCrewService();
		}, CREW_MIRROR_IDLE_DISPOSE_MS);
		if (typeof idleTimer.unref === 'function') {
			idleTimer.unref();
		}
	};

	const computeSnapshot: CrewMirrorProvider = async (opts) => {
		if (disposed) {
			return { supported: false, error: 'Host is stopping.' };
		}

		const settingsRead = await readStoreDocument<Record<string, unknown>>(paths.settingsFile);
		if (disposed) {
			return { supported: false, error: 'Host is stopping.' };
		}
		latestSettings = settingsRead.status === 'ok' ? settingsRead.data : {};
		if (!resolveEncoreFeatures(latestSettings.encoreFeatures).crew) {
			stopCrewService();
			return { supported: false, error: 'Crew is disabled on this host.' };
		}

		const cacheKey = `${opts.maxTasks ?? 'default'}:${opts.includeRoster !== false ? '1' : '0'}`;
		const nowMs = Date.now();
		if (
			crewService &&
			cachedSnapshot &&
			cachedSnapshot.key === cacheKey &&
			nowMs - cachedSnapshot.computedAtMs < CREW_MIRROR_CACHE_TTL_MS
		) {
			touchIdleTimer();
			return {
				supported: true,
				snapshot: cachedSnapshot.snapshot,
			};
		}

		const agentsResult = await runtime.agents.list();
		if (disposed) {
			return { supported: false, error: 'Host is stopping.' };
		}
		const agents = agentsResult.ok ? agentsResult.value : [];
		const seen = new Set<string>();
		const nextWorkspaces: Array<{ workspaceId: string; workspaceRoot: string }> = [];
		const providerSet = new Set<string>();
		for (const agent of agents) {
			if (typeof agent.toolType === 'string' && agent.toolType.trim().length > 0) {
				providerSet.add(agent.toolType.trim());
			}
			const sshCfg = agent.sessionSshRemoteConfig as { enabled?: boolean } | undefined;
			const legacySshCfg = agent.sshRemoteConfig as { enabled?: boolean } | undefined;
			if (agent.liftedTo || sshCfg?.enabled || legacySshCfg?.enabled) continue;
			if (typeof agent.id !== 'string' || typeof agent.cwd !== 'string' || !agent.cwd.trim()) {
				continue;
			}
			const resolved = path.resolve(agent.cwd);
			if (seen.has(resolved)) continue;
			seen.add(resolved);
			nextWorkspaces.push({ workspaceId: agent.id, workspaceRoot: resolved });
		}
		latestWorkspaces = nextWorkspaces;
		latestProviders = Array.from(providerSet);

		try {
			if (!crewService) {
				const { CrewService } = await import('../../main/crew/crew-service');
				if (disposed) {
					return { supported: false, error: 'Host is stopping.' };
				}
				crewService = new CrewService({
					settingsStore: {
						get: (key: string) => latestSettings[key],
						set: () => {
							// Strictly read-only mirror provider on headless host.
						},
					},
					cacheDbPath: path.join(paths.userDataDir, 'crew-cache.sqlite'),
					userDataDir: paths.userDataDir,
					statsDbPath: path.join(paths.userDataDir, 'stats.db'),
					getActiveWorkspaces: () => latestWorkspaces,
					getDetectedProviders: () => latestProviders,
					watchLedgerWal: false,
					readOnly: true,
				});
			}
			const snapshot = crewService.buildLocalMirrorEgressSnapshot(opts);
			cachedSnapshot = { key: cacheKey, snapshot, computedAtMs: Date.now() };
			touchIdleTimer();
			return {
				supported: true,
				snapshot,
			};
		} catch (error) {
			stopCrewService();
			log(`Crew mirror snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
			return { supported: false, error: 'Crew mirror is unavailable on this host.' };
		}
	};

	const provider: CrewMirrorProvider = async (opts) => {
		if (inFlight) {
			try {
				await inFlight;
			} catch {
				// Proceed to evaluate fresh request after prior failure.
			}
		}
		const run = Promise.resolve(computeSnapshot(opts));
		inFlight = run;
		try {
			return await run;
		} finally {
			if (inFlight === run) {
				inFlight = null;
			}
		}
	};

	return {
		provider,
		stop: () => {
			disposed = true;
			stopCrewService();
		},
	};
}

/**
 * Start the host, or throw: `HostStartError` naming why the directory is not ours to serve, or
 * `HostPromptsMissingError` for a bundle that cannot load its prompts.
 */
export async function startRuntimeHost(
	options: RuntimeHostOptions,
	overrides: Partial<RuntimeHostDeps> = {}
): Promise<RunningHost> {
	const deps = { ...defaultDeps, ...overrides };
	const { paths, log } = options;

	// Before the lock is taken: a host that cannot run a turn properly should not hold the directory.
	if (!deps.promptsLoad(options.moduleDirectory, paths.userDataDir)) {
		throw new HostPromptsMissingError(options.moduleDirectory);
	}

	const started = await deps.createRuntime({
		dataDir: paths.userDataDir,
		productionDataDir: paths.productionDataDir,
		mode: 'host',
		turns: resolveRuntimeTurnOptions(options.moduleDirectory),
		// The host takes part in each project's shared History under its own file, so the people
		// working the project from a desktop see its work, and its clients see theirs.
		sharedHistory: { label: hostSharedHistoryLabel(os.hostname()), hostname: os.hostname() },
	});
	if (!started.ok) throw new HostStartError(started.refusal);
	const { runtime } = started;
	const tokenUsage = deps.createTokenUsage(runtime, paths.productionDataDir, log);
	const crewMirrorHostId = Symbol(`crew-mirror-host:${paths.userDataDir}`);
	const crewMirror = deps.createCrewMirror(paths, runtime, log);
	let crewMirrorRegistered = false;

	let cue: HostCue = {
		state: () => ({ state: 'disabled' }),
		activeRuns: () => 0,
		drain: async () => undefined,
		forceStop: () => undefined,
		stop: async () => undefined,
		answer: async () => undefined,
	};
	const sleepGuard: HostSleepGuard = deps.createSleepGuard({
		enabled: options.preventSleep !== false,
		pid: deps.pid,
		log,
	});
	// Every work change (a turn's events, a run's progress, a Cue run beginning or ending) asks for
	// one look at the work, after the change has settled: the registry forgets a turn a few
	// microtasks after its last event, so the look waits for the next turn of the event loop. A
	// burst of streaming events costs one look.
	let checkQueued = false;
	const checkWork = (): void => {
		if (checkQueued) return;
		checkQueued = true;
		setImmediate(() => {
			checkQueued = false;
			if (server && !stopping) sleepGuard.update(hostHasWork(server.work()));
		});
	};
	let stopping: Promise<void> | undefined;
	let finish!: () => void;
	const stopped = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const stop = (): Promise<void> => {
		stopping ??= (async () => {
			// Unpublish first: nothing new should find a host that is going away.
			deleteCliServerInfoFrom(paths.userDataDir, deps.pid);
			unsubscribeWork();
			sleepGuard.stop();
			// Cue first, and waited for: its runs are stopped and their processes gone before the
			// runtime closes, so none outlives the host. After a signal this is the drain the signal
			// started; otherwise (`host stop`, a lost directory) a drain with no wait, which still
			// persists the queue. A failure here must not strand the rest.
			try {
				await cue.stop();
			} catch (error) {
				log(`Stopping Cue failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			unsubscribeLost();
			if (crewMirrorRegistered) {
				crewMirrorRegistered = false;
				unregisterRuntimeHostCrewMirror(crewMirrorHostId);
			}
			crewMirror.stop();
			await server?.close();
			// The runtime stops its runs and turns, records how they ended, and releases the lock.
			await runtime.connection.close();
			log('Host stopped.');
			finish();
		})();
		return stopping;
	};

	// Losing the directory (another Maestro took it over) fences the runtime; a host with no
	// writable directory has nothing left to serve.
	const unsubscribeLost = runtime.events.subscribe(
		(event) => {
			if (event.type !== 'host.lost') return;
			log(`Lost the data directory: ${event.reason}`);
			void stop();
		},
		{ types: ['host.lost'] }
	);
	const unsubscribeWork = runtime.events.subscribe(() => checkWork());

	let server: RuntimeServer | undefined;
	try {
		const token = deps.randomToken();
		const cliSecret = deps.randomToken();
		cue = await deps.startCue({
			userDataDir: paths.userDataDir,
			settingsFile: paths.settingsFile,
			runtime,
			onWorkChanged: checkWork,
		});
		const answerCrewMirror = async (
			message: Record<string, unknown>
		): Promise<
			import('../../main/crew/federation-crew-mirror').CrewMirrorWireFrame | undefined
		> => {
			if (message.type !== CREW_MIRROR_REQUEST_TYPE) return undefined;
			const { answerCrewMirrorMessage } = await import('../../main/crew/federation-crew-mirror');
			return answerCrewMirrorMessage(message, crewMirror.provider);
		};
		server = await deps.startServer({
			runtime,
			token,
			cliSecret,
			port: options.port,
			onStopRequested: () => void stop(),
			// `cue list`, `cue activity`, `cue enable|disable`: the host runs the engine they ask about.
			// A peer's dashboard asks for the token usage of its agents' conversations kept here.
			// Federated Crew peers ask for read-only Crew mirror snapshots (`<= 256 KB`).
			answer: async (message) =>
				(await tokenUsage(message)) ?? (await answerCrewMirror(message)) ?? cue.answer(message),
			describe: () => ({
				cue: cue.state(),
				cueRuns: cue.activeRuns(),
				preventingSleep: sleepGuard.holding(),
				...(options.version ? { version: options.version } : {}),
			}),
		});
		registerRuntimeHostCrewMirror(crewMirrorHostId, crewMirror.provider);
		crewMirrorRegistered = true;
		writeCliServerInfoTo(paths.userDataDir, {
			port: server.port,
			token,
			pid: deps.pid,
			startedAt: deps.now(),
			cliSecret,
			hostKind: 'headless',
			// The engine this host runs writes this token into the Cue lock, so the CLI can tell that
			// lock from another engine's on the same directory (`cue trigger` routes by it).
			cueLockToken: cueEngineLockOwnerToken(),
			...(options.version ? { version: options.version } : {}),
		});
		log(`Host serving ${paths.userDataDir} on 127.0.0.1:${server.port} (pid ${deps.pid}).`);
		const serving = server;
		return { runtime, server, cue, token, work: () => serving.work(), stopped, stop };
	} catch (error) {
		await stop();
		throw error;
	}
}
