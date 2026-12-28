/**
 * Tests for process/commandRemote preload API
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock electron ipcRenderer
const mockInvoke = vi.fn();
const mockOn = vi.fn();
const mockRemoveListener = vi.fn();
const mockSend = vi.fn();

vi.mock('electron', () => ({
	ipcRenderer: {
		invoke: (...args: unknown[]) => mockInvoke(...args),
		on: (...args: unknown[]) => mockOn(...args),
		removeListener: (...args: unknown[]) => mockRemoveListener(...args),
		send: (...args: unknown[]) => mockSend(...args),
	},
}));

import { createCommandRemoteApi } from '../../../../main/preload/process/commandRemote';

describe('Process CommandRemote Preload API', () => {
	let api: ReturnType<typeof createCommandRemoteApi>;

	beforeEach(() => {
		vi.clearAllMocks();
		api = createCommandRemoteApi();
	});

	describe('onRemoteCommand', () => {
		it('keeps the host dispatch marker separate from the reply channel', () => {
			const callback = vi.fn();
			api.onRemoteCommand(callback);
			const handler = mockOn.mock.calls.find((c) => c[0] === 'remote:executeCommand')![1];
			handler(
				{},
				'worker',
				'work',
				'ai',
				'tab',
				false,
				undefined,
				true,
				undefined,
				'dispatch-id',
				'log-9',
				'reply-channel'
			);
			expect(callback).toHaveBeenCalledWith(
				'worker',
				'work',
				'ai',
				'tab',
				false,
				undefined,
				true,
				undefined,
				'reply-channel',
				'dispatch-id',
				'log-9'
			);
		});

		it('should register listener and invoke callback with all parameters including tabId, force, images, background, and mentionRouting', () => {
			const callback = vi.fn();
			let registeredHandler: (
				event: unknown,
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				force?: boolean,
				images?: string[],
				background?: boolean,
				mentionRouting?: string,
				pianolaDispatchId?: string,
				ifLastMessageId?: string,
				receiptChannel?: string
			) => void;

			mockOn.mockImplementation((channel: string, handler: typeof registeredHandler) => {
				if (channel === 'remote:executeCommand') {
					registeredHandler = handler;
				}
			});

			api.onRemoteCommand(callback);
			const images = ['data:image/png;base64,abc'];
			registeredHandler!(
				{},
				'session-123',
				'test command',
				'ai',
				'tab-7',
				true,
				images,
				true,
				'handoff',
				undefined,
				undefined,
				'receipt-channel'
			);

			expect(callback).toHaveBeenCalledWith(
				'session-123',
				'test command',
				'ai',
				'tab-7',
				true,
				images,
				true,
				'handoff',
				'receipt-channel',
				undefined,
				undefined
			);
		});

		it('forwards undefined tabId/force/images/background when the IPC sender omits them (legacy callers)', () => {
			const callback = vi.fn();
			let registeredHandler: (
				event: unknown,
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				force?: boolean,
				images?: string[],
				background?: boolean,
				mentionRouting?: string,
				pianolaDispatchId?: string,
				ifLastMessageId?: string,
				receiptChannel?: string
			) => void;

			mockOn.mockImplementation((channel: string, handler: typeof registeredHandler) => {
				if (channel === 'remote:executeCommand') {
					registeredHandler = handler;
				}
			});

			api.onRemoteCommand(callback);
			registeredHandler!({}, 'session-123', 'test command', 'ai');

			expect(callback).toHaveBeenCalledWith(
				'session-123',
				'test command',
				'ai',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined
			);
		});

		it('passes background through without coercing it', () => {
			// `background` arrives as sent: the renderer opts in on a literal
			// `true` only, so `false` and an absent field must stay distinct all
			// the way through instead of being defaulted here into a decision.
			const callback = vi.fn();
			let registeredHandler: (
				event: unknown,
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				force?: boolean,
				images?: string[],
				background?: boolean,
				mentionRouting?: string,
				pianolaDispatchId?: string,
				ifLastMessageId?: string,
				receiptChannel?: string
			) => void;

			mockOn.mockImplementation((channel: string, handler: typeof registeredHandler) => {
				if (channel === 'remote:executeCommand') {
					registeredHandler = handler;
				}
			});

			api.onRemoteCommand(callback);
			registeredHandler!(
				{},
				'session-123',
				'test command',
				'ai',
				undefined,
				undefined,
				undefined,
				false
			);

			expect(callback).toHaveBeenCalledWith(
				'session-123',
				'test command',
				'ai',
				undefined,
				undefined,
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				undefined
			);
		});
	});

	describe('onRemoteReadTabHistory', () => {
		const register = (callback: Parameters<typeof api.onRemoteReadTabHistory>[0]) => {
			let handler: ((...args: unknown[]) => void) | undefined;
			mockOn.mockImplementation((_channel: string, registered: typeof handler) => {
				handler = registered;
			});
			api.onRemoteReadTabHistory(callback);
			return handler!;
		};

		it('replies with what the callback returns', () => {
			const history = {
				agentId: 'agent-1',
				agentSessionId: null,
				messages: [],
				lastTimestamp: 5,
			};
			const callback = vi.fn(() => history);

			register(callback)({}, 'tab-1', { tail: 1 }, 'reply-channel');

			expect(callback).toHaveBeenCalledWith('tab-1', { tail: 1 });
			expect(mockSend).toHaveBeenCalledWith('reply-channel', history);
		});

		it('still replies when the callback throws, so the caller falls back at once', () => {
			const handler = register(() => {
				throw new Error('boom');
			});

			expect(() => handler({}, 'tab-1', {}, 'reply-channel')).toThrow('boom');
			expect(mockSend).toHaveBeenCalledWith('reply-channel', null);
		});
	});

	describe('sendRemoteCommandReceipt', () => {
		it('answers the receipt channel with the accept flag and reason', () => {
			api.sendRemoteCommandReceipt('receipt-channel', false, 'tab-not-found:tab-9');

			expect(mockSend).toHaveBeenCalledWith('receipt-channel', {
				accepted: false,
				reason: 'tab-not-found:tab-9',
			});
		});

		it('omits the reason on acceptance', () => {
			api.sendRemoteCommandReceipt('receipt-channel', true);

			expect(mockSend).toHaveBeenCalledWith('receipt-channel', {
				accepted: true,
				reason: undefined,
			});
		});
	});

	describe('onRemoteAgentDelegation', () => {
		it('hands the delegation notice to the callback and unsubscribes cleanly', () => {
			const callback = vi.fn();
			let registeredHandler: ((event: unknown, notice: unknown) => void) | undefined;
			mockOn.mockImplementation((_channel: string, handler: typeof registeredHandler) => {
				registeredHandler = handler;
			});

			const unsubscribe = api.onRemoteAgentDelegation(callback);
			expect(mockOn).toHaveBeenCalledWith('remote:agentDelegation', expect.any(Function));

			const notice = {
				kind: 'dispatch',
				fromSessionId: 'maestro',
				fromTabId: 'caller-tab',
				targetSessionId: 'proxmox',
				prompt: 'Take care of the advisory bug',
			};
			registeredHandler?.({}, notice);
			expect(callback).toHaveBeenCalledWith(notice);

			unsubscribe();
			expect(mockRemoveListener).toHaveBeenCalledWith('remote:agentDelegation', registeredHandler);
		});

		it('logs a throwing callback instead of letting it escape the IPC handler', () => {
			let registeredHandler: ((event: unknown, notice: unknown) => void) | undefined;
			mockOn.mockImplementation((_channel: string, handler: typeof registeredHandler) => {
				registeredHandler = handler;
			});

			api.onRemoteAgentDelegation(() => {
				throw new Error('store exploded');
			});

			expect(() => registeredHandler?.({}, {})).not.toThrow();
			expect(mockInvoke).toHaveBeenCalledWith(
				'logger:log',
				'error',
				'Error invoking remote agent delegation callback',
				'Preload',
				{ error: 'Error: store exploded' }
			);
		});
	});
});
