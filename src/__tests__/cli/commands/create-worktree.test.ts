/**
 * @file create-worktree.test.ts
 * @description Tests for the create-worktree CLI command
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

// Mock maestro-client
vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	resolveTargetSessionId: vi.fn((agent?: string) => agent ?? 'resolved-parent-id'),
}));

import { createWorktree } from '../../../cli/commands/create-worktree';
import { withMaestroClient, resolveTargetSessionId } from '../../../cli/services/maestro-client';
import {
	AGENT_CREATION_CLI_TIMEOUT_MS,
	AGENT_CREATION_REPLY_MS,
} from '../../../shared/agentConstants';

interface SentCommand {
	payload: Record<string, unknown>;
	expected: string;
	timeoutMs?: number;
}

/**
 * Wire up withMaestroClient so its inner action runs against a fake client whose
 * sendCommand returns a response keyed by the expected response-type string.
 * Records every sent command for assertions.
 */
function mockClient(responses: Record<string, Record<string, unknown>>): SentCommand[] {
	const sent: SentCommand[] = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) => {
		const fakeClient = {
			sendCommand: vi.fn().mockImplementation((payload, expected, timeoutMs) => {
				sent.push({ payload, expected, timeoutMs });
				return Promise.resolve(responses[expected] ?? {});
			}),
		};
		return action(fakeClient as never);
	});
	return sent;
}

