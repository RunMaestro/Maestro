/**
 * Tests for src/shared/templateVariables.ts
 *
 * This file tests the template variable substitution system used for
 * Auto Run and Custom AI Commands.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
	findCueUntrustedTemplateVariables,
	cueEventCarriesUntrustedText,
	TEMPLATE_VARIABLES,
	TEMPLATE_VARIABLES_GENERAL,
	substituteTemplateVariables,
	TemplateContext,
	TemplateSessionInfo,
} from '../../shared/templateVariables';
import type { ResolvedPeer } from '../../shared/peerAgents';

// Helper to create a minimal session for testing
function createTestSession(overrides: Partial<TemplateSessionInfo> = {}): TemplateSessionInfo {
	return {
		id: 'test-session-123',
		name: 'Test Session',
		toolType: 'claude-code',
		cwd: '/Users/test/project',
		...overrides,
	};
}

// Helper to create a minimal context for testing
function createTestContext(overrides: Partial<TemplateContext> = {}): TemplateContext {
	return {
		session: createTestSession(),
		...overrides,
	};
}

describe('plugin Cue metadata trust boundary', () => {
	it('classifies substituted metadata as outside text even in lower-case command templates', () => {
		const command = 'process --payload "{{cue_plugin_metadata}}"';
		expect(findCueUntrustedTemplateVariables([command])).toEqual([
			expect.objectContaining({
				variable: 'CUE_PLUGIN_METADATA',
				contextKey: 'pluginMetadata',
				events: ['plugin.event'],
			}),
		]);
		expect(cueEventCarriesUntrustedText('plugin.event')).toBe(true);
		expect(
			findCueUntrustedTemplateVariables(['{{CUE_PLUGIN_ID}} {{CUE_PLUGIN_EVENT_ID}}'])
		).toEqual([]);
	});
});

describe('TEMPLATE_VARIABLES constant', () => {
	it('should export an array', () => {
		expect(Array.isArray(TEMPLATE_VARIABLES)).toBe(true);
	});

	it('should contain expected number of variables', () => {
		// Based on the source file, there are 27 template variables defined
		expect(TEMPLATE_VARIABLES.length).toBeGreaterThanOrEqual(20);
	});

	it('should have required fields for each entry', () => {
		TEMPLATE_VARIABLES.forEach((entry) => {
			expect(entry).toHaveProperty('variable');
			expect(entry).toHaveProperty('description');
			expect(typeof entry.variable).toBe('string');
			expect(typeof entry.description).toBe('string');
		});
	});

	it('should have all variables wrapped in double braces', () => {
		TEMPLATE_VARIABLES.forEach((entry) => {
			expect(entry.variable).toMatch(/^\{\{[A-Z_]+\}\}$/);
		});
	});

	it('should include conductor variables', () => {
		const variables = TEMPLATE_VARIABLES.map((v) => v.variable);
		expect(variables).toContain('{{CONDUCTOR_PROFILE}}');
	});

	it('should include key agent variables', () => {
		const variables = TEMPLATE_VARIABLES.map((v) => v.variable);
		expect(variables).toContain('{{AGENT_ID}}');
		expect(variables).toContain('{{AGENT_NAME}}');
		expect(variables).toContain('{{AGENT_PATH}}');
		expect(variables).toContain('{{AGENT_GROUP}}');
		expect(variables).toContain('{{AGENT_SESSION_ID}}');
		expect(variables).toContain('{{AGENT_HISTORY_PATH}}');
		expect(variables).toContain('{{AGENT_JOURNEY_PATH}}');
		expect(variables).toContain('{{COMPUTER_HISTORY_DIR}}');
		expect(variables).toContain('{{MAESTRO_RUN_PATH}}');
		expect(variables).toContain('{{TAB_ID}}');
		expect(variables).toContain('{{TAB_NAME}}');
		expect(variables).toContain('{{TOOL_TYPE}}');
	});

	it('should include key path variables', () => {
		const variables = TEMPLATE_VARIABLES.map((v) => v.variable);
		expect(variables).toContain('{{CWD}}');
	});

	it('should include date/time variables', () => {
		const variables = TEMPLATE_VARIABLES.map((v) => v.variable);
		expect(variables).toContain('{{DATE}}');
		expect(variables).toContain('{{TIME}}');
		expect(variables).toContain('{{DATETIME}}');
		expect(variables).toContain('{{TIMESTAMP}}');
	});

	it('should include git variables', () => {
		const variables = TEMPLATE_VARIABLES.map((v) => v.variable);
		expect(variables).toContain('{{GIT_BRANCH}}');
		expect(variables).toContain('{{IS_GIT_REPO}}');
	});

	it('should include deep link variables', () => {
		const variables = TEMPLATE_VARIABLES.map((v) => v.variable);
		expect(variables).toContain('{{AGENT_DEEP_LINK}}');
		expect(variables).toContain('{{TAB_DEEP_LINK}}');
		expect(variables).toContain('{{GROUP_DEEP_LINK}}');
	});

	it('should mark Auto Run-only variables with autoRunOnly flag', () => {
		const autoRunOnlyVars = TEMPLATE_VARIABLES.filter((v) => v.autoRunOnly);
		const autoRunOnlyNames = autoRunOnlyVars.map((v) => v.variable);
		expect(autoRunOnlyNames).toContain('{{AUTORUN_FOLDER}}');
		expect(autoRunOnlyNames).toContain('{{DOCUMENT_NAME}}');
		expect(autoRunOnlyNames).toContain('{{DOCUMENT_PATH}}');
		expect(autoRunOnlyNames).toContain('{{LOOP_NUMBER}}');
	});
});

describe('TEMPLATE_VARIABLES_GENERAL constant', () => {
	it('should export an array', () => {
		expect(Array.isArray(TEMPLATE_VARIABLES_GENERAL)).toBe(true);
	});

	it('should exclude Auto Run-only variables', () => {
		const variables = TEMPLATE_VARIABLES_GENERAL.map((v) => v.variable);
		expect(variables).not.toContain('{{AUTORUN_FOLDER}}');
		expect(variables).not.toContain('{{DOCUMENT_NAME}}');
		expect(variables).not.toContain('{{DOCUMENT_PATH}}');
		expect(variables).not.toContain('{{LOOP_NUMBER}}');
	});

	it('should include general variables', () => {
		const variables = TEMPLATE_VARIABLES_GENERAL.map((v) => v.variable);
		expect(variables).toContain('{{AGENT_NAME}}');
		expect(variables).toContain('{{AGENT_PATH}}');
		expect(variables).toContain('{{TAB_NAME}}');
		expect(variables).toContain('{{DATE}}');
		expect(variables).toContain('{{GIT_BRANCH}}');
	});

	it('should have fewer items than TEMPLATE_VARIABLES', () => {
		expect(TEMPLATE_VARIABLES_GENERAL.length).toBeLessThan(TEMPLATE_VARIABLES.length);
	});
});

describe('substituteTemplateVariables', () => {
	// Mock Date for consistent date/time testing
	const mockDate = new Date('2025-03-15T14:30:45.123Z');

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(mockDate);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('Conductor Variables', () => {
		it('should replace {{CONDUCTOR_PROFILE}} with conductorProfile', () => {
			const context = createTestContext({
				conductorProfile: 'Senior developer specializing in TypeScript and React',
			});
			const result = substituteTemplateVariables('Profile: {{CONDUCTOR_PROFILE}}', context);
			expect(result).toBe('Profile: Senior developer specializing in TypeScript and React');
		});

		it('should replace {{CONDUCTOR_PROFILE}} with empty string when conductorProfile is undefined', () => {
			const context = createTestContext({
				conductorProfile: undefined,
			});
			const result = substituteTemplateVariables('Profile: {{CONDUCTOR_PROFILE}}', context);
			expect(result).toBe('Profile: ');
		});
	});

	describe('Agent Variables', () => {
		it('should replace {{AGENT_ID}} with session.id', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'agent-uuid-abc-123' }),
			});
			const result = substituteTemplateVariables('ID: {{AGENT_ID}}', context);
			expect(result).toBe('ID: agent-uuid-abc-123');
		});

		it('should replace {{AGENT_NAME}} with session.name', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'Agent Alpha' }),
			});
			const result = substituteTemplateVariables('Agent: {{AGENT_NAME}}', context);
			expect(result).toBe('Agent: Agent Alpha');
		});

		it('should replace {{AGENT_GROUP}} with groupName', () => {
			const context = createTestContext({
				session: createTestSession(),
				groupName: 'Backend Team',
			});
			const result = substituteTemplateVariables('Group: {{AGENT_GROUP}}', context);
			expect(result).toBe('Group: Backend Team');
		});

		it('should replace {{AGENT_GROUP}} with empty string when groupName is undefined', () => {
			const context = createTestContext({
				session: createTestSession(),
				groupName: undefined,
			});
			const result = substituteTemplateVariables('Group: {{AGENT_GROUP}}', context);
			expect(result).toBe('Group: ');
		});

		it('should replace {{AGENT_SESSION_ID}} with agentSessionId', () => {
			const context = createTestContext({
				session: createTestSession({ agentSessionId: 'claude-session-789' }),
			});
			const result = substituteTemplateVariables('Agent: {{AGENT_SESSION_ID}}', context);
			expect(result).toBe('Agent: claude-session-789');
		});

		it('should replace {{AGENT_SESSION_ID}} with empty string when agentSessionId is undefined', () => {
			const context = createTestContext({
				session: createTestSession({ agentSessionId: undefined }),
			});
			const result = substituteTemplateVariables('Agent: {{AGENT_SESSION_ID}}', context);
			expect(result).toBe('Agent: ');
		});

		it('should replace {{TOOL_TYPE}} with session.toolType', () => {
			const context = createTestContext({
				session: createTestSession({ toolType: 'factory-droid' }),
			});
			const result = substituteTemplateVariables('Tool: {{TOOL_TYPE}}', context);
			expect(result).toBe('Tool: factory-droid');
		});

		it('should replace {{TAB_NAME}} with session.name', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'My Custom Tab' }),
			});
			const result = substituteTemplateVariables('Tab: {{TAB_NAME}}', context);
			expect(result).toBe('Tab: My Custom Tab');
		});

		it('should replace {{TAB_ID}} with the active tab id', () => {
			const context = createTestContext({ activeTabId: 'tab-abc-123' });
			const result = substituteTemplateVariables('Tab: {{TAB_ID}}', context);
			expect(result).toBe('Tab: tab-abc-123');
		});

		it('should replace {{TAB_ID}} with an empty string when there is no tab (headless spawn)', () => {
			const context = createTestContext({ activeTabId: undefined });
			const result = substituteTemplateVariables('Tab: {{TAB_ID}}', context);
			expect(result).toBe('Tab: ');
		});

		it('should have {{TAB_NAME}} and {{SESSION_NAME}} as aliases (both return session.name)', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'Aliased Name' }),
			});
			const result1 = substituteTemplateVariables('{{TAB_NAME}}', context);
			const result2 = substituteTemplateVariables('{{SESSION_NAME}}', context);
			expect(result1).toBe(result2);
			expect(result1).toBe('Aliased Name');
		});

		it('should replace {{AGENT_HISTORY_PATH}} with historyFilePath', () => {
			const context = createTestContext({
				historyFilePath: '/Users/test/.config/Maestro/history/session-123.json',
			});
			const result = substituteTemplateVariables('History: {{AGENT_HISTORY_PATH}}', context);
			expect(result).toBe('History: /Users/test/.config/Maestro/history/session-123.json');
		});

		it('should replace {{AGENT_HISTORY_PATH}} with empty string when historyFilePath is undefined', () => {
			const context = createTestContext({
				historyFilePath: undefined,
			});
			const result = substituteTemplateVariables('History: {{AGENT_HISTORY_PATH}}', context);
			expect(result).toBe('History: ');
		});

		it('should replace {{AGENT_JOURNEY_PATH}} with journeyFilePath, and with nothing when unset', () => {
			const file = '/Users/test/.config/Maestro/journey/session-123.jsonl';
			expect(
				substituteTemplateVariables(
					'Journey: {{AGENT_JOURNEY_PATH}}',
					createTestContext({ journeyFilePath: file })
				)
			).toBe(`Journey: ${file}`);
			expect(
				substituteTemplateVariables('Journey: {{AGENT_JOURNEY_PATH}}', createTestContext({}))
			).toBe('Journey: ');
		});

		it('should replace {{MAESTRO_RUN_PATH}} with maestroRunPath, and with nothing when unset', () => {
			const context = createTestContext({
				maestroRunPath: '/a/MaestroRun.app/Contents/MacOS/maestro-run',
			});
			expect(substituteTemplateVariables('[{{MAESTRO_RUN_PATH}}]', context)).toBe(
				'[/a/MaestroRun.app/Contents/MacOS/maestro-run]'
			);
			expect(substituteTemplateVariables('[{{MAESTRO_RUN_PATH}}]', createTestContext())).toBe('[]');
		});

		it('should replace {{COMPUTER_HISTORY_DIR}} with computerHistoryDir', () => {
			const context = createTestContext({ computerHistoryDir: '/data/computer-history' });
			const result = substituteTemplateVariables('Store: {{COMPUTER_HISTORY_DIR}}', context);
			expect(result).toBe('Store: /data/computer-history');
		});

		it('should render {{COMPUTER_HISTORY_DIR}} empty when not supplied (SSH agents)', () => {
			const result = substituteTemplateVariables(
				'Store: [{{COMPUTER_HISTORY_DIR}}]',
				createTestContext()
			);
			expect(result).toBe('Store: []');
		});
	});

	describe('Legacy Session Variables (backwards compatibility)', () => {
		it('should still replace {{SESSION_ID}} with session.id', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'unique-session-456' }),
			});
			const result = substituteTemplateVariables('ID: {{SESSION_ID}}', context);
			expect(result).toBe('ID: unique-session-456');
		});

		it('should still replace {{SESSION_NAME}} with session.name', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'My Custom Session' }),
			});
			const result = substituteTemplateVariables('Name: {{SESSION_NAME}}', context);
			expect(result).toBe('Name: My Custom Session');
		});
	});

	describe('Path Variables', () => {
		it('should replace {{AGENT_PATH}} with session.fullPath when available', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: '/full/path/to/project',
					projectRoot: '/project/root',
					cwd: '/current/working/dir',
				}),
			});
			const result = substituteTemplateVariables('Path: {{AGENT_PATH}}', context);
			expect(result).toBe('Path: /full/path/to/project');
		});

		it('should replace {{AGENT_PATH}} with session.projectRoot when fullPath not available', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: undefined,
					projectRoot: '/project/root',
					cwd: '/current/working/dir',
				}),
			});
			const result = substituteTemplateVariables('Path: {{AGENT_PATH}}', context);
			expect(result).toBe('Path: /project/root');
		});

		it('should replace {{AGENT_PATH}} with session.cwd as fallback', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: undefined,
					projectRoot: undefined,
					cwd: '/current/working/dir',
				}),
			});
			const result = substituteTemplateVariables('Path: {{AGENT_PATH}}', context);
			expect(result).toBe('Path: /current/working/dir');
		});

		it('should replace {{CWD}} with session.cwd', () => {
			const context = createTestContext({
				session: createTestSession({ cwd: '/Users/test/workspace' }),
			});
			const result = substituteTemplateVariables('CWD: {{CWD}}', context);
			expect(result).toBe('CWD: /Users/test/workspace');
		});

		it('should replace {{AUTORUN_FOLDER}} with autoRunFolder from context', () => {
			const context = createTestContext({
				session: createTestSession(),
				autoRunFolder: '/path/to/autorun/docs',
			});
			const result = substituteTemplateVariables('Folder: {{AUTORUN_FOLDER}}', context);
			expect(result).toBe('Folder: /path/to/autorun/docs');
		});

		it('should replace {{AUTORUN_FOLDER}} with session.autoRunFolderPath when autoRunFolder not provided', () => {
			const context = createTestContext({
				session: createTestSession({ autoRunFolderPath: '/session/autorun/path' }),
				autoRunFolder: undefined,
			});
			const result = substituteTemplateVariables('Folder: {{AUTORUN_FOLDER}}', context);
			expect(result).toBe('Folder: /session/autorun/path');
		});

		it('should fall back to derived path from session.cwd when neither autoRunFolder nor autoRunFolderPath available', () => {
			const context = createTestContext({
				session: createTestSession({ autoRunFolderPath: undefined }),
				autoRunFolder: undefined,
			});
			const result = substituteTemplateVariables('Folder: {{AUTORUN_FOLDER}}', context);
			expect(result).toBe('Folder: /Users/test/project/.maestro/playbooks');
		});

		it('should prefer fullPath over projectRoot over cwd for AUTORUN_FOLDER fallback', () => {
			const context = createTestContext({
				session: createTestSession({
					autoRunFolderPath: undefined,
					fullPath: '/full/path',
					projectRoot: '/project/root',
					cwd: '/cwd',
				}),
				autoRunFolder: undefined,
			});
			const result = substituteTemplateVariables('Folder: {{AUTORUN_FOLDER}}', context);
			expect(result).toBe('Folder: /full/path/.maestro/playbooks');
		});

		it('should replace {{WORKTREE_BASE_PATH}} with the configured worktree directory', () => {
			const context = createTestContext({
				session: createTestSession({
					worktreeConfig: { basePath: '/Users/test/Project-WorkTrees' },
				}),
			});
			const result = substituteTemplateVariables('Worktrees: {{WORKTREE_BASE_PATH}}', context);
			expect(result).toBe('Worktrees: /Users/test/Project-WorkTrees');
		});

		it('should render {{WORKTREE_BASE_PATH}} empty when no worktree directory is configured', () => {
			// Deliberately no fallback: a guessed path is exactly where an agent
			// would `git worktree add` by hand, producing a checkout the desktop
			// never registers. Empty tells the prompt to use create-worktree.
			const context = createTestContext({
				session: createTestSession({ worktreeConfig: undefined }),
			});
			const result = substituteTemplateVariables('Worktrees: {{WORKTREE_BASE_PATH}}', context);
			expect(result).toBe('Worktrees: ');
		});
	});

	describe('Peer Agents Variable', () => {
		const roster: ResolvedPeer[] = [
			{ sessionId: 'peer-1', name: 'Docs', read: true, write: true, source: 'explicit' },
		];

		it('should list {{PEER_AGENTS}} as a general variable', () => {
			expect(TEMPLATE_VARIABLES_GENERAL.map((v) => v.variable)).toContain('{{PEER_AGENTS}}');
		});

		it('should replace {{PEER_AGENTS}} with nothing when the builder passed no roster', () => {
			// What every call site other than the two system prompt builders gets:
			// no heading and no table, not a section that looks half loaded.
			const result = substituteTemplateVariables('BEFORE\n{{PEER_AGENTS}}\nAFTER', {
				session: createTestSession(),
			});
			expect(result).toBe('BEFORE\n\nAFTER');
		});

		it('should replace {{PEER_AGENTS}} with nothing when the roster is empty', () => {
			const context = createTestContext({ peerRoster: [] });
			expect(substituteTemplateVariables('{{PEER_AGENTS}}', context)).toBe('');
		});

		it('should render the roster with the peer id', () => {
			const context = createTestContext({ peerRoster: roster });
			const result = substituteTemplateVariables('{{PEER_AGENTS}}', context);
			expect(result).toContain('## Peer Agents');
			expect(result).toContain('| Docs | `peer-1` | Consult + Delegate |');
		});

		it("should write the agent's own id into the delegate command", () => {
			// The block cannot leave an {{AGENT_ID}} for the loop to expand: that key
			// is replaced before PEER_AGENTS.
			const context = createTestContext({ peerRoster: roster });
			const result = substituteTemplateVariables('{{PEER_AGENTS}}', context);
			expect(result).toContain('--notify-on-complete test-session-123');
			expect(result).not.toContain('{{');
		});

		it('should teach the same CLI command {{MAESTRO_CLI_PATH}} resolves to', () => {
			const context = createTestContext({
				peerRoster: roster,
				maestroCliPath: '/opt/maestro/maestro-cli.js',
			});
			const result = substituteTemplateVariables('{{MAESTRO_CLI_PATH}}\n{{PEER_AGENTS}}', context);
			const cli = 'node "/opt/maestro/maestro-cli.js"';
			expect(result.split('\n')[0]).toBe(cli);
			expect(result).toContain(`\`${cli} ask <agent-id> "<question>"\``);
			expect(result).toContain(`\`${cli} dispatch <agent-id> "<task>" --new-tab`);
		});

		it('should state the remaining consultation budget when the builder knows it', () => {
			const context = createTestContext({
				peerRoster: roster,
				consultBudget: { limit: 25, spent: 4 },
			});
			const result = substituteTemplateVariables('{{PEER_AGENTS}}', context);
			expect(result).toContain('- **Budget:** 21 of the 25 consults and delegations');
		});

		it('should say nothing about the budget when the builder does not know it', () => {
			const context = createTestContext({ peerRoster: roster });
			expect(substituteTemplateVariables('{{PEER_AGENTS}}', context)).not.toMatch(/budget/i);
		});

		it('should render no budget for an agent with no peers', () => {
			const context = createTestContext({ consultBudget: { limit: 25, spent: 4 } });
			expect(substituteTemplateVariables('{{PEER_AGENTS}}', context)).toBe('');
		});

		describe('in the Maestro system prompt', () => {
			// The file as shipped. A checkout on Windows may hold CRLF line endings.
			const systemPrompt = readFileSync(
				join(__dirname, '..', '..', 'prompts', 'maestro-system-prompt.md'),
				'utf8'
			).replace(/\r\n/g, '\n');

			it('should sit once, on its own line, between Additional Directories and Operating Rules', () => {
				// Both blocks are access the Conductor granted beyond the default, so
				// they are adjacent. No heading wraps the variable: the formatter emits
				// its own, and a bare heading would read as a section that failed to load.
				expect(systemPrompt).toContain(
					'\n{{ADDITIONAL_DIRECTORIES}}\n\n{{PEER_AGENTS}}\n\n## Operating Rules\n'
				);
				expect(systemPrompt.match(/\{\{PEER_AGENTS\}\}/gi)).toHaveLength(1);
			});

			it('should leave no Peer Agents section when the agent has no roster', () => {
				const result = substituteTemplateVariables(systemPrompt, createTestContext());
				expect(result).not.toContain('{{PEER_AGENTS}}');
				expect(result).not.toMatch(/^## Peer Agents$/m);
			});

			it('should render the roster ahead of Operating Rules', () => {
				const result = substituteTemplateVariables(
					systemPrompt,
					createTestContext({ peerRoster: roster })
				);
				const block = result.search(/^## Peer Agents$/m);
				expect(result.match(/^## Peer Agents$/gm)).toHaveLength(1);
				expect(block).toBeGreaterThan(
					result.indexOf('## Critical Directive: Directory Restrictions')
				);
				expect(block).toBeLessThan(result.indexOf('## Operating Rules'));
				expect(result).toContain('| Docs | `peer-1` | Consult + Delegate |');
			});
		});
	});

	describe('Legacy Project Variables (backwards compatibility)', () => {
		it('should still replace {{PROJECT_PATH}} with session.fullPath when available', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: '/full/path/to/project',
					projectRoot: '/project/root',
					cwd: '/current/working/dir',
				}),
			});
			const result = substituteTemplateVariables('Path: {{PROJECT_PATH}}', context);
			expect(result).toBe('Path: /full/path/to/project');
		});

		it('should still replace {{PROJECT_NAME}} with last path segment', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: '/Users/dev/projects/my-awesome-app',
				}),
			});
			const result = substituteTemplateVariables('Project: {{PROJECT_NAME}}', context);
			expect(result).toBe('Project: my-awesome-app');
		});
	});

	describe('Document Variables', () => {
		it('should replace {{DOCUMENT_NAME}} with documentName', () => {
			const context = createTestContext({
				documentName: 'my-playbook',
			});
			const result = substituteTemplateVariables('Doc: {{DOCUMENT_NAME}}', context);
			expect(result).toBe('Doc: my-playbook');
		});

		it('should replace {{DOCUMENT_NAME}} with empty string when documentName is undefined', () => {
			const context = createTestContext({
				documentName: undefined,
			});
			const result = substituteTemplateVariables('Doc: {{DOCUMENT_NAME}}', context);
			expect(result).toBe('Doc: ');
		});

		it('should replace {{DOCUMENT_PATH}} with documentPath', () => {
			const context = createTestContext({
				documentPath: '/Users/dev/playbooks/deploy.md',
			});
			const result = substituteTemplateVariables('Path: {{DOCUMENT_PATH}}', context);
			expect(result).toBe('Path: /Users/dev/playbooks/deploy.md');
		});

		it('should replace {{DOCUMENT_PATH}} with empty string when documentPath is undefined', () => {
			const context = createTestContext({
				documentPath: undefined,
			});
			const result = substituteTemplateVariables('Path: {{DOCUMENT_PATH}}', context);
			expect(result).toBe('Path: ');
		});

		it('should replace {{LOOP_NUMBER}} with 5-digit padded loopNumber', () => {
			const context = createTestContext({
				loopNumber: 5,
			});
			const result = substituteTemplateVariables('Loop: {{LOOP_NUMBER}}', context);
			expect(result).toBe('Loop: 00005');
		});

		it('should replace {{LOOP_NUMBER}} with "00001" when loopNumber is undefined', () => {
			const context = createTestContext({
				loopNumber: undefined,
			});
			const result = substituteTemplateVariables('Loop: {{LOOP_NUMBER}}', context);
			expect(result).toBe('Loop: 00001');
		});

		it('should replace {{LOOP_NUMBER}} with "00000" when loopNumber is 0 (falsy but valid)', () => {
			// Note: loopNumber ?? 1 means 0 would return 0, but null/undefined returns 1
			const context = createTestContext({
				loopNumber: 0,
			});
			const result = substituteTemplateVariables('Loop: {{LOOP_NUMBER}}', context);
			expect(result).toBe('Loop: 00000');
		});

		it('should replace {{LOOP_NUMBER_HUMAN}} with the unpadded loopNumber', () => {
			const context = createTestContext({
				loopNumber: 5,
			});
			const result = substituteTemplateVariables('Iteration: {{LOOP_NUMBER_HUMAN}}', context);
			expect(result).toBe('Iteration: 5');
		});

		it('should replace {{LOOP_NUMBER_HUMAN}} with "1" when loopNumber is undefined', () => {
			const context = createTestContext({
				loopNumber: undefined,
			});
			const result = substituteTemplateVariables('Iteration: {{LOOP_NUMBER_HUMAN}}', context);
			expect(result).toBe('Iteration: 1');
		});
	});

	describe('Date/Time Variables', () => {
		// Tests use mocked date: 2025-03-15T14:30:45.123Z (UTC)
		// Local time depends on timezone, so we test patterns

		it('should replace {{DATE}} with YYYY-MM-DD format', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Date: {{DATE}}', context);
			expect(result).toBe('Date: 2025-03-15');
		});

		it('should replace {{TIME}} with HH:MM:SS format', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Time: {{TIME}}', context);
			// Time depends on local timezone, so check format
			expect(result).toMatch(/^Time: \d{2}:\d{2}:\d{2}$/);
		});

		it('should replace {{DATETIME}} with combined date and time', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('DateTime: {{DATETIME}}', context);
			expect(result).toMatch(/^DateTime: 2025-03-15 \d{2}:\d{2}:\d{2}$/);
		});

		it('should replace {{TIMESTAMP}} with unix timestamp in milliseconds', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('TS: {{TIMESTAMP}}', context);
			expect(result).toBe(`TS: ${mockDate.getTime()}`);
		});

		it('should replace {{DATE_SHORT}} with MM/DD/YY format', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Date: {{DATE_SHORT}}', context);
			// mockDate is 2025-03-15 -> 03/15/25
			expect(result).toBe('Date: 03/15/25');
		});

		it('should replace {{TIME_SHORT}} with HH:MM format', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Time: {{TIME_SHORT}}', context);
			expect(result).toMatch(/^Time: \d{2}:\d{2}$/);
		});

		it('should replace {{YEAR}} with 4-digit year', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Year: {{YEAR}}', context);
			expect(result).toBe('Year: 2025');
		});

		it('should replace {{MONTH}} with zero-padded month', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Month: {{MONTH}}', context);
			expect(result).toBe('Month: 03');
		});

		it('should replace {{DAY}} with zero-padded day', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Day: {{DAY}}', context);
			expect(result).toBe('Day: 15');
		});

		it('should replace {{WEEKDAY}} with day name', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Weekday: {{WEEKDAY}}', context);
			// 2025-03-15 is a Saturday
			expect(result).toBe('Weekday: Saturday');
		});

		it('should handle single-digit month with zero padding', () => {
			// Test with January (month 0)
			vi.setSystemTime(new Date('2025-01-05T10:00:00Z'));
			const context = createTestContext();
			const result = substituteTemplateVariables('{{MONTH}}/{{DAY}}', context);
			expect(result).toBe('01/05');
		});
	});

	describe('Git Variables', () => {
		it('should replace {{GIT_BRANCH}} with gitBranch', () => {
			const context = createTestContext({
				gitBranch: 'feature/new-feature',
			});
			const result = substituteTemplateVariables('Branch: {{GIT_BRANCH}}', context);
			expect(result).toBe('Branch: feature/new-feature');
		});

		it('should replace {{GIT_BRANCH}} with empty string when gitBranch is undefined', () => {
			const context = createTestContext({
				gitBranch: undefined,
			});
			const result = substituteTemplateVariables('Branch: {{GIT_BRANCH}}', context);
			expect(result).toBe('Branch: ');
		});

		it('should replace {{IS_GIT_REPO}} with "true" when isGitRepo is true', () => {
			const context = createTestContext({
				session: createTestSession({ isGitRepo: true }),
			});
			const result = substituteTemplateVariables('Git: {{IS_GIT_REPO}}', context);
			expect(result).toBe('Git: true');
		});

		it('should replace {{IS_GIT_REPO}} with "false" when isGitRepo is false', () => {
			const context = createTestContext({
				session: createTestSession({ isGitRepo: false }),
			});
			const result = substituteTemplateVariables('Git: {{IS_GIT_REPO}}', context);
			expect(result).toBe('Git: false');
		});

		it('should replace {{IS_GIT_REPO}} with "false" when isGitRepo is undefined', () => {
			const context = createTestContext({
				session: createTestSession({ isGitRepo: undefined }),
			});
			const result = substituteTemplateVariables('Git: {{IS_GIT_REPO}}', context);
			expect(result).toBe('Git: false');
		});
	});

	describe('Context Variables', () => {
		it('should replace {{CONTEXT_USAGE}} with contextUsage value', () => {
			const context = createTestContext({
				session: createTestSession({ contextUsage: 75 }),
			});
			const result = substituteTemplateVariables('Usage: {{CONTEXT_USAGE}}%', context);
			expect(result).toBe('Usage: 75%');
		});

		it('should replace {{CONTEXT_USAGE}} with "0" when contextUsage is undefined', () => {
			const context = createTestContext({
				session: createTestSession({ contextUsage: undefined }),
			});
			const result = substituteTemplateVariables('Usage: {{CONTEXT_USAGE}}%', context);
			expect(result).toBe('Usage: 0%');
		});

		it('should handle contextUsage of 0 correctly', () => {
			const context = createTestContext({
				session: createTestSession({ contextUsage: 0 }),
			});
			const result = substituteTemplateVariables('Usage: {{CONTEXT_USAGE}}%', context);
			expect(result).toBe('Usage: 0%');
		});
	});

	describe('Deep Link Variables', () => {
		it('should replace {{AGENT_DEEP_LINK}} with session deep link URL', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'sess-abc' }),
			});
			const result = substituteTemplateVariables('Link: {{AGENT_DEEP_LINK}}', context);
			expect(result).toBe('Link: maestro://session/sess-abc');
		});

		it('should replace {{TAB_DEEP_LINK}} with session+tab deep link when activeTabId provided', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'sess-abc' }),
				activeTabId: 'tab-def',
			});
			const result = substituteTemplateVariables('Link: {{TAB_DEEP_LINK}}', context);
			expect(result).toBe('Link: maestro://session/sess-abc/tab/tab-def');
		});

		it('should replace {{TAB_DEEP_LINK}} with session-only link when no activeTabId', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'sess-abc' }),
			});
			const result = substituteTemplateVariables('Link: {{TAB_DEEP_LINK}}', context);
			expect(result).toBe('Link: maestro://session/sess-abc');
		});

		it('should replace {{GROUP_DEEP_LINK}} with group deep link when groupId provided', () => {
			const context = createTestContext({
				groupId: 'grp-789',
			});
			const result = substituteTemplateVariables('Link: {{GROUP_DEEP_LINK}}', context);
			expect(result).toBe('Link: maestro://group/grp-789');
		});

		it('should replace {{GROUP_DEEP_LINK}} with empty string when no groupId', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Link: {{GROUP_DEEP_LINK}}', context);
			expect(result).toBe('Link: ');
		});

		it('should URI-encode special characters in deep link IDs', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'id/with/slashes' }),
				activeTabId: 'tab?special',
				groupId: 'group#hash',
			});
			const agentResult = substituteTemplateVariables('{{AGENT_DEEP_LINK}}', context);
			const tabResult = substituteTemplateVariables('{{TAB_DEEP_LINK}}', context);
			const groupResult = substituteTemplateVariables('{{GROUP_DEEP_LINK}}', context);

			expect(agentResult).toContain(encodeURIComponent('id/with/slashes'));
			expect(tabResult).toContain(encodeURIComponent('tab?special'));
			expect(groupResult).toContain(encodeURIComponent('group#hash'));
		});
	});

	describe('Grok custom-command literal context', () => {
		it.each(['$&', '$$', '$`', "$'", '{{TOOL_TYPE}} {{CUE_SOURCE_OUTPUT}}'])(
			'preserves inserted context %s without replacement-string or recursive expansion',
			(literal) => {
				const context = createTestContext({
					session: createTestSession({ name: literal, toolType: 'grok', cwd: literal }),
					conductorProfile: literal,
					gitBranch: literal,
					cue: { sourceOutput: literal },
				});
				const template =
					'{{TOOL_TYPE}}|{{AGENT_NAME}}|{{CWD}}|{{CONDUCTOR_PROFILE}}|{{GIT_BRANCH}}|{{CUE_SOURCE_OUTPUT}}|{{AGENT_NAME}}';

				expect(substituteTemplateVariables(template, context)).toBe(
					['grok', literal, literal, literal, literal, literal, literal].join('|')
				);
				expect(context.session.name).toBe(literal);
				expect(context.cue?.sourceOutput).toBe(literal);
			}
		);

		it('keeps cyclic Cue outputs and ordinary placeholders literal after insertion', () => {
			const cue = {
				eventType: 'cli.trigger',
				output_FIRST: '{{CUE_FORWARDED_SECOND}} {{AGENT_ID}}',
				forwarded_SECOND: '{{CUE_OUTPUT_FIRST}}',
			};
			const context = createTestContext({
				session: createTestSession({ toolType: 'grok' }),
				cue,
			});

			expect(
				substituteTemplateVariables(
					'{{cue_output_first}}|{{CUE_FORWARDED_SECOND}}|{{AGENT_ID}}',
					context
				)
			).toBe('{{CUE_FORWARDED_SECOND}} {{AGENT_ID}}|{{CUE_OUTPUT_FIRST}}|test-session-123');
			expect(cue).toEqual({
				eventType: 'cli.trigger',
				output_FIRST: '{{CUE_FORWARDED_SECOND}} {{AGENT_ID}}',
				forwarded_SECOND: '{{CUE_OUTPUT_FIRST}}',
			});
		});

		it.each(['BUILD.+', 'BUILD[0]', '(BUILD|TEST)', 'BUILD*'])(
			'matches the entire dynamic Cue name %s literally',
			(name) => {
				const cue = { eventType: 'cli.trigger', [`output_${name}`]: 'literal $& {{TOOL_TYPE}}' };
				const context = createTestContext({
					session: createTestSession({ toolType: 'grok' }),
					cue,
				});
				expect(
					substituteTemplateVariables(
						`{{cue_output_${name.toLowerCase()}}}|{{CUE_OUTPUT_BUILD}}|{{CUE_OUTPUT_BUILD0}}|{{CUE_OUTPUT_TEST}}`,
						context
					)
				).toBe(
					'literal $& {{TOOL_TYPE}}|{{CUE_OUTPUT_BUILD}}|{{CUE_OUTPUT_BUILD0}}|{{CUE_OUTPUT_TEST}}'
				);
			}
		);
	});

	describe('Case Insensitivity', () => {
		it('should handle lowercase variables', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'test-id' }),
			});
			const result = substituteTemplateVariables('ID: {{session_id}}', context);
			expect(result).toBe('ID: test-id');
		});

		it('should handle uppercase variables', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'test-id' }),
			});
			const result = substituteTemplateVariables('ID: {{SESSION_ID}}', context);
			expect(result).toBe('ID: test-id');
		});

		it('should handle mixed case variables', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'test-id' }),
			});
			const result = substituteTemplateVariables('ID: {{Session_Id}}', context);
			expect(result).toBe('ID: test-id');
		});

		it('should handle mixed case in same template', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'test-id', name: 'Test' }),
			});
			const result = substituteTemplateVariables(
				'{{session_id}} - {{SESSION_NAME}} - {{Tool_Type}}',
				context
			);
			expect(result).toBe('test-id - Test - claude-code');
		});

		it('should handle all lowercase date variables', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('{{date}} {{year}}', context);
			expect(result).toBe('2025-03-15 2025');
		});
	});

	describe('Edge Cases', () => {
		it('should return empty string for empty template', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('', context);
			expect(result).toBe('');
		});

		it('should return template unchanged when no variables present', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Hello, World!', context);
			expect(result).toBe('Hello, World!');
		});

		it('should leave unknown variables unchanged', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('Unknown: {{UNKNOWN_VAR}}', context);
			expect(result).toBe('Unknown: {{UNKNOWN_VAR}}');
		});

		it('should handle multiple occurrences of same variable', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'MySession' }),
			});
			const result = substituteTemplateVariables(
				'{{SESSION_NAME}} is called {{SESSION_NAME}}',
				context
			);
			expect(result).toBe('MySession is called MySession');
		});

		it('should handle multiple different variables in one template', () => {
			const context = createTestContext({
				session: createTestSession({
					id: 'sess-1',
					name: 'Production',
					toolType: 'claude-code',
				}),
				gitBranch: 'main',
			});
			const result = substituteTemplateVariables(
				'Session {{SESSION_ID}} ({{SESSION_NAME}}) using {{TOOL_TYPE}} on branch {{GIT_BRANCH}}',
				context
			);
			expect(result).toBe('Session sess-1 (Production) using claude-code on branch main');
		});

		it('should handle variables with special characters in surrounding text', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'Test' }),
			});
			const result = substituteTemplateVariables(
				'**{{SESSION_NAME}}** - `{{TOOL_TYPE}}`\n# {{SESSION_NAME}}',
				context
			);
			expect(result).toBe('**Test** - `claude-code`\n# Test');
		});

		it('should handle template with only variables', () => {
			const context = createTestContext({
				session: createTestSession({ id: 'abc', name: 'def' }),
			});
			const result = substituteTemplateVariables('{{SESSION_ID}}{{SESSION_NAME}}', context);
			expect(result).toBe('abcdef');
		});

		it('should handle single curly braces without replacing', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('{SESSION_ID} {not a var}', context);
			expect(result).toBe('{SESSION_ID} {not a var}');
		});

		it('should handle nested-looking braces without replacing', () => {
			const context = createTestContext();
			const result = substituteTemplateVariables('{{{SESSION_ID}}}', context);
			// The regex matches {{SESSION_ID}} inside {}, so should become {<value>}
			expect(result).toMatch(/^\{test-session-123\}$/);
		});

		it('should handle path with trailing slash for PROJECT_NAME', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: '/path/to/project/',
				}),
			});
			const result = substituteTemplateVariables('Name: {{PROJECT_NAME}}', context);
			// split(/[/\\]/).filter(Boolean).pop() correctly handles trailing slashes
			expect(result).toBe('Name: project');
		});

		it('should handle Windows-style paths', () => {
			const context = createTestContext({
				session: createTestSession({
					fullPath: 'C:\\Users\\dev\\project',
					cwd: 'C:\\Users\\dev\\project',
				}),
			});
			// Windows paths now split on both / and \ to extract the last segment
			const result = substituteTemplateVariables('{{PROJECT_NAME}}', context);
			expect(result).toBe('project');
		});

		it('should handle very long templates efficiently', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'Test' }),
			});
			const longTemplate = 'Start ' + '{{SESSION_NAME}} '.repeat(100) + 'End';
			const result = substituteTemplateVariables(longTemplate, context);
			expect(result).toContain('Test');
			expect(result.startsWith('Start')).toBe(true);
			expect(result.endsWith('End')).toBe(true);
		});

		it('should hand each resolved value to renderValue, in order, with its span', () => {
			const context = createTestContext({
				session: createTestSession({ name: 'Test' }),
			});
			const calls: Array<[string, string, { start: number; end: number }]> = [];
			const result = substituteTemplateVariables(
				'a {{session_name}} {{UNKNOWN}} {{TOOL_TYPE}}',
				context,
				{
					renderValue: (value, name, span) => {
						calls.push([value, name, span]);
						return `<${name}>`;
					},
				}
			);
			// Unknown placeholders never reach the renderer and stay literal.
			expect(result).toBe('a <SESSION_NAME> {{UNKNOWN}} <TOOL_TYPE>');
			expect(calls).toEqual([
				['Test', 'SESSION_NAME', { start: 2, end: 18 }],
				['claude-code', 'TOOL_TYPE', { start: 31, end: 44 }],
			]);
		});
	});

	describe('Cue Variables', () => {
		it('should replace file change type variable', () => {
			const context = createTestContext({
				cue: {
					eventType: 'file.changed',
					fileChangeType: 'add',
				},
			});
			const result = substituteTemplateVariables('Type: {{CUE_FILE_CHANGE_TYPE}}', context);
			expect(result).toBe('Type: add');
		});

		it('should replace agent.completed source metadata variables', () => {
			const context = createTestContext({
				cue: {
					eventType: 'agent.completed',
					sourceSession: 'builder',
					sourceOutput: 'Build succeeded',
					sourceStatus: 'completed',
					sourceExitCode: '0',
					sourceDuration: '15000',
					sourceTriggeredBy: 'lint-on-save',
				},
			});
			const result = substituteTemplateVariables(
				'{{CUE_SOURCE_STATUS}} exit={{CUE_SOURCE_EXIT_CODE}} dur={{CUE_SOURCE_DURATION}} by={{CUE_SOURCE_TRIGGERED_BY}}',
				context
			);
			expect(result).toBe('completed exit=0 dur=15000 by=lint-on-save');
		});

		it('should replace {{CUE_SOURCE_AGENT_ID}} when sourceAgentId is set', () => {
			const context = createTestContext({
				cue: {
					sourceAgentId: 'agent-abc-123',
				},
			});
			const result = substituteTemplateVariables('Target: {{CUE_SOURCE_AGENT_ID}}', context);
			expect(result).toBe('Target: agent-abc-123');
		});

		it('should replace {{CUE_SOURCE_AGENT_ID}} with empty string when not set', () => {
			const context = createTestContext({ cue: {} });
			const result = substituteTemplateVariables('Target: {{CUE_SOURCE_AGENT_ID}}', context);
			expect(result).toBe('Target: ');
		});

		it('should default missing cue variables to empty string', () => {
			const context = createTestContext({ cue: {} });
			const result = substituteTemplateVariables(
				'[{{CUE_FILE_CHANGE_TYPE}}][{{CUE_SOURCE_STATUS}}][{{CUE_SOURCE_EXIT_CODE}}][{{CUE_SOURCE_DURATION}}][{{CUE_SOURCE_TRIGGERED_BY}}]',
				context
			);
			expect(result).toBe('[][][][][]');
		});
	});

	describe('Real-world Template Examples', () => {
		it('should substitute an Auto Run prompt template', () => {
			const context = createTestContext({
				session: createTestSession({
					id: 'maestro-123',
					name: 'Backend Dev',
					toolType: 'claude-code',
					cwd: '/Users/dev/myproject',
					fullPath: '/Users/dev/myproject',
				}),
				gitBranch: 'feature/api-v2',
				loopNumber: 3,
				documentName: 'refactoring',
				documentPath: '/Users/dev/playbooks/refactoring.md',
			});

			const template = `# Context

Your name is **{{AGENT_NAME}}**, a Maestro-managed AI agent.

- **Agent Path:** {{AGENT_PATH}}
- **Git Branch:** {{GIT_BRANCH}}
- **Loop Iteration:** {{LOOP_NUMBER}}
- **Date:** {{DATE}}

## Task
Please complete the tasks in {{DOCUMENT_NAME}}.`;

			const result = substituteTemplateVariables(template, context);

			expect(result).toContain('Your name is **Backend Dev**');
			expect(result).toContain('**Agent Path:** /Users/dev/myproject');
			expect(result).toContain('**Git Branch:** feature/api-v2');
			expect(result).toContain('**Loop Iteration:** 00003');
			expect(result).toContain('**Date:** 2025-03-15');
			expect(result).toContain('tasks in refactoring');
		});

		it('should substitute a commit message template', () => {
			const context = createTestContext({
				session: createTestSession({
					name: 'Reviewer',
					toolType: 'claude-code',
				}),
				gitBranch: 'main',
			});

			const template = '[{{TOOL_TYPE}}] Auto-commit by {{SESSION_NAME}} on {{DATE}}';
			const result = substituteTemplateVariables(template, context);

			expect(result).toBe('[claude-code] Auto-commit by Reviewer on 2025-03-15');
		});

		it('should substitute a log file template', () => {
			const context = createTestContext({
				session: createTestSession({
					id: 'session-456',
					name: 'Logger',
				}),
				loopNumber: 7,
			});

			const template = 'LOG_{{SESSION_NAME}}_{{DATE}}_loop{{LOOP_NUMBER}}.md';
			const result = substituteTemplateVariables(template, context);

			expect(result).toBe('LOG_Logger_2025-03-15_loop00007.md');
		});
	});
});
