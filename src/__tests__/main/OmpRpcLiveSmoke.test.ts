import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import { ompRpcSessionManager } from '../../main/process-manager/spawners/OmpRpcSessionManager';
import {
	buildAntigravityAcpArgs,
	warmAcpSessionManager,
} from '../../main/process-manager/spawners/WarmAcpSessionManager';
import { ompWorkbenchRuntime } from '../../main/omp-workbench/OmpWorkbenchRuntime';
import { normalizeRpcTreeResponse } from '../../main/omp-workbench/ompConfigReader';
import { draftItemsToTodoPhases } from '../../shared/ompWorkbench';

const OMP_BIN =
	process.env.OMP_LIVE_BIN || 'C:\\Users\\Administrator\\AppData\\Local\\omp\\omp.exe';
const AGY_BIN = process.env.AGY_LIVE_BIN || 'agy';
const RUN_LIVE = process.env.OMP_LIVE_SMOKE === '1' && fs.existsSync(OMP_BIN);
const RUN_AGY_LIVE = process.env.OMP_LIVE_SMOKE === '1';

describe.skipIf(!RUN_LIVE)('OmpRpcSessionManager live smoke against installed omp.exe', () => {
	afterEach(async () => {
		await ompRpcSessionManager.closeAll();
	});

	it('preloads the full OMP slash-command catalog for cold tabs in one probe', async () => {
		const commands = await ompRpcSessionManager.preloadCommands({
			command: OMP_BIN,
			cwd: process.cwd(),
			force: true,
		});
		expect(commands.length).toBeGreaterThan(20);
		expect(commands.some((c) => c.name === '/model')).toBe(true);
		expect(ompWorkbenchRuntime.getSnapshot().globalCommands.length).toBe(commands.length);
	}, 15_000);

	it('boots warm omp --mode rpc-ui, captures live commands & state, syncs todos, reads tree, and reuses lease', async () => {
		const sessionId = 'live-smoke-agent-ai-tab1';
		const tabId = 'tab1';
		const config = {
			sessionId,
			tabId,
			toolType: 'omp',
			cwd: process.cwd(),
			command: OMP_BIN,
			args: [],
			nativeRpcArgs: ['--mode', 'rpc-ui', '--no-session'],
			nativeRpcProtocol: 'omp-rpc' as const,
			ompWorkbenchWarmRpc: true,
		};

		const { lease, reused } = await ompRpcSessionManager.acquire(config, {
			sessionId,
			tabId,
			spawnGeneration: 1,
			toolType: 'omp',
			onNotification: () => undefined,
			onStderr: () => undefined,
			onChildExit: () => undefined,
		});

		expect(reused).toBe(false);
		expect(lease.closed).toBe(false);

		// Wait briefly for available_commands_update + bootstrapWarmCapabilities
		const deadline = Date.now() + 8_000;
		let snapshot = ompWorkbenchRuntime
			.getSnapshot()
			.sessions.find((s) => s.sessionId === sessionId);
		while (
			Date.now() < deadline &&
			(!snapshot || snapshot.commands.length === 0 || !snapshot.liveState?.modelId)
		) {
			await new Promise((r) => setTimeout(r, 150));
			snapshot = ompWorkbenchRuntime.getSnapshot().sessions.find((s) => s.sessionId === sessionId);
		}

		expect(snapshot).toBeDefined();
		expect(snapshot!.warm).toBe(true);
		expect(snapshot!.commands.length).toBeGreaterThan(20);
		expect(snapshot!.liveState?.modelId).toBeTruthy();
		expect(snapshot!.liveState?.thinkingLevel).toBeTruthy();

		// Sync todos directly via real OMP set_todos RPC
		await ompRpcSessionManager.sendRpcCommand(sessionId, tabId, 'set_todos', {
			phases: draftItemsToTodoPhases([
				{ id: '1', content: 'Smoke test warm RPC', status: 'in_progress' },
				{ id: '2', content: 'Verify tree API', status: 'pending' },
			]),
		});
		await ompRpcSessionManager.syncLiveState(lease);
		const afterTodos = ompWorkbenchRuntime
			.getSnapshot()
			.sessions.find((s) => s.sessionId === sessionId);
		expect(afterTodos?.liveState?.todoPhases?.[0]?.tasks).toHaveLength(2);
		expect(afterTodos?.liveState?.todoPhases?.[0]?.tasks[0]?.content).toBe('Smoke test warm RPC');

		// Query live session tree via real get_tree RPC
		const rawTree = await ompRpcSessionManager.sendRpcCommand(sessionId, tabId, 'get_tree');
		const normalizedTree = normalizeRpcTreeResponse(rawTree);
		expect(normalizedTree.source).toBe('rpc');
		expect(normalizedTree.roots.length).toBeGreaterThan(0);

		// Release and re-acquire -> must reuse the EXACT same warm child process!
		const firstPid = lease.turn.pid;
		ompRpcSessionManager.release(lease);
		const second = await ompRpcSessionManager.acquire(config, {
			sessionId,
			tabId,
			spawnGeneration: 2,
			toolType: 'omp',
			onNotification: () => undefined,
			onStderr: () => undefined,
			onChildExit: () => undefined,
		});
		expect(second.reused).toBe(true);
		expect(second.lease.turn.pid).toBe(firstPid);

		// Clean teardown
		await ompRpcSessionManager.closeTab(tabId);
		expect(lease.closed).toBe(true);
	}, 20_000);
});

