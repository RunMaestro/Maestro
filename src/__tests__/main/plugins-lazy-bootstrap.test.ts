/**
 * Regression tests for lazy plugin bootstrap and lazy Cue imports in main/index.ts.
 *
 * Guarantees:
 * 1. `src/main/index.ts` has ZERO static value imports of heavy plugin or Cue
 *    runtime modules (only `import type` is allowed at top level).
 * 2. `bootstrapPlugins()` cleanly swaps lazy IPC placeholders, handles in-flight
 *    community channel calls, enforces consent/allowlist security gates, and
 *    aborts without opening authority when shutdown races bootstrap.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';

const {
	ipcHandlers,
	ipcRemoveHandler,
	ipcHandle,
	mockRegisterPluginsHandlers,
	mockSetActivePluginManager,
	mockStopActivePluginManager,
	mockGetActivePluginManager,
	mockSetHeadlessAgentRunner,
	mockConfigurePluginCueHost,
} = vi.hoisted(() => {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const removeHandler = vi.fn((channel: string) => {
		handlers.delete(channel);
	});
	const handle = vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
		handlers.set(channel, fn);
	});
	return {
		ipcHandlers: handlers,
		ipcRemoveHandler: removeHandler,
		ipcHandle: handle,
		mockRegisterPluginsHandlers: vi.fn(),
		mockSetActivePluginManager: vi.fn(),
		mockStopActivePluginManager: vi.fn(),
		mockGetActivePluginManager: vi.fn(() => null),
		mockSetHeadlessAgentRunner: vi.fn(),
		mockConfigurePluginCueHost: vi.fn(),
	};
});

vi.mock('electron', () => ({
	ipcMain: {
		handle: ipcHandle,
		removeHandler: ipcRemoveHandler,
	},
	BrowserWindow: class {},
	app: { getPath: () => os.tmpdir() },
}));

vi.mock('../../main/ipc/handlers/plugins', () => ({
	registerPluginsHandlers: mockRegisterPluginsHandlers,
}));

vi.mock('../../main/plugins/plugin-manager-singleton', () => ({
	setActivePluginManager: mockSetActivePluginManager,
	stopActivePluginManager: mockStopActivePluginManager,
	getActivePluginManager: mockGetActivePluginManager,
	setHeadlessAgentRunner: mockSetHeadlessAgentRunner,
}));

vi.mock('../../main/cue/triggers/cue-plugin-trigger-source', () => ({
	configurePluginCueHost: mockConfigurePluginCueHost,
}));

import { bootstrapPlugins, reconcileDormantRelayState } from '../../main/plugins/bootstrap-plugins';
import { RelayConversations } from '../../main/plugins/relay-conversations';

function collectStaticValueImportSpecifiers(filePath: string): string[] {
	const source = fs.readFileSync(filePath, 'utf8');
	const sf = ts.createSourceFile(path.basename(filePath), source, ts.ScriptTarget.Latest, true);
	const specifiers: string[] = [];
	for (const stmt of sf.statements) {
		if (!ts.isImportDeclaration(stmt)) continue;
		if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
		const clause = stmt.importClause;
		if (!clause) {
			// Side-effect import `import './foo'`
			specifiers.push(stmt.moduleSpecifier.text);
			continue;
		}
		if (clause.isTypeOnly) continue;
		// Check if every named binding is type-only (e.g., `import { type Foo } from '...'`)
		const hasDefault = Boolean(clause.name);
		const named = clause.namedBindings;
		if (
			!hasDefault &&
			named &&
			ts.isNamedImports(named) &&
			named.elements.length > 0 &&
			named.elements.every((el) => el.isTypeOnly)
		) {
			continue;
		}
		specifiers.push(stmt.moduleSpecifier.text);
	}
	return specifiers;
}

describe('src/main/index.ts static import boundary (lazy plugin & Cue startup)', () => {
	const indexPath = path.join(__dirname, '../../main/index.ts');
	const valueImports = collectStaticValueImportSpecifiers(indexPath);

	it('has zero static value imports of heavy plugin runtime modules', () => {
		const forbiddenPluginImports = valueImports.filter(
			(spec) =>
				spec.startsWith('./plugins/') ||
				spec.startsWith('../shared/plugins/') ||
				spec === 'ws' ||
				spec === 'https' ||
				spec === 'child_process'
		);
		expect(forbiddenPluginImports).toEqual([]);
	});

	it('has zero static value imports of Cue runtime modules', () => {
		const forbiddenCueImports = valueImports.filter(
			(spec) => spec.startsWith('./cue/') || spec === './cue-autorun-launcher'
		);
		expect(forbiddenCueImports).toEqual([]);
	});

	it('wires lazy dynamic import for bootstrap-plugins and lazy IPC registration', () => {
		const source = fs.readFileSync(indexPath, 'utf8');
		expect(source).toContain("import('./plugins/bootstrap-plugins')");
		expect(source).toContain('registerLazyPluginIpcHandlers()');
		expect(source).toContain('ensurePluginsBootstrapped()');
	});

	it('re-reads encoreFeatures fresh before deferred Pianola and plugins startIfEnabled', () => {
		const source = fs.readFileSync(indexPath, 'utf8');
		expect(source).toMatch(
			/const currentEncoreFeatures = readOnlyStore\.get\('encoreFeatures'\);\s*encoreLifecycle\.startIfEnabled\('pianola', currentEncoreFeatures\);\s*encoreLifecycle\.startIfEnabled\('plugins', currentEncoreFeatures\);/
		);
	});

	it('keeps Cue executor, stats query, policy runtime, and cue-db out of static startup imports', () => {
		const ipcBootstrapPath = path.join(__dirname, '../../main/ipc/bootstrap/index.ts');
		const cuePolicyHandlerPath = path.join(__dirname, '../../main/ipc/handlers/cue-policy.ts');
		const cuePolicyRuntimePath = path.join(
			__dirname,
			'../../main/cue/policy/cue-policy-runtime.ts'
		);

		const ipcBootstrapImports = collectStaticValueImportSpecifiers(ipcBootstrapPath);
		expect(ipcBootstrapImports).not.toContain('../../cue/cue-executor');
		expect(ipcBootstrapImports).not.toContain('../../cue/stats/cue-stats-query');

		const cuePolicyHandlerImports = collectStaticValueImportSpecifiers(cuePolicyHandlerPath);
		expect(cuePolicyHandlerImports).not.toContain('../../cue/policy/cue-policy-runtime');
		expect(cuePolicyHandlerImports).not.toContain('../../cue/policy/cue-policy-receipt-ledger');
		expect(cuePolicyHandlerImports).not.toContain('../../cue/cue-db');

		const cuePolicyRuntimeImports = collectStaticValueImportSpecifiers(cuePolicyRuntimePath);
		expect(cuePolicyRuntimeImports).not.toContain('../cue-db');
	});

	it('keeps newly deferred handlers, utilities, startup services, and node-pty out of static imports', () => {
		const mainDir = path.join(__dirname, '../../main');
		expect(valueImports).not.toContain('./maestro-run');
		expect(valueImports).not.toContain('./usage-refresh-scheduler');
		expect(valueImports).not.toContain('./claude-tui-canary');
		expect(valueImports).not.toContain('./harness-control/HarnessRulesService');

		expect(
			collectStaticValueImportSpecifiers(path.join(mainDir, 'ipc/bootstrap/index.ts'))
		).not.toContain('../../federation');
		expect(
			collectStaticValueImportSpecifiers(path.join(mainDir, 'ipc/handlers/dataview.ts'))
		).not.toContain('../../dataview/dataview-service');
		expect(
			collectStaticValueImportSpecifiers(path.join(mainDir, 'ipc/handlers/documentGraph.ts'))
		).not.toContain('chokidar');
		expect(
			collectStaticValueImportSpecifiers(path.join(mainDir, 'utils/zip-archive.ts'))
		).not.toContain('archiver');
		expect(
			collectStaticValueImportSpecifiers(path.join(mainDir, 'utils/zip-archive.ts'))
		).not.toContain('fflate');
		expect(
			collectStaticValueImportSpecifiers(
				path.join(mainDir, 'process-manager/spawners/PtySpawner.ts')
			)
		).not.toContain('node-pty');
	});

	it('keeps heavy boot-deferred services and handler barrels out of top-level static imports', () => {
		const mainDir = path.join(__dirname, '../../main');
		const deferredIndexImports = [
			'./ipc/handlers',
			'./ipc/bootstrap',
			'./process-manager',
			'./agents',
			'./stats',
			'./history-manager',
			'./wakatime-manager',
			'./maestro-cli-manager',
			'./quick-chat',
			'./app-menu',
			'./window-cycle',
			'./process-listeners-wiring',
			'./agent-run/setup-capture-listener',
			'./app-lifecycle',
			'./app-lifecycle/quit-handler',
			'./media/media-stream',
			'./concerto-html',
		];
		for (const spec of deferredIndexImports) {
			expect(valueImports).not.toContain(spec);
		}

		const ipcBootstrapImports = collectStaticValueImportSpecifiers(
			path.join(mainDir, 'ipc/bootstrap/index.ts')
		);
		expect(ipcBootstrapImports).not.toContain('../handlers');
		expect(ipcBootstrapImports).not.toContain('../../stats');
	});

	it('opens the primary window shell before IPC setup and avoids protocol double-copy buffering', () => {
		const source = fs.readFileSync(indexPath, 'utf8');
		const shellIdx = source.indexOf('openPrimaryWindowShell()');
		const criticalIpcIdx = source.indexOf('setupCriticalIpcHandlers(ipcBootstrapDeps)');
		const loadWindowsIdx = source.indexOf('loadRestoredWindows(primaryShell, restoredWindowSpecs)');
		const deferredIpcIdx = source.indexOf('setupDeferredIpcHandlers(ipcBootstrapDeps)');
		const deferredStatsIdx = source.indexOf('statsDb.ensureStatsInitialized()');

		expect(shellIdx).toBeGreaterThan(-1);
		expect(criticalIpcIdx).toBeGreaterThan(shellIdx);
		expect(loadWindowsIdx).toBeGreaterThan(criticalIpcIdx);
		expect(deferredIpcIdx).toBeGreaterThan(loadWindowsIdx);
		expect(deferredStatsIdx).toBeGreaterThan(loadWindowsIdx);

		// UF-8: neither maestro-image:// nor app:// should double-copy via new Uint8Array(data).
		expect(source).not.toContain('new Response(new Uint8Array(data)');
		expect(source).toContain('Readable.toWeb(nodeStream)');
		expect(source).toContain(
			'new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)'
		);
	});
});

describe('bootstrapPlugins lifecycle and shutdown safety', () => {
	let tempDir: string;

	function makeDeps(overrides: Partial<Parameters<typeof bootstrapPlugins>[0]> = {}) {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-plugins-test-'));
		let pluginsEnabled = true;
		const store = {
			get: vi.fn((key: string, def?: unknown) => {
				if (key === 'encoreFeatures') return { plugins: pluginsEnabled };
				if (key === 'pluginTrustedKeys') return [];
				if (key === 'shellEnvVars') return {};
				return def;
			}),
			set: vi.fn(),
			delete: vi.fn(),
		};
		const sessionsStore = {
			get: vi.fn((_key: string, def?: unknown) => def ?? []),
			set: vi.fn(),
		};
		const emptyStore = {
			get: vi.fn((_key: string, def?: unknown) => def ?? {}),
			set: vi.fn(),
		};
		const authStore = {
			readGrants: vi.fn(() => []),
			revoke: vi.fn(),
			uninstall: vi.fn(),
			isEnabled: vi.fn(() => false),
			isSessionOnly: vi.fn(() => true),
			entryIdentity: vi.fn(() => null),
			verify: vi.fn(() => ({ authorized: false, reason: 'missing' })),
			setAllowlistScope: vi.fn(() => false),
			onPluginAuthorizationChange: vi.fn(() => () => {}),
		};
		const fakeWebContents = { id: 1, send: vi.fn(), isDestroyed: () => false };
		const fakeWindow = { webContents: fakeWebContents, isDestroyed: () => false };
		const pluginHostViews = {
			getDeclared: vi.fn(() => null),
			remove: vi.fn(() => false),
			update: vi.fn(() => false),
			purge: vi.fn(),
			purgeAll: vi.fn(),
			sync: vi.fn(),
			replay: vi.fn(),
		};

		return {
			setPluginsEnabled: (next: boolean) => {
				pluginsEnabled = next;
			},
			fakeWebContents,
			deps: {
				app: { getPath: () => tempDir } as never,
				store: store as never,
				sessionsStore: sessionsStore as never,
				agentConfigsStore: emptyStore as never,
				claudeSessionOriginsStore: emptyStore as never,
				agentSessionOriginsStore: emptyStore as never,
				safeSend: vi.fn(),
				getMainWindow: () => fakeWindow as never,
				getProcessManager: () => null,
				getAgentDetector: () => null,
				getWebServer: () => null,
				getCueEngine: () => null,
				getPianolaSupervisor: () => null,
				getAgentConfigForAgent: () => ({}),
				getNoteSessionActivated: () => null,
				arePluginHostViewsEnabled: () => false,
				pluginHostViews: pluginHostViews as never,
				mainDir: tempDir,
				authStore: authStore as never,
				lazyIpcChannels: ['plugins:list', 'plugins:contributions', 'plugins:request-consent'],
				isShuttingDown: () => false,
				...overrides,
			},
		};
	}

	afterEach(() => {
		ipcHandlers.clear();
		vi.clearAllMocks();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it('replaces lazy IPC channels, registers real handlers, and serves in-flight calls', async () => {
		const { deps, setPluginsEnabled, fakeWebContents } = makeDeps();
		const runtime = await bootstrapPlugins(deps);

		expect(ipcRemoveHandler).toHaveBeenCalledWith('plugins:list');
		expect(ipcRemoveHandler).toHaveBeenCalledWith('plugins:contributions');
		expect(ipcRemoveHandler).toHaveBeenCalledWith('plugins:request-consent');
		expect(mockConfigurePluginCueHost).toHaveBeenCalledTimes(1);
		expect(mockRegisterPluginsHandlers).toHaveBeenCalledTimes(1);
		expect(mockSetActivePluginManager).toHaveBeenCalledWith(
			runtime.pluginManager,
			expect.any(Function)
		);
		expect(ipcHandlers.has('plugins:request-consent')).toBe(true);
		expect(ipcHandlers.has('plugins:confirm-consent')).toBe(true);
		expect(ipcHandlers.has('plugins:cancel-consent')).toBe(true);
		expect(ipcHandlers.has('plugins:set-agent-allowlist')).toBe(true);

		// In-flight community IPC delegation returns valid snapshots when enabled.
		const fakeEvent = { sender: fakeWebContents } as never;
		const list = (await runtime.invokeCommunityChannel('plugins:list', fakeEvent)) as {
			hostApiVersion: string;
			plugins: unknown[];
		};
		expect(typeof list.hostApiVersion).toBe('string');
		expect(Array.isArray(list.plugins)).toBe(true);
		expect(await runtime.invokeCommunityChannel('plugins:get-activity', fakeEvent)).toEqual({});
		expect(await runtime.invokeCommunityChannel('plugins:get-groupings', fakeEvent)).toEqual([]);
		expect(runtime.handleCancelConsent()).toEqual({ ok: false, reason: 'cancelled' });

		// Untrusted sender is rejected before feature gate on consent and allowlist channels.
		const untrustedEvent = { sender: { id: 999 } } as never;
		await expect(runtime.handleRequestConsent(untrustedEvent, 'com.example.p')).rejects.toThrow(
			'UntrustedConsentRequester'
		);
		await expect(
			runtime.handleSetAgentAllowlist(untrustedEvent, 'com.example.p', [])
		).rejects.toThrow('UntrustedAllowlistRequester');

		// Feature turned off throws PluginsDisabled cleanly.
		setPluginsEnabled(false);
		await expect(runtime.invokeCommunityChannel('plugins:list', fakeEvent)).rejects.toThrow(
			'PluginsDisabled'
		);
		await expect(runtime.handleRequestConsent(fakeEvent, 'com.example.p')).rejects.toThrow(
			'PluginsDisabled'
		);

		runtime.shutdown();
		runtime.stopToolAuthority();
		expect(mockStopActivePluginManager).toHaveBeenCalledTimes(1);
	});

	it('rejects cleanly without opening ingress, Cue host, or IPC handlers when shutting down', async () => {
		const { deps } = makeDeps({ isShuttingDown: () => true });
		await expect(bootstrapPlugins(deps)).rejects.toThrow('PluginsShuttingDown');

		expect(mockSetActivePluginManager).not.toHaveBeenCalled();
		expect(mockConfigurePluginCueHost).not.toHaveBeenCalled();
		expect(mockRegisterPluginsHandlers).not.toHaveBeenCalled();
		expect(ipcRemoveHandler).not.toHaveBeenCalled();
		expect(mockStopActivePluginManager).toHaveBeenCalledTimes(1);
	});

	it('rejects an awaiting IPC install call when shutdown begins while bootstrap is in flight', async () => {
		let shuttingDown = false;
		const { deps, fakeWebContents } = makeDeps({ isShuttingDown: () => shuttingDown });
		// Hold bootstrap on an in-flight dormant recovery so shutdown can race it.
		fs.mkdirSync(path.join(tempDir, 'relay-conversations'), { recursive: true });
		let releaseDormant!: () => void;
		const dormantGate = new Promise<void>((resolve) => {
			releaseDormant = resolve;
		});
		const reconcileSpy = vi
			.spyOn(RelayConversations.prototype, 'reconcileInterrupted')
			.mockImplementationOnce(() => dormantGate);

		try {
			const dormantPromise = reconcileDormantRelayState({
				userDataPath: tempDir,
				sessionsStore: deps.sessionsStore,
				claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
				agentSessionOriginsStore: deps.agentSessionOriginsStore,
				isShuttingDown: () => shuttingDown,
			});

			// Simulate a lazy IPC handler (`plugins:install`) awaiting bootstrap.
			const ipcCall = (async () => {
				const runtime = await bootstrapPlugins(deps);
				return runtime.invokeCommunityChannel(
					'plugins:install',
					{ sender: fakeWebContents } as never,
					path.join(tempDir, 'fake-plugin')
				);
			})();

			// Quit begins before bootstrap finishes.
			shuttingDown = true;
			releaseDormant();

			await dormantPromise;
			await expect(ipcCall).rejects.toThrow('PluginsShuttingDown');
			expect(mockSetActivePluginManager).not.toHaveBeenCalled();
			expect(mockRegisterPluginsHandlers).not.toHaveBeenCalled();
			expect(mockConfigurePluginCueHost).not.toHaveBeenCalled();
		} finally {
			reconcileSpy.mockRestore();
		}
	});

	it('blocks community IPC mutations on an already-bootstrapped runtime once shutdown starts', async () => {
		let shuttingDown = false;
		const { deps, fakeWebContents } = makeDeps({ isShuttingDown: () => shuttingDown });
		const runtime = await bootstrapPlugins(deps);
		const installSpy = vi.spyOn(runtime.pluginManager, 'install');

		shuttingDown = true;
		await expect(
			runtime.invokeCommunityChannel(
				'plugins:install',
				{ sender: fakeWebContents } as never,
				path.join(tempDir, 'fake-plugin')
			)
		).rejects.toThrow('PluginsShuttingDown');
		expect(installSpy).not.toHaveBeenCalled();

		runtime.shutdown();
		runtime.stopToolAuthority();
	});

	it('serializes dormant Relay recovery before live bootstrap and skips dormant calls after live bootstrap starts', async () => {
		const { deps } = makeDeps();
		fs.mkdirSync(path.join(tempDir, 'relay-conversations'), { recursive: true });

		const order: string[] = [];
		let releaseDormant!: () => void;
		const dormantGate = new Promise<void>((resolve) => {
			releaseDormant = resolve;
		});
		const reconcileSpy = vi
			.spyOn(RelayConversations.prototype, 'reconcileInterrupted')
			.mockImplementationOnce(async () => {
				order.push('dormant:start');
				await dormantGate;
				order.push('dormant:end');
			})
			.mockImplementationOnce(async () => {
				order.push('live:start');
				order.push('live:end');
			});

		try {
			const dormant1 = reconcileDormantRelayState({
				userDataPath: tempDir,
				sessionsStore: deps.sessionsStore,
				claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
				agentSessionOriginsStore: deps.agentSessionOriginsStore,
			});
			// A duplicate dormant call for the same data directory shares the in-flight promise.
			const dormant2 = reconcileDormantRelayState({
				userDataPath: tempDir,
				sessionsStore: deps.sessionsStore,
				claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
				agentSessionOriginsStore: deps.agentSessionOriginsStore,
			});
			expect(dormant2).toBe(dormant1);
			expect(order).toEqual(['dormant:start']);

			// Start live bootstrap while dormant recovery is still in flight.
			const livePromise = bootstrapPlugins(deps);
			await Promise.resolve();
			await Promise.resolve();

			// Live bootstrap MUST NOT construct/expose live Relay operations yet.
			expect(order).toEqual(['dormant:start']);
			expect(mockSetActivePluginManager).not.toHaveBeenCalled();

			// Any dormant recovery attempted once live bootstrap has started is a no-op.
			await reconcileDormantRelayState({
				userDataPath: tempDir,
				sessionsStore: deps.sessionsStore,
				claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
				agentSessionOriginsStore: deps.agentSessionOriginsStore,
			});
			expect(reconcileSpy).toHaveBeenCalledTimes(1);

			// Release dormant recovery; live bootstrap now proceeds and runs live recovery after.
			releaseDormant();
			const [, runtime] = await Promise.all([dormant1, livePromise]);
			await Promise.resolve();

			expect(order).toEqual(['dormant:start', 'dormant:end', 'live:start', 'live:end']);
			expect(reconcileSpy).toHaveBeenCalledTimes(2);
			expect(mockSetActivePluginManager).toHaveBeenCalledTimes(1);

			// Calling dormant recovery after live bootstrap completed also stays a no-op.
			await reconcileDormantRelayState({
				userDataPath: tempDir,
				sessionsStore: deps.sessionsStore,
				claudeSessionOriginsStore: deps.claudeSessionOriginsStore,
				agentSessionOriginsStore: deps.agentSessionOriginsStore,
			});
			expect(reconcileSpy).toHaveBeenCalledTimes(2);

			runtime.shutdown();
			runtime.stopToolAuthority();
		} finally {
			reconcileSpy.mockRestore();
		}
	});
});
