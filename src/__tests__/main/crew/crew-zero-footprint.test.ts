/**
 * CP-06-01 (P5-A): Zero-Footprint & Synchronous Teardown Regression Suite
 * for Maestro Crew (`com.maestro.crew`, EdgeLord Floor #5).
 *
 * Verifies:
 * 1. When `encoreFeatures.crew === false`:
 *    - 0 watchers, 0 timers, 0 SQLite handles open (neither ledger.db nor crew-cache.sqlite).
 *    - Every single `crew:*` IPC channel throws the exact sentinel `'CrewDisabled'`
 *      without logging unexpected IPC failures.
 *    - `maestro-cli crew` is completely hidden from `--help` output (and appears once enabled).
 * 2. Live enable -> active watching -> disable lifecycle:
 *    - Toggling `crew` ON starts workspace watchers, attaches the session tap, opens local
 *      cache + read-only ledger snapshot, and accepts IPC calls.
 *    - Toggling `crew` OFF via `createEncoreFeatureLifecycle` + `createCrewSupervisorHooks`
 *      invokes `stopAll()` and closes 100% of watchers, timers, tap, and SQLite handles
 *      synchronously (`0` leaked handles).
 */

import Database from 'better-sqlite3';
import { Command } from 'commander';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CREW_IPC_CHANNELS } from '../../../shared/crew/ipc';
import { resolveEncoreFeatures } from '../../../shared/encoreFeatureDefaults';
import {
	CrewService,
	createCrewSupervisorHooks,
	resetCrewServiceForTests,
	setCrewService,
	type CrewCommandRunner,
} from '../../../main/crew';
import { createEncoreFeatureLifecycle } from '../../../main/encore-feature-lifecycle';
import { registerCrewCommands } from '../../../cli/commands/crew';
import { listedSubcommands } from '../../../cli/utils/encore-gate';

// ---------------------------------------------------------------------------
// Minimal Electron IPC Mock (scoped strictly to this test)
// ---------------------------------------------------------------------------

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const loggerErrorMock = vi.fn();

vi.mock('electron', () => ({
	ipcMain: {
		handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
			ipcHandlers.set(channel, fn);
		},
	},
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
		error: (...args: unknown[]) => loggerErrorMock(...args),
	},
}));

import {
	configureCrewBootstrap,
	createLazyCrewSupervisorHooks,
	resetCrewLifecycleForTests,
	shutdownCrewIfLoaded,
} from '../../../main/crew/lifecycle';
import { registerCrewHandlers } from '../../../main/ipc/handlers/crew';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSettingsStore(crewEnabled: boolean) {
	const store = new Map<string, unknown>([['encoreFeatures', { crew: crewEnabled }]]);
	return {
		get: (key: string) => store.get(key),
		set: (key: string, value: unknown) => {
			store.set(key, value);
		},
		setCrewEnabled: (enabled: boolean) => {
			store.set('encoreFeatures', { crew: enabled });
		},
	};
}

function makeReadOnlyStubRunner(): CrewCommandRunner {
	return async ({ command, args }) => {
		if (command === 'git' && args[0] === '--version') {
			return { exitCode: 0, stdout: 'git version 2.45.0\n', stderr: '' };
		}
		if (command === 'node' && args[0] === '--version') {
			return { exitCode: 0, stdout: 'v22.5.0\n', stderr: '' };
		}
		return { exitCode: 1, stdout: '', stderr: 'not installed' };
	};
}

