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

import {
	createMaestroRuntime,
	type MaestroRuntime,
	type RuntimeRefusal,
} from '../../shared/maestro-lib/runtime/index';
import { resolveRuntimeTurnOptions } from '../../shared/maestro-lib/runtime/turn-options';
import { startRuntimeServer, type RuntimeServer } from '../../shared/maestro-lib/runtime/server';
import { createPromptLoaderFor } from '../../shared/maestro-lib/prompts/load';
import {
	deleteCliServerInfoFrom,
	writeCliServerInfoTo,
} from '../../shared/maestro-lib/client/discovery';
import { hostHasWork, type HostWork } from '../../shared/maestro-lib/client/host-control';
import type { MaestroPaths } from '../../shared/maestro-lib/paths/resolve';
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
	randomToken: () => crypto.randomBytes(24).toString('hex'),
	now: () => Date.now(),
	pid: process.pid,
};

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
		server = await deps.startServer({
			runtime,
			token,
			cliSecret,
			port: options.port,
			onStopRequested: () => void stop(),
			// `cue list`, `cue activity`, `cue enable|disable`: the host runs the engine they ask about.
			// A peer's dashboard asks for the token usage of its agents' conversations kept here.
			answer: async (message) => (await tokenUsage(message)) ?? cue.answer(message),
			describe: () => ({
				cue: cue.state(),
				cueRuns: cue.activeRuns(),
				preventingSleep: sleepGuard.holding(),
				...(options.version ? { version: options.version } : {}),
			}),
		});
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
