/**
 * @file open-file.test.ts
 * @description Tests for the open-file CLI command
 *
 * Tests the open-file command functionality including:
 * - Opening a valid file with explicit agent
 * - Opening a valid file with default agent resolution
 * - Error handling for non-existent files
 * - Error handling when Maestro app is not running
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';
import * as path from 'path';

// Mock fs
vi.mock('fs', () => ({
	existsSync: vi.fn(),
	readFileSync: vi.fn(),
	statSync: vi.fn(() => ({ isDirectory: () => false })),
}));

// Mock maestro-client
vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

// Mock storage (used for resolving the owning agent and target's cwd)
const mockSession = {
	id: 'session-123',
	name: 'Test Agent',
	toolType: 'claude-code',
	cwd: '/home/user/project',
	projectRoot: '/home/user/project',
};
vi.mock('../../../cli/services/storage', () => ({
	getSessionById: vi.fn(() => mockSession),
	readSessions: vi.fn(() => [mockSession]),
	readLiveSessions: vi.fn(() => [mockSession]),
	getSessionHistoryMtimeMs: vi.fn(() => 0),
}));

import { openFile } from '../../../cli/commands/open-file';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { existsSync, readFileSync } from 'fs';

describe('open-file command', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'noop' }, () => {
		vi.stubEnv('MAESTRO_CALLER_AGENT_ID', '');
		vi.stubEnv('MAESTRO_TERMINAL_AGENT_ID', '');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("defaults to the terminal tab's agent for a file outside every workspace", async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.stubEnv('MAESTRO_TERMINAL_AGENT_ID', 'session-123');
		let captured: { sessionId?: string; filePath?: string } = {};
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					captured = msg;
					return Promise.resolve({ type: 'open_file_tab_result', success: true });
				}),
			};
			return action(mockClient as never);
		});

		const filePath = path.resolve('/config/.bashrc');
		await openFile(filePath, {});

		expect(captured.sessionId).toBe('session-123');
		expect(captured.filePath).toBe(filePath);
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	it('should open a valid file with explicit agent', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		let captured: { sessionId?: string; background?: boolean; switchToAgent?: boolean } = {};
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					captured = msg;
					return Promise.resolve({ type: 'open_file_tab_result', success: true });
				}),
			};
			return action(mockClient as never);
		});

		await openFile('/home/user/project/file.ts', { agent: 'session-123' });

		expect(captured.sessionId).toBe('session-123');
		// Unflagged: today's behaviour is preserved exactly. `--background` is
		// additive, so an unflagged call must still switch and still focus.
		expect(captured.background).toBe(false);
		expect(captured.switchToAgent).toBe(true);
		expect(spies.consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining('Opened file.ts in Maestro')
		);
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	describe('http(s) URLs stream in the media player', () => {
		function captureSend() {
			const sent: Array<Record<string, unknown>> = [];
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((msg) => {
						sent.push(msg);
						return Promise.resolve({ type: 'open_file_tab_result', success: true });
					}),
				};
				return action(mockClient as never);
			});
			return sent;
		}

		it('sends the URL untouched, skipping the on-disk check', async () => {
			vi.mocked(existsSync).mockReturnValue(false);
			const sent = captureSend();

			await openFile('https://cdn.example.com/media/clip.mp4?sig=1', { agent: 'session-123' });

			expect(sent[0].filePath).toBe('https://cdn.example.com/media/clip.mp4?sig=1');
			expect(sent[0].mediaMode).toBe('play');
			expect(existsSync).not.toHaveBeenCalled();
			expect(spies.consoleSpy).toHaveBeenCalledWith('Streaming clip.mp4 in the media player');
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('accepts --queue for a URL with no media extension', async () => {
			const sent = captureSend();

			await openFile('https://example.com/stream?id=7', { agent: 'session-123', queue: true });

			expect(sent[0].mediaMode).toBe('queue');
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it("files the URL under the agent owning the shell's cwd when --agent is absent", async () => {
			const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/home/user/project/sub');
			const sent = captureSend();

			await openFile('https://example.com/a.mp4', {});

			expect(sent[0].sessionId).toBe('session-123');
			cwdSpy.mockRestore();
		});
	});

	describe('--background vs --no-switch (they are different asks)', () => {
		function captureMessage() {
			vi.mocked(existsSync).mockReturnValue(true);
			const captured: Record<string, unknown> = {};
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((msg) => {
						Object.assign(captured, msg);
						return Promise.resolve({ type: 'open_file_tab_result', success: true });
					}),
				};
				return action(mockClient as never);
			});
			return captured;
		}

		it('--background asks for the strong version and leaves --no-switch alone', async () => {
			const msg = captureMessage();
			await openFile('/home/user/project/file.ts', { agent: 'session-123', background: true });
			expect(msg.background).toBe(true);
			expect(msg.switchToAgent).toBe(true);
		});

		it('--no-switch keeps its own weaker meaning and does NOT imply background', async () => {
			// The trap this guards: folding `--no-switch` into `--background` would
			// silently change behaviour for everyone already passing it. It means
			// "stay on this agent" and still activates the tab in the target.
			const msg = captureMessage();
			await openFile('/home/user/project/file.ts', { agent: 'session-123', switch: false });
			expect(msg.switchToAgent).toBe(false);
			expect(msg.background).toBe(false);
		});

		it('accepts both, since --background is strictly stronger', async () => {
			const msg = captureMessage();
			await openFile('/home/user/project/file.ts', {
				agent: 'session-123',
				background: true,
				switch: false,
			});
			expect(msg.background).toBe(true);
			expect(msg.switchToAgent).toBe(false);
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('--focus is the explicit spelling of the current default', async () => {
			const msg = captureMessage();
			await openFile('/home/user/project/file.ts', { agent: 'session-123', focus: true });
			expect(msg.background).toBe(false);
			expect(msg.switchToAgent).toBe(true);
		});
	});

	describe('--queue (media player, no playback)', () => {
		function captureMessage() {
			vi.mocked(existsSync).mockReturnValue(true);
			const sendCommand = vi
				.fn()
				.mockImplementation(() => Promise.resolve({ type: 'open_file_tab_result', success: true }));
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		}

		it('sends mediaMode queue for an audio file', async () => {
			const sendCommand = captureMessage();
			await openFile('/home/user/project/ep1.mp3', { agent: 'session-123', queue: true });
			expect(sendCommand.mock.calls[0][0].mediaMode).toBe('queue');
			expect(spies.consoleSpy).toHaveBeenCalledWith(
				expect.stringContaining('Queued ep1.mp3 in the media player (not playing)')
			);
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('sends mediaMode play when unflagged, so existing callers still autoplay', async () => {
			const sendCommand = captureMessage();
			await openFile('/home/user/project/ep1.mp3', { agent: 'session-123' });
			expect(sendCommand.mock.calls[0][0].mediaMode).toBe('play');
		});

		it('rejects --queue for a file that is not audio or video', async () => {
			const sendCommand = captureMessage();
			spies.processExitSpy.mockImplementation(() => {
				throw new Error('exit');
			});
			await expect(
				openFile('/home/user/project/notes.md', { agent: 'session-123', queue: true })
			).rejects.toThrow('exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('--queue only applies to audio and video files')
			);
			expect(sendCommand).not.toHaveBeenCalled();
		});
	});

	it('should resolve relative file paths to absolute', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		// Relative paths are resolved against process.cwd(); pin it inside the
		// mock session's cwd so the ownership check passes.
		vi.spyOn(process, 'cwd').mockReturnValue('/home/user/project');
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					// Verify absolute path was sent
					expect(path.isAbsolute(msg.filePath)).toBe(true);
					return Promise.resolve({ type: 'open_file_tab_result', success: true });
				}),
			};
			return action(mockClient as never);
		});

		await openFile('relative/file.ts', { agent: 'session-123' });

		expect(spies.consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining('Opened file.ts in Maestro')
		);
	});

	it('should error when file does not exist', async () => {
		vi.mocked(existsSync).mockReturnValue(false);

		await openFile('/home/user/project/nonexistent.ts', { agent: 'session-123' });

		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('File not found'));
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should error gracefully when Maestro app is not running', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(withMaestroClient).mockRejectedValue(new Error('Maestro desktop app is not running'));

		await openFile('/home/user/project/file.ts', { agent: 'session-123' });

		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('Maestro desktop app is not running')
		);
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should error when server returns failure', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockResolvedValue({
					type: 'open_file_tab_result',
					success: false,
					error: 'Session not found',
				}),
			};
			return action(mockClient as never);
		});

		await openFile('/home/user/project/file.ts', { agent: 'session-123' });

		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('Session not found')
		);
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	describe('--heading', () => {
		const note = '/home/user/project/notes.md';
		let sent: Array<Record<string, unknown>>;

		beforeEach(() => {
			sent = [];
			vi.mocked(existsSync).mockReturnValue(true);
			vi.mocked(readFileSync).mockReturnValue('# Notes\n\n## Install Steps\n');
			spies.processExitSpy.mockImplementation((code?: unknown) => {
				throw new Error(`exit ${code}`);
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockImplementation((msg) => {
						sent.push(msg);
						return Promise.resolve({ type: 'open_file_tab_result', success: true });
					}),
				} as never)
			);
		});

		it.each(['Install Steps', '## Install Steps', 'install-steps'])('sends %s', async (heading) => {
			await openFile(note, { agent: 'session-123', heading });
			expect(sent[0].heading).toBe(heading);
		});

		it('omits the field when the flag is absent', async () => {
			await openFile(note, { agent: 'session-123' });
			expect(sent[0]).not.toHaveProperty('heading');
		});

		it('fails instead of opening at the top when the file has no such heading', async () => {
			await expect(openFile(note, { agent: 'session-123', heading: 'Nope' })).rejects.toThrow(
				'exit 1'
			);
			expect(sent).toHaveLength(0);
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('No heading "Nope"')
			);
		});

		it('asks for the Document Chat panel with --chat, on a file with text in the foreground', async () => {
			await openFile(note, { agent: 'agent-1', chat: true });
			expect(sent[0]).toMatchObject({ documentChat: true });

			await expect(
				openFile('/home/user/a.png', { agent: 'agent-1', chat: true })
			).rejects.toThrow();
			await expect(
				openFile(note, { agent: 'agent-1', chat: true, background: true })
			).rejects.toThrow();
			expect(sent).toHaveLength(1);
		});

		it('refuses a file that is not markdown', async () => {
			await expect(
				openFile('/home/user/project/a.ts', { agent: 'session-123', heading: 'x' })
			).rejects.toThrow('exit 1');
			expect(sent).toHaveLength(0);
		});
	});
});
