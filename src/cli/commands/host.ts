// `maestro-cli host` - run Maestro's runtime detached, with no desktop, and control that process.
//
// `start` runs the library runtime in a process that outlives its parent and serves it over the
// same WebSocket bridge the desktop does, so a TUI (or any `maestro-cli` command) attaches the way
// it attaches to a desktop and an Auto Run keeps going after the TUI quits or an SSH session drops.
// `status` and `stop` reach that process over the same socket (two messages the desktop does not
// have; see `src/shared/maestro-lib/client/host-control.ts`), not through signals, so `stop` can
// refuse while work is in flight, or wait for it with `--wait`. The process itself is
// `services/runtime-host.ts`. A signal (`systemctl stop`, Ctrl+C) drains: the host waits up to
// `--stop-grace` seconds for the work in flight, and a second signal stops it at once.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { formatDurationHuman } from '../../shared/duration';
import { isWindows } from '../../shared/platformDetection';
import { errorText } from '../../shared/serializeError';
import { pluralize } from '../../shared/stringUtils';
import { resolveMaestroPaths, type MaestroPaths } from '../../shared/maestro-lib/paths/resolve';
import { createProcessLock } from '../../shared/maestro-lib/runtime/lock';
import {
	RUNTIME_LOCK_SPEC,
	type RuntimeLockInfo,
	type RuntimeLockMode,
} from '../../shared/maestro-lib/runtime/data-dir-lock';
import { createFileLogger } from '../../shared/maestro-lib/runtime/file-logger';
import {
	isPidAlive,
	readCliServerInfoFrom,
	type HostEndpoint,
} from '../../shared/maestro-lib/client/discovery';
import { UnsupportedCommandError } from '../../shared/maestro-lib/client/bridge-connection';
import {
	hostHasWork,
	requestHostStatus,
	requestHostStop,
	type HostCueState,
	type HostStatusReport,
	type HostStopReply,
	type HostWork,
} from '../../shared/maestro-lib/client/host-control';
import { ExitCode } from '../exit-codes';
import {
	checkUserLinger,
	formatLingerWarning,
	type LingerOff,
	type LingerState,
} from '../services/host-linger';
import { startRuntimeHost, type RunningHost } from '../services/runtime-host';
import { writeSettingValueIn } from '../services/storage';
import {
	HOST_AUTO_DRIVE_SETTING_KEY,
	readHostAutoDrive,
} from '../../shared/maestro-lib/runtime/auto-drive';
import {
	HOST_PIANOLA_SETTING_KEY,
	readHostPianola,
} from '../../shared/maestro-lib/runtime/pianola';
import {
	setMaestroLibLogger,
	setMaestroLibOpenCodeEnvAdjuster,
} from '../../shared/maestro-lib/host';
import { withOpenCodeUserDenyRules } from '../../main/agents/opencode-config';

export interface HostCommandOptions {
	dataDir?: string;
	dev?: boolean;
	json?: boolean;
	/** `start` only: serve in this process instead of detaching. What the detached child itself runs. */
	foreground?: boolean;
	/** `start` only: a port to listen on. Default: any free one. */
	port?: string | number;
	/**
	 * `start` only: hold the Mac awake while work is in flight (`caffeinate -i`). Commander sets it
	 * `false` for `--no-prevent-sleep`; absent means on. No effect on other platforms.
	 */
	preventSleep?: boolean;
	/** `stop` only: stop even with a turn, an Auto Run, or a Cue run in flight. */
	force?: boolean;
	/**
	 * `start` only: on SIGTERM or SIGINT, wait up to this many seconds for the work in flight before
	 * stopping. Default 30; 0 stops at once.
	 */
	stopGrace?: string | number;
	/**
	 * `stop` only: instead of refusing while work is in flight, wait for it to finish, up to this many
	 * seconds (`true`, the flag with no value: 300), and then stop.
	 */
	wait?: boolean | string | number;
}

