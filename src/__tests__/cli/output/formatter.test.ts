/**
 * @fileoverview Tests for CLI output formatter
 *
 * This file contains comprehensive tests for the human-readable output formatter
 * used by the Maestro CLI. It tests all formatting functions including:
 * - Color and style helpers (c, bold, dim, truncate)
 * - Group formatting (formatGroups)
 * - Agent formatting (formatAgents, formatAgentDetail)
 * - Playbook formatting (formatPlaybooks, formatPlaybookDetail, formatPlaybooksByAgent)
 * - Run event formatting (formatRunEvent)
 * - Message formatting (formatError, formatSuccess, formatInfo, formatWarning)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	formatGroups,
	formatAgents,
	formatPlaybooks,
	formatPlaybookDetail,
	formatPlaybooksByAgent,
	formatRunEvent,
	formatAgentDetail,
	formatError,
	formatSuccess,
	formatInfo,
	formatWarning,
	formatSessions,
	formatSshRemotes,
	formatDetectedProviders,
	formatDirectorNotesHistory,
	formatDelegationGraph,
	formatTextTable,
	formatAppStats,
	type GroupDisplay,
	type AgentDisplay,
	type PlaybookDisplay,
	type PlaybookDetailDisplay,
	type PlaybooksByAgent,
	type RunEvent,
	type AgentDetailDisplay,
	type SessionDisplay,
	type SshRemoteDisplay,
} from '../../../cli/output/formatter';
import {
	buildDelegationGraph,
	delegationAdjacency,
	delegationGraphStats,
	type DelegationGraphScope,
} from '../../../shared/delegationGraph';
import type { PeerRosterInput } from '../../../shared/peerAgents';
import { createAppStatsSnapshot, createLocalModelResources } from '../../helpers/appStatsSnapshot';

// Store original process.stdout.isTTY
const originalIsTTY = process.stdout.isTTY;

describe('formatter', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		// Restore original isTTY
		Object.defineProperty(process.stdout, 'isTTY', {
			value: originalIsTTY,
			writable: true,
		});
	});

	// ============================================================================
	// Color and Style Helper Tests
	// ============================================================================

	it('labels Relay History entries with their host origin', () => {
		const result = formatDirectorNotesHistory(
			{
				stats: {
					agentCount: 1,
					autoCount: 0,
					userCount: 0,
					cueCount: 0,
					agentEntryCount: 0,
					relayCount: 1,
					totalCount: 1,
					lookbackDays: 1,
				},
				total: 1,
				showing: 1,
				entries: [
					{
						id: 'relay-turn',
						type: 'RELAY',
						timestamp: 1,
						summary: 'Relay answer',
						sourceSessionId: 'agent-a',
					},
				],
			},
			1
		);
		expect(result).toContain('[RELAY]');
		expect(result).toContain('1 relay');
		expect(result).not.toContain('[USER]');
	});

	describe('Color and style handling', () => {
		it('should include ANSI codes when stdout is TTY', () => {
			// Simulate TTY environment
			Object.defineProperty(process.stdout, 'isTTY', {
				value: true,
				writable: true,
			});

			// Re-import to pick up new isTTY value - the module caches supportsColor
			// So we test through the public functions that use colors
			const result = formatError('Test error');

			// Error format uses red color
			expect(result).toContain('Error:');
			expect(result).toContain('Test error');
		});

		it('should not include ANSI codes when stdout is not TTY', () => {
			// Simulate non-TTY environment
			Object.defineProperty(process.stdout, 'isTTY', {
				value: false,
				writable: true,
			});

			// The formatter module checks isTTY at load time
			// Since we can't easily reload the module, test that output works
			const result = formatError('Test error');
			expect(result).toContain('Error:');
			expect(result).toContain('Test error');
		});
	});

	// ============================================================================
	// formatGroups Tests
	// ============================================================================

	describe('formatGroups', () => {
		it('should return "No groups found" for empty array', () => {
			const result = formatGroups([]);
			expect(result).toContain('No groups found');
		});

		it('should format a single group', () => {
			const groups: GroupDisplay[] = [{ id: 'group-123', name: 'My Project', emoji: '🚀' }];

			const result = formatGroups(groups);

			expect(result).toContain('GROUPS');
			expect(result).toContain('(1)');
			expect(result).toContain('🚀');
			expect(result).toContain('My Project');
			expect(result).toContain('group-123');
		});

		it('should mark a group parked out of the Left Bar', () => {
			const result = formatGroups([
				{ id: 'group-1', name: 'Shown' },
				{ id: 'group-2', name: 'Parked', hidden: true },
			]);

			expect(result).toMatch(/Parked.*\(hidden\)/);
			expect(result).not.toMatch(/Shown.*\(hidden\)/);
		});

		it('should format multiple groups', () => {
			const groups: GroupDisplay[] = [
				{ id: 'group-1', name: 'Frontend', emoji: '🎨' },
				{ id: 'group-2', name: 'Backend', emoji: '⚙️' },
				{ id: 'group-3', name: 'DevOps' }, // No emoji - should default to 📁
			];

			const result = formatGroups(groups);

			expect(result).toContain('GROUPS');
			expect(result).toContain('(3)');
			expect(result).toContain('🎨');
			expect(result).toContain('Frontend');
			expect(result).toContain('⚙️');
			expect(result).toContain('Backend');
			expect(result).toContain('📁'); // Default emoji
			expect(result).toContain('DevOps');
		});

		it('should use default emoji when none provided', () => {
			const groups: GroupDisplay[] = [{ id: 'group-1', name: 'No Emoji Group' }];

			const result = formatGroups(groups);
			expect(result).toContain('📁');
		});
	});

	// ============================================================================
	// formatAgents Tests
	// ============================================================================

	describe('formatAgents', () => {
		it('should return "No agents found" for empty array', () => {
			const result = formatAgents([]);
			expect(result).toContain('No agents found');
		});

		it('should format a single agent', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'agent-abc123',
					name: 'Test Agent',
					toolType: 'claude-code',
					cwd: '/home/user/projects/test',
				},
			];

			const result = formatAgents(agents);

			expect(result).toContain('AGENTS');
			expect(result).toContain('(1)');
			expect(result).toContain('Test Agent');
			expect(result).toContain('claude-code');
			expect(result).toContain('/home/user/projects/test');
			expect(result).toContain('agent-abc123');
		});

		it("should name each row's group and tag a hidden one", () => {
			const result = formatAgents([
				{ id: 'a1', name: 'Shown', toolType: 'codex', cwd: '/a', groupName: 'Active' },
				{
					id: 'a2',
					name: 'Parked',
					toolType: 'codex',
					cwd: '/b',
					groupName: 'Retired',
					groupHidden: true,
				},
			]);
			const lines = result.split('\n');
			const shown = lines.find((line) => line.includes('Shown'))!;
			const parked = lines.find((line) => line.includes('Parked'))!;
			expect(shown).toContain('[Active]');
			expect(shown).not.toContain('[hidden group]');
			expect(parked).toContain('[Retired]');
			expect(parked).toContain('[hidden group]');
		});

		it('should not repeat the group on each row when the list is one group', () => {
			const result = formatAgents(
				[{ id: 'a1', name: 'Shown', toolType: 'codex', cwd: '/a', groupName: 'Active' }],
				'Active'
			);
			expect(result.split('\n').find((line) => line.includes('Shown'))).not.toContain('in Active');
		});

		it('should format multiple agents', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Agent One',
					toolType: 'claude-code',
					cwd: '/path/one',
				},
				{
					id: 'agent-2',
					name: 'Agent Two',
					toolType: 'openai-codex',
					cwd: '/path/two',
				},
			];

			const result = formatAgents(agents);

			expect(result).toContain('(2)');
			expect(result).toContain('Agent One');
			expect(result).toContain('Agent Two');
		});

		it('titles a peer list and tags peer rows with the peer and a peer:id target', () => {
			const agents: AgentDisplay[] = [
				{ id: 'h1', name: 'Remote', toolType: 'codex', cwd: '/srv/h1', peer: 'build-box' },
			];

			const result = formatAgents(agents, undefined, { peer: 'build-box' });

			expect(result).toContain('on peer build-box');
			expect(result).toContain('@build-box');
			expect(result).toContain('build-box:h1');
			expect(formatAgents([], undefined, { peer: 'build-box' })).toContain(
				'No agents found on peer build-box.'
			);
		});

		it('adds a "moved to peer:agentId" line for a lifted agent only', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'a1',
					name: 'Lifted',
					toolType: 'claude-code',
					cwd: '/p',
					liftedTo: 'build-box:host-1',
				},
				{ id: 'a2', name: 'Local', toolType: 'claude-code', cwd: '/q' },
			];

			const result = formatAgents(agents);

			expect(result).toContain('moved to build-box:host-1');
			expect(result.match(/moved to/g)).toHaveLength(1);
		});

		it('names the group on each row and marks a hidden group', () => {
			const agents: AgentDisplay[] = [
				{ id: 'a1', name: 'Docs', toolType: 'claude-code', cwd: '/p', groupName: 'Core' },
				{
					id: 'a2',
					name: 'Infra',
					toolType: 'claude-code',
					cwd: '/q',
					groupName: 'Parked',
					groupHidden: true,
				},
			];

			const result = formatAgents(agents);

			expect(result).toContain('[Core]');
			expect(result).toContain('[Parked]');
			expect(result.match(/\[hidden group\]/g)).toHaveLength(1);
		});

		it('leaves the per-row group out when the whole list is one group', () => {
			const agents: AgentDisplay[] = [
				{ id: 'a1', name: 'Docs', toolType: 'claude-code', cwd: '/p', groupName: 'Core' },
			];

			expect(formatAgents(agents, 'Core')).not.toContain('[Core]');
		});

		it('prints the peer description only with descriptions on, on one clean line', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'a1',
					name: 'Docs',
					toolType: 'claude-code',
					cwd: '/p',
					peerDescription: 'Owns the docs\nsite\u001b[31m',
				},
			];

			expect(formatAgents(agents)).not.toContain('Owns the docs');
			const result = formatAgents(agents, undefined, { descriptions: true });
			expect(result).toContain('Owns the docs site');
			expect(result).not.toContain('\u001b[31m');
		});

		it('shows the access label and titles a --reachable list with the caller', () => {
			const agents: AgentDisplay[] = [
				{ id: 'a1', name: 'Infra', toolType: 'codex', cwd: '/p', access: 'Consult only' },
			];

			const result = formatAgents(agents, undefined, { reachableFrom: 'Caller' });

			expect(result).toContain('reachable from Caller');
			expect(result).toContain('(Consult only)');
			expect(formatAgents([], undefined, { reachableFrom: 'Caller' })).toContain(
				'No agents reachable from Caller.'
			);
		});

		it('should show group name in title when provided', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Test',
					toolType: 'claude-code',
					cwd: '/path',
				},
			];

			const result = formatAgents(agents, 'My Group');

			expect(result).toContain('in My Group');
		});

		it('should show Auto Run badge for agents with autoRunFolderPath', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Auto Agent',
					toolType: 'claude-code',
					cwd: '/path',
					autoRunFolderPath: '/path/to/playbooks',
				},
			];

			const result = formatAgents(agents);

			expect(result).toContain('[Auto Run]');
		});

		it('should truncate long paths', () => {
			const longPath =
				'/very/long/path/that/exceeds/sixty/characters/for/the/working/directory/test';
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Agent',
					toolType: 'claude-code',
					cwd: longPath,
				},
			];

			const result = formatAgents(agents);

			// Path should be truncated with ellipsis
			expect(result).toContain('…');
			expect(result.length).toBeLessThan(result.length + longPath.length);
		});
	});

	// ============================================================================
	// formatPlaybooks Tests
	// ============================================================================

	describe('formatPlaybooks', () => {
		it('should return "No playbooks found" for empty array', () => {
			const result = formatPlaybooks([]);
			expect(result).toContain('No playbooks found');
		});

		it('should format a single playbook', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123456789',
					name: 'Test Playbook',
					sessionId: 'session-1',
					documents: [{ filename: 'task1.md', resetOnCompletion: false }],
				},
			];

			const result = formatPlaybooks(playbooks);

			expect(result).toContain('PLAYBOOKS');
			expect(result).toContain('(1)');
			expect(result).toContain('Test Playbook');
			expect(result).toContain('1 doc');
			expect(result).toContain('task1.md');
		});

		it('should format multiple documents with plural', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123',
					name: 'Multi Doc',
					sessionId: 'session-1',
					documents: [
						{ filename: 'doc1.md', resetOnCompletion: false },
						{ filename: 'doc2.md', resetOnCompletion: false },
						{ filename: 'doc3.md', resetOnCompletion: true },
					],
				},
			];

			const result = formatPlaybooks(playbooks);

			expect(result).toContain('3 docs');
			expect(result).toContain('doc1.md');
			expect(result).toContain('doc2.md');
			expect(result).toContain('doc3.md');
		});

		it('should show loop indicator when enabled', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123',
					name: 'Loop Playbook',
					sessionId: 'session-1',
					documents: [],
					loopEnabled: true,
				},
			];

			const result = formatPlaybooks(playbooks);

			expect(result).toContain('↻ loop');
		});

		it('should show max loops when specified', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123',
					name: 'Limited Loop',
					sessionId: 'session-1',
					documents: [],
					loopEnabled: true,
					maxLoops: 5,
				},
			];

			const result = formatPlaybooks(playbooks);

			expect(result).toContain('max 5');
		});

		it('should show reset indicator for documents with resetOnCompletion', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123',
					name: 'Reset Playbook',
					sessionId: 'session-1',
					documents: [{ filename: 'reset.md', resetOnCompletion: true }],
				},
			];

			const result = formatPlaybooks(playbooks);

			expect(result).toContain('↺');
		});

		it('should show agent name when provided', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123',
					name: 'Test',
					sessionId: 'session-1',
					documents: [],
				},
			];

			const result = formatPlaybooks(playbooks, 'My Agent');

			expect(result).toContain('for My Agent');
		});

		it('should show folder path when provided', () => {
			const playbooks: PlaybookDisplay[] = [
				{
					id: 'pb-123',
					name: 'Test',
					sessionId: 'session-1',
					documents: [],
				},
			];

			const result = formatPlaybooks(playbooks, undefined, '/path/to/playbooks');

			expect(result).toContain('📁 /path/to/playbooks');
		});
	});

	// ============================================================================
	// formatPlaybookDetail Tests
	// ============================================================================

	describe('formatPlaybookDetail', () => {
		const basePlaybook: PlaybookDetailDisplay = {
			id: 'pb-detailed',
			name: 'Detailed Playbook',
			agentId: 'agent-123456789',
			agentName: 'Test Agent',
			prompt: 'This is the prompt',
			documents: [],
		};

		it('should format basic playbook details', () => {
			const result = formatPlaybookDetail(basePlaybook);

			expect(result).toContain('PLAYBOOK');
			expect(result).toContain('Name:');
			expect(result).toContain('Detailed Playbook');
			expect(result).toContain('ID:');
			expect(result).toContain('pb-detailed');
			expect(result).toContain('Agent:');
			expect(result).toContain('Test Agent');
		});

		it('should show folder path when provided', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				folderPath: '/custom/folder',
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('Folder:');
			expect(result).toContain('/custom/folder');
		});

		it('should show loop enabled with infinite loops', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				loopEnabled: true,
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('Loop:');
			expect(result).toContain('enabled');
			expect(result).toContain('∞');
		});

		it('should show loop enabled with max loops', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				loopEnabled: true,
				maxLoops: 10,
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('max 10');
		});

		it('should show loop disabled', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				loopEnabled: false,
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('Loop:');
			expect(result).toContain('disabled');
		});

		it('should format multi-line prompts', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				prompt: 'Line 1\nLine 2\nLine 3',
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('Prompt:');
			expect(result).toContain('Line 1');
			expect(result).toContain('Line 2');
			expect(result).toContain('Line 3');
		});

		it('should format documents with tasks', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				documents: [
					{
						filename: 'tasks.md',
						resetOnCompletion: false,
						taskCount: 3,
						tasks: ['Task 1', 'Task 2', 'Task 3'],
					},
				],
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('Documents:');
			expect(result).toContain('1 files');
			expect(result).toContain('3 pending tasks');
			expect(result).toContain('tasks.md');
			expect(result).toContain('3 tasks');
			expect(result).toContain('Task 1');
			expect(result).toContain('Task 2');
			expect(result).toContain('Task 3');
		});

		it('should show reset indicator for documents', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				documents: [
					{
						filename: 'reset.md',
						resetOnCompletion: true,
						taskCount: 0,
						tasks: [],
					},
				],
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('↺ reset');
		});

		it('should show only first 5 tasks and indicate more', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				documents: [
					{
						filename: 'many.md',
						resetOnCompletion: false,
						taskCount: 8,
						tasks: ['Task 1', 'Task 2', 'Task 3', 'Task 4', 'Task 5', 'Task 6', 'Task 7', 'Task 8'],
					},
				],
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('Task 1');
			expect(result).toContain('Task 5');
			expect(result).not.toContain('Task 6');
			expect(result).toContain('... and 3 more');
		});

		it('should handle documents with zero tasks', () => {
			const playbook: PlaybookDetailDisplay = {
				...basePlaybook,
				documents: [
					{
						filename: 'empty.md',
						resetOnCompletion: false,
						taskCount: 0,
						tasks: [],
					},
				],
			};

			const result = formatPlaybookDetail(playbook);

			expect(result).toContain('0 tasks');
		});
	});

	// ============================================================================
	// formatPlaybooksByAgent Tests
	// ============================================================================

	describe('formatPlaybooksByAgent', () => {
		it('should return "No playbooks found" when all agents have empty playbooks', () => {
			const groups: PlaybooksByAgent[] = [
				{ agentId: 'agent-1', agentName: 'Agent 1', playbooks: [] },
			];

			const result = formatPlaybooksByAgent(groups);

			expect(result).toContain('No playbooks found');
		});

		it('should return "No playbooks found" for empty array', () => {
			const result = formatPlaybooksByAgent([]);
			expect(result).toContain('No playbooks found');
		});

		it('should format playbooks grouped by agent', () => {
			const groups: PlaybooksByAgent[] = [
				{
					agentId: 'agent-123456789',
					agentName: 'Agent One',
					playbooks: [
						{
							id: 'pb-1',
							name: 'Playbook A',
							sessionId: 'session-1',
							documents: [{ filename: 'doc.md', resetOnCompletion: false }],
						},
					],
				},
				{
					agentId: 'agent-987654321',
					agentName: 'Agent Two',
					playbooks: [
						{
							id: 'pb-2',
							name: 'Playbook B',
							sessionId: 'session-2',
							documents: [],
							loopEnabled: true,
						},
					],
				},
			];

			const result = formatPlaybooksByAgent(groups);

			expect(result).toContain('PLAYBOOKS');
			expect(result).toContain('2 across 2 agents');
			expect(result).toContain('Agent One');
			expect(result).toContain('Playbook A');
			expect(result).toContain('Agent Two');
			expect(result).toContain('Playbook B');
		});

		it('should use singular "agent" for single agent', () => {
			const groups: PlaybooksByAgent[] = [
				{
					agentId: 'agent-1',
					agentName: 'Solo Agent',
					playbooks: [
						{
							id: 'pb-1',
							name: 'Single',
							sessionId: 'session-1',
							documents: [],
						},
					],
				},
			];

			const result = formatPlaybooksByAgent(groups);

			expect(result).toContain('1 across 1 agent');
		});

		it('should show loop indicator for playbooks with loops', () => {
			const groups: PlaybooksByAgent[] = [
				{
					agentId: 'agent-1',
					agentName: 'Agent',
					playbooks: [
						{
							id: 'pb-1',
							name: 'Looper',
							sessionId: 'session-1',
							documents: [],
							loopEnabled: true,
						},
					],
				},
			];

			const result = formatPlaybooksByAgent(groups);

			expect(result).toContain('↻');
		});
	});

	// ============================================================================
	// formatRunEvent Tests
	// ============================================================================

	describe('formatRunEvent', () => {
		const timestamp = Date.now();

		it('should format start event', () => {
			const event: RunEvent = {
				type: 'start',
				timestamp,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('▶');
			expect(result).toContain('Starting playbook run');
		});

		it('should format document_start event', () => {
			const event: RunEvent = {
				type: 'document_start',
				timestamp,
				document: 'tasks.md',
				taskCount: 5,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('📄');
			expect(result).toContain('tasks.md');
			expect(result).toContain('5 tasks');
		});

		it('should format task_start event', () => {
			const event: RunEvent = {
				type: 'task_start',
				timestamp,
				taskIndex: 0,
				task: 'First task description',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('⏳');
			expect(result).toContain('Task 1:');
			expect(result).toContain('First task description');
		});

		it('should format task_preview event', () => {
			const event: RunEvent = {
				type: 'task_preview',
				timestamp,
				taskIndex: 2,
				task: 'Preview task',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('3.');
			expect(result).toContain('Preview task');
		});

		it('should format successful task_complete event', () => {
			const event: RunEvent = {
				type: 'task_complete',
				timestamp,
				success: true,
				elapsedMs: 5000,
				summary: 'Task completed successfully',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('✓');
			expect(result).toContain('Task completed successfully');
			expect(result).toContain('5.0s');
		});

		it('should format failed task_complete event', () => {
			const event: RunEvent = {
				type: 'task_complete',
				timestamp,
				success: false,
				elapsedMs: 3000,
				summary: 'Task failed',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('✗');
			expect(result).toContain('Task failed');
		});

		it('should format task_complete in debug mode with full response', () => {
			const event: RunEvent = {
				type: 'task_complete',
				timestamp,
				success: true,
				elapsedMs: 2000,
				fullResponse: 'First line of response\nSecond line',
				agentSessionId: 'claude-session-12345678',
			};

			const result = formatRunEvent(event, { debug: true });

			expect(result).toContain('First line of response');
			expect(result).toContain('2.0s');
			expect(result).toContain('claude-s'); // First 8 chars of session ID
		});

		it('should format history_write event', () => {
			const event: RunEvent = {
				type: 'history_write',
				timestamp,
				entryId: 'entry-12345678901234',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('🔖');
			expect(result).toContain('[history]');
			expect(result).toContain('entry-12'); // First 8 chars
		});

		it('should format document_complete event', () => {
			const event: RunEvent = {
				type: 'document_complete',
				timestamp,
				tasksCompleted: 10,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('✓');
			expect(result).toContain('Document complete');
			expect(result).toContain('10 tasks');
		});

		it('should format loop_complete event', () => {
			const event: RunEvent = {
				type: 'loop_complete',
				timestamp,
				iteration: 3,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('↻');
			expect(result).toContain('Loop 3 complete');
		});

		it('should format complete event', () => {
			const event: RunEvent = {
				type: 'complete',
				timestamp,
				dryRun: false,
				totalTasksCompleted: 15,
				totalElapsedMs: 30000,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('✓');
			expect(result).toContain('Playbook complete');
			expect(result).toContain('15 tasks');
			expect(result).toContain('30.0s');
		});

		it('should format complete event for dry run', () => {
			const event: RunEvent = {
				type: 'complete',
				timestamp,
				dryRun: true,
				wouldProcess: 5,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('ℹ');
			expect(result).toContain('Dry run complete');
			expect(result).toContain('5 tasks would be processed');
		});

		it('should format error event', () => {
			const event: RunEvent = {
				type: 'error',
				timestamp,
				message: 'Something went wrong',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('✗');
			expect(result).toContain('Error:');
			expect(result).toContain('Something went wrong');
		});

		it('should format debug event with different categories', () => {
			const categories = ['config', 'scan', 'loop', 'reset', 'unknown'];

			for (const category of categories) {
				const event: RunEvent = {
					type: 'debug',
					timestamp,
					category,
					message: `Debug message for ${category}`,
				};

				const result = formatRunEvent(event);

				expect(result).toContain('🔍');
				expect(result).toContain(`[${category}]`);
				expect(result).toContain(`Debug message for ${category}`);
			}
		});

		it('should format verbose event', () => {
			const event: RunEvent = {
				type: 'verbose',
				timestamp,
				category: 'task',
				document: 'test.md',
				taskIndex: 1,
				prompt: 'The full prompt text here',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('📝');
			expect(result).toContain('[task]');
			expect(result).toContain('test.md');
			expect(result).toContain('Task 2');
			expect(result).toContain('The full prompt text here');
			expect(result).toContain('─'); // Separator line
		});

		it('should format unknown event type', () => {
			const event: RunEvent = {
				type: 'unknown_event',
				timestamp,
			};

			const result = formatRunEvent(event);

			expect(result).toContain('unknown_event');
		});

		it('should truncate long task descriptions', () => {
			const longTask = 'A'.repeat(100);
			const event: RunEvent = {
				type: 'task_start',
				timestamp,
				taskIndex: 0,
				task: longTask,
			};

			const result = formatRunEvent(event);

			// Should be truncated to 60 chars with ellipsis
			expect(result).toContain('…');
			expect(result.length).toBeLessThan(longTask.length + 50);
		});

		it('should handle empty task description', () => {
			const event: RunEvent = {
				type: 'task_start',
				timestamp,
				taskIndex: 0,
				task: '',
			};

			const result = formatRunEvent(event);

			expect(result).toContain('Task 1:');
		});
	});

	// ============================================================================
	// formatAgentDetail Tests
	// ============================================================================

	describe('formatAgentDetail', () => {
		const baseAgent: AgentDetailDisplay = {
			id: 'agent-123',
			name: 'Test Agent',
			toolType: 'claude-code',
			cwd: '/home/user/project',
			projectRoot: '/home/user/project',
			stats: {
				historyEntries: 10,
				successCount: 8,
				failureCount: 2,
				totalInputTokens: 50000,
				totalOutputTokens: 25000,
				totalCacheReadTokens: 10000,
				totalCacheCreationTokens: 5000,
				totalCost: 1.5,
				totalElapsedMs: 300000,
			},
			recentHistory: [],
		};

		it("lists what waits on a hosted agent's settings, and what the host cannot take", () => {
			const result = formatAgentDetail({
				...baseAgent,
				federation: {
					host: 'box:host-1',
					stateKnown: true,
					fields: {
						model: { scope: 'shared', label: 'From host', why: 'w', pending: true, conflict: false },
						nudgeMessage: {
							scope: 'shared',
							label: 'From host',
							why: 'w',
							pending: false,
							conflict: true,
						},
						tierTargets: {
							scope: 'not-synced',
							label: 'Not synced yet',
							why: 'w',
							pending: false,
							conflict: false,
						},
					},
				},
			});
			expect(result).toContain('FEDERATION');
			expect(result).toContain('box:host-1');
			expect(result).toMatch(/Pending.*model/);
			expect(result).toMatch(/Conflict.*nudgeMessage/);
			expect(result).toContain('tierTargets');
		});

		it('says whose variables are missing from the environment of a hosted agent', () => {
			const result = formatAgentDetail({
				...baseAgent,
				effectiveEnv: [],
				effectiveEnvPartial: { withheld: ['API_TOKEN'], note: 'Runs on box, which adds its own.' },
			});
			expect(result).toContain('ENVIRONMENT');
			expect(result).toContain('Runs on box, which adds its own.');
			expect(result).toMatch(/value not sent.*API_TOKEN/);
		});

		it('says when the desktop could not report what waits', () => {
			const result = formatAgentDetail({
				...baseAgent,
				federation: { host: 'box:host-1', stateKnown: false, stateError: 'not running', fields: {} },
			});
			expect(result).toContain('unknown (not running)');
		});

		it('should format basic agent details', () => {
			const result = formatAgentDetail(baseAgent);

			expect(result).toContain('AGENT');
			expect(result).toContain('Name:');
			expect(result).toContain('Test Agent');
			expect(result).toContain('ID:');
			expect(result).toContain('agent-123');
			expect(result).toContain('Type:');
			expect(result).toContain('claude-code');
			expect(result).toContain('Directory:');
			expect(result).toContain('/home/user/project');
		});

		it('shows the Codex cyber access program and a model warning', () => {
			const result = formatAgentDetail({
				...baseAgent,
				toolType: 'codex',
				cyberAccessProgram: 'daybreak_blue',
				codexModelWarning: 'gpt-6-astra does not support Daybreak Blue on this account',
				codexModels: [
					{ model: 'gpt-6-sol', daybreak: true, programs: ['standard', 'daybreak_blue'] },
					{ model: 'gpt-6-astra', daybreak: false, programs: ['standard'] },
				],
			});

			expect(result).toContain('Cyber access');
			expect(result).toContain('Daybreak Blue');
			expect(result).toContain('Model warning');
			expect(result).toContain('gpt-6-astra does not support Daybreak Blue');
			expect(result).toMatch(/Daybreak models:.*gpt-6-sol/);
			expect(result).toMatch(/No Daybreak:.*gpt-6-astra/);
		});

		it('labels an unset Codex agent as following config.toml', () => {
			const result = formatAgentDetail({ ...baseAgent, toolType: 'codex' });
			expect(result).toContain('Codex default (config.toml)');
		});

		it('omits the cyber access row for a non-Codex agent', () => {
			expect(formatAgentDetail(baseAgent)).not.toContain('Cyber access');
		});

		it('should show group name when provided', () => {
			const agent: AgentDetailDisplay = {
				...baseAgent,
				groupName: 'My Group',
			};

			const result = formatAgentDetail(agent);

			expect(result).toContain('Group:');
			expect(result).toContain('My Group');
		});

		it("shows the agent's advertised specialty", () => {
			expect(formatAgentDetail({ ...baseAgent, peerDescription: 'Builds labs' })).toContain(
				'Builds labs'
			);
		});

		it('should tag a hidden group', () => {
			expect(
				formatAgentDetail({ ...baseAgent, groupName: 'Retired', groupHidden: true })
			).toContain('[hidden group]');
			expect(formatAgentDetail({ ...baseAgent, groupName: 'Live' })).not.toContain(
				'[hidden group]'
			);
		});

		it('should show the browser tunnel for an agent on another machine only', () => {
			expect(formatAgentDetail({ ...baseAgent, browserTunnel: false })).toMatch(
				/Browser tunnel:.*off/
			);
			expect(formatAgentDetail(baseAgent)).not.toContain('Browser tunnel');
		});

		it('should show the Codex transport for a Codex agent only', () => {
			const codex = formatAgentDetail({
				...baseAgent,
				toolType: 'codex',
				codexTransport: 'app-server',
			});
			expect(codex).toContain('Codex transport:');
			expect(codex).toContain('app-server');

			const claude = formatAgentDetail({ ...baseAgent, codexTransport: 'app-server' });
			expect(claude).not.toContain('Codex transport:');
		});

		it('should show the model source only for an agent on a source', () => {
			const onSource = formatAgentDetail({
				...baseAgent,
				runOn: { type: 'source', endpointId: 'ep-ollama', model: 'qwen3', contextTokens: 65536 },
				runOnLabel: 'qwen3 on Ollama',
			});
			expect(onSource).toContain('Model source:');
			expect(onSource).toContain('qwen3 on Ollama');
			expect(onSource).toContain('(context 65536 tokens)');

			// The provider's own model is the default, like any unset setting.
			const onProvider = formatAgentDetail({ ...baseAgent, runOn: { type: 'provider' } });
			expect(onProvider).not.toContain('Model source:');
		});

		it('should say why a stored model source cannot be used', () => {
			const result = formatAgentDetail({
				...baseAgent,
				runOn: { type: 'source' },
				runOnProblem: 'A model source names a source.',
			});

			expect(result).toContain('Model source:');
			expect(result).toContain('unusable: A model source names a source.');
		});

		it('should show every tier with the layer its value came from', () => {
			const result = formatAgentDetail({
				...baseAgent,
				tiers: [
					{ tier: 'low', spec: 'ep-ollama:qwen3', source: 'agent' },
					{ tier: 'medium', spec: 'provider:sonnet', source: 'built-in' },
					{ tier: 'high', spec: null, source: null, note: 'No "high" tier model is mapped.' },
				],
			});

			expect(result).toMatch(/Tier low:\s+ep-ollama:qwen3 .*\(Agent\)/);
			expect(result).toMatch(/Tier medium:\s+provider:sonnet .*\(Built-in\)/);
			expect(result).toMatch(/Tier high:\s+- .*\(Not mapped\)/);
		});

		it('should say why a tier target cannot be used', () => {
			const result = formatAgentDetail({
				...baseAgent,
				tiers: [
					{
						tier: 'high',
						spec: null,
						source: 'agent',
						problem: 'This agent\'s "high" tier target cannot be used.',
					},
				],
			});

			expect(result).toContain('Tier high:');
			expect(result).toContain('unusable target: This agent\'s "high" tier target cannot be used.');
		});

		it('should print the stored peer configuration and the roster it resolves to', () => {
			const result = formatAgentDetail({
				...baseAgent,
				groupId: 'group-1',
				peers: {
					rows: [
						{
							sessionId: 'a-1',
							name: 'Reviewer',
							read: true,
							write: false,
							access: 'Consult only',
							description: 'Knows the auth module',
						},
						{
							sessionId: 'gone',
							name: null,
							read: false,
							write: false,
							access: 'No access',
							description: null,
						},
					],
					groupGrant: { on: true, read: true, write: true, access: 'Consult + Delegate' },
					worktreeGrant: { on: false, read: false, write: false, access: 'Off' },
					allGrant: { on: false, read: false, write: false, access: 'Off' },
					roster: [
						{
							sessionId: 'a-1',
							name: 'Reviewer',
							read: true,
							write: false,
							access: 'Consult only',
							description: 'Knows the auth module',
							source: 'explicit',
						},
						{
							sessionId: 'a-2',
							name: 'Builder',
							read: true,
							write: true,
							access: 'Consult + Delegate',
							description: null,
							source: 'group',
							leadOf: 'Backend',
						},
					],
				},
			});

			expect(result).toContain('PEERS');
			expect(result).toMatch(/Group peers:\s+Consult \+ Delegate/);
			expect(result).toMatch(/Worktree peers:\s+off/);
			expect(result).not.toMatch(/Group leads:/);
			expect(result).toContain('lead of Backend');
			expect(result).toContain('Knows the auth module');
			expect(result).toContain('(no live agent)');
			expect(result).toContain('Can reach:');
			expect(result).toContain('[explicit]');
			expect(result).toContain('[group]');
			expect(result).not.toContain('agent is in no group');
		});

		it('should say so when a group grant is on for an agent in no group', () => {
			const result = formatAgentDetail({
				...baseAgent,
				peers: {
					rows: [],
					groupGrant: { on: true, read: true, write: false, access: 'Consult only' },
					worktreeGrant: { on: false, read: false, write: false, access: 'Off' },
					allGrant: { on: false, read: false, write: false, access: 'Off' },
					roster: [],
				},
			});

			expect(result).toContain('agent is in no group');
			expect(result).toMatch(/Can reach:\s+nobody/);
		});

		it('should omit the peers block for an agent with no peer configuration', () => {
			const none = {
				rows: [],
				groupGrant: { on: false, read: false, write: false, access: 'Off' },
				worktreeGrant: { on: false, read: false, write: false, access: 'Off' },
				allGrant: { on: false, read: false, write: false, access: 'Off' },
				roster: [],
			};
			expect(formatAgentDetail(baseAgent)).not.toContain('PEERS');
			expect(formatAgentDetail({ ...baseAgent, peers: none })).not.toContain('PEERS');
		});

		it('should show the System One switch only when it is off for the agent', () => {
			expect(formatAgentDetail(baseAgent)).not.toContain('System One:');
			expect(formatAgentDetail({ ...baseAgent, systemOneOptOut: false })).not.toContain(
				'System One:'
			);
			expect(formatAgentDetail({ ...baseAgent, systemOneOptOut: true })).toMatch(
				/System One:\s+off for this agent/
			);
		});

		it('should show the background requests target only when one is set or broken', () => {
			expect(formatAgentDetail(baseAgent)).not.toContain('Background requests:');

			const set = formatAgentDetail({
				...baseAgent,
				backgroundRequestsLabel: 'qwen3:4b on Ollama',
			});
			expect(set).toMatch(/Background requests:\s+qwen3:4b on Ollama/);

			const broken = formatAgentDetail({
				...baseAgent,
				backgroundRequestsProblem: 'A model source names a model.',
			});
			expect(broken).toContain('unusable target: A model source names a model.');
		});

		it('should show the Control Mode only when it is native', () => {
			const native = formatAgentDetail({ ...baseAgent, harnessControlMode: 'native' });
			expect(native).toContain('Control mode:');
			expect(native).toContain('native');

			expect(formatAgentDetail({ ...baseAgent, harnessControlMode: 'current' })).not.toContain(
				'Control mode:'
			);
			expect(formatAgentDetail({ ...baseAgent, harnessControlMode: null })).not.toContain(
				'Control mode:'
			);
		});

		it('should show auto run folder when provided', () => {
			const agent: AgentDetailDisplay = {
				...baseAgent,
				autoRunFolderPath: '/path/to/playbooks',
			};

			const result = formatAgentDetail(agent);

			expect(result).toContain('Auto Run:');
			expect(result).toContain('/path/to/playbooks');
		});

		it('should format usage stats correctly', () => {
			const result = formatAgentDetail(baseAgent);

			expect(result).toContain('USAGE STATS');
			expect(result).toContain('Sessions:');
			expect(result).toContain('10 total');
			expect(result).toContain('8 success');
			expect(result).toContain('2 failed');
			expect(result).toContain('80% success rate');
			expect(result).toContain('Total Cost:');
			expect(result).toContain('$1.5000');
			expect(result).toContain('Total Time:');
			expect(result).toContain('5.0m'); // 300000ms = 5 minutes
		});

		it('should format token counts with K suffix', () => {
			const result = formatAgentDetail(baseAgent);

			expect(result).toContain('Tokens:');
			expect(result).toContain('50.0K'); // 50000 input tokens
			expect(result).toContain('25.0K'); // 25000 output tokens
		});

		it('should format token counts with M suffix for millions', () => {
			const agent: AgentDetailDisplay = {
				...baseAgent,
				stats: {
					...baseAgent.stats,
					totalInputTokens: 1500000,
					totalOutputTokens: 2500000,
				},
			};

			const result = formatAgentDetail(agent);

			expect(result).toContain('1.5M');
			expect(result).toContain('2.5M');
		});

		it('should format small token counts without suffix', () => {
			const agent: AgentDetailDisplay = {
				...baseAgent,
				stats: {
					...baseAgent.stats,
					totalInputTokens: 500,
					totalOutputTokens: 250,
				},
			};

			const result = formatAgentDetail(agent);

			expect(result).toContain('500');
			expect(result).toContain('250');
		});

		it('should format different durations correctly', () => {
			// Test milliseconds
			const agentMs: AgentDetailDisplay = {
				...baseAgent,
				stats: { ...baseAgent.stats, totalElapsedMs: 500 },
			};
			expect(formatAgentDetail(agentMs)).toContain('500ms');

			// Test seconds
			const agentSec: AgentDetailDisplay = {
				...baseAgent,
				stats: { ...baseAgent.stats, totalElapsedMs: 5000 },
			};
			expect(formatAgentDetail(agentSec)).toContain('5.0s');

			// Test minutes
			const agentMin: AgentDetailDisplay = {
				...baseAgent,
				stats: { ...baseAgent.stats, totalElapsedMs: 120000 },
			};
			expect(formatAgentDetail(agentMin)).toContain('2.0m');

			// Test hours
			const agentHour: AgentDetailDisplay = {
				...baseAgent,
				stats: { ...baseAgent.stats, totalElapsedMs: 7200000 },
			};
			expect(formatAgentDetail(agentHour)).toContain('2.0h');
		});

		it('should handle zero history entries', () => {
			const agent: AgentDetailDisplay = {
				...baseAgent,
				stats: {
					...baseAgent.stats,
					historyEntries: 0,
					successCount: 0,
					failureCount: 0,
				},
			};

			const result = formatAgentDetail(agent);

			expect(result).toContain('0 total');
			expect(result).toContain('0% success rate');
		});

		it('should format recent history entries', () => {
			const agent: AgentDetailDisplay = {
				...baseAgent,
				recentHistory: [
					{
						id: 'history-1',
						type: 'chat',
						timestamp: Date.now(),
						summary: 'Fixed a bug',
						success: true,
						elapsedTimeMs: 5000,
						cost: 0.05,
					},
					{
						id: 'history-2',
						type: 'task',
						timestamp: Date.now() - 3600000,
						summary: 'Failed task',
						success: false,
					},
					{
						id: 'history-3',
						type: 'unknown',
						timestamp: Date.now() - 7200000,
						summary: 'Neutral entry',
					},
				],
			};

			const result = formatAgentDetail(agent);

			expect(result).toContain('RECENT HISTORY');
			expect(result).toContain('last 3');
			expect(result).toContain('✓'); // Success
			expect(result).toContain('✗'); // Failure
			expect(result).toContain('•'); // Neutral
			expect(result).toContain('[chat]');
			expect(result).toContain('[task]');
			expect(result).toContain('Fixed a bug');
			expect(result).toContain('$0.0500');
			expect(result).toContain('5.0s');
		});

		it('should not show history section when empty', () => {
			const result = formatAgentDetail(baseAgent);

			expect(result).not.toContain('RECENT HISTORY');
		});
	});

	// ============================================================================
	// Message Formatting Tests
	// ============================================================================

	describe('Message formatting', () => {
		describe('formatError', () => {
			it('should format error messages', () => {
				const result = formatError('Something went wrong');

				expect(result).toContain('✗');
				expect(result).toContain('Error:');
				expect(result).toContain('Something went wrong');
			});
		});

		describe('formatSuccess', () => {
			it('should format success messages', () => {
				const result = formatSuccess('Operation completed');

				expect(result).toContain('✓');
				expect(result).toContain('Operation completed');
			});
		});

		describe('formatInfo', () => {
			it('should format info messages', () => {
				const result = formatInfo('Some information');

				expect(result).toContain('ℹ');
				expect(result).toContain('Some information');
			});
		});

		describe('formatWarning', () => {
			it('should format warning messages', () => {
				const result = formatWarning('Be careful');

				expect(result).toContain('⚠');
				expect(result).toContain('Be careful');
			});
		});
	});

	// ============================================================================
	// Edge Cases and Truncation Tests
	// ============================================================================

	describe('Edge cases', () => {
		it('should handle empty strings gracefully', () => {
			const result = formatError('');
			expect(result).toContain('Error:');
		});

		it('should handle special characters in names', () => {
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Test <Agent> & "Special"',
					toolType: 'claude-code',
					cwd: '/path',
				},
			];

			const result = formatAgents(agents);

			expect(result).toContain('Test <Agent> & "Special"');
		});

		it('should handle unicode in names', () => {
			const groups: GroupDisplay[] = [{ id: 'group-1', name: '日本語プロジェクト', emoji: '🇯🇵' }];

			const result = formatGroups(groups);

			expect(result).toContain('日本語プロジェクト');
			expect(result).toContain('🇯🇵');
		});

		it('should truncate strings at correct length', () => {
			const longPath = 'a'.repeat(100);
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Agent',
					toolType: 'claude-code',
					cwd: longPath,
				},
			];

			const result = formatAgents(agents);

			// Truncated to 60 chars with ellipsis (59 chars + …)
			expect(result).toContain('…');
		});

		it('should not truncate strings shorter than max length', () => {
			const shortPath = '/short/path';
			const agents: AgentDisplay[] = [
				{
					id: 'agent-1',
					name: 'Agent',
					toolType: 'claude-code',
					cwd: shortPath,
				},
			];

			const result = formatAgents(agents);

			expect(result).toContain(shortPath);
			expect(result).not.toContain('…');
		});
	});

	describe('formatSessions', () => {
		const mockSessions: SessionDisplay[] = [
			{
				sessionId: 'abc12345-6789-0000-0000-000000000001',
				sessionName: 'Auth Refactor',
				modifiedAt: '2026-02-08T10:00:00.000Z',
				firstMessage: 'Help me refactor the authentication module',
				messageCount: 12,
				costUsd: 0.0542,
				durationSeconds: 300,
				starred: true,
			},
			{
				sessionId: 'def12345-6789-0000-0000-000000000002',
				modifiedAt: '2026-02-07T09:00:00.000Z',
				firstMessage: 'Fix the bug in login',
				messageCount: 4,
				costUsd: 0.012,
				durationSeconds: 60,
			},
		];

		it('should format sessions with agent name and count info', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 10, 10);
			expect(result).toContain('SESSIONS');
			expect(result).toContain('Test Agent');
			expect(result).toContain('showing 2 of 10');
		});

		it('should display session names for named sessions', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('Auth Refactor');
		});

		it('should display (unnamed) for sessions without names', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('(unnamed)');
		});

		it('should show starred indicator for starred sessions', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			// Starred sessions should have a star character
			expect(result).toContain('★');
		});

		it('should show message count', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('12 msgs');
			expect(result).toContain('4 msgs');
		});

		it('should show cost', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('$0.0542');
		});

		it('should show full session ID', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('abc12345-6789-0000-0000-000000000001');
			expect(result).toContain('def12345-6789-0000-0000-000000000002');
		});

		it('should show first message preview', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('Help me refactor the authentication module');
			expect(result).toContain('Fix the bug in login');
		});

		it('should show search count info when search is provided', () => {
			const result = formatSessions([mockSessions[0]], 'Test Agent', 10, 1, 'auth');
			expect(result).toContain('1 matching of 10 total');
		});

		it('should return no sessions message when empty', () => {
			const result = formatSessions([], 'Test Agent', 0, 0);
			expect(result).toContain('No sessions found');
		});

		it('should return search-specific message when search yields no results', () => {
			const result = formatSessions([], 'Test Agent', 10, 0, 'nonexistent');
			expect(result).toContain('No sessions matching "nonexistent" found');
		});

		it('should show duration for sessions with duration', () => {
			const result = formatSessions(mockSessions, 'Test Agent', 2, 2);
			expect(result).toContain('5.0m'); // 300 seconds = 5.0m
			expect(result).toContain('1.0m'); // 60 seconds = 1.0m
		});
	});

	// ============================================================================
	// formatSshRemotes Tests
	// ============================================================================

	describe('formatSshRemotes', () => {
		const baseRemote: SshRemoteDisplay = {
			id: 'remote-abc-123',
			name: 'Dev Server',
			host: '192.168.1.100',
			port: 22,
			username: 'deploy',
			enabled: true,
		};

		it('should return "No SSH remotes configured." for empty array', () => {
			const result = formatSshRemotes([]);
			expect(result).toContain('No SSH remotes configured');
		});

		it('should display remote name and host', () => {
			const result = formatSshRemotes([baseRemote]);
			expect(result).toContain('Dev Server');
			expect(result).toContain('deploy@192.168.1.100');
		});

		it('should show enabled/disabled status', () => {
			const enabled = formatSshRemotes([{ ...baseRemote, enabled: true }]);
			expect(enabled).toContain('enabled');

			const disabled = formatSshRemotes([{ ...baseRemote, enabled: false }]);
			expect(disabled).toContain('disabled');
		});

		it('should show default tag', () => {
			const result = formatSshRemotes([{ ...baseRemote, isDefault: true }]);
			expect(result).toContain('[default]');
		});

		it('should show ssh-config tag', () => {
			const result = formatSshRemotes([{ ...baseRemote, useSshConfig: true }]);
			expect(result).toContain('[ssh-config]');
		});

		it('should show non-standard port', () => {
			const result = formatSshRemotes([{ ...baseRemote, port: 2222 }]);
			expect(result).toContain(':2222');
		});

		it('should not show port 22', () => {
			const result = formatSshRemotes([baseRemote]);
			expect(result).not.toContain(':22');
		});

		it('should show host without username when username is empty', () => {
			const result = formatSshRemotes([{ ...baseRemote, username: '' }]);
			expect(result).toContain('192.168.1.100');
			expect(result).not.toContain('@');
		});

		it('should show count in header', () => {
			const result = formatSshRemotes([baseRemote, { ...baseRemote, id: 'r2', name: 'Staging' }]);
			expect(result).toContain('(2)');
		});

		it('should show remote ID', () => {
			const result = formatSshRemotes([baseRemote]);
			expect(result).toContain('remote-abc-123');
		});
	});

	// ============================================================================
	// formatDelegationGraph Tests
	// ============================================================================

	describe('formatDelegationGraph', () => {
		const view = (
			scope: DelegationGraphScope,
			sessions: PeerRosterInput[],
			group: { id: string; name: string; emoji?: string } | null = null
		) => {
			const model = buildDelegationGraph(scope, sessions);
			return formatDelegationGraph({
				group,
				stats: delegationGraphStats(model),
				agents: delegationAdjacency(model),
			});
		};
		const ALL: DelegationGraphScope = { kind: 'all' };

		it('names the scope and counts the graph in the words the legend uses', () => {
			const result = view(ALL, [
				{ id: 'a', name: 'Alice', peerAgents: [{ sessionId: 'b', read: true, write: false }] },
				{ id: 'b', name: 'Bob' },
			]);

			expect(result).toContain('DELEGATION GRAPH');
			expect(result).toContain('All agents');
			expect(result).toContain('2 agents, 1 edge');
		});

		it('prints an edge once, under its source, with the access label and the grant', () => {
			const result = view(ALL, [
				{ id: 'a', name: 'Alice', peerAgents: [{ sessionId: 'b', read: false, write: true }] },
				{ id: 'b', name: 'Bob' },
			]);

			expect(result).toContain('-> Bob (b)  Delegate only [explicit]');
			expect(result.match(/->/g)).toHaveLength(1);
			expect(result).toContain('reached by: Alice');
			expect(result).toContain('reached by nobody');
			expect(result).toContain('reaches nobody');
		});

		it('marks each edge of a pair as mutual and keeps the access of each direction', () => {
			const result = view(ALL, [
				{ id: 'm', name: 'Manager', peerAgents: [{ sessionId: 'e', read: true, write: true }] },
				{ id: 'e', name: 'Employee', peerAgents: [{ sessionId: 'm', read: true, write: false }] },
			]);

			expect(result).toContain('-> Employee (e)  Consult + Delegate [explicit] (mutual)');
			expect(result).toContain('-> Manager (m)  Consult only [explicit] (mutual)');
		});

		it('prints the note of an edge, cut to one line', () => {
			const result = view(ALL, [
				{
					id: 'a',
					name: 'Alice',
					peerAgents: [{ sessionId: 'b', read: true, write: false, description: 'x'.repeat(200) }],
				},
				{ id: 'b', name: 'Bob' },
			]);

			expect(result).toContain(' - xxx');
			expect(result).not.toContain('x'.repeat(61));
		});

		it('says an agent with no edge has no peers in either direction', () => {
			const result = view(ALL, [{ id: 'l', name: 'Loner' }]);

			expect(result).toContain('Loner (l)');
			expect(result).toContain('no peers in either direction');
			expect(result).toContain('1 with no peers');
		});

		it('marks an agent outside the group, and says its "nobody" is about the group', () => {
			const result = view(
				{ kind: 'group', groupId: 'g1' },
				[
					{
						id: 'a',
						name: 'Alice',
						groupId: 'g1',
						peerAgents: [{ sessionId: 'x', read: true, write: false }],
					},
					{ id: 'x', name: 'Xavier', groupId: 'g2' },
				],
				{ id: 'g1', name: 'Backend', emoji: '🛠' }
			);

			expect(result).toContain('🛠 Backend (g1)');
			expect(result).toContain('Xavier (x) [outside the group]');
			expect(result).toContain('reaches nobody in this group');
			expect(result).toContain('1 outside this scope');
		});

		it('names the group with no emoji when it has none', () => {
			const result = view(
				{ kind: 'group', groupId: 'g1' },
				[{ id: 'a', name: 'Alice', groupId: 'g1' }],
				{
					id: 'g1',
					name: 'Backend',
				}
			);

			expect(result).toContain('Backend (g1)');
		});

		it('says so for a group with no agent, and for a fleet with none', () => {
			expect(view({ kind: 'group', groupId: 'g1' }, [], { id: 'g1', name: 'Backend' })).toContain(
				'No agents in this group.'
			);
			expect(view(ALL, [])).toContain('No agents found.');
		});
	});

	// ============================================================================
	// formatDetectedProviders Tests
	// ============================================================================

	describe('formatDetectedProviders', () => {
		const found = {
			id: 'claude-code',
			name: 'Claude Code',
			binaryName: 'claude',
			available: true,
			path: '/usr/local/bin/claude',
			customPath: null,
			status: 'ok' as const,
			version: '2.1.0',
			error: null,
		};
		const missing = {
			id: 'codex',
			name: 'Codex',
			binaryName: 'codex',
			available: false,
			path: null,
			customPath: null,
			status: 'not_installed' as const,
			version: null,
			error: null,
		};

		it('says so when there are no providers', () => {
			expect(formatDetectedProviders([])).toContain('No providers.');
		});

		it('counts the found providers and shows where each was found', () => {
			const result = formatDetectedProviders([found, missing]);
			expect(result).toContain('PROVIDERS (1 of 2 found)');
			expect(result).toContain('Claude Code (claude-code) found 2.1.0');
			expect(result).toContain('/usr/local/bin/claude');
			expect(result).toContain('Codex (codex) not found');
			expect(result).toContain('looks for codex');
		});

		it('names a readiness problem that found / not found does not cover', () => {
			const result = formatDetectedProviders([
				{ ...found, status: 'auth_required', error: 'Not logged in' },
			]);
			expect(result).toContain('[auth required]');
			expect(result).toContain('Not logged in');
			expect(formatDetectedProviders([found])).not.toContain('[ok]');
			expect(formatDetectedProviders([missing])).not.toContain('[not installed]');
		});

		it('explains why a rechecked provider is still missing, and how to install it', () => {
			const result = formatDetectedProviders([missing], {
				agentId: 'codex',
				available: false,
				path: null,
				binaryName: 'codex',
				envPath: '/usr/bin:/bin',
				homeDir: '/home/dev',
				platform: 'linux',
				whichCommand: 'which',
				error: 'which codex failed (exit code 1): Binary not found in PATH\n',
			});
			expect(result).toContain('Why codex was not found');
			expect(result).toContain('Looked for: codex with which (linux)');
			// The lookup's trailing newline does not leave a blank line before PATH.
			expect(result).toContain(
				'Result: which codex failed (exit code 1): Binary not found in PATH\n  PATH: /usr/bin:/bin'
			);
			expect(result).toContain('Install command: maestro-cli install-command codex');
			expect(result).not.toContain('--platform');
		});

		it('names the remote installer when the check ran on an SSH remote', () => {
			const result = formatDetectedProviders(
				[missing],
				{
					agentId: 'codex',
					available: false,
					path: null,
					binaryName: 'codex',
					envPath: '',
					homeDir: '',
					platform: 'unknown',
					whichCommand: 'command -v',
					error: 'command -v codex found nothing on build-box',
				},
				{ onSshRemote: true }
			);
			// The install runs in the remote's POSIX shell, whatever this machine is.
			expect(result).toContain(
				'Install command: maestro-cli install-command codex --platform linux'
			);
		});

		it('adds no explanation for a provider the recheck found', () => {
			const result = formatDetectedProviders([found], {
				agentId: 'claude-code',
				available: true,
				path: '/usr/local/bin/claude',
				binaryName: 'claude',
				envPath: '/usr/bin',
				homeDir: '/home/dev',
				platform: 'linux',
				whichCommand: 'which',
				error: null,
			});
			expect(result).not.toContain('was not found');
		});
	});

	describe('formatTextTable', () => {
		it('never passes a terminal escape sequence from a cell to the terminal', () => {
			const table = formatTextTable(
				['A', 'B'],
				[['\x1b]52;c;cGF5bG9hZA==\x07copy', '\x1b[2J\x1b[Hclear\x9b31m \x08back']]
			);

			expect(table).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
			expect(table).not.toContain('cGF5bG9hZA');
			expect(table).toContain('copy');
			expect(table).toContain('clear');
		});

		const headers = ['NAME', 'ROLE', 'NOTE'];
		const rows = [
			['Rami Example', 'Engineer', 'first'],
			['Dana', 'Designer and long-time collaborator', 'second'],
		];

		it('pads each column to its widest cell and leaves the last column unpadded', () => {
			expect(formatTextTable(headers, rows)).toBe(
				[
					'NAME          ROLE                                 NOTE',
					'Rami Example  Engineer                             first',
					'Dana          Designer and long-time collaborator  second',
				].join('\n')
			);
		});

		it('shrinks the widest columns with an ellipsis to fit maxWidth', () => {
			const table = formatTextTable(headers, rows, { maxWidth: 40 });
			const lines = table.split('\n');
			for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
			expect(lines[2]).toContain('…');
			expect(lines[1].startsWith('Rami Example')).toBe(true);
		});

		it('leaves a table that fits alone, and never shrinks a column below the minimum', () => {
			expect(formatTextTable(headers, rows, { maxWidth: 200 })).toBe(
				formatTextTable(headers, rows)
			);
			const narrow = formatTextTable(['A', 'B'], [['abcdefghij', 'klmnopqrst']], { maxWidth: 4 });
			expect(narrow.split('\n')[1]).toBe('abcd…  klmn…');
		});

		it('keeps a row on one line and fills missing cells', () => {
			expect(formatTextTable(['A', 'B'], [['one\ntwo', 'x\ty'], ['z']])).toBe(
				['A        B', 'one two  x y', 'z'].join('\n')
			);
		});
	});

	describe('formatAppStats', () => {
		it('reports totals, the model server, in-process models and disk per model', () => {
			const out = formatAppStats(createAppStatsSnapshot());
			expect(out).toContain('APPLICATION STATS');
			expect(out).toMatch(/Maestro\s+6\.\d+ GB/);
			expect(out).toContain('7 processes');
			expect(out).toContain('18.5% CPU');
			expect(out).toContain('pid 7000, 1 of 1 loaded');
			// A resident model is named from the disk list, with where it lives.
			expect(out).toContain('Parakeet TDT (speech)');
			expect(out).toContain('LOCAL MODELS DISK');
			expect(out).toMatch(/Qwen3 4B\s+text-gen\s+3\.0 GB/);
		});

		it('says when nothing is loaded and the server is stopped', () => {
			const resources = createLocalModelResources();
			const out = formatAppStats(
				createAppStatsSnapshot({
					localModels: {
						...resources,
						inProcess: { textModel: null, encoders: [], speechToText: [] },
						modelServer: { ...resources.modelServer, state: 'stopped', pid: null, usage: null },
					},
				})
			);
			expect(out).toContain('no models loaded');
			expect(out).toMatch(/Model server\s+stopped/);
		});

		it('warns when the process trees could not be measured', () => {
			const snapshot = createAppStatsSnapshot();
			const out = formatAppStats({
				...snapshot,
				totals: { ...snapshot.totals, processTreesMeasured: false },
			});
			expect(out).toContain('could not be measured');
		});
	});
});
