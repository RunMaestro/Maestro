import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CueSessionRuntimeServiceDeps } from '../../../main/cue/cue-session-runtime-service';
import { createCueSessionRuntimeService } from '../../../main/cue/cue-session-runtime-service';
import { createCueSessionRegistry } from '../../../main/cue/cue-session-registry';
import { loadCueConfigDetailed, watchCueYaml } from '../../../main/cue/cue-yaml-loader';
import { resolveCueConfigPath } from '../../../main/cue/config/cue-config-repository';
import { createMockConfig, createMockSession } from './cue-test-helpers';
import { clearGitHubSeenForSubscription } from '../../../main/cue/cue-db';

vi.mock('../../../main/cue/cue-yaml-loader', () => ({
	loadCueConfigDetailed: vi.fn(),
	watchCueYaml: vi.fn(() => vi.fn()),
}));
vi.mock('../../../main/cue/config/cue-config-repository', () => ({
	resolveCueConfigPath: vi.fn(),
}));
vi.mock('../../../main/cue/cue-db', () => ({
	clearGitHubSeenForSubscription: vi.fn(),
}));
vi.mock('../../../main/cue/triggers/cue-trigger-source-registry', () => ({
	createTriggerSource: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), nextTriggerAt: () => null })),
}));

function createRuntime() {
	const session = createMockSession();
	const registry = createCueSessionRegistry();
	const deps: CueSessionRuntimeServiceDeps = {
		enabled: () => true,
		getSessions: () => [session],
		onRefreshRequested: vi.fn(),
		onLog: vi.fn(),
		registry,
		dispatchSubscription: vi.fn(() => 0),
		clearQueue: vi.fn(),
		retainQueue: vi.fn(),
		clearFanInState: vi.fn(),
	};
	return { session, registry, deps, runtime: createCueSessionRuntimeService(deps) };
}

const config = createMockConfig({
	subscriptions: [
		{ name: 'sub', event: 'time.heartbeat', enabled: true, prompt: 'test', interval_minutes: 5 },
	],
});