describe.skipIf(!RUN_AGY_LIVE)('WarmAcpSessionManager live smoke against installed agy acp', () => {
	afterEach(async () => {
		await warmAcpSessionManager.closeAll();
	});

	it('preloads Antigravity ACP slash commands cleanly', async () => {
		const commands = await warmAcpSessionManager.preloadCommands({
			provider: 'antigravity',
			command: AGY_BIN,
			args: buildAntigravityAcpArgs('full'),
			cwd: process.cwd(),
			force: true,
		});
		expect(commands.length).toBeGreaterThan(10);
		expect(commands.some((c) => c.name === '/plan')).toBe(true);
		expect(ompWorkbenchRuntime.getSnapshot().commandsByProvider.antigravity?.length).toBe(
			commands.length
		);
	}, 20_000);

	it('boots warm agy acp --stdio, loads modes/models/commands, switches mode live, and reuses lease', async () => {
		const sessionId = 'live-agy-agent-ai-tab1';
		const tabId = 'agy-tab1';
		const config = {
			sessionId,
			tabId,
			toolType: 'antigravity',
			cwd: process.cwd(),
			command: AGY_BIN,
			args: [],
			nativeAcpArgs: buildAntigravityAcpArgs('full'),
			ompWorkbenchWarmRpc: true,
		};

		const { lease, reused } = await warmAcpSessionManager.acquire(config, {
			sessionId,
			tabId,
			spawnGeneration: 1,
			toolType: 'antigravity',
			onNotification: () => undefined,
			onStderr: () => undefined,
			onChildExit: () => undefined,
		});
		expect(reused).toBe(false);

		const acpSessionId = await warmAcpSessionManager.ensureSession(lease, config);
		expect(acpSessionId).toBeTruthy();
		expect(lease.supportsLoadSession).toBe(true);
		expect(lease.supportsImagePrompts).toBe(true);
		expect(lease.supportsFork).toBe(true);
		expect(lease.liveState.availableModes?.length).toBeGreaterThan(1);
		expect(lease.liveState.availableModels?.length).toBeGreaterThan(1);

		// Live mode switch via ACP session/set_mode
		await warmAcpSessionManager.sendCommand(sessionId, tabId, 'set_mode', { modeId: 'plan' });
		expect(lease.liveState.currentModeId).toBe('plan');

		// Wait briefly for available_commands_update notification
		const deadline = Date.now() + 5_000;
		let snap = ompWorkbenchRuntime.getSnapshot().sessions.find((s) => s.sessionId === sessionId);
		while (Date.now() < deadline && (!snap || snap.commands.length === 0)) {
			await new Promise((r) => setTimeout(r, 100));
			snap = ompWorkbenchRuntime.getSnapshot().sessions.find((s) => s.sessionId === sessionId);
		}
		expect(snap?.commands.length).toBeGreaterThan(10);

		// Release & re-acquire -> must reuse exact same warm child PID
		const firstPid = lease.turn.pid;
		warmAcpSessionManager.release(lease);
		const second = await warmAcpSessionManager.acquire(config, {
			sessionId,
			tabId,
			spawnGeneration: 2,
			toolType: 'antigravity',
			onNotification: () => undefined,
			onStderr: () => undefined,
			onChildExit: () => undefined,
		});
		expect(second.reused).toBe(true);
		expect(second.lease.turn.pid).toBe(firstPid);

		await warmAcpSessionManager.closeTab(tabId);
		expect(lease.closed).toBe(true);
	}, 25_000);
});