/** How long `start` waits for the child to publish, and `stop` for it to exit. */
const START_WAIT_MS = 20_000;
const STOP_WAIT_MS = 30_000;
const POLL_MS = 100;
const LOG_TAIL_LINES = 15;

/** `--stop-grace` when not given: inside systemd's default 90 s before it sends SIGKILL. */
export const DEFAULT_STOP_GRACE_SECONDS = 30;
/** `host stop --wait` with no value. */
export const DEFAULT_STOP_WAIT_SECONDS = 300;
/** How often a draining host, or `host stop --wait`, looks at the work again. */
const DRAIN_POLL_MS = 1_000;

export const HOST_LOG_FILE_NAME = 'maestro-host.log';

type HostPaths = Pick<
	MaestroPaths,
	'userDataDir' | 'productionDataDir' | 'settingsFile' | 'cliServerFile'
>;

/** The data directory the way the TUI resolves it: `--data-dir` wins, `--dev` redirects. */
export function resolveHostPaths(options: HostCommandOptions): HostPaths {
	return resolveMaestroPaths({
		env: options.dataDir ? { ...process.env, MAESTRO_USER_DATA: options.dataDir } : process.env,
		...(options.dev ? { isDevelopment: true } : {}),
	});
}

export function hostLogFilePath(userDataDir: string): string {
	return path.join(userDataDir, 'logs', HOST_LOG_FILE_NAME);
}

/** What `start` needs from the operating system, so a test can stand in for it. */
export interface HostCommandDeps {
	spawnDetached(args: string[], env: NodeJS.ProcessEnv, logFile: string): DetachedChild;
	requestStatus: typeof requestHostStatus;
	requestStop: typeof requestHostStop;
	isPidAlive(pid: number): boolean;
	sleep(ms: number): Promise<void>;
	now(): number;
	/** The bundle to re-run as the detached child. */
	cliScript: string;
	/** Linux: is lingering off for this user, so the host may stop at logout? */
	checkLinger(): Promise<LingerState>;
}

export interface DetachedChild {
	pid: number | undefined;
	/** Has the child exited, and with what? */
	exited(): { code: number | null } | undefined;
}

function spawnDetachedChild(
	args: string[],
	env: NodeJS.ProcessEnv,
	logFile: string
): DetachedChild {
	fs.mkdirSync(path.dirname(logFile), { recursive: true });
	const fd = fs.openSync(logFile, 'a');
	try {
		const child = spawn(process.execPath, args, {
			detached: true,
			stdio: ['ignore', fd, fd],
			env,
		});
		let exit: { code: number | null } | undefined;
		child.on('exit', (code) => {
			exit = { code };
		});
		child.on('error', () => {
			exit = { code: null };
		});
		child.unref();
		return { pid: child.pid, exited: () => exit };
	} finally {
		fs.closeSync(fd);
	}
}

const defaultDeps: HostCommandDeps = {
	spawnDetached: spawnDetachedChild,
	requestStatus: requestHostStatus,
	requestStop: requestHostStop,
	isPidAlive,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	now: () => Date.now(),
	cliScript: process.argv[1] ?? '',
	checkLinger: () => checkUserLinger(),
};

function say(options: HostCommandOptions, payload: unknown, human: string): void {
	console.log(options.json ? JSON.stringify(payload, null, 2) : human);
}

function fail(options: HostCommandOptions, message: string, code = ExitCode.GeneralError): void {
	if (options.json) console.log(JSON.stringify({ error: message }, null, 2));
	else console.error(`Error: ${message}`);
	process.exitCode = code;
}

/**
 * Say that lingering is off, for a human. `--json` carries it as `linger: false` and `lingerFix`
 * instead (spread `linger ?? {}` into the payload), so a script, or `remote-host status` on the
 * laptop, can pass it on.
 */
