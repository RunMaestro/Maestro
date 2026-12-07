import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	initCueDb,
	closeCueDb,
	getCueDbHandle,
	getPendingEscalation,
	getQueuedEvents,
	recordCueEvent,
	updateCueEventStatus,
	getCueRuntimeGuardHistory,
	recordSusFactorBlock,
	allowSusFactorBlock,
	dismissSusFactorBlock,
	getSusFactorBlock,
	listSusFactorBlocksFiltered,
	persistFanInSource,
	getFanInState,
	removeFanInState,
	claimWebhookDeliveryAndPersistPendingScore,
	listWebhookPendingScores,
} from '../../../main/cue/cue-db';
import { CueRuntimeGuards } from '../../../main/cue/policy/cue-runtime-guards';
import { createCueRunManager } from '../../../main/cue/cue-run-manager';
import { createCueDispatchService } from '../../../main/cue/cue-dispatch-service';
import {
	createCueQueuePersistence,
	DISPATCH_POLICY_KEY,
} from '../../../main/cue/cue-queue-persistence';
import { createCueFanInTracker } from '../../../main/cue/cue-fan-in-tracker';
import { resolveCueSpawnPermissionMode } from '../../../main/cue/cue-spawn-builder';
import { executeCueRunAction } from '../../../main/cue/cue-run-router';
import { CueEscalationGate } from '../../../main/cue/policy/cue-escalation-gate';
import {
	createCuePolicyServiceForDataDir,
	createDefaultSusFactorAdapter,
} from '../../../main/cue/policy/cue-policy-runtime';
import { CueEngine } from '../../../main/cue/cue-engine';
import {
	buildCueTemplateContext,
	buildCueEnvVars,
} from '../../../main/cue/cue-template-context-builder';
import {
	extractWebhookScorableText,
	alignWebhookPayloadToSusFactorBudget,
	renderWebhookBodyText,
} from '../../../main/cue/cue-susfactor';
import {
	createCueNotifyWebhook,
	parseNotifyWebhookUrl,
} from '../../../main/cue/cue-notify-webhook';
import { createCueCleanupService } from '../../../main/cue/cue-cleanup-service';
import { createCueSessionRegistry } from '../../../main/cue/cue-session-registry';
import { removeSubscriptionFromYaml } from '../../../main/cue/cue-self-destruct';
import { createCueTaskScanner, scanTaskFilesNowDetailed } from '../../../main/cue/cue-task-scanner';
import {
	ShellTemplateError,
	substitutePosixQuotedShellTemplateVariables,
	substituteShellTemplateVariables,
} from '../../../shared/shellTemplateVariables';
import {
	createCueEvent,
	type CueEvent,
	type CueRunResult,
	type CueSubscription,
} from '../../../main/cue/cue-types';
import {
	handleCueWebhookRequest,
	registerCueWebhook,
	resetCueWebhookServerForTests,
} from '../../../main/cue/cue-webhook-server';
import { createCueGuardedEmitter } from '../../../main/cue/triggers/cue-guarded-emit';
import { setActiveCueEscalationGate } from '../../../main/cue/policy/cue-policy-runtime';
import { executeCueShell } from '../../../main/cue/cue-shell-executor';

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('PR #2252 engine-runtime remediation regressions', () => {
	let tmpDir: string;
	let prevUserData: string | undefined;

	beforeEach(() => {
		tmpDir = makeTempDir('cue-remediation-');
		prevUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = path.join(tmpDir, 'user-data');
		fs.mkdirSync(process.env.MAESTRO_USER_DATA, { recursive: true });
	});

	afterEach(() => {
		closeCueDb();
		resetCueWebhookServerForTests();
		setActiveCueEscalationGate(null);
		vi.useRealTimers();
		if (prevUserData === undefined) {
			delete process.env.MAESTRO_USER_DATA;
		} else {
			process.env.MAESTRO_USER_DATA = prevUserData;
		}
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	describe('Fix 1: cue-spawn-builder hashes saved YAML subscription and enclosing configHash', () => {
		it('admits approved external permission_mode: full run even when router passes shortened subscription or :output suffix', async () => {
			const projectDir = path.join(tmpDir, 'proj');
			const dataDir = path.join(tmpDir, 'data');
			fs.mkdirSync(path.join(projectDir, '.maestro'), { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });
			initCueDb(undefined, path.join(dataDir, 'cue.db'));

			const yamlText = [
				'settings:',
				'  max_concurrent: 2',
				'subscriptions:',
				'  - name: pr-auto-fix',
				'    event: github.pull_request',
				'    permission_mode: full',
				'    filter:',
				'      action: opened',
				'    prompt: "Fix PR {{CUE_GH_TITLE}}"',
				'    output_prompt: "Summarize what changed"',
				'    pipeline_name: auto-pr',
			].join('\n');
			fs.writeFileSync(path.join(projectDir, '.maestro', 'cue.yaml'), yamlText, 'utf-8');

			const keyFilePath = path.join(dataDir, 'policy.key');
			const runtime = await createCuePolicyServiceForDataDir({
				dataDir,
				policyKeyFilePath: keyFilePath,
				useWorker: false,
			});

			try {
				const evaluation = await runtime.service.evaluateConfig({
					yamlText,
					projectRoot: projectDir,
					chokePoint: 'config-save',
					actorSurface: 'desktop-ui',
				});
				const violation = evaluation.violations.find(
					(v) => v.policyId === 'cue.critical.unattended-full-access'
				);
				expect(violation?.subscriptionHash).toBeTruthy();
				expect(violation?.configHash).toBeTruthy();

				await runtime.service.grantWaiver({
					policyId: 'cue.critical.unattended-full-access',
					scope: 'subscription',
					projectRoot: projectDir,
					subscriptionName: 'pr-auto-fix',
					pipelineName: 'auto-pr',
					subscriptionHash: violation!.subscriptionHash,
					configHash: violation!.configHash,
					durationMs: 60 * 60 * 1000,
					confirmPhrase: 'ALLOW FULL ACCESS pr-auto-fix',
					reason: 'Approved PR automation in trusted repo',
					actorSurface: 'desktop-ui',
				});

				// Router passes a shortened synthetic subscription (omitting filter, output_prompt, pipeline_name)
				const routerSub: CueSubscription = {
					name: 'pr-auto-fix',
					event: 'github.pull_request',
					enabled: true,
					prompt: 'Fix PR {{CUE_GH_TITLE}}',
					permission_mode: 'full',
				};
				const baseConfig = {
					runId: 'run-1',
					session: {
						id: 'sess-1',
						name: 'Worker',
						toolType: 'claude-code' as const,
						cwd: projectDir,
						projectRoot: projectDir,
					},
					subscription: routerSub,
					event: createCueEvent('github.pull_request', 'pr-auto-fix', { title: 'Hello' }),
					promptPath: routerSub.prompt,
					toolType: 'claude-code',
					projectRoot: projectDir,
					templateContext: {
						session: { id: 'sess-1', name: 'Worker', toolType: 'claude-code', cwd: projectDir },
					},
					timeoutMs: 60_000,
					onLog: vi.fn(),
					permissionMode: 'full' as const,
					policyService: runtime.service,
				};

				const mainRes = await resolveCueSpawnPermissionMode(baseConfig);
				expect(mainRes.ok).toBe(true);
				if (mainRes.ok) {
					expect(mainRes.mode).toBe('full');
					expect(mainRes.policyReceiptId).toBeTruthy();
				}

				// Two-phase :output run should also match the saved subscription identity
				const outputRes = await resolveCueSpawnPermissionMode({
					...baseConfig,
					runId: 'run-1-out',
					subscription: { ...routerSub, name: 'pr-auto-fix:output' },
				});
				expect(outputRes.ok).toBe(true);

				// Modifying cue.yaml on disk invalidates the pinned hashes (fail closed)
				const editedYamlText = yamlText.replace('Fix PR', 'Summarize README for PR');
				fs.writeFileSync(path.join(projectDir, '.maestro', 'cue.yaml'), editedYamlText, 'utf-8');
				const driftedRes = await resolveCueSpawnPermissionMode(baseConfig);
				expect(driftedRes.ok).toBe(false);

				// Even after approving the edited Prompt B on disk with a new waiver, a stale
				// queued run carrying the old Prompt A MUST NOT borrow Prompt B's approval.
				const evalB = await runtime.service.evaluateConfig({
					yamlText: editedYamlText,
					projectRoot: projectDir,
					sessionId: 'sess-1',
					chokePoint: 'config-save',
				});
				const violationB = evalB.violations.find(
					(v) => v.policyId === 'cue.critical.unattended-full-access'
				);
				expect(violationB).toBeDefined();
				await runtime.service.grantWaiver({
					policyId: 'cue.critical.unattended-full-access',
					scope: 'once',
					projectRoot: projectDir,
					sessionId: 'sess-1',
					subscriptionName: 'pr-auto-fix',
					subscriptionHash: violationB!.subscriptionHash,
					configHash: violationB!.configHash,
					confirmPhrase: 'ALLOW FULL ACCESS pr-auto-fix',
					reason: 'Approved edited benign prompt B',
					actorSurface: 'desktop-ui',
				});

				const stalePromptARes = await resolveCueSpawnPermissionMode(baseConfig);
				expect(stalePromptARes.ok).toBe(false);
				if (!stalePromptARes.ok) {
					expect(stalePromptARes.message).toContain('no longer matches the saved subscription');
				}

				// Prompt B's once waiver was not consumed by stale Prompt A, so Prompt B still passes.
				const promptBSub: CueSubscription = {
					...routerSub,
					prompt: 'Summarize README for PR {{CUE_GH_TITLE}}',
				};
				const promptBRes = await resolveCueSpawnPermissionMode({
					...baseConfig,
					runId: 'run-2',
					subscription: promptBSub,
					promptPath: promptBSub.prompt,
				});
				expect(promptBRes.ok).toBe(true);
			} finally {
				await runtime.dispose();
			}
		});
	});

	describe('Fix 2: CueRuntimeGuards hydration, chain capacity, and out-of-order usage expiry', () => {
		it('hydrates rolling 24h usage and 1h rate windows from cue_events across restarts', () => {
			const dbPath = path.join(tmpDir, 'cue.db');
			initCueDb(undefined, dbPath);

			const now = Date.now();
			recordCueEvent({
				id: 'run-hist-1',
				type: 'file.changed',
				triggerName: 'sub-a',
				sessionId: 'sess-1',
				subscriptionName: 'sub-a',
				status: 'running',
				payload: '{}',
			});
			updateCueEventStatus('run-hist-1', 'completed', null, {
				streamUsageJson: JSON.stringify({
					inputTokens: 600,
					outputTokens: 400,
					totalCostUsd: 2.5,
				}),
			});
			recordCueEvent({
				id: 'run-hist-1-out',
				type: 'file.changed',
				triggerName: 'sub-a',
				sessionId: 'sess-1',
				subscriptionName: 'sub-a:output',
				status: 'running',
				payload: '{}',
			});
			updateCueEventStatus('run-hist-1-out', 'completed', null, {
				streamUsageJson: JSON.stringify({
					inputTokens: 200,
					outputTokens: 100,
					totalCostUsd: 1.0,
				}),
			});

			const history = getCueRuntimeGuardHistory(now + 1000);
			// Usage includes BOTH main and :output rows; hourly firings excludes :output secondary phase
			expect(history.usageSamples).toHaveLength(2);
			expect(history.firingEvents).toHaveLength(1);

			const freshGuards = new CueRuntimeGuards();
			freshGuards.hydrateFromHistory(
				{
					usageSamples: history.usageSamples.map((s) => {
						const parsed = JSON.parse(s.streamUsageJson) as {
							totalCostUsd: number;
							inputTokens: number;
							outputTokens: number;
						};
						return {
							costUsd: parsed.totalCostUsd,
							totalTokens: parsed.inputTokens + parsed.outputTokens,
							timestamp: s.timestamp,
						};
					}),
					firingTimestamps: history.firingEvents.map((e) => ({
						subKey: `${e.sessionId}\u0000${e.subscriptionName}`,
						timestamp: e.timestamp,
					})),
				},
				now + 1000
			);

			expect(freshGuards.checkDailyBudget({ maxCostUsdPerDay: 3.0, now: now + 1000 }).allowed).toBe(
				false
			);
			expect(freshGuards.checkDailyBudget({ maxTokensPerDay: 1200, now: now + 1000 }).allowed).toBe(
				false
			);
			expect(freshGuards.checkRateLimit('sess-1\u0000sub-a', 1, now + 1000).allowed).toBe(false);
		});

		it('does not evict live capped chain counters when map reaches 10,000 chains', () => {
			const guards = new CueRuntimeGuards();
			const t0 = 1_700_000_000_000;
			// Insert chain-0 first and exhaust its cap of 1
			expect(guards.tryConsumeChainRun('chain-0', 1, t0).allowed).toBe(true);
			expect(guards.tryConsumeChainRun('chain-0', 1, t0 + 1).allowed).toBe(false);

			// Fill remaining 9,999 live slots
			for (let i = 1; i < 10_000; i++) {
				expect(guards.tryConsumeChainRun(`chain-${i}`, 5, t0 + 2).allowed).toBe(true);
			}

			// Existing capped chain-0 must STILL be blocked (never evicted!)
			expect(guards.tryConsumeChainRun('chain-0', 1, t0 + 3).allowed).toBe(false);
			// New chain must be refused when no expired entries exist
			const overflow = guards.tryConsumeChainRun('chain-overflow', 5, t0 + 4);
			expect(overflow.allowed).toBe(false);
			expect(overflow.code).toBe('MAX_CHAIN_RUNS');

			// After TTL expires (>24h), stale entries prune and new chain is admitted
			expect(guards.tryConsumeChainRun('chain-overflow', 5, t0 + 25 * 60 * 60 * 1000).allowed).toBe(
				true
			);
		});

		it('expires out-of-order usage samples by timestamp rather than insertion order', () => {
			const guards = new CueRuntimeGuards();
			const now = 1_700_100_000_000;
			// Record recent sample FIRST, then older sample (>24h old) SECOND
			guards.recordUsage({ costUsd: 1.0, totalTokens: 100, timestamp: now - 1000 }, now);
			guards.recordUsage(
				{ costUsd: 9.0, totalTokens: 900, timestamp: now - 25 * 60 * 60 * 1000 },
				now
			);

			const totals = guards.getDailyUsageTotals(now);
			expect(totals.totalCostUsd).toBeCloseTo(1.0);
			expect(totals.totalTokens).toBe(100);
			expect(totals.sampleCount).toBe(1);
		});
	});

	describe('Fix 3: CueRunManager output_prompt usage, rate-limit wakeup timer, and chain slot release', () => {
		it('charges output_prompt model usage (including failed output phase) to daily budget', async () => {
			const guards = new CueRuntimeGuards();
			let callIdx = 0;
			const manager = createCueRunManager({
				getSessions: () => [
					{ id: 's1', name: 'Agent', toolType: 'claude-code', cwd: tmpDir, projectRoot: tmpDir },
				],
				getSessionSettings: () => ({ max_concurrent: 1, queue_size: 0, max_tokens_per_day: 100 }),
				onCueRun: async (req): Promise<CueRunResult> => {
					callIdx++;
					const isOutput = req.subscriptionName.endsWith(':output');
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Agent',
						subscriptionName: req.subscriptionName,
						event: req.event,
						// Simulate output phase failing AFTER burning 40 tokens
						status: isOutput ? 'failed' : 'completed',
						stdout: isOutput ? '' : 'main output',
						stderr: isOutput ? 'output failed' : '',
						exitCode: isOutput ? 1 : 0,
						durationMs: 10,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
						usage: {
							inputTokens: isOutput ? 30 : 50,
							outputTokens: isOutput ? 10 : 30,
							cacheReadInputTokens: 0,
							cacheCreationInputTokens: 0,
							totalCostUsd: isOutput ? 0.4 : 0.8,
							contextWindow: 200_000,
						},
					};
				},
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				runtimeGuards: guards,
			});

			manager.execute(
				's1',
				'do task',
				createCueEvent('file.changed', 'sub', {}),
				'sub',
				'summarize'
			);
			await manager.whenIdle();

			expect(callIdx).toBe(2);
			const totals = guards.getDailyUsageTotals();
			expect(totals.totalTokens).toBe(120);
			expect(totals.totalCostUsd).toBeCloseTo(1.2);
			// Next run must now be blocked under the 100-token daily cap
			const admitted = manager.execute(
				's1',
				'next',
				createCueEvent('file.changed', 'sub', {}),
				'sub'
			);
			expect(admitted).toBe(false);
		});

		it('schedules a wakeup timer for queued events blocked by hourly rate limit and drains when window opens', async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

			const guards = new CueRuntimeGuards();
			const resolvers: Array<() => void> = [];
			const started: string[] = [];

			const manager = createCueRunManager({
				getSessions: () => [
					{ id: 's1', name: 'Agent', toolType: 'claude-code', cwd: tmpDir, projectRoot: tmpDir },
				],
				getSessionSettings: () => ({
					max_concurrent: 1,
					queue_size: 4,
					max_runs_per_hour: 1,
					timeout_minutes: 120,
				}),
				onCueRun: (req) => {
					started.push(req.prompt);
					return new Promise<CueRunResult>((resolve) => {
						resolvers.push(() =>
							resolve({
								runId: req.runId,
								sessionId: req.sessionId,
								sessionName: 'Agent',
								subscriptionName: req.subscriptionName,
								event: req.event,
								status: 'completed',
								stdout: 'ok',
								stderr: '',
								exitCode: 0,
								durationMs: 10,
								startedAt: new Date().toISOString(),
								endedAt: new Date().toISOString(),
							})
						);
					});
				},
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				runtimeGuards: guards,
			});

			// Run 1 starts immediately (consumes 1/1 hourly slot); Run 2 queues behind busy slot (sub-a vs sub-b not same root, or chained)
			// Pre-populate hourly limit for sub-b by running a chain run so run 2 queues while run 1 holds slot
			guards.recordSubscriptionRunStart('s1\u0000sub-b', Date.now() - 59 * 60 * 1000);
			// Start sub-a to occupy concurrency slot
			expect(
				manager.execute('s1', 'run-1', createCueEvent('file.changed', 'sub-a', {}), 'sub-a')
			).toBe(true);
			// Queue sub-b while slot is full; bypass initial rate check by making sub-b hit rate limit at drain time
			// Actually test exact scenario: sub-a runs (1/1 hourly), second chained sub-a queues while slot full,
			// then run 1 finishes -> drainQueue hits rate limit -> schedules wakeup!
			expect(
				manager.execute(
					's1',
					'run-2-queued',
					createCueEvent('agent.completed', 'sub-a', {}),
					'sub-a',
					undefined,
					1
				)
			).toBe(false); // blocked immediately at execute because rate limit already reached (1/1)!

			// Now test the exact Greptile scenario: max_runs_per_hour = 2, run 1 starts (1/2), run 2 queues (slot full),
			// another run consumes slot 2/2 before run 1 finishes -> drainQueue leaves run 2 queued on rate limit!
			manager.reset();
			guards.reset();
			started.length = 0;
			resolvers.length = 0;

			const manager2 = createCueRunManager({
				getSessions: () => [
					{ id: 's1', name: 'Agent', toolType: 'claude-code', cwd: tmpDir, projectRoot: tmpDir },
				],
				getSessionSettings: () => ({
					max_concurrent: 1,
					queue_size: 4,
					max_runs_per_hour: 2,
					timeout_minutes: 120,
				}),
				onCueRun: (req) => {
					started.push(req.prompt);
					return new Promise<CueRunResult>((resolve) => {
						resolvers.push(() =>
							resolve({
								runId: req.runId,
								sessionId: req.sessionId,
								sessionName: 'Agent',
								subscriptionName: req.subscriptionName,
								event: req.event,
								status: 'completed',
								stdout: 'ok',
								stderr: '',
								exitCode: 0,
								durationMs: 10,
								startedAt: new Date().toISOString(),
								endedAt: new Date().toISOString(),
							})
						);
					});
				},
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				runtimeGuards: guards,
			});

			// Run 1 starts (1/2 hourly starts)
			expect(
				manager2.execute('s1', 'first', createCueEvent('file.changed', 'sub-a', {}), 'sub-a')
			).toBe(true);
			// Run 2 queues behind Run 1 (only 1/2 hourly starts used so far)
			expect(
				manager2.execute('s1', 'second', createCueEvent('file.changed', 'sub-a', {}), 'sub-a')
			).toBe(true);
			// Before Run 1 finishes, hourly window reaches 2/2
			guards.recordSubscriptionRunStart('s1\u0000sub-a', Date.now());
			// Finish Run 1 -> drainQueue sees 2/2 rate limit -> holds 'second' and schedules wakeup!
			resolvers.shift()!();
			await vi.advanceTimersByTimeAsync(10);
			expect(started).toEqual(['first']);

			// Advance past 1 hour: wakeup timer MUST fire and drain 'second' automatically!
			await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 100);
			expect(started).toEqual(['first', 'second']);
			manager2.reset();
		});

		it('releases reserved chain-run slot when execute rejects or evicts queued work', () => {
			const guards = new CueRuntimeGuards();
			const resolvers: Array<() => void> = [];
			const manager = createCueRunManager({
				getSessions: () => [
					{ id: 's1', name: 'Agent', toolType: 'claude-code', cwd: tmpDir, projectRoot: tmpDir },
				],
				getSessionSettings: () => ({ max_concurrent: 1, queue_size: 0, max_chain_runs: 2 }),
				onCueRun: (req) =>
					new Promise<CueRunResult>((resolve) => {
						resolvers.push(() =>
							resolve({
								runId: req.runId,
								sessionId: req.sessionId,
								sessionName: 'Agent',
								subscriptionName: req.subscriptionName,
								event: req.event,
								status: 'completed',
								stdout: 'ok',
								stderr: '',
								exitCode: 0,
								durationMs: 10,
								startedAt: new Date().toISOString(),
								endedAt: new Date().toISOString(),
							})
						);
					}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				runtimeGuards: guards,
			});

			// Root run holds slot 1 and chain slot 1
			guards.tryConsumeChainRun('root-1', 2);
			expect(
				manager.execute('s1', 'busy', createCueEvent('file.changed', 'root', {}), 'root')
			).toBe(true);
			// Descendant arrives while slot full & queue_size: 0 -> rejected; MUST NOT spend chain slot 2!
			const rejected = manager.execute(
				's1',
				'desc-rejected',
				createCueEvent('agent.completed', 'child', {}),
				'child',
				undefined,
				1,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				'root-1'
			);
			expect(rejected).toBe(false);
			expect(guards.getChainRunCount('root-1')).toBe(1);
			manager.reset();
		});
	});

	describe('Fix 5 & 6: SusFactor DB disposition, filtered query, webhook alignment, and template cap', () => {
		it('dismissSusFactorBlock clears allowed fields and listSusFactorBlocksFiltered filters before LIMIT', () => {
			const dbPath = path.join(tmpDir, 'cue.db');
			initCueDb(undefined, dbPath);

			recordSusFactorBlock({
				contentHash: 'h-a',
				subscriptionId: 'sess-A:sub',
				sessionId: 'sess-A',
				subscriptionName: 'sub',
				eventType: 'webhook.received',
				itemRef: 'hook#1',
				url: null,
				score: 0.99,
				threshold: 0.95,
				eventJson: '{}',
				blockedAt: 1000,
			});
			allowSusFactorBlock('sess-A:sub', 'h-a', {
				policyReceiptId: 'rec-1',
				allowedBy: 'alice',
				allowedReason: 'ok',
			});
			const dismissed = dismissSusFactorBlock('sess-A:sub', 'h-a', {
				dismissedBy: 'bob',
			});
			expect(dismissed?.dismissed).toBe(true);
			expect(dismissed?.allowed).toBe(false);
			expect(dismissed?.allowedAt).toBeNull();
			expect(dismissed?.allowedBy).toBeNull();
			expect(dismissed?.allowedReason).toBeNull();
			expect(getSusFactorBlock('sess-A:sub', 'h-a')?.allowed).toBe(false);

			// Add 5 newer blocks for sess-B; filtered query with limit: 1 must still find sess-A
			for (let i = 0; i < 5; i++) {
				recordSusFactorBlock({
					contentHash: `h-b-${i}`,
					subscriptionId: 'sess-B:sub',
					sessionId: 'sess-B',
					subscriptionName: 'sub',
					eventType: 'webhook.received',
					itemRef: `hook#${i}`,
					url: null,
					score: 0.99,
					threshold: 0.95,
					eventJson: '{}',
					blockedAt: 2000 + i,
				});
			}
			const onlyA = listSusFactorBlocksFiltered({ sessionId: 'sess-A', limit: 1 });
			expect(onlyA).toHaveLength(1);
			expect(onlyA[0].sessionId).toBe('sess-A');

			const activeOnly = listSusFactorBlocksFiltered({
				includeAllowed: false,
				includeDismissed: false,
				limit: 10,
			});
			expect(activeOnly.every((r) => !r.dismissed && !r.allowed)).toBe(true);
			expect(activeOnly).toHaveLength(5);
		});

		it('scores the exact rendered prefix for webhook object bodies and respects recorded _susfactorMaxChars upper bound', () => {
			const payloadBody = {
				issue: {
					body: 'INJECTION_BEFORE_TITLE',
					title: 'A'.repeat(2000),
				},
				text: 'EXTRA_UNSCANNED_FIELD',
			};
			const scorable = extractWebhookScorableText({ body: payloadBody });
			const rendered = renderWebhookBodyText({ body: payloadBody });
			expect(scorable).toBe(rendered);
			expect(scorable.slice(0, 120)).toContain('INJECTION_BEFORE_TITLE');

			const aligned = alignWebhookPayloadToSusFactorBudget({ body: payloadBody }, 300);
			expect(aligned.truncated).toBe(true);
			expect(aligned.payload._susfactorMaxChars).toBe(300);

			// Live susfactorMaxChars raised to 20,000 must NOT override the lower recorded 300-char cap!
			const event: CueEvent = createCueEvent('webhook.received', 'hook', aligned.payload);
			const sub: CueSubscription = {
				name: 'hook',
				event: 'webhook.received',
				enabled: true,
				prompt: 'x',
				webhook_body_max_chars: 10_000,
			};
			const ctx = buildCueTemplateContext(event, sub, 'run-1', {
				susfactorEnabled: true,
				susfactorMaxChars: 20_000,
			});
			const expectedPrefix = `${rendered.slice(0, 300)}\n... (truncated)`;
			expect(ctx.webhookBody).toBe(expectedPrefix);
		});
	});

	describe('Fix 7 & 8: cue-webhook-server route-wide header redaction and guarded-emit failure outcome', () => {
		it('redacts custom signature headers from ALL registrations sharing a webhook route', async () => {
			const receivedA: Record<string, string>[] = [];
			const receivedB: Record<string, string>[] = [];
			const u1 = registerCueWebhook({
				id: 'sess-1:sub-a',
				path: 'shared-route',
				secret: 'secret-a',
				signatureHeader: 'x-alpha-proof',
				onDelivery: (d) => {
					receivedA.push(d.headers);
				},
				onLog: vi.fn(),
			});
			const u2 = registerCueWebhook({
				id: 'sess-2:sub-b',
				path: 'shared-route',
				secret: 'secret-b',
				signatureHeader: 'x-beta-proof',
				onDelivery: (d) => {
					receivedB.push(d.headers);
				},
				onLog: vi.fn(),
			});

			try {
				const rawBody = JSON.stringify({ hello: 'world' });
				const crypto = await import('node:crypto');
				const sigA = crypto.createHmac('sha256', 'secret-a').update(rawBody).digest('hex');
				const sigB = crypto.createHmac('sha256', 'secret-b').update(rawBody).digest('hex');

				const req = new EventEmitter() as unknown as http.IncomingMessage & { destroy: () => void };
				req.method = 'POST';
				req.url = '/cue/shared-route';
				req.headers = {
					'x-alpha-proof': `sha256=${sigA}`,
					'x-beta-proof': `sha256=${sigB}`,
					'x-safe-header': 'keep-me',
				};
				req.destroy = () => {};
				queueMicrotask(() => {
					req.emit('data', Buffer.from(rawBody, 'utf8'));
					req.emit('end');
				});
				let status = 0;
				const res = {
					writeHead: (code: number) => {
						status = code;
					},
					end: () => {},
				} as unknown as http.ServerResponse;

				await handleCueWebhookRequest(req, res);
				expect(status).toBe(202);
				expect(receivedA).toHaveLength(1);
				expect(receivedB).toHaveLength(1);
				expect(receivedA[0]['x-alpha-proof']).toBeUndefined();
				expect(receivedA[0]['x-beta-proof']).toBeUndefined();
				expect(receivedB[0]['x-alpha-proof']).toBeUndefined();
				expect(receivedB[0]['x-beta-proof']).toBeUndefined();
				expect(receivedA[0]['x-safe-header']).toBe('keep-me');
			} finally {
				u1();
				u2();
			}
		});

		it('returns dispatch-failed when gate.parkOrBlock rejects so callers can release reservations', async () => {
			setActiveCueEscalationGate({
				parkOrBlock: vi.fn().mockRejectedValue(new Error('SQLITE_BUSY')),
			} as unknown as Parameters<typeof setActiveCueEscalationGate>[0]);

			const registry = createCueSessionRegistry();
			registry.register('s1', {
				config: {
					settings: { susfactor_enabled: true, susfactor_fail_mode: 'escalate' },
					subscriptions: [],
				},
				triggerSources: [],
			});
			const onOutcome = vi.fn();
			const emitter = createCueGuardedEmitter({
				session: {
					id: 's1',
					name: 'Agent',
					toolType: 'claude-code',
					cwd: tmpDir,
					projectRoot: tmpDir,
				},
				subscription: {
					name: 'hook',
					event: 'webhook.received',
					enabled: true,
					prompt: 'check',
				},
				registry,
				enabled: () => true,
				onLog: vi.fn(),
				emit: vi.fn(),
			});

			const outcome = await emitter.emit(
				createCueEvent('webhook.received', 'hook', { body: 'hello' }),
				{
					label: 'webhook.received',
					scorableText: 'hello',
					guard: async (p) => {
						p.onEscalate?.({
							sessionId: 's1',
							subscriptionId: 's1:hook',
							subscriptionName: 'hook',
							event: p.event,
							itemRef: 'hook#1',
							contentHash: 'abc',
							reason: 'api-error',
							detail: '503',
						});
						return false;
					},
					onOutcome,
				}
			);
			expect(outcome).toBe('dispatch-failed');
			expect(onOutcome).toHaveBeenCalledWith('dispatch-failed');
		});

		it('keeps in-flight dedupe gate held when claimWebhookDeliveryAndPersistPendingScore throws so retry cannot spawn duplicate scorer', async () => {
			const dbPath = path.join(tmpDir, 'webhook-fail.db');
			initCueDb(undefined, dbPath);
			// Drop pending scores table so claimWebhookDeliveryAndPersistPendingScore throws after syncScoreBudgetMs
			getCueDbHandle()!.exec('DROP TABLE cue_webhook_pending_scores');

			let deliveryCalls = 0;
			let finishFirstScorer!: () => void;
			let firstAccepted!: () => void;
			const unreg = registerCueWebhook({
				id: 'sess-1:slow-hook',
				path: 'slow-hook',
				secret: 's3cret',
				syncScoreBudgetMs: 15,
				onDelivery: (_delivery, accepted) => {
					deliveryCalls++;
					firstAccepted = accepted;
					return new Promise<void>((resolve) => {
						finishFirstScorer = () => {
							firstAccepted();
							resolve();
						};
					});
				},
				onLog: vi.fn(),
			});

			const makeReq = () => {
				const req = new EventEmitter() as unknown as http.IncomingMessage & {
					destroy: () => void;
				};
				req.method = 'POST';
				req.url = '/cue/slow-hook';
				req.headers = {
					'x-maestro-cue-secret': 's3cret',
					'x-github-delivery': 'deliv-dup-guard-1',
				};
				req.destroy = () => {};
				queueMicrotask(() => {
					req.emit('data', Buffer.from('{}', 'utf8'));
					req.emit('end');
				});
				return req;
			};

			try {
				let status1 = 0;
				await handleCueWebhookRequest(makeReq(), {
					writeHead: (c: number) => {
						status1 = c;
					},
					end: () => {},
				} as unknown as http.ServerResponse);
				// Persist failed after syncScoreBudgetMs -> 500 returned to sender, but scorer 1 is still running!
				expect(status1).toBe(500);
				expect(deliveryCalls).toBe(1);

				// Sender immediately retries with the same delivery ID while scorer 1 is still in flight
				let status2 = 0;
				const retryPromise = handleCueWebhookRequest(makeReq(), {
					writeHead: (c: number) => {
						status2 = c;
					},
					end: () => {},
				} as unknown as http.ServerResponse);

				// Give retry a tick: it MUST wait on the held in-flight gate instead of starting a 2nd scorer
				await new Promise((r) => setTimeout(r, 30));
				expect(deliveryCalls).toBe(1);

				// Now scorer 1 finishes and records the delivery claim; retry wakes up, sees duplicate, and never spawns a 2nd scorer!
				finishFirstScorer();
				await retryPromise;
				expect(deliveryCalls).toBe(1);
				expect(status2).toBe(200);
			} finally {
				unreg();
			}
		});
	});

	describe('Fix 9: cue-notify-webhook enforces one overall deadline across DNS + HTTP POST', () => {
		it('times out a hung DNS lookup within timeoutMs and never starts POST', async () => {
			const logs: string[] = [];
			const fetchSpy = vi.fn();
			const webhook = createCueNotifyWebhook({
				target: parseNotifyWebhookUrl('https://hooks.example.com/in'),
				onLog: (_lvl, msg) => logs.push(msg),
				timeoutMs: 50,
				lookupImpl: () => new Promise(() => {}), // never resolves
				fetchImpl: fetchSpy,
			});

			webhook.send({
				type: 'cue.notify',
				agent: { id: 's1', name: 'A', toolType: 'claude-code' },
				subscription: 'sub',
				pipeline: null,
				runId: 'r1',
				title: 'T',
				message: 'M',
				sticky: false,
			});
			await webhook.flush(500);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(logs.some((m) => m.includes('timed out after 50ms'))).toBe(true);
		});

		it('aborts a trickling HTTP response body when overall timeoutMs elapses', async () => {
			const server = http.createServer((_req, res) => {
				res.writeHead(200, { 'Content-Type': 'text/plain' });
				const iv = setInterval(() => {
					if (!res.destroyed) res.write('x');
				}, 15);
				res.on('close', () => clearInterval(iv));
			});
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
			const port = (server.address() as { port: number }).port;

			try {
				const logs: string[] = [];
				const webhook = createCueNotifyWebhook({
					target: parseNotifyWebhookUrl(`http://127.0.0.1:${port}/hook`, {
						allowPrivateTargets: true,
					}),
					allowPrivateTargets: true,
					timeoutMs: 80,
					onLog: (_lvl, msg) => logs.push(msg),
				});
				webhook.send({
					type: 'cue.notify',
					agent: { id: 's1', name: 'A', toolType: 'claude-code' },
					subscription: 'sub',
					pipeline: null,
					runId: 'r1',
					title: 'T',
					message: 'M',
					sticky: false,
				});
				await webhook.flush(500);
				expect(logs.some((m) => m.includes('timed out after 80ms'))).toBe(true);
			} finally {
				server.close();
			}
		});
	});

	describe('Fix 11 & 12: cue-shell-executor executionStarted and shellTemplateVariables safety', () => {
		it('reports executionStarted: false when child emits error before spawn (missing cwd)', async () => {
			const result = await executeCueShell({
				runId: 'shell-1',
				session: { id: 's1', name: 'A', toolType: 'claude-code', cwd: tmpDir, projectRoot: tmpDir },
				subscription: { name: 'sh', event: 'file.changed', enabled: true, prompt: '' },
				event: createCueEvent('file.changed', 'sh', {}),
				shellCommand: 'echo hi',
				projectRoot: path.join(tmpDir, 'does-not-exist-subdir'),
				templateContext: {
					session: { id: 's1', name: 'A', toolType: 'claude-code', cwd: tmpDir },
				},
				timeoutMs: 5000,
				onLog: vi.fn(),
			});
			expect(result.status).toBe('failed');
			expect(result.executionStarted).toBe(false);
		});

		it('rejects nested command substitution inside double quotes in posix-quoted mode and honors configured maxValueChars', () => {
			const ctx = {
				session: { id: 's1', name: 'A', toolType: 'claude-code', cwd: '/p' },
				cue: { ghTitle: 'hello $(id)', sourceOutput: 'Z'.repeat(50_000) },
			};
			expect(() =>
				substitutePosixQuotedShellTemplateVariables('echo "$(printf {{CUE_GH_TITLE}})"', ctx)
			).toThrow(ShellTemplateError);
			expect(() =>
				substitutePosixQuotedShellTemplateVariables('echo "`printf {{CUE_GH_TITLE}}`"', ctx)
			).toThrow(ShellTemplateError);

			// Closed command substitution BEFORE a normal double-quoted placeholder still succeeds
			const ok = substitutePosixQuotedShellTemplateVariables(
				'echo "$(echo ok)" "{{CUE_GH_TITLE}}"',
				ctx
			);
			expect(ok).toContain("'hello $(id)'");

			// Configured maxValueChars > 32 KiB preserves 50,000-char source output without silent clipping
			const res = substituteShellTemplateVariables('echo {{CUE_SOURCE_OUTPUT}}', ctx, {
				maxValueChars: 60_000,
			});
			expect(res.env.MAESTRO_VAR_CUE_SOURCE_OUTPUT).toHaveLength(50_000);
			expect(res.truncated).toBeUndefined();

			// When a value exceeds the limit, truncation metadata is surfaced explicitly
			const clipped = substituteShellTemplateVariables('echo {{CUE_SOURCE_OUTPUT}}', ctx, {
				maxValueChars: 40_000,
			});
			expect(clipped.env.MAESTRO_VAR_CUE_SOURCE_OUTPUT).toHaveLength(40_000);
			expect(clipped.truncated).toEqual([
				{ name: 'CUE_SOURCE_OUTPUT', originalChars: 50_000, maxChars: 40_000 },
			]);

			// buildCueEnvVars also honors configured maxValueChars
			const envVars = buildCueEnvVars(ctx.cue, { maxValueChars: 60_000 });
			expect(envVars.CUE_SOURCE_OUTPUT).toHaveLength(50_000);
		});
	});

	describe('Fix 14, 15 & 17: fan-in persistence/cleanup, async self-destruct, and task scanner rotation', () => {
		it('persists and restores fan-in status, chainRootId, and parentEventId', () => {
			const dbPath = path.join(tmpDir, 'cue.db');
			initCueDb(undefined, dbPath);

			persistFanInSource({
				ownerSessionId: 'owner-1',
				subscriptionName: 'merge-sub',
				sourceSessionId: 'src-1',
				sourceSessionName: 'Worker 1',
				output: 'failed output',
				truncated: false,
				chainDepth: 2,
				startedAt: 1000,
				completedAt: 1500,
				status: 'failed',
				chainRootId: 'root-xyz',
				parentEventId: 'parent-abc',
			});

			const rows = getFanInState();
			expect(rows).toHaveLength(1);
			expect(rows[0].status).toBe('failed');
			expect(rows[0].chainRootId).toBe('root-xyz');
			expect(rows[0].parentEventId).toBe('parent-abc');

			removeFanInState('owner-1', 'merge-sub');
			expect(getFanInState()).toHaveLength(0);
		});

		it('cleanup service keeps armed tracker timeout across config reload reducing fan_in_timeout_minutes', () => {
			const now = Date.now();
			let configuredTimeoutMs = 30 * 60 * 1000;
			const expired: string[] = [];
			const tracker = {
				getActiveTrackerKeys: () => ['s1\u0000fan'],
				getTrackerCreatedAt: () => now - 3 * 60 * 1000, // 3 minutes old
				expireTracker: (k: string) => expired.push(k),
			} as unknown as Parameters<typeof createCueCleanupService>[0]['fanInTracker'];

			const cleanup = createCueCleanupService({
				fanInTracker: tracker,
				registry: createCueSessionRegistry(),
				getSessions: () => [{ id: 's1' }],
				getSessionTimeoutMs: () => configuredTimeoutMs,
				getFanInTimeoutMs: () => configuredTimeoutMs,
				getCurrentMinute: () => '12:00',
				onLog: vi.fn(),
			});

			// First sweep observes 30m armed timeout (age 3m < 60m -> not evicted)
			expect(cleanup.sweep().fanInEvicted).toBe(0);

			// Reload lowers timeout to 1m (age 3m > 2m live config, but still inside armed 30m window!)
			configuredTimeoutMs = 1 * 60 * 1000;
			expect(cleanup.sweep().fanInEvicted).toBe(0);
			expect(expired).toEqual([]);
		});

		it('self-destruct writes asynchronously atomically and preserves leading comments', async () => {
			const proj = path.join(tmpDir, 'sd-proj');
			fs.mkdirSync(path.join(proj, '.maestro'), { recursive: true });
			const yamlPath = path.join(proj, '.maestro', 'cue.yaml');
			fs.writeFileSync(
				yamlPath,
				[
					'# Pipeline: nightly',
					'subscriptions:',
					'  - name: once-job',
					'    event: time.once',
					'    fire_at: "2026-01-01T00:00:00Z"',
					'    prompt: "run once"',
					'  - name: keep-job',
					'    event: time.heartbeat',
					'    interval_minutes: 10',
					'    prompt: "keep"',
					'',
				].join('\n'),
				'utf-8'
			);

			const res = await removeSubscriptionFromYaml(proj, 'once-job');
			expect(res).toEqual({ removed: true });
			const updated = fs.readFileSync(yamlPath, 'utf-8');
			expect(updated.startsWith('# Pipeline: nightly\n')).toBe(true);
			expect(updated).not.toContain('once-job');
			expect(updated).toContain('keep-job');
		});

		it('task scanner reports truncated for Run Now and rotates polling cursor past maxFiles cap', async () => {
			const proj = path.join(tmpDir, 'tasks-proj');
			fs.mkdirSync(proj, { recursive: true });
			fs.writeFileSync(path.join(proj, 'a.md'), '# empty\n', 'utf-8');
			fs.writeFileSync(path.join(proj, 'b.md'), '# empty\n', 'utf-8');
			fs.writeFileSync(path.join(proj, 'c.md'), '- [ ] real pending task\n', 'utf-8');

			// Run Now with maxFiles: 2 sees a.md & b.md (no tasks) and explicitly signals truncated: true
			const nowRes = scanTaskFilesNowDetailed(proj, '*.md', { maxFiles: 2 });
			expect(nowRes.files).toEqual([]);
			expect(nowRes.truncated).toBe(true);

			// Polling with maxFiles: 2 rotates to c.md on pass 2 so c.md is never starved
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
			const events: CueEvent[] = [];
			const logs: string[] = [];
			const stop = createCueTaskScanner({
				watchGlob: '*.md',
				pollMinutes: 1,
				projectRoot: proj,
				triggerName: 'tasks',
				maxFiles: 2,
				onEvent: (e) => events.push(e),
				onLog: (_lvl, msg) => logs.push(msg),
			});
			try {
				const waitForRealCondition = async (
					predicate: () => boolean,
					label: string,
					timeoutMs = 5_000
				) => {
					const deadline = Date.now() + timeoutMs;
					while (!predicate()) {
						if (Date.now() >= deadline) {
							throw new Error(`Timed out waiting for: ${label}`);
						}
						await new Promise<void>((resolve) => setImmediate(resolve));
					}
				};
				// Pass 1 (initial seed after 2s) scans a.md and b.md. Wait via real
				// setImmediate (not faked vi.waitFor/setInterval) until BOTH the cap
				// log appears AND doScan() finishes registering pollInterval.
				await vi.advanceTimersByTimeAsync(2_100);
				await waitForRealCondition(
					() => logs.some((m) => m.includes('continuing past "b.md"')) && vi.getTimerCount() > 0,
					'pass 1 completion and pollInterval registration'
				);
				expect(events).toHaveLength(0);
				// Pass 2 (after 1m poll) continues past b.md -> scans c.md and emits task.pending!
				await vi.advanceTimersByTimeAsync(60_500);
				await waitForRealCondition(() => events.length === 1, 'pass 2 task.pending event');
				expect(events).toHaveLength(1);
				expect(events[0].payload.filename).toBe('c.md');
			} finally {
				stop();
				vi.useRealTimers();
			}
		});
	});

	describe('Fix 4: CueEngine wires setCueSusFactorDispatchHandler on start and clears on stop', () => {
		it('dispatches an approved quarantined SusFactor block through the live engine and clears handler on stop', async () => {
			const projectDir = path.join(tmpDir, 'eng-proj');
			const dataDir = path.join(tmpDir, 'eng-data');
			fs.mkdirSync(path.join(projectDir, '.maestro'), { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });
			process.env.MAESTRO_USER_DATA = dataDir;
			const dbPath = path.join(dataDir, 'cue.db');
			initCueDb(undefined, dbPath);

			fs.writeFileSync(
				path.join(projectDir, '.maestro', 'cue.yaml'),
				[
					'subscriptions:',
					'  - name: pr-watch',
					'    event: github.pull_request',
					'    repo: owner/repo',
					'    prompt: "Review PR"',
					'',
				].join('\n'),
				'utf-8'
			);

			const ran: string[] = [];
			const engine = new CueEngine({
				getSessions: () => [
					{
						id: 'sess-live',
						name: 'Live Agent',
						toolType: 'claude-code',
						cwd: projectDir,
						projectRoot: projectDir,
					},
				],
				onCueRun: async (req) => {
					ran.push(req.subscriptionName);
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Live Agent',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed',
						stdout: 'done',
						stderr: '',
						exitCode: 0,
						durationMs: 5,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				},
				onLog: vi.fn(),
			});

			const runtime = await createCuePolicyServiceForDataDir({
				dataDir,
				policyKeyFilePath: path.join(dataDir, 'policy.key'),
				useWorker: false,
			});

			try {
				await engine.start('user-toggle');
				const blockHash = 'b'.repeat(64);
				recordSusFactorBlock({
					contentHash: blockHash,
					subscriptionId: 'sess-live:pr-watch',
					sessionId: 'sess-live',
					subscriptionName: 'pr-watch',
					eventType: 'github.pull_request',
					itemRef: 'owner/repo#7',
					url: 'https://github.com/owner/repo/pull/7',
					score: 0.99,
					threshold: 0.95,
					eventJson: JSON.stringify(
						createCueEvent('github.pull_request', 'pr-watch', { number: 7, title: 'Benign PR' })
					),
					blockedAt: Date.now(),
				});

				const adapter = createDefaultSusFactorAdapter(async () => runtime.service);
				const res = await adapter.allowBlock({
					subscriptionId: 'sess-live:pr-watch',
					contentHash: blockHash,
					actorSurface: 'desktop-ui',
					reason: 'Reviewed benign PR',
					dispatch: true,
				});
				expect(res.ok).toBe(true);
				expect(res.dispatched).toBe(true);
				expect(ran).toEqual(['pr-watch']);

				// After engine.stop(), handler is cleared so a new allowBlock does not dispatch
				engine.stop();
				const blockHash2 = 'c'.repeat(64);
				initCueDb(undefined, dbPath);
				recordSusFactorBlock({
					contentHash: blockHash2,
					subscriptionId: 'sess-live:pr-watch',
					sessionId: 'sess-live',
					subscriptionName: 'pr-watch',
					eventType: 'github.pull_request',
					itemRef: 'owner/repo#8',
					url: null,
					score: 0.99,
					threshold: 0.95,
					eventJson: JSON.stringify(
						createCueEvent('github.pull_request', 'pr-watch', { number: 8 })
					),
					blockedAt: Date.now(),
				});
				const resAfterStop = await adapter.allowBlock({
					subscriptionId: 'sess-live:pr-watch',
					contentHash: blockHash2,
					actorSurface: 'desktop-ui',
					reason: 'Reviewed',
					dispatch: true,
				});
				expect(resAfterStop.dispatched).toBe(false);
			} finally {
				engine.stop();
				await runtime.dispose();
			}
		});
	});

	describe('Round 3 review fixes', () => {
		it('checkDailyBudget reports retryAfterMs until oldest 24h sample expires and drainQueue wakes up cleanly', async () => {
			const guards = new CueRuntimeGuards();
			const baseNow = 1_700_000_000_000;
			const dayMs = 24 * 60 * 60 * 1000;

			// Cost cap: oldest sample expires in 5000ms
			guards.recordUsage(
				{ costUsd: 6, totalTokens: 100, timestamp: baseNow - dayMs + 5_000 },
				baseNow
			);
			guards.recordUsage({ costUsd: 5, totalTokens: 100, timestamp: baseNow - 1_000 }, baseNow);
			const costHit = guards.checkDailyBudget({ maxCostUsdPerDay: 10, now: baseNow });
			expect(costHit.allowed).toBe(false);
			expect(costHit.code).toBe('DAILY_COST_CAP_EXCEEDED');
			expect(costHit.retryAfterMs).toBe(5_000);
			expect(costHit.cooldownUntil).toBe(baseNow + 5_000);

			// Exactly at expiration, oldest sample drops and budget is allowed again
			expect(guards.checkDailyBudget({ maxCostUsdPerDay: 10, now: baseNow + 5_000 }).allowed).toBe(
				true
			);

			// Token cap: oldest sample expires in 3000ms
			const tokenGuards = new CueRuntimeGuards();
			tokenGuards.recordUsage(
				{ costUsd: null, totalTokens: 600, timestamp: baseNow - dayMs + 3_000 },
				baseNow
			);
			tokenGuards.recordUsage(
				{ costUsd: null, totalTokens: 500, timestamp: baseNow - 500 },
				baseNow
			);
			const tokenHit = tokenGuards.checkDailyBudget({ maxTokensPerDay: 1_000, now: baseNow });
			expect(tokenHit.allowed).toBe(false);
			expect(tokenHit.code).toBe('DAILY_TOKEN_CAP_EXCEEDED');
			expect(tokenHit.retryAfterMs).toBe(3_000);
			expect(
				tokenGuards.checkDailyBudget({ maxTokensPerDay: 1_000, now: baseNow + 3_000 }).allowed
			).toBe(true);

			// Exercise live CueRunManager drainQueue wakeup when oldest daily budget sample expires
			vi.useFakeTimers();
			try {
				vi.setSystemTime(baseNow);
				const rmGuards = new CueRuntimeGuards();
				rmGuards.recordUsage(
					{ costUsd: 6, totalTokens: 100, timestamp: baseNow - dayMs + 5_000 },
					baseNow
				);
				let finishFirstRun!: () => void;
				const startedPrompts: string[] = [];
				const rm = createCueRunManager({
					getSessions: () => [{ id: 's-budget', name: 'Budget Agent', projectRoot: '/tmp/b' }],
					getSessionSettings: () => ({
						max_concurrent: 1,
						queue_size: 10,
						max_cost_usd_per_day: 10,
					}),
					onCueRun: vi.fn(async (req) => {
						startedPrompts.push(req.prompt);
						if (req.prompt === 'first') {
							await new Promise<void>((resolve) => {
								finishFirstRun = resolve;
							});
						}
						return {
							runId: req.runId,
							sessionId: req.sessionId,
							sessionName: 'Budget Agent',
							subscriptionName: req.subscriptionName,
							event: req.event,
							status: 'completed' as const,
							stdout: 'ok',
							stderr: '',
							exitCode: 0,
							durationMs: 1,
							startedAt: new Date().toISOString(),
							endedAt: new Date().toISOString(),
							usage: req.prompt === 'first' ? { totalCostUsd: 5 } : undefined,
						};
					}),
					onLog: vi.fn(),
					onRunCompleted: vi.fn(),
					onRunStopped: vi.fn(),
					runtimeGuards: rmGuards,
				});

				// First run starts (6 < 10); second run queues behind concurrency slot
				rm.execute('s-budget', 'first', createCueEvent('time.heartbeat', 'hb', {}), 'hb');
				rm.execute('s-budget', 'second', createCueEvent('time.heartbeat', 'hb', {}), 'hb');
				expect(startedPrompts).toEqual(['first']);

				// Complete first run (+$5 -> total $11 >= $10 cap). drainQueue must leave 'second' queued and schedule wakeup.
				finishFirstRun();
				await vi.advanceTimersByTimeAsync(0);
				expect(startedPrompts).toEqual(['first']);

				// Advance clock past the 5_000ms expiration of the oldest $6 sample -> waiting run starts automatically!
				await vi.advanceTimersByTimeAsync(5_100);
				expect(startedPrompts).toEqual(['first', 'second']);
			} finally {
				vi.useRealTimers();
			}
		});

		it('drainQueue parks or drops untimed runtime guard hits instead of stranding queued entries', async () => {
			let resolveFirst!: (res: CueRunResult) => void;
			const removedPersistIds: string[] = [];
			const parkedHits: Array<{ guardKind: string; subscriptionName: string }> = [];
			const guards = new CueRuntimeGuards();

			const makeManager = (withParkCallback: boolean) =>
				createCueRunManager({
					getSessions: () => [{ id: 's1', name: 'Agent 1', projectRoot: '/proj-1' }],
					getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5, max_cost_usd_per_day: 1 }),
					runtimeGuards: guards,
					queuePersistence: {
						persist: () => true,
						remove: (id) => {
							removedPersistIds.push(id);
						},
						clearSession: () => {},
						clearAll: () => {},
						beginRestoreEpoch: () => {},
						persistedIds: () => new Set(),
						restoreAll: () => new Map(),
					},
					...(withParkCallback
						? {
								parkQueuedGuardHit: (hit) => {
									parkedHits.push({
										guardKind: hit.guardKind,
										subscriptionName: hit.subscriptionName,
									});
								},
							}
						: {}),
					onCueRun: async (req) => {
						if (req.prompt === 'first') {
							return await new Promise<CueRunResult>((resolve) => {
								resolveFirst = resolve;
							});
						}
						return {
							runId: req.runId,
							sessionId: req.sessionId,
							sessionName: 'Agent 1',
							subscriptionName: req.subscriptionName,
							event: req.event,
							status: 'completed',
							stdout: '',
							stderr: '',
							exitCode: 0,
							durationMs: 1,
							startedAt: new Date().toISOString(),
							endedAt: new Date().toISOString(),
						};
					},
					onLog: vi.fn(),
					onRunCompleted: vi.fn(),
					onRunStopped: vi.fn(),
				});

			// Case 1: With parkQueuedGuardHit installed, untimed guard splices out & parks
			const rmWithGate = makeManager(true);
			rmWithGate.execute('s1', 'first', createCueEvent('time.heartbeat', 'sub-1'), 'sub-1');
			rmWithGate.execute('s1', 'second', createCueEvent('time.heartbeat', 'sub-1'), 'sub-1');
			expect(rmWithGate.getQueueStatus().get('s1')).toBe(1);

			// Simulate an untimed guard decision (no retryAfterMs)
			const spy = vi.spyOn(guards, 'checkDailyBudget').mockReturnValue({
				allowed: false,
				code: 'DAILY_COST_CAP_EXCEEDED',
				reason: 'Zero budget with no expiring samples',
			});

			resolveFirst({
				runId: 'r1',
				sessionId: 's1',
				sessionName: 'Agent 1',
				subscriptionName: 'sub-1',
				event: createCueEvent('time.heartbeat', 'sub-1'),
				status: 'completed',
				stdout: '',
				stderr: '',
				exitCode: 0,
				durationMs: 1,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			});
			await new Promise<void>((resolve) => setImmediate(resolve));

			expect(rmWithGate.getQueueStatus().size).toBe(0);
			expect(removedPersistIds).toHaveLength(1);
			expect(parkedHits).toEqual([{ guardKind: 'cost_cap', subscriptionName: 'sub-1' }]);

			// Case 2: Without gate, untimed guard splices out & drops cleanly (never strands)
			removedPersistIds.length = 0;
			spy.mockRestore();
			const rmNoGate = makeManager(false);
			rmNoGate.execute('s1', 'first', createCueEvent('time.heartbeat', 'sub-1'), 'sub-1');
			rmNoGate.execute('s1', 'second', createCueEvent('time.heartbeat', 'sub-1'), 'sub-1');
			expect(rmNoGate.getQueueStatus().get('s1')).toBe(1);

			const spy2 = vi.spyOn(guards, 'checkDailyBudget').mockReturnValue({
				allowed: false,
				code: 'DAILY_COST_CAP_EXCEEDED',
				reason: 'Zero budget with no expiring samples',
			});

			resolveFirst({
				runId: 'r2',
				sessionId: 's1',
				sessionName: 'Agent 1',
				subscriptionName: 'sub-1',
				event: createCueEvent('time.heartbeat', 'sub-1'),
				status: 'completed',
				stdout: '',
				stderr: '',
				exitCode: 0,
				durationMs: 1,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			});
			await new Promise<void>((resolve) => setImmediate(resolve));

			expect(rmNoGate.getQueueStatus().size).toBe(0);
			expect(removedPersistIds).toHaveLength(1);
			spy2.mockRestore();
		});

		it('carries dispatching subscription source identity and policy fields through fan-out and queue restore', async () => {
			const dbPath = path.join(tmpDir, 'fanout-policy.db');
			initCueDb(undefined, dbPath);

			const sessions = [
				{ id: 'agent-a', name: 'Agent A', projectRoot: '/proj-a' },
				{ id: 'agent-b', name: 'Agent B', projectRoot: '/proj-b' },
			];
			const subsBySession: Record<string, Record<string, CueSubscription>> = {
				'agent-a': {
					'shared-name': {
						name: 'shared-name',
						event: 'webhook.received',
						enabled: true,
						prompt: 'from A',
						fan_out: ['Agent B'],
						permission_mode: 'readonly',
						webhook_body_max_chars: 2048,
					},
				},
				'agent-b': {
					// Unrelated subscription on B with the same name and permissive settings!
					'shared-name': {
						name: 'shared-name',
						event: 'webhook.received',
						enabled: true,
						prompt: 'unrelated B',
						permission_mode: 'full',
						webhook_body_max_chars: 99999,
					},
				},
			};
			const settingsBySession: Record<
				string,
				{
					max_concurrent: number;
					queue_size: number;
					susfactor_enabled: boolean;
					susfactor_max_chars: number;
				}
			> = {
				'agent-a': {
					max_concurrent: 1,
					queue_size: 5,
					susfactor_enabled: true,
					susfactor_max_chars: 1500,
				},
				'agent-b': {
					max_concurrent: 1,
					queue_size: 5,
					susfactor_enabled: false,
					susfactor_max_chars: 9000,
				},
			};

			const observedRequests: Array<Record<string, unknown>> = [];
			const queuePersistence = createCueQueuePersistence({
				onLog: vi.fn(),
				getSessionTimeoutMs: () => 60_000,
				knownSessionIds: () => new Set(['agent-a', 'agent-b']),
			});

			const runManager = createCueRunManager({
				getSessions: () => sessions,
				getSessionSettings: (id) => settingsBySession[id],
				getSubscription: (id, name) => subsBySession[id]?.[name],
				queuePersistence,
				onCueRun: async (req) => {
					observedRequests.push({
						sessionId: req.sessionId,
						sourceSessionId: req.sourceSessionId,
						sourceProjectRoot: req.sourceProjectRoot,
						permissionMode: req.permissionMode,
						webhookBodyMaxChars: req.webhookBodyMaxChars,
						susfactorEnabled: req.susfactorEnabled,
						susfactorMaxChars: req.susfactorMaxChars,
					});
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Agent B',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed',
						stdout: 'ok',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				},
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});

			const dispatch = createCueDispatchService({
				getSessions: () => sessions,
				getSessionSettings: (id) => settingsBySession[id],
				executeRun: (
					sessionId,
					prompt,
					event,
					subscriptionName,
					pipelineName,
					outputPrompt,
					chainDepth,
					cliOutput,
					action,
					command,
					chainRootId,
					parentEventId,
					notify,
					autoRun,
					turnSettings,
					dispatchPolicy
				) =>
					runManager.execute(
						sessionId,
						prompt,
						event,
						subscriptionName,
						outputPrompt,
						chainDepth,
						cliOutput,
						action,
						command,
						undefined,
						pipelineName,
						chainRootId,
						parentEventId,
						notify,
						autoRun,
						turnSettings,
						undefined,
						dispatchPolicy
					),
				onLog: vi.fn(),
			});

			// 1. Immediate fan-out from A -> B uses A's policy fields, never B's same-named sub
			const subA = subsBySession['agent-a']['shared-name'];
			dispatch.dispatchSubscription(
				'agent-a',
				subA,
				createCueEvent('webhook.received', 'shared-name'),
				'Agent A'
			);
			await new Promise<void>((resolve) => setImmediate(resolve));

			expect(observedRequests).toHaveLength(1);
			expect(observedRequests[0]).toEqual({
				sessionId: 'agent-b',
				sourceSessionId: 'agent-a',
				sourceProjectRoot: '/proj-a',
				permissionMode: 'readonly',
				webhookBodyMaxChars: 2048,
				susfactorEnabled: true,
				susfactorMaxChars: 1500,
			});

			// 2. Drained / persisted fan-out entry round-trips dispatchPolicy through cue_event_queue
			runManager.setDraining(true);
			dispatch.dispatchSubscription(
				'agent-a',
				subA,
				createCueEvent('webhook.received', 'shared-name'),
				'Agent A'
			);
			runManager.persistQueueForRestart(Date.now());
			runManager.discardInMemory();
			runManager.setDraining(false);

			const restored = queuePersistence.restoreAll();
			expect(restored).not.toBeNull();
			const bEntries = restored!.get('agent-b') ?? [];
			expect(bEntries).toHaveLength(1);
			expect(
				(bEntries[0].event as unknown as Record<string, unknown>).maestroDispatchPolicy
			).toBeUndefined();
			expect(bEntries[0].dispatchPolicy).toMatchObject({
				sourceSessionId: 'agent-a',
				sourceProjectRoot: '/proj-a',
				permissionMode: 'readonly',
				webhookBodyMaxChars: 2048,
				susfactorEnabled: true,
				susfactorMaxChars: 1500,
			});

			// Re-executing the restored entry preserves A's policy even if A's config is now gone!
			delete subsBySession['agent-a'];
			runManager.execute(
				'agent-b',
				bEntries[0].prompt,
				bEntries[0].event,
				bEntries[0].subscriptionName,
				bEntries[0].outputPrompt,
				bEntries[0].chainDepth,
				bEntries[0].cliOutput,
				bEntries[0].action,
				bEntries[0].command,
				bEntries[0].queuedAt,
				undefined,
				bEntries[0].chainRootId,
				bEntries[0].parentEventId,
				bEntries[0].notify,
				bEntries[0].autoRun,
				bEntries[0].turnSettings,
				true,
				bEntries[0].dispatchPolicy
			);
			await new Promise<void>((resolve) => setImmediate(resolve));

			expect(observedRequests).toHaveLength(2);
			expect(observedRequests[1]).toEqual({
				sessionId: 'agent-b',
				sourceSessionId: 'agent-a',
				sourceProjectRoot: '/proj-a',
				permissionMode: 'readonly',
				webhookBodyMaxChars: 2048,
				susfactorEnabled: true,
				susfactorMaxChars: 1500,
			});
		});

		it('prevents stale CueEngine.start() from initializing sessions after stop()+start() during reconcileInFlight()', async () => {
			const projectDir = path.join(tmpDir, 'race-proj');
			const dataDir = path.join(tmpDir, 'race-data');
			fs.mkdirSync(path.join(projectDir, '.maestro'), { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });
			process.env.MAESTRO_USER_DATA = dataDir;
			initCueDb(undefined, path.join(dataDir, 'cue.db'));

			fs.writeFileSync(
				path.join(projectDir, '.maestro', 'cue.yaml'),
				[
					'subscriptions:',
					'  - name: boot-job',
					'    event: app.startup',
					'    prompt: "hello"',
					'',
				].join('\n'),
				'utf-8'
			);

			let resolveFirstReconcile!: () => void;
			let signalReconcileEntered!: () => void;
			const reconcileEntered = new Promise<void>((resolve) => {
				signalReconcileEntered = resolve;
			});
			let reconcileCalls = 0;
			const fakeGate = {
				reconcileInFlight: vi.fn(async () => {
					reconcileCalls++;
					if (reconcileCalls === 1) {
						signalReconcileEntered();
						await new Promise<void>((resolve) => {
							resolveFirstReconcile = resolve;
						});
					}
					return { completed: 0, reverted: 0, expired: 0 };
				}),
				expireStale: vi.fn(() => 0),
				parkOrBlock: vi.fn(async () => ({ outcome: 'blocked' as const })),
			};

			const logs: string[] = [];
			const engine = new CueEngine({
				getSessions: () => [
					{
						id: 'sess-race',
						name: 'Race Agent',
						toolType: 'claude-code',
						cwd: projectDir,
						projectRoot: projectDir,
					},
				],
				onCueRun: vi.fn(async (req) => ({
					runId: req.runId,
					sessionId: req.sessionId,
					sessionName: 'Race Agent',
					subscriptionName: req.subscriptionName,
					event: req.event,
					status: 'completed' as const,
					stdout: '',
					stderr: '',
					exitCode: 0,
					durationMs: 1,
					startedAt: new Date().toISOString(),
					endedAt: new Date().toISOString(),
				})),
				onLog: (_lvl, msg) => logs.push(msg),
				escalationGate: fakeGate as unknown as ConstructorParameters<
					typeof CueEngine
				>[0]['escalationGate'],
			});

			try {
				const firstStart = engine.start('user-toggle');
				// Race reconciliation entry against early start() exit so we fail fast if start() returns early
				const entered = await Promise.race([
					reconcileEntered.then(() => 'entered' as const),
					firstStart.then(() => 'exited-early' as const),
				]);
				if (entered !== 'entered') {
					throw new Error('CueEngine.start() returned before entering reconcileInFlight()');
				}

				// Stop and start a new engine generation while first start is still awaiting reconcileInFlight
				engine.stop();
				await engine.start('user-toggle');

				// Now let the stale first start resume
				resolveFirstReconcile();
				await firstStart;

				const initLogs = logs.filter((m) => m.includes('Initialized session "Race Agent"'));
				expect(initLogs).toHaveLength(1);
				expect(logs.some((m) => m.includes('already-initialized session'))).toBe(false);
			} finally {
				engine.stop();
			}
		});

		it('retries persisted pending webhook scores once a late-loading session becomes live without double-scoring', async () => {
			const prevWebhookPort = process.env.MAESTRO_CUE_WEBHOOK_PORT;
			const lateDir = path.join(tmpDir, 'late-webhook-proj');
			const dataDir = path.join(tmpDir, 'late-webhook-data');
			fs.mkdirSync(path.join(lateDir, '.maestro'), { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });
			process.env.MAESTRO_USER_DATA = dataDir;
			process.env.MAESTRO_CUE_WEBHOOK_PORT = '0';
			const dbPath = path.join(dataDir, 'cue.db');
			initCueDb(undefined, dbPath);

			fs.writeFileSync(
				path.join(lateDir, '.maestro', 'cue.yaml'),
				[
					'subscriptions:',
					'  - name: late-hook',
					'    event: webhook.received',
					'    webhook:',
					'      path: late-hook-path',
					'      secret: top-secret-value-1234',
					'    prompt: "Process webhook"',
					'',
				].join('\n'),
				'utf-8'
			);

			// Seed a persisted pending webhook score for an agent not yet loaded at startup
			claimWebhookDeliveryAndPersistPendingScore('late-hook-path#sess-late:late-hook', 'deliv-1', {
				path: 'late-hook-path',
				deliveryId: 'deliv-1',
				sessionId: 'sess-late',
				subscriptionName: 'late-hook',
				deliveryJson: JSON.stringify({
					path: 'late-hook-path',
					event: 'push',
					deliveryId: 'deliv-1',
					receivedAt: new Date().toISOString(),
					headers: {},
					body: { ok: true },
					rawBody: '{"ok":true}',
				}),
				receivedAt: Date.now(),
			});

			let liveSessions: Array<{
				id: string;
				name: string;
				toolType: 'claude-code';
				cwd: string;
				projectRoot: string;
			}> = [];
			const ranDeliveries: string[] = [];
			const engine = new CueEngine({
				getSessions: () => liveSessions,
				onCueRun: async (req) => {
					ranDeliveries.push(String(req.event.payload?.delivery_id ?? 'unknown'));
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Late Agent',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed',
						stdout: 'done',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				},
				onLog: vi.fn(),
			});

			try {
				// Start engine with 0 sessions loaded: pending row stays on disk
				await engine.start('user-toggle');
				expect(listWebhookPendingScores()).toHaveLength(1);
				expect(ranDeliveries).toEqual([]);

				// Now agent loads after startup; overlapping refreshSession calls replay once without double-scoring
				liveSessions = [
					{
						id: 'sess-late',
						name: 'Late Agent',
						toolType: 'claude-code',
						cwd: lateDir,
						projectRoot: lateDir,
					},
				];
				await Promise.all([
					engine.refreshSession('sess-late', lateDir),
					engine.refreshSession('sess-late', lateDir),
				]);

				const deadline = Date.now() + 5_000;
				while (listWebhookPendingScores().length > 0 && Date.now() < deadline) {
					await new Promise<void>((resolve) => setTimeout(resolve, 25));
				}

				expect(listWebhookPendingScores()).toHaveLength(0);
				expect(ranDeliveries).toEqual(['deliv-1']);
			} finally {
				engine.stop();
				if (prevWebhookPort === undefined) delete process.env.MAESTRO_CUE_WEBHOOK_PORT;
				else process.env.MAESTRO_CUE_WEBHOOK_PORT = prevWebhookPort;
			}
		});

		it('fan-in resolveMergedLineage keeps chainRootId and parentEventId from the same source completion', () => {
			const dispatched: Array<{ chainRootId?: string; parentEventId?: string }> = [];
			const tracker = createCueFanInTracker({
				onLog: vi.fn(),
				getSessions: () => [
					{
						id: 'src-1',
						name: 'Source 1',
						toolType: 'claude-code',
						cwd: '/p1',
						projectRoot: '/p1',
					},
					{
						id: 'src-2',
						name: 'Source 2',
						toolType: 'claude-code',
						cwd: '/p2',
						projectRoot: '/p2',
					},
				],
				dispatchSubscription: (
					_owner,
					_sub,
					_event,
					_srcName,
					_depth,
					_override,
					chainRootId,
					parentEventId
				) => {
					dispatched.push({ chainRootId, parentEventId });
					return 1;
				},
			});

			const sub: CueSubscription = {
				name: 'merge-two-chains',
				event: 'agent.completed',
				source_session: ['Source 1', 'Source 2'],
				enabled: true,
				prompt: 'merge',
			};

			// Source 1 from Chain A, Source 2 from independent Chain B
			tracker.handleCompletion('owner', {}, sub, ['Source 1', 'Source 2'], 'src-1', 'Source 1', {
				sessionName: 'Source 1',
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'from A',
				chainDepth: 1,
				chainRootId: 'root-chain-A',
				parentRunId: 'run-chain-A',
			});
			tracker.handleCompletion('owner', {}, sub, ['Source 1', 'Source 2'], 'src-2', 'Source 2', {
				sessionName: 'Source 2',
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'from B',
				chainDepth: 1,
				chainRootId: 'root-chain-B',
				parentRunId: 'run-chain-B',
			});

			expect(dispatched).toEqual([{ chainRootId: 'root-chain-B', parentEventId: 'run-chain-B' }]);

			// Also verify when the newer completion supplies ONLY chainRootId (no parentRunId):
			// dispatch MUST inherit that root with parentEventId === undefined (not the older completion's parent).
			dispatched.length = 0;
			tracker.handleCompletion('owner', {}, sub, ['Source 1', 'Source 2'], 'src-1', 'Source 1', {
				sessionName: 'Source 1',
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'older with parent',
				chainDepth: 1,
				chainRootId: 'root-older',
				parentRunId: 'parent-older',
			});
			tracker.handleCompletion('owner', {}, sub, ['Source 1', 'Source 2'], 'src-2', 'Source 2', {
				sessionName: 'Source 2',
				status: 'completed',
				exitCode: 0,
				durationMs: 10,
				stdout: 'newer root only',
				chainDepth: 1,
				chainRootId: 'root-newer-only',
			});
			expect(dispatched).toEqual([{ chainRootId: 'root-newer-only', parentEventId: undefined }]);
		});
	});

	describe('Round 4 review fixes', () => {
		it('applies stricter post-dispatch permission_mode tightening to queued runs', async () => {
			let finishBlocker!: () => void;
			let livePermissionMode: 'full' | 'readonly' = 'full';
			const observedModes: Array<string | undefined> = [];

			const rm = createCueRunManager({
				getSessions: () => [{ id: 'sess-a', name: 'Agent A', projectRoot: '/tmp/proj-a' }],
				getSessionSettings: () => ({ max_concurrent: 1, queue_size: 10 }),
				getSubscription: (_sid, name) =>
					name === 'watch-pr'
						? {
								name: 'watch-pr',
								event: 'file.changed',
								prompt: 'run',
								enabled: true,
								permission_mode: livePermissionMode,
							}
						: undefined,
				onCueRun: vi.fn(async (req) => {
					observedModes.push(req.permissionMode);
					if (req.prompt === 'blocker') {
						await new Promise<void>((resolve) => {
							finishBlocker = resolve;
						});
					}
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Agent A',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'ok',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});

			rm.execute(
				'sess-a',
				'blocker',
				createCueEvent('file.changed', 'watch-pr', {}),
				'watch-pr',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 'sess-a', permissionMode: 'full' }
			);
			rm.execute(
				'sess-a',
				'queued-work',
				createCueEvent('file.changed', 'watch-pr', {}),
				'watch-pr',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 'sess-a', permissionMode: 'full' }
			);

			// Tighten subscription to readonly BEFORE the queued run starts
			livePermissionMode = 'readonly';
			finishBlocker();
			await new Promise<void>((resolve) => setTimeout(resolve, 20));

			expect(observedModes).toEqual(['full', 'readonly']);
		});

		it('rechecks lowered live max_runs_per_hour, preserves session-level cap fallback, and scopes hourly rate accounting to source subscription identity', async () => {
			// 1. Dispatch service captures session-level max_runs_per_hour when subscription has no override
			const capturedPolicies: Array<Record<string, unknown> | undefined> = [];
			const dispatcher = createCueDispatchService({
				getSessions: () => [
					{ id: 'sess-a', name: 'Agent A', projectRoot: '/tmp/a' },
					{ id: 'sess-b', name: 'Agent B', projectRoot: '/tmp/b' },
				],
				getSessionSettings: (id) => (id === 'sess-a' ? { max_runs_per_hour: 1 } : {}),
				executeRun: (
					_sid,
					_prompt,
					_event,
					_subName,
					_pipeline,
					_outPrompt,
					_depth,
					_cliOut,
					_action,
					_cmd,
					_root,
					_parent,
					_notify,
					_autoRun,
					_turn,
					dispatchPolicy
				) => {
					capturedPolicies.push(dispatchPolicy as Record<string, unknown> | undefined);
					return true;
				},
				onLog: vi.fn(),
			});
			dispatcher.dispatchSubscription(
				'sess-a',
				{
					name: 'review',
					event: 'file.changed',
					prompt: 'check',
					enabled: true,
					fan_out: ['Agent B'],
				},
				createCueEvent('file.changed', 'review', {}),
				'Agent A'
			);
			expect(capturedPolicies[0]).toMatchObject({
				sourceSessionId: 'sess-a',
				maxRunsPerHour: 1,
			});

			// 2. Live lowered cap (10 -> 1) blocks queued second run; source A and source B targeting C have separate hourly counters
			const guards = new CueRuntimeGuards();
			let liveCapA = 10;
			const started: string[] = [];
			let finishRun1!: () => void;
			const rm = createCueRunManager({
				getSessions: () => [
					{ id: 'sess-a', name: 'Agent A', projectRoot: '/tmp/a' },
					{ id: 'sess-b', name: 'Agent B', projectRoot: '/tmp/b' },
					{ id: 'sess-c', name: 'Agent C', projectRoot: '/tmp/c' },
				],
				getSessionSettings: () => ({ max_concurrent: 1, queue_size: 10 }),
				getSubscription: (sid, name) => {
					if (name !== 'review') return undefined;
					if (sid === 'sess-a') {
						return {
							name: 'review',
							event: 'file.changed',
							prompt: 'from A',
							enabled: true,
							max_runs_per_hour: liveCapA,
						};
					}
					if (sid === 'sess-b') {
						return {
							name: 'review',
							event: 'file.changed',
							prompt: 'from B',
							enabled: true,
							max_runs_per_hour: 1,
						};
					}
					return undefined;
				},
				onCueRun: vi.fn(async (req) => {
					started.push(req.prompt);
					if (req.prompt === 'A-1') {
						await new Promise<void>((resolve) => {
							finishRun1 = resolve;
						});
					}
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Agent C',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'ok',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
				runtimeGuards: guards,
			});

			// A starts #1 targeting C (cap 10), queues #2 targeting C with snapshot cap 10
			rm.execute(
				'sess-c',
				'A-1',
				createCueEvent('file.changed', 'review', {}),
				'review',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 'sess-a', maxRunsPerHour: 10 }
			);
			rm.execute(
				'sess-c',
				'A-2',
				createCueEvent('file.changed', 'review', {}),
				'review',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 'sess-a', maxRunsPerHour: 10 }
			);
			// Lower A's live cap to 1 before A-1 completes -> A-2 must wait instead of running!
			liveCapA = 1;
			finishRun1();
			await new Promise<void>((resolve) => setTimeout(resolve, 20));
			expect(started).toEqual(['A-1']);

			// B also owns 'review' with cap 1 targeting C -> A-1 must NOT have exhausted B's allowance!
			rm.execute(
				'sess-c',
				'B-1',
				createCueEvent('file.changed', 'review', {}),
				'review',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 'sess-b', maxRunsPerHour: 1 }
			);
			await new Promise<void>((resolve) => setTimeout(resolve, 20));
			expect(started).toEqual(['A-1', 'B-1']);
		});

		it('evaluates unattended full-access waiver against the dispatching agent identity during cross-project fan-out', async () => {
			const dirA = path.join(tmpDir, 'fanout-waiver-a');
			const dirB = path.join(tmpDir, 'fanout-waiver-b');
			const dataDir = path.join(tmpDir, 'fanout-waiver-data');
			fs.mkdirSync(path.join(dirA, '.maestro'), { recursive: true });
			fs.mkdirSync(path.join(dirB, '.maestro'), { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });
			process.env.MAESTRO_USER_DATA = dataDir;
			initCueDb(undefined, path.join(dataDir, 'cue.db'));

			const subDef: CueSubscription = {
				name: 'gh-fanout',
				event: 'github.pull_request',
				permission_mode: 'full',
				prompt: 'review pr',
				enabled: true,
			};
			fs.writeFileSync(
				path.join(dirA, '.maestro', 'cue.yaml'),
				[
					'subscriptions:',
					'  - name: gh-fanout',
					'    event: github.pull_request',
					'    permission_mode: full',
					'    prompt: "review pr"',
					'',
				].join('\n'),
				'utf-8'
			);

			const runtime = await createCuePolicyServiceForDataDir({
				dataDir,
				policyKeyFilePath: path.join(dataDir, 'policy.key'),
				useWorker: false,
			});
			try {
				const subHash = runtime.service.computeSubscriptionHash(subDef, { projectRoot: dirA });
				await runtime.service.grantWaiver({
					policyId: 'cue.critical.unattended-full-access',
					scope: 'subscription',
					durationMs: 60 * 60_000,
					actorSurface: 'desktop-ui',
					reason: 'Explicit approval for agent A fan-out subscription',
					confirmPhrase: 'ALLOW FULL ACCESS gh-fanout',
					projectRoot: dirA,
					sessionId: 'sess-a',
					subscriptionName: 'gh-fanout',
					subscriptionHash: subHash,
				});

				const capturedPromptConfigs: Array<Record<string, unknown>> = [];
				await executeCueRunAction(
					{
						executeCuePrompt: vi.fn(async (cfg) => {
							capturedPromptConfigs.push(cfg as unknown as Record<string, unknown>);
							const perm = await resolveCueSpawnPermissionMode({
								...cfg,
								policyService: runtime.service,
							});
							expect(perm).toMatchObject({ ok: true, mode: 'full' });
							return {
								runId: cfg.runId,
								sessionId: cfg.session.id,
								sessionName: cfg.session.name,
								subscriptionName: cfg.subscription.name,
								event: cfg.event,
								status: 'completed' as const,
								stdout: 'ok',
								stderr: '',
								exitCode: 0,
								durationMs: 1,
								startedAt: new Date().toISOString(),
								endedAt: new Date().toISOString(),
							};
						}),
						executeCueShell: vi.fn(),
						executeCueCli: vi.fn(),
						stopCueRun: vi.fn(),
						findSession: (id) =>
							id === 'sess-a'
								? {
										id: 'sess-a',
										name: 'Owner A',
										toolType: 'claude-code',
										cwd: dirA,
										projectRoot: dirA,
									}
								: id === 'sess-b'
									? {
											id: 'sess-b',
											name: 'Target B',
											toolType: 'claude-code',
											cwd: dirB,
											projectRoot: dirB,
										}
									: undefined,
						sshStore: { getSshRemotes: () => [] },
						getAgentConfigValues: () => ({}),
						onLog: vi.fn(),
						onNotify: vi.fn(),
					},
					{
						runId: 'run-fanout-waiver',
						sessionId: 'sess-b',
						prompt: 'review pr',
						subscriptionName: 'gh-fanout',
						event: createCueEvent('github.pull_request', 'gh-fanout', { number: 12 }),
						timeoutMs: 30_000,
						permissionMode: 'full',
						sourceSessionId: 'sess-a',
						sourceProjectRoot: dirA,
					}
				);

				expect(capturedPromptConfigs).toHaveLength(1);
				expect(capturedPromptConfigs[0].projectRoot).toBe(dirB);
				expect(capturedPromptConfigs[0].policySessionId).toBe('sess-a');
				expect(capturedPromptConfigs[0].policyProjectRoot).toBe(dirA);
			} finally {
				await runtime.dispose();
			}
		});

		it('applies captured sourceOutputMaxChars before falling back to liveSub when liveSub loses its cap', async () => {
			const promptsSeen: string[] = [];
			const rm = createCueRunManager({
				getSessions: () => [{ id: 'sess-o', name: 'Output Agent', projectRoot: '/tmp/o' }],
				getSessionSettings: () => ({ max_concurrent: 2 }),
				getSubscription: () => ({
					name: 'out-sub',
					event: 'file.changed',
					prompt: 'main',
					enabled: true,
					// Live subscription lost its explicit source_output_max_chars cap
				}),
				onCueRun: vi.fn(async (req) => {
					promptsSeen.push(req.prompt);
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Output Agent',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'X'.repeat(500),
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});

			rm.execute(
				'sess-o',
				'main',
				createCueEvent('file.changed', 'out-sub', {}),
				'out-sub',
				'summarize output',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ sourceSessionId: 'sess-o', sourceOutputMaxChars: 40 }
			);

			await new Promise<void>((resolve) => setTimeout(resolve, 30));
			expect(promptsSeen).toHaveLength(2);
			expect(promptsSeen[1]).toContain('X'.repeat(40));
			expect(promptsSeen[1]).not.toContain('X'.repeat(60));
		});

		it('carries hit.dispatchPolicy through escalation park, approval, and queue restore', async () => {
			const dataDir = path.join(tmpDir, 'esc-policy-data');
			fs.mkdirSync(dataDir, { recursive: true });
			process.env.MAESTRO_USER_DATA = dataDir;
			initCueDb(undefined, path.join(dataDir, 'cue.db'));
			const runtime = await createCuePolicyServiceForDataDir({
				dataDir,
				policyKeyFilePath: path.join(dataDir, 'policy.key'),
				useWorker: false,
			});
			try {
				const gate = new CueEscalationGate({ policyService: runtime.service });
				const parked = await gate.parkEscalation({
					policyId: 'cue.risk.cost-or-rate-cap-bypass',
					tier: 2,
					chokePoint: 'execute',
					sessionId: 'sess-b',
					subscriptionName: 'fanout-readonly',
					projectRoot: '/tmp/proj-a',
					event: createCueEvent('file.changed', 'fanout-readonly', {}),
					dispatchContext: {
						prompt: 'do readonly work',
						projectRoot: '/tmp/proj-a',
						guardKind: 'rate_limit',
						dispatchPolicy: {
							sourceSessionId: 'sess-a',
							sourceProjectRoot: '/tmp/proj-a',
							permissionMode: 'readonly',
						},
					},
					violation: {
						policyId: 'cue.risk.cost-or-rate-cap-bypass',
						tier: 2,
						chokePoint: 'execute',
						message: 'Rate limit exceeded',
						overridable: true,
						allowedScopes: ['once', 'duration'],
						requireConfirmPhrase: false,
						requireReason: false,
					},
					guardKind: 'rate_limit',
				});
				const approved = await gate.approveEscalation({
					escalationId: parked.escalation.escalationId,
					correlationToken: parked.escalation.correlationToken,
					scope: 'once',
					actorSurface: 'desktop-ui',
				});
				expect(approved.ok).toBe(true);

				const persistence = createCueQueuePersistence({
					onLog: vi.fn(),
					getSessionTimeoutMs: () => 30 * 60_000,
					knownSessionIds: () => new Set(['sess-a', 'sess-b']),
				});
				const restored = persistence.restoreAll(
					new Set([`esc-q-${parked.escalation.escalationId}`])
				);
				const entries = restored?.get('sess-b') ?? [];
				expect(entries).toHaveLength(1);
				expect(entries[0].dispatchPolicy).toEqual({
					sourceSessionId: 'sess-a',
					sourceProjectRoot: '/tmp/proj-a',
					permissionMode: 'readonly',
				});
			} finally {
				await runtime.dispose();
			}
		});

		it('hydrates self-owned agent.completed firings to owner B while preserving upstream A for {{fromAgent}}', async () => {
			const dbPath = path.join(tmpDir, 'cue-self-owned-hydration.db');
			initCueDb(undefined, dbPath);

			const subB: CueSubscription = {
				name: 'review',
				event: 'agent.completed',
				source_session: ['Agent A'],
				prompt: 'review output from {{fromAgent}}',
				max_runs_per_hour: 1,
				enabled: true,
			};
			const sessions = [
				{ id: 'sess-a', name: 'Agent A', projectRoot: '/tmp/a' },
				{ id: 'sess-b', name: 'Agent B', projectRoot: '/tmp/b' },
			];
			const seenFromAgents: string[] = [];
			const rm = createCueRunManager({
				getSessions: () => sessions,
				getSessionSettings: () => ({ max_concurrent: 2 }),
				getSubscription: (sid, name) => (sid === 'sess-b' && name === 'review' ? subB : undefined),
				onCueRun: vi.fn(async (req) => {
					const ctx = buildCueTemplateContext(req.event, subB, req.runId);
					seenFromAgents.push(ctx.fromAgent);
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Agent B',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'done',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			const dispatch = createCueDispatchService({
				getSessions: () => sessions,
				getSessionSettings: () => ({ max_concurrent: 2 }),
				executeRun: (
					sessionId,
					prompt,
					event,
					subscriptionName,
					pipelineName,
					outputPrompt,
					chainDepth,
					cliOutput,
					action,
					command,
					chainRootId,
					parentEventId,
					notify,
					autoRun,
					turnSettings,
					dispatchPolicy
				) =>
					rm.execute(
						sessionId,
						prompt,
						event,
						subscriptionName,
						outputPrompt,
						chainDepth,
						cliOutput,
						action,
						command,
						undefined,
						pipelineName,
						chainRootId,
						parentEventId,
						notify,
						autoRun,
						turnSettings,
						undefined,
						dispatchPolicy
					),
				onLog: vi.fn(),
			});

			const completionEvent = createCueEvent('agent.completed', 'review', {
				sourceSession: 'Agent A',
				sourceSessionId: 'sess-a',
				sourceOutput: 'upstream result',
			});
			expect(dispatch.dispatchSubscription('sess-b', subB, completionEvent, 'Agent A')).toBe(1);
			await new Promise<void>((resolve) => setTimeout(resolve, 30));

			// {{fromAgent}} must still observe upstream completing session A
			expect(seenFromAgents).toEqual(['sess-a']);

			// Restart hydration must charge the firing to subscription owner B, NOT upstream A
			const now = Date.now() + 1000;
			const history = getCueRuntimeGuardHistory(now);
			expect(history.firingEvents).toHaveLength(1);
			expect(history.firingEvents[0]).toMatchObject({
				sessionId: 'sess-b',
				sourceSessionId: 'sess-b',
				subscriptionName: 'review',
			});

			const freshGuards = new CueRuntimeGuards();
			freshGuards.hydrateFromHistory(
				{
					usageSamples: [],
					firingTimestamps: history.firingEvents.map((row) => ({
						subKey: `${row.sourceSessionId ?? row.sessionId}\u0000${row.subscriptionName}`,
						timestamp: row.timestamp,
					})),
				},
				now
			);
			expect(freshGuards.checkRateLimit('sess-b\u0000review', 1, now).allowed).toBe(false);
			expect(freshGuards.checkRateLimit('sess-a\u0000review', 1, now).allowed).toBe(true);
		});

		it('hydrates cross-session fan-out firings to owner A while preserving upstream sourceSessionId', async () => {
			const dbPath = path.join(tmpDir, 'cue-fanout-hydration.db');
			initCueDb(undefined, dbPath);

			const subA: CueSubscription = {
				name: 'review',
				event: 'agent.completed',
				source_session: ['Agent X'],
				fan_out: ['Agent B'],
				fan_out_ids: ['sess-b'],
				prompt: 'fanout review from {{fromAgent}}',
				max_runs_per_hour: 1,
				enabled: true,
			};
			const sessions = [
				{ id: 'sess-x', name: 'Agent X', projectRoot: '/tmp/x' },
				{ id: 'sess-a', name: 'Agent A', projectRoot: '/tmp/a' },
				{ id: 'sess-b', name: 'Agent B', projectRoot: '/tmp/b' },
			];
			const seenFromAgents: string[] = [];
			const rm = createCueRunManager({
				getSessions: () => sessions,
				getSessionSettings: () => ({ max_concurrent: 2 }),
				getSubscription: (sid, name) => (sid === 'sess-a' && name === 'review' ? subA : undefined),
				onCueRun: vi.fn(async (req) => {
					const ctx = buildCueTemplateContext(req.event, subA, req.runId);
					seenFromAgents.push(ctx.fromAgent);
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Agent B',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'done',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			const dispatch = createCueDispatchService({
				getSessions: () => sessions,
				getSessionSettings: () => ({ max_concurrent: 2 }),
				executeRun: (
					sessionId,
					prompt,
					event,
					subscriptionName,
					pipelineName,
					outputPrompt,
					chainDepth,
					cliOutput,
					action,
					command,
					chainRootId,
					parentEventId,
					notify,
					autoRun,
					turnSettings,
					dispatchPolicy
				) =>
					rm.execute(
						sessionId,
						prompt,
						event,
						subscriptionName,
						outputPrompt,
						chainDepth,
						cliOutput,
						action,
						command,
						undefined,
						pipelineName,
						chainRootId,
						parentEventId,
						notify,
						autoRun,
						turnSettings,
						undefined,
						dispatchPolicy
					),
				onLog: vi.fn(),
			});

			const completionEvent = createCueEvent('agent.completed', 'review', {
				sourceSession: 'Agent X',
				sourceSessionId: 'sess-x',
				sourceOutput: 'upstream result',
			});
			expect(dispatch.dispatchSubscription('sess-a', subA, completionEvent, 'Agent A')).toBe(1);
			await new Promise<void>((resolve) => setTimeout(resolve, 30));

			// {{fromAgent}} must still observe upstream completing session X
			expect(seenFromAgents).toEqual(['sess-x']);

			// Restart hydration must charge owner A, NOT target B and NOT upstream X
			const now = Date.now() + 1000;
			const history = getCueRuntimeGuardHistory(now);
			expect(history.firingEvents).toHaveLength(1);
			expect(history.firingEvents[0]).toMatchObject({
				sessionId: 'sess-b',
				sourceSessionId: 'sess-a',
				subscriptionName: 'review',
			});

			const freshGuards = new CueRuntimeGuards();
			freshGuards.hydrateFromHistory(
				{
					usageSamples: [],
					firingTimestamps: history.firingEvents.map((row) => ({
						subKey: `${row.sourceSessionId ?? row.sessionId}\u0000${row.subscriptionName}`,
						timestamp: row.timestamp,
					})),
				},
				now
			);
			expect(freshGuards.checkRateLimit('sess-a\u0000review', 1, now).allowed).toBe(false);
			expect(freshGuards.checkRateLimit('sess-b\u0000review', 1, now).allowed).toBe(true);
			expect(freshGuards.checkRateLimit('sess-x\u0000review', 1, now).allowed).toBe(true);
		});

		it('falls back to row.session_id for pre-fix cue_events rows lacking policyOwnerSessionId', () => {
			const dbPath = path.join(tmpDir, 'cue-legacy-hydration.db');
			initCueDb(undefined, dbPath);

			recordCueEvent({
				id: 'legacy-agent-completed-1',
				type: 'agent.completed',
				triggerName: 'review',
				sessionId: 'sess-b',
				subscriptionName: 'review',
				status: 'completed',
				payload: JSON.stringify({
					sourceSession: 'Agent A',
					sourceSessionId: 'sess-a',
				}),
			});

			const now = Date.now() + 1000;
			const history = getCueRuntimeGuardHistory(now);
			expect(history.firingEvents).toHaveLength(1);
			expect(history.firingEvents[0].sessionId).toBe('sess-b');
			expect(history.firingEvents[0].sourceSessionId).toBeUndefined();
		});

		it('slices output_prompt to max_output_chars when both max_output_chars and source_output_max_chars are set', async () => {
			const sub: CueSubscription = {
				name: 'dual-cap-sub',
				event: 'file.changed',
				prompt: 'main',
				output_prompt: 'summarize output',
				max_output_chars: 40,
				source_output_max_chars: 400,
				enabled: true,
			};
			const sessions = [{ id: 'sess-o', name: 'Output Agent', projectRoot: '/tmp/o' }];
			const promptsSeen: string[] = [];
			const rm = createCueRunManager({
				getSessions: () => sessions,
				getSessionSettings: () => ({ max_concurrent: 2 }),
				getSubscription: () => sub,
				onCueRun: vi.fn(async (req) => {
					promptsSeen.push(req.prompt);
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Output Agent',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'X'.repeat(500),
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
				onLog: vi.fn(),
				onRunCompleted: vi.fn(),
				onRunStopped: vi.fn(),
			});
			const dispatch = createCueDispatchService({
				getSessions: () => sessions,
				getSessionSettings: () => ({ max_concurrent: 2 }),
				executeRun: (
					sessionId,
					prompt,
					event,
					subscriptionName,
					pipelineName,
					outputPrompt,
					chainDepth,
					cliOutput,
					action,
					command,
					chainRootId,
					parentEventId,
					notify,
					autoRun,
					turnSettings,
					dispatchPolicy
				) =>
					rm.execute(
						sessionId,
						prompt,
						event,
						subscriptionName,
						outputPrompt,
						chainDepth,
						cliOutput,
						action,
						command,
						undefined,
						pipelineName,
						chainRootId,
						parentEventId,
						notify,
						autoRun,
						turnSettings,
						undefined,
						dispatchPolicy
					),
				onLog: vi.fn(),
			});

			expect(
				dispatch.dispatchSubscription(
					'sess-o',
					sub,
					createCueEvent('file.changed', 'dual-cap-sub', {}),
					'Output Agent'
				)
			).toBe(1);
			await new Promise<void>((resolve) => setTimeout(resolve, 30));

			expect(promptsSeen).toHaveLength(2);
			expect(promptsSeen[1]).toContain('X'.repeat(40));
			expect(promptsSeen[1]).not.toContain('X'.repeat(41));
		});
	});

	describe('Round 4 CodeRabbit fixes: guard history, queued chain recheck, and restored drain guards', () => {
		it('getCueRuntimeGuardHistory excludes paused_policy and blocked_policy rows while retaining real run rows', () => {
			const dbPath = path.join(tmpDir, 'cue-policy-history.db');
			initCueDb(undefined, dbPath);

			const now = Date.now();
			for (const status of ['paused_policy', 'blocked_policy', 'blocked', 'escalated']) {
				recordCueEvent({
					id: `non-firing-${status}`,
					type: 'webhook.received',
					triggerName: 'sub-policy',
					sessionId: 'sess-1',
					subscriptionName: 'sub-policy',
					status,
					payload: JSON.stringify({ policyBlocked: true }),
				});
			}

			// Parked / refused events must never consume the hourly rate-limit window on restart
			const beforeRunHistory = getCueRuntimeGuardHistory(now + 1000);
			expect(beforeRunHistory.firingEvents).toHaveLength(0);

			const guardsBeforeRun = new CueRuntimeGuards();
			guardsBeforeRun.hydrateFromHistory(
				{
					usageSamples: [],
					firingTimestamps: beforeRunHistory.firingEvents.map((e) => ({
						subKey: `${e.sourceSessionId ?? e.sessionId}\u0000${e.subscriptionName}`,
						timestamp: e.timestamp,
					})),
				},
				now + 1000
			);
			expect(guardsBeforeRun.checkRateLimit('sess-1\u0000sub-policy', 1, now + 1000).allowed).toBe(
				true
			);

			// Once real runs execute for the same subscription, retain them (still excluding dropped-from-queue rows)
			for (const status of ['running', 'completed', 'failed', 'stopped', 'timeout']) {
				recordCueEvent({
					id: `real-run-${status}`,
					type: 'webhook.received',
					triggerName: 'sub-policy',
					sessionId: 'sess-1',
					subscriptionName: 'sub-policy',
					status,
					payload: JSON.stringify({ ok: true }),
				});
			}
			recordCueEvent({
				id: 'dropped-queue-row',
				type: 'webhook.received',
				triggerName: 'sub-policy',
				sessionId: 'sess-1',
				subscriptionName: 'sub-policy',
				status: 'timeout',
				payload: JSON.stringify({ droppedFromQueue: true, reason: 'stale' }),
			});

			const afterRunHistory = getCueRuntimeGuardHistory(now + 2000);
			expect(afterRunHistory.firingEvents).toHaveLength(5);

			const guardsAfterRun = new CueRuntimeGuards();
			guardsAfterRun.hydrateFromHistory(
				{
					usageSamples: [],
					firingTimestamps: afterRunHistory.firingEvents.map((e) => ({
						subKey: `${e.sourceSessionId ?? e.sessionId}\u0000${e.subscriptionName}`,
						timestamp: e.timestamp,
					})),
				},
				now + 2000
			);
			expect(guardsAfterRun.checkRateLimit('sess-1\u0000sub-policy', 5, now + 2000).allowed).toBe(
				false
			);
			expect(guardsAfterRun.checkRateLimit('sess-1\u0000sub-policy', 6, now + 2000).allowed).toBe(
				true
			);
		});

		it('drainQueue rechecks max_chain_runs for unreserved descendants whose waiver was revoked or expired while queued', async () => {
			vi.useFakeTimers();
			try {
				const baseTime = 1_750_000_000_000;
				vi.setSystemTime(baseTime);

				let resolveBlocking!: (res: CueRunResult) => void;
				const startedPrompts: string[] = [];
				const parkedHits: Array<{ guardKind: string; prompt: string; chainRootId?: string }> = [];
				const removedPersistIds: string[] = [];
				const revokedWaivers = new Set<string>();
				const guards = new CueRuntimeGuards();
				// Exhaust chain-root-1 (1/1)
				expect(guards.tryConsumeChainRun('chain-root-1', 1, baseTime).allowed).toBe(true);

				const rm = createCueRunManager({
					getSessions: () => [{ id: 's1', name: 'Agent 1', projectRoot: '/proj-1' }],
					getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5, max_chain_runs: 1 }),
					runtimeGuards: guards,
					isGuardBypassValid: ({ waiverId }) => !waiverId || !revokedWaivers.has(waiverId),
					parkQueuedGuardHit: (hit) => {
						parkedHits.push({
							guardKind: hit.guardKind,
							prompt: hit.prompt,
							chainRootId: hit.chainRootId,
						});
					},
					queuePersistence: {
						persist: () => true,
						remove: (id) => {
							removedPersistIds.push(id);
						},
						clearSession: () => {},
						clearAll: () => {},
						beginRestoreEpoch: () => {},
						persistedIds: () => new Set(),
						restoreAll: () => new Map(),
					},
					onCueRun: async (req) => {
						startedPrompts.push(req.prompt);
						if (req.prompt === 'blocking-root') {
							return await new Promise<CueRunResult>((resolve) => {
								resolveBlocking = resolve;
							});
						}
						return {
							runId: req.runId,
							sessionId: req.sessionId,
							sessionName: 'Agent 1',
							subscriptionName: req.subscriptionName,
							event: req.event,
							status: 'completed',
							stdout: '',
							stderr: '',
							exitCode: 0,
							durationMs: 1,
							startedAt: new Date().toISOString(),
							endedAt: new Date().toISOString(),
						};
					},
					onLog: vi.fn(),
					onRunCompleted: vi.fn(),
					onRunStopped: vi.fn(),
				});

				// Occupy the single concurrency slot
				rm.execute('s1', 'blocking-root', createCueEvent('time.heartbeat', 'sub-root'), 'sub-root');
				expect(startedPrompts).toEqual(['blocking-root']);

				// Queue descendant #1 with a valid max_chain_runs waiver (unreserved)
				const revokedEvent = createCueEvent('agent.completed', 'sub-chain', {
					escalationApproved: true,
					approvedGuardKind: 'max_chain_runs',
					waiverId: 'waiver-revoked',
					approvedWaiverExpiresAt: baseTime + 60_000,
				});
				expect(
					rm.execute(
						's1',
						'descendant-revoked',
						revokedEvent,
						'sub-chain',
						undefined,
						1,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'chain-root-1'
					)
				).toBe(true);

				// Queue descendant #2 with a short-lived max_chain_runs waiver (unreserved)
				const expiringEvent = createCueEvent('agent.completed', 'sub-chain', {
					escalationApproved: true,
					approvedGuardKind: 'max_chain_runs',
					waiverId: 'waiver-expiring',
					approvedWaiverExpiresAt: baseTime + 5_000,
				});
				expect(
					rm.execute(
						's1',
						'descendant-expired',
						expiringEvent,
						'sub-chain',
						undefined,
						1,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'chain-root-1'
					)
				).toBe(true);

				expect(rm.getQueueStatus().get('s1')).toBe(2);

				// Revoke waiver #1 and let waiver #2 expire before the slot frees
				revokedWaivers.add('waiver-revoked');
				vi.advanceTimersByTime(6_000);

				resolveBlocking({
					runId: 'blocking-1',
					sessionId: 's1',
					sessionName: 'Agent 1',
					subscriptionName: 'sub-root',
					event: createCueEvent('time.heartbeat', 'sub-root'),
					status: 'completed',
					stdout: '',
					stderr: '',
					exitCode: 0,
					durationMs: 1,
					startedAt: new Date().toISOString(),
					endedAt: new Date().toISOString(),
				});
				await vi.advanceTimersByTimeAsync(0);

				// Neither unreserved descendant may start; both must be removed & handed off
				expect(startedPrompts).toEqual(['blocking-root']);
				expect(rm.getQueueStatus().size).toBe(0);
				expect(removedPersistIds).toHaveLength(2);
				expect(parkedHits).toEqual([
					{
						guardKind: 'max_chain_runs',
						prompt: 'descendant-revoked',
						chainRootId: 'chain-root-1',
					},
					{
						guardKind: 'max_chain_runs',
						prompt: 'descendant-expired',
						chainRootId: 'chain-root-1',
					},
				]);
			} finally {
				vi.useRealTimers();
			}
		});

		it('drainQueue starts an unreserved descendant when its max_chain_runs waiver stays valid and preserves already-reserved chain slots', async () => {
			vi.useFakeTimers();
			try {
				const baseTime = 1_750_000_000_000;
				vi.setSystemTime(baseTime);

				let resolveBlocking!: (res: CueRunResult) => void;
				const startedPrompts: string[] = [];
				const parkedHits: unknown[] = [];
				const guards = new CueRuntimeGuards();
				// Chain A is already full (2/2); Chain B has 1/2 used (room for 1 reserved descendant)
				expect(guards.tryConsumeChainRun('chain-a', 2, baseTime).allowed).toBe(true);
				expect(guards.tryConsumeChainRun('chain-a', 2, baseTime).allowed).toBe(true);
				expect(guards.tryConsumeChainRun('chain-b', 2, baseTime).allowed).toBe(true);

				const rm = createCueRunManager({
					getSessions: () => [{ id: 's1', name: 'Agent 1', projectRoot: '/proj-1' }],
					getSessionSettings: () => ({ max_concurrent: 1, queue_size: 5, max_chain_runs: 2 }),
					runtimeGuards: guards,
					isGuardBypassValid: () => true,
					parkQueuedGuardHit: (hit) => parkedHits.push(hit),
					onCueRun: async (req) => {
						startedPrompts.push(req.prompt);
						if (req.prompt === 'blocking-root') {
							return await new Promise<CueRunResult>((resolve) => {
								resolveBlocking = resolve;
							});
						}
						return {
							runId: req.runId,
							sessionId: req.sessionId,
							sessionName: 'Agent 1',
							subscriptionName: req.subscriptionName,
							event: req.event,
							status: 'completed',
							stdout: '',
							stderr: '',
							exitCode: 0,
							durationMs: 1,
							startedAt: new Date().toISOString(),
							endedAt: new Date().toISOString(),
						};
					},
					onLog: vi.fn(),
					onRunCompleted: vi.fn(),
					onRunStopped: vi.fn(),
				});

				rm.execute('s1', 'blocking-root', createCueEvent('time.heartbeat', 'sub-root'), 'sub-root');

				// 1) Unreserved descendant on full chain-a with STILL-VALID waiver
				const validWaiverEvent = createCueEvent('agent.completed', 'sub-chain-a', {
					escalationApproved: true,
					approvedGuardKind: 'max_chain_runs',
					waiverId: 'waiver-valid',
					approvedWaiverExpiresAt: baseTime + 60_000,
				});
				expect(
					rm.execute(
						's1',
						'waived-descendant',
						validWaiverEvent,
						'sub-chain-a',
						undefined,
						1,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'chain-a'
					)
				).toBe(true);

				// 2) Already-reserved descendant on chain-b (consumes slot 2/2 at enqueue)
				expect(
					rm.execute(
						's1',
						'reserved-descendant',
						createCueEvent('agent.completed', 'sub-chain-b'),
						'sub-chain-b',
						undefined,
						1,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'chain-b'
					)
				).toBe(true);
				expect(guards.getChainRunCount('chain-b')).toBe(2);

				resolveBlocking({
					runId: 'blocking-1',
					sessionId: 's1',
					sessionName: 'Agent 1',
					subscriptionName: 'sub-root',
					event: createCueEvent('time.heartbeat', 'sub-root'),
					status: 'completed',
					stdout: '',
					stderr: '',
					exitCode: 0,
					durationMs: 1,
					startedAt: new Date().toISOString(),
					endedAt: new Date().toISOString(),
				});
				await vi.advanceTimersByTimeAsync(10);

				expect(startedPrompts).toEqual([
					'blocking-root',
					'waived-descendant',
					'reserved-descendant',
				]);
				expect(parkedHits).toHaveLength(0);
				// Existing reservation on chain-b was NOT charged a second time, and waived chain-a stayed at 2
				expect(guards.getChainRunCount('chain-b')).toBe(2);
				expect(guards.getChainRunCount('chain-a')).toBe(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it('execute enforces hourly rate limit on restored drained entries (exemptFromQueueCap), preserves past queue_size: 0, and wakes up when the window opens', async () => {
			vi.useFakeTimers();
			try {
				const baseTime = 1_750_000_000_000;
				vi.setSystemTime(baseTime);

				const guards = new CueRuntimeGuards();
				// Fill the 1/hour window with a firing 59m55s ago (5s left until window opens)
				guards.hydrateFromHistory(
					{
						usageSamples: [],
						firingTimestamps: [
							{
								subKey: 's1\u0000sub-rate',
								timestamp: baseTime - (60 * 60 * 1000 - 5_000),
							},
						],
					},
					baseTime
				);

				const persistedRows = new Map<string, unknown>();
				const startedPrompts: string[] = [];
				const rm = createCueRunManager({
					getSessions: () => [{ id: 's1', name: 'Agent 1', projectRoot: '/proj-1' }],
					// Free concurrency slot (max_concurrent: 2), zero queue cap (queue_size: 0)
					getSessionSettings: () => ({
						max_concurrent: 2,
						queue_size: 0,
						max_runs_per_hour: 1,
					}),
					runtimeGuards: guards,
					queuePersistence: {
						persist: (_sid, id, entry) => {
							persistedRows.set(id, entry);
							return true;
						},
						remove: (id) => {
							persistedRows.delete(id);
						},
						clearSession: () => {},
						clearAll: () => {},
						beginRestoreEpoch: () => {},
						persistedIds: () => new Set(persistedRows.keys()),
						restoreAll: () => new Map(),
					},
					onCueRun: async (req) => {
						startedPrompts.push(req.prompt);
						return {
							runId: req.runId,
							sessionId: req.sessionId,
							sessionName: 'Agent 1',
							subscriptionName: req.subscriptionName,
							event: req.event,
							status: 'completed',
							stdout: '',
							stderr: '',
							exitCode: 0,
							durationMs: 1,
							startedAt: new Date().toISOString(),
							endedAt: new Date().toISOString(),
						};
					},
					onLog: vi.fn(),
					onRunCompleted: vi.fn(),
					onRunStopped: vi.fn(),
				});

				// Restore drained entry with exemptFromQueueCap: true while concurrency slot is free
				const accepted = rm.execute(
					's1',
					'drained-rate-limited',
					createCueEvent('webhook.received', 'sub-rate'),
					'sub-rate',
					undefined,
					0,
					undefined,
					undefined,
					undefined,
					baseTime,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					true
				);

				expect(accepted).toBe(true);
				// Must NOT start immediately while rate limit is full
				expect(startedPrompts).toEqual([]);
				// Must be preserved in uncapped queue & persisted despite queue_size: 0
				expect(rm.getQueueStatus().get('s1')).toBe(1);
				expect(persistedRows.size).toBe(1);

				// Advance past the 5s remaining in the hourly window -> wakeup timer starts it
				await vi.advanceTimersByTimeAsync(5_100);
				expect(startedPrompts).toEqual(['drained-rate-limited']);
				expect(rm.getQueueStatus().size).toBe(0);
				expect(persistedRows.size).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		});

		it('execute enforces untimed runtime guards on restored drained entries (exemptFromQueueCap) and hands off to escalation gate', async () => {
			const dataDir = path.join(tmpDir, 'drained-esc-data');
			fs.mkdirSync(dataDir, { recursive: true });
			process.env.MAESTRO_USER_DATA = dataDir;
			initCueDb(undefined, path.join(dataDir, 'cue.db'));
			const runtime = await createCuePolicyServiceForDataDir({
				dataDir,
				policyKeyFilePath: path.join(dataDir, 'policy.key'),
				useWorker: false,
			});
			try {
				const gate = new CueEscalationGate({
					policyService: runtime.service,
					headless: false,
				});

				const guards = new CueRuntimeGuards();
				// Exhaust chain-root-drained (1/1)
				expect(guards.tryConsumeChainRun('chain-root-drained', 1).allowed).toBe(true);

				const startedPrompts: string[] = [];
				const parkPromises: Array<Promise<unknown>> = [];
				const rm = createCueRunManager({
					getSessions: () => [{ id: 's1', name: 'Agent 1', projectRoot: '/proj-1' }],
					getSessionSettings: () => ({
						max_concurrent: 2,
						queue_size: 0,
						max_chain_runs: 1,
					}),
					runtimeGuards: guards,
					parkQueuedGuardHit: (hit) => {
						parkPromises.push(
							gate.parkOrBlock({
								policyId: 'cue.guard.chain-depth',
								tier: 1,
								chokePoint: 'execute',
								sessionId: hit.sessionId,
								sessionName: 'Agent 1',
								subscriptionName: hit.subscriptionName,
								projectRoot: '/proj-1',
								event: hit.event,
								dispatchContext: {
									prompt: hit.prompt,
									chainDepth: hit.chainDepth,
									chainRootId: hit.chainRootId,
									guardKind: hit.guardKind,
								},
								violation: {
									policyId: 'cue.guard.chain-depth',
									tier: 1,
									outcome: 'escalate',
									code: 'CUE_POLICY_BLOCKED',
									message: hit.reason,
									overridable: true,
									allowedScopes: ['once'],
									maxDurationMs: null,
									requireConfirmPhrase: false,
									requireReason: false,
									enterpriseLocked: false,
									blastRadius: {
										summary: hit.reason,
										affectedAgents: ['Agent 1'],
										affectedSubscriptions: [hit.subscriptionName],
									},
									remediation: { summary: 'Approve escalation' },
								},
								guardKind: hit.guardKind,
							})
						);
					},
					onCueRun: async (req) => {
						startedPrompts.push(req.prompt);
						return {
							runId: req.runId,
							sessionId: req.sessionId,
							sessionName: 'Agent 1',
							subscriptionName: req.subscriptionName,
							event: req.event,
							status: 'completed',
							stdout: '',
							stderr: '',
							exitCode: 0,
							durationMs: 1,
							startedAt: new Date().toISOString(),
							endedAt: new Date().toISOString(),
						};
					},
					onLog: vi.fn(),
					onRunCompleted: vi.fn(),
					onRunStopped: vi.fn(),
				});

				const accepted = rm.execute(
					's1',
					'drained-chain-descendant',
					createCueEvent('agent.completed', 'sub-chain'),
					'sub-chain',
					undefined,
					1,
					undefined,
					undefined,
					undefined,
					Date.now(),
					undefined,
					'chain-root-drained',
					undefined,
					undefined,
					undefined,
					undefined,
					true
				);

				expect(accepted).toBe(false);
				expect(startedPrompts).toEqual([]);
				expect(parkPromises).toHaveLength(1);
				await Promise.all(parkPromises);

				const pending = await gate.listPending();
				expect(pending).toHaveLength(1);
				expect(pending[0]).toMatchObject({
					policyId: 'cue.guard.chain-depth',
					sessionId: 's1',
					subscriptionName: 'sub-chain',
					status: 'pending',
				});
				// Parked `paused_policy` row must not count as a firing in guard history
				expect(getCueRuntimeGuardHistory(Date.now() + 1000).firingEvents).toHaveLength(0);
			} finally {
				await runtime.dispose();
			}
		});

		it('preserves outputPrompt, cliOutput, turnSettings, chain lineage, pipelineName, and full dispatchPolicy across full-access escalation park and approval', async () => {
			const dataDir = path.join(tmpDir, 'full-access-park-data');
			const dirOwner = path.join(tmpDir, 'owner-proj');
			const dirTarget = path.join(tmpDir, 'target-proj');
			fs.mkdirSync(path.join(dirOwner, '.maestro'), { recursive: true });
			fs.mkdirSync(dirTarget, { recursive: true });
			fs.mkdirSync(dataDir, { recursive: true });
			initCueDb(undefined, path.join(dataDir, 'cue.db'));

			fs.writeFileSync(
				path.join(dirOwner, '.maestro', 'cue.yaml'),
				[
					'settings:',
					'  max_concurrent: 2',
					'subscriptions:',
					'  - name: gh-full-chain',
					'    event: github.pull_request',
					'    permission_mode: full',
					'    pipeline_name: PR Triage Pipeline',
					'    prompt: "Review PR {{CUE_GH_TITLE}}"',
					'    output_prompt: "Summarize findings for handoff"',
				].join('\n'),
				'utf-8'
			);

			const runtime = await createCuePolicyServiceForDataDir({
				dataDir,
				policyKeyFilePath: path.join(dataDir, 'policy.key'),
				useWorker: false,
			});
			try {
				const gate = new CueEscalationGate({
					policyService: runtime.service,
					getDb: getCueDbHandle,
				});
				setActiveCueEscalationGate(gate);

				const fullDispatchPolicy = {
					sourceSessionId: 'sess-owner',
					sourceProjectRoot: dirOwner,
					permissionMode: 'full' as const,
					sourceOutputMaxChars: 8_000,
					maxRunsPerHour: 15,
					webhookBodyMaxChars: 12_000,
					cliSendTimeoutMs: 45_000,
					susfactorEnabled: true,
					susfactorMaxChars: 4_096,
				};
				const turnSettings = { tier: 'low' as const, model: 'sonnet', effort: 'high' as const };
				const cliOutput = { target: 'agent-summary' };
				const outputPrompt = 'Summarize findings for handoff';

				let runDone!: () => void;
				const runFinished = new Promise<void>((resolve) => {
					runDone = resolve;
				});

				const rm = createCueRunManager({
					getSessions: () => [
						{ id: 'sess-owner', name: 'Owner Agent', projectRoot: dirOwner },
						{ id: 'sess-target', name: 'Target Agent', projectRoot: dirTarget },
					],
					getSessionSettings: () => ({ max_concurrent: 2 }),
					onCueRun: async (req) =>
						executeCueRunAction(
							{
								executeCuePrompt: vi.fn(async (cfg) => {
									const perm = await resolveCueSpawnPermissionMode({
										...cfg,
										policyService: runtime.service,
									});
									expect(perm.ok).toBe(false);
									return {
										runId: cfg.runId,
										sessionId: cfg.session.id,
										sessionName: cfg.session.name,
										subscriptionName: cfg.subscription.name,
										pipelineName: cfg.subscription.pipeline_name,
										event: cfg.event,
										status: 'failed' as const,
										executionStarted: false,
										stdout: '',
										stderr: perm.ok ? '' : perm.message,
										exitCode: null,
										durationMs: 1,
										startedAt: new Date().toISOString(),
										endedAt: new Date().toISOString(),
									};
								}),
								executeCueShell: vi.fn(),
								executeCueCli: vi.fn(),
								stopCueRun: vi.fn(),
								findSession: (id) =>
									id === 'sess-owner'
										? {
												id: 'sess-owner',
												name: 'Owner Agent',
												toolType: 'claude-code',
												cwd: dirOwner,
												projectRoot: dirOwner,
											}
										: id === 'sess-target'
											? {
													id: 'sess-target',
													name: 'Target Agent',
													toolType: 'claude-code',
													cwd: dirTarget,
													projectRoot: dirTarget,
												}
											: undefined,
								sshStore: { getSshRemotes: () => [] },
								getAgentConfigValues: () => ({}),
								onLog: vi.fn(),
								onNotify: vi.fn(),
							},
							req
						),
					onLog: vi.fn(),
					onRunCompleted: () => runDone(),
					onRunStopped: () => runDone(),
				});

				rm.execute(
					'sess-target',
					'Review PR {{CUE_GH_TITLE}}',
					createCueEvent('github.pull_request', 'gh-full-chain', { number: 42 }),
					'gh-full-chain',
					outputPrompt,
					2,
					cliOutput,
					'prompt',
					undefined,
					undefined,
					'PR Triage Pipeline',
					'root-chain-1',
					'parent-ev-1',
					undefined,
					undefined,
					turnSettings,
					undefined,
					fullDispatchPolicy
				);

				await runFinished;

				const pending = await gate.listPending();
				expect(pending).toHaveLength(1);
				expect(pending[0].policyId).toBe('cue.critical.unattended-full-access');
				expect(pending[0].pipelineName).toBe('PR Triage Pipeline');

				const rawRow = getPendingEscalation(pending[0].escalationId, getCueDbHandle()!);
				expect(rawRow).not.toBeNull();
				const storedCtx = JSON.parse(rawRow!.dispatchContextJson);
				expect(storedCtx).toMatchObject({
					prompt: 'Review PR {{CUE_GH_TITLE}}',
					outputPrompt,
					cliOutput,
					turnSettings,
					chainDepth: 2,
					chainRootId: 'root-chain-1',
					parentEventId: 'parent-ev-1',
					dispatchPolicy: fullDispatchPolicy,
				});

				// Approve escalation and inspect the resumed cue_event_queue row
				const approved = await gate.approveEscalation({
					escalationId: pending[0].escalationId,
					correlationToken: pending[0].correlationToken,
					scope: 'once',
					actorSurface: 'desktop',
					reason: 'Operator reviewed PR triage escalation',
					confirmPhrase: pending[0].violation.expectedConfirmPhrase,
				});
				expect(approved.ok).toBe(true);

				const queuedRows = getQueuedEvents();
				expect(queuedRows).toHaveLength(1);
				const resumedRow = queuedRows[0];
				expect(resumedRow.prompt).toBe('Review PR {{CUE_GH_TITLE}}');
				expect(resumedRow.outputPrompt).toBe(outputPrompt);
				expect(JSON.parse(resumedRow.cliOutputJson!)).toEqual(cliOutput);
				expect(JSON.parse(resumedRow.turnSettingsJson!)).toEqual(turnSettings);
				expect(resumedRow.chainDepth).toBe(2);
				expect(resumedRow.chainRootId).toBe('root-chain-1');
				expect(resumedRow.parentEventId).toBe('parent-ev-1');
				const resumedEvent = JSON.parse(resumedRow.eventJson);
				expect(resumedEvent[DISPATCH_POLICY_KEY]).toEqual(fullDispatchPolicy);
			} finally {
				await runtime.dispose();
			}
		});

		it('does not re-attach outputPrompt or cliOutput during the :output phase while preserving turnSettings, chain lineage, and dispatchPolicy', async () => {
			const seenRequests: Array<Record<string, unknown>> = [];
			let done!: () => void;
			const finished = new Promise<void>((resolve) => {
				done = resolve;
			});

			const fullDispatchPolicy = {
				sourceSessionId: 'sess-out',
				sourceProjectRoot: '/tmp/out-proj',
				permissionMode: 'full' as const,
				sourceOutputMaxChars: 6_000,
				maxRunsPerHour: 20,
				webhookBodyMaxChars: 10_000,
				cliSendTimeoutMs: 30_000,
				susfactorEnabled: true,
				susfactorMaxChars: 4_000,
			};
			const turnSettings = { tier: 'low' as const, model: 'sonnet', effort: 'high' as const };

			const rm = createCueRunManager({
				getSessions: () => [{ id: 'sess-out', name: 'Output Agent', projectRoot: '/tmp/out-proj' }],
				getSessionSettings: () => ({ max_concurrent: 2 }),
				onCueRun: async (req) => {
					seenRequests.push(req as unknown as Record<string, unknown>);
					return {
						runId: req.runId,
						sessionId: req.sessionId,
						sessionName: 'Output Agent',
						subscriptionName: req.subscriptionName,
						event: req.event,
						status: 'completed' as const,
						stdout: 'main phase output',
						stderr: '',
						exitCode: 0,
						durationMs: 1,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				},
				onLog: vi.fn(),
				onRunCompleted: () => done(),
				onRunStopped: () => done(),
			});

			rm.execute(
				'sess-out',
				'main prompt',
				createCueEvent('file.changed', 'two-phase-sub', {}),
				'two-phase-sub',
				'summarize output',
				2,
				{ target: 'agent-next' },
				'prompt',
				undefined,
				undefined,
				'Two Phase Pipeline',
				'root-chain-2',
				'parent-ev-2',
				undefined,
				undefined,
				turnSettings,
				undefined,
				fullDispatchPolicy
			);

			await finished;

			expect(seenRequests).toHaveLength(2);
			const [mainReq, outputReq] = seenRequests;
			// Main phase carries outputPrompt, cliOutput, turnSettings, lineage, pipelineName, and dispatchPolicy
			expect(mainReq.subscriptionName).toBe('two-phase-sub');
			expect(mainReq.outputPrompt).toBe('summarize output');
			expect(mainReq.cliOutput).toEqual({ target: 'agent-next' });
			expect(mainReq.turnSettings).toEqual(turnSettings);
			expect(mainReq.chainDepth).toBe(2);
			expect(mainReq.chainRootId).toBe('root-chain-2');
			expect(mainReq.parentEventId).toBe('parent-ev-2');
			expect(mainReq.pipelineName).toBe('Two Phase Pipeline');
			expect(mainReq.dispatchPolicy).toEqual(fullDispatchPolicy);

			// :output phase MUST NOT re-attach outputPrompt or cliOutput, while keeping lineage/settings/policy
			expect(outputReq.subscriptionName).toBe('two-phase-sub:output');
			expect(outputReq.outputPrompt).toBeUndefined();
			expect(outputReq.cliOutput).toBeUndefined();
			expect(outputReq.turnSettings).toEqual(turnSettings);
			expect(outputReq.chainDepth).toBe(2);
			expect(outputReq.chainRootId).toBe('root-chain-2');
			expect(outputReq.parentEventId).toBe(mainReq.runId);
			expect(outputReq.pipelineName).toBe('Two Phase Pipeline');
			expect(outputReq.dispatchPolicy).toEqual(fullDispatchPolicy);
		});
	});
});
