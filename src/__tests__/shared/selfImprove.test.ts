import { describe, it, expect } from 'vitest';
import {
	AUTO_REFINE_PROMPT_MARKER,
	buildAutoRefinePrompt,
	computeHeuristicScore,
	detectPlaybookRegression,
	detectUserCorrection,
	formatPlaybookForSystemPrompt,
	isAutoRefinePrompt,
	parseDistillerResponse,
	parseEvaluatorResponse,
	type PlaybookRule,
	type PlaybookSnapshot,
	type TurnEvaluation,
} from '../../shared/selfImprove';

describe('selfImprove shared helpers', () => {
	it('detects implicit user corrections while ignoring normal prompts and auto-refine prompts', () => {
		expect(detectUserCorrection("That didn't work, it still fails").isCorrection).toBe(true);
		expect(detectUserCorrection('Why did this fail?').isCorrection).toBe(true);
		expect(detectUserCorrection('No, keep the button purple').isCorrection).toBe(true);
		expect(detectUserCorrection('You forgot to update the tests').isCorrection).toBe(true);
		expect(detectUserCorrection('Add a new dark mode toggle to settings').isCorrection).toBe(false);
		expect(
			detectUserCorrection(`${AUTO_REFINE_PROMPT_MARKER} Automated verification pass 1/2`)
				.isCorrection
		).toBe(false);
		expect(isAutoRefinePrompt(`${AUTO_REFINE_PROMPT_MARKER} fix lint`)).toBe(true);
	});

	it('formats workspace and global rules into a bounded system prompt appendix', () => {
		expect(formatPlaybookForSystemPrompt([], [])).toBeNull();
		const wsRule: PlaybookRule = {
			id: '1',
			text: 'Run npm run build:main after editing src/main',
			scope: 'workspace',
			category: 'verification',
			createdAt: 1,
			updatedAt: 1,
		};
		const globalRule: PlaybookRule = {
			id: '2',
			text: 'Keep UI changes compact and minimal',
			scope: 'global',
			category: 'style',
			createdAt: 1,
			updatedAt: 1,
		};
		const text = formatPlaybookForSystemPrompt([wsRule], [globalRule]);
		expect(text).toContain('Maestro Auto-Optimize Playbook');
		expect(text).toContain('Workspace Guidelines');
		expect(text).toContain('[verification] Run npm run build:main');
		expect(text).toContain('User Preferences');
		expect(text).toContain('[style] Keep UI changes compact');
	});

	it('builds surgical auto-refine prompts with failed checks and critic gaps', () => {
		const prompt = buildAutoRefinePrompt({
			attempt: 1,
			maxAttempts: 2,
			originalPrompt: 'Build feature X',
			failedChecks: [
				{
					name: 'typecheck',
					command: 'npm run typecheck',
					passed: false,
					durationMs: 1200,
					outputSnippet: 'TS2322: Type string is not assignable to number',
				},
			],
			criticGap: 'Missing unit test coverage',
		});
		expect(isAutoRefinePrompt(prompt)).toBe(true);
		expect(prompt).toContain('1/2');
		expect(prompt).toContain('TS2322');
		expect(prompt).toContain('Missing unit test coverage');
	});

	it('parses fenced and prose-wrapped evaluator and distiller JSON responses', () => {
		const evalRes = parseEvaluatorResponse(
			'```json\n{"score":92,"satisfied":true,"gap":null,"summary":"Clean fix","lessons":["Always run tsc after main edits"]}\n```'
		);
		expect(evalRes).toEqual({
			score: 92,
			satisfied: true,
			gap: null,
			summary: 'Clean fix',
			lessons: ['Always run tsc after main edits'],
		});

		const distillRes = parseDistillerResponse(
			'Here is the updated playbook: {"workspaceRules":[{"text":"Use Node 24 for vitest","category":"verification"}],"globalRules":[{"text":"Prefer concise summaries","category":"style"}],"reason":"Added Node 24 rule"}'
		);
		expect(distillRes).toEqual({
			workspaceRules: [{ text: 'Use Node 24 for vitest', category: 'verification' }],
			globalRules: [{ text: 'Prefer concise summaries', category: 'style' }],
			reason: 'Added Node 24 rule',
		});
	});

	it('detects playbook score regression and selects the highest-scoring baseline snapshot', () => {
		const makeEval = (playbookVersion: number, score: number): TurnEvaluation => ({
			id: `e-${playbookVersion}-${score}`,
			timestamp: Date.now(),
			sessionId: 's1',
			cwd: '/tmp/repo',
			agentType: 'claude-code',
			promptSummary: 'task',
			score,
			checks: [],
			checkPassRate: null,
			refinementAttempt: 0,
			userCorrectionDetected: false,
			summary: 'ok',
			lessons: [],
			playbookVersion,
			source: 'ai',
		});

		const snapshots: PlaybookSnapshot[] = [
			{ version: 1, timestamp: 1, rules: [], reason: 'baseline', avgScoreBefore: 90 },
			{ version: 2, timestamp: 2, rules: [], reason: 'distill v2', avgScoreBefore: 90 },
		];

		const evals: TurnEvaluation[] = [
			makeEval(1, 92),
			makeEval(1, 88),
			makeEval(2, 70),
			makeEval(2, 68),
			makeEval(2, 72),
		];

		const result = detectPlaybookRegression({
			evaluations: evals,
			currentVersion: 2,
			snapshots,
		});
		expect(result.shouldRollback).toBe(true);
		expect(result.targetVersion).toBe(1);
		expect(result.baselineAvg).toBe(90);
		expect(result.currentAvg).toBe(70);

		// Critic-failure heuristic fallback scores (no checks, no user correction) must NOT
		// trigger a false playbook rollback.
		const heuristicFallbackEvals: TurnEvaluation[] = [
			makeEval(1, 92),
			makeEval(1, 88),
			{ ...makeEval(2, 70), source: 'heuristic' },
			{ ...makeEval(2, 68), source: 'heuristic' },
			{ ...makeEval(2, 72), source: 'heuristic' },
		];
		const noRollback = detectPlaybookRegression({
			evaluations: heuristicFallbackEvals,
			currentVersion: 2,
			snapshots,
		});
		expect(noRollback.shouldRollback).toBe(false);
	});

	it('computes deterministic heuristic scores', () => {
		expect(
			computeHeuristicScore({
				exitCode: 0,
				checks: [{ name: 'lint', command: 'npm run lint', passed: true, durationMs: 500 }],
				refinementAttempt: 0,
			})
		).toBeGreaterThanOrEqual(90);

		expect(
			computeHeuristicScore({
				exitCode: 0,
				checks: [{ name: 'lint', command: 'npm run lint', passed: false, durationMs: 500 }],
				refinementAttempt: 1,
			})
		).toBeLessThan(40);
	});
});
