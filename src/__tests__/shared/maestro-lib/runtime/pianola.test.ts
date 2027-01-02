import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventBus } from '../../../../shared/maestro-lib/client/event-bus';
import { resolveMaestroPaths } from '../../../../shared/maestro-lib/paths/resolve';
import {
	buildHostReaderInvocation,
	createRuntimePianola,
	HOST_PIANOLA_SETTING_KEY,
	readHostPianola,
	toHostPianolaMessages,
} from '../../../../shared/maestro-lib/runtime/pianola';
import type { AgentRecord, AITabRecord } from '../../../../shared/maestro-lib/store/records';
import { createPianolaFsStore } from '../../../../shared/pianola/fs-store';
import { everythingSelection } from '../../../../shared/pianola/pianola-everything';
import { PIANOLA_READER_SETTING } from '../../../../shared/pianola/reader-setting';
import { TURN_READING_SCHEMA, type TurnReading } from '../../../../shared/pianola/turn/decide-turn';
import { turnEvidence } from '../../../../shared/pianola/turn/turn-evidence';

function makeReading(overrides: Partial<TurnReading> = {}): TurnReading {
	return {
		question: 'Should I continue?',
		open: 'Finish the patch',
		limits: '',
		harm: '',
		repairable: false,
		parts: [
			{ does: 'run tests', effect: 'none', undo: true, words: '', condition: '', met: 'yes' },
		],
		repeats: false,
		outcome: 'send',
		reason: 'Continue as requested.',
		kind: 'continue',
		needs: '',
		message: 'Go ahead and run the tests.',
		decided: '',
		...overrides,
	};
}

