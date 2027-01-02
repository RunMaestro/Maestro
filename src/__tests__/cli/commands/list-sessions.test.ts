/**
 * @file list-sessions.test.ts
 * @description Tests for the list sessions CLI command
 *
 * Tests the list sessions command functionality including:
 * - Listing sessions for an agent with default limit
 * - Custom limit via --limit option
 * - Keyword search via --search option
 * - JSON output mode
 * - Error handling for missing/unsupported agents
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { installCliProcessSpies, type CliProcessSpies } from '../helpers/cliCommandHarness';
import path from 'path';
import type { SessionInfo } from '../../../shared/types';

// Mock storage
vi.mock('../../../cli/services/storage', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliStorage({
		resolveAgentId: vi.fn(),
	})
);

// Mock agent-sessions
vi.mock('../../../cli/services/agent-sessions', () => ({
	listClaudeSessions: vi.fn(),
}));

// The host of an agent that moved: what it answers, or a throw for one that cannot be reached.
const hostClient = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../../cli/services/peer-resolver', async (importOriginal) => ({
	...(await importOriginal<object>()),
	readFromHost: (agent: { liftedTo?: { peer: string } }, read: (host: unknown) => unknown) =>
		agent.liftedTo && hostClient.read(agent.liftedTo.peer, read),
}));

import { listSessions } from '../../../cli/commands/list-sessions';
import { resolveAgentId, getSessionById, readSessions } from '../../../cli/services/storage';
import { listClaudeSessions } from '../../../cli/services/agent-sessions';

describe('list sessions command', () => {
	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let consoleErrorSpy: CliProcessSpies['consoleErrorSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	const mockAgent = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
		id: 'agent-abc-123',
		name: 'Test Agent',
		toolType: 'claude-code',
		cwd: '/path/to/project',
		projectRoot: '/path/to/project',
		...overrides,
	});

	const mockSessionResult = {
		sessions: [
			{
				sessionId: 'session-1',
				sessionName: 'My Session',
				projectPath: '/path/to/project',
				timestamp: '2026-02-01T10:00:00.000Z',
				modifiedAt: '2026-02-08T10:00:00.000Z',
				firstMessage: 'Help me with tests',
				messageCount: 12,
				sizeBytes: 5000,
				costUsd: 0.05,
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadTokens: 200,
				cacheCreationTokens: 100,
				durationSeconds: 300,
				starred: true,
			},
			{
				sessionId: 'session-2',
				projectPath: '/path/to/project',
				timestamp: '2026-02-01T09:00:00.000Z',
				modifiedAt: '2026-02-07T09:00:00.000Z',
				firstMessage: 'Fix the bug',
				messageCount: 4,
				sizeBytes: 2000,
				costUsd: 0.02,
				inputTokens: 500,
				outputTokens: 200,
				cacheReadTokens: 100,
				cacheCreationTokens: 50,
				durationSeconds: 60,
			},
		],
		totalCount: 10,
		filteredCount: 10,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop' });
		({ consoleSpy, consoleErrorSpy, processExitSpy } = spies);
	});

	describe('of an agent that moved to a host', () => {
		beforeEach(() => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(getSessionById).mockReturnValue(
				mockAgent({ liftedTo: { peer: 'box', agentId: 'host-1', at: 1 } })
			);
			vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);
		});

		it("lists the host's conversations, not this machine's", async () => {
			const transcript = vi.fn(async () => ({
				ok: true,
				value: [
					{ id: '1', source: 'user', text: 'hi', timestamp: 1000 },
					{ id: '2', source: 'stdout', text: 'Hello from the host', timestamp: 61_000 },
				],
			}));
			hostClient.read.mockImplementation(async (peer, read) => ({
				peer,
				value: await read({
					peer,
					client: { tabs: { transcript } },
					agent: {
						id: 'host-1',
						aiTabs: [{ id: 't1', agentSessionId: 's-host', name: 'Main' }, { id: 't2' }],
					},
				}),
			}));
			await listSessions('agent-abc', { json: true });
			expect(spies.getJsonOutput()).toMatchObject({
				agentId: 'agent-abc-123',
				hostedOn: 'box',
				source: 'host',
				totalCount: 1,
				sessions: [{ sessionId: 's-host', firstMessage: 'Hello from the host', messageCount: 2 }],
			});
			expect(transcript).toHaveBeenCalledExactlyOnceWith('host-1', 't1');
			expect(listClaudeSessions).not.toHaveBeenCalled();
		});

		it('falls back to the local listing, labelled, when the host cannot be read', async () => {
			hostClient.read.mockResolvedValue({ peer: 'box', error: 'No host is running.' });
			await listSessions('agent-abc', { json: true });
			expect(spies.getJsonOutput()).toMatchObject({
				source: 'local',
				hostError: 'No host is running.',
				totalCount: 10,
			});
			await listSessions('agent-abc', {});
			expect(consoleErrorSpy.mock.calls[0][0]).toContain('No host is running.');
		});
	});

	it('should list sessions for an agent with default limit', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);

		listSessions('agent-abc', {});

		expect(resolveAgentId).toHaveBeenCalledWith('agent-abc');
		expect(listClaudeSessions).toHaveBeenCalledWith(
			'/path/to/project',
			expect.objectContaining({ limit: 25, skip: 0, search: undefined })
		);
		expect(consoleSpy).toHaveBeenCalledTimes(1);
		// Human-readable output should contain agent name
		expect(consoleSpy.mock.calls[0][0]).toContain('Test Agent');
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('should respect custom limit', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);

		listSessions('agent-abc', { limit: '5' });

		expect(listClaudeSessions).toHaveBeenCalledWith(
			'/path/to/project',
			expect.objectContaining({ limit: 5, skip: 0, search: undefined })
		);
	});

	it('should pass skip value to service for pagination', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);

		listSessions('agent-abc', { skip: '10' });

		expect(listClaudeSessions).toHaveBeenCalledWith(
			'/path/to/project',
			expect.objectContaining({ limit: 25, skip: 10, search: undefined })
		);
	});

	it('should pass both skip and limit for pagination', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);

		listSessions('agent-abc', { limit: '10', skip: '20' });

		expect(listClaudeSessions).toHaveBeenCalledWith(
			'/path/to/project',
			expect.objectContaining({ limit: 10, skip: 20, search: undefined })
		);
	});

	it('should exit with error for invalid skip', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());

		listSessions('agent-abc', { skip: 'abc' });

		expect(consoleErrorSpy).toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should pass search keyword to service', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue({
			sessions: [mockSessionResult.sessions[0]],
			totalCount: 10,
			filteredCount: 1,
		});

		listSessions('agent-abc', { search: 'tests' });

		expect(listClaudeSessions).toHaveBeenCalledWith(
			'/path/to/project',
			expect.objectContaining({ limit: 25, skip: 0, search: 'tests' })
		);
	});

	it('should output JSON when --json flag is used', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);

		listSessions('agent-abc', { json: true });

		const output = spies.getJsonOutput();
		expect(output.success).toBe(true);
		expect(output.agentId).toBe('agent-abc-123');
		expect(output.agentName).toBe('Test Agent');
		expect(output.totalCount).toBe(10);
		expect(output.sessions).toHaveLength(2);
		expect(output.sessions[0].sessionId).toBe('session-1');
		expect(output.sessions[0].sessionName).toBe('My Session');
	});

	it('should exit with error when agent ID is not found', () => {
		vi.mocked(resolveAgentId).mockImplementation(() => {
			throw new Error('Agent not found: bad-id');
		});

		listSessions('bad-id', {});

		expect(consoleErrorSpy).toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should list empty sessions for non-Claude agent type', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-term-1');
		vi.mocked(getSessionById).mockReturnValue(
			mockAgent({ id: 'agent-term-1', toolType: 'terminal' })
		);
		vi.mocked(readSessions).mockReturnValue([
			{
				id: 'agent-term-1',
				name: 'Terminal',
				toolType: 'terminal' as any,
				cwd: '/test',
				projectRoot: '/test',
			},
		]);

		listSessions('agent-term', {});

		// Non-Claude agents use tab-based listing; no tabs = empty output
		expect(consoleSpy).toHaveBeenCalled();
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('should list empty sessions for non-Claude agent types in JSON mode', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-codex-1');
		vi.mocked(getSessionById).mockReturnValue(
			mockAgent({ id: 'agent-codex-1', toolType: 'codex' })
		);
		vi.mocked(readSessions).mockReturnValue([
			{
				id: 'agent-codex-1',
				name: 'Test Codex',
				toolType: 'codex' as any,
				cwd: '/test',
				projectRoot: '/test',
			},
		]);

		listSessions('agent-codex', { json: true });

		const output = spies.getJsonOutput();
		expect(output.success).toBe(true);
		expect(output.sessions).toEqual([]);
		expect(output.totalCount).toBe(0);
	});

	it('answers a null cost for an ACP agent that never sent one', () => {
		const agent = mockAgent({ id: 'agent-acp-1', toolType: 'acp' });
		vi.mocked(resolveAgentId).mockReturnValue('agent-acp-1');
		vi.mocked(getSessionById).mockReturnValue(agent);
		const tab = (id: string, totalCostUsd: number) => ({
			id,
			agentSessionId: `acp-${id}`,
			logs: [],
			createdAt: 1,
			usageStats: { totalCostUsd },
		});
		vi.mocked(readSessions).mockReturnValue([
			{ ...agent, aiTabs: [tab('silent', 0), tab('priced', 0.5)] } as unknown as SessionInfo,
		]);

		listSessions('agent-acp', { json: true });

		const costs = Object.fromEntries(
			spies
				.getJsonOutput()
				.sessions.map((s: { sessionId: string; costUsd: number | null }) => [
					s.sessionId,
					s.costUsd,
				])
		);
		expect(costs).toEqual({ 'acp-silent': null, 'acp-priced': 0.5 });
	});

	describe('conversation stats parity with the app', () => {
		// One log entry per conversation card, the same set the Context Details
		// popover and the HTML export count.
		const START = Date.parse('2026-02-08T10:00:00.000Z');
		const tabLog = (source: string, offsetMs: number) => ({
			id: `log-${source}-${offsetMs}`,
			source,
			text: 'x',
			timestamp: START + offsetMs,
		});

		const agentWithTabs = (tabs: unknown[]) =>
			({
				id: 'agent-abc-123',
				name: 'Test Agent',
				toolType: 'claude-code',
				cwd: '/path/to/project',
				projectRoot: '/path/to/project',
				aiTabs: tabs,
			}) as unknown as SessionInfo;

		it('should overlay the tab conversation figures onto disk-derived Claude sessions', () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(getSessionById).mockReturnValue(mockAgent());
			vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);
			vi.mocked(readSessions).mockReturnValue([
				agentWithTabs([
					{
						id: 'tab-1',
						agentSessionId: 'session-1',
						logs: [
							tabLog('user', 0),
							tabLog('ai', 1000),
							tabLog('tool', 2000),
							tabLog('thinking', 3000),
							tabLog('ai', 120_000),
						],
					},
				]),
			]);

			listSessions('agent-abc', { json: true });

			const output = spies.getJsonOutput();
			// session-1 has a tab, so the app's own count (5 cards over 2 minutes)
			// wins over the JSONL-derived 12 msgs / 300s.
			expect(output.sessions[0].sessionId).toBe('session-1');
			expect(output.sessions[0].messageCount).toBe(5);
			expect(output.sessions[0].durationSeconds).toBe(120);
			// session-2 has no tab, so the disk figures stand.
			expect(output.sessions[1].messageCount).toBe(4);
			expect(output.sessions[1].durationSeconds).toBe(60);
		});

		it('should keep the disk figures when the matching tab holds no conversation', () => {
			// A tab that was never opened in this install still has the session id.
			// Overlaying its empty log would report "0 msgs" for a real conversation.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(getSessionById).mockReturnValue(mockAgent());
			vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);
			vi.mocked(readSessions).mockReturnValue([
				agentWithTabs([{ id: 'tab-1', agentSessionId: 'session-1', logs: [] }]),
			]);

			listSessions('agent-abc', { json: true });

			const output = spies.getJsonOutput();
			expect(output.sessions[0].messageCount).toBe(12);
			expect(output.sessions[0].durationSeconds).toBe(300);
		});

		it('should count every conversation source for a non-Claude agent', () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-codex-1');
			vi.mocked(getSessionById).mockReturnValue(
				mockAgent({ id: 'agent-codex-1', toolType: 'codex' })
			);
			vi.mocked(readSessions).mockReturnValue([
				{
					...agentWithTabs([
						{
							id: 'tab-1',
							agentSessionId: 'codex-session-1',
							logs: [
								tabLog('user', 0),
								tabLog('stdout', 1000),
								tabLog('tool', 2000),
								// Not a conversation source, so it is neither counted nor
								// allowed to stretch the span.
								{ id: 'log-command', source: 'command', text: 'ls', timestamp: START + 90_000 },
								tabLog('ai', 60_000),
							],
						},
					]),
					id: 'agent-codex-1',
					toolType: 'codex',
				} as unknown as SessionInfo,
			]);

			listSessions('agent-codex', { json: true });

			const output = spies.getJsonOutput();
			expect(output.sessions[0].messageCount).toBe(4);
			expect(output.sessions[0].durationSeconds).toBe(60);
		});
	});

	it('should exit with error for invalid limit', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());

		listSessions('agent-abc', { limit: 'abc' });

		expect(consoleErrorSpy).toHaveBeenCalled();
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should handle empty session list gracefully', () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(mockAgent());
		vi.mocked(listClaudeSessions).mockReturnValue({
			sessions: [],
			totalCount: 0,
			filteredCount: 0,
		});

		listSessions('agent-abc', {});

		expect(consoleSpy).toHaveBeenCalledTimes(1);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it("lists the agent's own Claude account, not the default ~/.claude", () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		vi.mocked(getSessionById).mockReturnValue(
			mockAgent({ customEnvVars: { CLAUDE_CONFIG_DIR: '/accounts/work' } })
		);
		vi.mocked(listClaudeSessions).mockReturnValue(mockSessionResult);

		listSessions('agent-abc', {});

		expect(listClaudeSessions).toHaveBeenCalledWith(
			'/path/to/project',
			expect.objectContaining({ configDir: path.resolve('/accounts/work') })
		);
	});
});
