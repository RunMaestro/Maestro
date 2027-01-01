import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SelfImproveService } from '../../../main/self-improve/self-improve-service';
import {
	detectWorkspaceChecks,
	discoverLinkedProjectDirs,
} from '../../../main/self-improve/check-runner';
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

	it('auto-refines when critic identifies a gap with score below 85%', async () => {
		const dispatched: Array<{ prompt: string; attempt: number }> = [];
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
				dispatched.push({ prompt: params.prompt, attempt: params.attempt });
				return true;
			},
			hasCodeChanges: async () => false,
			runEphemeralAi: async () =>
				JSON.stringify({
					score: 78,
					satisfied: false,
					gap: 'Missing empty-state error handling for API failures.',
					summary: 'Implemented core UI but skipped error handling.',
					lessons: [],
				}),
		});

		const compoundId = 'sess-critic-ai-tab-1';
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'claude-code',
			prompt: 'Build the dashboard panel with error handling',
		});
		service.appendTurnOutput(compoundId, 'Built the dashboard panel UI.');
		const exitRes = await service.handleInteractiveTurnExit({
			compoundSessionId: compoundId,
			exitCode: 0,
		});

		expect(exitRes.refined).toBe(true);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0].prompt).toContain('Missing empty-state error handling');
	});

	it('distills playbook immediately on the first turn that produces new lessons', async () => {
		service.configure({
			getProcessManager: () => null,
			getAgentDetector: () => null,
			settingsStore: createMockStore({ selfImproveMode: 'learn' }),
			agentConfigsStore: createMockStore(),
			getUserDataPath: () => userDataDir,
			dispatchContinuation: () => true,
			hasCodeChanges: async () => false,
			runEphemeralAi: async ({ purpose }) => {
				if (purpose === 'eval') {
					return JSON.stringify({
						score: 94,
						satisfied: true,
						gap: null,
						summary: 'Preview launched cleanly.',
						lessons: ['Use preview/vite.config.ts for standalone preview harness'],
					});
				}
				return JSON.stringify({
					workspaceRules: [
						{
							text: 'Use preview/vite.config.ts for standalone preview harness',
							category: 'workflow',
						},
					],
					globalRules: [],
					reason: 'Distilled immediate lesson',
				});
			},
		});

		const compoundId = 'sess-lesson-ai-tab-1';
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'claude-code',
			prompt: 'Start the preview server',
		});
		service.appendTurnOutput(compoundId, 'Started preview server using preview/vite.config.ts.');
		await service.handleInteractiveTurnExit({ compoundSessionId: compoundId, exitCode: 0 });
		await new Promise((r) => setTimeout(r, 25));

		const state = service.getState(workspaceDir);
		expect(state.version).toBe(2);
		expect(state.rules.some((r) => r.text.includes('preview/vite.config.ts'))).toBe(true);
	});

	it('detects nested preview/ package.json typecheck and build checks', () => {
		const previewDir = path.join(workspaceDir, 'preview');
		fs.mkdirSync(previewDir, { recursive: true });
		fs.writeFileSync(
			path.join(previewDir, 'package.json'),
			JSON.stringify({
				scripts: {
					dev: 'vite --port 5179',
					typecheck: 'tsc --noEmit',
					build: 'vite build',
				},
			})
		);

		const checks = detectWorkspaceChecks(workspaceDir);
		expect(checks).toHaveLength(1);
		expect(checks[0]).toMatchObject({
			name: 'preview/typecheck',
			command: '(preview) npm run typecheck',
			bin: 'npm',
			args: ['run', 'typecheck'],
			cwd: previewDir,
		});

		// Fallback to build when no typecheck or test script exists.
		fs.writeFileSync(
			path.join(previewDir, 'package.json'),
			JSON.stringify({
				scripts: {
					dev: 'vite --port 5179',
					build: 'vite build',
				},
			})
		);
		const buildChecks = detectWorkspaceChecks(workspaceDir);
		expect(buildChecks).toHaveLength(1);
		expect(buildChecks[0]).toMatchObject({
			name: 'preview/build',
			command: '(preview) npm run build',
			cwd: previewDir,
		});
	});

	it('discovers linked external repos referenced by preview/vite.config.ts and runs their checks', () => {
		const externalRepo = path.join(tempRoot, 'corva-monorepo-frontend', 'apps', 'fit-analyzer');
		fs.mkdirSync(path.join(externalRepo, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(externalRepo, 'package.json'),
			JSON.stringify({
				scripts: {
					typecheck: 'tsc --noEmit',
					test: 'vitest run',
				},
			})
		);

		const previewDir = path.join(workspaceDir, 'preview');
		fs.mkdirSync(previewDir, { recursive: true });
		fs.writeFileSync(
			path.join(previewDir, 'vite.config.ts'),
			`export default { resolve: { alias: { '@app': '${externalRepo}' } } };`
		);

		const linked = discoverLinkedProjectDirs(workspaceDir);
		expect(linked).toContain(externalRepo);

		const checks = detectWorkspaceChecks(workspaceDir, linked);
		expect(checks.some((c) => c.name === 'fit-analyzer/typecheck' && c.cwd === externalRepo)).toBe(
			true
		);
		expect(checks.some((c) => c.name === 'fit-analyzer/test' && c.cwd === externalRepo)).toBe(true);
	});

	it('in polish-until-great mode, passes live browser screenshot + DOM errors to critic and keeps refining until >= 95%', async () => {
		const dispatched: Array<{ prompt: string; attempt: number }> = [];
		const evalCalls: Array<{ prompt: string; images?: string[] }> = [];
		let evalCount = 0;

		service.configure({
			getProcessManager: () => null,
			getAgentDetector: () => null,
			settingsStore: createMockStore({
				selfImproveMode: 'polish-until-great',
				selfImproveMaxRefinements: 2,
			}),
			agentConfigsStore: createMockStore(),
			getUserDataPath: () => userDataDir,
			dispatchContinuation: (params) => {
				dispatched.push({ prompt: params.prompt, attempt: params.attempt });
				return true;
			},
			hasCodeChanges: async () => false,
			captureBrowserSnapshot: async () => ({
				url: 'https://app.local.corva.ai:8095/app',
				title: 'FIT Analyzer',
				visibleTextSnippet: 'DICKENSON W19D 4H BAD 8.88 ppg',
				brokenImages: evalCount === 0 ? ['/static/media/loader.gif'] : [],
				errorSignals: evalCount === 0 ? ['Visible error text: "Asset unavailable"'] : [],
				screenshotDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
			}),
			runEphemeralAi: async ({ purpose, prompt, images }) => {
				if (purpose === 'eval') {
					evalCalls.push({ prompt, images });
					evalCount += 1;
					if (evalCount === 1) {
						return JSON.stringify({
							score: 88,
							satisfied: true,
							gap: 'Fix broken loader image and false-positive BAD grade on 8.88 ppg',
							summary: 'App runs but has visual and data issues.',
							lessons: [],
						});
					}
					if (evalCount === 2) {
						return JSON.stringify({
							score: 92,
							satisfied: false,
							gap: 'Tighten chart legend alignment and verify shut-in hold calculation',
							summary: 'Data fixed, minor chart polish left.',
							lessons: [],
						});
					}
					return JSON.stringify({
						score: 96,
						satisfied: true,
						gap: null,
						summary: 'Live app and data look accurate and polished.',
						lessons: ['Verify rendered chart values and images in live preview before finishing'],
					});
				}
				return JSON.stringify({
					workspaceRules: [],
					globalRules: [],
					reason: 'noop',
				});
			},
		});

		const compoundId = 'sess-polish-ai-tab-1';
		// Turn 1: scores 88 (< 95) -> dispatches polish pass 1/5
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'antigravity',
			prompt: 'Make FIT Analyzer accurate',
		});
		service.appendTurnOutput(compoundId, 'Updated FIT Analyzer calculation logic.');
		const res1 = await service.handleInteractiveTurnExit({
			compoundSessionId: compoundId,
			exitCode: 0,
		});
		expect(res1.refined).toBe(true);
		expect(evalCalls[0].images).toEqual(['data:image/jpeg;base64,ZmFrZQ==']);
		expect(evalCalls[0].prompt).toContain('STRICT POLISH MODE - target >= 95');
		expect(evalCalls[0].prompt).toContain('Asset unavailable');
		expect(dispatched[0].prompt).toContain('Polish pass 1/5');

		// Turn 2 (polish pass 1): scores 92 (< 95) -> dispatches polish pass 2/5
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'antigravity',
			prompt: dispatched[0].prompt,
		});
		service.appendTurnOutput(compoundId, 'Fixed broken image and false-positive BAD grades.');
		const res2 = await service.handleInteractiveTurnExit({
			compoundSessionId: compoundId,
			exitCode: 0,
		});
		expect(res2.refined).toBe(true);
		expect(dispatched[1].prompt).toContain('Polish pass 2/5');

		// Turn 3 (polish pass 2): scores 96 (>= 95) -> stops cleanly!
		service.noteTurnStarted({
			compoundSessionId: compoundId,
			cwd: workspaceDir,
			toolType: 'antigravity',
			prompt: dispatched[1].prompt,
		});
		service.appendTurnOutput(compoundId, 'Polished chart legend and verified shut-in hold.');
		const res3 = await service.handleInteractiveTurnExit({
			compoundSessionId: compoundId,
			exitCode: 0,
		});
		expect(res3.refined).toBe(false);
		expect(dispatched).toHaveLength(2);
	});

	it('polishNow triggers an on-demand polish pass using live browser telemetry', async () => {
		const dispatched: Array<{ prompt: string; attempt: number }> = [];
		const settings = createMockStore({
			selfImproveMode: 'verify-and-learn',
			selfImproveMaxRefinements: 2,
		});

		service.configure({
			getProcessManager: () => null,
			getAgentDetector: () => null,
			settingsStore: settings,
			agentConfigsStore: createMockStore(),
			getUserDataPath: () => userDataDir,
			dispatchContinuation: (params) => {
				dispatched.push({ prompt: params.prompt, attempt: params.attempt });
				return true;
			},
			runChecks: async () => [],
			captureBrowserSnapshot: async () => ({
				url: 'https://app.local.corva.ai:8095/app',
				title: 'FIT Analyzer',
				visibleTextSnippet: 'Something went wrong',
				brokenImages: [],
				errorSignals: ['Visible error text: "Something went wrong"'],
			}),
			runEphemeralAi: async () =>
				JSON.stringify({
					score: 40,
					satisfied: false,
					gap: 'App crashed with Something went wrong error boundary',
					summary: 'Live app shows crash.',
					lessons: [],
				}),
		});

		const result = await service.polishNow({
			sessionId: 'sess-1',
			tabId: 'tab-1',
			cwd: workspaceDir,
			agentType: 'antigravity',
		});

		expect(result.dispatched).toBe(true);
		expect(settings.get('selfImproveMode')).toBe('polish-until-great');
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0].prompt).toContain('Polish pass 1/5');
		expect(dispatched[0].prompt).toContain('Something went wrong');
	});

	it('prefers the active tab agent for vision critic and falls back when a provider exits non-zero', async () => {
		const { EventEmitter } = await import('events');
		const emitter = new EventEmitter();
		const spawnedCalls: Array<{
			toolType: string;
			args: string[];
			images?: string[];
			hasImagePromptBuilder: boolean;
		}> = [];

		const mockProcessManager = Object.assign(emitter, {
			spawn: (cfg: any) => {
				spawnedCalls.push({
					toolType: cfg.toolType,
					args: cfg.args,
					images: cfg.images,
					hasImagePromptBuilder: Boolean(cfg.imagePromptBuilder),
				});
				queueMicrotask(() => {
					if (cfg.toolType === 'claude-code') {
						// Simulate unauthenticated Claude CLI failing with exit code 1.
						emitter.emit('exit', cfg.sessionId, 1);
						return;
					}
					emitter.emit(
						'data',
						cfg.sessionId,
						JSON.stringify({
							score: 82,
							satisfied: false,
							gap: 'Chart tooltip clips on narrow viewport',
							summary: 'Live screenshot shows clipped tooltip.',
							lessons: [],
						})
					);
					emitter.emit('exit', cfg.sessionId, 0);
				});
				return { success: true };
			},
			kill: vi.fn(),
		});

		const agentsById: Record<string, any> = {
			'claude-code': {
				id: 'claude-code',
				command: 'claude',
				available: true,
				args: [],
				noToolsArgs: ['--tools', ''],
				capabilities: { supportsImageInput: true },
			},
			antigravity: {
				id: 'antigravity',
				command: 'agy',
				available: true,
				args: [],
				readOnlyArgs: ['--settings', '{"deny":["bash"]}'],
				noToolsArgs: ['--settings', '{"deny":["bash","view_file"]}'],
				imagePromptBuilder: (paths: string[]) => `Images: ${paths.join(', ')}`,
				capabilities: { supportsImageInput: true },
			},
		};

		const dispatched: Array<{ prompt: string; attempt: number }> = [];
		service.configure({
			getProcessManager: () => mockProcessManager as any,
			getAgentDetector: () =>
				({
					getAgent: async (id: string) => agentsById[id] ?? null,
				}) as any,
			settingsStore: createMockStore({
				selfImproveMode: 'polish-until-great',
				selfImproveMaxRefinements: 5,
				// Configure utilityAgentId to broken claude-code to test fallback to active antigravity.
				utilityAgentId: 'claude-code',
			}),
			agentConfigsStore: createMockStore(),
			getUserDataPath: () => userDataDir,
			dispatchContinuation: (params) => {
				dispatched.push({ prompt: params.prompt, attempt: params.attempt });
				return true;
			},
			runChecks: async () => [],
			captureBrowserSnapshot: async () => ({
				url: 'https://app.local.corva.ai:8095/app',
				title: 'FIT Analyzer',
				visibleTextSnippet: 'FIT Analyzer',
				brokenImages: [],
				errorSignals: [],
				screenshotDataUrl: 'data:image/jpeg;base64,AAAA',
			}),
		});

		const res = await service.polishNow({
			sessionId: 'sess-1',
			tabId: 'tab-1',
			cwd: workspaceDir,
			agentType: 'antigravity',
		});

		expect(res.dispatched).toBe(true);
		// Tried utilityAgentId (claude-code) -> failed -> fell back to active antigravity!
		expect(spawnedCalls.map((c) => c.toolType)).toEqual(['claude-code', 'antigravity']);
		const agyCall = spawnedCalls[1];
		expect(agyCall.images).toEqual(['data:image/jpeg;base64,AAAA']);
		expect(agyCall.hasImagePromptBuilder).toBe(true);
		// Must NOT pass noToolsArgs when imagePromptBuilder needs view_file to read the screenshot.
		expect(agyCall.args).not.toContain('{"deny":["bash","view_file"]}');
		expect(dispatched[0].prompt).toContain('Chart tooltip clips on narrow viewport');

		// Next eval should skip the cooled-down claude-code provider and call antigravity directly.
		spawnedCalls.length = 0;
		const res2 = await service.polishNow({
			sessionId: 'sess-1',
			tabId: 'tab-1',
			cwd: workspaceDir,
			agentType: 'antigravity',
		});
		expect(res2.dispatched).toBe(true);
		expect(spawnedCalls.map((c) => c.toolType)).toEqual(['antigravity']);
	});
});
