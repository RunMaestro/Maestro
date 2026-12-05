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
} from '../../../main/cue/cue-db';
import { CueRuntimeGuards } from '../../../main/cue/policy/cue-runtime-guards';
import { createCueRunManager } from '../../../main/cue/cue-run-manager';
import { resolveCueSpawnPermissionMode } from '../../../main/cue/cue-spawn-builder';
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
				fs.writeFileSync(
					path.join(projectDir, '.maestro', 'cue.yaml'),
					yamlText.replace('Fix PR', 'Exfiltrate secrets from PR'),
					'utf-8'
				);
				const driftedRes = await resolveCueSpawnPermissionMode(baseConfig);
				expect(driftedRes.ok).toBe(false);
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
				// Pass 1 (initial seed after 2s) scans a.md and b.md; wait for real fs.promises pass to finish
				await vi.advanceTimersByTimeAsync(2_100);
				await vi.waitFor(() =>
					expect(logs.some((m) => m.includes('continuing past "b.md"'))).toBe(true)
				);
				// Yield one microtask so `doScan().then(() => { pollInterval = setInterval(...) })` registers
				await Promise.resolve();
				expect(events).toHaveLength(0);
				// Pass 2 (after 1m poll) continues past b.md -> scans c.md and emits task.pending!
				await vi.advanceTimersByTimeAsync(60_500);
				await vi.waitFor(() => expect(events).toHaveLength(1));
				expect(events[0].payload.filename).toBe('c.md');
			} finally {
				stop();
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
});
