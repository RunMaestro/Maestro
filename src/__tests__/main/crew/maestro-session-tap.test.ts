import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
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

function createFixtureStatsDb(dbPath: string): void {
	const db = new Database(dbPath);
	db.exec(`
		CREATE TABLE query_events (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			agent_type TEXT NOT NULL,
			source TEXT NOT NULL CHECK(source IN ('user', 'auto')),
			start_time INTEGER NOT NULL,
			duration INTEGER NOT NULL,
			project_path TEXT,
			tab_id TEXT,
			input_tokens INTEGER,
			output_tokens INTEGER,
			cache_read_tokens INTEGER,
			cache_creation_tokens INTEGER,
			cost_usd REAL
		);
		CREATE TABLE auto_run_sessions (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			agent_type TEXT NOT NULL,
			document_path TEXT,
			start_time INTEGER NOT NULL,
			duration INTEGER NOT NULL,
			tasks_total INTEGER,
			tasks_completed INTEGER,
			project_path TEXT
		);
		CREATE TABLE auto_run_tasks (
			id TEXT PRIMARY KEY,
			auto_run_session_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			agent_type TEXT NOT NULL,
			task_index INTEGER NOT NULL,
			task_content TEXT,
			start_time INTEGER NOT NULL,
			duration INTEGER NOT NULL,
			success INTEGER NOT NULL
		);
	`);

	const insertQuery = db.prepare(
		`INSERT INTO query_events
		 (id, session_id, agent_type, source, start_time, duration, project_path, tab_id,
		  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	);

	// 1. Explicitly attributed user turn
	insertQuery.run(
		'qe-1',
		'sess-crew',
		'claude-code',
		'user',
		1700000005000,
		2400,
		'/Users/alice/dev/secret-project',
		'tab-1',
		1000,
		500,
		2000,
		100,
		0.05
	);
	// 2. Explicitly attributed auto turn (already captured in query_events(source='auto'))
	insertQuery.run(
		'qe-2',
		'sess-crew',
		'claude-code',
		'auto',
		1700000010000,
		3100,
		'/Users/alice/dev/secret-project',
		'tab-1',
		800,
		300,
		1000,
		50,
		0.03
	);
	// 3. Unattributed historical turn (must stay in unattributed_direct_harness, NEVER regex-guessed)
	insertQuery.run(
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
		0.12
	);
	// 4. Legacy unpriced turn (NULL tokens and cost_usd)
	insertQuery.run(
		'qe-4',
		'sess-crew',
		'claude-code',
		'user',
		1700000020000,
		900,
		'/Users/alice/dev/secret-project',
		'tab-1',
		null,
		null,
		null,
		null,
		null
	);

	// Auto-run session + task rows for sess-crew (already covered by qe-2 source='auto')
	db.prepare(
		`INSERT INTO auto_run_sessions
		 (id, session_id, agent_type, document_path, start_time, duration, tasks_total, tasks_completed, project_path)
		 VALUES ('ars-1', 'sess-crew', 'claude-code', '/Users/alice/dev/secret-project/plan.md', 1700000010000, 3100, 1, 1, '/Users/alice/dev/secret-project')`
	).run();
	db.prepare(
		`INSERT INTO auto_run_tasks
		 (id, auto_run_session_id, session_id, agent_type, task_index, task_content, start_time, duration, success)
		 VALUES ('art-1', 'ars-1', 'sess-crew', 'claude-code', 0, 'Run task', 1700000010000, 3100, 1)`
	).run();
	// Separate uncovered auto-run task for a session with no query_events(source='auto')
	db.prepare(
		`INSERT INTO auto_run_tasks
		 (id, auto_run_session_id, session_id, agent_type, task_index, task_content, start_time, duration, success)
		 VALUES ('art-2', 'ars-1', 'sess-legacy-auto', 'claude-code', 1, 'Legacy auto task', 1700000015000, 2000, 1)`
	).run();

	db.close();
}

describe('MaestroSessionTap (Source C Ingestor)', () => {
	let tempDir: string;
	let statsDbPath: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-session-tap-'));
		statsDbPath = path.join(tempDir, 'stats.db');
		createFixtureStatsDb(statsDbPath);
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('has zero electron imports (Electron-free invariant)', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/ingestors/maestro-session-tap.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/from\s+['"]electron['"]/);
		expect(src).not.toMatch(/require\(['"]electron['"]\)/);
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
		expect(signals.some((s) => s.kind === 'slash_command' && s.personaId === 'hipster')).toBe(true);
		expect(signals.some((s) => s.kind === 'slash_command' && s.personaId === 'edgelord')).toBe(
			true
		);
		expect(signals.some((s) => s.kind === 'wire_envelope' && s.personaId === 'rainmaker')).toBe(
			true
		);
		expect(signals.some((s) => s.kind === 'wire_envelope' && s.personaId === 'propellerhead')).toBe(
			true
		);
		expect(signals.some((s) => s.kind === 'wire_envelope' && s.personaId === 'neckbeard')).toBe(
			true
		);
		expect(signals.some((s) => s.kind === 'wire_envelope' && s.rawTag === '[CREW-PUSHBACK]')).toBe(
			true
		);
		expect(signals.some((s) => s.kind === 'git_trailer' && s.personaId === 'measureup')).toBe(true);
		expect(signals.some((s) => s.personaId === 'biomed_auditor')).toBe(true);
	});

	it('detects seamlessly attached [CREW-DRAFT] persona lists and dynamic auto preambles', () => {
		const explicitDraft =
			'[CREW-DRAFT preset=fast-spike personas=neckbeard,hipster mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nUse installed Crew persona skills lazily on demand.';
		const explicitSignals = detectCrewSignals(explicitDraft);
		expect(explicitSignals.some((s) => s.personaId === 'neckbeard')).toBe(true);
		expect(explicitSignals.some((s) => s.personaId === 'hipster')).toBe(true);

		const autoDraft =
			'[CREW-DRAFT preset=auto personas=auto mode=composer autonomy=strategic verify=single_verifier waves=1 weight=2.0x]\nAnalyze the request and use Crew (/crew).';
		const autoSignals = detectCrewSignals(autoDraft);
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

		// Split `[NECKBEARD-DONE]` across two chunks
		chunkListener!({
			sessionId: 'sess-live',
			tabId: 'tab-live',
			projectPath: '/Users/alice/dev/secret-project',
			chunk: 'Working... [NECKBE',
			timestampMs: 1700000100000,
		});
		chunkListener!({
			sessionId: 'sess-live',
			tabId: 'tab-live',
			projectPath: '/Users/alice/dev/secret-project',
			chunk: 'ARD-DONE] All tests pass',
			timestampMs: 1700000101000,
		});

		const observations = tap.getRecentObservations();
		expect(observations).toHaveLength(1);
		expect(observations[0].personaId).toBe('neckbeard');
		expect(observations[0].sourceTier).toBe('C');
		expect(observations[0].verifiedValueVv).toBe(0);
		expect(observations[0].vvLabel).toBe(TIER_C_UNVERIFIED_LABEL);
		expect(observations[0].gatePassed).toBe(false);
		expect(observations[0].acceptedBy).toBeNull();
		expect(observations[0].workspaceLabel).toBe('secret-project');
		expect(JSON.stringify(observations[0])).not.toContain('/Users/alice');
		expect(onAttribution).toHaveBeenCalledTimes(1);

		tap.stopAll();
		expect(tap.isAttached()).toBe(false);
		expect(unsubChunk).toHaveBeenCalledTimes(1);
	});

	it('enforces 0.0 VV Tier C, unattributed_direct_harness conservation, and zero auto_run_tasks double-counting', () => {
		const tap = new MaestroSessionTap({ statsDbPath });

		const explicitAttributions: CrewSessionAttributionRow[] = [
			{
				attributionId: 'attr-crew-1',
				sessionId: 'sess-crew',
				tabId: 'tab-1',
				workspaceHash: hashWorkspacePath('/Users/alice/dev/secret-project'),
				personaId: 'edgelord',
				source: 'wire_envelope',
				effectiveFromMs: 1700000000000,
				effectiveToMs: null,
				createdAtMs: 1700000000000,
			},
		];

		const snapshot = tap.readStatsTelemetrySnapshot({ explicitAttributions });
		expect(snapshot.status).toBe('ok');

		// 3 turns on sess-crew/tab-1 attributed; 1 historical turn on sess-historical stays unattributed
		expect(snapshot.attributedTurns).toHaveLength(3);
		for (const turn of snapshot.attributedTurns) {
			expect(turn.sourceTier).toBe('C');
			expect(turn.verifiedValueVv).toBe(0);
			expect(turn.vvLabel).toBe(TIER_C_UNVERIFIED_LABEL);
			expect(turn.gatePassed).toBe(false);
			expect(turn.acceptedBy).toBeNull();
			expect(turn.personaId).toBe('edgelord');
			expect(turn.workspaceLabel).toBe('secret-project');
			expect(hasForbiddenCrewDtoKeys(turn)).toBe(false);
			expect(JSON.stringify(turn)).not.toContain('/Users/alice');
		}

		// Legacy unpriced turn (qe-4) must preserve null costUsd and isPriced=false
		const unpriced = snapshot.attributedTurns.find((t) => t.queryEventId === 'qe-4');
		expect(unpriced?.costUsd).toBeNull();
		expect(unpriced?.isPriced).toBe(false);

		// Unattributed conservation: attributed + unattributed === 100% of query_events
		expect(snapshot.unattributed.bucket).toBe(UNATTRIBUTED_DIRECT_HARNESS_BUCKET);
		expect(snapshot.unattributed.turnsCount).toBe(1);
		expect(snapshot.unattributed.totalTokens).toBe(5000);
		expect(snapshot.unattributed.totalCostUsd).toBeCloseTo(0.12, 6);

		expect(snapshot.conservation.totalQueryEventsRead).toBe(4);
		expect(
			snapshot.conservation.attributedTurnsCount + snapshot.conservation.unattributedTurnsCount
		).toBe(snapshot.conservation.totalQueryEventsRead);
		expect(snapshot.conservation.attributedTokens + snapshot.conservation.unattributedTokens).toBe(
			snapshot.conservation.totalTokens
		);
		expect(
			snapshot.conservation.attributedCostUsd + snapshot.conservation.unattributedCostUsd
		).toBeCloseTo(snapshot.conservation.totalCostUsd, 6);

		// Zero double-counting: art-1 (on sess-crew, covered by qe-2 source='auto') is excluded;
		// art-2 (on sess-legacy-auto, not in query_events(source='auto')) is counted as uncovered.
		expect(snapshot.excludedAutoRunTasksCount).toBe(1);
		expect(snapshot.uncoveredAutoRunTasksCount).toBe(1);
	});

	it('avoids quadratic newline backtracking on 30 KB newlines and bounds handleHistoryEntry scan size', () => {
		const newlines30k = '\n'.repeat(30_000) + 'Crew: NeckBeard\n';
		const t0 = performance.now();
		const signals = detectCrewSignals(newlines30k);
		expect(performance.now() - t0).toBeLessThan(50);
		expect(signals.some((s) => s.kind === 'git_trailer' && s.personaId === 'neckbeard')).toBe(true);

		// Huge transcript in handleHistoryEntry stays fast and captures head + tail signals
		const tap = new MaestroSessionTap({ statsDbPath });
		const middle = 'x'.repeat(250_000);
		const t1 = performance.now();
		const obs = tap.handleHistoryEntry({
			sessionId: 'sess-big',
			tabId: 'tab-big',
			summary: '[RAINMAKER-TASK] kickoff',
			fullResponse: middle,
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

		const first = tap.handleProcessChunk({
			sessionId: 'sess-ov',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			chunk: 'Status: [NECKBEARD-DONE]',
			timestampMs: 1700000100000,
		});
		expect(first).toHaveLength(1);
		expect(onAttribution).toHaveBeenCalledTimes(1);

		// Subsequent ordinary chunks MUST NOT re-emit the completed tag from the overlap window
		const second = tap.handleProcessChunk({
			sessionId: 'sess-ov',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			chunk: ' all checks green.',
			timestampMs: 1700000101000,
		});
		expect(second).toHaveLength(0);
		expect(onAttribution).toHaveBeenCalledTimes(1);

		// A new tag split across chunk 3 and chunk 4 emits exactly once when it finishes in chunk 4
		const third = tap.handleProcessChunk({
			sessionId: 'sess-ov',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			chunk: ' Next: [EDGELORD-',
			timestampMs: 1700000102000,
		});
		expect(third).toHaveLength(0);

		const fourth = tap.handleProcessChunk({
			sessionId: 'sess-ov',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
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

		// Turn 1 opens interval 1 on secret-project
		tap.handleProcessChunk({
			sessionId: 'sess-crew',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/secret-project',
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

		// Process exits at 1700000008000 -> closes interval 1 and invokes onAttributionEnded
		tap.handleSessionExit({
			sessionId: 'sess-crew',
			tabId: 'tab-1',
			exitCode: 0,
			timestampMs: 1700000008000,
		});
		expect(endedAttributions).toHaveLength(1);
		expect(endedAttributions[0].attributionId).toBe(firstId);
		expect(endedAttributions[0].effectiveToMs).toBe(1700000008000);

		// Even if stalePersistedOpenCopy still has effectiveToMs: null, the closed live row supersedes it
		// so only turns <= 1700000008000 match (qe-1 at 5000, excluding qe-2 at 10000 and qe-4)
		const snapAfterExit = tap.readStatsTelemetrySnapshot({
			explicitAttributions: [stalePersistedOpenCopy],
		});
		expect(snapAfterExit.attributedTurns.map((t) => t.queryEventId)).toEqual(['qe-1']);

		// Later turn on same session+tab opens a NEW attribution interval without overwriting interval 1
		tap.handleProcessChunk({
			sessionId: 'sess-crew',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/secret-project',
			chunk: '[NECKBEARD-TASK] second turn',
			timestampMs: 1700000024000,
		});
		const allIntervals = tap.getLiveAttributions();
		expect(allIntervals).toHaveLength(2);
		expect(allIntervals[0].effectiveToMs).toBe(1700000008000);
		expect(allIntervals[1].attributionId).not.toBe(firstId);
		expect(allIntervals[1].effectiveToMs).toBeNull();

		// Workspace mismatch MUST be rejected when both attribution and event have known workspaces
		const mismatchTap = new MaestroSessionTap({ statsDbPath });
		const mismatchSnap = mismatchTap.readStatsTelemetrySnapshot({
			explicitAttributions: [
				{
					attributionId: 'attr-wrong-ws',
					sessionId: 'sess-crew',
					tabId: 'tab-1',
					workspaceHash: hashWorkspacePath('/Users/alice/dev/other-project'),
					personaId: 'rainmaker',
					source: 'wire_envelope',
					effectiveFromMs: 1700000000000,
					effectiveToMs: null,
					createdAtMs: 1700000000000,
				},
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
			onTurnTelemetry: (ev) => {
				turnEvents.push({
					personaId: ev.personaId,
					observedTurnBillable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
					turnIndexInRun: ev.turnIndexInRun,
					attemptCount: ev.attemptCount,
				});
			},
			callbacks: {
				subscribeUsage: (fn) => {
					usageListener = fn;
					return unsubUsage;
				},
			},
		});

		tap.attach();
		expect(usageListener).not.toBeNull();

		tap.handleProcessChunk({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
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

		// Trailing usage + turn closeout for the SAME metered turn MUST NOT reopen or double-count it
		usageListener!({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 3200,
			outputTokens: 1000,
			costUsd: 0.05,
			timestampMs: 1700000201000,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			summary: 'Completed metered turn',
			inputTokens: 3200,
			outputTokens: 1000,
			costUsd: 0.05,
			timestampMs: 1700000202000,
		});
		expect(turnEvents).toHaveLength(1);

		// Next turn (no explicit meter): three streaming usage updates inside one turn MUST NOT emit mid-turn
		usageListener!({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.01,
			timestampMs: 1700000210000,
		});
		usageListener!({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 2000,
			outputTokens: 300,
			costUsd: 0.02,
			timestampMs: 1700000211000,
		});
		usageListener!({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 3000,
			outputTokens: 1000,
			costUsd: 0.06,
			timestampMs: 1700000212000,
		});
		expect(turnEvents).toHaveLength(1);

		// Finishing the turn via history flushes ONE aggregated sample (7500 tokens, $0.09)
		tap.handleHistoryEntry({
			sessionId: 'sess-u',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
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

		// Subsequent exit after history flush must NOT double-count the already flushed turn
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
			onTurnTelemetry: (ev) => {
				turnEvents.push({
					personaId: ev.personaId,
					observedTurnBillable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
					turnIndexInRun: ev.turnIndexInRun,
				});
			},
		});

		tap.handleProcessChunk({
			sessionId: 'sess-exit-flush',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			chunk: '[NECKBEARD-TASK] Build parser',
			timestampMs: 1700000300000,
		});

		// 3 streaming usage deltas within a single turn -> still 0 emitted before turn boundary
		tap.handleUsageEvent({
			sessionId: 'sess-exit-flush',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1500,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000301000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-exit-flush',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 2000,
			outputTokens: 400,
			costUsd: 0.03,
			timestampMs: 1700000302000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-exit-flush',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 600,
			outputTokens: 100,
			costUsd: 0.01,
			timestampMs: 1700000303000,
		});
		expect(turnEvents).toHaveLength(0);

		// Process exit flushes the 3 deltas as 1 aggregated turn sample (5100 tokens, $0.06)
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

		// When streaming usage precedes an explicit [crew-meter ...] line, history must not double-count
		tap.handleProcessChunk({
			sessionId: 'sess-meter-dedupe',
			tabId: 'tab-b',
			projectPath: '/Users/alice/dev/app',
			chunk: '[HIPSTER-TASK] Polish layout',
			timestampMs: 1700000400000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-meter-dedupe',
			tabId: 'tab-b',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 2000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000401000,
		});
		tap.handleProcessChunk({
			sessionId: 'sess-meter-dedupe',
			tabId: 'tab-b',
			projectPath: '/Users/alice/dev/app',
			chunk: '[crew-meter tokens=2500 cost=0.02 slice=ui-1 round=1]',
			timestampMs: 1700000402000,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-meter-dedupe',
			tabId: 'tab-b',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 2000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000403000,
		});
		expect(turnEvents).toHaveLength(2);
		expect(turnEvents[1]).toMatchObject({
			personaId: 'hipster',
			observedTurnBillable: 2500,
		});
	});

	it('closes open attributions in stopAll(), ignores ambiguous tabId=null multi-tab history flushes, and attributes turns emitting their first Crew signal mid-response', () => {
		// 1. stopAll() closes open attributions and prevents inheriting stale personas after re-attach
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
			projectPath: '/Users/alice/dev/app',
			chunk: '[NECKBEARD-TASK] Start work',
			timestampMs: 1700000500000,
		});
		expect(tap.getLiveAttributions()).toHaveLength(1);
		expect(tap.getLiveAttributions()[0].effectiveToMs).toBeNull();

		tap.stopAll();
		expect(endedOnStop).toHaveLength(1);
		expect(endedOnStop[0].effectiveToMs).not.toBeNull();
		// Closed interval stays available for historical reads
		expect(tap.getLiveAttributions()).toHaveLength(1);
		expect(tap.getLiveAttributions()[0].effectiveToMs).not.toBeNull();

		// Usage after stopAll() without a new signal must NOT inherit the old persona
		tap.handleUsageEvent({
			sessionId: 'sess-stop',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000600000,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-stop',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1000,
			outputTokens: 500,
			costUsd: 0.02,
			timestampMs: 1700000601000,
		});
		expect(watchdogTurns).toHaveLength(0);

		// 2. handleHistoryEntry with tabId=null must NOT settle sibling pending tabs when >1 tab is pending
		tap.handleProcessChunk({
			sessionId: 'sess-multi',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			chunk: '[NECKBEARD-TASK] Tab A',
			timestampMs: 1700000700000,
		});
		tap.handleProcessChunk({
			sessionId: 'sess-multi',
			tabId: 'tab-b',
			projectPath: '/Users/alice/dev/app',
			chunk: '[HIPSTER-TASK] Tab B',
			timestampMs: 1700000700100,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-multi',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.01,
			timestampMs: 1700000701000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-multi',
			tabId: 'tab-b',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 2000,
			outputTokens: 300,
			costUsd: 0.02,
			timestampMs: 1700000701500,
		});
		// Ambiguous history entry (tabId omitted) must NOT flush tab-a or tab-b
		tap.handleHistoryEntry({
			sessionId: 'sess-multi',
			tabId: null,
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.01,
			timestampMs: 1700000702000,
		});
		expect(watchdogTurns).toHaveLength(0);

		// Explicit tab-a completion flushes only tab-a; tab-b remains intact until its own completion
		tap.handleHistoryEntry({
			sessionId: 'sess-multi',
			tabId: 'tab-a',
			projectPath: '/Users/alice/dev/app',
			timestampMs: 1700000703000,
		});
		expect(watchdogTurns).toHaveLength(1);
		expect(watchdogTurns[0]).toEqual({ personaId: 'neckbeard', tabId: 'tab-a', billable: 1200 });

		// Now only tab-b is pending, so an unambiguous history flush settles tab-b once
		tap.handleHistoryEntry({
			sessionId: 'sess-multi',
			tabId: null,
			projectPath: '/Users/alice/dev/app',
			timestampMs: 1700000704000,
		});
		expect(watchdogTurns).toHaveLength(2);
		expect(watchdogTurns[1]).toEqual({ personaId: 'hipster', tabId: 'tab-b', billable: 2300 });

		// 3. Turn emitting its first Crew signal AFTER start_time (mid-response) is attributed,
		//    while an earlier finished turn stays unattributed.
		//    In fixture DB: qe-1 is [1700000005000, 1700000007400], qe-2 is [1700000010000, 1700000013100].
		//    Signal observed mid-turn during qe-2 at 1700000011500 must match qe-2 (and qe-4), NOT qe-1!
		const midTurnSnap = tap.readStatsTelemetrySnapshot({
			explicitAttributions: [
				{
					attributionId: 'attr-mid-turn',
					sessionId: 'sess-crew',
					tabId: 'tab-1',
					workspaceHash: hashWorkspacePath('/Users/alice/dev/secret-project'),
					personaId: 'cipherpunk',
					source: 'wire_envelope',
					effectiveFromMs: 1700000011500,
					effectiveToMs: 1700000013100,
					createdAtMs: 1700000011500,
				},
			],
		});
		expect(midTurnSnap.attributedTurns.map((t) => t.queryEventId)).toEqual(['qe-2']);
		expect(midTurnSnap.attributedTurns[0].personaId).toBe('cipherpunk');
	});

	it('does not reopen or double-emit a metered turn when final usage arrives after result text before exit', () => {
		const emittedTurns: Array<{ personaId: string; billable: number; costUsd: number | null }> = [];
		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) => {
				emittedTurns.push({
					personaId: ev.personaId,
					billable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
				});
			},
		});

		// Batch-mode ExitHandler order: result chunk containing explicit [crew-meter] arrives BEFORE final usage and exit
		tap.handleProcessChunk({
			sessionId: 'sess-batch-meter',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			chunk: '[NECKBEARD-DONE] Shipped fix\n[crew-meter tokens=3500 cost=0.04 slice=fix-1 round=1]',
			timestampMs: 1_700_000_900_000,
		});
		expect(emittedTurns).toHaveLength(1);

		tap.handleUsageEvent({
			sessionId: 'sess-batch-meter',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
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

		// Exactly ONE watchdog sample emitted for the metered turn
		expect(emittedTurns).toHaveLength(1);
		expect(emittedTurns[0]).toEqual({ personaId: 'neckbeard', billable: 3500, costUsd: 0.04 });
	});

	it('converts Claude cumulative costUsd totals to per-turn deltas without over-counting or carrying prior turns forward', () => {
		const turnEvents: Array<{
			personaId: string;
			observedTurnBillable: number;
			costUsd: number | null;
			turnIndexInRun: number;
		}> = [];
		const tap = new MaestroSessionTap({
			onTurnTelemetry: (ev) => {
				turnEvents.push({
					personaId: ev.personaId,
					observedTurnBillable: ev.observedTurnBillable,
					costUsd: ev.costUsd,
					turnIndexInRun: ev.turnIndexInRun,
				});
			},
		});

		tap.handleProcessChunk({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			chunk: '/rainmaker Scope the rollout',
			timestampMs: 1_700_001_000_000,
		});

		// Turn 1: event 1 (mode not yet known) reports $0.02; event 2 reports cumulative $0.05;
		// event 3 repeats cumulative $0.05. Total Turn 1 cost MUST be $0.05 (NOT $0.12!).
		tap.handleUsageEvent({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1000,
			outputTokens: 200,
			costUsd: 0.02,
			timestampMs: 1_700_001_001_000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 1500,
			outputTokens: 300,
			costUsd: 0.05,
			costIsCumulative: true,
			timestampMs: 1_700_001_002_000,
		});
		tap.handleUsageEvent({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0.05,
			costIsCumulative: true,
			timestampMs: 1_700_001_003_000,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
			summary: 'Turn 1 complete',
			timestampMs: 1_700_001_004_000,
		});
		expect(turnEvents).toHaveLength(1);
		expect(turnEvents[0].observedTurnBillable).toBe(3000);
		expect(turnEvents[0].costUsd).toBeCloseTo(0.05, 6);

		// Turn 2 in same process: cumulative total rises from $0.05 to $0.09 -> Turn 2 cost MUST be $0.04!
		tap.handleUsageEvent({
			sessionId: 'sess-claude-cum',
			tabId: 'tab-1',
			projectPath: '/Users/alice/dev/app',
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
			onTurnTelemetry: (ev) => {
				emittedTurns.push({ personaId: ev.personaId, billable: ev.observedTurnBillable });
			},
		});

		const projectPath = '/Users/alice/dev/app';
		tap.handleProcessChunk({
			sessionId: 'sess-switch',
			tabId: 'tab-1',
			projectPath,
			chunk: '/rainmaker Initial plan\n',
			timestampMs: 1000,
		});
		tap.handleProcessChunk({
			sessionId: 'sess-switch',
			tabId: 'tab-1',
			projectPath,
			chunk: '/neckbeard Implement feature\n',
			timestampMs: 2000,
		});
		tap.handleProcessChunk({
			sessionId: 'sess-switch',
			tabId: 'tab-1',
			projectPath,
			chunk: '/rainmaker Final review\n',
			timestampMs: 3000,
		});

		// Live usage after switching back to /rainmaker MUST attribute to rainmaker, not neckbeard
		tap.handleUsageEvent({
			sessionId: 'sess-switch',
			tabId: 'tab-1',
			projectPath,
			inputTokens: 1000,
			outputTokens: 500,
			costUsd: 0.03,
			timestampMs: 3500,
		});
		tap.handleHistoryEntry({
			sessionId: 'sess-switch',
			tabId: 'tab-1',
			projectPath,
			summary: 'Final review complete',
			timestampMs: 3600,
		});
		expect(emittedTurns).toEqual([{ personaId: 'rainmaker', billable: 1500 }]);

		// Earlier RainMaker interval preserves its original effectiveFromMs=1000 while the new interval starts at 3000
		const rainmakerAttrs = tap
			.getLiveAttributions()
			.filter((a) => a.sessionId === 'sess-switch' && a.personaId === 'rainmaker')
			.sort((a, b) => a.effectiveFromMs - b.effectiveFromMs);
		expect(rainmakerAttrs).toHaveLength(2);
		expect(rainmakerAttrs[0].effectiveFromMs).toBe(1000);
		expect(rainmakerAttrs[0].effectiveToMs).toBe(3000);
		expect(rainmakerAttrs[1].effectiveFromMs).toBe(3000);
		expect(rainmakerAttrs[1].effectiveToMs).toBeNull();

		// Multi-persona draft preamble keeps both personas concurrently open without closing either
		tap.handleProcessChunk({
			sessionId: 'sess-multi',
			tabId: 'tab-2',
			projectPath,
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
