vi.mock('../../../main/plugins/plugin-scan', async () => await import('../../helpers/pluginScan'));
/**
 * @file plugins-handlers.test.ts
 * @description Locks the invariant that the plugin READ channels
 * (plugins:contributions, plugins:list) never call manager.refresh(). refresh()
 * reconciles sandboxes and fires onChange -> 'plugins:changed' -> renderer
 * re-fetch -> read again, an infinite IPC loop that froze the whole app. Reads
 * must be pure; discovery happens at startup and on mutations. electron's
 * ipcMain is mocked to capture handlers; the store is mocked so no fs runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../helpers/mockElectron';
import type { AggregatedContributions } from '../../../shared/plugins/contributions';
import type { PluginRegistry } from '../../../shared/plugins/plugin-registry';
import type { PluginManager } from '../../../main/plugins/plugin-manager';
import type {
	PluginActivityMap,
	PluginsHandlerDependencies,
} from '../../../main/ipc/handlers/plugins';
import {
	FirstPartyPluginBridge,
	setFirstPartyBridges,
} from '../../../main/plugins/first-party-bridge';
import {
	FIRST_PARTY_PLUGINS,
	PIANOLA_FIRST_PARTY_PLUGIN,
} from '../../../shared/plugins/first-party';
import { grantsFromRequests, type PermissionGrant } from '../../../shared/plugins/permissions';

vi.mock('electron', async () => (await import('../../helpers/mockElectron')).createMockElectron());

const ipc = createIpcMainHarness(ipcMain);
const handlers = ipc.handlers;

vi.mock('../../../main/plugins/plugin-store-main', () => ({
	readGrants: vi.fn(() => []),
	setGrants: vi.fn(),
	forgetGrants: vi.fn(),
}));

import { registerPluginsHandlers } from '../../../main/ipc/handlers/plugins';

const EMPTY: AggregatedContributions = {
	themes: [],
	iconPacks: [],
	crewPersonaPacks: [],
	prompts: [],
	settings: [],
	commandMacros: [],
	cueTriggers: [],
	commands: [],
	panels: [],
	agents: [],
	errorsByPlugin: {},
};

const emptyRegistry = { records: [] } as unknown as PluginRegistry;

function fakeManager() {
	return {
		refresh: vi.fn(() => emptyRegistry),
		getRegistry: vi.fn(() => emptyRegistry),
		getContributions: vi.fn(() => EMPTY),
		getRequestedPermissions: vi.fn(() => []),
		update: vi.fn(async () => emptyRegistry),
		setEnabled: vi.fn(() => emptyRegistry),
		stopAndDrain: vi.fn(async () => {}),
		uninstall: vi.fn(async () => ({ success: true })),
	};
}

function settingsStore(plugins: boolean): { get: (key: string) => unknown } {
	return { get: (key: string) => (key === 'encoreFeatures' ? { plugins } : undefined) };
}

function register(plugins: boolean, sandboxHost?: PluginsHandlerDependencies['sandboxHost']) {
	const manager = fakeManager();
	registerPluginsHandlers({
		settingsStore: settingsStore(plugins),
		manager: manager as unknown as PluginManager,
		sandboxHost,
		authStore: {
			readGrants: vi.fn(() => []),
			revoke: vi.fn(),
			uninstall: vi.fn(),
			isEnabled: vi.fn(() => false),
		},
	});
	return manager;
}

const event = {} as unknown;

beforeEach(() => {
	vi.clearAllMocks();
	ipc.clear();
});

describe('plugins:update source identity', () => {
	it('forwards the archive and expected id to the authoritative update operation', async () => {
		const manager = register(true);
		await handlers.get('plugins:update')!(event, '/releases/relay.tgz', 'sh.maestro.relay');
		expect(manager.update).toHaveBeenCalledExactlyOnceWith(
			'/releases/relay.tgz',
			'sh.maestro.relay'
		);
	});

	it.each(['', '../relay', 42, null])(
		'rejects invalid expected id %j before mutation',
		async (id) => {
			const manager = register(true);
			await expect(
				handlers.get('plugins:update')!(event, '/releases/relay.tgz', id)
			).rejects.toThrow('InvalidPluginId');
			expect(manager.update).not.toHaveBeenCalled();
		}
	);

	it('keeps the feature gate in front of updates', async () => {
		const manager = register(false);
		await expect(
			handlers.get('plugins:update')!(event, '/releases/relay.tgz', 'sh.maestro.relay')
		).rejects.toThrow('PluginsDisabled');
		expect(manager.update).not.toHaveBeenCalled();
	});
});

describe('plugins IPC read channels are pure (no refresh -> no feedback loop)', () => {
	it('plugins:contributions returns getContributions() and never calls refresh()', async () => {
		const manager = register(true);
		const handler = handlers.get('plugins:contributions');
		expect(handler).toBeDefined();

		// Call it repeatedly - the old bug looped because each read refreshed.
		await handler!(event);
		await handler!(event);
		await handler!(event);

		expect(manager.getContributions).toHaveBeenCalledTimes(3);
		expect(manager.refresh).not.toHaveBeenCalled();
	});

	it('plugins:list returns getRegistry() and never calls refresh()', async () => {
		const manager = register(true);
		const handler = handlers.get('plugins:list');
		expect(handler).toBeDefined();

		await handler!(event);
		await handler!(event);

		expect(manager.getRegistry).toHaveBeenCalledTimes(2);
		expect(manager.refresh).not.toHaveBeenCalled();
	});

	it('plugins:set-enabled (a mutation) still drives manager.setEnabled', async () => {
		const manager = register(true);
		const handler = handlers.get('plugins:set-enabled');
		expect(handler).toBeDefined();

		await handler!(event, 'some-plugin', true);

		expect(manager.setEnabled).toHaveBeenCalledWith('some-plugin', true);
	});

	it.each(['plugins:set-enabled', 'plugins:revoke-grants'])(
		'%s waits for the stop/cleanup barrier before acknowledging the mutation',
		async (channel) => {
			const manager = register(true);
			const gate = Promise.withResolvers<void>();
			manager.stopAndDrain.mockReturnValue(gate.promise);
			let finished = false;
			const pending = Promise.resolve(handlers.get(channel)!(event, 'some-plugin', false)).then(
				() => {
					finished = true;
				}
			);
			await vi.waitFor(() => expect(manager.stopAndDrain).toHaveBeenCalledWith('some-plugin'));
			expect(finished).toBe(false);
			gate.resolve();
			await pending;
			expect(finished).toBe(true);
		}
	);
	it('awaits the manager-owned uninstall mutation before acknowledging removal', async () => {
		const manager = register(true);
		const gate = Promise.withResolvers<{ success: boolean }>();
		manager.uninstall.mockReturnValue(gate.promise);
		let finished = false;
		const pending = Promise.resolve(handlers.get('plugins:uninstall')!(event, 'some-plugin')).then(
			() => {
				finished = true;
			}
		);
		await vi.waitFor(() => expect(manager.uninstall).toHaveBeenCalledWith('some-plugin'));
		expect(finished).toBe(false);
		gate.resolve({ success: true });
		await pending;
		expect(finished).toBe(true);
	});
	it('does not acknowledge uninstall when the manager mutation fails', async () => {
		const manager = register(true);
		manager.uninstall.mockRejectedValue(new Error('MediaProcessFailed'));
		await expect(handlers.get('plugins:uninstall')!(event, 'some-plugin')).rejects.toThrow(
			'MediaProcessFailed'
		);
	});

	it('mutation channels reject a path-traversal plugin id (InvalidPluginId) and never reach the manager', async () => {
		const manager = register(true);
		const handler = handlers.get('plugins:set-enabled');
		expect(handler).toBeDefined();

		await expect(handler!(event, '../../etc', true)).rejects.toThrow('InvalidPluginId');
		expect(manager.setEnabled).not.toHaveBeenCalled();
	});

	it('reads reject with PluginsDisabled when the Encore flag is off, without touching the manager', async () => {
		const manager = register(false);
		const handler = handlers.get('plugins:contributions');
		expect(handler).toBeDefined();

		await expect(handler!(event)).rejects.toThrow('PluginsDisabled');
		expect(manager.getContributions).not.toHaveBeenCalled();
		expect(manager.refresh).not.toHaveBeenCalled();
	});
});

describe('plugins:get-activity (gated read-only observability)', () => {
	const sample: PluginActivityMap = {
		demo: {
			totalCalls: 3,
			inFlight: 1,
			peakInFlight: 2,
			lastActivity: 1_700_000_000_000,
			crashCount: 0,
			recentLogs: [{ level: 'info', message: 'hi', at: 1_700_000_000_000 }],
		},
	};

	it('returns the sandbox host snapshot when the flag is on', async () => {
		const getActivity = vi.fn(() => sample);
		register(true, { getActivity });
		const handler = handlers.get('plugins:get-activity');
		expect(handler).toBeDefined();
		await expect(handler!(event)).resolves.toEqual(sample);
		expect(getActivity).toHaveBeenCalledTimes(1);
	});

	it('returns {} when no sandbox host is wired', async () => {
		register(true);
		const handler = handlers.get('plugins:get-activity');
		expect(handler).toBeDefined();
		await expect(handler!(event)).resolves.toEqual({});
	});

	it('throws PluginsDisabled when the flag is off and never reads the sandbox host', async () => {
		const getActivity = vi.fn(() => sample);
		register(false, { getActivity });
		const handler = handlers.get('plugins:get-activity');
		expect(handler).toBeDefined();
		await expect(handler!(event)).rejects.toThrow('PluginsDisabled');
		expect(getActivity).not.toHaveBeenCalled();
	});
});

describe('plugins:set-enabled gates code-tier activation on ledger authorization', () => {
	function setup(opts: { tier: 0 | 1; authorized: boolean }) {
		const setEnabledMock = vi.fn(() => emptyRegistry);
		const manager = {
			refresh: vi.fn(() => emptyRegistry),
			getContributions: vi.fn(() => EMPTY),
			getRequestedPermissions: vi.fn(() => []),
			getRegistry: vi.fn(() => ({ records: [{ id: 'com.p', manifest: { tier: opts.tier } }] })),
			setEnabled: setEnabledMock,
			stopAndDrain: vi.fn(async () => {}),
		};
		registerPluginsHandlers({
			settingsStore: settingsStore(true),
			manager: manager as unknown as PluginManager,
			authStore: {
				readGrants: vi.fn(() => []),
				revoke: vi.fn(),
				uninstall: vi.fn(),
				isEnabled: vi.fn(() => opts.authorized),
			},
		});
		return { setEnabledMock };
	}

	it('rejects enabling a code-tier plugin that holds no ledger grant', async () => {
		const { setEnabledMock } = setup({ tier: 1, authorized: false });
		const handler = handlers.get('plugins:set-enabled');
		await expect(handler!(event, 'com.p', true)).rejects.toThrow(/PluginNotAuthorized/);
		expect(setEnabledMock).not.toHaveBeenCalled();
	});

	it('allows enabling a code-tier plugin once it is authorized in the ledger', async () => {
		const { setEnabledMock } = setup({ tier: 1, authorized: true });
		const handler = handlers.get('plugins:set-enabled');
		await expect(handler!(event, 'com.p', true)).resolves.toBeDefined();
		expect(setEnabledMock).toHaveBeenCalledWith('com.p', true);
	});

	it('does not gate disabling a code-tier plugin', async () => {
		const { setEnabledMock } = setup({ tier: 1, authorized: false });
		const handler = handlers.get('plugins:set-enabled');
		await expect(handler!(event, 'com.p', false)).resolves.toBeDefined();
		expect(setEnabledMock).toHaveBeenCalledWith('com.p', false);
	});

	it('does not gate enabling a tier-0 data plugin', async () => {
		const { setEnabledMock } = setup({ tier: 0, authorized: false });
		const handler = handlers.get('plugins:set-enabled');
		await expect(handler!(event, 'com.p', true)).resolves.toBeDefined();
		expect(setEnabledMock).toHaveBeenCalledWith('com.p', true);
	});
});

describe('plugins:first-party-set-enabled routes the marketplace toggle through the bridge', () => {
	// A REAL bridge over fake deps: the round-trip exercises handler validation
	// + bridge lifecycle (flag write, grant mint, supervisor hooks) end to end.
	function bridgeSetup() {
		let ledger: PermissionGrant[] = [];
		const encore: Record<string, unknown> = { pianola: false };
		const store = {
			get: vi.fn((key: string) => (key === 'encoreFeatures' ? { ...encore } : undefined)),
			set: vi.fn((key: string, value: unknown) => {
				if (key === 'encoreFeatures' && value && typeof value === 'object') {
					Object.assign(encore, value);
				}
			}),
		};
		const supervisor = { reconcile: vi.fn(), stopAll: vi.fn() };
		const bridge = new FirstPartyPluginBridge(PIANOLA_FIRST_PARTY_PLUGIN, {
			settingsStore: store,
			readGrants: () => ledger,
			mintFirstPartyGrants: vi.fn((definition) => {
				ledger = grantsFromRequests([...definition.permissions], Date.now());
			}),
			revokeGrants: vi.fn(() => {
				ledger = [];
			}),
			supervisor,
		});
		setFirstPartyBridges({ pianola: bridge });
		return { encore, supervisor };
	}

	const realPlatform = process.platform;
	const setPlatform = (value: string) =>
		Object.defineProperty(process, 'platform', { value, configurable: true });

	afterEach(() => {
		setFirstPartyBridges({});
		setPlatform(realPlatform);
	});

	it('enable flips the flag through the bridge and reconciles the supervisor', async () => {
		register(true);
		const { encore, supervisor } = bridgeSetup();
		const handler = handlers.get('plugins:first-party-set-enabled');
		expect(handler).toBeDefined();

		await expect(handler!(event, 'pianola', true)).resolves.toEqual({
			enabled: true,
			authorized: true,
		});
		expect(encore.pianola).toBe(true);
		expect(supervisor.reconcile).toHaveBeenCalledTimes(1);
		expect(supervisor.stopAll).not.toHaveBeenCalled();
	});

	it('disable flips the flag off and stops supervised work', async () => {
		register(true);
		const { encore, supervisor } = bridgeSetup();
		const handler = handlers.get('plugins:first-party-set-enabled');

		await handler!(event, 'pianola', true);
		const state = await handler!(event, 'pianola', false);

		expect(state).toMatchObject({ enabled: false });
		expect(encore.pianola).toBe(false);
		expect(supervisor.stopAll).toHaveBeenCalledTimes(1);
	});

	it('is NOT gated on the community-plugin subsystem flag', async () => {
		register(false); // encoreFeatures.plugins === false
		const { encore } = bridgeSetup();
		const handler = handlers.get('plugins:first-party-set-enabled');

		await expect(handler!(event, 'pianola', true)).resolves.toMatchObject({ enabled: true });
		expect(encore.pianola).toBe(true);
	});

	it('rejects a flag that is not a first-party Encore flag', async () => {
		register(true);
		bridgeSetup();
		const handler = handlers.get('plugins:first-party-set-enabled');

		await expect(handler!(event, 'plugins', true)).rejects.toThrow('InvalidFirstPartyFlag');
		await expect(handler!(event, '../evil', true)).rejects.toThrow('InvalidFirstPartyFlag');
		await expect(handler!(event, 42, true)).rejects.toThrow('InvalidFirstPartyFlag');
	});

	// Switching Web Login is account administration; the desktop is the
	// administrator, so a web client reaching this channel over the bridge is
	// refused before the flag is ever looked up.
	it('refuses webLogin from a web client but not from the desktop', async () => {
		register(true);
		bridgeSetup();
		const handler = handlers.get('plugins:first-party-set-enabled');
		const bridgeEvent = { type: 'bridge', senderFrame: null };

		await expect(handler!(bridgeEvent, 'webLogin', false)).rejects.toThrow(
			/only be changed from the Maestro desktop/
		);
		// The desktop reaches the normal validation (no bridge registered here).
		await expect(handler!(event, 'webLogin', false)).rejects.toThrow('FirstPartyBridgeUnavailable');
		// Other Encore features stay toggleable from the web.
		await expect(handler!(bridgeEvent, 'pianola', true)).resolves.toMatchObject({
			enabled: true,
		});
	});

	it('rejects a non-boolean enabled value', async () => {
		register(true);
		bridgeSetup();
		const handler = handlers.get('plugins:first-party-set-enabled');

		await expect(handler!(event, 'pianola', 'yes')).rejects.toThrow('InvalidEnabledFlag');
	});

	it('rejects when no bridge is registered for the flag', async () => {
		register(true);
		bridgeSetup(); // registers pianola only
		const handler = handlers.get('plugins:first-party-set-enabled');

		await expect(handler!(event, 'symphony', true)).rejects.toThrow('FirstPartyBridgeUnavailable');
	});

	it('accepts every first-party flag when its bridge exists', async () => {
		register(true);
		// One real bridge per flag over an isolated settings map.
		const encore: Record<string, unknown> = {};
		const store = {
			get: (key: string) => (key === 'encoreFeatures' ? { ...encore } : undefined),
			set: (_key: string, value: unknown) => {
				if (value && typeof value === 'object') Object.assign(encore, value);
			},
		};
		const ledgers: Record<string, PermissionGrant[]> = {};
		const bridges = Object.fromEntries(
			Object.values(FIRST_PARTY_PLUGINS).map((definition) => [
				definition.encoreFlag,
				new FirstPartyPluginBridge(definition, {
					settingsStore: store,
					readGrants: (id) => ledgers[id] ?? [],
					mintFirstPartyGrants: (def) => {
						ledgers[def.id] = grantsFromRequests([...def.permissions], Date.now());
					},
					revokeGrants: (id) => {
						ledgers[id] = [];
					},
				}),
			])
		);
		setFirstPartyBridges(bridges);
		const handler = handlers.get('plugins:first-party-set-enabled');

		// macOS is the one host every first-party feature exists on (MaestroRun is
		// macOS only), so pin it: this must cover every flag on every CI leg.
		setPlatform('darwin');
		for (const flag of Object.keys(FIRST_PARTY_PLUGINS)) {
			await expect(handler!(event, flag, true)).resolves.toMatchObject({ enabled: true });
			expect(encore[flag]).toBe(true);
		}
	});

	describe('a feature that does not exist on this operating system', () => {
		function maestroRunBridge() {
			const encore: Record<string, unknown> = { maestroRun: false };
			let ledger: PermissionGrant[] = [];
			const bridge = new FirstPartyPluginBridge(FIRST_PARTY_PLUGINS.maestroRun, {
				settingsStore: {
					get: (key: string) => (key === 'encoreFeatures' ? { ...encore } : undefined),
					set: (_key: string, value: unknown) => {
						if (value && typeof value === 'object') Object.assign(encore, value);
					},
				},
				readGrants: () => ledger,
				mintFirstPartyGrants: (def) => {
					ledger = grantsFromRequests([...def.permissions], Date.now());
				},
				revokeGrants: () => {
					ledger = [];
				},
			});
			setFirstPartyBridges({ maestroRun: bridge });
			return encore;
		}

		it.each(['win32', 'linux'])('refuses to enable MaestroRun on %s', async (platform) => {
			register(true);
			const encore = maestroRunBridge();
			setPlatform(platform);
			const handler = handlers.get('plugins:first-party-set-enabled');

			await expect(handler!(event, 'maestroRun', true)).rejects.toThrow(
				'FirstPartyPlatformUnsupported'
			);
			expect(encore.maestroRun).toBe(false);
		});

		it('enables MaestroRun on macOS', async () => {
			register(true);
			const encore = maestroRunBridge();
			setPlatform('darwin');
			const handler = handlers.get('plugins:first-party-set-enabled');

			await expect(handler!(event, 'maestroRun', true)).resolves.toMatchObject({ enabled: true });
			expect(encore.maestroRun).toBe(true);
		});

		it('always allows switching it off', async () => {
			register(true);
			maestroRunBridge();
			setPlatform('linux');
			const handler = handlers.get('plugins:first-party-set-enabled');

			await expect(handler!(event, 'maestroRun', false)).resolves.toMatchObject({ enabled: false });
		});
	});
});