describe('create-worktree command', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'noop' });

	describe('successful creation', () => {
		it('creates a worktree agent and prints the new id', async () => {
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'wt-id-123',
				},
			});

			await createWorktree({ agent: 'parent-1', branch: 'feature/foo' });

			expect(resolveTargetSessionId).toHaveBeenCalledWith('parent-1');
			expect(sent).toHaveLength(1);
			expect(sent[0].payload).toMatchObject({
				type: 'create_worktree_session',
				parentSessionId: 'parent-1',
				branchName: 'feature/foo',
			});
			expect(spies.consoleSpy).toHaveBeenCalledWith(expect.stringContaining('wt-id-123'));
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		// A checkout plus a roster save can outlast an ordinary bridge request.
		// Giving up first reports a failure for a worktree that is then created.
		it('waits longer than the desktop does for the new worktree agent', async () => {
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'wt-id-123',
				},
			});

			await createWorktree({ agent: 'parent-1', branch: 'feature/foo' });

			expect(sent[0].timeoutMs).toBe(AGENT_CREATION_CLI_TIMEOUT_MS);
			expect(AGENT_CREATION_CLI_TIMEOUT_MS).toBeGreaterThan(AGENT_CREATION_REPLY_MS);
		});

		describe('placement', () => {
			function ok() {
				return mockClient({
					create_worktree_session_result: {
						type: 'create_worktree_session_result',
						success: true,
						sessionId: 'wt-1',
					},
				});
			}

			it('selects the new agent by default, exactly as it always has', async () => {
				const sent = ok();
				await createWorktree({ agent: 'p', branch: 'feature/foo' });
				expect(sent[0].payload.background).toBe(false);
			});

			it('leaves the Left Bar selection alone with --background', async () => {
				const sent = ok();
				await createWorktree({ agent: 'p', branch: 'feature/foo', background: true });
				expect(sent[0].payload.background).toBe(true);
				// Background placement never means "created but invisible": the id is
				// still what the caller addresses the new agent by.
				expect(spies.consoleSpy).toHaveBeenCalledWith(expect.stringContaining('wt-1'));
				expect(spies.consoleSpy).toHaveBeenCalledWith(expect.stringContaining('in the background'));
			});

			it('lets --focus win over --background', async () => {
				const sent = ok();
				await createWorktree({
					agent: 'p',
					branch: 'feature/foo',
					background: true,
					focus: true,
				});
				expect(sent[0].payload.background).toBe(false);
			});
		});

		it('forwards a trimmed baseBranch when provided', async () => {
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'id-1',
				},
			});

			await createWorktree({ agent: 'p', branch: '  feature/bar  ', baseBranch: '  rc  ' });

			expect(sent[0].payload).toMatchObject({ branchName: 'feature/bar', baseBranch: 'rc' });
		});

		it('delivers an initial message on the same connection by the new id', async () => {
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'wt-id-9',
				},
				command_result: { type: 'command_result', success: true, tabId: 'tab-1' },
			});

			await createWorktree({ agent: 'p', branch: 'feature/x', message: 'start working' });

			expect(sent).toHaveLength(2);
			expect(sent[1].payload).toMatchObject({
				type: 'send_command',
				sessionId: 'wt-id-9',
				command: 'start working',
				inputMode: 'ai',
			});
			expect(sent[1].expected).toBe('command_result');
		});

		it('carries --background through to the message, not just the creation', async () => {
			// The bug this pins: --background created the agent quietly and the
			// follow-on send_command then selected it anyway, one message later, so
			// the flag looked broken for every caller that passed a message.
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'wt-id-bg',
				},
				command_result: { type: 'command_result', success: true, tabId: 'tab-bg' },
			});

			await createWorktree({
				agent: 'p',
				branch: 'feature/quiet',
				message: 'start working',
				background: true,
			});

			expect(sent[0].payload.background).toBe(true);
			expect(sent[1].payload).toMatchObject({
				type: 'send_command',
				background: true,
			});
		});

		it('keeps the message foregrounded when the creation was', async () => {
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'wt-id-fg',
				},
				command_result: { type: 'command_result', success: true, tabId: 'tab-fg' },
			});

			await createWorktree({ agent: 'p', branch: 'feature/loud', message: 'go' });

			expect(sent[1].payload).toMatchObject({ background: false });
		});

		it('does not send a command when no message is provided', async () => {
			const sent = mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'wt-id-2',
				},
			});

			await createWorktree({ agent: 'p', branch: 'feature/y' });

			expect(sent).toHaveLength(1);
		});

		it('outputs JSON when --json is set', async () => {
			mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
					sessionId: 'json-wt',
				},
			});

			await createWorktree({ agent: 'p', branch: 'feature/z', json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(true);
			expect(parsed.agentId).toBe('json-wt');
			expect(parsed.branch).toBe('feature/z');
		});
	});

	describe('validation errors', () => {
		it('rejects a missing branch', async () => {
			await createWorktree({ agent: 'p' });

			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('--branch'));
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('rejects a missing branch in JSON mode', async () => {
			await createWorktree({ agent: 'p', json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(false);
			expect(parsed.error).toContain('--branch');
		});
	});

	describe('error handling', () => {
		it('handles server returning failure', async () => {
			mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: false,
					error: 'Parent agent not found',
				},
			});

			await createWorktree({ agent: 'ghost', branch: 'feature/q' });

			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('Parent agent not found')
			);
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('handles a success ack without a sessionId', async () => {
			mockClient({
				create_worktree_session_result: {
					type: 'create_worktree_session_result',
					success: true,
				},
			});

			await createWorktree({ agent: 'p', branch: 'feature/q' });

			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		describe('when the desktop refuses the initial message', () => {
			beforeEach(() => {
				mockClient({
					create_worktree_session_result: { success: true, sessionId: 'wt-refused' },
					command_result: { success: false, error: 'Failed to execute command: Desktop error' },
				});
			});

			it('fails and still names the agent it created', async () => {
				await createWorktree({ agent: 'p', branch: 'feature/q', message: 'go' });

				const printed = String(spies.consoleErrorSpy.mock.calls[0][0]);
				expect(printed).toContain('wt-refused');
				expect(printed).toContain('Desktop error');
				expect(spies.consoleSpy).not.toHaveBeenCalled();
				expect(spies.processExitSpy).toHaveBeenCalledWith(1);
			});

			it('reports messageDispatched false in JSON mode', async () => {
				await createWorktree({ agent: 'p', branch: 'feature/q', message: 'go', json: true });

				expect(spies.consoleSpy).toHaveBeenCalledTimes(1);
				expect(JSON.parse(spies.consoleSpy.mock.calls[0][0])).toMatchObject({
					success: false,
					agentId: 'wt-refused',
					branch: 'feature/q',
					messageDispatched: false,
				});
				expect(spies.processExitSpy).toHaveBeenCalledWith(1);
			});
		});

		it('handles connection errors in JSON mode', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('App not running'));

			await createWorktree({ agent: 'p', branch: 'feature/q', json: true });

			const parsed = spies.getJsonOutput();
			expect(parsed.success).toBe(false);
			expect(parsed.error).toBe('App not running');
		});
	});
});
