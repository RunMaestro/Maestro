import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	createSignalDrain,
	formatHostStatus,
	hostAutoDrive,
	hostEndpoint,
	hostLogFilePath,
	hostStart,
	hostStatus,
	hostStop,
	type DetachedChild,
	type HostCommandDeps,
} from '../../../cli/commands/host';
import {
	readCliServerInfoFrom,
	writeCliServerInfoTo,
	type HostStatusReport,
	type HostStopReply,
	type HostWork,
	UnsupportedCommandError,
} from '../../../shared/maestro-lib';

const report = (overrides: Partial<HostStatusReport> = {}): HostStatusReport => ({
	pid: 812,
	startedAt: 1,
	uptimeMs: 3_725_000,
	version: '1.2.3',
	lock: { pid: 812, mode: 'host', startedAt: '2026-10-04T12:00:00.000Z' },
	clients: 2,
	work: { turns: 0, runs: [] },
	cue: { state: 'running' },
	...overrides,
});

describe('maestro-cli host', () => {
	let dir: string;
	let out: string[];
	let err: string[];

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-cmd-'));
		out = [];
		err = [];
		process.exitCode = undefined;
		vi.spyOn(console, 'log').mockImplementation((line: unknown) => void out.push(String(line)));
		vi.spyOn(console, 'error').mockImplementation((line: unknown) => void err.push(String(line)));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('reads Auto Drive as off until it is turned on, and keeps the other settings', async () => {
		const settings = path.join(dir, 'maestro-settings.json');
		fs.writeFileSync(settings, JSON.stringify({ activeThemeId: 'dracula' }));
		const read = async (state?: string) => {
			out.length = 0;
			await hostAutoDrive(state, { dataDir: dir, json: true });
			return JSON.parse(out.join('')) as unknown;
		};
		expect(await read()).toEqual({ enabled: false });
		expect(await read('on')).toEqual({ enabled: true });
		expect(await read()).toEqual({ enabled: true });
		expect(await read('off')).toEqual({ enabled: false });
		expect(JSON.parse(fs.readFileSync(settings, 'utf-8'))).toMatchObject({
			activeThemeId: 'dracula',
		});
		expect(await read('maybe')).toHaveProperty('error');
	});

	const publish = (pid: number, port = 4000) =>
		writeCliServerInfoTo(dir, {
			port,
			token: 't',
			pid,
			startedAt: Date.now(),
			cliSecret: 's',
			hostKind: 'headless',
		});

	/** A desktop's discovery file has no `hostKind`. */
	const publishDesktop = (pid: number) =>
		writeCliServerInfoTo(dir, {
			port: 4000,
			token: 't',
			pid,
			startedAt: Date.now(),
			version: '1.1.5-RC',
		});

	/** What `requestHostStatus()` and `requestHostStop()` throw when the peer echoes the command. */
	const echoes = (command: string, hostKind?: 'headless') => async (): Promise<never> => {
		throw new UnsupportedCommandError(command, hostKind);
	};

	/** Deps where the child is a pid this process owns, and time passes only by sleeping. */
	function deps(overrides: Partial<HostCommandDeps> = {}): HostCommandDeps {
		let clock = 0;
		return {
			spawnDetached: vi.fn(() => ({ pid: process.pid, exited: () => undefined })),
			requestStatus: vi.fn(async () => report()),
			requestStop: vi.fn(async () => ({ stopping: true }) as HostStopReply),
			isPidAlive: (pid) => pid === process.pid,
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
			cliScript: '/bundle/maestro-cli.js',
			checkLinger: async () => undefined,
			...overrides,
		};
	}

	const busy = (work: Partial<HostWork> = {}): HostStopReply => ({
		stopping: false,
		reason: 'work-in-flight',
		work: { turns: 1, runs: [], ...work },
	});

	describe('start', () => {
		it('re-runs the bundle detached with the directory resolved, and reports what the child published', async () => {
			const spawnDetached = vi.fn((_args: string[]): DetachedChild => {
				publish(process.pid, 4321);
				return { pid: process.pid, exited: () => undefined };
			});
			await hostStart({ dataDir: dir, port: 5000 }, undefined, deps({ spawnDetached }));

			const [args, env, logFile] = spawnDetached.mock.calls[0] as unknown as [
				string[],
				NodeJS.ProcessEnv,
				string,
			];
			expect(args).toEqual([
				'/bundle/maestro-cli.js',
				'host',
				'start',
				'--foreground',
				'--data-dir',
				dir,
				'--port',
				'5000',
			]);
			expect(env.MAESTRO_USER_DATA).toBe(dir);
			expect(logFile).toBe(hostLogFilePath(dir));
			expect(out.join('\n')).toContain('Host started (pid');
			expect(out.join('\n')).toContain('port 4321');
			expect(process.exitCode).toBeUndefined();
		});

		it('does not start a second host', async () => {
			publish(process.pid);
			const d = deps();
			await hostStart({ dataDir: dir }, undefined, d);
			expect(d.spawnDetached).not.toHaveBeenCalled();
			expect(out.join('\n')).toContain('already running');
		});

		it('says the desktop app holds the directory, and fails, instead of calling it a running host', async () => {
			// A desktop's discovery file has no `hostKind`.
			writeCliServerInfoTo(dir, {
				port: 4000,
				token: 't',
				pid: process.pid,
				startedAt: Date.now(),
			});
			const d = deps();
			await hostStart({ dataDir: dir }, undefined, d);

			expect(d.spawnDetached).not.toHaveBeenCalled();
			expect(err.join('\n')).toContain('desktop app is running on this data directory');
			expect(out.join('\n')).not.toContain('already running');
			expect(process.exitCode).toBe(1);
		});

		it('says the same as JSON, with a non-zero exit', async () => {
			writeCliServerInfoTo(dir, {
				port: 4000,
				token: 't',
				pid: process.pid,
				startedAt: Date.now(),
			});
			await hostStart({ dataDir: dir, json: true }, undefined, deps());

			expect(JSON.parse(out[0])).toMatchObject({
				started: false,
				reason: 'desktop-running',
				pid: process.pid,
			});
			expect(process.exitCode).toBe(1);
		});

		const startedWith = (requestStatus: HostCommandDeps['requestStatus'], json = false) =>
			hostStart(
				{ dataDir: dir, json },
				undefined,
				deps({
					requestStatus,
					spawnDetached: () => {
						publish(process.pid, 4321);
						return { pid: process.pid, exited: () => undefined };
					},
				})
			);

		it('says where Cue stands once the host is up', async () => {
			await startedWith(async () => report());
			expect(out.join('\n')).toContain('Host started (pid');
			expect(out.join('\n')).toContain('Cue: running');
		});

		it('says the host is up but Cue is not, with the reason, when Cue failed to start', async () => {
			await startedWith(async () =>
				report({ cue: { state: 'failed', reason: 'better-sqlite3 could not be loaded' } })
			);
			const text = out.join('\n');
			expect(text).toContain('Host started (pid');
			expect(text).toContain('Cue: not running: better-sqlite3 could not be loaded');
			expect(text).toContain('The host is up, but Cue is not');
			// The host itself did start, and the output says exactly that.
			expect(process.exitCode).toBeUndefined();
		});

		it('puts the Cue state in the JSON a script reads', async () => {
			await startedWith(
				async () => report({ cue: { state: 'failed', reason: 'no sqlite' } }),
				true
			);
			expect(JSON.parse(out[0])).toMatchObject({
				started: true,
				cue: { state: 'failed', reason: 'no sqlite' },
			});
		});

		it('does not claim a Cue state it could not read', async () => {
			await startedWith(async () => {
				throw new Error('Connection to Maestro timed out');
			});
			expect(out.join('\n')).toContain('Cue: unknown');
			expect(out.join('\n')).toContain('timed out');
		});

		it('prints the log tail when the child dies before it is ready', async () => {
			fs.mkdirSync(path.dirname(hostLogFilePath(dir)), { recursive: true });
			fs.writeFileSync(
				hostLogFilePath(dir),
				'one\nAnother Maestro TUI holds this data directory.\n'
			);
			await hostStart(
				{ dataDir: dir },
				undefined,
				deps({ spawnDetached: () => ({ pid: 999_999, exited: () => ({ code: 1 }) }) })
			);
			expect(err.join('\n')).toContain('exited before it was ready');
			expect(err.join('\n')).toContain('holds this data directory');
			expect(process.exitCode).toBe(1);
		});

		it('fails when no process could be spawned', async () => {
			await hostStart(
				{ dataDir: dir },
				undefined,
				deps({ spawnDetached: () => ({ pid: undefined, exited: () => undefined }) })
			);
			expect(process.exitCode).toBe(1);
		});

		it('says so as JSON for a script', async () => {
			await hostStart(
				{ dataDir: dir, json: true },
				undefined,
				deps({
					spawnDetached: () => {
						publish(process.pid, 4321);
						return { pid: process.pid, exited: () => undefined };
					},
				})
			);
			expect(JSON.parse(out[0])).toMatchObject({ started: true, pid: process.pid, port: 4321 });
		});
	});

	describe('status', () => {
		it('prints the pid, uptime, lock, clients, work, and Cue', async () => {
			await hostStatus({ dataDir: dir }, deps());
			const text = out.join('\n');
			expect(text).toContain('Host: pid 812, up 1h 2m, version 1.2.3');
			expect(text).toContain('Lock: host pid 812');
			expect(text).toContain('Clients: 2');
			expect(text).toContain('Work: idle');
			expect(text).toContain('Cue: running');
		});

		it('names the work in flight and the holder of the Cue lock', () => {
			const text = formatHostStatus(
				report({
					work: {
						turns: 1,
						runs: [{ agentId: 'a1', kind: 'playbook', startedAt: 1, paused: true }],
					},
					cue: { state: 'held', mode: 'standalone', pid: 5 },
				})
			);
			expect(text).toContain('1 turn, playbook run on a1 (paused)');
			expect(text).toContain('not running here: standalone pid 5 holds the Cue lock');
		});

		it('names group chat rounds and consults a stop would cut off', () => {
			const text = formatHostStatus(
				report({ work: { turns: 0, runs: [], rounds: 2, consults: 1 } })
			);
			expect(text).toContain('Work: 0 turns, 2 group chat rounds, 1 consult');
			// A host that predates them reports neither, and that is simply idle.
			expect(formatHostStatus(report({ work: { turns: 0, runs: [] } }))).toContain('Work: idle');
		});

		it('names the Cue runs a stop would cut off', () => {
			const text = formatHostStatus(report({ work: { turns: 0, runs: [], cueRuns: 1 } }));
			expect(text).toContain('Work: 0 turns, 1 Cue run');
			expect(formatHostStatus(report({ work: { turns: 0, runs: [], cueRuns: 0 } }))).toContain(
				'Work: idle'
			);
		});

		it('reports no host with the not-running exit code', async () => {
			await hostStatus(
				{ dataDir: dir },
				deps({
					requestStatus: async () => {
						throw new Error('Maestro desktop app is not running');
					},
				})
			);
			expect(out.join('\n')).toBe('No host is running.');
			expect(process.exitCode).toBe(3);
		});

		it('says a live pid that does not answer is not a stopped host', async () => {
			publish(process.pid);
			await hostStatus(
				{ dataDir: dir },
				deps({
					requestStatus: async () => {
						throw new Error('Connection to Maestro timed out');
					},
				})
			);
			expect(out.join('\n')).toContain(`Pid ${process.pid} is alive but did not answer`);
			expect(process.exitCode).toBe(3);
		});

		it('names the desktop app as the host, not an older build (#2407)', async () => {
			publishDesktop(process.pid);
			await hostStatus({ dataDir: dir }, deps({ requestStatus: echoes('host_status') }));
			const text = out.join('\n');
			expect(text).toContain(
				`The Maestro desktop app is the host on this data directory (pid ${process.pid}, version 1.1.5-RC)`
			);
			expect(text).not.toMatch(/older build|did not answer/);
			expect(process.exitCode).toBe(3);
		});

		it('tells a script the desktop app is the host', async () => {
			publishDesktop(process.pid);
			await hostStatus(
				{ dataDir: dir, json: true },
				deps({ requestStatus: echoes('host_status') })
			);
			expect(JSON.parse(out.join('\n'))).toMatchObject({
				running: false,
				desktop: { pid: process.pid, version: '1.1.5-RC' },
			});
			expect(process.exitCode).toBe(3);
		});

		it('does not call a desktop app that gives no answer a working host', async () => {
			publishDesktop(process.pid);
			await hostStatus(
				{ dataDir: dir, json: true },
				deps({
					requestStatus: async () => {
						throw new Error('Connection to Maestro timed out');
					},
				})
			);
			const answer = JSON.parse(out.join('\n'));
			expect(answer.reason).toContain(`Pid ${process.pid} is alive but did not answer`);
			expect(answer).not.toHaveProperty('desktop');
		});

		it('does not call a headless host that echoes the command the desktop app', async () => {
			publish(process.pid);
			await hostStatus(
				{ dataDir: dir },
				deps({ requestStatus: echoes('host_status', 'headless') })
			);
			expect(out.join('\n')).toContain('did not answer: The headless Maestro host');
			expect(out.join('\n')).not.toContain('desktop app is the host');
		});
	});

	describe('start --stop-grace', () => {
		it('hands the grace period to the detached child', async () => {
			const spawnDetached = vi.fn((_args: string[]): DetachedChild => {
				publish(process.pid, 4321);
				return { pid: process.pid, exited: () => undefined };
			});
			await hostStart({ dataDir: dir, stopGrace: '45' }, undefined, deps({ spawnDetached }));
			const [args] = spawnDetached.mock.calls[0] as unknown as [string[]];
			expect(args.slice(-2)).toEqual(['--stop-grace', '45']);
		});

		it('refuses a grace that is not a number of seconds, before starting anything', async () => {
			const spawnDetached = vi.fn();
			await hostStart({ dataDir: dir, stopGrace: 'soon' }, undefined, deps({ spawnDetached }));
			expect(err.join('\n')).toContain('--stop-grace');
			expect(process.exitCode).toBe(2);
			expect(spawnDetached).not.toHaveBeenCalled();
		});
	});

	describe('start --no-prevent-sleep', () => {
		it('hands the opt-out to the detached child', async () => {
			const spawnDetached = vi.fn((_args: string[]): DetachedChild => {
				publish(process.pid, 4321);
				return { pid: process.pid, exited: () => undefined };
			});
			await hostStart({ dataDir: dir, preventSleep: false }, undefined, deps({ spawnDetached }));
			const [args] = spawnDetached.mock.calls[0] as unknown as [string[]];
			expect(args).toContain('--no-prevent-sleep');
		});

		it('passes nothing when sleep prevention stays on (the default)', async () => {
			const spawnDetached = vi.fn((_args: string[]): DetachedChild => {
				publish(process.pid, 4321);
				return { pid: process.pid, exited: () => undefined };
			});
			await hostStart({ dataDir: dir, preventSleep: true }, undefined, deps({ spawnDetached }));
			const [args] = spawnDetached.mock.calls[0] as unknown as [string[]];
			expect(args).not.toContain('--no-prevent-sleep');
		});
	});

	describe('Linux lingering', () => {
		const lingerOff = async () =>
			({ linger: false, lingerFix: 'loginctl enable-linger alice' }) as const;

		it('warns on start, with the fix, and puts linger: false in the JSON', async () => {
			const spawnDetached = vi.fn((_args: string[]): DetachedChild => {
				publish(process.pid, 4321);
				return { pid: process.pid, exited: () => undefined };
			});
			await hostStart({ dataDir: dir }, undefined, deps({ spawnDetached, checkLinger: lingerOff }));
			expect(out.join('\n')).toContain('Host started');
			expect(err.join('\n')).toContain('lingering is off');
			expect(err.join('\n')).toContain('loginctl enable-linger alice');

			out.length = 0;
			err.length = 0;
			await hostStart(
				{ dataDir: dir, json: true },
				undefined,
				deps({ spawnDetached, checkLinger: lingerOff })
			);
			expect(JSON.parse(out.join('\n'))).toMatchObject({
				alreadyRunning: true,
				linger: false,
				lingerFix: 'loginctl enable-linger alice',
			});
			expect(err).toEqual([]);
		});

		it('warns on status, running or not', async () => {
			await hostStatus({ dataDir: dir, json: true }, deps({ checkLinger: lingerOff }));
			expect(JSON.parse(out.join('\n'))).toMatchObject({ running: true, linger: false });

			out.length = 0;
			await hostStatus(
				{ dataDir: dir },
				deps({
					checkLinger: lingerOff,
					requestStatus: async () => {
						throw new Error('Maestro desktop app is not running');
					},
				})
			);
			expect(out.join('\n')).toBe('No host is running.');
			expect(err.join('\n')).toContain('loginctl enable-linger alice');
		});

		it('says nothing when lingering is on or the platform is not Linux', async () => {
			await hostStatus({ dataDir: dir, json: true }, deps());
			expect(JSON.parse(out.join('\n'))).not.toHaveProperty('linger');
			expect(err).toEqual([]);
		});

		it('rides the endpoint report, so remote-host status can pass it on', async () => {
			await hostEndpoint({ dataDir: dir, json: true }, deps({ checkLinger: lingerOff }));
			expect(JSON.parse(out.join('\n'))).toEqual({
				running: false,
				linger: false,
				lingerFix: 'loginctl enable-linger alice',
			});

			out.length = 0;
			publish(process.pid, 4321);
			await hostEndpoint({ dataDir: dir, json: true }, deps({ checkLinger: lingerOff }));
			expect(JSON.parse(out.join('\n'))).toMatchObject({ running: true, linger: false });
		});
	});

	describe('status: sleep prevention', () => {
		it('says the host holds the Mac awake, and puts it in the JSON', async () => {
			expect(formatHostStatus(report({ preventingSleep: true }))).toContain(
				'Sleep: prevented while work is in flight'
			);
			expect(formatHostStatus(report({ preventingSleep: false }))).not.toContain('Sleep:');

			await hostStatus(
				{ dataDir: dir, json: true },
				deps({ requestStatus: vi.fn(async () => report({ preventingSleep: true })) })
			);
			expect(JSON.parse(out.join('\n'))).toMatchObject({ running: true, preventingSleep: true });
		});
	});

	describe('a signal to a foreground host', () => {
		/** A host whose work is whatever `work` says, and whose stop and Cue drain are recorded. */
		function drainable(work: () => HostWork) {
			let finish!: () => void;
			const stopped = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const order: string[] = [];
			const stop = vi.fn(async () => {
				order.push('stop');
				finish();
			});
			const cue = {
				drain: vi.fn(async (_timeoutMs: number) => void order.push('cue.drain')),
				forceStop: vi.fn(() => void order.push('cue.forceStop')),
			};
			return { host: { work, stop, stopped, cue }, stop, cue, order };
		}
		/** A clock that moves only when the drain sleeps. */
		function clock() {
			let now = 0;
			const lines: string[] = [];
			return {
				lines,
				elapsed: () => now,
				deps: {
					now: () => now,
					sleep: async (ms: number) => {
						now += ms;
					},
					log: (line: string) => void lines.push(line),
				},
			};
		}
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

		it('stops at once when nothing is running', async () => {
			const { host, stop } = drainable(() => ({ turns: 0, runs: [] }));
			const time = clock();
			createSignalDrain(host, 30_000, time.deps)('SIGTERM');
			await settle();
			expect(stop).toHaveBeenCalledTimes(1);
			expect(time.elapsed()).toBe(0);
		});

		it('waits for the work in flight to finish, and only then stops', async () => {
			let checks = 0;
			// Busy for the first three looks: a turn, then an Auto Run, then a Cue run.
			const { host, stop } = drainable(() => {
				checks += 1;
				if (checks === 1) return { turns: 1, runs: [] };
				if (checks === 2)
					return {
						turns: 0,
						runs: [{ agentId: 'a1', kind: 'playbook', startedAt: 1, paused: false }],
					};
				if (checks === 3) return { turns: 0, runs: [], cueRuns: 1 };
				return { turns: 0, runs: [] };
			});
			const time = clock();
			createSignalDrain(host, 30_000, time.deps)('SIGTERM');
			await settle();
			expect(stop).toHaveBeenCalledTimes(1);
			expect(checks).toBe(4);
			expect(time.elapsed()).toBeLessThan(30_000);
			expect(time.lines[0]).toContain('waiting up to 30s');
			expect(time.lines[0]).toContain('1 turn');
		});

		it('stops with the work still running once the grace period is over, and says so', async () => {
			const { host, stop } = drainable(() => ({ turns: 0, runs: [], consults: 1 }));
			const time = clock();
			createSignalDrain(host, 5_000, time.deps)('SIGINT');
			await settle();
			expect(stop).toHaveBeenCalledTimes(1);
			expect(time.elapsed()).toBe(5_000);
			expect(time.lines.join('\n')).toContain('grace period ran out');
			expect(time.lines.join('\n')).toContain('1 consult');
		});

		it('starts the Cue drain on the first signal, with the grace, before it waits for anything', async () => {
			const { host, stop, cue } = drainable(() => ({ turns: 1, runs: [] }));
			const time = clock();
			const handler = createSignalDrain(host, 30_000, {
				...time.deps,
				sleep: () => new Promise<void>(() => undefined),
			});
			handler('SIGTERM');
			// Disarmed at once, while the host is still waiting on its turn.
			expect(cue.drain).toHaveBeenCalledWith(30_000);
			await settle();
			expect(stop).not.toHaveBeenCalled();
			expect(cue.forceStop).not.toHaveBeenCalled();
		});

		it('force-stops Cue on a second signal, then stops the host', async () => {
			const { host, cue, order } = drainable(() => ({ turns: 0, runs: [], cueRuns: 1 }));
			const time = clock();
			const handler = createSignalDrain(host, 30_000, {
				...time.deps,
				sleep: () => new Promise<void>(() => undefined),
			});
			handler('SIGTERM');
			await settle();
			handler('SIGINT');
			expect(cue.drain).toHaveBeenCalledTimes(1);
			expect(order).toEqual(['cue.drain', 'cue.forceStop', 'stop']);
		});

		it('still stops the host when the Cue drain fails', async () => {
			const { host, stop, cue } = drainable(() => ({ turns: 0, runs: [] }));
			cue.drain.mockRejectedValueOnce(new Error('db closed'));
			const time = clock();
			createSignalDrain(host, 30_000, time.deps)('SIGTERM');
			await settle();
			expect(stop).toHaveBeenCalledTimes(1);
			expect(time.lines.join('\n')).toContain('Draining Cue failed: db closed');
		});

		it('stops at once on a second signal', async () => {
			const { host, stop } = drainable(() => ({ turns: 1, runs: [] }));
			// A sleep that never ends: only the second signal can stop the host.
			const time = clock();
			const handler = createSignalDrain(host, 30_000, {
				...time.deps,
				sleep: () => new Promise<void>(() => undefined),
			});
			handler('SIGTERM');
			await settle();
			expect(stop).not.toHaveBeenCalled();
			handler('SIGTERM');
			expect(stop).toHaveBeenCalledTimes(1);
			expect(time.lines.join('\n')).toContain('again: stopping now');
		});

		it('with a grace of 0 stops at once, as before', async () => {
			const { host, stop } = drainable(() => ({ turns: 2, runs: [] }));
			const time = clock();
			createSignalDrain(host, 0, time.deps)('SIGTERM');
			await settle();
			expect(stop).toHaveBeenCalledTimes(1);
			expect(time.elapsed()).toBe(0);
		});
	});

	describe('endpoint', () => {
		it('prints the live host endpoint, token and secret included, under --json', async () => {
			publish(process.pid, 4321);
			await hostEndpoint({ dataDir: dir, json: true }, deps());
			expect(JSON.parse(out.join('\n'))).toEqual({
				running: true,
				port: 4321,
				token: 't',
				cliSecret: 's',
				hostKind: 'headless',
				pid: process.pid,
			});
			expect(process.exitCode).toBeUndefined();
		});

		it('reports the host version when the discovery file has one', async () => {
			writeCliServerInfoTo(dir, {
				port: 4000,
				token: 't',
				pid: process.pid,
				startedAt: Date.now(),
				version: '9.9.9',
			});
			await hostEndpoint({ dataDir: dir, json: true }, deps());
			expect(JSON.parse(out.join('\n'))).toMatchObject({ running: true, version: '9.9.9' });
		});

		it('keeps the token and the secret out of the human output', async () => {
			writeCliServerInfoTo(dir, {
				port: 4000,
				token: 'tok-SECRET-1',
				pid: process.pid,
				startedAt: Date.now(),
				cliSecret: 'cli-SECRET-2',
			});
			await hostEndpoint({ dataDir: dir }, deps());
			const printed = [...out, ...err].join('\n');
			expect(printed).toContain('port 4000');
			expect(printed).not.toContain('tok-SECRET-1');
			expect(printed).not.toContain('cli-SECRET-2');
		});

		it('says running: false with exit 3 when no host publishes', async () => {
			await hostEndpoint({ dataDir: dir, json: true }, deps());
			expect(JSON.parse(out.join('\n'))).toEqual({ running: false });
			expect(process.exitCode).toBe(3);
		});

		it('says running: false for a discovery file whose pid is dead', async () => {
			publish(424242);
			await hostEndpoint({ dataDir: dir, json: true }, deps());
			expect(JSON.parse(out.join('\n'))).toEqual({ running: false });
			expect(process.exitCode).toBe(3);
		});

		it.skipIf(process.platform === 'win32')(
			'refuses, without the token or the secret, when other users can read the discovery file',
			async () => {
				writeCliServerInfoTo(dir, {
					port: 4000,
					token: 'tok-SECRET-1',
					pid: process.pid,
					startedAt: Date.now(),
					cliSecret: 'cli-SECRET-2',
				});
				fs.chmodSync(path.join(dir, 'cli-server.json'), 0o644);
				await hostEndpoint({ dataDir: dir, json: true }, deps());
				const printed = [...out, ...err].join('\n');
				expect(JSON.parse(out.join('\n')).error).toContain('chmod 600');
				expect(printed).not.toContain('tok-SECRET-1');
				expect(printed).not.toContain('cli-SECRET-2');
				expect(process.exitCode).toBe(1);
			}
		);
	});

	describe('stop --wait', () => {
		it('waits for the work to finish, then stops', async () => {
			publish(process.pid);
			let alive = true;
			const replies = [busy(), busy({ turns: 0, cueRuns: 1 })];
			const requestStop = vi.fn(async (): Promise<HostStopReply> => {
				const next = replies.shift();
				if (next) return next;
				alive = false;
				return { stopping: true };
			});
			await hostStop({ dataDir: dir, wait: '60' }, deps({ requestStop, isPidAlive: () => alive }));
			expect(requestStop).toHaveBeenCalledTimes(3);
			// Each ask holds new work back, so the wait ends.
			expect(requestStop).toHaveBeenLastCalledWith(dir, { force: undefined, hold: true });
			expect(out.join('\n')).toContain('Waiting up to 1m');
			expect(out.join('\n')).toContain('Host stopped');
			expect(process.exitCode).toBeUndefined();
		});

		it('fails with the work named, and does not force, when the time runs out', async () => {
			publish(process.pid);
			const d = deps({ requestStop: vi.fn(async () => busy({ turns: 2 })) });
			await hostStop({ dataDir: dir, wait: '5' }, d);
			expect(err.join('\n')).toContain('still in flight after 5s');
			expect(err.join('\n')).toContain('2 turns');
			expect(err.join('\n')).toContain('--force');
			expect(d.requestStop).not.toHaveBeenCalledWith(dir, expect.objectContaining({ force: true }));
			expect(d.now()).toBe(5_000);
			expect(process.exitCode).toBe(5);
		});

		it('waits 300 seconds when given no number', async () => {
			publish(process.pid);
			const d = deps({ requestStop: vi.fn(async () => busy()) });
			await hostStop({ dataDir: dir, wait: true, json: true }, d);
			expect(d.now()).toBe(300_000);
			expect(JSON.parse(out.join('\n'))).toMatchObject({ stopped: false, timedOut: true });
			expect(process.exitCode).toBe(5);
		});

		it('refuses a wait that is not a number of seconds', async () => {
			publish(process.pid);
			const d = deps();
			await hostStop({ dataDir: dir, wait: '-3' }, d);
			expect(err.join('\n')).toContain('--wait');
			expect(d.requestStop).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(2);
		});
	});

	describe('stop', () => {
		it('says to quit the desktop app when it is the host (#2407)', async () => {
			publishDesktop(process.pid);
			await hostStop({ dataDir: dir }, deps({ requestStop: echoes('host_stop') }));
			const text = err.join('\n');
			expect(text).toContain('The Maestro desktop app is the host on this data directory');
			expect(text).toContain('quit the app');
			expect(text).not.toContain('older build');
			expect(process.exitCode).toBe(1);
		});

		it('has nothing to do without a host', async () => {
			const d = deps();
			await hostStop({ dataDir: dir }, d);
			expect(out.join('\n')).toBe('No host is running.');
			expect(d.requestStop).not.toHaveBeenCalled();
			expect(process.exitCode).toBeUndefined();
		});

		it('refuses while work is in flight, and names it', async () => {
			publish(process.pid);
			await hostStop(
				{ dataDir: dir },
				deps({
					requestStop: async () => ({
						stopping: false,
						reason: 'work-in-flight',
						work: { turns: 2, runs: [] },
					}),
				})
			);
			expect(err.join('\n')).toContain('2 turns');
			expect(err.join('\n')).toContain('--force');
			expect(process.exitCode).toBe(1);
		});

		it('refuses while only a group chat round is running', async () => {
			publish(process.pid);
			await hostStop(
				{ dataDir: dir },
				deps({
					requestStop: async () => ({
						stopping: false,
						reason: 'work-in-flight',
						work: { turns: 0, runs: [], rounds: 1 },
					}),
				})
			);
			expect(err.join('\n')).toContain('1 group chat round');
			expect(process.exitCode).toBe(1);
		});

		it('refuses while only a Cue run is in flight', async () => {
			publish(process.pid);
			await hostStop(
				{ dataDir: dir },
				deps({
					requestStop: async () => ({
						stopping: false,
						reason: 'work-in-flight',
						work: { turns: 0, runs: [], cueRuns: 2 },
					}),
				})
			);
			expect(err.join('\n')).toContain('2 Cue runs');
			expect(err.join('\n')).toContain('--force');
			expect(process.exitCode).toBe(1);
		});

		it('passes --force through and waits for the process to go', async () => {
			publish(process.pid);
			let alive = true;
			const requestStop = vi.fn(async () => {
				setTimeout(() => (alive = false), 0);
				return { stopping: true } as HostStopReply;
			});
			await hostStop(
				{ dataDir: dir, force: true },
				deps({
					requestStop,
					isPidAlive: () => alive,
					sleep: () => new Promise((r) => setTimeout(r, 5)),
				})
			);
			expect(requestStop).toHaveBeenCalledWith(dir, { force: true });
			expect(out.join('\n')).toContain('Host stopped');
			expect(process.exitCode).toBeUndefined();
		});

		it('leaves the discovery file to the host that is stopping', async () => {
			publish(process.pid);
			await hostStop({ dataDir: dir }, deps({ isPidAlive: () => false }));
			// Only the host unpublishes itself; the command never deletes it.
			expect(readCliServerInfoFrom(dir)?.pid).toBe(process.pid);
		});
	});
});
