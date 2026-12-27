/**
 * Tests for data listener.
 * Handles process output data including group chat buffering and web broadcasting.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setupDataListener } from '../data-listener';
import { groupChatEmitters } from '../../ipc/handlers/groupChat';
import { MODERATOR_LIVE_OUTPUT_NAME } from '../../../shared/group-chat-types';
import { REGEX_MODERATOR_SESSION } from '../../constants';
import { parseParticipantSessionId } from '../../group-chat/session-parser';
import type { ProcessManager } from '../../process-manager';
import type { SafeSendFn } from '../../utils/safe-send';
import type { ProcessListenerDependencies } from '../types';

describe('Data Listener', () => {
	let mockProcessManager: ProcessManager;
	let mockSafeSend: SafeSendFn;
	let mockGetWebServer: ProcessListenerDependencies['getWebServer'];
	let mockWebServer: { broadcastToSessionClients: ReturnType<typeof vi.fn> };
	let mockOutputBuffer: ProcessListenerDependencies['outputBuffer'];
	let mockOutputParser: ProcessListenerDependencies['outputParser'];
	let mockDebugLog: ProcessListenerDependencies['debugLog'];
	let mockPatterns: ProcessListenerDependencies['patterns'];
	let eventHandlers: Map<string, (...args: unknown[]) => void>;

	beforeEach(() => {
		vi.clearAllMocks();
		eventHandlers = new Map();

		mockSafeSend = vi.fn();
		mockWebServer = {
			broadcastToSessionClients: vi.fn(),
		};
		mockGetWebServer = vi.fn().mockReturnValue(mockWebServer);
		mockOutputBuffer = {
			appendToGroupChatBuffer: vi.fn().mockReturnValue(100),
			getGroupChatBufferedOutput: vi.fn().mockReturnValue('test output'),
			clearGroupChatBuffer: vi.fn(),
		};
		mockOutputParser = {
			extractTextFromStreamJson: vi.fn().mockReturnValue('parsed response'),
			parseParticipantSessionId: vi.fn().mockReturnValue(null),
		};
		mockDebugLog = vi.fn();
		mockPatterns = {
			REGEX_MODERATOR_SESSION: /^group-chat-(.+)-moderator-/,
			REGEX_MODERATOR_SESSION_TIMESTAMP: /^group-chat-(.+)-moderator-\d+$/,
			REGEX_AI_SUFFIX: /-ai-.+$/,
			REGEX_AI_TAB_ID: /-ai-(.+?)(?:-fp-\d+)?$/,
			REGEX_BATCH_SESSION: /-batch-\d+$/,
			REGEX_SYNOPSIS_SESSION: /-synopsis-\d+$/,
		};

		mockProcessManager = {
			on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
				eventHandlers.set(event, handler);
			}),
		} as unknown as ProcessManager;
	});

	const setupListener = () => {
		setupDataListener(mockProcessManager, {
			safeSend: mockSafeSend,
			getWebServer: mockGetWebServer,
			outputBuffer: mockOutputBuffer,
			outputParser: mockOutputParser,
			debugLog: mockDebugLog,
			patterns: mockPatterns,
		});
	};

	describe('Event Registration', () => {
		it('should register the data event listener', () => {
			setupListener();
			expect(mockProcessManager.on).toHaveBeenCalledWith('data', expect.any(Function));
		});
	});

	describe('Regular Process Data', () => {
		it('should forward data to renderer for non-group-chat sessions', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('regular-session-123', 'test output');
			// process:data is coalesced (~16ms); flush via the exit boundary.
			eventHandlers.get('exit')?.('regular-session-123');

			expect(mockSafeSend).toHaveBeenCalledWith(
				'process:data',
				'regular-session-123',
				'test output'
			);
		});

		it('should broadcast to web clients for AI sessions with UUID tab IDs', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.(
				'51cee651-6629-4de8-abdd-1c1540555f2d-ai-73aaeb23-6673-45a4-8fdf-c769802f79bb',
				'test output'
			);

			expect(mockWebServer.broadcastToSessionClients).toHaveBeenCalledWith(
				'51cee651-6629-4de8-abdd-1c1540555f2d',
				expect.objectContaining({
					type: 'session_output',
					sessionId: '51cee651-6629-4de8-abdd-1c1540555f2d',
					tabId: '73aaeb23-6673-45a4-8fdf-c769802f79bb',
					data: 'test output',
					source: 'ai',
				})
			);
		});

		it('should extract base session ID correctly from UUID format', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.(
				'a053b4b3-95af-46cc-aaa4-3d37785038be-ai-66fc905c-3062-4192-9a84-d239af5fc826',
				'test output'
			);

			expect(mockWebServer.broadcastToSessionClients).toHaveBeenCalledWith(
				'a053b4b3-95af-46cc-aaa4-3d37785038be',
				expect.objectContaining({
					sessionId: 'a053b4b3-95af-46cc-aaa4-3d37785038be',
					tabId: '66fc905c-3062-4192-9a84-d239af5fc826',
				})
			);
		});
	});

	describe('Moderator Output Buffering', () => {
		it('should buffer moderator output instead of forwarding', () => {
			setupListener();
			const handler = eventHandlers.get('data');
			const sessionId = 'group-chat-test-chat-123-moderator-abc123';

			handler?.(sessionId, 'moderator output');

			expect(mockOutputBuffer.appendToGroupChatBuffer).toHaveBeenCalledWith(
				sessionId,
				'moderator output'
			);
			expect(mockSafeSend).not.toHaveBeenCalled();
		});

		it('should extract group chat ID from moderator session', () => {
			setupListener();
			const handler = eventHandlers.get('data');
			const sessionId = 'group-chat-my-chat-id-moderator-12345';

			handler?.(sessionId, 'test');

			expect(mockDebugLog).toHaveBeenCalledWith(
				'GroupChat:Debug',
				expect.stringContaining('my-chat-id')
			);
		});

		it('should warn when buffer size exceeds limit', () => {
			mockOutputBuffer.appendToGroupChatBuffer = vi.fn().mockReturnValue(15 * 1024 * 1024); // 15MB
			setupListener();
			const handler = eventHandlers.get('data');
			const sessionId = 'group-chat-test-chat-123-moderator-abc123';

			handler?.(sessionId, 'large output');

			expect(mockDebugLog).toHaveBeenCalledWith(
				'GroupChat:Debug',
				expect.stringContaining('WARNING: Buffer size')
			);
		});
	});

	describe('Participant Output Buffering', () => {
		beforeEach(() => {
			mockOutputParser.parseParticipantSessionId = vi.fn().mockReturnValue({
				groupChatId: 'test-chat-123',
				participantName: 'TestAgent',
			});
		});

		it('should buffer participant output instead of forwarding', () => {
			setupListener();
			const handler = eventHandlers.get('data');
			const sessionId = 'group-chat-test-chat-123-participant-TestAgent-abc123';

			handler?.(sessionId, 'participant output');

			expect(mockOutputBuffer.appendToGroupChatBuffer).toHaveBeenCalledWith(
				sessionId,
				'participant output'
			);
			expect(mockSafeSend).not.toHaveBeenCalled();
		});

		it('should warn when participant buffer size exceeds limit', () => {
			mockOutputBuffer.appendToGroupChatBuffer = vi.fn().mockReturnValue(15 * 1024 * 1024); // 15MB
			setupListener();
			const handler = eventHandlers.get('data');
			const sessionId = 'group-chat-test-chat-123-participant-TestAgent-abc123';

			handler?.(sessionId, 'large output');

			expect(mockDebugLog).toHaveBeenCalledWith(
				'GroupChat:Debug',
				expect.stringContaining('WARNING: Buffer size')
			);
		});
	});

	describe('Group Chat Live Output (peek)', () => {
		const CHAT_ID = '550e8400-e29b-41d4-a716-446655440000';
		const originalEmit = groupChatEmitters.emitParticipantLiveOutput;
		const emitLiveOutput = vi.fn<NonNullable<typeof groupChatEmitters.emitParticipantLiveOutput>>();

		beforeEach(() => {
			groupChatEmitters.emitParticipantLiveOutput = emitLiveOutput;
			// The real pattern and parser: which session maps to which buffer is the point.
			mockPatterns.REGEX_MODERATOR_SESSION = REGEX_MODERATOR_SESSION;
			mockOutputParser.parseParticipantSessionId = vi.fn(parseParticipantSessionId);
			setupListener();
		});

		afterEach(() => {
			groupChatEmitters.emitParticipantLiveOutput = originalEmit;
		});

		it.each([
			['routing', `group-chat-${CHAT_ID}-moderator-1702934567890`],
			['synthesis', `group-chat-${CHAT_ID}-moderator-synthesis-1702934567890`],
		])('streams moderator %s output under the reserved name', (_turn, sessionId) => {
			eventHandlers.get('raw-stdout')?.(sessionId, 'chunk');

			expect(emitLiveOutput).toHaveBeenCalledTimes(1);
			expect(emitLiveOutput).toHaveBeenCalledWith(CHAT_ID, MODERATOR_LIVE_OUTPUT_NAME, 'chunk');
		});

		it('keeps a participant named "Moderator" apart from the moderator', () => {
			eventHandlers.get('raw-stdout')?.(
				`group-chat-${CHAT_ID}-participant-Moderator-1702934567890`,
				'chunk'
			);

			expect(emitLiveOutput).toHaveBeenCalledTimes(1);
			expect(emitLiveOutput).toHaveBeenCalledWith(CHAT_ID, 'Moderator', 'chunk');
			expect(MODERATOR_LIVE_OUTPUT_NAME).not.toBe('Moderator');
		});

		it('ignores sessions outside a group chat', () => {
			eventHandlers.get('raw-stdout')?.('regular-session-123', 'chunk');

			expect(emitLiveOutput).not.toHaveBeenCalled();
		});
	});

	describe('Group Chat Cross-Domain Containment', () => {
		// Regression: if a sessionId starts with GROUP_CHAT_PREFIX but does NOT
		// match any recognized moderator/participant shape (e.g. malformed ID,
		// unknown variant, or a regex tightening rejecting a legacy format),
		// the data MUST be dropped, NOT forwarded to the regular process:data
		// channel or the web broadcast path. Otherwise group-chat transcript
		// bytes leak into the renderer/web-client stream - the suspected root
		// cause of "group chat bled into cue pipeline output".
		it('drops unrecognized group-chat session data instead of forwarding', () => {
			// Moderator regex won't match (no "-moderator-" anywhere).
			// parseParticipantSessionId mock returns null for anything below.
			mockOutputParser.parseParticipantSessionId = vi.fn().mockReturnValue(null);
			setupListener();
			const handler = eventHandlers.get('data');

			// Shape starts with group-chat- but matches neither moderator nor
			// the participant parser (mocked to null).
			handler?.('group-chat-something-weird-shape', 'secret transcript bytes');

			expect(mockSafeSend).not.toHaveBeenCalled();
			expect(mockWebServer.broadcastToSessionClients).not.toHaveBeenCalled();
			expect(mockOutputBuffer.appendToGroupChatBuffer).not.toHaveBeenCalled();
			expect(mockDebugLog).toHaveBeenCalledWith(
				'GroupChat:Debug',
				expect.stringContaining('unrecognized group-chat sessionId shape')
			);
		});

		it('still forwards non-group-chat data normally', () => {
			mockOutputParser.parseParticipantSessionId = vi.fn().mockReturnValue(null);
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('plain-session', 'plain data');
			eventHandlers.get('exit')?.('plain-session');

			expect(mockSafeSend).toHaveBeenCalledWith('process:data', 'plain-session', 'plain data');
		});
	});

	describe('Web Broadcast Filtering', () => {
		it('should broadcast PTY terminal output as terminal_data', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-terminal', 'terminal output');
			eventHandlers.get('exit')?.('session-123-terminal');

			// Should broadcast as terminal_data (for xterm.js in web client)
			expect(mockWebServer.broadcastToSessionClients).toHaveBeenCalledWith(
				'session-123',
				expect.objectContaining({
					type: 'terminal_data',
					sessionId: 'session-123',
					data: 'terminal output',
				})
			);
			// Should NOT broadcast as session_output
			expect(mockWebServer.broadcastToSessionClients).not.toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ type: 'session_output' })
			);
			// Should still forward to renderer
			expect(mockSafeSend).toHaveBeenCalledWith(
				'process:data',
				'session-123-terminal',
				'terminal output'
			);
		});

		it('should skip batch session output using regex pattern', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-batch-1234567890', 'batch output');

			expect(mockWebServer.broadcastToSessionClients).not.toHaveBeenCalled();
		});

		it('should skip synopsis session output using regex pattern', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-synopsis-1234567890', 'synopsis output');

			expect(mockWebServer.broadcastToSessionClients).not.toHaveBeenCalled();
		});

		it('should NOT skip sessions with "batch" in UUID (false positive prevention)', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			// Session ID with "batch" in the UUID but not matching the pattern -batch-{digits}
			handler?.('session-batch-uuid-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'output');

			// Should broadcast because it doesn't match the -batch-\d+$ pattern
			expect(mockWebServer.broadcastToSessionClients).toHaveBeenCalled();
		});

		it('should broadcast when no web server is available', () => {
			mockGetWebServer = vi.fn().mockReturnValue(null);
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'test output');
			eventHandlers.get('exit')?.('session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890');

			// Should still forward to renderer
			expect(mockSafeSend).toHaveBeenCalledWith(
				'process:data',
				'session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890',
				'test output'
			);
			// But not broadcast (no web server)
			expect(mockWebServer.broadcastToSessionClients).not.toHaveBeenCalled();
		});
	});

	describe('Message ID Generation', () => {
		it('should generate unique message IDs for broadcasts', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'output 1');
			handler?.('session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'output 2');

			const calls = mockWebServer.broadcastToSessionClients.mock.calls;
			const msgId1 = calls[0][1].msgId;
			const msgId2 = calls[1][1].msgId;

			expect(msgId1).toBeDefined();
			expect(msgId2).toBeDefined();
			expect(msgId1).not.toBe(msgId2);
		});

		it('should include timestamp in message ID', () => {
			const beforeTime = Date.now();
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'test output');

			const msgId = mockWebServer.broadcastToSessionClients.mock.calls[0][1].msgId;
			const timestamp = parseInt(msgId.split('-')[0], 10);

			expect(timestamp).toBeGreaterThanOrEqual(beforeTime);
			expect(timestamp).toBeLessThanOrEqual(Date.now());
		});
	});

	describe('Source Detection', () => {
		it('should identify AI source from session ID', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123-ai-a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'ai output');

			expect(mockWebServer.broadcastToSessionClients).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ source: 'ai' })
			);
		});

		it('should identify terminal source for non-AI sessions', () => {
			setupListener();
			const handler = eventHandlers.get('data');

			handler?.('session-123', 'terminal output');

			expect(mockWebServer.broadcastToSessionClients).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ source: 'terminal' })
			);
		});
	});
});