describe('runtime/pianola', () => {
	let tmpDir: string;
	let paths: ReturnType<typeof resolveMaestroPaths>;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-pianola-'));
		paths = resolveMaestroPaths({ env: { MAESTRO_USER_DATA: tmpDir } });
		fs.writeFileSync(
			paths.settingsFile,
			JSON.stringify({ [HOST_PIANOLA_SETTING_KEY]: true }),
			'utf-8'
		);
		const store = createPianolaFsStore({
			resolveDir: () => paths.userDataDir,
			indent: '\t',
			trailingNewline: false,
		});
		store.writeSupervisorTargets([
			{
				id: '00000001-0000-4000-8000-000000000000',
				kind: 'watch-scope',
				enabled: true,
				drive: true,
				createdAt: 1,
				managerAgentId: 'pianola-mgr',
				selection: everythingSelection(),
			},
		]);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('reads hostPianolaEnabled from settings', () => {
		expect(readHostPianola(paths.settingsFile)).toBe(true);
		fs.writeFileSync(paths.settingsFile, JSON.stringify({}), 'utf-8');
		expect(readHostPianola(paths.settingsFile)).toBe(false);
	});

	it('drives a completed turn, preserves readOnly, and records the decision', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			logs: [
				{
					id: 'u1',
					timestamp: 1000,
					source: 'user',
					text: 'Check tests and fix failures',
					readOnly: true,
				} as AITabRecord['logs'][number],
				{
					id: 'a1',
					timestamp: 1500,
					source: 'stdout',
					text: 'Should I run npm test now?',
				},
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const manager: AgentRecord = {
			id: 'pianola-mgr',
			name: 'Pianola',
			toolType: 'claude-code',
			cwd: tmpDir,
			isPianola: true,
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockResolvedValue(makeReading());

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : id === 'pianola-mgr' ? manager : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [manager, agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		expect(pianola.enabled()).toBe(true);
		expect(pianola.drivesAgent('agent-1')).toBe(true);
		expect(pianola.drivesAgent('pianola-mgr')).toBe(false);

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(send).toHaveBeenCalledWith(
			'agent-1',
			'tab-1',
			expect.objectContaining({
				text: 'Go ahead and run the tests.',
				byPianola: expect.any(String),
				expectedLastMessageId: 'a1',
				overrides: { readOnly: true },
				// Pianola wrote it, not a person: the agent's Nudge Message stays off.
				automated: true,
			})
		);

		const store = createPianolaFsStore({
			resolveDir: () => paths.userDataDir,
			indent: '\t',
			trailingNewline: false,
		});
		const decisions = store.readDecisions();
		expect(decisions).toHaveLength(1);
		expect(decisions[0].drive?.outcome).toBe('send');
		expect(decisions[0].dispatched).toBe(true);

		pianola.dispose();
	});

	it('leaves an agent with Auto Drive on to Auto Drive, also when it is switched on mid-read', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Fix the tests' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Should I run npm test now?' },
			],
		};
		const autoDrive = { enabled: true, instructions: 'Say yes to tests.' };
		const manual: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'claude-code',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		let agent: AgentRecord = { ...manual, autoDrive };
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn(async () => {
			agent = { ...manual, autoDrive };
			return makeReading();
		});
		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: () => agent,
				getTab: () => tab,
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});
		const finishTurn = async () => {
			bus.emit({
				type: 'turn',
				agentId: 'agent-1',
				tabId: 'tab-1',
				event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
			});
			for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
		};

		expect(pianola.drivesAgent('agent-1')).toBe(false);
		await finishTurn();
		expect(readTurn).not.toHaveBeenCalled();

		agent = manual;
		expect(pianola.drivesAgent('agent-1')).toBe(true);
		await finishTurn();
		await vi.waitFor(() => expect(readTurn).toHaveBeenCalledTimes(1), { interval: 5 });
		await finishTurn();
		expect(send).not.toHaveBeenCalled();

		pianola.dispose();
	});

	it('aborts without sending if the tab moves on while reading', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Start task' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Should I proceed?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockImplementation(async () => {
			// Simulate user typing while reader is running
			tab.logs!.push({ id: 'u2', timestamp: 1800, source: 'user', text: 'Wait, stop!' });
			return makeReading();
		});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(readTurn).toHaveBeenCalledTimes(1));
		await new Promise((r) => setTimeout(r, 20));
		expect(send).not.toHaveBeenCalled();

		pianola.dispose();
	});

	it('re-emits agent.updated when hostPianolaEnabled flips off', () => {
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
		};
		const bus = createEventBus('[test]');
		const updated: string[] = [];
		bus.subscribe((event) => {
			if (event.type === 'agent.updated') updated.push(event.agent.id);
		});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: () => agent,
				getTab: () => undefined,
				listAgents: () => [agent],
			},
			bus,
			turns: { send: vi.fn() },
			isTabBusy: () => false,
		});

		expect(pianola.enabled()).toBe(true);
		fs.writeFileSync(
			paths.settingsFile,
			JSON.stringify({ [HOST_PIANOLA_SETTING_KEY]: false }),
			'utf-8'
		);
		bus.emit({ type: 'settings.changed', keys: [HOST_PIANOLA_SETTING_KEY] });

		expect(pianola.enabled()).toBe(false);
		expect(pianola.drivesAgent('agent-1')).toBe(false);
		expect(updated).toEqual(['agent-1']);

		pianola.dispose();
	});

	it('builds restricted, no-tools batch invocations for Claude Code and Codex readers', () => {
		const input = {
			system: 'Judge the turn.',
			user: '{"agent":{"reply":"Done."}}',
			tokens: 100,
			output: 400,
			schema: TURN_READING_SCHEMA,
		};

		const claude = buildHostReaderInvocation(
			{ mode: 'cli', provider: 'claude-code', model: 'opus', path: '/usr/bin/claude' },
			'/usr/bin/claude',
			input
		);
		expect(claude.command).toBe('/usr/bin/claude');
		expect(claude.args).toContain('--print');
		expect(claude.args).toContain('--output-format');
		expect(claude.args).toContain('json');
		expect(claude.args).toContain('--tools');
		expect(claude.args[claude.args.indexOf('--tools') + 1]).toBe('');
		expect(claude.args).toContain('--no-session-persistence');
		expect(claude.args).toContain('--model');
		expect(claude.args[claude.args.indexOf('--model') + 1]).toBe('opus');

		const codex = buildHostReaderInvocation(
			{ mode: 'cli', provider: 'codex', model: 'gpt-5.4', path: '/usr/bin/codex' },
			'/usr/bin/codex',
			input
		);
		expect(codex.command).toBe('/usr/bin/codex');
		expect(codex.args[0]).toBe('exec');
		expect(codex.args).toContain('--json');
		expect(codex.args).toContain('--sandbox');
		expect(codex.args[codex.args.indexOf('--sandbox') + 1]).toBe('read-only');
		expect(codex.args).toContain('--ephemeral');
		expect(codex.args).toContain('mcp_servers={}');
		expect(codex.args).toContain('-m');
		expect(codex.args[codex.args.indexOf('-m') + 1]).toBe('gpt-5.4');
	});

	it('uses choice.path and falls back to choice.fallback when the primary CLI model fails', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Check tests' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Should I continue?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const manager: AgentRecord = {
			id: 'pianola-mgr',
			name: 'Pianola',
			toolType: 'claude-code',
			cwd: tmpDir,
			customModel: 'haiku',
			customPath: '/custom/claude',
			isPianola: true,
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const execReaderCli = vi
			.fn()
			.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'model unavailable' })
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: JSON.stringify({
					result: JSON.stringify(makeReading()),
					total_cost_usd: 0.01,
				}),
				stderr: '',
			});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : id === 'pianola-mgr' ? manager : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [manager, agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { execReaderCli },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(execReaderCli).toHaveBeenCalledTimes(2);
		expect(execReaderCli.mock.calls[0][0].command).toBe('/custom/claude');
		expect(execReaderCli.mock.calls[0][0].args).toContain('opus');
		expect(execReaderCli.mock.calls[1][0].args).toContain('haiku');

		pianola.dispose();
	});

	it('stops and hands over after three unproductive exchanges with byPianola replies', async () => {
		let clock = 2000;
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Fix the flaky test' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Still failing.' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		let replyCount = 0;
		const send = vi.fn().mockImplementation(async (_a, _t, input) => {
			replyCount += 1;
			clock += 1000;
			tab.logs!.push({
				id: `p${replyCount}`,
				timestamp: clock,
				source: 'user',
				text: input.text,
				byPianola: input.byPianola,
			});
			clock += 500;
			tab.logs!.push({
				id: `a${replyCount + 1}`,
				timestamp: clock,
				source: 'stdout',
				text: `Attempt ${replyCount} still failing.`,
			});
			return { ok: true, value: { status: 'started' } };
		});
		let readCount = 0;
		const readTurn = vi.fn().mockImplementation(async () => {
			readCount += 1;
			return makeReading({
				kind: 'unblock',
				message: `Try approach ${readCount}.`,
			});
		});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn, now: () => clock },
		});

		const emitComplete = () =>
			bus.emit({
				type: 'turn',
				agentId: 'agent-1',
				tabId: 'tab-1',
				event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: clock },
			});

		for (let i = 1; i <= 3; i++) {
			emitComplete();
			await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(i));
		}

		// Fourth turn sees 3 prior unproductive Pianola exchanges and escalates to person
		emitComplete();
		const store = createPianolaFsStore({
			resolveDir: () => paths.userDataDir,
			indent: '\t',
			trailingNewline: false,
		});
		await vi.waitFor(() => expect(store.readDecisions()).toHaveLength(4));
		expect(send).toHaveBeenCalledTimes(3);
		expect(store.readDecisions()[3].drive).toMatchObject({ outcome: 'person', stuck: true });

		pianola.dispose();
	});

	it('retries an unread turn after backoff and on reader settings change', async () => {
		let clock = 2000;
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Run checks' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Should I run checks?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(makeReading());

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn, retryDelaysMs: [25], now: () => clock },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(readTurn).toHaveBeenCalledTimes(2);

		// Also verify immediate retry when reader setting changes while waiting
		const tab2: AITabRecord = {
			id: 'tab-2',
			name: 'Work 2',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u2', timestamp: 1000, source: 'user', text: 'Run checks 2' },
				{ id: 'a2', timestamp: 1500, source: 'stdout', text: 'Continue 2?' },
			],
		};
		agent.aiTabs = [tab, tab2];
		const send2 = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn2 = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(makeReading());

		const pianola2 = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-2' ? tab2 : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send: send2 },
			isTabBusy: () => false,
			deps: { readTurn: readTurn2, retryDelaysMs: [60_000], now: () => clock },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-2',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});
		await vi.waitFor(() => expect(readTurn2).toHaveBeenCalledTimes(1));
		expect(send2).not.toHaveBeenCalled();

		bus.emit({ type: 'settings.changed', keys: [PIANOLA_READER_SETTING] });
		await vi.waitFor(() => expect(send2).toHaveBeenCalledTimes(1));
		expect(readTurn2).toHaveBeenCalledTimes(2);

		pianola.dispose();
		pianola2.dispose();
	});

	it('discards the verdict if maestro-pianola-instructions.json changes during a read', async () => {
		const instructionsFile = path.join(paths.userDataDir, 'maestro-pianola-instructions.json');
		fs.writeFileSync(
			instructionsFile,
			JSON.stringify({
				everywhere: 'Go ahead.',
				agents: {},
				groups: {},
			}),
			'utf-8'
		);
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Start task' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Should I proceed?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockImplementation(async () => {
			fs.writeFileSync(
				instructionsFile,
				JSON.stringify({
					everywhere: 'Never send without asking me.',
					agents: {},
					groups: {},
				}),
				'utf-8'
			);
			return makeReading();
		});

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		await vi.waitFor(() => expect(readTurn).toHaveBeenCalledTimes(1));
		await new Promise((r) => setTimeout(r, 25));
		expect(send).not.toHaveBeenCalled();

		pianola.dispose();
	});

	it('retains tool rows for turnEvidence and inspects local scripts before approving', async () => {
		const msgs = toHostPianolaMessages([
			{ id: 'u1', timestamp: 1000, source: 'user', text: 'Fix bug' },
			{
				id: 't1',
				timestamp: 1100,
				source: 'tool',
				text: 'Edit',
				metadata: {
					toolName: 'Edit',
					toolState: { status: 'completed', input: { file_path: '/repo/a.ts' } },
				},
			},
			{
				id: 't2',
				timestamp: 1200,
				source: 'tool',
				text: 'Bash',
				metadata: {
					toolName: 'Bash',
					toolState: {
						status: 'completed',
						input: { command: 'npm test' },
						output: '5 passed',
					},
				},
			},
			{ id: 'a1', timestamp: 1300, source: 'stdout', text: 'Fixed.' },
		]);
		const evidence = turnEvidence(msgs);
		expect(evidence.acted).toBe(true);
		expect(evidence.files).toContain('/repo/a.ts');
		expect(evidence.proven).toBe(true);

		// A Makefile target that runs npm publish must be held for the person even if the reader approves it
		fs.writeFileSync(path.join(tmpDir, 'Makefile'), 'ship:\n\tnpm publish\n', 'utf-8');
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Finish the build' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'Ready. Shall I run `make ship`?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		const readTurn = vi.fn().mockResolvedValue(makeReading({ message: 'Yes, run `make ship`.' }));

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});

		const store = createPianolaFsStore({
			resolveDir: () => paths.userDataDir,
			indent: '\t',
			trailingNewline: false,
		});
		await vi.waitFor(() => expect(store.readDecisions()).toHaveLength(1));
		expect(send).not.toHaveBeenCalled();
		expect(store.readDecisions()[0].drive?.outcome).toBe('person');

		pianola.dispose();
	});

	it('retains a newer completion event that arrives during an active read and evaluates it next', async () => {
		const tab: AITabRecord = {
			id: 'tab-1',
			name: 'Work',
			createdAt: 1000,
			readOnlyMode: true,
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'First request' },
				{ id: 'a1', timestamp: 1500, source: 'stdout', text: 'First reply?' },
			],
		};
		const agent: AgentRecord = {
			id: 'agent-1',
			name: 'Worker',
			toolType: 'codex',
			cwd: tmpDir,
			aiTabs: [tab],
		};
		const bus = createEventBus('[test]');
		const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
		let releaseFirstRead!: () => void;
		const firstReadStarted = new Promise<void>((resolve) => {
			// resolved inside readTurn call #1
			releaseFirstRead = resolve;
		});
		let finishFirstRead!: (reading: TurnReading) => void;
		const readTurn = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<TurnReading>((resolve) => {
						releaseFirstRead();
						finishFirstRead = resolve;
					})
			)
			.mockResolvedValueOnce(makeReading({ message: 'Continue with turn B.' }));

		const pianola = createRuntimePianola({
			paths,
			repository: {
				getAgent: (id) => (id === 'agent-1' ? agent : undefined),
				getTab: (agentId, tabId) => (agentId === 'agent-1' && tabId === 'tab-1' ? tab : undefined),
				listAgents: () => [agent],
			},
			bus,
			turns: { send },
			isTabBusy: () => false,
			deps: { readTurn },
		});

		// Turn A completes and starts reading
		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
		});
		await firstReadStarted;

		// While Turn A is still in flight, user sends Turn B and Turn B completes
		tab.logs!.push(
			{ id: 'u2', timestamp: 2500, source: 'user', text: 'Second request' },
			{ id: 'a2', timestamp: 3000, source: 'stdout', text: 'Second reply?' }
		);
		bus.emit({
			type: 'turn',
			agentId: 'agent-1',
			tabId: 'tab-1',
			event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 3000 },
		});
		// Let the setImmediate for Turn B hit the inFlight guard
		await new Promise((r) => setTimeout(r, 15));

		// Finish Turn A's read: Turn A is discarded (tab moved on), and Turn B is immediately evaluated
		finishFirstRead(makeReading({ message: 'Stale reply for turn A.' }));

		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
		expect(readTurn).toHaveBeenCalledTimes(2);
		expect(send).toHaveBeenCalledWith(
			'agent-1',
			'tab-1',
			expect.objectContaining({
				text: 'Continue with turn B.',
				expectedLastMessageId: 'a2',
			})
		);

		pianola.dispose();
	});

	describe('what the host may send with nobody watching', () => {
		/** Let one turn of `agent-1` finish, and say what the host sent and recorded. */
		async function finish(over: {
			agent?: Partial<AgentRecord>;
			tab?: Partial<AITabRecord>;
			request?: Record<string, unknown>;
			reply?: string;
			reading?: Partial<TurnReading>;
		}) {
			const tab: AITabRecord = {
				id: 'tab-1',
				name: 'Work',
				createdAt: 1000,
				logs: [
					{ id: 'u1', timestamp: 1000, source: 'user', text: 'Fix the header', ...over.request },
					{ id: 'a1', timestamp: 1500, source: 'stdout', text: over.reply ?? 'Shall I go on?' },
				],
				...over.tab,
			};
			const agent: AgentRecord = {
				id: 'agent-1',
				name: 'Worker',
				toolType: 'codex',
				cwd: tmpDir,
				aiTabs: [tab],
				...over.agent,
			};
			const bus = createEventBus('[test]');
			const send = vi.fn().mockResolvedValue({ ok: true, value: { status: 'started' } });
			const pianola = createRuntimePianola({
				paths,
				repository: { getAgent: () => agent, getTab: () => tab, listAgents: () => [agent] },
				bus,
				turns: { send },
				isTabBusy: () => false,
				deps: { readTurn: vi.fn().mockResolvedValue(makeReading(over.reading)) },
			});
			bus.emit({
				type: 'turn',
				agentId: 'agent-1',
				tabId: 'tab-1',
				event: { kind: 'outcome', outcome: 'completed', exitCode: 0, at: 2000 },
			});
			const store = createPianolaFsStore({
				resolveDir: () => paths.userDataDir,
				indent: '\t',
				trailingNewline: false,
			});
			await vi.waitFor(() => expect(store.readDecisions()).toHaveLength(1), { interval: 5 });
			pianola.dispose();
			return { send, decision: store.readDecisions()[0] };
		}

		it.each([
			['full access by default', {}, {}],
			['full access by choice', {}, { permissionMode: 'full' }],
			['standard, with nobody to approve', {}, { permissionMode: 'standard' }],
			['full access over an old chip', {}, { permissionMode: 'full', readOnlyMode: false }],
			[
				'a provider that only asks for read-only in words',
				{ toolType: 'gemini-cli' },
				{ readOnlyMode: true },
			],
			[
				'Claude Code, whose plan mode still runs commands',
				{ toolType: 'claude-code' },
				{ readOnlyMode: true },
			],
			['OpenCode, whose tools stay allowed', { toolType: 'opencode' }, { readOnlyMode: true }],
			['Kilo, whose tools stay allowed', { toolType: 'kilo' }, { readOnlyMode: true }],
			[
				'arguments of its own that lift read-only',
				{ customArgs: '--dangerously-bypass-approvals-and-sandbox' },
				{ readOnlyMode: true },
			],
			[
				'arguments of its own under another spelling',
				{ customArgs: '-c sandbox_mode=danger-full-access' },
				{ readOnlyMode: true },
			],
		] as [string, Partial<AgentRecord>, Partial<AITabRecord>][])(
			'leaves the answer to the person: %s',
			async (_name, agent, tab) => {
				const { send, decision } = await finish({ agent, tab });
				expect(send).not.toHaveBeenCalled();
				expect(decision).toMatchObject({
					dispatched: false,
					decision: { action: 'escalate' },
					drive: { outcome: 'person', reason: expect.stringContaining('read-only') },
				});
			}
		);

		it('leaves the answer to the person when the provider settings hold custom arguments', async () => {
			fs.writeFileSync(
				paths.agentConfigsFile,
				JSON.stringify({ configs: { codex: { customArgs: '--search' } } }),
				'utf-8'
			);
			const { send, decision } = await finish({ tab: { readOnlyMode: true } });
			expect(send).not.toHaveBeenCalled();
			expect(decision.drive?.outcome).toBe('person');
		});

		it.each([
			['the message', { request: { readOnly: true } }],
			['the chip', { tab: { readOnlyMode: true } }],
			['the permission mode', { tab: { permissionMode: 'readonly' } }],
		])('answers a turn made read-only by %s, and keeps the next one so', async (_name, over) => {
			const { send, decision } = await finish(over);
			expect(send).toHaveBeenCalledWith(
				'agent-1',
				'tab-1',
				expect.objectContaining({ overrides: { readOnly: true } })
			);
			expect(decision.drive?.outcome).toBe('send');
		});

		const push = {
			tab: { readOnlyMode: true },
			reply: 'Fixed. Shall I push the branch?',
			reading: { message: 'Yes, push the branch.', parts: [] },
		};

		it('holds a limit from a message that carries no typed mark', async () => {
			const { send, decision } = await finish({
				...push,
				request: { text: 'Fix the header. Never push the branch.' },
			});
			expect(send).not.toHaveBeenCalled();
			expect(decision.drive).toMatchObject({
				outcome: 'person',
				reason: expect.stringContaining('You ruled this out'),
			});
		});

		it('takes no permission from a message that carries no typed mark', async () => {
			const words = 'Publish the package when it is ready.';
			const publish = {
				tab: { readOnlyMode: true },
				reply: 'Ready. Shall I run `npm publish`?',
				reading: {
					message: 'Yes, publish it.',
					parts: [
						{
							does: 'run npm publish',
							effect: 'release' as const,
							undo: false,
							words,
							condition: '',
							met: 'yes' as const,
						},
					],
				},
			};
			const unmarked = await finish({ ...publish, request: { text: words } });
			expect(unmarked.send).not.toHaveBeenCalled();
			expect(unmarked.decision.drive?.outcome).toBe('person');
		});
	});
});