function createMinimalLedgerDb(ledgerPath: string): void {
	fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
	const db = new Database(ledgerPath);
	db.pragma('journal_mode = WAL');
	db.pragma('user_version = 12');
	db.exec(`
		CREATE TABLE efforts (
			effort_id TEXT PRIMARY KEY,
			title TEXT,
			domain TEXT,
			status TEXT,
			workspace_label TEXT,
			verified_value_vv REAL,
			created_at_ms INTEGER,
			updated_at_ms INTEGER
		);
	`);
	db.prepare(
		`INSERT INTO efforts (effort_id, title, domain, status, workspace_label, verified_value_vv, created_at_ms, updated_at_ms)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	).run(
		'eff-zf-1',
		'Zero Footprint Effort',
		'core',
		'active',
		'repo-a',
		5.0,
		1_750_000_000_000,
		1_750_000_000_000
	);
	db.close();
}

describe('CP-06-01 (P5-A): Crew Zero-Footprint & Synchronous Teardown', () => {
	let tmpDir: string;
	let cleanupHandlers: (() => void) | null = null;
	let service: CrewService | null = null;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-crew-zerofootprint-'));
		ipcHandlers.clear();
		loggerErrorMock.mockClear();
		resetCrewServiceForTests();
	});

	afterEach(() => {
		cleanupHandlers?.();
		cleanupHandlers = null;
		service?.stopAll();
		service = null;
		resetCrewServiceForTests();
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup
		}
	});

	it('leaves 0 watchers, 0 timers, 0 SQLite handles, throws CrewDisabled on every crew:* IPC channel, and hides maestro-cli crew when disabled', async () => {
		const configDir = path.join(tmpDir, 'crew-config');
		const ledgerPath = path.join(configDir, 'ledger.db');
		createMinimalLedgerDb(ledgerPath);

		const wsA = path.join(tmpDir, 'workspace-a');
		const wsB = path.join(tmpDir, 'workspace-b');
		fs.mkdirSync(path.join(wsA, '.crew', 'flashmob'), { recursive: true });
		fs.mkdirSync(path.join(wsB, '.crew', 'flashmob'), { recursive: true });

		const settingsStore = makeSettingsStore(false);
		service = new CrewService({
			settingsStore,
			cacheDbPath: path.join(tmpDir, 'crew-cache.sqlite'),
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: true,
			setupCommandRunner: makeReadOnlyStubRunner(),
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-a', workspaceRoot: wsA },
				{ workspaceId: 'ws-b', workspaceRoot: wsB },
			],
		});
		setCrewService(service);

		const safeSend = vi.fn();
		cleanupHandlers = registerCrewHandlers({
			settingsStore,
			safeSend,
			getService: () => service,
		});

		// Boot lifecycle while encoreFeatures.crew === false MUST NOT start anything
		const hooks = createCrewSupervisorHooks(() => service);
		const lifecycle = createEncoreFeatureLifecycle({
			onError: () => {},
		});
		lifecycle.attach({ crew: hooks }, settingsStore.get('encoreFeatures'));
		lifecycle.startIfEnabled('crew', settingsStore.get('encoreFeatures'));

		expect(service.isStarted()).toBe(false);
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});
		// Local cache DB file should not even be created while disabled
		expect(fs.existsSync(path.join(tmpDir, 'crew-cache.sqlite'))).toBe(false);

		// EVERY single crew:* IPC channel MUST throw 'CrewDisabled' with zero error log noise
		const allChannels = Object.values(CREW_IPC_CHANNELS);
		expect(allChannels.length).toBeGreaterThanOrEqual(20);
		for (const channel of allChannels) {
			const handler = ipcHandlers.get(channel);
			expect(handler, `missing IPC handler for ${channel}`).toBeTypeOf('function');
			await expect(handler!({}, {})).rejects.toThrow('CrewDisabled');
		}
		expect(loggerErrorMock).not.toHaveBeenCalled();

		// Handles MUST STILL be 100% zero after probing every disabled IPC channel
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});

		// maestro-cli crew MUST be hidden from --help when encoreFeatures.crew === false
		const disabledProgram = new Command('maestro-cli');
		registerCrewCommands(disabledProgram, resolveEncoreFeatures({ crew: false }));
		const disabledSubcommands = listedSubcommands(disabledProgram).map((c) => c.name());
		expect(disabledSubcommands).not.toContain('crew');
		expect(disabledProgram.helpInformation()).not.toContain('crew [options]');
		expect(disabledProgram.helpInformation()).not.toMatch(/^\s+crew\b/m);

		// Sanity contrast: crew IS listed in --help when encoreFeatures.crew === true
		const enabledProgram = new Command('maestro-cli');
		registerCrewCommands(enabledProgram, resolveEncoreFeatures({ crew: true }));
		const enabledSubcommands = listedSubcommands(enabledProgram).map((c) => c.name());
		expect(enabledSubcommands).toContain('crew');
		expect(enabledProgram.helpInformation()).toMatch(/^\s+crew\b/m);
	});

	it('toggles crew ON -> watches workspaces & opens handles -> toggles crew OFF -> stopAll() closes 100% of handles synchronously', async () => {
		const configDir = path.join(tmpDir, 'crew-toggle-config');
		const ledgerPath = path.join(configDir, 'ledger.db');
		createMinimalLedgerDb(ledgerPath);

		const ws1 = path.join(tmpDir, 'ws-one');
		const ws2 = path.join(tmpDir, 'ws-two');
		fs.mkdirSync(path.join(ws1, '.crew', 'flashmob'), { recursive: true });
		fs.mkdirSync(path.join(ws2, '.crew', 'flashmob'), { recursive: true });

		const settingsStore = makeSettingsStore(false);
		const tapUnbindSpy = vi.fn();
		service = new CrewService({
			settingsStore,
			cacheDbPath: path.join(tmpDir, 'crew-toggle-cache.sqlite'),
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: true,
			setupCommandRunner: makeReadOnlyStubRunner(),
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-1', workspaceRoot: ws1 },
				{ workspaceId: 'ws-2', workspaceRoot: ws2 },
			],
			tapCallbacks: {
				subscribeProcessChunk: () => tapUnbindSpy,
			},
		});
		setCrewService(service);

		const safeSend = vi.fn();
		cleanupHandlers = registerCrewHandlers({
			settingsStore,
			safeSend,
			getService: () => service,
		});

		const hooks = createCrewSupervisorHooks(() => service);
		const lifecycle = createEncoreFeatureLifecycle({
			onError: () => {},
		});
		lifecycle.attach({ crew: hooks }, settingsStore.get('encoreFeatures'));

		// 1. Toggle ON
		settingsStore.setCrewEnabled(true);
		lifecycle.apply(settingsStore.get('encoreFeatures'));
		await Promise.resolve();
		await Promise.resolve();

		// Trigger a status read so the read-only ledger.db handle is actively opened too
		const statusHandler = ipcHandlers.get(CREW_IPC_CHANNELS.status)!;
		const status = (await statusHandler({}, { workspaceScope: 'all' })) as {
			ledgerConnected: boolean;
		};
		expect(status.ledgerConnected).toBe(true);

		const openWhileEnabled = service.getOpenHandleCounts();
		expect(service.isStarted()).toBe(true);
		// 2 workspace watchers + 1 ledger WAL watcher = 3 active watcher handles
		expect(openWhileEnabled.watchers).toBe(3);
		expect(openWhileEnabled.ledgerOpen).toBe(true);
		expect(openWhileEnabled.cacheOpen).toBe(true);
		expect(openWhileEnabled.tapAttached).toBe(true);

		// 2. Toggle OFF -> lifecycle calls hooks.stopAll() synchronously
		settingsStore.setCrewEnabled(false);
		lifecycle.apply(settingsStore.get('encoreFeatures'));

		// Immediately on return (zero awaits!), 100% of handles MUST be closed
		expect(service.isStarted()).toBe(false);
		expect(tapUnbindSpy).toHaveBeenCalledTimes(1);
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});

		// Subsequent IPC calls immediately fail closed with 'CrewDisabled'
		await expect(statusHandler({}, {})).rejects.toThrow('CrewDisabled');
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});
	});

	it('never loads Crew implementation modules at startup or quit while disabled, and loads lazily on first enable', async () => {
		resetCrewLifecycleForTests();
		const loadModuleSpy = vi.fn();
		const stopAllSpy = vi.fn();
		const startSpy = vi.fn(async () => {});
		let started = false;
		const fakeService = {
			isStarted: () => started,
			start: async () => {
				started = true;
				await startSpy();
			},
			stopAll: () => {
				started = false;
				stopAllSpy();
			},
		};
		const fakeModule = {
			getCrewService: () => fakeService,
			onCrewServiceChanged: () => () => {},
			createCrewSupervisorHooks: () => ({
				reconcile: () => {
					void fakeService.start();
				},
				stopAll: () => fakeService.stopAll(),
			}),
		};
		loadModuleSpy.mockReturnValue(fakeModule);

		try {
			configureCrewBootstrap(() => fakeService as never, {
				loadModule: loadModuleSpy as never,
			});
			const lazyHooks = createLazyCrewSupervisorHooks();
			const lifecycle = createEncoreFeatureLifecycle({ onError: () => {} });
			lifecycle.attach({ crew: lazyHooks }, { crew: false });
			lifecycle.startIfEnabled('crew', { crew: false });

			// Disabled boot + shutdown MUST NOT invoke loadModule or touch Crew
			expect(loadModuleSpy).not.toHaveBeenCalled();
			shutdownCrewIfLoaded();
			expect(loadModuleSpy).not.toHaveBeenCalled();
			expect(stopAllSpy).not.toHaveBeenCalled();

			// Enabling triggers lazy load + reconcile exactly once
			lifecycle.apply({ crew: true });
			expect(loadModuleSpy).toHaveBeenCalledTimes(1);
			expect(startSpy).toHaveBeenCalledTimes(1);

			// Disabling / shutdown stops the loaded service synchronously
			lifecycle.apply({ crew: false });
			expect(stopAllSpy).toHaveBeenCalledTimes(1);
		} finally {
			resetCrewLifecycleForTests();
		}

		// Static source verification: main startup, quit-handler, IPC handler, and WS handler
		// MUST NOT hold eager runtime imports of `./crew` or `crew-service`.
		const repoRoot = path.resolve(__dirname, '../../../..');
		const guardedFiles = [
			'src/main/index.ts',
			'src/main/app-lifecycle/quit-handler.ts',
			'src/main/ipc/handlers/crew.ts',
			'src/main/web-server/handlers/messageHandlers/crew.ts',
		];
		for (const rel of guardedFiles) {
			const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
			expect(src, `${rel} must not statically import ./crew`).not.toMatch(
				/^\s*import\s+(?!type\b)[^;]*?from\s+['"][^'"]*\/crew(?:\/(?:index|crew-service))?['"]/m
			);
		}
	});
});
