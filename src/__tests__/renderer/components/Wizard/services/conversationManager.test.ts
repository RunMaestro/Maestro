/**
 * Tests for conversationManager.ts (Onboarding Wizard)
 *
 * These tests verify the wizard conversation manager, particularly
 * ensuring the correct CLI args are used for thinking display support.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock window.maestro
const mockMaestro = {
	agents: {
		get: vi.fn(),
	},
	process: {
		spawn: vi.fn(),
		onData: vi.fn(() => vi.fn()),
		onExit: vi.fn(() => vi.fn()),
		onStderr: vi.fn(() => vi.fn()),
		onThinkingChunk: vi.fn(() => vi.fn()),
		onToolExecution: vi.fn(() => vi.fn()),
		kill: vi.fn(),
	},
	autorun: {
		listDocuments: vi.fn().mockResolvedValue([]),
	},
};

vi.stubGlobal('window', { maestro: mockMaestro });

// Import after mocking
import { conversationManager } from '../../../../../renderer/components/Wizard/services/conversationManager';
import { CLAUDE_WIZARD_INTERVIEW_ARGS } from '../../../../../renderer/utils/claudeWizard';

describe('conversationManager (Onboarding Wizard)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('sendMessage', () => {
		it('surfaces Codex stderr when the process exits non-zero with no stdout (#1983)', async () => {
			mockMaestro.agents.get.mockResolvedValue({
				id: 'codex',
				available: true,
				command: 'codex',
				path: '/opt/homebrew/bin/codex',
				args: [],
				batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'],
				jsonOutputArgs: ['--json'],
			});
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'codex',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const messagePromise = conversationManager.sendMessage('Hello', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			const stderrCallback = mockMaestro.process.onStderr.mock.calls[0][0];
			// Another process's stderr must not leak into this turn.
			stderrCallback('some-other-session', 'error: unrelated failure\n');
			stderrCallback(
				sessionId,
				"error: unexpected argument '--skip-git-repo-check' found\n\nUsage: codex [OPTIONS] [PROMPT]\n"
			);

			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 2);

			const result = await messagePromise;
			expect(result.success).toBe(false);
			expect(result.error).toBe("unexpected argument '--skip-git-repo-check' found");
			// stderr stays out of the stdout buffer the response parser reads.
			expect(result.rawOutput).toBe('');

			await conversationManager.endConversation();
		});

		it('unsubscribes the stderr listener when the turn ends (#1983)', async () => {
			const stderrCleanup = vi.fn();
			mockMaestro.process.onStderr.mockReturnValueOnce(stderrCleanup);
			mockMaestro.agents.get.mockResolvedValue({
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			});
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});
			const messagePromise = conversationManager.sendMessage('Hello', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			mockMaestro.process.onExit.mock.calls[0][0](sessionId, 0);
			await messagePromise;
			expect(stderrCleanup).toHaveBeenCalled();

			await conversationManager.endConversation();
		});

		it('denies the shell and file-writing tools in a Claude Code interview', async () => {
			mockMaestro.agents.get.mockResolvedValue({
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: ['--print'],
			});
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});
			const messagePromise = conversationManager.sendMessage('Hello', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			const { args } = mockMaestro.process.spawn.mock.calls[0][0];
			expect(args).toEqual(expect.arrayContaining([...CLAUDE_WIZARD_INTERVIEW_ARGS]));
			// Plan mode would park a TUI interview on a permission dialog
			expect(args).not.toContain('--permission-mode');

			mockMaestro.process.onExit.mock.calls[0][0](sessionId, 0);
			await messagePromise;
			await conversationManager.endConversation();
		});

		it('fails the send at once when the spawn is refused without throwing', async () => {
			const exitCleanup = vi.fn();
			mockMaestro.process.onExit.mockReturnValueOnce(exitCleanup);
			mockMaestro.agents.get.mockResolvedValue({
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			});
			// The main process refuses an unusable cwd this way: no throw, no exit event.
			mockMaestro.process.spawn.mockResolvedValue({ pid: -1, success: false });

			await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/missing-project',
				projectName: 'Test Project',
			});
			const onReceiving = vi.fn();
			const result = await Promise.race([
				conversationManager.sendMessage('Hello', [], { onReceiving }),
				new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 200)),
			]);

			expect(result).not.toBe('pending');
			expect(result).toMatchObject({ success: false });
			expect((result as { error?: string }).error).toContain('/test/missing-project');
			expect(onReceiving).not.toHaveBeenCalled();
			expect(exitCleanup).toHaveBeenCalled();

			await conversationManager.endConversation();
		});

		it('a refusal that lands after a newer session started leaves that session alone', async () => {
			mockMaestro.agents.get.mockResolvedValue({
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			});
			// Session A's spawn answers only when the test says so.
			let refuseA: (value: { pid: number; success: boolean }) => void = () => {};
			mockMaestro.process.spawn.mockImplementationOnce(
				() => new Promise((resolve) => (refuseA = resolve))
			);
			await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project-a',
				projectName: 'A',
			});
			const sendA = conversationManager.sendMessage('Hello', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			// The user moves on: A ends and session B starts a send of its own.
			await conversationManager.endConversation();
			const exitCleanupB = vi.fn();
			mockMaestro.process.onExit.mockReturnValueOnce(exitCleanupB);
			mockMaestro.process.spawn.mockResolvedValueOnce(undefined);
			const sessionB = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project-b',
				projectName: 'B',
			});
			const sendB = conversationManager.sendMessage('Hello', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			refuseA({ pid: -1, success: false });
			const resultA = await sendA;
			expect(resultA).toMatchObject({ success: false });
			expect((resultA as { error?: string }).error).toContain('/test/project-a');
			// B keeps its exit listener, so its own exit still settles its send.
			expect(exitCleanupB).not.toHaveBeenCalled();
			const exitCallbackB = mockMaestro.process.onExit.mock.calls.at(-1)![0];
			exitCallbackB(sessionB, 0);
			await sendB;
			expect(exitCleanupB).toHaveBeenCalled();

			await conversationManager.endConversation();
		});

		it('should use agent.path when available instead of agent.command for spawn', async () => {
			// This test verifies the fix for issue #171
			// The wizard was using agent.command ("claude") instead of agent.path ("/opt/homebrew/bin/claude")
			// which caused ENOENT errors in packaged Electron apps where PATH may not include agent locations
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude', // Generic command name
				path: '/opt/homebrew/bin/claude', // Fully resolved path from agent detection
				args: ['--print', '--verbose', '--dangerously-skip-permissions'],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const messagePromise = conversationManager.sendMessage('Hello', [], {});

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify spawn was called with the full path, not the generic command
			expect(mockMaestro.process.spawn).toHaveBeenCalled();
			const spawnCall = mockMaestro.process.spawn.mock.calls[0][0];
			expect(spawnCall.command).toBe('/opt/homebrew/bin/claude');

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should fall back to agent.command when agent.path is not available', async () => {
			// When path detection fails but agent is still available (e.g., through PATH)
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				path: undefined, // No resolved path
				args: ['--print', '--verbose', '--dangerously-skip-permissions'],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const messagePromise = conversationManager.sendMessage('Hello', [], {});

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify spawn was called with the command name as fallback
			expect(mockMaestro.process.spawn).toHaveBeenCalled();
			const spawnCall = mockMaestro.process.spawn.mock.calls[0][0];
			expect(spawnCall.command).toBe('claude');

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should include --output-format stream-json for Claude Code to enable thinking-chunk events', async () => {
			// Setup mock agent
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: ['--print', '--verbose', '--dangerously-skip-permissions'],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			// Start a conversation first
			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			expect(sessionId).toBeDefined();
			expect(sessionId).toContain('wizard-');

			// Send a message (this triggers the spawn with args)
			const messagePromise = conversationManager.sendMessage('Hello', [], {
				onThinkingChunk: vi.fn(),
			});

			// Give it a moment to start spawning
			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify spawn was called with correct args
			expect(mockMaestro.process.spawn).toHaveBeenCalled();
			const spawnCall = mockMaestro.process.spawn.mock.calls[0][0];

			// Critical: Verify --output-format stream-json is present
			// This is required for thinking-chunk events to work
			expect(spawnCall.args).toContain('--output-format');
			const outputFormatIndex = spawnCall.args.indexOf('--output-format');
			expect(spawnCall.args[outputFormatIndex + 1]).toBe('stream-json');

			// Also verify --include-partial-messages is present
			expect(spawnCall.args).toContain('--include-partial-messages');

			// Clean up - simulate exit
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;

			// End conversation
			await conversationManager.endConversation();
		});

		it('should set up onThinkingChunk listener when callback is provided', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const onThinkingChunk = vi.fn();

			const messagePromise = conversationManager.sendMessage('Hello', [], { onThinkingChunk });

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify onThinkingChunk listener was set up
			expect(mockMaestro.process.onThinkingChunk).toHaveBeenCalled();

			// Simulate receiving a thinking chunk
			const thinkingCallback = mockMaestro.process.onThinkingChunk.mock.calls[0][0];
			thinkingCallback(sessionId, 'Analyzing the codebase...');

			// Verify callback was invoked
			expect(onThinkingChunk).toHaveBeenCalledWith('Analyzing the codebase...');

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should not invoke onThinkingChunk for different session IDs', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const onThinkingChunk = vi.fn();

			const messagePromise = conversationManager.sendMessage('Hello', [], { onThinkingChunk });

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Simulate receiving a thinking chunk from a different session
			const thinkingCallback = mockMaestro.process.onThinkingChunk.mock.calls[0][0];
			thinkingCallback('different-session-id', 'This should be ignored');

			// Verify callback was NOT invoked
			expect(onThinkingChunk).not.toHaveBeenCalled();

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should not set up onThinkingChunk listener when callback is not provided', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			// Send message without onThinkingChunk callback
			const messagePromise = conversationManager.sendMessage(
				'Hello',
				[],
				{} // No onThinkingChunk
			);

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify onThinkingChunk listener was NOT set up
			expect(mockMaestro.process.onThinkingChunk).not.toHaveBeenCalled();

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should set up onToolExecution listener when callback is provided', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const onToolExecution = vi.fn();

			const messagePromise = conversationManager.sendMessage('Hello', [], { onToolExecution });

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify onToolExecution listener was set up
			expect(mockMaestro.process.onToolExecution).toHaveBeenCalled();

			// Simulate receiving a tool execution event
			const toolEvent = { toolName: 'Read', state: { status: 'running' }, timestamp: Date.now() };
			const toolCallback = mockMaestro.process.onToolExecution.mock.calls[0][0];
			toolCallback(sessionId, toolEvent);

			// Verify callback was invoked with the tool event
			expect(onToolExecution).toHaveBeenCalledWith(toolEvent);

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should not invoke onToolExecution for different session IDs', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const onToolExecution = vi.fn();

			const messagePromise = conversationManager.sendMessage('Hello', [], { onToolExecution });

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Simulate receiving a tool execution from a different session
			const toolEvent = { toolName: 'Read', state: { status: 'running' }, timestamp: Date.now() };
			const toolCallback = mockMaestro.process.onToolExecution.mock.calls[0][0];
			toolCallback('different-session-id', toolEvent);

			// Verify callback was NOT invoked
			expect(onToolExecution).not.toHaveBeenCalled();

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should not set up onToolExecution listener when callback is not provided', async () => {
			const mockAgent = {
				id: 'claude-code',
				available: true,
				command: 'claude',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			// Send message without onToolExecution callback
			const messagePromise = conversationManager.sendMessage(
				'Hello',
				[],
				{} // No onToolExecution
			);

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Verify onToolExecution listener was NOT set up
			expect(mockMaestro.process.onToolExecution).not.toHaveBeenCalled();

			// Clean up
			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			await messagePromise;
			await conversationManager.endConversation();
		});

		it('should apply Grok discovery args and extract structured replies from text deltas', async () => {
			// Pins dual-path parity with inlineWizardConversation (shared GROK_WIZARD_DISCOVERY_ARGS).
			const mockAgent = {
				id: 'grok',
				available: true,
				command: 'grok',
				args: [],
			};
			mockMaestro.agents.get.mockResolvedValue(mockAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'grok',
				directoryPath: '/test/project',
				projectName: 'Test Project',
			});

			const messagePromise = conversationManager.sendMessage('Hello', [], {});

			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(mockMaestro.process.spawn).toHaveBeenCalled();
			const spawnCall = mockMaestro.process.spawn.mock.calls[0][0];
			expect(spawnCall.args).toEqual(
				expect.arrayContaining(['--always-approve', '--max-turns', '8', '--no-subagents'])
			);
			expect(spawnCall.args).not.toEqual(expect.arrayContaining(['--permission-mode', 'plan']));

			const dataCallback = mockMaestro.process.onData.mock.calls[0][0];
			// Thought must not pollute structured JSON; only text deltas join.
			dataCallback(sessionId, '{"type":"thought","data":"planning"}\n');
			dataCallback(sessionId, '{"type":"text","data":"{\\"confidence\\":90,\\"ready\\":true,"}\n');
			dataCallback(sessionId, '{"type":"text","data":"\\"message\\":\\"Onboarding ready\\"}"}\n');
			dataCallback(
				sessionId,
				'{"type":"end","stopReason":"EndTurn","sessionId":"019f47fa-e297-7993-a1f6-adfaf940ba8c","requestId":"req-1"}\n'
			);

			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);

			const result = await messagePromise;
			expect(result.success).toBe(true);
			expect(result.response?.parseSuccess).toBe(true);
			expect(result.response?.structured?.ready).toBe(true);
			expect(result.response?.structured?.message).toContain('Onboarding ready');

			await conversationManager.endConversation();
		});
	});
	describe('additional directories (#2037)', () => {
		it('passes folders granted via Add Different Folder to the spawn as read-only grants', async () => {
			mockMaestro.agents.get.mockResolvedValue({
				id: 'claude-code',
				available: true,
				command: 'claude',
				path: '/opt/homebrew/bin/claude',
				args: ['--print'],
			});
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/new-project',
				projectName: 'New Project',
				additionalDirectories: [
					{ path: '/test/einy-Law', read: true, write: false },
					{ path: '/test/drop-box', read: false, write: true },
				],
			});

			const messagePromise = conversationManager.sendMessage('Analyze einy-Law', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			const spawnCall = mockMaestro.process.spawn.mock.calls[0][0];
			expect(spawnCall.cwd).toBe('/test/new-project');
			expect(spawnCall.sessionAdditionalDirectories).toEqual([
				{ path: '/test/einy-Law', read: true, write: false },
			]);

			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);
			await messagePromise;
			await conversationManager.endConversation();
		});

		it('sends no grants when no folder was added', async () => {
			mockMaestro.agents.get.mockResolvedValue({
				id: 'claude-code',
				available: true,
				command: 'claude',
				path: '/opt/homebrew/bin/claude',
				args: ['--print'],
			});
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/new-project',
				projectName: 'New Project',
			});

			const messagePromise = conversationManager.sendMessage('Hello', [], {});
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(
				mockMaestro.process.spawn.mock.calls[0][0].sessionAdditionalDirectories
			).toBeUndefined();

			const exitCallback = mockMaestro.process.onExit.mock.calls[0][0];
			exitCallback(sessionId, 0);
			await messagePromise;
			await conversationManager.endConversation();
		});
	});

	describe('model switch and attachments (#2346)', () => {
		const claudeAgent = {
			id: 'claude-code',
			available: true,
			command: 'claude',
			path: '/opt/homebrew/bin/claude',
			args: ['--print'],
		};

		async function runTurn(
			sessionId: string,
			send: () => Promise<unknown>,
			callIndex: number
		): Promise<Record<string, any>> {
			const messagePromise = send();
			await new Promise((resolve) => setTimeout(resolve, 10));
			const spawnCall = mockMaestro.process.spawn.mock.calls[callIndex][0];
			const exitCallback = mockMaestro.process.onExit.mock.calls[callIndex][0];
			exitCallback(sessionId, 0);
			await messagePromise;
			return spawnCall;
		}

		it('plans the next message on a model picked after the conversation started', async () => {
			mockMaestro.agents.get.mockResolvedValue(claudeAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Project',
				model: 'sonnet',
			});

			const first = await runTurn(
				sessionId,
				() => conversationManager.sendMessage('Hello', [], {}),
				0
			);
			expect(first.sessionCustomModel).toBe('sonnet');

			conversationManager.setModel('opus');
			const second = await runTurn(
				sessionId,
				() => conversationManager.sendMessage('Go on', [], {}),
				1
			);
			expect(second.sessionCustomModel).toBe('opus');

			// Undefined hands the choice back to the agent's configured model.
			conversationManager.setModel(undefined);
			const third = await runTurn(
				sessionId,
				() => conversationManager.sendMessage('And then', [], {}),
				2
			);
			expect(third.sessionCustomModel).toBeUndefined();

			await conversationManager.endConversation();
		});

		it('inlines attached text, names attached images, and sends the image bytes', async () => {
			mockMaestro.agents.get.mockResolvedValue(claudeAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Project',
			});

			const spawnCall = await runTurn(
				sessionId,
				() =>
					conversationManager.sendMessage(
						'Here is the spec',
						[
							{
								id: 'm1',
								role: 'user',
								content: 'Earlier',
								timestamp: 1,
								attachments: [{ kind: 'text', name: 'notes.md', content: '# Old notes' }],
							},
						],
						{},
						{
							attachments: [
								{ kind: 'text', name: 'spec.ts', content: 'export const x = 1;' },
								{ kind: 'image', name: 'mock.png' },
							],
							images: ['data:image/png;base64,AAAA'],
						}
					),
				0
			);

			expect(spawnCall.images).toEqual(['data:image/png;base64,AAAA']);
			// History attachments are replayed, so later turns still see them.
			expect(spawnCall.prompt).toContain(
				'User: Earlier\n\nAttached file `notes.md`:\n```md\n# Old notes\n```'
			);
			expect(spawnCall.prompt).toContain(
				'Here is the spec\n\nAttached file `spec.ts`:\n```ts\nexport const x = 1;\n```'
			);
			expect(spawnCall.prompt).toContain('Attached image `mock.png`');

			await conversationManager.endConversation();
		});

		it('sends no images field when nothing is attached', async () => {
			mockMaestro.agents.get.mockResolvedValue(claudeAgent);
			mockMaestro.process.spawn.mockResolvedValue(undefined);

			const sessionId = await conversationManager.startConversation({
				agentType: 'claude-code',
				directoryPath: '/test/project',
				projectName: 'Project',
			});

			const spawnCall = await runTurn(
				sessionId,
				() => conversationManager.sendMessage('Hello', [], {}),
				0
			);
			expect(spawnCall).not.toHaveProperty('images');

			await conversationManager.endConversation();
		});
	});
});