function warnLinger(options: HostCommandOptions, linger: LingerState): void {
	if (linger && !options.json) console.error(formatLingerWarning(linger.lingerFix));
}

/** A flag's seconds: a finite number of 0 or more, or undefined for anything else. */
function seconds(value: string | number): number | undefined {
	const parsed = typeof value === 'number' ? value : Number(value.trim() === '' ? NaN : value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** The last lines of the host's log, for a start that failed before it could say why. */
function logTail(file: string): string {
	try {
		return fs.readFileSync(file, 'utf-8').trimEnd().split('\n').slice(-LOG_TAIL_LINES).join('\n');
	} catch {
		return '';
	}
}

/** A live host's discovery record, or undefined. The pid is checked, not trusted. */
function liveHost(userDataDir: string, deps: Pick<HostCommandDeps, 'isPidAlive'>) {
	const info = readCliServerInfoFrom(userDataDir);
	return info && deps.isPidAlive(info.pid) ? info : undefined;
}

/**
 * Whether `error` is the desktop app echoing `host_status` or `host_stop` back. Only a headless host
 * serves those two, in any build, so here the echo does not mean what `UnsupportedCommandError` says
 * of a desktop, that it is an older build (#2407).
 */
function isDesktopEcho(error: unknown): boolean {
	return error instanceof UnsupportedCommandError && error.hostKind !== 'headless';
}

function describeDesktopHost(info: { pid: number; version?: string }): string {
	return `The Maestro desktop app is the host on this data directory (pid ${info.pid}${info.version ? `, version ${info.version}` : ''}).`;
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

export async function hostStart(
	options: HostCommandOptions,
	cliVersion?: string,
	overrides: Partial<HostCommandDeps> = {}
): Promise<void> {
	const deps = { ...defaultDeps, ...overrides };
	const graceSeconds =
		options.stopGrace === undefined ? DEFAULT_STOP_GRACE_SECONDS : seconds(options.stopGrace);
	if (graceSeconds === undefined) {
		fail(options, '--stop-grace takes a number of seconds, 0 or more.', ExitCode.InvalidUsage);
		return;
	}
	const paths = resolveHostPaths(options);
	const linger = await deps.checkLinger();
	return options.foreground
		? runForeground(options, paths, graceSeconds, linger, cliVersion)
		: startDetached(options, paths, deps, linger);
}

async function startDetached(
	options: HostCommandOptions,
	paths: HostPaths,
	deps: HostCommandDeps,
	linger: LingerState
): Promise<void> {
	const running = liveHost(paths.userDataDir, deps);
	if (running && running.hostKind !== 'headless') {
		// The desktop app is the host there. Calling that "a host is already running" and exiting 0
		// would tell a script it has the detached host it asked for.
		const message =
			`The Maestro desktop app is running on this data directory (pid ${running.pid}), so a headless host cannot start there. ` +
			'The desktop app is the host while it runs: quit it first to run `maestro-cli host` instead.';
		if (options.json) {
			console.log(
				JSON.stringify(
					{ started: false, reason: 'desktop-running', pid: running.pid, error: message },
					null,
					2
				)
			);
		} else {
			console.error(`Error: ${message}`);
		}
		process.exitCode = ExitCode.GeneralError;
		return;
	}
	if (running) {
		say(
			options,
			{
				started: false,
				alreadyRunning: true,
				pid: running.pid,
				port: running.port,
				...(linger ?? {}),
			},
			`A host is already running (pid ${running.pid}, port ${running.port}).`
		);
		warnLinger(options, linger);
		return;
	}

	const logFile = hostLogFilePath(paths.userDataDir);
	// The child is this same bundle in `--foreground`, with the directory already resolved.
	const args = [
		deps.cliScript,
		'host',
		'start',
		'--foreground',
		'--data-dir',
		paths.userDataDir,
		...(options.dev ? ['--dev'] : []),
		...(options.port !== undefined ? ['--port', String(options.port)] : []),
		...(options.preventSleep === false ? ['--no-prevent-sleep'] : []),
		...(options.stopGrace !== undefined ? ['--stop-grace', String(options.stopGrace)] : []),
	];
	const child = deps.spawnDetached(
		args,
		{ ...process.env, MAESTRO_USER_DATA: paths.userDataDir },
		logFile
	);
	if (child.pid === undefined) {
		fail(options, 'Could not start the host process.');
		return;
	}

	for (let waited = 0; waited < START_WAIT_MS; waited += POLL_MS) {
		const info = readCliServerInfoFrom(paths.userDataDir);
		if (info?.pid === child.pid && deps.isPidAlive(child.pid)) {
			// Cue starts before the host publishes, so its state is settled by now.
			let cue: HostCueState | undefined;
			let cueLine: string;
			try {
				cue = (await deps.requestStatus(paths.userDataDir)).cue;
				cueLine = describeCueAtStart(cue);
			} catch (error) {
				cueLine = `Cue: unknown (the host did not answer a status request: ${errorText(error)})`;
			}
			say(
				options,
				{
					started: true,
					pid: info.pid,
					port: info.port,
					log: logFile,
					...(cue ? { cue } : {}),
					...(linger ?? {}),
				},
				`Host started (pid ${info.pid}, port ${info.port}). Log: ${logFile}\n${cueLine}`
			);
			warnLinger(options, linger);
			return;
		}
		if (child.exited()) {
			const tail = logTail(logFile);
			fail(
				options,
				`The host exited before it was ready.${tail ? `\n${tail}` : ` See ${logFile}.`}`
			);
			return;
		}
		await deps.sleep(POLL_MS);
	}
	fail(options, `The host did not publish within ${START_WAIT_MS / 1000}s. See ${logFile}.`);
}

/** What a signal drain needs from the running host. */
export type DrainableHost = Pick<RunningHost, 'work' | 'stop' | 'stopped'> & {
	cue: Pick<RunningHost['cue'], 'drain' | 'forceStop'>;
};

export interface SignalDrainDeps {
	sleep(ms: number): Promise<void>;
	now(): number;
	log(line: string): void;
}

/**
 * The SIGTERM / SIGINT handler of a foreground host. The first signal drains: it waits up to
 * `graceMs` for the work in flight (chat turns, Auto Runs, group chat rounds, consults, Cue runs)
 * and then stops, so `systemctl stop` or `restart` does not cut a turn off part way. A second
 * signal stops at once. Chat turns and Auto Runs are not held back while it waits (only a
 * hand-over does that, `requestHostStop` with `hold`), so a turn that starts during the grace
 * period is waited for too, up to the same deadline.
 *
 * Cue is the exception, because its triggers start work on their own: the first signal starts its
 * drain at once, with the same grace, so no trigger fires while the host waits, and what is queued
 * is persisted for the next start. The second signal force-stops it before the host stops.
 */
export function createSignalDrain(
	host: DrainableHost,
	graceMs: number,
	deps: SignalDrainDeps
): (signal: string) => void {
	let draining = false;
	let stopped = false;
	void host.stopped.then(() => {
		stopped = true;
	});
	const stopNow = (): void => void host.stop();

	const drain = async (signal: string): Promise<void> => {
		const deadline = deps.now() + graceMs;
		// Its runs count in `work()` below until the drain has let them finish or stopped them.
		host.cue.drain(graceMs).catch((error: unknown) => {
			deps.log(`Draining Cue failed: ${errorText(error)}`);
		});
		let current = host.work();
		if (hostHasWork(current) && graceMs > 0) {
			deps.log(
				`Received ${signal}: waiting up to ${formatDurationHuman(graceMs)} for the work in flight (${describeWork(current)}) before stopping. Send it again to stop now.`
			);
		}
		while (!stopped && hostHasWork(current)) {
			const left = deadline - deps.now();
			if (left <= 0) {
				deps.log(
					`The grace period ran out with work still in flight (${describeWork(current)}); stopping it.`
				);
				break;
			}
			await Promise.race([deps.sleep(Math.min(DRAIN_POLL_MS, left)), host.stopped]);
			current = host.work();
		}
		if (!stopped) stopNow();
	};

	return (signal) => {
		if (draining) {
			deps.log(`Received ${signal} again: stopping now.`);
			host.cue.forceStop();
			stopNow();
			return;
		}
		draining = true;
		drain(signal).catch((error: unknown) => {
			deps.log(`Waiting for the work in flight failed (${errorText(error)}); stopping now.`);
			stopNow();
		});
	};
}

async function runForeground(
	options: HostCommandOptions,
	paths: HostPaths,
	graceSeconds: number,
	linger: LingerState,
	cliVersion?: string
): Promise<void> {
	// Everything the runtime and the Cue engine read by environment lands on this directory too.
	process.env.MAESTRO_USER_DATA = paths.userDataDir;
	const logFile = hostLogFilePath(paths.userDataDir);
	setMaestroLibLogger(createFileLogger(logFile));
	// A hosted OpenCode agent keeps the user's own deny rules over Maestro's auto-approve (#2265).
	setMaestroLibOpenCodeEnvAdjuster(withOpenCodeUserDenyRules);

	let host;
	try {
		host = await startRuntimeHost({
			paths,
			moduleDirectory: __dirname,
			...(cliVersion ? { version: cliVersion } : {}),
			...(options.port !== undefined ? { port: Number(options.port) } : {}),
			preventSleep: options.preventSleep !== false,
			log: (line) => console.log(line),
		});
	} catch (error) {
		fail(options, errorText(error));
		return;
	}

	const shutdown = createSignalDrain(host, graceSeconds * 1000, {
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
		log: (line) => console.log(line),
	});
	process.on('SIGINT', () => shutdown('SIGINT'));
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	const cue = host.cue.state();
	say(
		options,
		{ started: true, pid: process.pid, port: host.server.port, cue, ...(linger ?? {}) },
		`Host started (pid ${process.pid}, port ${host.server.port}).\n${describeCueAtStart(cue)}`
	);
	// A systemd user unit needs lingering too, or it stops at logout like any other process.
	warnLinger(options, linger);
	await host.stopped;
	process.exit(ExitCode.Success);
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

function describeCue(cue: HostCueState): string {
	switch (cue.state) {
		case 'running':
			return 'running';
		case 'disabled':
			return 'off';
		case 'held':
			return `not running here: ${cue.mode} pid ${cue.pid} holds the Cue lock`;
		case 'failed':
			return `not running: ${cue.reason}`;
	}
}

/**
 * What `start` says about Cue. A host serves turns and Auto Runs without Cue, so a Cue that did not
 * start does not fail the start; it is said in so many words instead, because "Host started" alone
 * reads as "everything is running".
 */
function describeCueAtStart(cue: HostCueState): string {
	const line = `Cue: ${describeCue(cue)}`;
	return cue.state === 'failed'
		? `${line}\nThe host is up, but Cue is not: no Cue subscription will fire from this host. Fix the reason above, then restart the host.`
		: line;
}

function describeWork(work: HostWork): string {
	if (!hostHasWork(work)) return 'idle';
	const parts = [pluralize(work.turns, 'turn')];
	if (work.rounds) parts.push(pluralize(work.rounds, 'group chat round'));
	if (work.consults) parts.push(pluralize(work.consults, 'consult'));
	if (work.cueRuns) parts.push(pluralize(work.cueRuns, 'Cue run'));
	for (const run of work.runs) {
		parts.push(`${run.kind} run on ${run.agentId}${run.paused ? ' (paused)' : ''}`);
	}
	return parts.join(', ');
}

export function formatHostStatus(report: HostStatusReport): string {
	return [
		`Host: pid ${report.pid}, up ${formatDurationHuman(report.uptimeMs)}${report.version ? `, version ${report.version}` : ''}`,
		`Lock: ${report.lock.mode} pid ${report.lock.pid}, since ${report.lock.startedAt}`,
		`Clients: ${report.clients}`,
		`Work: ${describeWork(report.work)}`,
		`Cue: ${describeCue(report.cue)}`,
		...(report.autoDrive !== undefined
			? [`Auto Drive: ${report.autoDrive ? 'on (this host answers)' : 'off'}`]
			: []),
		...(report.preventingSleep ? ['Sleep: prevented while work is in flight (caffeinate)'] : []),
	].join('\n');
}

/** Who holds the runtime lock when no host answers: a TUI hosting in process, or nobody. */
function lockHolder(userDataDir: string): RuntimeLockInfo | null {
	return createProcessLock<RuntimeLockMode>(userDataDir, RUNTIME_LOCK_SPEC).holder();
}

export async function hostStatus(
	options: HostCommandOptions,
	overrides: Partial<HostCommandDeps> = {}
): Promise<void> {
	const deps = { ...defaultDeps, ...overrides };
	const { userDataDir } = resolveHostPaths(options);
	const linger = await deps.checkLinger();
	try {
		const report = await deps.requestStatus(userDataDir);
		say(options, { running: true, ...report, ...(linger ?? {}) }, formatHostStatus(report));
		warnLinger(options, linger);
	} catch (error) {
		const holder = lockHolder(userDataDir);
		const reachable = liveHost(userDataDir, deps);
		const desktop = reachable && isDesktopEcho(error) ? reachable : undefined;
		const reason = desktop
			? `${describeDesktopHost(desktop)} \`host status\` reports on a headless host only.`
			: reachable
				? `Pid ${reachable.pid} is alive but did not answer: ${errorText(error)}`
				: 'No host is running.';
		say(
			options,
			{
				running: false,
				reason,
				...(desktop
					? {
							desktop: {
								pid: desktop.pid,
								...(desktop.version ? { version: desktop.version } : {}),
							},
						}
					: {}),
				lockHolder: holder,
				...(linger ?? {}),
			},
			holder
				? `${reason}\nLock: ${holder.mode} pid ${holder.pid}, since ${holder.startedAt}`
				: reason
		);
		warnLinger(options, linger);
		process.exitCode = ExitCode.NotRunning;
	}
}

// ---------------------------------------------------------------------------
// auto-drive
// ---------------------------------------------------------------------------

/**
 * Read or set whether the host on this data directory answers the finished turns of its agents that
 * have Auto Drive on. A running host follows the change at once; one that is not running reads it
 * when it starts.
 */
export async function hostAutoDrive(
	state: string | undefined,
	options: HostCommandOptions
): Promise<void> {
	if (state !== undefined && state !== 'on' && state !== 'off') {
		fail(options, `"${state}" is not a state. Use on or off.`, ExitCode.InvalidUsage);
		return;
	}
	const { settingsFile } = resolveHostPaths(options);
	if (state !== undefined) {
		try {
			writeSettingValueIn(path.dirname(settingsFile), HOST_AUTO_DRIVE_SETTING_KEY, state === 'on');
		} catch (error) {
			fail(options, `The setting was not written: ${errorText(error)}`);
			return;
		}
	}
	const enabled = readHostAutoDrive(settingsFile);
	say(
		options,
		{ enabled },
		enabled
			? 'Auto Drive on this host is on: it answers the finished turns of agents that have Auto Drive on.'
			: 'Auto Drive on this host is off: finished turns wait for a connected desktop, or for you.'
	);
}

// ---------------------------------------------------------------------------
// pianola
// ---------------------------------------------------------------------------

/**
 * Turn headless host Pianola on or off, or report its state. A running host follows the setting
 * change immediately; a stopped host reads it on start.
 */
export async function hostPianola(
	state: string | undefined,
	options: HostCommandOptions
): Promise<void> {
	if (state !== undefined && state !== 'on' && state !== 'off' && state !== 'status') {
		fail(options, `"${state}" is not a state. Use on, off, or status.`, ExitCode.InvalidUsage);
		return;
	}
	const { settingsFile } = resolveHostPaths(options);
	if (state === 'on' || state === 'off') {
		try {
			writeSettingValueIn(path.dirname(settingsFile), HOST_PIANOLA_SETTING_KEY, state === 'on');
		} catch (error) {
			fail(options, `The setting was not written: ${errorText(error)}`);
			return;
		}
	}
	const enabled = readHostPianola(settingsFile);
	say(
		options,
		{ enabled },
		enabled
			? 'Pianola on this host is on: it decides finished turns of agents covered by a driving Pianola scope, and answers only where the provider holds the chat to read-only.'
			: 'Pianola on this host is off: finished turns wait for a connected desktop, or for you.'
	);
}

// ---------------------------------------------------------------------------
// endpoint
// ---------------------------------------------------------------------------

/**
 * What `host endpoint --json` prints: the live bridge of this data directory, or that there is none.
 * Either form carries `linger: false` and `lingerFix` when lingering is off on a Linux host, so
 * `remote-host status` on the laptop can pass the warning on (discovery reads them).
 */
export type HostEndpointReport = ({ running: false } | ({ running: true } & HostEndpoint)) &
	Partial<LingerOff>;

/**
 * Whether only the owner can read the discovery file. The token and the CLI secret in it grant
 * full control of the host, so `endpoint` hands them out only while the file is as private as the
 * writer made it (`0600`). Windows has no mode bits; the per-user AppData ACL does that job there.
 */
function discoveryFileIsOwnerOnly(file: string): boolean {
	if (isWindows()) return true;
	return (fs.statSync(file).mode & 0o077) === 0;
}

/**
 * Print the endpoint of the host serving this data directory: its port, path token, CLI secret,
 * version and pid. Pairing P1 of Federation (#1716): a laptop runs this over SSH on every connect
 * and keeps the answer in memory, so SSH is the authentication and nothing is stored on the laptop.
 * The token and the secret go to stdout under `--json` only, never to a log or an error message.
 */
export async function hostEndpoint(
	options: HostCommandOptions,
	overrides: Partial<HostCommandDeps> = {}
): Promise<void> {
	const deps = { ...defaultDeps, ...overrides };
	const paths = resolveHostPaths(options);
	const info = liveHost(paths.userDataDir, deps);
	const linger = await deps.checkLinger();
	if (!info) {
		const report: HostEndpointReport = { running: false, ...(linger ?? {}) };
		say(options, report, 'No host is running.');
		warnLinger(options, linger);
		process.exitCode = ExitCode.NotRunning;
		return;
	}
	let ownerOnly: boolean;
	try {
		ownerOnly = discoveryFileIsOwnerOnly(paths.cliServerFile);
	} catch (error) {
		fail(options, `Could not read the permissions of ${paths.cliServerFile}: ${errorText(error)}`);
		return;
	}
	if (!ownerOnly) {
		fail(
			options,
			`${paths.cliServerFile} can be read by other users, so its token is not handed out. ` +
				`Make it owner-only (chmod 600 "${paths.cliServerFile}"), or restart the host, which rewrites it owner-only.`
		);
		return;
	}
	const report: HostEndpointReport = {
		running: true,
		port: info.port,
		token: info.token,
		...(info.cliSecret !== undefined ? { cliSecret: info.cliSecret } : {}),
		...(info.version !== undefined ? { version: info.version } : {}),
		...(info.hostKind !== undefined ? { hostKind: info.hostKind } : {}),
		pid: info.pid,
		...(linger ?? {}),
	};
	// The human form leaves the token and the secret out: a terminal scrollback is a log.
	say(
		options,
		report,
		`Host endpoint: pid ${info.pid}, port ${info.port}${info.version ? `, version ${info.version}` : ''}. ` +
			'Run with --json for the token and the CLI secret.'
	);
	warnLinger(options, linger);
}

// ---------------------------------------------------------------------------
// stop
// ---------------------------------------------------------------------------

function describeRefusal(reply: Extract<HostStopReply, { stopping: false }>): string {
	return `The host has work in flight (${describeWork(reply.work)}). Wait for it with --wait, or stop it anyway with --force.`;
}

export async function hostStop(
	options: HostCommandOptions,
	overrides: Partial<HostCommandDeps> = {}
): Promise<void> {
	const deps = { ...defaultDeps, ...overrides };
	let waitSeconds: number | undefined;
	if (options.wait !== undefined && options.wait !== false) {
		waitSeconds = options.wait === true ? DEFAULT_STOP_WAIT_SECONDS : seconds(options.wait);
		if (waitSeconds === undefined) {
			fail(options, '--wait takes a number of seconds, 0 or more.', ExitCode.InvalidUsage);
			return;
		}
	}
	const { userDataDir } = resolveHostPaths(options);
	const info = liveHost(userDataDir, deps);
	if (!info) {
		say(options, { stopped: false, reason: 'not-running' }, 'No host is running.');
		return;
	}

	// With `--wait` a refusal is asked again until the work is gone or the time is up. Each ask also
	// holds new work back (`HAND_OVER_HOLD_MS`); a host that predates the hold is waited for as is.
	const deadline = deps.now() + (waitSeconds ?? 0) * 1000;
	let said = false;
	let reply: HostStopReply;
	for (;;) {
		try {
			reply = await deps.requestStop(userDataDir, {
				force: options.force,
				// A waited-for host starts nothing new, or the wait might never end.
				...(waitSeconds !== undefined ? { hold: true } : {}),
			});
		} catch (error) {
			fail(
				options,
				isDesktopEcho(error)
					? `${describeDesktopHost(info)} \`host stop\` stops a headless host only: quit the app to stop it.`
					: errorText(error)
			);
			return;
		}
		if (reply.stopping || waitSeconds === undefined) break;
		const left = deadline - deps.now();
		if (left <= 0) {
			const message =
				`Work was still in flight after ${formatDurationHuman(waitSeconds * 1000)} (${describeWork(reply.work)}). ` +
				'The host is still running: wait longer, or stop it anyway with --force.';
			if (options.json) {
				console.log(
					JSON.stringify({ stopped: false, timedOut: true, ...reply, error: message }, null, 2)
				);
			} else {
				console.error(`Error: ${message}`);
			}
			process.exitCode = ExitCode.Timeout;
			return;
		}
		if (!said && !options.json) {
			console.log(
				`Waiting up to ${formatDurationHuman(left)} for the work in flight (${describeWork(reply.work)})...`
			);
			said = true;
		}
		await deps.sleep(Math.min(DRAIN_POLL_MS, left));
	}
	if (!reply.stopping) {
		if (options.json) console.log(JSON.stringify({ stopped: false, ...reply }, null, 2));
		else console.error(describeRefusal(reply));
		process.exitCode = ExitCode.GeneralError;
		return;
	}

	for (let waited = 0; waited < STOP_WAIT_MS; waited += POLL_MS) {
		if (!deps.isPidAlive(info.pid)) {
			say(options, { stopped: true, pid: info.pid }, `Host stopped (pid ${info.pid}).`);
			return;
		}
		await deps.sleep(POLL_MS);
	}
	// It was told to stop and is finishing: recording a run's end can take a moment.
	say(
		options,
		{ stopped: false, stopping: true, pid: info.pid },
		`The host (pid ${info.pid}) is still shutting down.`
	);
	process.exitCode = ExitCode.Timeout;
}
