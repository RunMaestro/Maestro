import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SelfImproveService } from '../../../main/self-improve/self-improve-service';
import { AUTO_REFINE_PROMPT_MARKER } from '../../../shared/selfImprove';

function createMockStore(initial: Record<string, unknown> = {}) {
	const data = { ...initial };
	return {
		get: (key: string, fallback?: unknown) => (key in data ? data[key] : fallback),
		set: (key: string, value: unknown) => {
			data[key] = value;
		},
	} as any;
}

describe('SelfImproveService', () => {
	let tempRoot: string;
	let workspaceDir: string;
	let userDataDir: string;
	let service: SelfImproveService;

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-self-improve-test-'));
		workspaceDir = path.join(tempRoot, 'repo');
		userDataDir = path.join(tempRoot, 'userdata');
		fs.mkdirSync(workspaceDir, { recursive: true });
		fs.mkdirSync(userDataDir, { recursive: true });
		service = new SelfImproveService();
	});

	afterEach(() => {
		service.resetForTests();
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	it('auto-refines failed workspace checks up to cap, then evaluates and distills playbook', async () => {
		const dispatched: Array<{
			sessionId: string;
			tabId?: string;
			prompt: string;
			attempt: number;
		}> = [];
		let checkCall = 0;

		service.configure({
			getProcessManager: () => null,
			getAgentDetector: () => null,
			settingsStore: createMockStore({
				selfImproveMode: 'verify-and-learn',
				selfImproveMaxRefinements: 2,
			}),
			agentConfigsStore: createMockStore(),
			getUserDataPath: () => userDataDir,
			dispatchContinuation: (params) => {
				dispatched.push(params);
				return true;
			},
			hasCodeChanges: async () => true,
			runChecks: async () => {
				checkCall += 1;
				if (checkCall === 1) {
					return [
						{
							name: 'typecheck',
							command: 'npm run typecheck',
							passed: false,
							durationMs: 250,
							outputSnippet: 'TS2304: Cannot find name Foo',
						},
					];
				}
				return [{ name: 'typecheck', command: 'npm run typecheck', passed: true, durationMs: 200 }];
			},
			runEphemeralAi: async ({ purpose }) => {
				if (purpose === 'eval') {
					return JSON.stringify({
						score: 94,
						satisfied: true,
						gap: null,
						summary: 'Fixed type error and verified cleanly.',
						lessons: ['Run npm run typecheck before finishing TypeScript edits'],
					});
				}
				return JSON.stringify({
					workspaceRules: [
						{
							text: 'Run npm run typecheck before finishing TypeScript edits',
							category: 'verification',
						},
					],
					globalRules: [],
					reason: 'Learned typecheck rule after auto-fix',
				});
			},
		});

		const compoundId = 'sess-1-ai-tab-1';
		// Turn 1: initial human prompt; check fails -> dispatches auto-refine pass 1/2.
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'claude-code',
			prompt: 'Implement feature Foo',
		});
		service.appendTurnOutput(compoundId, 'Implemented Foo in src/foo.ts');
		const firstExit = await service.handleInteractiveTurnExit({
			compoundSessionId: compoundId,
			exitCode: 0,
		});

		expect(firstExit.refined).toBe(true);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0].prompt).toContain(AUTO_REFINE_PROMPT_MARKER);
		expect(dispatched[0].prompt).toContain('TS2304');

		// Turn 2: auto-refine continuation runs and checks now pass -> evaluates + distills playbook!
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'claude-code',
			prompt: dispatched[0].prompt,
		});
		service.appendTurnOutput(compoundId, 'Imported Foo and re-ran typecheck cleanly.');
		const secondExit = await service.handleInteractiveTurnExit({
			compoundSessionId: compoundId,
			exitCode: 0,
		});

		expect(secondExit.refined).toBe(false);
		expect(secondExit.evaluated).toBe(true);

		// Allow fire-and-forget distillation microtask to settle.
		await new Promise((r) => setTimeout(r, 25));

		const state = service.getState(workspaceDir);
		expect(state.version).toBe(2);
		expect(state.refinementsTriggered).toBe(1);
		expect(state.rules.some((r) => r.text.includes('npm run typecheck'))).toBe(true);

		// Playbook is now auto-injected into future turns!
		const injection = service.getSystemPromptAddition({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'claude-code',
		});
		expect(injection).toContain('npm run typecheck');
		expect(fs.existsSync(path.join(workspaceDir, '.maestro', 'self-improve', 'playbook.md'))).toBe(
			true
		);
	});

	it('captures implicit user corrections and supports pinning, deleting, pausing, and rollback', async () => {
		const distillSpy = vi.fn(async ({ purpose }: { purpose: 'eval' | 'distill' }) => {
			if (purpose === 'eval') {
				return JSON.stringify({
					score: 88,
					satisfied: true,
					gap: null,
					summary: 'Completed turn.',
					lessons: [],
				});
			}
			return JSON.stringify({
				workspaceRules: [{ text: 'Always check dark theme contrast', category: 'style' }],
				globalRules: [],
				reason: 'Captured user correction',
			});
		});

		service.configure({
			getProcessManager: () => null,
			getAgentDetector: () => null,
			settingsStore: createMockStore({ selfImproveMode: 'learn' }),
			agentConfigsStore: createMockStore(),
			getUserDataPath: () => userDataDir,
			dispatchContinuation: () => true,
			hasCodeChanges: async () => false,
			runEphemeralAi: distillSpy,
		});

		const compoundId = 'sess-2-ai-tab-1';
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'codex',
			prompt: 'Style the header button',
		});
		service.appendTurnOutput(compoundId, 'Updated the header button styling.');
		await service.handleInteractiveTurnExit({ compoundSessionId: compoundId, exitCode: 0 });

		// User immediately corrects the agent.
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'codex',
			prompt: "No, that didn't work - button contrast is unreadable",
		});

		await new Promise((r) => setTimeout(r, 25));

		let state = service.getState(workspaceDir);
		expect(state.recentEvaluations[0].userCorrectionDetected).toBe(true);
		expect(state.version).toBe(2);
		expect(state.rules.some((r) => r.text.includes('dark theme contrast'))).toBe(true);

		// Add pinned manual rule, verify rollback to v1 restores baseline, pause suppresses injection.
		state = service.addRule({
			cwd: workspaceDir,
			text: 'Never commit secrets',
			scope: 'workspace',
			category: 'pitfall',
			pinned: true,
		});
		expect(state.rules.some((r) => r.text === 'Never commit secrets' && r.pinned)).toBe(true);

		state = service.rollbackToVersion(workspaceDir, 1);
		expect(state.rules).toHaveLength(0);

		service.setWorkspacePaused(workspaceDir, true);
		expect(
			service.getSystemPromptAddition({
				compoundSessionId: compoundId,
				cwd: workspaceDir,
				toolType: 'codex',
			})
		).toBeNull();
	});
});
