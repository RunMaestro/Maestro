/**
 * The detached host on a temp data directory: the real runtime, the real server, and the real
 * discovery file, with Cue replaced (the engine has its own tests) and the clock real. What is
 * proven here is the order a host starts and stops in, and that what it publishes is attachable.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cueEngineLockOwnerToken, type CueEngineLockInfo } from '../../../main/cue/cue-engine-lock';
import { startHostCue, type HostCue, type HostCueEngine } from '../../../cli/services/host-cue';
import {
	HostPromptsMissingError,
	HostStartError,
	startRuntimeHost,
	type RunningHost,
} from '../../../cli/services/runtime-host';
import {
	createWsMaestroClient,
	getCrewMirrorSnapshot,
	readCliServerInfoFrom,
	requestHostStatus,
	requestHostStop,
	writeCliServerInfoTo,
} from '../../../shared/maestro-lib';
import { BridgeConnection } from '../../../shared/maestro-lib/client/bridge-connection';
import {
	archiveClosedTab,
	MAX_CLOSED_TAB_ARCHIVE,
} from '../../../shared/maestro-lib/agents/closed-tabs';
import { createHostTokenUsageAnswer } from '../../../cli/services/host-token-usage';
import {
	PROJECT_TOKEN_USAGE_REPLY,
	projectTokenUsageRequest,
} from '../../../shared/projectTokenUsage';

describe('startRuntimeHost', () => {
	let dir: string;
	let running: RunningHost[];
	let lines: string[];

	const options = () => ({
		paths: {
			userDataDir: dir,
			productionDataDir: dir,
			settingsFile: path.join(dir, 'maestro-settings.json'),
			cliServerFile: path.join(dir, 'cli-server.json'),
		},
		moduleDirectory: dir,
		version: '1.2.3',
		log: (line: string) => lines.push(line),
	});

	const idleCue = (): HostCue => ({
		state: () => ({ state: 'disabled' as const }),
		activeRuns: () => 0,
		drain: async () => undefined,
		forceStop: () => undefined,
		stop: async () => undefined,
		answer: async () => undefined,
	});
	/** A sleep guard that records what it was asked, so no test spawns a real caffeinate. */
	const recordingGuard = () => {
		const calls: boolean[] = [];
		let held = false;
		let stopped = false;
		return {
			calls,
			stopped: () => stopped,
			guard: {
				update: (hasWork: boolean) => {
					calls.push(hasWork);
					held = hasWork;
				},
				holding: () => held,
				stop: () => {
					stopped = true;
					held = false;
				},
			},
		};
	};
	// The temp directory is no bundle, so the prompt probe is answered for it.
	const noCue = {
		startCue: async () => idleCue(),
		promptsLoad: () => true,
		createSleepGuard: () => recordingGuard().guard,
	};

	async function start(): Promise<RunningHost> {
		const host = await startRuntimeHost(options(), noCue);
		running.push(host);
		return host;
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-'));
		fs.writeFileSync(
			path.join(dir, 'maestro-sessions.json'),
			JSON.stringify({
				sessions: [
					{
						id: 'a1',
						name: 'Alpha',
						toolType: 'claude-code',
						cwd: dir,
						projectRoot: dir,
						aiTabs: [{ id: 't1', agentSessionId: null, name: null, logs: [] }],
						activeTabId: 't1',
					},
				],
				activeSessionId: 'a1',
			})
		);
		running = [];
		lines = [];
	});

	afterEach(async () => {
		for (const host of running) await host.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('publishes an attachable discovery file, owner-only, once it is listening', async () => {
		const host = await start();
		const info = readCliServerInfoFrom(dir);
		expect(info).toMatchObject({
			port: host.server.port,
			token: host.token,
			pid: process.pid,
			version: '1.2.3',
			hostKind: 'headless',
			// What `cue trigger` compares with the Cue lock to find this host's own engine.
			cueLockToken: cueEngineLockOwnerToken(),
		});
		expect(info?.cliSecret).toBeTruthy();
		if (process.platform !== 'win32') {
			expect(fs.statSync(path.join(dir, 'cli-server.json')).mode & 0o777).toBe(0o600);
		}
		expect(host.runtime.lock.mode).toBe('host');

		const client = createWsMaestroClient({ userDataDir: dir, reconcileIntervalMs: 0 });
		try {
			const attached = await client.connection.connect();
			expect(attached.ok && attached.value.label).toBe(`headless pid ${process.pid}`);
			const agents = await client.agents.list();
			expect(agents.ok && agents.value.map((agent) => agent.name)).toEqual(['Alpha']);
		} finally {
			await client.connection.close();
		}

		const report = await requestHostStatus(dir);
		expect(report).toMatchObject({
			pid: process.pid,
			version: '1.2.3',
			cue: { state: 'disabled' },
		});
	});

	it('refuses an evicted scoped tab and reopens a matching retained tab', async () => {
		const binding = {
			version: 1,
			state: 'bound',
			provider: 'grok',
			nativeSessionId: 'native',
			accountRef: 'account',
			host: { kind: 'local', identity: 'fixture-host' },
			cwd: dir,
		} as const;
		const sessionsFile = path.join(dir, 'maestro-sessions.json');
		fs.writeFileSync(
			sessionsFile,
			JSON.stringify({
				sessions: [
					{ id: 'a1', name: 'Alpha', toolType: 'grok', cwd: dir, aiTabs: [{ id: 'open' }] },
				],
			})
		);
		const archived = {
			tab: { id: 'evicted', agentSessionId: 'native', nativeSessionBinding: binding },
			index: 1,
			closedAt: 0,
		};
		await archiveClosedTab(dir, 'a1', {
			...archived,
			tab: {
				...archived.tab,
				agentSessionId: 'past-native',
				nativeSessionBinding: { ...binding, nativeSessionId: 'past-native' },
			},
		});
		for (let i = 0; i < MAX_CLOSED_TAB_ARCHIVE - 1; i++) {
			await archiveClosedTab(dir, 'a1', { tab: { id: `new-${i}` }, index: 1, closedAt: i + 1 });
		}
		await archiveClosedTab(dir, 'a1', {
			...archived,
			tab: { ...archived.tab, id: 'retained' },
			closedAt: MAX_CLOSED_TAB_ARCHIVE,
		});
		await start();
		const client = createWsMaestroClient({ userDataDir: dir, reconcileIntervalMs: 0 });
		try {
			expect((await client.connection.connect()).ok).toBe(true);
			const before = await client.tabs.closed?.('a1');
			expect(before?.ok && before.value).toHaveLength(MAX_CLOSED_TAB_ARCHIVE);
			expect(before?.ok && before.value.map((tab) => tab.tabId)).not.toContain('evicted');
			for (const target of [
				{
					tabId: 'evicted',
					expectedNativeSessionBinding: { ...binding, nativeSessionId: 'past-native' },
				},
				{
					tabId: 'retained',
					expectedNativeSessionBinding: { ...binding, accountRef: 'wrong-account' },
				},
			]) {
				expect(await client.tabs.reopen?.('a1', target)).toMatchObject({ ok: false });
			}
			const persisted = () => JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions[0];
			expect(persisted().aiTabs.map((tab: { id: string }) => tab.id)).toEqual(['open']);
			expect(await client.tabs.closed?.('a1')).toEqual(before);
			expect(
				await client.tabs.reopen?.('a1', {
					tabId: 'retained',
					expectedNativeSessionBinding: binding,
				})
			).toEqual({ ok: true, value: { tabId: 'retained' } });
			expect(persisted().aiTabs[1]).toMatchObject({
				id: 'retained',
				nativeSessionBinding: binding,
			});
		} finally {
			await client.connection.close();
		}
	});

	it('serves an agent History with the project shared History, skipping its own <hostname>.host file', async () => {
		const sharedDir = path.join(dir, '.maestro', 'history');
		fs.mkdirSync(sharedDir, { recursive: true });
		const line = (id: string) =>
			`${JSON.stringify({ id, type: 'USER', timestamp: 1, summary: id, projectPath: dir })}\n`;
		fs.writeFileSync(path.join(sharedDir, 'history-laptop.jsonl'), line('from-laptop'));
		const ownLabel = `${os.hostname()}.host`.replace(/[^a-zA-Z0-9._-]/g, '_');
		fs.writeFileSync(path.join(sharedDir, `history-${ownLabel}.jsonl`), line('own-copy'));
		await start();

		const client = createWsMaestroClient({ userDataDir: dir, reconcileIntervalMs: 0 });
		try {
			expect((await client.connection.connect()).ok).toBe(true);
			const listed = await client.history.list('a1');
			expect(listed.ok && listed.value.map((entry) => [entry.id, entry.hostname])).toEqual([
				['from-laptop', 'laptop'],
			]);
		} finally {
			await client.connection.close();
		}
	});

	// L31: the host writes a turn's synopsis after the turn's end; a client that read the History
	// then holds a list without it until the host says it wrote (`history:externalChange`).
	it('tells a connected client when it writes an agent History, and the next read has the write', async () => {
		const historyDir = path.join(dir, 'history');
		fs.mkdirSync(historyDir, { recursive: true });
		fs.writeFileSync(
			path.join(historyDir, 'a1.jsonl'),
			`${JSON.stringify({ id: 'e1', type: 'USER', timestamp: 1, summary: 'e1', projectPath: dir })}\n`
		);
		const host = await start();

		const client = createWsMaestroClient({ userDataDir: dir, reconcileIntervalMs: 0 });
		try {
			expect((await client.connection.connect()).ok).toBe(true);
			const changed: string[] = [];
			client.events.subscribe((event) => {
				if (event.type === 'history.changed') changed.push(event.agentId);
			});
			const before = await client.history.list('a1');
			expect(before.ok && before.value.map((entry) => entry.validated)).toEqual([undefined]);
			// Written on the host, not by this client.
			expect(await host.runtime.history.update('a1', 'e1', { validated: true })).toEqual({
				ok: true,
				value: { updated: true },
			});
			await vi.waitFor(() => expect(changed).toEqual(['a1']));
			const after = await client.history.list('a1');
			expect(after.ok && after.value.map((entry) => entry.validated)).toEqual([true]);
		} finally {
			await client.connection.close();
		}
	});

	it('serves the Cue answers of the engine it runs, and echoes the ones it cannot give', async () => {
		const host = await startRuntimeHost(options(), {
			...noCue,
			startCue: async () => ({
				...idleCue(),
				state: () => ({ state: 'running' as const }),
				answer: async (message) =>
					message.type === 'get_cue_subscriptions'
						? { type: 'cue_subscriptions', subscriptions: [{ id: 'a1::beat::beat' }] }
						: undefined,
			}),
		});
		running.push(host);

		const connection = new BridgeConnection({ userDataDir: dir });
		await connection.connect();
		try {
			await expect(
				connection.sendCommand({ type: 'get_cue_subscriptions' }, 'cue_subscriptions')
			).resolves.toMatchObject({ subscriptions: [{ id: 'a1::beat::beat' }] });
			await expect(
				connection.sendCommand({ type: 'get_cue_activity' }, 'cue_activity')
			).rejects.toMatchObject({ name: 'UnsupportedCommandError', hostKind: 'headless' });
		} finally {
			connection.disconnect();
		}
	});

	it('answers a peer dashboard asking for its projects token usage, before Cue', async () => {
		const read = vi.fn(async () => ({
			projects: [{ status: 'unsupported' as const, breakdowns: [], complete: false }],
		}));
		const host = await startRuntimeHost(options(), {
			...noCue,
			createTokenUsage: () => createHostTokenUsageAnswer(read),
		});
		running.push(host);

		const connection = new BridgeConnection({ userDataDir: dir });
		await connection.connect();
		try {
			await expect(
				connection.sendCommand(
					projectTokenUsageRequest([{ provider: 'opencode', projectPath: dir }]),
					PROJECT_TOKEN_USAGE_REPLY
				)
			).resolves.toMatchObject({
				success: true,
				projects: [{ status: 'unsupported', breakdowns: [] }],
			});
			expect(read).toHaveBeenCalledWith([{ provider: 'opencode', projectPath: dir }]);
		} finally {
			connection.disconnect();
		}
	});

	it('unpublishes first on stop, releases the lock, and closes the port', async () => {
		const host = await start();
		await host.stop();
		await host.stopped;

		expect(readCliServerInfoFrom(dir)).toBeNull();
		expect(fs.existsSync(path.join(dir, 'maestro-runtime.lock'))).toBe(false);
		await expect(requestHostStatus(dir)).rejects.toThrow();
		// A host that has stopped can be started again on the same directory.
		const again = await start();
		expect(readCliServerInfoFrom(dir)?.port).toBe(again.server.port);
	});

	it('stop is idempotent and does not remove the discovery file of a newer host', async () => {
		const host = await start();
		// Another host published since: its file is not ours to delete.
		writeCliServerInfoTo(dir, {
			port: 1,
			token: 't',
			pid: process.pid + 1,
			startedAt: Date.now(),
		});
		await Promise.all([host.stop(), host.stop()]);
		expect(readCliServerInfoFrom(dir)?.pid).toBe(process.pid + 1);
	});

	it('stops when the server asks to', async () => {
		const host = await start();
		expect(await requestHostStop(dir, {})).toEqual({ stopping: true });
		await host.stopped;
		expect(lines[lines.length - 1]).toBe('Host stopped.');
	});

	it('refuses a directory a live desktop is serving', async () => {
		// Any live pid that is not this process stands in for the desktop.
		writeCliServerInfoTo(dir, { port: 9, token: 't', pid: process.ppid, startedAt: Date.now() });
		await expect(startRuntimeHost(options(), noCue)).rejects.toBeInstanceOf(HostStartError);
		// Nothing was served and the other host's file is untouched.
		expect(readCliServerInfoFrom(dir)?.pid).toBe(process.ppid);
	});

	it('refuses to start from a bundle whose prompts cannot load, before it takes the directory', async () => {
		// `dir` holds no prompts/core, which is the bundle copied without its prompts.
		const createRuntime = vi.fn();
		await expect(
			startRuntimeHost(options(), { startCue: async () => idleCue(), createRuntime })
		).rejects.toBeInstanceOf(HostPromptsMissingError);
		await expect(
			startRuntimeHost(options(), { startCue: async () => idleCue(), createRuntime })
		).rejects.toThrow(/prompts/);

		expect(createRuntime).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(dir, 'maestro-runtime.lock'))).toBe(false);
		expect(readCliServerInfoFrom(dir)).toBeNull();
	});

	it('starts from a checkout, where the prompts are found from the bundle directory', async () => {
		// `dist/cli` is where the CLI bundle sits in a checkout; the probe is the real one.
		const host = await startRuntimeHost(
			{ ...options(), moduleDirectory: path.resolve(__dirname, '../../../../dist/cli') },
			{ startCue: async () => idleCue() }
		);
		running.push(host);
		expect(readCliServerInfoFrom(dir)?.pid).toBe(process.pid);
	});

	describe('sleep prevention', () => {
		it('holds while a Cue run is in flight, releases when idle, and reports it in status', async () => {
			const recorded = recordingGuard();
			const createSleepGuard = vi.fn(() => recorded.guard);
			let cueRuns = 0;
			let workChanged: (() => void) | undefined;
			const host = await startRuntimeHost(options(), {
				...noCue,
				createSleepGuard,
				startCue: async (context) => {
					workChanged = context.onWorkChanged;
					return { ...idleCue(), activeRuns: () => cueRuns };
				},
			});
			running.push(host);
			expect(createSleepGuard).toHaveBeenCalledWith(
				expect.objectContaining({ enabled: true, pid: process.pid })
			);

			cueRuns = 1;
			workChanged?.();
			// A burst of changes is one look, taken on the next turn of the event loop.
			workChanged?.();
			await vi.waitFor(() => expect(recorded.calls).toEqual([true]));
			expect(await requestHostStatus(dir)).toMatchObject({ preventingSleep: true });

			cueRuns = 0;
			workChanged?.();
			await vi.waitFor(() => expect(recorded.calls).toEqual([true, false]));
			expect(await requestHostStatus(dir)).toMatchObject({ preventingSleep: false });

			await host.stop();
			expect(recorded.stopped()).toBe(true);
		});

		it('looks at the work again on a runtime event', async () => {
			const recorded = recordingGuard();
			const host = await startRuntimeHost(options(), {
				...noCue,
				createSleepGuard: () => recorded.guard,
			});
			running.push(host);

			const client = createWsMaestroClient({ userDataDir: dir, reconcileIntervalMs: 0 });
			try {
				await client.connection.connect();
				// Renaming the agent raises `agent.updated` in the runtime.
				await client.agents.update('a1', { name: 'Renamed' });
				await vi.waitFor(() => expect(recorded.calls).toContain(false));
			} finally {
				await client.connection.close();
			}
		});

		it('is off under --no-prevent-sleep', async () => {
			const createSleepGuard = vi.fn(() => recordingGuard().guard);
			const host = await startRuntimeHost(
				{ ...options(), preventSleep: false },
				{ ...noCue, createSleepGuard }
			);
			running.push(host);
			expect(createSleepGuard).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
		});
	});

	describe('Cue in the host', () => {
		it('hands Cue the runtime it serves', async () => {
			const startCue = vi.fn(async () => idleCue());
			const host = await startRuntimeHost(options(), { ...noCue, startCue });
			running.push(host);

			expect(startCue).toHaveBeenCalledWith({
				userDataDir: dir,
				settingsFile: path.join(dir, 'maestro-settings.json'),
				runtime: host.runtime,
				onWorkChanged: expect.any(Function),
			});
		});

		it('reports a Cue run as work and will not stop over it without force', async () => {
			let cueRuns = 1;
			const host = await startRuntimeHost(options(), {
				...noCue,
				startCue: async () => ({ ...idleCue(), activeRuns: () => cueRuns }),
			});
			running.push(host);

			expect((await requestHostStatus(dir)).work).toMatchObject({ turns: 0, cueRuns: 1 });
			// The same work in process, which is what a signal drain waits on.
			expect(host.work()).toEqual({ turns: 0, runs: [], rounds: 0, consults: 0, cueRuns: 1 });
			expect(await requestHostStop(dir, {})).toMatchObject({
				stopping: false,
				reason: 'work-in-flight',
				work: { cueRuns: 1 },
			});
			// Still serving: the refusal stopped nothing.
			expect(readCliServerInfoFrom(dir)?.pid).toBe(process.pid);

			cueRuns = 0;
			expect(await requestHostStop(dir, {})).toEqual({ stopping: true });
			await host.stopped;
		});

		it('on a forced stop ends the Cue runs and waits for them before the runtime closes', async () => {
			const seen: string[] = [];
			let cueStopped!: () => void;
			const host = await startRuntimeHost(options(), {
				...noCue,
				startCue: async () => ({
					...idleCue(),
					activeRuns: () => 1,
					stop: () =>
						new Promise<void>((resolve) => {
							// The runtime still holds the directory while Cue's runs are being ended.
							seen.push(
								fs.existsSync(path.join(dir, 'maestro-runtime.lock'))
									? 'cue-stop:locked'
									: 'cue-stop'
							);
							cueStopped = () => {
								seen.push('cue-stopped');
								resolve();
							};
						}),
				}),
			});
			running.push(host);

			expect(await requestHostStop(dir, { force: true })).toEqual({ stopping: true });
			await vi.waitFor(() => expect(seen).toEqual(['cue-stop:locked']));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(fs.existsSync(path.join(dir, 'maestro-runtime.lock'))).toBe(true);
			expect(lines).not.toContain('Host stopped.');

			cueStopped();
			await host.stopped;
			expect(fs.existsSync(path.join(dir, 'maestro-runtime.lock'))).toBe(false);
			expect(lines[lines.length - 1]).toBe('Host stopped.');
		});

		/** The real host Cue over a fake engine that holds the lock, to see what a host stop does to it. */
		function engineCue() {
			const held: CueEngineLockInfo = {
				pid: process.pid,
				mode: 'standalone',
				startedAt: '2026-10-19T12:00:00.000Z',
			};
			const engine: HostCueEngine = {
				start: vi.fn(),
				stop: vi.fn(),
				triggerSubscription: vi.fn(() => true),
				getActiveRuns: vi.fn(() => []),
				stopAll: vi.fn(),
				drain: vi.fn(async () => ({})),
				forceStop: vi.fn(),
				refreshSession: vi.fn(),
				removeSession: vi.fn(),
			};
			const startCue: typeof startHostCue = (context) =>
				startHostCue(context, {
					isEnabled: async () => true,
					readLock: () => held,
					createEngine: async () => engine,
					startInbox: () => () => undefined,
					waitForRunsToEnd: async () => 0,
					pid: process.pid,
				});
			return { engine, startCue };
		}

		it('on `host stop` drains Cue with no wait, so the queue survives, and never stops the engine', async () => {
			const { engine, startCue } = engineCue();
			const host = await startRuntimeHost(options(), { ...noCue, startCue });
			running.push(host);
			expect(host.cue.state()).toEqual({ state: 'running' });

			expect(await requestHostStop(dir, {})).toEqual({ stopping: true });
			await host.stopped;
			expect(engine.drain).toHaveBeenCalledTimes(1);
			expect(engine.drain).toHaveBeenCalledWith({ timeoutMs: 0 });
			// `stop()` deletes the persisted queue the drain just wrote.
			expect(engine.stop).not.toHaveBeenCalled();
			expect(engine.stopAll).not.toHaveBeenCalled();
		});

		it('after a signal, the host stop joins the drain the signal started instead of starting another', async () => {
			const { engine, startCue } = engineCue();
			let finishDrain!: () => void;
			(engine.drain as ReturnType<typeof vi.fn>).mockImplementation(
				() =>
					new Promise((resolve) => {
						finishDrain = () => resolve({});
					})
			);
			const host = await startRuntimeHost(options(), { ...noCue, startCue });
			running.push(host);

			const drained = host.cue.drain(30_000);
			await vi.waitFor(() => expect(engine.drain).toHaveBeenCalledWith({ timeoutMs: 30_000 }));
			const stopping = host.stop();
			await new Promise((resolve) => setTimeout(resolve, 20));
			// Still draining: the runtime keeps the directory until Cue is done.
			expect(fs.existsSync(path.join(dir, 'maestro-runtime.lock'))).toBe(true);
			finishDrain();
			await Promise.all([drained, stopping]);
			expect(engine.drain).toHaveBeenCalledTimes(1);
			expect(engine.stop).not.toHaveBeenCalled();
		});

		it('finishes stopping when Cue fails to stop, and says so', async () => {
			const host = await startRuntimeHost(options(), {
				...noCue,
				startCue: async () => ({
					...idleCue(),
					stop: async () => {
						throw new Error('db closed');
					},
				}),
			});
			await host.stop();
			expect(lines).toContain('Stopping Cue failed: db closed');
			expect(fs.existsSync(path.join(dir, 'maestro-runtime.lock'))).toBe(false);
		});

		it('isolates Crew mirror provider lifecycle across concurrent hosts and restores the remaining active host on stop', async () => {
			const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-2-'));
			fs.writeFileSync(
				path.join(dir2, 'maestro-sessions.json'),
				JSON.stringify({ sessions: [], activeSessionId: null })
			);
			const makeMirror = (label: string) => {
				const stop = vi.fn();
				return {
					stop,
					provider: async () => ({ supported: true, snapshot: { host: label } }),
				};
			};
			const mirrorA = makeMirror('host-a');
			const mirrorB = makeMirror('host-b');
			try {
				const hostA = await startRuntimeHost(options(), {
					...noCue,
					createCrewMirror: () => mirrorA,
				});
				running.push(hostA);
				expect(await getCrewMirrorSnapshot()).toEqual({
					supported: true,
					snapshot: { host: 'host-a' },
				});

				const hostB = await startRuntimeHost(
					{
						...options(),
						paths: {
							userDataDir: dir2,
							productionDataDir: dir2,
							settingsFile: path.join(dir2, 'maestro-settings.json'),
							cliServerFile: path.join(dir2, 'cli-server.json'),
						},
					},
					{
						...noCue,
						createCrewMirror: () => mirrorB,
					}
				);
				running.push(hostB);
				expect(await getCrewMirrorSnapshot()).toEqual({
					supported: true,
					snapshot: { host: 'host-b' },
				});

				// Stopping host B restores host A's provider instead of wiping it to unsupported
				await hostB.stop();
				expect(mirrorB.stop).toHaveBeenCalledTimes(1);
				expect(mirrorA.stop).not.toHaveBeenCalled();
				expect(await getCrewMirrorSnapshot()).toEqual({
					supported: true,
					snapshot: { host: 'host-a' },
				});

				// Stopping the last host resets the provider to unsupported
				await hostA.stop();
				expect(mirrorA.stop).toHaveBeenCalledTimes(1);
				expect(await getCrewMirrorSnapshot()).toEqual({ supported: false });
			} finally {
				fs.rmSync(dir2, { recursive: true, force: true });
			}
		});
	});
});
