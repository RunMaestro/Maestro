/**
 * @file show-agent.test.ts
 * @description Tests for the show-agent CLI command
 *
 * Tests all functionality of the show-agent command including:
 * - Displaying agent details with history and stats
 * - JSON output mode
 * - Group name resolution
 * - Usage statistics aggregation
 * - Error handling
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { installCliProcessSpies, type CliProcessSpies } from '../helpers/cliCommandHarness';
import type { SessionInfo, Group, HistoryEntry } from '../../../shared/types';

// Mock the storage service
vi.mock('../../../cli/services/storage', () => ({
	getSessionById: vi.fn(),
	readHistory: vi.fn(),
	readGroups: vi.fn(),
	readPrimaryAgentId: vi.fn(() => null),
	readAgentConfig: vi.fn(() => ({})),
	readSettings: vi.fn(() => ({})),
}));

// The Codex model cache read (`$CODEX_HOME/models_cache.json`).
vi.mock('../../../main/agents/codex-model-access', () => ({
	readCodexAccountAccess: vi.fn(() => ({
		models: null,
		daybreakDefault: false,
		defaultModel: null,
		defaultEffort: null,
	})),
}));

// Mock the formatter
vi.mock('../../../cli/output/formatter', () => ({
	formatAgentDetail: vi.fn((detail) => `Agent: ${detail.name}\nPath: ${detail.cwd}`),
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatWarning: vi.fn((msg) => `Warning: ${msg}`),
}));

const readAcpAgentReport = vi.hoisted(() => vi.fn((): unknown => null));
vi.mock('../../../cli/services/acp-capabilities', () => ({ readAcpAgentReport }));

// The host of an agent that moved: what it answers, or a throw for one that cannot be reached.
const hostClient = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../../cli/services/peer-resolver', async (importOriginal) => ({
	...(await importOriginal<object>()),
	readFromHost: (agent: { liftedTo?: { peer: string } }, read: (host: unknown) => unknown) =>
		agent.liftedTo && hostClient.read(agent.liftedTo.peer, read),
}));

import { showAgent } from '../../../cli/commands/show-agent';
import {
	getSessionById,
	readGroups,
	readHistory,
	readSettings,
} from '../../../cli/services/storage';
import { formatAgentDetail, formatError } from '../../../cli/output/formatter';
import { readCodexAccountAccess } from '../../../main/agents/codex-model-access';
import { parseCodexModelAccess } from '../../../shared/codexCyberAccess';

describe('show-agent command', () => {
	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let consoleErrorSpy: CliProcessSpies['consoleErrorSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	const mockSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
		id: 'agent-123',
		name: 'Test Agent',
		toolType: 'claude-code',
		cwd: '/path/to/project',
		projectRoot: '/path/to/project',
		groupId: undefined,
		autoRunFolderPath: undefined,
		...overrides,
	});

	const mockHistoryEntry = (overrides: Partial<HistoryEntry> = {}): HistoryEntry => ({
		id: 'hist-1',
		sessionId: 'agent-123',
		projectPath: '/path/to/project',
		timestamp: Date.now(),
		type: 'command',
		summary: 'Test command',
		success: true,
		elapsedTimeMs: 1000,
		usageStats: {
			inputTokens: 100,
			outputTokens: 200,
			cacheReadInputTokens: 50,
			cacheCreationInputTokens: 25,
			totalCostUsd: 0.01,
		},
		...overrides,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies();
		({ consoleSpy, consoleErrorSpy, processExitSpy: processExitSpy } = spies);
	});

	afterEach(() => {
		spies.restore();
	});

	describe('basic display', () => {
		it('should display agent details in human-readable format', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', {});

			expect(getSessionById).toHaveBeenCalledWith('agent-123');
			expect(formatAgentDetail).toHaveBeenCalled();
			expect(consoleSpy).toHaveBeenCalled();
		});

		it('should include group name when agent belongs to a group', () => {
			const groups: Group[] = [{ id: 'group-1', name: 'Frontend', emoji: '🎨', collapsed: false }];
			vi.mocked(getSessionById).mockReturnValue(mockSession({ groupId: 'group-1' }));
			vi.mocked(readGroups).mockReturnValue(groups);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', {});

			expect(formatAgentDetail).toHaveBeenCalledWith(
				expect.objectContaining({ groupId: 'group-1', groupName: 'Frontend' })
			);
		});

		it('should report groupHidden, inherited from a hidden parent group', () => {
			const groups: Group[] = [
				{ id: 'parent', name: 'Retired', emoji: '', collapsed: false, hidden: true },
				{ id: 'child', name: 'Old', emoji: '', collapsed: false, parentGroupId: 'parent' },
				{ id: 'live', name: 'Live', emoji: '', collapsed: false },
			];
			vi.mocked(readGroups).mockReturnValue(groups);
			vi.mocked(readHistory).mockReturnValue([]);

			vi.mocked(getSessionById).mockReturnValue(mockSession({ groupId: 'child' }));
			showAgent('agent-123', { json: true });
			expect(spies.getJsonOutput()).toMatchObject({ groupName: 'Old', groupHidden: true });

			vi.mocked(getSessionById).mockReturnValue(mockSession({ groupId: 'live' }));
			showAgent('agent-123', { json: true });
			expect(JSON.parse(consoleSpy.mock.calls[1][0])).toMatchObject({
				groupName: 'Live',
				groupHidden: false,
			});
		});

		it('should handle agent without group', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ groupId: undefined }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', {});

			expect(formatAgentDetail).toHaveBeenCalledWith(
				expect.objectContaining({ groupId: undefined, groupName: undefined })
			);
		});
	});

	describe('usage statistics', () => {
		it('should aggregate usage stats from history', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({
					usageStats: {
						inputTokens: 100,
						outputTokens: 200,
						cacheReadInputTokens: 50,
						cacheCreationInputTokens: 25,
						totalCostUsd: 0.01,
					},
				}),
				mockHistoryEntry({
					usageStats: {
						inputTokens: 150,
						outputTokens: 300,
						cacheReadInputTokens: 75,
						cacheCreationInputTokens: 50,
						totalCostUsd: 0.02,
					},
				}),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.totalInputTokens).toBe(250);
			expect(parsed.stats.totalOutputTokens).toBe(500);
			expect(parsed.stats.totalCacheReadTokens).toBe(125);
			expect(parsed.stats.totalCacheCreationTokens).toBe(75);
			expect(parsed.stats.totalCost).toBe(0.03);
		});

		it('should count success and failure entries', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ success: true }),
				mockHistoryEntry({ success: true }),
				mockHistoryEntry({ success: false }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.successCount).toBe(2);
			expect(parsed.stats.failureCount).toBe(1);
		});

		it('should aggregate elapsed time', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ elapsedTimeMs: 1000 }),
				mockHistoryEntry({ elapsedTimeMs: 2000 }),
				mockHistoryEntry({ elapsedTimeMs: 3000 }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.totalElapsedMs).toBe(6000);
		});

		it('should handle entries without usageStats', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ usageStats: undefined }),
				mockHistoryEntry({
					usageStats: {
						inputTokens: 100,
						outputTokens: 200,
						cacheReadInputTokens: 0,
						cacheCreationInputTokens: 0,
						totalCostUsd: 0.01,
					},
				}),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.totalInputTokens).toBe(100);
			expect(parsed.stats.totalOutputTokens).toBe(200);
		});

		it('should handle entries without elapsedTimeMs', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ elapsedTimeMs: undefined }),
				mockHistoryEntry({ elapsedTimeMs: 1000 }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.totalElapsedMs).toBe(1000);
		});

		it('should handle entries with undefined success', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ success: undefined }),
				mockHistoryEntry({ success: true }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.successCount).toBe(1);
			expect(parsed.stats.failureCount).toBe(0);
		});
	});

	describe('recent history', () => {
		it('should include last 10 history entries sorted by timestamp', () => {
			const history: HistoryEntry[] = Array.from({ length: 15 }, (_, i) =>
				mockHistoryEntry({ id: `hist-${i}`, timestamp: 1000 + i * 100 })
			);

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.recentHistory).toHaveLength(10);
			// Should be sorted by timestamp descending (most recent first)
			expect(parsed.recentHistory[0].id).toBe('hist-14');
			expect(parsed.recentHistory[9].id).toBe('hist-5');
		});

		it('should include cost from history entries', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ usageStats: { inputTokens: 0, outputTokens: 0, totalCostUsd: 0.05 } }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.recentHistory[0].cost).toBe(0.05);
		});

		it('should handle history entries without usageStats', () => {
			const history: HistoryEntry[] = [mockHistoryEntry({ usageStats: undefined })];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.recentHistory[0].cost).toBeUndefined();
		});

		it('names the machine of an entry that carries a hostname, and only then', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ id: 'remote', timestamp: 2000, hostname: 'laptop.local' }),
				mockHistoryEntry({ id: 'local', timestamp: 1000 }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.recentHistory[0]).toMatchObject({ id: 'remote', hostname: 'laptop.local' });
			expect(parsed.recentHistory[1]).not.toHaveProperty('hostname');
		});

		it('does not reorder the history it was given', () => {
			const history: HistoryEntry[] = [
				mockHistoryEntry({ id: 'old', timestamp: 1000 }),
				mockHistoryEntry({ id: 'new', timestamp: 2000 }),
			];

			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue(history);

			showAgent('agent-123', { json: true });

			expect(history.map((entry) => entry.id)).toEqual(['old', 'new']);
		});
	});

	describe('JSON output', () => {
		it('should output JSON when json option is true', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			expect(formatAgentDetail).not.toHaveBeenCalled();
			expect(consoleSpy).toHaveBeenCalledTimes(1);

			const parsed = spies.getJsonOutput();

			expect(parsed.id).toBe('agent-123');
			expect(parsed.name).toBe('Test Agent');
			expect(parsed.toolType).toBe('claude-code');
		});

		it('should include all agent properties in JSON output', () => {
			vi.mocked(getSessionById).mockReturnValue(
				mockSession({
					id: 'full-agent',
					name: 'Full Agent',
					toolType: 'gemini-cli',
					cwd: '/project',
					projectRoot: '/project/root',
					groupId: 'group-1',
					autoRunFolderPath: '/project/playbooks',
					worktreeConfig: { basePath: '/project-worktrees', watchEnabled: true },
				})
			);
			vi.mocked(readGroups).mockReturnValue([
				{ id: 'group-1', name: 'My Group', emoji: '🔧', collapsed: false },
			]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('full-agent', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.id).toBe('full-agent');
			expect(parsed.name).toBe('Full Agent');
			expect(parsed.toolType).toBe('gemini-cli');
			expect(parsed.cwd).toBe('/project');
			expect(parsed.projectRoot).toBe('/project/root');
			expect(parsed.groupId).toBe('group-1');
			expect(parsed.groupName).toBe('My Group');
			expect(parsed.autoRunFolderPath).toBe('/project/playbooks');
			expect(parsed.worktreeBasePath).toBe('/project-worktrees');
		});

		it('should report the resolved Codex transport for a Codex agent', () => {
			vi.mocked(getSessionById).mockReturnValue(
				mockSession({ toolType: 'codex', codexTransport: 'app-server' })
			);
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.codexTransport).toBe('app-server');
			expect(parsed.codexTransportStored).toBe('app-server');
		});

		it('should resolve an unset Codex transport to the app-server default', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ toolType: 'codex' }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.codexTransport).toBe('app-server');
			expect(parsed.codexTransportStored).toBeNull();
		});

		it('should report a null Codex transport for a non-Codex agent', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ codexTransport: 'app-server' }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.codexTransport).toBeNull();
		});

		it.each([
			[{ toolType: 'acp', acpPresetId: 'goose' }, 'goose'],
			// An ACP agent on a custom command has no preset.
			[{ toolType: 'acp', customPath: '/opt/agent' }, null],
		])('should report the ACP preset of %o as %s', (fields, expected) => {
			vi.mocked(getSessionById).mockReturnValue(mockSession(fields as never));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(parsed.acpPresetId).toBe(expected);
		});

		it.each([
			[{ toolType: 'hermes', harnessControlMode: 'native' }, 'native'],
			[{ toolType: 'claude-code' }, 'current'],
			// A provider without native control reads null, even with a stale stored value.
			[{ toolType: 'codex', harnessControlMode: 'native' }, null],
		])('should report the Control Mode %o as %s', (fields, expected) => {
			vi.mocked(getSessionById).mockReturnValue(mockSession(fields as never));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(parsed.harnessControlMode).toBe(expected);
		});

		// A hosted agent keeps its SSH remote but runs on its host, where an unset token source is API.
		it.each([
			['an SSH agent', undefined, true, 'interactive'],
			['a hosted agent', { peer: 'box', agentId: 'host-1', at: 1 }, true, 'api'],
			[
				'a lifted agent while hosting is off',
				{ peer: 'box', agentId: 'host-1', at: 1 },
				false,
				'interactive',
			],
		])(
			'should report the unset token source of %s',
			async (_label, liftedTo, hosting, expected) => {
				hostClient.read.mockResolvedValue({ peer: 'box', error: 'not read here' });
				vi.mocked(getSessionById).mockReturnValue(
					mockSession({
						sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
						liftedTo,
					} as never)
				);
				vi.mocked(readSettings).mockReturnValue({ federationHostedAgents: hosting } as never);
				vi.mocked(readGroups).mockReturnValue([]);
				vi.mocked(readHistory).mockReturnValue([]);

				await showAgent('agent-123', { json: true });

				vi.mocked(readSettings).mockReturnValue({} as never);
				expect(JSON.parse(consoleSpy.mock.calls[0][0]).tokenSource).toBe(expected);
			}
		);

		it('should report worktreeBasePath as null when no worktree directory is configured', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ worktreeConfig: undefined }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.worktreeBasePath).toBeNull();
		});
	});

	it('reports null totals, not zeros, for an ACP agent that sent no usage', () => {
		vi.mocked(getSessionById).mockReturnValue(mockSession({ toolType: 'acp' }));
		vi.mocked(readGroups).mockReturnValue([]);
		const usageStats = {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadInputTokens: 0,
			cacheCreationInputTokens: 0,
			totalCostUsd: 0,
			contextWindow: 0,
		};
		vi.mocked(readHistory).mockReturnValue([mockHistoryEntry({ usageStats })]);
		showAgent('agent-123', { json: true });
		const { stats, recentHistory } = JSON.parse(consoleSpy.mock.calls[0][0]);
		expect(stats).toMatchObject({
			historyEntries: 1,
			totalInputTokens: null,
			totalOutputTokens: null,
			totalCost: null,
		});
		expect(recentHistory[0]).not.toHaveProperty('cost');
	});

	describe('what an ACP agent can do', () => {
		const shown = (overrides: Partial<SessionInfo>) => {
			vi.mocked(getSessionById).mockReturnValue(mockSession(overrides));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);
			showAgent('agent-123', { json: true });
			return JSON.parse(consoleSpy.mock.calls[0][0]);
		};

		it('shows what was read, and when', () => {
			const report = {
				capabilities: { supported: ['supportsResume'], unsupported: [], unknown: [] },
				models: ['m1'],
				modes: [],
				readAt: 1_700_000_000_000,
			};
			readAcpAgentReport.mockReturnValueOnce(report);
			expect(shown({ toolType: 'acp', customPath: 'goose' }).acp).toEqual(report);
		});

		it('is null before the first connection, and absent for every other provider', () => {
			expect(shown({ toolType: 'acp' }).acp).toBeNull();
			consoleSpy.mockClear();
			expect(shown({ toolType: 'codex' })).not.toHaveProperty('acp');
		});
	});

	describe('an agent that moved to a host', () => {
		beforeEach(() => {
			vi.mocked(getSessionById).mockReturnValue(
				mockSession({
					customModel: 'opus',
					liftedTo: { peer: 'box', agentId: 'host-1', at: 1 },
				} as never)
			);
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([mockHistoryEntry({ id: 'before', timestamp: 1 })]);
		});

		it("counts the host's turns with the ones from before the move, and keeps the settings here", async () => {
			hostClient.read.mockImplementation(async (peer, read) => ({
				peer,
				value: await read({
					peer,
					agent: { id: 'host-1', customModel: 'other' },
					client: {
						history: {
							list: async () => ({
								ok: true,
								value: [
									mockHistoryEntry({ id: 'on-host', sessionId: 'host-1', timestamp: 2 }),
									mockHistoryEntry({ id: 'before', sessionId: 'shared', timestamp: 1 }),
								],
							}),
						},
					},
				}),
			}));
			await showAgent('agent-123', { json: true });
			const output = spies.getJsonOutput();
			expect(output).toMatchObject({
				id: 'agent-123',
				customModel: 'opus',
				hostedOn: 'box',
				historySource: 'host',
				stats: { historyEntries: 2, totalCost: 0.02 },
			});
			expect(output.recentHistory.map((entry: { id: string }) => entry.id)).toEqual([
				'on-host',
				'before',
			]);
		});

		it('shows what is here, labelled, when the host cannot be read', async () => {
			hostClient.read.mockResolvedValue({ peer: 'box', error: 'No host is running.' });
			await showAgent('agent-123', { json: true });
			expect(spies.getJsonOutput()).toMatchObject({
				historySource: 'local',
				hostError: 'No host is running.',
				stats: { historyEntries: 1 },
			});
			await showAgent('agent-123', {});
			expect(consoleErrorSpy.mock.calls[0][0]).toContain('No host is running.');
			expect(processExitSpy).not.toHaveBeenCalled();
		});
	});

	describe('error handling', () => {
		it('should throw error when agent not found', () => {
			vi.mocked(getSessionById).mockReturnValue(undefined);

			expect(() => showAgent('nonexistent', {})).toThrow('process.exit(1)');

			expect(formatError).toHaveBeenCalledWith('Agent not found: nonexistent');
		});

		it('should output error as JSON when json option is true', () => {
			vi.mocked(getSessionById).mockReturnValue(undefined);

			expect(() => showAgent('nonexistent', { json: true })).toThrow('process.exit(1)');

			const errorOutput = consoleErrorSpy.mock.calls[0][0];
			const parsed = JSON.parse(errorOutput);
			expect(parsed.error).toBe('Agent not found: nonexistent');
		});

		it('should handle storage errors', () => {
			vi.mocked(getSessionById).mockImplementation(() => {
				throw new Error('Storage read failed');
			});

			expect(() => showAgent('agent-123', {})).toThrow('process.exit(1)');

			expect(formatError).toHaveBeenCalledWith('Storage read failed');
		});

		it('should handle non-Error objects thrown', () => {
			vi.mocked(getSessionById).mockImplementation(() => {
				throw 'String error';
			});

			expect(() => showAgent('agent-123', {})).toThrow('process.exit(1)');

			expect(formatError).toHaveBeenCalledWith('Unknown error');
		});

		it('should exit with code 1 on error', () => {
			vi.mocked(getSessionById).mockReturnValue(undefined);

			expect(() => showAgent('nonexistent', {})).toThrow('process.exit(1)');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('edge cases', () => {
		it('should handle empty history', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.stats.historyEntries).toBe(0);
			expect(parsed.stats.successCount).toBe(0);
			expect(parsed.stats.failureCount).toBe(0);
			expect(parsed.stats.totalCost).toBe(0);
			expect(parsed.recentHistory).toEqual([]);
		});

		it('should handle partial ID lookup', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession());
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent', {});

			expect(getSessionById).toHaveBeenCalledWith('agent');
		});

		it('should handle group not found for groupId', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ groupId: 'missing-group' }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('agent-123', { json: true });

			const parsed = spies.getJsonOutput();

			expect(parsed.groupId).toBe('missing-group');
			expect(parsed.groupName).toBeUndefined();
		});

		it('should pass correct sessionId to readHistory', () => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ id: 'specific-agent' }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);

			showAgent('specific-agent', {});

			expect(readHistory).toHaveBeenCalledWith(undefined, 'specific-agent');
		});
	});

	describe('Codex cyber access program', () => {
		const catalog = parseCodexModelAccess({
			models: [
				{
					slug: 'gpt-6-sol',
					visibility: 'list',
					available_access_programs: { cyber: ['standard', 'daybreak_blue'] },
				},
				{
					slug: 'gpt-6-astra',
					visibility: 'list',
					available_access_programs: {
						cyber: ['standard'],
						daybreak_availability: 'unavailable_for_model',
					},
				},
			],
		});
		const access = (daybreakDefault = false, defaultModel: string | null = null) => ({
			models: catalog,
			daybreakDefault,
			defaultModel,
		});

		const showJson = (overrides: Partial<SessionInfo>) => {
			vi.mocked(getSessionById).mockReturnValue(mockSession({ toolType: 'codex', ...overrides }));
			vi.mocked(readGroups).mockReturnValue([]);
			vi.mocked(readHistory).mockReturnValue([]);
			showAgent('agent-123', { json: true });
			return JSON.parse(consoleSpy.mock.calls[0][0]);
		};

		it('warns when config.toml turns Daybreak on and the model has no Daybreak program', () => {
			// The banaco shape: `daybreak = true`, no flag, Codex refuses locally.
			vi.mocked(readCodexAccountAccess).mockReturnValue(access(true));
			const parsed = showJson({ customModel: 'gpt-6-astra' });

			expect(parsed.cyberAccessProgram).toBeNull();
			expect(parsed.codexModelWarning).toContain('daybreak = true');
			expect(parsed.codexModelWarning).toContain('Standard');
		});

		it('lists every model with its Daybreak support', () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access(true));
			const parsed = showJson({ customModel: 'gpt-6-astra' });

			expect(parsed.codexModels).toEqual([
				{ model: 'gpt-6-sol', daybreak: true, programs: ['standard', 'daybreak_blue'] },
				{ model: 'gpt-6-astra', daybreak: false, programs: ['standard'] },
			]);
		});

		it("judges an unpinned agent on config.toml's default model", () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access(true, 'gpt-6-astra'));
			const parsed = showJson({});

			expect(parsed.codexModelWarning).toContain("config.toml's default model gpt-6-astra");
		});

		it('has no warning for Standard, even with daybreak = true in config.toml', () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access(true));
			const parsed = showJson({ customModel: 'gpt-6-astra', cyberAccessProgram: 'standard' });

			expect(parsed.cyberAccessProgram).toBe('standard');
			expect(parsed.codexModelWarning).toBeNull();
		});

		it('reports unset as null with no warning when the model is fine', () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access());
			const parsed = showJson({ customModel: 'gpt-6-astra' });

			expect(parsed.cyberAccessProgram).toBeNull();
			expect(parsed.codexModelWarning).toBeNull();
		});

		it('warns when the saved model does not accept the program', () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access());
			const parsed = showJson({
				customModel: 'gpt-6-astra',
				cyberAccessProgram: 'daybreak_blue',
			});

			expect(parsed.cyberAccessProgram).toBe('daybreak_blue');
			expect(parsed.codexModelWarning).toContain('gpt-6-astra');
		});

		it('warns when the saved model is missing from the cache (retired)', () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access());
			const parsed = showJson({ customModel: 'gpt-daybreak-blue-latest' });

			expect(parsed.codexModelWarning).toContain('gpt-daybreak-blue-latest');
		});

		it('skips the cache for an SSH agent', () => {
			vi.mocked(readCodexAccountAccess).mockReturnValue(access());
			const parsed = showJson({
				customModel: 'gpt-6-astra',
				cyberAccessProgram: 'daybreak_blue',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});

			expect(parsed.codexModelWarning).toBeNull();
			expect(parsed.codexModels).toBeNull();
			expect(readCodexAccountAccess).not.toHaveBeenCalled();
		});
	});
});
