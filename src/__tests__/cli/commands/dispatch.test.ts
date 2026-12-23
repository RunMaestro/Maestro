/**
 * @file dispatch.test.ts
 * @description Tests for the `maestro-cli dispatch` command
 *
 * `dispatch` is the dedicated desktop-handoff verb. It returns addressable
 * tab/session IDs so external consumers (Maestro-Discord, Cue) can address
 * the same tab on follow-up calls.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import type * as MaestroClientModule from '../../../cli/services/maestro-client';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => {
	const actual = await importOriginal<typeof MaestroClientModule>();
	return {
		...actual,
		withMaestroClient: vi.fn(),
	};
});

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(),
	readSettingValue: vi.fn(),
}));

import { dispatch, runDispatch } from '../../../cli/commands/dispatch';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveAgentId, readSettingValue } from '../../../cli/services/storage';
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';
import { CALLER_AGENT_ID_ENV_VAR, CALLER_TAB_ID_ENV_VAR } from '../../../shared/agentDelegation';

describe('dispatch command', () => {
	// The caller identity is read from the environment, and the suite runs in
	// whatever shell launched it - inside a Maestro agent that is a real id.
	isolateAgentEnv([CALLER_AGENT_ID_ENV_VAR, CALLER_TAB_ID_ENV_VAR]);

	let consoleSpy: MockInstance;
	let processExitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
	});

	describe('--if-last-message', () => {
		it('sends the guarded message type, which a desktop without the guard rejects', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const sendCommand = vi.fn().mockResolvedValue({
				success: false,
				error: 'Nothing was sent: the tab has moved on',
				code: 'LAST_MESSAGE_CHANGED',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			const result = await runDispatch('agent-abc', 'Yes', {
				tab: 'tab-1',
				ifLastMessage: 'log-9',
			});

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'send_command_if_last_message',
					tabId: 'tab-1',
					ifLastMessageId: 'log-9',
				}),
				'command_result'
			);
			expect(result).toMatchObject({ success: false, code: 'LAST_MESSAGE_CHANGED' });
		});

		it.each([
			['no --tab', {}],
			['an empty id', { tab: 'tab-1', ifLastMessage: ' ' }],
			['--new-tab', { newTab: true }],
			['--queue', { tab: 'tab-1', queue: true }],
			['--force', { tab: 'tab-1', force: true }],
			['--shell', { tab: 'tab-1', shell: true }],
		])('rejects %s before contacting the desktop', async (_label, options) => {
			const result = await runDispatch('agent-abc', 'Yes', {
				ifLastMessage: 'log-9',
				...options,
			});

			expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('default (active tab) flow', () => {
		it('sends send_command in the background by default (no tabId) and surfaces the desktop-supplied tabId', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-active-99',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', {});

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					sessionId: 'agent-abc-123',
					command: 'Hello world',
					inputMode: 'ai',
					background: true,
				},
				'command_result'
			);

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output).toEqual({
				success: true,
				agentId: 'agent-abc-123',
				sessionId: 'tab-active-99',
				tabId: 'tab-active-99',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('reports a desktop refusal as a failure with its reason, not as success', async () => {
			// The desktop answers a refusal (target tab mid-turn, tab gone) as a
			// command_result with success: false. It used to be printed as
			// success: true, telling the caller a prompt was running when none was.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: false,
				tabId: 'tab-busy',
				error: 'Maestro declined the dispatch: the target tab is mid-turn',
				code: 'DISPATCH_REFUSED',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', { tab: 'tab-busy' });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('DISPATCH_REFUSED');
			expect(output.error).toContain('mid-turn');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('passes through the desktop code on a refusal (e.g. SESSION_NOT_FOUND)', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockResolvedValue({
						type: 'command_result',
						success: false,
						error: 'Session not found: agent-abc-123',
						code: 'SESSION_NOT_FOUND',
					}),
				};
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', {});

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output).toMatchObject({ success: false, code: 'SESSION_NOT_FOUND' });
		});

		it('returns null tab/session IDs when the desktop omits tabId (no active tab)', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', {});

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.tabId).toBeNull();
			expect(output.sessionId).toBeNull();
		});
	});

	describe('--new-tab flow', () => {
		it('sends new_ai_tab_with_prompt in the background by default and returns the freshly-created tabId', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'new_ai_tab_with_prompt',
					sessionId: 'agent-abc-123',
					prompt: 'Open a new conversation',
					// The dispatched tab is created in the background; the tabId we
					// return is how the caller follows it without stealing the view.
					background: true,
				},
				'new_ai_tab_with_prompt_result'
			);

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(true);
			expect(output.tabId).toBe('tab-fresh-42');
			expect(output.sessionId).toBe('tab-fresh-42');
		});

		it('emits NEW_TAB_NO_ID when the desktop acks --new-tab without a tabId', async () => {
			// --new-tab's contract is to surface a fresh tab id for chaining.
			// If the desktop omits it (older build / race), we must fail loudly
			// with a dedicated code rather than returning `tabId: null` from a
			// "successful" response - downstream consumers (Maestro-Discord,
			// Cue) need to distinguish this from a generic command failure.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('NEW_TAB_NO_ID');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('reports the desktop reason when --new-tab is refused, not NEW_TAB_NO_ID (#1602)', async () => {
			// sendCommand resolves on any reply, success or not. A refusal carries
			// no tab id, so it used to fall through to the NEW_TAB_NO_ID branch and
			// be reported as "the desktop acked without a tab id" - a protocol
			// fault, which is the one thing it is not.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: false,
				error: 'Agent not found: agent-abc-123',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('DISPATCH_REFUSED');
			expect(output.error).toBe('Agent not found: agent-abc-123');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('passes through queued: true from an older desktop that queued a --new-tab prompt', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
				queued: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(true);
			expect(output.tabId).toBe('tab-fresh-42');
			expect(output.queued).toBe(true);
		});

		it('rejects --new-tab combined with --force as INVALID_OPTIONS (no turn to bypass)', async () => {
			await dispatch('agent-abc', 'Hello', { newTab: true, force: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toContain('--new-tab cannot be combined with --force');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--focus (foreground opt-in)', () => {
		it('omits background from send_command when --focus is passed', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-active-99',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			// Commander sets `focus: true` when `--focus` is passed.
			await dispatch('agent-abc', 'Hello world', { focus: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					sessionId: 'agent-abc-123',
					command: 'Hello world',
					inputMode: 'ai',
				},
				'command_result'
			);
		});

		it('omits background from new_ai_tab_with_prompt when --focus is combined with --new-tab', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true, focus: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'new_ai_tab_with_prompt',
					sessionId: 'agent-abc-123',
					prompt: 'Open a new conversation',
				},
				'new_ai_tab_with_prompt_result'
			);
		});

		it('forwards tabId but omits background when --tab is combined with --focus', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-xyz',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			// The options.tab spread runs alongside the background omission; this
			// covers that distinct payload-building path (tabId present, no background).
			await dispatch('agent-abc', 'Follow up', { tab: 'tab-xyz', focus: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					sessionId: 'agent-abc-123',
					command: 'Follow up',
					inputMode: 'ai',
					tabId: 'tab-xyz',
				},
				'command_result'
			);
		});

		it('lets --focus win when both flags are passed', async () => {
			// The pair is contradictory, and a script that sends both is better
			// served by the narrower ask than by a hard failure.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-active-99',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'Hi', { background: true, focus: true });

			expect(mockSendCommand.mock.calls[0][0]).not.toHaveProperty('background');
		});
	});

	describe('--tab <tabId> flow', () => {
		it('forwards the requested tabId in send_command so the desktop targets that tab', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-xyz',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Follow up', { tab: 'tab-xyz' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					sessionId: 'agent-abc-123',
					command: 'Follow up',
					inputMode: 'ai',
					background: false,
					tabId: 'tab-xyz',
					background: true,
				},
				'command_result'
			);

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.tabId).toBe('tab-xyz');
		});

		it('falls back to the caller-supplied tabId when the desktop response omits it', async () => {
			// An older desktop build (or a shape change) may not echo tabId
			// back. The CLI should still report the tabId the caller asked for
			// so chained dispatches keep working without relying on the desktop.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Follow up', { tab: 'tab-xyz' });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.tabId).toBe('tab-xyz');
		});

		it('rejects --tab combined with --new-tab as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { newTab: true, tab: 'tab-xyz' });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toBe('--new-tab cannot be combined with --tab');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--force flag', () => {
		it('includes force=true in the payload when allowConcurrentSend is enabled', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(readSettingValue).mockReturnValue(true);
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-active',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Concurrent message', { force: true });

			expect(readSettingValue).toHaveBeenCalledWith('allowConcurrentSend');
			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					sessionId: 'agent-abc-123',
					command: 'Concurrent message',
					inputMode: 'ai',
					background: false,
					force: true,
					background: true,
				},
				'command_result'
			);
		});

		it('emits FORCE_NOT_ALLOWED when allowConcurrentSend is disabled', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(readSettingValue).mockReturnValue(false);

			await dispatch('agent-abc', 'Concurrent message', { force: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('FORCE_NOT_ALLOWED');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--queue flow', () => {
		it('sends enqueue_command with the target tab and surfaces queue position when busy', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: true,
				queuePosition: 2,
				queueLength: 2,
				itemId: 'item-9',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Second task', { queue: true, tab: 'tab-1' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'enqueue_command',
					sessionId: 'agent-abc-123',
					command: 'Second task',
					inputMode: 'ai',
					tabId: 'tab-1',
					background: true,
				},
				'enqueue_command_result'
			);

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output).toEqual({
				success: true,
				agentId: 'agent-abc-123',
				sessionId: 'tab-1',
				tabId: 'tab-1',
				queued: true,
				queuePosition: 2,
				itemId: 'item-9',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('reports queued=false (no position) when the idle target dispatched immediately', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: false,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'Run now', { queue: true, tab: 'tab-1' });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(true);
			expect(output.queued).toBe(false);
			expect(output.queuePosition).toBeUndefined();
		});

		it('treats --wait as an alias for --queue', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: true,
				queuePosition: 1,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'x', { wait: true, tab: 'tab-1' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'enqueue_command', tabId: 'tab-1' }),
				'enqueue_command_result'
			);
		});

		it('rejects --queue combined with --new-tab as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { queue: true, newTab: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toContain('--queue cannot be combined with --new-tab');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('rejects --queue combined with --force as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { queue: true, force: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toContain('--queue cannot be combined with --force');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('maps a renderer tab-not-found reply to TAB_NOT_FOUND', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: false,
				error: 'Tab not found: ghost',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'x', { queue: true, tab: 'ghost' });

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('TAB_NOT_FOUND');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('error mapping', () => {
		it('maps connection errors to MAESTRO_NOT_RUNNING', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('ECONNREFUSED'));

			await dispatch('agent-abc', 'Hello', {});

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('MAESTRO_NOT_RUNNING');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		// MaestroClient throws three distinct error strings before any WebSocket
		// activity. They must map to MAESTRO_NOT_RUNNING - not COMMAND_FAILED -
		// so downstream consumers (Maestro-Discord, Cue) can distinguish "app
		// down" from "command rejected" via the error code.
		it.each([
			['Maestro desktop app is not running'],
			['Maestro discovery file is stale (app may have crashed)'],
			['Not connected to Maestro'],
		])('maps MaestroClient error "%s" to MAESTRO_NOT_RUNNING', async (errorMessage) => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockRejectedValue(new Error(errorMessage));

			await dispatch('agent-abc', 'Hello', {});

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('MAESTRO_NOT_RUNNING');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('maps unknown-session errors to SESSION_NOT_FOUND', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('bad-session-id');
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('Unknown session ID'));

			await dispatch('bad-session-id', 'Hello', {});

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('SESSION_NOT_FOUND');
		});

		it('maps agent resolution failures to AGENT_NOT_FOUND', async () => {
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw new Error('No agent matching "bogus"');
			});

			await dispatch('bogus', 'Hello', {});

			const output = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(output.success).toBe(false);
			expect(output.code).toBe('AGENT_NOT_FOUND');
			expect(output.error).toBe('No agent matching "bogus"');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('runDispatch (programmatic API)', () => {
		// runDispatch is exported as a structured-result variant of the CLI
		// action so other code paths can invoke dispatch without spawning a
		// shell or relying on process.exit.
		it('returns a structured success result without exiting the process', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: true,
				tabId: 'tab-active-1',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			const result = await runDispatch('agent-abc', 'Hello', {});

			expect(result.success).toBe(true);
			expect(result.agentId).toBe('agent-abc-123');
			expect(result.tabId).toBe('tab-active-1');
			expect(result.sessionId).toBe('tab-active-1');
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('returns a structured failure result on validation errors without exiting', async () => {
			const result = await runDispatch('agent-abc', 'Hello', {
				newTab: true,
				tab: 'tab-xyz',
			});

			expect(result.success).toBe(false);
			expect(result.code).toBe('INVALID_OPTIONS');
			expect(processExitSpy).not.toHaveBeenCalled();
		});
	});

	describe('caller attribution', () => {
		/** Wire a client that answers every command with `response`. */
		const stubClient = (response: Record<string, unknown>) => {
			const sendCommand = vi.fn().mockResolvedValue(response);
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		};

		beforeEach(() => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		});

		it('names the calling agent and tab when run inside an agent shell', async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
			process.env[CALLER_TAB_ID_ENV_VAR] = 'caller-tab';
			const sendCommand = stubClient({ success: true });

			await runDispatch('agent-abc', 'Fix it', {});

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'send_command',
				fromSessionId: 'caller-agent',
				fromTabId: 'caller-tab',
			});
		});

		it('names the caller on the --new-tab and --queue paths too', async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
			const sendCommand = stubClient({ success: true, tabId: 'tab-new' });

			await runDispatch('agent-abc', 'Fix it', { newTab: true });
			await runDispatch('agent-abc', 'Fix it', { queue: true });

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'new_ai_tab_with_prompt',
				fromSessionId: 'caller-agent',
			});
			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromTabId');
			expect(sendCommand.mock.calls[1][0]).toMatchObject({
				type: 'enqueue_command',
				fromSessionId: 'caller-agent',
			});
		});

		it('adds nothing when no Maestro agent is calling', async () => {
			const sendCommand = stubClient({ success: true });

			await runDispatch('agent-abc', 'Fix it', {});

			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromSessionId');
			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromTabId');
		});
	});
});
