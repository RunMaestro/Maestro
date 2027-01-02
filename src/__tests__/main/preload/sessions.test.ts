/**
 * Tests for sessions preload API
 *
 * Coverage:
 * - createClaudeApi (deprecated): getProjectStats
 * - createAgentSessionsApi: list, listPaginated, read, search, getPath, deleteMessagePair,
 *   hasStorage, getAvailableStorages, getGlobalStats, getAllNamedSessions, onGlobalStatsUpdate,
 *   registerSessionOrigin, updateSessionName, getOrigins, setSessionName, setSessionStarred
 *
 * Note: createClaudeApi is deprecated but still tested for backwards compatibility.
 * These tests ensure the deprecation warnings are logged correctly.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { SessionMessagesResult } from '../../../main/agents/session-storage';
import type { NativeSessionBinding } from '../../../shared/maestro-lib/agents/providerSwap';

// Mock electron ipcRenderer
const mockInvoke = vi.fn();
const mockOn = vi.fn();
const mockRemoveListener = vi.fn();

// Mock console.warn for deprecation warnings
const mockConsoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

vi.mock('electron', () => ({
	ipcRenderer: {
		invoke: (...args: unknown[]) => mockInvoke(...args),
		on: (...args: unknown[]) => mockOn(...args),
		removeListener: (...args: unknown[]) => mockRemoveListener(...args),
	},
}));

import { createClaudeApi, createAgentSessionsApi } from '../../../main/preload/sessions';

describe('Sessions Preload API', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockConsoleWarn.mockClear();
	});

	afterAll(() => {
		mockConsoleWarn.mockRestore();
	});

	describe('createClaudeApi (deprecated)', () => {
		let api: ReturnType<typeof createClaudeApi>;

		beforeEach(() => {
			api = createClaudeApi();
		});

		it('forwards the selected account when discovering Claude commands', async () => {
			await api.getCommands('/project', '/accounts/work');
			expect(mockInvoke).toHaveBeenCalledWith('claude:getCommands', '/project', '/accounts/work');
		});

		describe('getProjectStats', () => {
			it('should invoke claude:getProjectStats and log deprecation warning', async () => {
				mockInvoke.mockResolvedValue({ totalSessions: 5 });

				await api.getProjectStats('/project', 'agent-7');

				// The owner decides which Claude account's pool is totalled.
				expect(mockInvoke).toHaveBeenCalledWith('claude:getProjectStats', '/project', 'agent-7');
				expect(mockConsoleWarn).toHaveBeenCalledWith(expect.stringContaining('deprecated'));
			});
		});
	});

	describe('createAgentSessionsApi', () => {
		let api: ReturnType<typeof createAgentSessionsApi>;

		beforeEach(() => {
			api = createAgentSessionsApi();
		});

		describe('list', () => {
			it('should invoke agentSessions:list', async () => {
				mockInvoke.mockResolvedValue([]);

				await api.list('claude-code', '/project');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:list',
					'claude-code',
					'/project',
					undefined
				);
			});

			it('should invoke with sshRemoteId', async () => {
				mockInvoke.mockResolvedValue([]);

				await api.list('claude-code', '/project', 'ssh-remote-1');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:list',
					'claude-code',
					'/project',
					'ssh-remote-1'
				);
			});
		});

		describe('listPaginated', () => {
			it('should invoke agentSessions:listPaginated', async () => {
				mockInvoke.mockResolvedValue({ sessions: [], cursor: null });

				await api.listPaginated('claude-code', '/project', { limit: 20 });

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:listPaginated',
					'claude-code',
					'/project',
					{ limit: 20 },
					undefined
				);
			});
		});

		describe('read', () => {
			it('should invoke agentSessions:read', async () => {
				mockInvoke.mockResolvedValue({ messages: [] });

				await api.read('claude-code', '/project', 'session-123', { offset: 0, limit: 50 });

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:read',
					'claude-code',
					'/project',
					'session-123',
					{ offset: 0, limit: 50 },
					undefined
				);
			});
		});

		describe('search', () => {
			it('should invoke agentSessions:search', async () => {
				mockInvoke.mockResolvedValue([]);

				await api.search('claude-code', '/project', 'search query', 'title');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:search',
					'claude-code',
					'/project',
					'search query',
					'title',
					undefined
				);
			});
		});

		describe('getPath', () => {
			it('should invoke agentSessions:getPath', async () => {
				mockInvoke.mockResolvedValue('/path/to/session.json');

				const result = await api.getPath('claude-code', '/project', 'session-123');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:getPath',
					'claude-code',
					'/project',
					'session-123',
					undefined
				);
				expect(result).toBe('/path/to/session.json');
			});
		});

		describe('Grok history scope forwarding', () => {
			it.each([undefined, 'ssh-remote-1'])(
				'forwards owner, host %s and pagination through every read API',
				async (sshRemoteId) => {
					const ownerAgentId = 'maestro-grok-owner';
					const listOptions = { ownerAgentId, cursor: 'page-2', limit: 20 };
					const readOptions = { ownerAgentId, offset: 3, limit: 10, includeNativeRecords: true };
					mockInvoke.mockResolvedValue(null);

					await api.list('grok', '/project', sshRemoteId, ownerAgentId);
					await api.listPaginated('grok', '/project', listOptions, sshRemoteId);
					await api.read('grok', '/project', 'native-collision', readOptions, sshRemoteId);
					await api.search('grok', '/project', 'needle', 'all', sshRemoteId, ownerAgentId);
					await api.getPath('grok', '/project', 'native-collision', sshRemoteId, ownerAgentId);

					expect(mockInvoke.mock.calls).toEqual([
						['agentSessions:list', 'grok', '/project', sshRemoteId, ownerAgentId],
						['agentSessions:listPaginated', 'grok', '/project', listOptions, sshRemoteId],
						[
							'agentSessions:read',
							'grok',
							'/project',
							'native-collision',
							readOptions,
							sshRemoteId,
						],
						[
							'agentSessions:search',
							'grok',
							'/project',
							'needle',
							'all',
							sshRemoteId,
							ownerAgentId,
						],
						[
							'agentSessions:getPath',
							'grok',
							'/project',
							'native-collision',
							sshRemoteId,
							ownerAgentId,
						],
					]);
				}
			);

			it.each([
				['local', 'available'],
				['ssh', 'available'],
				['local', 'partial'],
				['ssh', 'partial'],
				['local', 'unavailable'],
				['ssh', 'unavailable'],
			] as const)(
				'forwards typed retained ownership and preserves %s %s receipts',
				async (kind, status) => {
					const binding: NativeSessionBinding = {
						version: 1,
						state: 'bound',
						provider: 'grok',
						nativeSessionId: 'native-collision',
						accountRef: 'grok:observed-account',
						host: { kind, identity: `${kind}-installation` },
						cwd: '/canonical/project',
					};
					const result: SessionMessagesResult = {
						messages: [],
						total: 0,
						hasMore: false,
						nativeSessionBinding: status === 'unavailable' ? undefined : binding,
						source: { provider: 'grok', status, reason: 'fixture-provenance' },
					};
					const options: NonNullable<Parameters<typeof api.read>[3]> = {
						ownerAgentId: 'grok-owner',
						nativeSessionBinding: binding,
						includeNativeRecords: true,
						offset: 3,
						limit: 10,
					};
					const sshRemoteId = kind === 'ssh' ? 'ssh-config-alias' : undefined;
					mockInvoke.mockResolvedValue(result);

					await expect(
						api.read('grok', binding.cwd, binding.nativeSessionId, options, sshRemoteId)
					).resolves.toBe(result);
					expect(mockInvoke).toHaveBeenCalledExactlyOnceWith(
						'agentSessions:read',
						'grok',
						binding.cwd,
						binding.nativeSessionId,
						options,
						sshRemoteId
					);
				}
			);

			it('propagates scope rejection without retrying an unscoped read', async () => {
				const error = new Error('Selected SSH remote is unavailable');
				mockInvoke.mockRejectedValueOnce(error);

				await expect(
					api.read('grok', '/project', 'native-id', {
						ownerAgentId: 'missing-owner',
						includeNativeRecords: true,
					})
				).rejects.toBe(error);
				expect(mockInvoke).toHaveBeenCalledTimes(1);
			});
		});

		describe('deleteMessagePair', () => {
			it('should invoke agentSessions:deleteMessagePair', async () => {
				mockInvoke.mockResolvedValue({ success: true });

				await api.deleteMessagePair('claude-code', '/project', 'session-123', 'uuid-456');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:deleteMessagePair',
					'claude-code',
					'/project',
					'session-123',
					'uuid-456',
					undefined,
					undefined
				);
			});

			it('passes the SSH remote id for a remote agent', async () => {
				mockInvoke.mockResolvedValue({ success: true });

				await api.deleteMessagePair('claude-code', '/remote', 's', 'uuid', 'text', 'remote-1');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:deleteMessagePair',
					'claude-code',
					'/remote',
					's',
					'uuid',
					'text',
					'remote-1'
				);
			});

			it('passes the owning agent id so main resolves its account directory', async () => {
				mockInvoke.mockResolvedValue({ success: true });

				await api.deleteMessagePair('codex', '/project', 's', 'uuid', 'text', undefined, 'agent-1');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:deleteMessagePair',
					'codex',
					'/project',
					's',
					'uuid',
					'text',
					undefined,
					'agent-1'
				);
			});

			it('passes how to look the message up after the owning agent', async () => {
				mockInvoke.mockResolvedValue({ success: true });

				await api.deleteMessagePair('claude-code', '/p', 's', 'uuid', 'text', undefined, 'a1', {
					newest: true,
				});

				expect(mockInvoke.mock.calls[0].slice(-2)).toEqual(['a1', { newest: true }]);
			});
		});

		describe('hasStorage', () => {
			it('should invoke agentSessions:hasStorage', async () => {
				mockInvoke.mockResolvedValue(true);

				const result = await api.hasStorage('claude-code');

				expect(mockInvoke).toHaveBeenCalledWith('agentSessions:hasStorage', 'claude-code');
				expect(result).toBe(true);
			});
		});

		describe('getAvailableStorages', () => {
			it('should invoke agentSessions:getAvailableStorages', async () => {
				mockInvoke.mockResolvedValue(['claude-code', 'opencode']);

				const result = await api.getAvailableStorages();

				expect(mockInvoke).toHaveBeenCalledWith('agentSessions:getAvailableStorages');
				expect(result).toEqual(['claude-code', 'opencode']);
			});
		});

		describe('getGlobalStats', () => {
			it('should invoke agentSessions:getGlobalStats', async () => {
				const stats = { totalSessions: 100, totalMessages: 1000 };
				mockInvoke.mockResolvedValue(stats);

				const result = await api.getGlobalStats();

				expect(mockInvoke).toHaveBeenCalledWith('agentSessions:getGlobalStats');
				expect(result).toEqual(stats);
			});
		});

		describe('getAllNamedSessions', () => {
			it('should invoke agentSessions:getAllNamedSessions', async () => {
				const sessions = [
					{
						agentId: 'claude-code',
						agentSessionId: '123',
						projectPath: '/project',
						sessionName: 'Test',
					},
				];
				mockInvoke.mockResolvedValue(sessions);

				const result = await api.getAllNamedSessions();

				expect(mockInvoke).toHaveBeenCalledWith('agentSessions:getAllNamedSessions');
				expect(result).toEqual(sessions);
			});
		});

		describe('onGlobalStatsUpdate', () => {
			it('should register event listener and return cleanup function', () => {
				const callback = vi.fn();

				const cleanup = api.onGlobalStatsUpdate(callback);

				expect(mockOn).toHaveBeenCalledWith(
					'agentSessions:globalStatsUpdate',
					expect.any(Function)
				);
				expect(typeof cleanup).toBe('function');
			});

			it('should call callback when event is received', () => {
				const callback = vi.fn();
				let registeredHandler: (event: unknown, stats: unknown) => void;

				mockOn.mockImplementation(
					(_channel: string, handler: (event: unknown, stats: unknown) => void) => {
						registeredHandler = handler;
					}
				);

				api.onGlobalStatsUpdate(callback);

				const stats = { totalSessions: 50 };
				registeredHandler!({}, stats);

				expect(callback).toHaveBeenCalledWith(stats);
			});

			it('should remove listener when cleanup is called', () => {
				const callback = vi.fn();
				let registeredHandler: (event: unknown, stats: unknown) => void;

				mockOn.mockImplementation(
					(_channel: string, handler: (event: unknown, stats: unknown) => void) => {
						registeredHandler = handler;
					}
				);

				const cleanup = api.onGlobalStatsUpdate(callback);
				cleanup();

				expect(mockRemoveListener).toHaveBeenCalledWith(
					'agentSessions:globalStatsUpdate',
					registeredHandler!
				);
			});
		});

		describe('registerSessionOrigin', () => {
			it('should invoke claude:registerSessionOrigin', async () => {
				mockInvoke.mockResolvedValue(true);

				await api.registerSessionOrigin('/project', 'agent-session-123', 'user', 'My Session');

				expect(mockInvoke).toHaveBeenCalledWith(
					'claude:registerSessionOrigin',
					'/project',
					'agent-session-123',
					'user',
					'My Session'
				);
			});
		});

		describe('updateSessionName', () => {
			it('should invoke claude:updateSessionName', async () => {
				mockInvoke.mockResolvedValue(true);

				await api.updateSessionName('/project', 'agent-session-123', 'New Name');

				expect(mockInvoke).toHaveBeenCalledWith(
					'claude:updateSessionName',
					'/project',
					'agent-session-123',
					'New Name'
				);
			});
		});

		describe('getOrigins', () => {
			it('should invoke agentSessions:getOrigins', async () => {
				const origins = { 'session-1': { origin: 'user', sessionName: 'Test' } };
				mockInvoke.mockResolvedValue(origins);

				const result = await api.getOrigins('claude-code', '/project');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:getOrigins',
					'claude-code',
					'/project'
				);
				expect(result).toEqual(origins);
			});
		});

		describe('setSessionName', () => {
			it('should invoke agentSessions:setSessionName', async () => {
				mockInvoke.mockResolvedValue(true);

				await api.setSessionName('claude-code', '/project', 'session-123', 'New Name');

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:setSessionName',
					'claude-code',
					'/project',
					'session-123',
					'New Name'
				);
			});

			it('should handle null to clear name', async () => {
				mockInvoke.mockResolvedValue(true);

				await api.setSessionName('claude-code', '/project', 'session-123', null);

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:setSessionName',
					'claude-code',
					'/project',
					'session-123',
					null
				);
			});
		});

		describe('setSessionPins', () => {
			it('should invoke agentSessions:setSessionPins', async () => {
				mockInvoke.mockResolvedValue(undefined);
				const pins = [{ id: 'pin-1' }];

				await api.setSessionPins('codex', '/project', 'session-123', pins);

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:setSessionPins',
					'codex',
					'/project',
					'session-123',
					pins
				);
			});
		});

		it('should route the hand-off row calls to their channels', async () => {
			mockInvoke.mockResolvedValue([]);
			const rows = [{ id: 'pill-1' }];

			await api.saveHandoffRows('session-123', rows);
			await api.removeHandoffRows('session-123', ['pill-1']);
			await api.readHandoffRows('session-123');

			expect(mockInvoke.mock.calls).toEqual([
				['agentSessions:saveHandoffRows', 'session-123', rows],
				['agentSessions:removeHandoffRows', 'session-123', ['pill-1']],
				['agentSessions:readHandoffRows', 'session-123'],
			]);
		});

		describe('setSessionStarred', () => {
			it('should invoke agentSessions:setSessionStarred', async () => {
				mockInvoke.mockResolvedValue(true);

				await api.setSessionStarred('claude-code', '/project', 'session-123', true);

				expect(mockInvoke).toHaveBeenCalledWith(
					'agentSessions:setSessionStarred',
					'claude-code',
					'/project',
					'session-123',
					true
				);
			});
		});
	});
});
