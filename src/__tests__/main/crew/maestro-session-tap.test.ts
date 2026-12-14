import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrewSessionAttributionRow } from '../../../main/crew/crew-cache-db';
import {
	detectCrewSignals,
	hashWorkspacePath,
	MaestroSessionTap,
	TIER_C_UNVERIFIED_LABEL,
	UNATTRIBUTED_DIRECT_HARNESS_BUCKET,
} from '../../../main/crew/ingestors/maestro-session-tap';
import { hasForbiddenCrewDtoKeys } from '../../../shared/crew/types';
import {
	makeTempDir,
	seedMaestroStatsDb,
	type SqliteLikeDb,
	type TempDirHandle,
} from '../../helpers/crewFixtures';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

const SECRET_PROJ = '/Users/alice/dev/secret-project';
const APP_PROJ = '/Users/alice/dev/app';

function createFixtureStatsDb(dbPath: string): void {
	const db = seedMaestroStatsDb(dbPath, { keepOpen: true }) as SqliteLikeDb;
	const ins = db.prepare(
		`INSERT INTO query_events
		 (id, session_id, agent_type, source, start_time, duration, project_path, tab_id,
		  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	);
	const rows = [
		[
			'qe-1',
			'sess-crew',
			'claude-code',
			'user',
			1700000005000,
			2400,
			SECRET_PROJ,
			'tab-1',
			1000,
			500,
			2000,
			100,
			0.05,
		],
		[
			'qe-2',
			'sess-crew',
			'claude-code',
			'auto',
			1700000010000,
			3100,
			SECRET_PROJ,
			'tab-1',
			800,
			300,
			1000,
			50,
			0.03,
		],
		[
			'qe-3',
			'sess-historical',
			'codex',
			'user',
			1700000001000,
			1500,
			'/Users/alice/dev/other-project',
			'tab-old',
			4000,
			1000,
			0,
			0,
			0.12,
		],
		[
			'qe-4',
			'sess-crew',
			'claude-code',
			'user',
			1700000020000,
			900,
			SECRET_PROJ,
			'tab-1',
			null,
			null,
			null,
			null,
			null,
		],
	];
	for (const r of rows) ins.run(...r);

	db.prepare(
		`INSERT INTO auto_run_sessions
		 (id, session_id, agent_type, document_path, start_time, duration, tasks_total, tasks_completed, project_path)
		 VALUES ('ars-1', 'sess-crew', 'claude-code', '${SECRET_PROJ}/plan.md', 1700000010000, 3100, 1, 1, '${SECRET_PROJ}')`
	).run();
	const insTask = db.prepare(
		`INSERT INTO auto_run_tasks
		 (id, auto_run_session_id, session_id, agent_type, task_index, task_content, start_time, duration, success)
		 VALUES (?, 'ars-1', ?, 'claude-code', ?, ?, ?, ?, 1)`
	);
	insTask.run('art-1', 'sess-crew', 0, 'Run task', 1700000010000, 3100);
	insTask.run('art-2', 'sess-legacy-auto', 1, 'Legacy auto task', 1700000015000, 2000);
	db.close();
}

const makeAttr = (
	overrides: Partial<CrewSessionAttributionRow> = {}
): CrewSessionAttributionRow => ({
	attributionId: 'attr-crew-1',
	sessionId: 'sess-crew',
	tabId: 'tab-1',
	workspaceHash: hashWorkspacePath(SECRET_PROJ),
	personaId: 'edgelord',
	source: 'wire_envelope',
	effectiveFromMs: 1700000000000,
	effectiveToMs: null,
	createdAtMs: 1700000000000,
	...overrides,
});

describe('MaestroSessionTap (Source C Ingestor)', () => {
	let tmp: TempDirHandle;
	let statsDbPath: string;

	beforeEach(() => {
		tmp = makeTempDir('crew-session-tap-');
		statsDbPath = path.join(tmp.dir, 'stats.db');
		createFixtureStatsDb(statsDbPath);
	});

	afterEach(() => {
		tmp.cleanup();
	});

	it('detects slash invocations, wire envelopes, Crew git trailers, and custom DomainCraft personas', () => {
		const sample = [
			'Running /crew-flashmob with /hipster and /edgelord',
			'[RAINMAKER-TASK] Lock 80% MVP cutline',
			'[PROPELLERHEAD-SPEC] Define disjoint slices',
			'[NECKBEARD-DONE] Boundary tests green',
			'[HIPSTER-VERIFIED] 5-second hierarchy clean',
			'[EDGELORD-REPORT] Hard floors enforced',
			'[CREW-PUSHBACK] Blocking unvalidated path read',
			'Crew: MeasureUp (measureup) https://crew.example.invalid/measureup',
			'Running /biomed_auditor with [BIOMED_AUDITOR-CHECK]',
		].join('\n');

		const signals = detectCrewSignals(sample, [
			{ id: 'biomed_auditor', handle: 'BiomedAuditor', wireEnvelope: '[BIOMED_AUDITOR-CHECK]' },
		]);

		expect(signals.some((s) => s.kind === 'slash_command' && s.isFlashMobCommand)).toBe(true);
		for (const persona of ['hipster', 'edgelord']) {
			expect(signals.some((s) => s.kind === 'slash_command' && s.personaId === persona)).toBe(true);
		}
		for (const persona of ['rainmaker', 'propellerhead', 'neckbeard']) {
			expect(signals.some((s) => s.kind === 'wire_envelope' && s.personaId === persona)).toBe(true);
		}
		expect(signals.some((s) => s.kind === 'wire_envelope' && s.rawTag === '[CREW-PUSHBACK]')).toBe(
			true
		);
		expect(signals.some((s) => s.kind === 'git_trailer' && s.personaId === 'measureup')).toBe(true);
		expect(signals.some((s) => s.personaId === 'biomed_auditor')).toBe(true);
	});

	it('detects seamlessly attached [CREW-DRAFT] persona lists and dynamic auto preambles', () => {
		const explicitSignals = detectCrewSignals(
			'[CREW-DRAFT preset=fast-spike personas=neckbeard,hipster mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nUse installed Crew persona skills lazily on demand.'
		);
		expect(explicitSignals.some((s) => s.personaId === 'neckbeard')).toBe(true);
		expect(explicitSignals.some((s) => s.personaId === 'hipster')).toBe(true);

		const autoSignals = detectCrewSignals(
			'[CREW-DRAFT preset=auto personas=auto mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nAnalyze the request and use Crew (/crew).'
		);
		expect(autoSignals.some((s) => s.rawTag === '[CREW-DRAFT preset=auto]')).toBe(true);

		const skillPathSignals = detectCrewSignals(
			'read_file {"Path": "/Users/dev/.gemini/config/plugins/edgelord/skills/edgelord/SKILL.md"}'
		);
		expect(skillPathSignals.some((s) => s.personaId === 'edgelord')).toBe(true);
	});

	it('observes live split chunks via injected callbacks, tags Tier C as 0.0 VV, and cleans up on stopAll()', () => {
		let chunkListener:
			| ((ev: {
					sessionId: string;
					tabId?: string;
					projectPath?: string;
					chunk: string;
					timestampMs?: number;
			  }) => void)
			| null = null;
		const unsubChunk = vi.fn(() => {
			chunkListener = null;
		});
		const onAttribution = vi.fn();

		const tap = new MaestroSessionTap({
			statsDbPath,
			onAttribution,
			callbacks: {
				subscribeProcessChunk: (fn) => {
					chunkListener = fn;
					return unsubChunk;
				},
			},
		});

		tap.attach();
		expect(tap.isAttached()).toBe(true);
		expect(chunkListener).not.toBeNull();

		chunkListener!({
			sessionId: 'sess-live',
			tabId: 'tab-live',
			projectPath: SECRET_PROJ,
			chunk: 'Working... [NECKBE',
			timestampMs: 1700000100000,
		});
		chunkListener!({
			sessionId: 'sess-live',
			tabId: 'tab-live',
			projectPath: SECRET_PROJ,
			chunk: 'ARD-DONE] All tests pass',
			timestampMs: 1700000101000,
		});

		const observations = tap.getRecentObservations();
		expect(observations).toHaveLength(1);
		expect(observations[0]).toMatchObject({
			personaId: 'neckbeard',
			sourceTier: 'C',
			verifiedValueVv: 0,
			vvLabel: TIER_C_UNVERIFIED_LABEL,
			gatePassed: false,
			acceptedBy: null,
			workspaceLabel: 'secret-project',
		});
		expect(JSON.stringify(observations[0])).not.toContain('/Users/alice');
		expect(onAttribution).toHaveBeenCalledTimes(1);

		tap.stopAll();
		expect(tap.isAttached()).toBe(false);
		expect(unsubChunk).toHaveBeenCalledTimes(1);
	});

	it('enforces 0.0 VV Tier C, unattributed_direct_harness conservation, and zero auto_run_tasks double-counting', () => {
		const tap = new MaestroSessionTap({ statsDbPath });
		const snapshot = tap.readStatsTelemetrySnapshot({ explicitAttributions: [makeAttr()] });
		expect(snapshot.status).toBe('ok');
		expect(snapshot.attributedTurns).toHaveLength(3);

		for (const turn of snapshot.attributedTurns) {
			expect(turn).toMatchObject({
				sourceTier: 'C',
				verifiedValueVv: 0,
				vvLabel: TIER_C_UNVERIFIED_LABEL,
				gatePassed: false,
				acceptedBy: null,
				personaId: 'edgelord',
				workspaceLabel: 'secret-project',
			});
			expect(hasForbiddenCrewDtoKeys(turn)).toBe(false);
			expect(JSON.stringify(turn)).not.toContain('/Users/alice');
		}

		expect(snapshot.attributedTurns.find((t) => t.queryEventId === 'qe-4')).toMatchObject({
			costUsd: null,
			isPriced: false,
		});
		expect(snapshot.unattributed).toMatchObject({
			bucket: UNATTRIBUTED_DIRECT_HARNESS_BUCKET,
			turnsCount: 1,
			totalTokens: 5000,
		});
		expect(snapshot.unattributed.totalCostUsd).toBeCloseTo(0.12, 6);

		const c = snapshot.conservation;
		expect(c.totalQueryEventsRead).toBe(4);
		expect(c.attributedTurnsCount + c.unattributedTurnsCount).toBe(c.totalQueryEventsRead);
		expect(c.attributedTokens + c.unattributedTokens).toBe(c.totalTokens);
		expect(c.attributedCostUsd + c.unattributedCostUsd).toBeCloseTo(c.totalCostUsd, 6);
		expect(snapshot.excludedAutoRunTasksCount).toBe(1);
		expect(snapshot.uncoveredAutoRunTasksCount).toBe(1);
	});

	it('avoids quadratic newline backtracking on 30 KB newlines and bounds handleHistoryEntry scan size', () => {
		const t0 = performance.now();
		const signals = detectCrewSignals('\n'.repeat(30_000) + 'Crew: NeckBeard\n');
		expect(performance.now() - t0).toBeLessThan(50);
		expect(signals.some((s) => s.kind === 'git_trailer' && s.personaId === 'neckbeard')).toBe(true);

		const tap = new MaestroSessionTap({ statsDbPath });
		const t1 = performance.now();
		const obs = tap.handleHistoryEntry({
			sessionId: 'sess-big',
			tabId: 'tab-big',
			summary: '[RAINMAKER-TASK] kickoff',
			fullResponse: 'x'.repeat(250_000),
			commitMessage: 'Crew: EdgeLord',
			timestampMs: 1_700_000_200_000,
		});
		expect(performance.now() - t1).toBeLessThan(100);
		expect(obs.some((o) => o.personaId === 'rainmaker')).toBe(true);
		expect(obs.some((o) => o.personaId === 'edgelord')).toBe(true);
	});

	it('does not re-emit signals wholly inside the chunk overlap while preserving split-tag detection', () => {
		const onAttribution = vi.fn();
		const tap = new MaestroSessionTap({ onAttribution });
		const base = { sessionId: 'sess-ov', tabId: 'tab-1', projectPath: APP_PROJ };

		expect(
			tap.handleProcessChunk({
				...base,
				chunk: 'Status: [NECKBEARD-DONE]',
				timestampMs: 1700000100000,
			})
		).toHaveLength(1);
		expect(onAttribution).toHaveBeenCalledTimes(1);

		expect(
			tap.handleProcessChunk({ ...base, chunk: ' all checks green.', timestampMs: 1700000101000 })
		).toHaveLength(0);
		expect(onAttribution).toHaveBeenCalledTimes(1);

		expect(
			tap.handleProcessChunk({ ...base, chunk: ' Next: [EDGELORD-', timestampMs: 1700000102000 })
		).toHaveLength(0);
		const fourth = tap.handleProcessChunk({
			...base,
			chunk: 'VERIFIED] done.',
			timestampMs: 1700000103000,
		});
		expect(fourth).toHaveLength(1);
		expect(fourth[0].personaId).toBe('edgelord');
		expect(onAttribution).toHaveBeenCalledTimes(2);
	});

	it('closes attributions on exit via onAttributionEnded, opens a new interval on later turns, and rejects workspace mismatches', () => {
		const endedAttributions: CrewSessionAttributionRow[] = [];
		const tap = new MaestroSessionTap({
			statsDbPath,
			onAttributionEnded: (attr) => endedAttributions.push({ ...attr }),
		});

		tap.handleProcessChunk({
			sessionId: 'sess-crew',
			tabId: 'tab-1',
			projectPath: SECRET_PROJ,
			chunk: '[NECKBEARD-TASK] initial pass',
			timestampMs: 1700000000000,
		});
		const openBeforeExit = tap.getLiveAttributions();
		expect(openBeforeExit).toHaveLength(1);
		const firstId = openBeforeExit[0].attributionId;
		const stalePersistedOpenCopy: CrewSessionAttributionRow = {
			...openBeforeExit[0],
			effectiveToMs: null,
		};

		tap.handleSessionExit({
			sessionId: 'sess-crew',
			tabId: 'tab-1',
			exitCode: 0,
			timestampMs: 1700000008000,
		});
		expect(endedAttributions).toHaveLength(1);
		expect(endedAttributions[0]).toMatchObject({
			attributionId: firstId,
			effectiveToMs: 1700000008000,
		});

		const snapAfterExit = tap.readStatsTelemetrySnapshot({
			explicitAttributions: [stalePersistedOpenCopy],
		});
		expect(snapAfterExit.attributedTurns.map((t) => t.queryEventId)).toEqual(['qe-1']);

		tap.handleProcessChunk({
			sessionId: 'sess-crew',
			tabId: 'tab-1',
			projectPath: SECRET_PROJ,
			chunk: '[NECKBEARD-TASK] second turn',
			timestampMs: 1700000024000,
		});
		const allIntervals = tap.getLiveAttributions();
		expect(allIntervals).toHaveLength(2);
		expect(allIntervals[0].effectiveToMs).toBe(1700000008000);
		expect(allIntervals[1].attributionId).not.toBe(firstId);
		expect(allIntervals[1].effectiveToMs).toBeNull();

		const mismatchTap = new MaestroSessionTap({ statsDbPath });
		const mismatchSnap = mismatchTap.readStatsTelemetrySnapshot({
			explicitAttributions: [
				makeAttr({
					attributionId: 'attr-wrong-ws',
					workspaceHash: hashWorkspacePath('/Users/alice/dev/other-project'),
					personaId: 'rainmaker',
				}),
			],
		});
		expect(mismatchSnap.attributedTurns).toHaveLength(0);
	});

	it('attaches subscribeUsage, aggregates streaming usage per turn until turn boundary, emits [crew-meter] lines, and cleans up on stopAll()', () => {
		const unsubUsage = vi.fn();
		let usageListener:
			| ((ev: {
					sessionId: string;
					tabId?: string | null;
					projectPath?: string | null;
					inputTokens?: number | null;
					outputTokens?: number | null;
					costUsd?: number | null;
					timestampMs?: number;
			  }) => void)
			| null = null;
		const turnEvents: Array<{
			personaId: string;
			observedTurnBillable: number;
			costUsd: number | null;
			turnIndexInRun: number;
			attemptCount?: number;
		}> = [];

		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) =>
				turnEvents.push({
					personaId: ev.personaId,
					observedTurnBillable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
					turnIndexInRun: ev.turnIndexInRun,
					attemptCount: ev.attemptCount,
				}),
			callbacks: {
				subscribeUsage: (fn) => {
					usageListener = fn;
					return unsubUsage;
				},
			},
		});

		tap.attach();
		expect(usageListener).not.toBeNull();

		const base = { sessionId: 'sess-u', tabId: 'tab-1', projectPath: APP_PROJ };
		tap.handleProcessChunk({
			...base,
			chunk:
				'[EDGELORD-TASK] Security audit\n[crew-meter tokens=4200 cost=0.05 slice=sec-1 round=2]',
			timestampMs: 1700000200000,
		});
		expect(turnEvents).toHaveLength(1);
		expect(turnEvents[0]).toMatchObject({
			personaId: 'edgelord',
			observedTurnBillable: 4200,
			attemptCount: 2,
		});

		// Trailing usage + history for same metered turn must not double-count
		usageListener!({
			...base,
			inputTokens: 3200,
			outputTokens: 1000,
			costUsd: 0.05,
			timestampMs: 1700000201000,
		});
		tap.handleHistoryEntry({
			...base,
			summary: 'Completed metered turn',
			inputTokens: 3200,
			outputTokens: 1000,
			costUsd: 0.05,
			timestampMs: 1700000202000,
		});
		expect(turnEvents).toHaveLength(1);

		// Three streaming updates inside one turn accumulate without mid-turn emission
		usageListener!({
			...base,
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.01,
			timestampMs: 1700000210000,
		});
		usageListener!({
			...base,
			inputTokens: 2000,
			outputTokens: 300,
			costUsd: 0.02,
			timestampMs: 1700000211000,
		});
		usageListener!({
			...base,
			inputTokens: 3000,
			outputTokens: 1000,
			costUsd: 0.06,
			timestampMs: 1700000212000,
		});
		expect(turnEvents).toHaveLength(1);

		tap.handleHistoryEntry({
			...base,
			summary: 'Completed security audit',
			timestampMs: 1700000215000,
		});
		expect(turnEvents).toHaveLength(2);
		expect(turnEvents[1]).toMatchObject({
			personaId: 'edgelord',
			observedTurnBillable: 7500,
			turnIndexInRun: 1,
		});
		expect(turnEvents[1].costUsd).toBeCloseTo(0.09, 6);

		tap.handleSessionExit({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			exitCode: 0,
			timestampMs: 1700000220000,
		});
		expect(turnEvents).toHaveLength(2);

		tap.stopAll();
		expect(unsubUsage).toHaveBeenCalledTimes(1);
	});

	it('flushes accumulated streaming usage once on handleSessionExit when no history entry fires and avoids double-counting with [crew-meter]', () => {
		const turnEvents: Array<{
			personaId: string;
			observedTurnBillable: number;
			costUsd: number | null;
			turnIndexInRun: number;
		}> = [];
		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) =>
				turnEvents.push({
					personaId: ev.personaId,
					observedTurnBillable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
					turnIndexInRun: ev.turnIndexInRun,
				}),
		});

		const baseA = { sessionId: 'sess-exit-flush', tabId: 'tab-a', projectPath: APP_PROJ };
		tap.handleProcessChunk({
			...baseA,
			chunk: '[NECKBEARD-TASK] Build parser',
			timestampMs: 1700000300000,
		});
		tap.handleUsageEvent({
			...baseA,
			inputTokens: 1500,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000301000,
		});
		tap.handleUsageEvent({
			...baseA,
			inputTokens: 2000,
			outputTokens: 400,
			costUsd: 0.03,
			timestampMs: 1700000302000,
		});
		tap.handleUsageEvent({
			...baseA,
			inputTokens: 600,
			outputTokens: 100,
			costUsd: 0.01,
			timestampMs: 1700000303000,
		});
		expect(turnEvents).toHaveLength(0);

		tap.handleSessionExit({
			sessionId: 'sess-exit-flush',
			tabId: 'tab-a',
			exitCode: 0,
			timestampMs: 1700000305000,
		});
		expect(turnEvents).toHaveLength(1);
		expect(turnEvents[0]).toMatchObject({
			personaId: 'neckbeard',
			observedTurnBillable: 5100,
			turnIndexInRun: 1,
		});
		expect(turnEvents[0].costUsd).toBeCloseTo(0.06, 6);

		const baseB = { sessionId: 'sess-meter-dedupe', tabId: 'tab-b', projectPath: APP_PROJ };
		tap.handleProcessChunk({
			...baseB,
			chunk: '[HIPSTER-TASK] Polish layout',
			timestampMs: 1700000400000,
		});
		tap.handleUsageEvent({
			...baseB,
			inputTokens: 2000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000401000,
		});
		tap.handleProcessChunk({
			...baseB,
			chunk: '[crew-meter tokens=2500 cost=0.02 slice=ui-1 round=1]',
			timestampMs: 1700000402000,
		});
		tap.handleHistoryEntry({
			...baseB,
			inputTokens: 2000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000403000,
		});
		expect(turnEvents).toHaveLength(2);
		expect(turnEvents[1]).toMatchObject({ personaId: 'hipster', observedTurnBillable: 2500 });
	});

	it('closes open attributions in stopAll(), ignores ambiguous tabId=null multi-tab history flushes, and attributes turns emitting their first Crew signal mid-response', () => {
		const endedOnStop: CrewSessionAttributionRow[] = [];
		const watchdogTurns: Array<{ personaId: string; tabId: string | null; billable: number }> = [];
		const tap = new MaestroSessionTap({
			statsDbPath,
			onAttributionEnded: (attr) => endedOnStop.push({ ...attr }),
			onTurnTelemetry: (ev) =>
				watchdogTurns.push({
					personaId: ev.personaId,
					tabId: ev.tabId,
					billable: ev.observedTurnBillable,
				}),
		});

		tap.handleProcessChunk({
			sessionId: 'sess-stop',
			tabId: 'tab-1',
			projectPath: APP_PROJ,
			chunk: '[NECKBEARD-TASK] Start work',
			timestampMs: 1700000500000,
		});
		expect(tap.getLiveAttributions()).toHaveLength(1);
		expect(tap.getLiveAttributions()[0].effectiveToMs).toBeNull();

		tap.stopAll();
		expect(endedOnStop).toHaveLength(1);
		expect(endedOnStop[0].effectiveToMs).not.toBeNull();
		expect(tap.getLiveAttributions()).toHaveLength(0);

		tap.handleUsageEvent({
			sessionId: 'sess-stop',
			tabId: 'tab-1',
			projectPath: APP_PROJ,
			inputTokens: 1000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000600000,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-stop',
			tabId: 'tab-1',
			projectPath: APP_PROJ,
			inputTokens: 1000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000601000,
		});
		expect(watchdogTurns).toHaveLength(0);

		// Multi-tab ambiguity with tabId=null
		tap.handleProcessChunk({
			sessionId: 'sess-multi',
			tabId: 'tab-a',
			projectPath: APP_PROJ,
			chunk: '[NECKBEARD-TASK] Tab A',
			timestampMs: 1700000700000,
		});
		tap.handleProcessChunk({
			sessionId: 'sess-multi',
			tabId: 'tab-b',
			projectPath: APP_PROJ,
			chunk: '[HIPSTER-TASK] Tab B',
			timestampMs: 1700000700100,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-multi',
			tabId: 'tab-a',
			projectPath: APP_PROJ,
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.01,
			timestampMs: 1700000701000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-multi',
			tabId: 'tab-b',
			projectPath: APP_PROJ,
			inputTokens: 2000,
			outputTokens: 300,
			costUsd: 0.02,
			timestampMs: 1700000701500,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-multi',
			tabId: null,
			projectPath: APP_PROJ,
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.01,
			timestampMs: 1700000702000,
		});
		expect(watchdogTurns).toHaveLength(0);

		tap.handleHistoryEntry({
			sessionId: 'sess-multi',
			tabId: 'tab-a',
			projectPath: APP_PROJ,
			timestampMs: 1700000703000,
		});
		expect(watchdogTurns).toEqual([{ personaId: 'neckbeard', tabId: 'tab-a', billable: 1200 }]);

		tap.handleHistoryEntry({
			sessionId: 'sess-multi',
			tabId: null,
			projectPath: APP_PROJ,
			timestampMs: 1700000704000,
		});
		expect(watchdogTurns).toHaveLength(2);
		expect(watchdogTurns[1]).toEqual({ personaId: 'hipster', tabId: 'tab-b', billable: 2300 });

		// Mid-response signal during qe-2 matches qe-2, not earlier qe-1
		const midTurnSnap = tap.readStatsTelemetrySnapshot({
			explicitAttributions: [
				makeAttr({
					attributionId: 'attr-mid-turn',
					personaId: 'cipherpunk',
					effectiveFromMs: 1700000011500,
					effectiveToMs: 1700000013100,
					createdAtMs: 1700000011500,
				}),
			],
		});
		expect(midTurnSnap.attributedTurns.map((t) => t.queryEventId)).toEqual(['qe-2']);
		expect(midTurnSnap.attributedTurns[0].personaId).toBe('cipherpunk');
	});

	it('does not reopen or double-emit a metered turn when final usage arrives after result text before exit', () => {
		const emittedTurns: Array<{ personaId: string; billable: number; costUsd: number | null }> = [];
		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) =>
				emittedTurns.push({
					personaId: ev.personaId,
					billable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
				}),
		});
		const base = { sessionId: 'sess-batch-meter', tabId: 'tab-1', projectPath: APP_PROJ };

		tap.handleProcessChunk({
			...base,
			chunk: '[NECKBEARD-DONE] Shipped fix\n[crew-meter tokens=3500 cost=0.04 slice=fix-1 round=1]',
			timestampMs: 1_700_000_900_000,
		});
		expect(emittedTurns).toHaveLength(1);

		tap.handleUsageEvent({
			...base,
			inputTokens: 2500,
			outputTokens: 1000,
			costUsd: 0.04,
			timestampMs: 1_700_000_900_050,
		});
		tap.handleSessionExit({
			sessionId: 'sess-batch-meter',
			tabId: 'tab-1',
			exitCode: 0,
			timestampMs: 1_700_000_900_100,
		});
		expect(emittedTurns).toEqual([{ personaId: 'neckbeard', billable: 3500, costUsd: 0.04 }]);
	});

	it('converts Claude cumulative costUsd totals to per-turn deltas without over-counting or carrying prior turns forward', () => {
		const turnEvents: Array<{
			personaId: string;
			observedTurnBillable: number;
			costUsd: number | null;
			turnIndexInRun: number;
		}> = [];
		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) =>
				turnEvents.push({
					personaId: ev.personaId,
					observedTurnBillable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
					turnIndexInRun: ev.turnIndexInRun,
				}),
		});
		const base = { sessionId: 'sess-claude-cum', tabId: 'tab-1', projectPath: APP_PROJ };

		tap.handleProcessChunk({
			...base,
			chunk: '/rainmaker Scope the rollout',
			timestampMs: 1_700_001_000_000,
		});
		tap.handleUsageEvent({
			...base,
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.02,
			timestampMs: 1_700_001_001_000,
		});
		tap.handleUsageEvent({
			...base,
			inputTokens: 1500,
			outputTokens: 300,
			costUsd: 0.05,
			costIsCumulative: true,
			timestampMs: 1_700_001_002_000,
		});
		tap.handleUsageEvent({
			...base,
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0.05,
			costIsCumulative: true,
			timestampMs: 1_700_001_003_000,
		});
		tap.handleHistoryEntry({ ...base, summary: 'Turn 1 complete', timestampMs: 1_700_001_004_000 });

		expect(turnEvents).toHaveLength(1);
		expect(turnEvents[0].observedTurnBillable).toBe(3000);
		expect(turnEvents[0].costUsd).toBeCloseTo(0.05, 6);

		tap.handleUsageEvent({
			...base,
			inputTokens: 800,
			outputTokens: 200,
			costUsd: 0.09,
			costIsCumulative: true,
			timestampMs: 1_700_001_010_000,
		});
		tap.handleSessionExit({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			exitCode: 0,
			timestampMs: 1_700_001_011_000,
		});
		expect(turnEvents).toHaveLength(2);
		expect(turnEvents[1].observedTurnBillable).toBe(1000);
		expect(turnEvents[1].costUsd).toBeCloseTo(0.04, 6);
	});

	it('creates a new active attribution interval when switching /rainmaker -> /neckbeard -> /rainmaker while keeping multi-persona drafts concurrent', () => {
		const emittedTurns: Array<{ personaId: string; billable: number }> = [];
		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) =>
				emittedTurns.push({ personaId: ev.personaId, billable: ev.observedTurnBillable }),
		});
		const base = { sessionId: 'sess-switch', tabId: 'tab-1', projectPath: APP_PROJ };

		tap.handleProcessChunk({ ...base, chunk: '/rainmaker Initial plan\n', timestampMs: 1000 });
		tap.handleProcessChunk({ ...base, chunk: '/neckbeard Implement feature\n', timestampMs: 2000 });
		tap.handleProcessChunk({ ...base, chunk: '/rainmaker Final review\n', timestampMs: 3000 });
		tap.handleUsageEvent({
			...base,
			inputTokens: 1000,
			outputTokens: 500,
			costUsd: 0.03,
			timestampMs: 3500,
		});
		tap.handleHistoryEntry({ ...base, summary: 'Final review complete', timestampMs: 3600 });
		expect(emittedTurns).toEqual([{ personaId: 'rainmaker', billable: 1500 }]);

		const rainmakerAttrs = tap
			.getLiveAttributions()
			.filter((a) => a.sessionId === 'sess-switch' && a.personaId === 'rainmaker')
			.sort((a, b) => a.effectiveFromMs - b.effectiveFromMs);
		expect(rainmakerAttrs).toHaveLength(2);
		expect(rainmakerAttrs[0]).toMatchObject({ effectiveFromMs: 1000, effectiveToMs: 3000 });
		expect(rainmakerAttrs[1]).toMatchObject({ effectiveFromMs: 3000, effectiveToMs: null });

		tap.handleProcessChunk({
			sessionId: 'sess-multi',
			tabId: 'tab-2',
			projectPath: APP_PROJ,
			chunk: '[CREW-DRAFT personas=rainmaker,neckbeard rigor=standard]\n',
			timestampMs: 4000,
		});
		const multiOpen = tap
			.getLiveAttributions()
			.filter((a) => a.sessionId === 'sess-multi' && a.effectiveToMs === null)
			.map((a) => a.personaId)
			.sort();
		expect(multiOpen).toEqual(['neckbeard', 'rainmaker']);
	});
});
