/**
 * @file auto-run.test.ts
 * @description Tests for the auto-run CLI command
 *
 * Tests the auto-run command functionality including:
 * - Configuring auto-run with valid document paths
 * - Error handling for non-existent documents
 * - Error handling for non-.md files
 * - --save-as flag sends saveAsPlaybook in message
 * - --launch flag sends launch: true
 * - --loop and --max-loops send loop config
 * - --queue launches, sends queue: true, and reports a queued run's position
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { installCliProcessSpies } from '../helpers/cliCommandHarness';

// Mock fs
vi.mock('fs', () => ({
	existsSync: vi.fn(),
}));

// Mock maestro-client
vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	resolveTargetSessionId: vi.fn(),
}));

// The stores `--model-source` is read against: the agent, and the saved sources.
// `getSessionById` is a local agent unless a test says otherwise.
vi.mock('../../../cli/services/storage', () => ({
	getSessionById: vi.fn(),
	readSessions: vi.fn(() => [
		{
			id: 'agent-123',
			toolType: 'codex',
			runOn: {
				type: 'source',
				endpointId: 'ep-ollama',
				model: 'qwen3:latest',
				contextTokens: 524288,
			},
		},
	]),
	readSettingValue: vi.fn(),
	readSshRemotes: vi.fn(() => []),
}));
vi.mock('../../../cli/services/local-model-settings', () => ({
	readLocalModelEndpoints: vi.fn(() => [
		{
			id: 'ep-ollama',
			name: 'Ollama',
			kind: 'ollama',
			baseUrl: 'http://127.0.0.1:11434',
			enabled: true,
		},
	]),
}));

import { autoRun } from '../../../cli/commands/auto-run';
import { withMaestroClient, resolveTargetSessionId } from '../../../cli/services/maestro-client';
import { getSessionById } from '../../../cli/services/storage';
import { existsSync } from 'fs';
import path from 'path';

describe('auto-run command', () => {
	let consoleSpy: MockInstance;
	let consoleErrorSpy: MockInstance;
	let processExitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		// clearAllMocks keeps return values: reset to a local agent so an SSH case cannot leak
		vi.mocked(getSessionById).mockReturnValue(undefined);
		({
			consoleSpy: consoleSpy,
			consoleErrorSpy: consoleErrorSpy,
			processExitSpy: processExitSpy,
		} = installCliProcessSpies({ exitBehavior: 'noop' }));
	});

	it('should configure auto-run with valid document paths', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi
					.fn()
					.mockResolvedValue({ type: 'configure_auto_run_result', success: true }),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc1.md', '/path/to/doc2.md'], { agent: 'agent-123' });

		expect(resolveTargetSessionId).toHaveBeenCalledWith('agent-123');
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining('Auto-run configured with 2 documents')
		);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('should error with no documents', async () => {
		await autoRun([], {});

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('At least one document path is required')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should error when document does not exist', async () => {
		vi.mocked(existsSync).mockReturnValue(false);

		await autoRun(['/nonexistent/doc.md'], {});

		expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('File not found'));
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('passes an SSH agent documents through without looking for them on this computer', async () => {
		vi.mocked(existsSync).mockReturnValue(false);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-ssh');
		vi.mocked(getSessionById).mockReturnValue({
			id: 'agent-ssh',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		} as never);

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({ type: 'configure_auto_run_result', success: true });
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/home/me/proj/.maestro/playbooks/run/PHASE-01.md', 'run/PHASE-02.md'], {
			agent: 'agent-ssh',
			launch: true,
		});

		expect(existsSync).not.toHaveBeenCalled();
		expect(processExitSpy).not.toHaveBeenCalled();
		expect(sentMessage!.documents).toEqual([
			{ filename: '/home/me/proj/.maestro/playbooks/run/PHASE-01.md', resetOnCompletion: false },
			{ filename: 'run/PHASE-02.md', resetOnCompletion: false },
		]);
	});

	it('should error when document is not a .md file', async () => {
		vi.mocked(existsSync).mockReturnValue(true);

		await autoRun(['/path/to/file.txt'], {});

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('File must be a .md file')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should send saveAsPlaybook when --save-as is provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
						playbookId: 'pb-456',
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { saveAs: 'My Playbook', agent: 'agent-123' });

		expect(sentMessage).toBeDefined();
		expect(sentMessage!.saveAsPlaybook).toBe('My Playbook');
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining("Playbook 'My Playbook' saved")
		);
	});

	it('should send launch: true when --launch is provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { launch: true, agent: 'agent-123' });

		expect(sentMessage).toBeDefined();
		expect(sentMessage!.launch).toBe(true);
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining('Auto-run launched with 1 document')
		);
	});

	it('should send loop config when --loop is provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { loop: true, agent: 'agent-123' });

		expect(sentMessage).toBeDefined();
		expect(sentMessage!.loopEnabled).toBe(true);
	});

	it('should send loop config with --max-loops', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { maxLoops: '5', agent: 'agent-123' });

		expect(sentMessage).toBeDefined();
		expect(sentMessage!.loopEnabled).toBe(true);
		expect(sentMessage!.maxLoops).toBe(5);
	});

	it('should error with invalid --max-loops value', async () => {
		vi.mocked(existsSync).mockReturnValue(true);

		await autoRun(['/path/to/doc.md'], { maxLoops: 'abc' });

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('--max-loops must be a positive integer')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should set resetOnCompletion on documents when flag is provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], {
			resetOnCompletion: true,
			agent: 'agent-123',
		});

		expect(sentMessage).toBeDefined();
		const docs = sentMessage!.documents as Array<{ filename: string; resetOnCompletion: boolean }>;
		expect(docs[0].resetOnCompletion).toBe(true);
	});

	it('should error gracefully when Maestro app is not running', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');
		vi.mocked(withMaestroClient).mockRejectedValue(new Error('Maestro desktop app is not running'));

		await autoRun(['/path/to/doc.md'], { agent: 'agent-123' });

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('Maestro desktop app is not running')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should resolve a partial agent id via resolveTargetSessionId when --agent is provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('full-agent-uuid-123');
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi
					.fn()
					.mockResolvedValue({ type: 'configure_auto_run_result', success: true }),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { agent: 'full-ag' });

		expect(resolveTargetSessionId).toHaveBeenCalledWith('full-ag');
		expect(consoleSpy).toHaveBeenCalledWith(
			expect.stringContaining('Auto-run configured with 1 document')
		);
	});

	it('should propagate resolution failures from resolveTargetSessionId', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		// resolveTargetSessionId is the helper that owns the AGENT_NOT_FOUND
		// branch + process.exit. Simulating it via mockImplementationOnce
		// proves auto-run forwards the failure path without swallowing it.
		vi.mocked(resolveTargetSessionId).mockImplementationOnce(() => {
			throw new Error('Agent not found');
		});

		await expect(autoRun(['/path/to/doc.md'], { agent: 'bad-id' })).rejects.toThrow(
			'Agent not found'
		);
	});

	it('should send worktree config when --worktree flags are provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], {
			agent: 'agent-123',
			launch: true,
			worktree: true,
			branch: 'feature/auto',
			worktreePath: '/tmp/wt',
			createPr: true,
			prTargetBranch: 'main',
			background: true,
		});

		expect(sentMessage).toBeDefined();
		expect(sentMessage!.background).toBe(true);
		expect(sentMessage!.worktree).toEqual({
			enabled: true,
			path: path.resolve('/tmp/wt'),
			branchName: 'feature/auto',
			baseBranch: '', // --base-branch not supplied in this test
			createPROnCompletion: true,
			prTargetBranch: 'main',
		});
	});

	it('should send baseBranch when --base-branch is provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], {
			agent: 'agent-123',
			launch: true,
			worktree: true,
			branch: 'feature-from-rc',
			baseBranch: 'rc',
			worktreePath: '/tmp/wt',
		});

		expect(sentMessage).toBeDefined();
		expect(sentMessage).not.toHaveProperty('background');
		const wt = sentMessage!.worktree as Record<string, unknown>;
		expect(wt.baseBranch).toBe('rc');
		expect(wt.branchName).toBe('feature-from-rc');
	});

	it('should reject --base-branch without --worktree', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('process.exit');
		});
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		await expect(
			autoRun(['/path/to/doc.md'], { agent: 'agent-123', baseBranch: 'rc' })
		).rejects.toThrow('process.exit');

		expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('--base-branch'));
		exitSpy.mockRestore();
		errSpy.mockRestore();
	});

	it('should error when --worktree is used without --launch', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		await autoRun(['/path/to/doc.md'], {
			agent: 'agent-123',
			worktree: true,
			branch: 'feature/x',
			worktreePath: '/tmp/wt',
		});

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('--worktree requires --launch')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should error when --worktree is used without --branch', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		await autoRun(['/path/to/doc.md'], {
			agent: 'agent-123',
			launch: true,
			worktree: true,
			worktreePath: '/tmp/wt',
		});

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('--worktree requires --branch')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should error when --worktree is used without --worktree-path', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		await autoRun(['/path/to/doc.md'], {
			agent: 'agent-123',
			launch: true,
			worktree: true,
			branch: 'feature/x',
		});

		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('--worktree requires --worktree-path')
		);
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should error when worktree flags are provided without --worktree', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		await autoRun(['/path/to/doc.md'], {
			agent: 'agent-123',
			launch: true,
			branch: 'feature/x',
		});

		expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('require --worktree'));
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('should omit worktree field when --worktree is not provided', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');

		let sentMessage: Record<string, unknown> | undefined;
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockImplementation((msg) => {
					sentMessage = msg;
					return Promise.resolve({
						type: 'configure_auto_run_result',
						success: true,
					});
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { agent: 'agent-123', launch: true });

		expect(sentMessage).toBeDefined();
		expect(sentMessage!.worktree).toBeUndefined();
	});

	describe('per-run model/effort override', () => {
		/**
		 * Wire up a client whose sendCommand captures the outgoing message, so a
		 * test can assert on the `configure_auto_run` payload the CLI ships.
		 */
		const captureSentMessage = (): (() => Record<string, unknown> | undefined) => {
			let sentMessage: Record<string, unknown> | undefined;
			vi.mocked(existsSync).mockReturnValue(true);
			vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockImplementation((msg) => {
						sentMessage = msg;
						return Promise.resolve({
							type: 'configure_auto_run_result',
							success: true,
						});
					}),
				};
				return action(mockClient as never);
			});
			return () => sentMessage;
		};

		it('should send model and effort when --model and --effort are provided', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				model: 'opus',
				effort: 'high',
			});

			const sentMessage = getSent();
			expect(sentMessage).toBeDefined();
			expect(sentMessage!.model).toBe('opus');
			expect(sentMessage!.effort).toBe('high');
		});

		it('should omit model and effort entirely when the flags are not provided', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', launch: true });

			const sentMessage = getSent();
			expect(sentMessage).toBeDefined();
			// Absent (not `undefined`) so an unset flag never serializes across the
			// WebSocket boundary and the agent default stays in effect.
			expect('model' in sentMessage!).toBe(false);
			expect('effort' in sentMessage!).toBe(false);
		});

		it('should send ignoreModelHints when --ignore-model-hints is given', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				model: 'opus',
				ignoreModelHints: true,
			});

			expect(getSent()!.ignoreModelHints).toBe(true);
		});

		it("should send the run's model source from --model-source", async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				modelSource: 'ep-ollama:deepseek-v4.1-flash:cloud',
				modelSourceContext: '1000000',
			});

			expect(getSent()!.runOn).toEqual({
				type: 'source',
				endpointId: 'ep-ollama',
				model: 'deepseek-v4.1-flash:cloud',
				contextTokens: 1000000,
			});
		});

		it("should keep the agent's own context when --model-source names its own source and model", async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				modelSource: 'ep-ollama:qwen3:latest',
			});

			expect(getSent()!.runOn).toMatchObject({ model: 'qwen3:latest', contextTokens: 524288 });
		});

		it('should send the provider for --model-source provider', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				modelSource: 'provider',
				model: 'o3',
			});

			expect(getSent()).toMatchObject({ model: 'o3', runOn: { type: 'provider' } });
		});

		it('should refuse a --model-source source that is not configured', async () => {
			captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				modelSource: 'ep-gone:qwen3:latest',
			});

			expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('--model-source'));
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should omit runOn entirely when --model-source is not given', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', launch: true });

			expect('runOn' in getSent()!).toBe(false);
		});

		it('should omit ignoreModelHints entirely when the flag is not given', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', launch: true });

			expect('ignoreModelHints' in getSent()!).toBe(false);
		});

		it('should send the task selection mode and auto-resume choices the panel offers', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				perDocument: true,
				autoResume: false,
				autoResumeAfter: '5',
				maxAutoResumes: '2',
			});

			expect(getSent()).toMatchObject({
				taskSelectionMode: 'document',
				autoResumeOnError: false,
				autoResumeAfterMin: 5,
				maxAutoResumes: 2,
			});
		});

		it('should send none of them when the flags are absent (Commander sets autoResume true)', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', launch: true, autoResume: true });

			for (const field of [
				'taskSelectionMode',
				'autoResumeOnError',
				'autoResumeAfterMin',
				'maxAutoResumes',
			]) {
				expect(field in getSent()!).toBe(false);
			}
		});

		it('should error with an invalid --auto-resume-after value', async () => {
			vi.mocked(existsSync).mockReturnValue(true);
			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', autoResumeAfter: '0' });

			expect(consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('--auto-resume-after must be a positive integer')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should treat whitespace-only --model/--effort as unset', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				model: '   ',
				effort: '\t',
			});

			const sentMessage = getSent();
			expect(sentMessage).toBeDefined();
			expect('model' in sentMessage!).toBe(false);
			expect('effort' in sentMessage!).toBe(false);
		});

		it('should send model without effort when only --model is provided', async () => {
			const getSent = captureSentMessage();

			await autoRun(['/path/to/doc.md'], {
				agent: 'agent-123',
				launch: true,
				model: 'sonnet',
			});

			const sentMessage = getSent();
			expect(sentMessage).toBeDefined();
			expect(sentMessage!.model).toBe('sonnet');
			expect('effort' in sentMessage!).toBe(false);
		});
	});

	describe('--queue', () => {
		const mockReply = (reply: Record<string, unknown>) => {
			let sent: Record<string, unknown> | undefined;
			vi.mocked(existsSync).mockReturnValue(true);
			vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockImplementation((msg) => {
						sent = msg;
						return Promise.resolve({ type: 'configure_auto_run_result', ...reply });
					}),
				} as never)
			);
			return () => sent;
		};

		it('should launch and send queue: true without --launch', async () => {
			const getSent = mockReply({ success: true });

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', queue: true });

			expect(getSent()).toMatchObject({ launch: true, queue: true });
			expect(consoleSpy).toHaveBeenCalledWith(
				expect.stringContaining('Auto-run launched with 1 document')
			);
		});

		it('should report a queued run with its position and queue ID', async () => {
			mockReply({ success: true, queued: true, queueId: 'ab12cd34', position: 2 });

			await autoRun(['/path/to/doc.md', '/path/to/doc2.md'], { agent: 'agent-123', queue: true });

			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('at position 2'));
			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('ab12cd34'));
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('should not call a queued run launched in JSON output', async () => {
			mockReply({ success: true, queued: true, queueId: 'ab12cd34', position: 2 });

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', queue: true, json: true });

			expect(JSON.parse(String(consoleSpy.mock.calls[0][0]))).toMatchObject({
				launched: false,
				queued: true,
				queueId: 'ab12cd34',
				position: 2,
			});
		});

		it('should omit queue entirely when the flag is not given', async () => {
			const getSent = mockReply({ success: true });

			await autoRun(['/path/to/doc.md'], { agent: 'agent-123', launch: true });

			expect('queue' in getSent()!).toBe(false);
		});

		it('should refuse --queue with --save-as', async () => {
			vi.mocked(existsSync).mockReturnValue(true);

			await autoRun(['/path/to/doc.md'], { queue: true, saveAs: 'Nightly' });

			expect(consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('--queue cannot be combined with --save-as')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('should refuse --queue with --worktree', async () => {
			vi.mocked(existsSync).mockReturnValue(true);

			await autoRun(['/path/to/doc.md'], {
				queue: true,
				worktree: true,
				branch: 'feat/x',
				worktreePath: '/tmp/wt',
			});

			expect(consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining('--queue cannot be combined with --worktree')
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	it('should error when server returns failure', async () => {
		vi.mocked(existsSync).mockReturnValue(true);
		vi.mocked(resolveTargetSessionId).mockReturnValue('agent-123');
		vi.mocked(withMaestroClient).mockImplementation(async (action) => {
			const mockClient = {
				sendCommand: vi.fn().mockResolvedValue({
					type: 'configure_auto_run_result',
					success: false,
					error: 'Agent not found',
				}),
			};
			return action(mockClient as never);
		});

		await autoRun(['/path/to/doc.md'], { agent: 'agent-123' });

		expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Agent not found'));
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});
});