describe('CueSessionRuntimeService missing-config retry', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		vi.mocked(loadCueConfigDetailed)
			.mockReset()
			.mockReturnValue({ ok: true, config, warnings: [] });
		vi.mocked(resolveCueConfigPath).mockReset().mockReturnValue('/projects/test/.maestro/cue.yaml');
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('yields between all three retries and preserves subscriptions when the third attempt succeeds', async () => {
		const { session, registry, deps, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		const state = registry.get(session.id)!;
		vi.mocked(loadCueConfigDetailed).mockReturnValueOnce({ ok: false, reason: 'missing' });
		vi.mocked(resolveCueConfigPath)
			.mockReset()
			.mockReturnValueOnce(null)
			.mockReturnValueOnce(null)
			.mockReturnValueOnce('/projects/test/.maestro/cue.yaml');
		const interleaved = vi.fn();
		setTimeout(interleaved, 50);
		const refresh = runtime.refreshSession(session.id, session.projectRoot);
		expect(resolveCueConfigPath).not.toHaveBeenCalled();
		expect(registry.get(session.id)).toBe(state);
		await vi.advanceTimersByTimeAsync(149);
		expect(interleaved).toHaveBeenCalledOnce();
		expect(resolveCueConfigPath).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(resolveCueConfigPath).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(150);
		expect(resolveCueConfigPath).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(150);
		expect(await refresh).toMatchObject({ reloaded: true, configRemoved: false, activeCount: 1 });
		expect(resolveCueConfigPath).toHaveBeenCalledTimes(3);
		expect(registry.get(session.id)).not.toBe(state);
		expect(registry.get(session.id)!.config).toBe(config);
		expect(deps.retainQueue).toHaveBeenCalledOnce();
		expect(deps.clearQueue).not.toHaveBeenCalled();
		runtime.clearAll();
	});

	it('reports a missing config for an agent that never loaded one', async () => {
		const { session, deps, runtime } = createRuntime();
		deps.onConfigMissing = vi.fn();
		vi.mocked(loadCueConfigDetailed).mockReturnValue({ ok: false, reason: 'missing' });
		await runtime.refreshSession(session.id, session.projectRoot);
		expect(deps.onConfigMissing).toHaveBeenCalledWith(session.id, session.projectRoot);
		runtime.clearAll();
	});

	it('reloads changed subscriptions when a missing config reappears', async () => {
		const { session, registry, deps, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		const state = registry.get(session.id)!;
		const stop = state.triggerSources[0].stop;
		const replacement = createMockConfig({
			subscriptions: [
				{ name: 'replacement', event: 'time.heartbeat', prompt: 'new', interval_minutes: 10 },
			],
		});
		vi.mocked(loadCueConfigDetailed)
			.mockReturnValueOnce({ ok: false, reason: 'missing' })
			.mockReturnValue({ ok: true, config: replacement, warnings: [] });
		const refresh = runtime.refreshSession(session.id, session.projectRoot);
		expect(registry.get(session.id)).toBe(state);
		expect(stop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(150);
		expect(await refresh).toMatchObject({ reloaded: true, configRemoved: false, activeCount: 1 });
		expect(registry.get(session.id)!.config.subscriptions).toEqual(replacement.subscriptions);
		expect(stop).toHaveBeenCalledOnce();
		expect(registry.get(session.id)!.triggerSources[0].start).toHaveBeenCalledOnce();
		expect(loadCueConfigDetailed).toHaveBeenCalledTimes(3);
		expect(deps.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('already-initialized session')
		);
		runtime.clearAll();
	});

	it('confirms a persistent deletion before stopping its trigger sources', async () => {
		const githubConfig = createMockConfig({
			subscriptions: [{ name: 'pulls', event: 'github.pull_request', prompt: 'Review' }],
		});
		vi.mocked(loadCueConfigDetailed).mockReturnValue({
			ok: true,
			config: githubConfig,
			warnings: [],
		});
		const { session, registry, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		const stop = registry.get(session.id)!.triggerSources[0].stop;
		vi.mocked(loadCueConfigDetailed).mockReturnValue({ ok: false, reason: 'missing' });
		vi.mocked(resolveCueConfigPath).mockReturnValue(null);
		const refresh = runtime.refreshSession(session.id, session.projectRoot);
		expect(stop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(450);
		expect(await refresh).toMatchObject({ reloaded: false, configRemoved: true });
		expect(stop).toHaveBeenCalledOnce();
		expect(registry.has(session.id)).toBe(false);
		expect(clearGitHubSeenForSubscription).toHaveBeenCalledExactlyOnceWith(`${session.id}:pulls`);
		runtime.clearAll();
	});

	it('does not replace a newer refresh when an older missing-config retry settles', async () => {
		const { session, registry, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		vi.mocked(loadCueConfigDetailed).mockReturnValueOnce({ ok: false, reason: 'missing' });
		const olderRefresh = runtime.refreshSession(session.id, session.projectRoot);
		const replacement = createMockConfig({
			subscriptions: [{ name: 'newer', event: 'cli.trigger', prompt: 'new' }],
		});
		vi.mocked(loadCueConfigDetailed).mockReturnValue({
			ok: true,
			config: replacement,
			warnings: [],
		});
		await runtime.refreshSession(session.id, session.projectRoot);
		const newerState = registry.get(session.id);
		await vi.advanceTimersByTimeAsync(150);
		expect(await olderRefresh).toMatchObject({ reloaded: true, configRemoved: false });
		expect(registry.get(session.id)).toBe(newerState);
		expect(newerState!.config).toBe(replacement);
		expect(loadCueConfigDetailed).toHaveBeenCalledTimes(3);
		runtime.clearAll();
	});

	it('does not reload after the engine stops during a missing-config retry', async () => {
		const { session, registry, deps, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		vi.mocked(loadCueConfigDetailed).mockReturnValueOnce({ ok: false, reason: 'missing' });
		const refresh = runtime.refreshSession(session.id, session.projectRoot);
		deps.enabled = () => false;
		runtime.clearAll();
		await vi.advanceTimersByTimeAsync(150);
		expect(await refresh).toEqual({ reloaded: false, configRemoved: false });
		expect(registry.has(session.id)).toBe(false);
		expect(loadCueConfigDetailed).toHaveBeenCalledTimes(2);
	});

	it('does not resurrect a removed session while a missing-config retry is pending', async () => {
		const { session, registry, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		vi.mocked(loadCueConfigDetailed).mockReturnValue({ ok: false, reason: 'missing' });
		const refresh = runtime.refreshSession(session.id, session.projectRoot);
		runtime.removeSession(session.id);
		await vi.advanceTimersByTimeAsync(150);
		expect(await refresh).toEqual({ reloaded: false, configRemoved: false });
		expect(registry.has(session.id)).toBe(false);
		expect(watchCueYaml).toHaveBeenCalledTimes(1);
	});

	it('keeps an already initialized session active when initSession sees a transient missing file', async () => {
		const { session, registry, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		const state = registry.get(session.id);
		vi.mocked(loadCueConfigDetailed).mockReturnValueOnce({ ok: false, reason: 'missing' });
		const init = runtime.initSession(session, { reason: 'refresh' });
		expect(registry.get(session.id)).toBe(state);
		await vi.advanceTimersByTimeAsync(150);
		expect(await init).toEqual({ kind: 'loaded' });
		expect(registry.get(session.id)!.config).toBe(config);
		runtime.clearAll();
	});
	it('leaves a pending watcher untouched when refresh targets an unknown session', async () => {
		const { session, deps, runtime } = createRuntime();
		const cleanup = vi.fn();
		vi.mocked(watchCueYaml).mockReturnValue(cleanup);
		vi.mocked(loadCueConfigDetailed).mockReturnValue({ ok: false, reason: 'missing' });
		await runtime.initSession(session, { reason: 'user-toggle' });
		deps.getSessions = () => [];
		vi.mocked(loadCueConfigDetailed).mockClear();
		expect(await runtime.refreshSession(session.id, session.projectRoot)).toEqual({
			reloaded: false,
			configRemoved: false,
		});
		expect(cleanup).not.toHaveBeenCalled();
		expect(loadCueConfigDetailed).not.toHaveBeenCalled();
		runtime.clearAll();
	});

	it('does not reload a session removed from the store during a retry', async () => {
		const { session, registry, deps, runtime } = createRuntime();
		await runtime.initSession(session, { reason: 'user-toggle' });
		const stop = registry.get(session.id)!.triggerSources[0].stop;
		vi.mocked(loadCueConfigDetailed).mockReturnValueOnce({ ok: false, reason: 'missing' });
		const refresh = runtime.refreshSession(session.id, session.projectRoot);
		deps.getSessions = () => [];
		await vi.advanceTimersByTimeAsync(150);
		expect(await refresh).toEqual({ reloaded: false, configRemoved: false });
		expect(registry.has(session.id)).toBe(false);
		expect(stop).toHaveBeenCalledOnce();
		runtime.clearAll();
	});

	it('ref-counts YAML watchers across sessions sharing the same canonical projectRoot', async () => {
		const sessionA = createMockSession({
			id: 'sess-a',
			name: 'A',
			projectRoot: '/projects/shared',
		});
		const sessionB = createMockSession({
			id: 'sess-b',
			name: 'B',
			projectRoot: '/projects/shared',
		});
		const registry = createCueSessionRegistry();
		const onRefreshRequested = vi.fn();
		let capturedOnChange: (() => void) | undefined;
		const cleanup = vi.fn();
		vi.mocked(watchCueYaml).mockImplementation((_root, onChange) => {
			capturedOnChange = onChange;
			return cleanup;
		});

		const deps: CueSessionRuntimeServiceDeps = {
			enabled: () => true,
			getSessions: () => [sessionA, sessionB],
			onRefreshRequested,
			onLog: vi.fn(),
			registry,
			dispatchSubscription: vi.fn(() => 0),
			clearQueue: vi.fn(),
			retainQueue: vi.fn(),
			clearFanInState: vi.fn(),
		};
		const runtime = createCueSessionRuntimeService(deps);

		await runtime.initSession(sessionA, { reason: 'user-toggle' });
		await runtime.initSession(sessionB, { reason: 'user-toggle' });

		// Single shared watcher for both sessions on the same projectRoot
		expect(watchCueYaml).toHaveBeenCalledTimes(1);

		// A single YAML change refreshes both attached sessions
		capturedOnChange?.();
		expect(onRefreshRequested).toHaveBeenCalledWith('sess-a', '/projects/shared');
		expect(onRefreshRequested).toHaveBeenCalledWith('sess-b', '/projects/shared');

		// Removing the first session keeps the shared watcher open
		runtime.removeSession('sess-a');
		expect(cleanup).not.toHaveBeenCalled();

		// Removing the last session on that root closes the watcher
		runtime.removeSession('sess-b');
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it('deduplicates watchers only on exact configured projectRoot strings (no case-folding or path rewriting)', async () => {
		const sessionUpper = createMockSession({
			id: 'sess-upper',
			name: 'Upper',
			projectRoot: 'C:\\Projects\\App',
		});
		const sessionLower = createMockSession({
			id: 'sess-lower',
			name: 'Lower',
			projectRoot: 'C:\\Projects\\app',
		});
		const sessionTrailing = createMockSession({
			id: 'sess-trailing',
			name: 'Trailing',
			projectRoot: 'C:\\Projects\\App\\',
		});
		const registry = createCueSessionRegistry();
		const cleanups = [vi.fn(), vi.fn(), vi.fn()];
		let nextCleanup = 0;
		vi.mocked(watchCueYaml).mockImplementation(() => cleanups[nextCleanup++] ?? vi.fn());

		const deps: CueSessionRuntimeServiceDeps = {
			enabled: () => true,
			getSessions: () => [sessionUpper, sessionLower, sessionTrailing],
			onRefreshRequested: vi.fn(),
			onLog: vi.fn(),
			registry,
			dispatchSubscription: vi.fn(() => 0),
			clearQueue: vi.fn(),
			retainQueue: vi.fn(),
			clearFanInState: vi.fn(),
		};
		const runtime = createCueSessionRuntimeService(deps);

		await runtime.initSession(sessionUpper, { reason: 'user-toggle' });
		await runtime.initSession(sessionLower, { reason: 'user-toggle' });
		await runtime.initSession(sessionTrailing, { reason: 'user-toggle' });

		expect(watchCueYaml).toHaveBeenCalledTimes(3);
		expect(watchCueYaml).toHaveBeenNthCalledWith(
			1,
			'C:\\Projects\\App',
			expect.any(Function),
			expect.any(Object)
		);
		expect(watchCueYaml).toHaveBeenNthCalledWith(
			2,
			'C:\\Projects\\app',
			expect.any(Function),
			expect.any(Object)
		);
		expect(watchCueYaml).toHaveBeenNthCalledWith(
			3,
			'C:\\Projects\\App\\',
			expect.any(Function),
			expect.any(Object)
		);

		runtime.removeSession('sess-upper');
		expect(cleanups[0]).toHaveBeenCalledTimes(1);
		expect(cleanups[1]).not.toHaveBeenCalled();
		expect(cleanups[2]).not.toHaveBeenCalled();

		runtime.clearAll();
		expect(cleanups[1]).toHaveBeenCalledTimes(1);
		expect(cleanups[2]).toHaveBeenCalledTimes(1);
	});
});
