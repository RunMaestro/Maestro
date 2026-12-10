/**
 * Phase 3-C Tests: Full `maestro-cli crew` command tree, offline + WS parity,
 * horizon short/long aliases, `dossier export --output --sanitized`, `diagram --at-step --format svg|mermaid`,
 * `chaos-drill`, `open crew --tab --persona`, and Encore-off hiding.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { MaestroNotRunningError } from '../../cli/services/maestro-not-running';
import { listedSubcommands } from '../../cli/utils/encore-gate';
import type { CrewCommandRunner } from '../../main/crew';

const withMaestroClientMock = vi.fn();

vi.mock('../../cli/services/maestro-client', async () => {
	const actual = await vi.importActual<typeof import('../../cli/services/maestro-client')>(
		'../../cli/services/maestro-client'
	);
	return {
		...actual,
		withMaestroClient: (...args: unknown[]) => withMaestroClientMock(...args),
	};
});

import { CREW_AGENT_BLOCKED_WS_ACTIONS } from '../../shared/crew/ipc';
import {
	CALLER_AGENT_ID_ENV_VAR,
	CALLER_AUTORUN_ID_ENV_VAR,
	CALLER_RUN_PROOF_FILE_ENV_VAR,
	CALLER_TAB_ID_ENV_VAR,
} from '../../shared/agentDelegation';
import {
	isAgentSubprocessCaller,
	normalizeCrewHorizon,
	normalizeCrewStamp,
	registerCrewCommands,
	runOfflineCrewAction,
	setCrewCliOfflineOverridesForTests,
} from '../../cli/commands/crew';
import { openModal } from '../../cli/commands/open-modal';

function makeStubRunner(): CrewCommandRunner {
	return async ({ command, args }) => {
		if (command === 'git' && args[0] === '--version') {
			return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 };
		}
		if (command === 'node' && args[0] === '--version') {
			return { stdout: 'v22.5.0\n', stderr: '', exitCode: 0 };
		}
		if (args.includes('doctor')) {
			return {
				stdout: JSON.stringify({ ok: true, issues: [], version: '1.0.0' }),
				stderr: '',
				exitCode: 0,
			};
		}
		if (args.includes('status')) {
			return { stdout: JSON.stringify({ ok: true, installed: true }), stderr: '', exitCode: 0 };
		}
		if (args.includes('plan')) {
			return {
				stdout: JSON.stringify({ ok: true, tasks: [{ id: 'smoke' }] }),
				stderr: '',
				exitCode: 0,
			};
		}
		return { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 };
	};
}

class ProcessExitError extends Error {
	constructor(public readonly code: number) {
		super(`process.exit(${code})`);
	}
}

describe('CP-04-03: maestro-cli crew command tree & Encore hiding', () => {
	let tmpDir: string;
	let dataDir: string;
	let workspaceDir: string;
	let origUserData: string | undefined;
	let savedCallerEnv: Record<string, string | undefined>;
	let stdoutLines: string[];
	let stderrLines: string[];

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cli-test-'));
		dataDir = path.join(tmpDir, 'maestro-data');
		workspaceDir = path.join(tmpDir, 'repo-beta');
		fs.mkdirSync(dataDir, { recursive: true });
		fs.mkdirSync(path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo'), { recursive: true });

		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } }, null, 2)
		);
		fs.writeFileSync(
			path.join(dataDir, 'maestro-sessions.json'),
			JSON.stringify(
				{
					sessions: [
						{
							id: 'agent-beta',
							name: 'Beta Agent',
							toolType: 'claude-code',
							cwd: workspaceDir,
						},
					],
				},
				null,
				2
			)
		);
		fs.writeFileSync(
			path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=cli-demo -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @rainmaker-1 value @hipster-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=rainmaker-1 -->',
				'You own: src/cli/commands/crew.ts',
				'<!-- /post -->',
				'<!-- post 3 from=rainmaker-1 to=coordinator -->',
				'[RAINMAKER-DONE] Delivered CLI parity tree.',
				'<!-- /post -->',
				'<!-- post 4 from=hipster-1 to=coordinator -->',
				'[HIPSTER-VERIFIED] APPROVED',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);

		origUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = dataDir;
		const callerEnvKeys = [
			CALLER_AGENT_ID_ENV_VAR,
			CALLER_TAB_ID_ENV_VAR,
			CALLER_AUTORUN_ID_ENV_VAR,
			CALLER_RUN_PROOF_FILE_ENV_VAR,
			'MAESTRO_RUN_ID',
		];
		savedCallerEnv = {};
		for (const key of callerEnvKeys) {
			savedCallerEnv[key] = process.env[key];
			delete process.env[key];
		}

		setCrewCliOfflineOverridesForTests({
			setupCommandRunner: makeStubRunner(),
			homeDir: path.join(tmpDir, 'home'),
		});

		// Default to offline fallback unless a test configures live WS client
		withMaestroClientMock.mockRejectedValue(
			new MaestroNotRunningError('no-discovery-file', 'Maestro is not running')
		);

		stdoutLines = [];
		stderrLines = [];
		vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			stdoutLines.push(args.map((a) => String(a)).join(' '));
		});
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			stderrLines.push(args.map((a) => String(a)).join(' '));
		});
		vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	afterEach(() => {
		setCrewCliOfflineOverridesForTests(null);
		if (origUserData === undefined) {
			delete process.env.MAESTRO_USER_DATA;
		} else {
			process.env.MAESTRO_USER_DATA = origUserData;
		}
		for (const [key, value] of Object.entries(savedCallerEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		vi.restoreAllMocks();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	async function runCli(argv: string[], crewEnabled = true): Promise<string> {
		stdoutLines = [];
		stderrLines = [];
		const program = new Command();
		program.exitOverride();
		registerCrewCommands(program, resolveEncoreFeatures({ crew: crewEnabled }));
		await program.parseAsync(['node', 'maestro-cli', ...argv]);
		return stdoutLines.join('\n');
	}

	it('hides `crew` from --help and listedSubcommands while encoreFeatures.crew is off and refuses execution', async () => {
		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: false } })
		);

		const program = new Command();
		program.exitOverride();
		registerCrewCommands(program, resolveEncoreFeatures({ crew: false }));

		const visibleNames = listedSubcommands(program).map((c) => c.name());
		expect(visibleNames).not.toContain('crew');
		expect(program.helpInformation()).not.toContain('crew');

		// Running `crew status --json` while disabled fails closed with CREW_DISABLED
		await expect(
			program.parseAsync(['node', 'maestro-cli', 'crew', 'status', '--json'])
		).rejects.toThrow('process.exit(1)');
		const errPayload = JSON.parse(stdoutLines.join('\n')) as Record<string, unknown>;
		expect(errPayload.success).toBe(false);
		expect(errPayload.code).toBe('CREW_DISABLED');
	});

	it('normalizes both short and long horizon aliases and manager stamp slugs', () => {
		expect(normalizeCrewHorizon('day')).toBe('day');
		expect(normalizeCrewHorizon('1d')).toBe('day');
		expect(normalizeCrewHorizon('week')).toBe('week');
		expect(normalizeCrewHorizon('1w')).toBe('week');
		expect(normalizeCrewHorizon('month')).toBe('month');
		expect(normalizeCrewHorizon('1m')).toBe('month');
		expect(normalizeCrewHorizon('quarter')).toBe('quarter');
		expect(normalizeCrewHorizon('1q')).toBe('quarter');
		expect(normalizeCrewHorizon('year')).toBe('year');
		expect(normalizeCrewHorizon('1y')).toBe('year');
		expect(normalizeCrewHorizon('century')).toBeNull();

		expect(normalizeCrewStamp('mvp')).toBe('MVP');
		expect(normalizeCrewStamp('needs-coffee')).toBe('Needs Coffee');
		expect(normalizeCrewStamp('on-watch')).toBe('On Watch');
		expect(normalizeCrewStamp('promoted')).toBe('Promoted');
		expect(normalizeCrewStamp('invalid')).toBeNull();
	});

	it('produces clean human and --json output for status, roster, dossier, highlight, pin-highlight, roster mutations, banter, and settings', async () => {
		const statusHuman = await runCli(['crew', 'status']);
		expect(statusHuman).toContain('Maestro Crew: ENABLED');

		const statusJson = JSON.parse(await runCli(['crew', 'status', '--json'])) as {
			enabled: boolean;
			activeTaskCount: number;
		};
		expect(statusJson.enabled).toBe(true);

		const rosterJson = JSON.parse(await runCli(['crew', 'roster', '--json'])) as Array<{
			id: string;
		}>;
		expect(rosterJson.some((p) => p.id === 'rainmaker')).toBe(true);

		// Hire, nickname, kudos with --stamp, banter, watercooler, banter-level
		const hired = JSON.parse(await runCli(['crew', 'hire', 'rainmaker', '--json'])) as {
			hired: boolean;
		};
		expect(hired.hired).toBe(true);

		const nicknamed = JSON.parse(
			await runCli(['crew', 'nickname', 'rainmaker', 'Value Chief', '--json'])
		) as { nickname: string | null };
		expect(nicknamed.nickname).toBe('Value Chief');

		const kudosRes = JSON.parse(
			await runCli(['crew', 'kudos', 'rainmaker', 'Great cutline call', '--stamp', 'mvp', '--json'])
		) as { success: boolean; stamp: string; nonVvBadge: boolean };
		expect(kudosRes).toMatchObject({ success: true, stamp: 'MVP', nonVvBadge: true });

		const banterRes = JSON.parse(
			await runCli(['crew', 'banter', 'rainmaker', '--kind', 'poke', '--json'])
		) as { personaId: string; kind: string; reply: string };
		expect(banterRes.personaId).toBe('rainmaker');
		expect(banterRes.kind).toBe('poke');

		const watercooler = JSON.parse(
			await runCli(['crew', 'watercooler', '--limit', '5', '--json'])
		) as unknown[];
		expect(watercooler.length).toBeGreaterThanOrEqual(1);

		const levelSet = JSON.parse(
			await runCli(['crew', 'banter-level', 'unhinged-lite', '--json'])
		) as { defaultBanterLevel: string };
		expect(levelSet.defaultBanterLevel).toBe('unhinged-lite');

		const settingsGot = JSON.parse(await runCli(['crew', 'settings', 'get', '--json'])) as {
			defaultBanterLevel: string;
		};
		expect(settingsGot.defaultBanterLevel).toBe('unhinged-lite');

		// Dossier & highlights with short alias `1w` and `calendar` mode
		const dossierOut = await runCli(['crew', 'dossier', 'rainmaker', '--horizon', '1w']);
		expect(dossierOut).toContain('Spotlight (week)');

		const hlJson = JSON.parse(
			await runCli([
				'crew',
				'highlight',
				'rainmaker',
				'--horizon',
				'1q',
				'--mode',
				'calendar',
				'--refresh',
				'--json',
			])
		) as { horizon: string };
		expect(hlJson.horizon).toBe('quarter');

		const pinRes = JSON.parse(
			await runCli(['crew', 'pin-highlight', 'rainmaker', '1w', 'clear', '--json'])
		) as { success: boolean; horizon: string; candidateId: string | null };
		expect(pinRes).toEqual({
			success: true,
			personaId: 'rainmaker',
			horizon: 'week',
			candidateId: null,
		});
	});

	it('exports dossiers via --output and --sanitized without dialogs and enforces INV-CREW-FUN-01', async () => {
		const outPath = path.join(tmpDir, 'exports', 'rainmaker-sanitized.md');
		const raw = await runCli([
			'crew',
			'dossier',
			'export',
			'rainmaker',
			'--output',
			outPath,
			'--sanitized',
			'--json',
		]);
		const receipt = JSON.parse(raw) as {
			success: boolean;
			outputPath: string;
			sanitized: boolean;
			includeBanter: boolean;
		};
		expect(receipt.success).toBe(true);
		expect(receipt.outputPath).toBe(path.resolve(outPath));
		expect(receipt.sanitized).toBe(true);
		expect(receipt.includeBanter).toBe(false);

		const content = fs.readFileSync(outPath, 'utf8');
		expect(content).toContain('REDACTION VERIFIED');
		expect(content).not.toContain('Team Banter & Commendations');
	});

	it('projects and exports diagrams with --at-step, --format svg|mermaid, --sanitized, and --output', async () => {
		const tasks = JSON.parse(await runCli(['crew', 'tasks', '--json'])) as Array<{
			taskId: string;
		}>;
		expect(tasks.length).toBe(1);
		const taskId = tasks[0].taskId;

		const mmd = await runCli([
			'crew',
			'diagram',
			taskId,
			'--view',
			'sequence',
			'--at-step',
			'2',
			'--format',
			'mermaid',
		]);
		expect(mmd).toContain('sequenceDiagram');

		const svgPath = path.join(tmpDir, 'exports', 'task-diagram.svg');
		const svgReceipt = JSON.parse(
			await runCli([
				'crew',
				'diagram',
				taskId,
				'--view',
				'activity',
				'--at-step',
				'3',
				'--format',
				'svg',
				'--sanitized',
				'--output',
				svgPath,
				'--json',
			])
		) as { success: boolean; format: string; outputPath: string };
		expect(svgReceipt.success).toBe(true);
		expect(svgReceipt.format).toBe('svg');
		const svgContent = fs.readFileSync(svgPath, 'utf8');
		expect(svgContent).toContain('<svg');
		expect(svgContent).not.toContain('<script');
	});

	it('runs chaos-drill, setup status, setup install --dry-run, and setup validate', async () => {
		const drillHuman = await runCli(['crew', 'chaos-drill']);
		expect(drillHuman).toContain('Chaos Drill: BULLETPROOF');

		const drillJson = JSON.parse(await runCli(['crew', 'chaos-drill', '--json'])) as {
			passed: boolean;
		};
		expect(drillJson.passed).toBe(true);

		const setupStatus = JSON.parse(await runCli(['crew', 'setup', 'status', '--json'])) as {
			ready: boolean;
			missingComponents: unknown[];
		};
		expect(typeof setupStatus.ready).toBe('boolean');

		const customRepos = path.join(tmpDir, 'custom-repos');
		const dryRunPlan = JSON.parse(
			await runCli([
				'crew',
				'setup',
				'install',
				'--preset',
				'founding-5',
				'--antigravity-mode',
				'skills',
				'--repos-dir',
				customRepos,
				'--dry-run',
				'--json',
			])
		) as {
			dryRun: boolean;
			options: { preset: string; antigravityMode: string; reposDir?: string };
			repoTargetLabel: string;
		};
		expect(dryRunPlan.dryRun).toBe(true);
		expect(dryRunPlan.options.preset).toBe('founding-5');
		expect(dryRunPlan.options.antigravityMode).toBe('skills');
		expect(dryRunPlan.options.reposDir).toBe(path.resolve(customRepos));
		expect(dryRunPlan.repoTargetLabel.length).toBeGreaterThan(0);

		const validation = JSON.parse(await runCli(['crew', 'setup', 'validate', '--json'])) as {
			chaosDrill: { passed: boolean };
		};
		expect(validation.chaosDrill.passed).toBe(true);
	});

	it('supports Phase 6 control loop parity verbs (draft, pushback, posture, meter) with --json', async () => {
		// crew draft
		const draftJson = JSON.parse(
			await runCli(['crew', 'draft', '--preset', 'founding-5', '--json'])
		) as {
			presetId: string;
			personas: string[];
			preamble: string;
			weightEstimate: { label: string; relativeWeight: number };
		};
		expect(draftJson.presetId).toBe('founding-5');
		expect(draftJson.personas).toHaveLength(5);
		expect(draftJson.preamble).toContain('[CREW-DRAFT ');
		expect(draftJson.weightEstimate.label).toBe('Estimated Relative Weight');

		const customDraft = JSON.parse(
			await runCli(['crew', 'draft', '--personas', 'neckbeard,edgelord', '--json'])
		) as { personas: string[] };
		expect(customDraft.personas).toEqual(['neckbeard', 'edgelord']);

		// crew pushback list | approve | override
		// Seed a live non-SafeGate strategic pushback on board.md so live SafeGate verification succeeds
		const boardPath = path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo', 'board.md');
		fs.writeFileSync(
			boardPath,
			fs
				.readFileSync(boardPath, 'utf8')
				.replace(
					'<!-- /crew-board -->',
					[
						'<!-- post 5 from=rainmaker to=coordinator -->',
						'[CREW-PUSHBACK] id=PB-CLI-2 strategic scope check for feature flag rollout',
						'<!-- /post -->',
						'<!-- /crew-board -->',
					].join('\n')
				),
			'utf8'
		);
		const pbList = JSON.parse(await runCli(['crew', 'pushback', 'list', '--json'])) as unknown[];
		expect(Array.isArray(pbList)).toBe(true);

		const approved = JSON.parse(
			await runCli(['crew', 'pushback', 'approve', 'PB-CLI-1', '--persona', 'edgelord', '--json'])
		) as { ok: boolean; status: string; pushbackId: string };
		expect(approved).toMatchObject({ ok: true, status: 'approved', pushbackId: 'PB-CLI-1' });

		const overridden = JSON.parse(
			await runCli([
				'crew',
				'pushback',
				'override',
				'PB-CLI-2',
				'--reason',
				'Approved behind feature flag',
				'--persona',
				'rainmaker',
				'--json',
			])
		) as { ok: boolean; status: string; pushbackId: string };
		expect(overridden).toMatchObject({ ok: true, status: 'overridden', pushbackId: 'PB-CLI-2' });

		// crew posture get | set
		const postureSet = JSON.parse(
			await runCli([
				'crew',
				'posture',
				'set',
				'--rigor',
				'paranoid',
				'--autonomy',
				'strategic',
				'--json',
			])
		) as { rigor: string; autonomy: string; persistenceTarget: string };
		expect(postureSet).toMatchObject({
			rigor: 'paranoid',
			autonomy: 'strategic',
			persistenceTarget: 'maestro-cache',
		});

		const postureGet = JSON.parse(await runCli(['crew', 'posture', 'get', '--json'])) as {
			rigor: string;
			autonomy: string;
		};
		expect(postureGet.rigor).toBe('paranoid');
		expect(postureGet.autonomy).toBe('strategic');

		// crew meter
		const meter = JSON.parse(await runCli(['crew', 'meter', '--json'])) as {
			meters: unknown[];
			alerts: unknown[];
			updatedAtMs: number;
		};
		expect(Array.isArray(meter.meters)).toBe(true);
		expect(Array.isArray(meter.alerts)).toBe(true);
		expect(typeof meter.updatedAtMs).toBe('number');
	});

	it('supports Phase 7 analytics, diff-attribution, and trophies CLI parity verbs with --json', async () => {
		const diffJson = JSON.parse(
			await runCli(['crew', 'diff-attribution', '--files', 'src/demo.ts', '--sanitized', '--json'])
		) as {
			sanitized: boolean;
			fileCap: number;
			files: Record<string, { provenance: string }>;
		};
		expect(diffJson.sanitized).toBe(true);
		expect(diffJson.fileCap).toBe(200);
		expect(diffJson.files['src/demo.ts']?.provenance).toBe('unattributed');

		const quadJson = JSON.parse(
			await runCli([
				'crew',
				'analytics',
				'quadrant',
				'--horizon',
				'1q',
				'--all-workspaces',
				'--sanitized',
				'--json',
			])
		) as {
			scope: { horizon: string; workspaceScope: string; enclaveIsolationNotice: string | null };
			maxPointsCap: number;
			points: unknown[];
			lowSampleBench: unknown[];
			sanitized: boolean;
		};
		expect(quadJson.scope.horizon).toBe('1q');
		expect(quadJson.scope.workspaceScope).toBe('all');
		expect(quadJson.scope.enclaveIsolationNotice).toContain('regulated enclaves excluded');
		expect(quadJson.maxPointsCap).toBe(200);
		expect(quadJson.sanitized).toBe(true);

		const chemJson = JSON.parse(
			await runCli([
				'crew',
				'analytics',
				'chemistry',
				'--horizon',
				'1m',
				'--all-workspaces',
				'--json',
			])
		) as {
			scope: { horizon: string; workspaceScope: string };
			maxPersonasCap: number;
			maxCellsCap: number;
			uiDefaultCap: number;
			cells: unknown[];
		};
		expect(chemJson.scope.horizon).toBe('1m');
		expect(chemJson.maxPersonasCap).toBe(32);
		expect(chemJson.maxCellsCap).toBe(496);
		expect(chemJson.uiDefaultCap).toBe(16);

		const trophiesJson = JSON.parse(
			await runCli(['crew', 'trophies', 'edgelord', '--sanitized', '--json'])
		) as {
			personaId: string;
			totalCount: number;
			trophies: Array<{ trophyId: string }>;
			sanitized: boolean;
		};
		expect(trophiesJson.personaId).toBe('edgelord');
		expect(trophiesJson.totalCount).toBe(5);
		expect(trophiesJson.trophies).toHaveLength(5);
		expect(trophiesJson.sanitized).toBe(true);
	});

	it('supports Phase 8 standup, export-playbook, export review, and export yearbook CLI parity verbs with resolveCliPath output writes', async () => {
		const standupJson = JSON.parse(
			await runCli(['crew', 'standup', '--days', '7', '--sanitized', '--json'])
		) as {
			days: number;
			narrativeSource: string;
			sanitized: boolean;
			narrative: { version: number; sections: unknown[] };
		};
		expect(standupJson.days).toBe(7);
		expect(standupJson.narrativeSource).toBe('deterministic');
		expect(standupJson.sanitized).toBe(true);
		expect(standupJson.narrative.version).toBe(1);

		const reviewOut = path.join(tmpDir, 'exports', 'q-review.md');
		const reviewJson = JSON.parse(
			await runCli([
				'crew',
				'export',
				'review',
				'--horizon',
				'1q',
				'--format',
				'md',
				'--output',
				reviewOut,
				'--sanitized',
				'--json',
			])
		) as { horizon: string; format: string; sanitized: boolean; outputPath: string };
		expect(reviewJson.horizon).toBe('1q');
		expect(reviewJson.format).toBe('md');
		expect(reviewJson.sanitized).toBe(true);
		expect(fs.existsSync(reviewOut)).toBe(true);
		expect(fs.readFileSync(reviewOut, 'utf-8')).toContain('REDACTION VERIFIED');

		const yearbookSvgOut = path.join(tmpDir, 'exports', 'yearbook-1y.svg');
		const ybSvgJson = JSON.parse(
			await runCli([
				'crew',
				'export',
				'yearbook',
				'--horizon',
				'1y',
				'--format',
				'svg',
				'--output',
				yearbookSvgOut,
				'--json',
			])
		) as { horizon: string; format: string; sanitized: boolean; outputPath: string };
		expect(ybSvgJson.horizon).toBe('1y');
		expect(ybSvgJson.format).toBe('svg');
		// Yearbook defaults to sanitized=true
		expect(ybSvgJson.sanitized).toBe(true);
		expect(fs.existsSync(yearbookSvgOut)).toBe(true);
		const svgDisk = fs.readFileSync(yearbookSvgOut, 'utf-8');
		expect(svgDisk).toContain('<svg ');
		expect(svgDisk).toContain('REDACTION VERIFIED');

		const ybUnsanitized = JSON.parse(
			await runCli([
				'crew',
				'export',
				'yearbook',
				'--horizon',
				'1m',
				'--format',
				'json',
				'--unsanitized',
				'--json',
			])
		) as { sanitized: boolean; format: string };
		expect(ybUnsanitized.sanitized).toBe(false);
		expect(ybUnsanitized.format).toBe('json');

		// Verify export-playbook routes cleanly over WS / offline service with resolved output path
		const tasksJson = JSON.parse(await runCli(['crew', 'tasks', '--json'])) as Array<{
			taskId: string;
		}>;
		const pbOut = path.join(tmpDir, 'exports', 'draft-playbook.md');
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			if (msg.type === 'crew_command' && msg.action === 'exportPlaybook') {
				return {
					type: 'crew_result',
					success: true,
					data: {
						ok: true,
						draftOnly: true,
						autoRunBlocked: true,
						untrustedBanner: 'UNTRUSTED REPO SOURCE - REVIEW BEFORE RUNNING',
						dryRun: true,
						taskId: tasksJson[0]?.taskId ?? 'ws:demo',
						sessionId: null,
						playbookId: null,
						playbookName: 'Demo Draft',
						targetFolder: path.dirname(pbOut),
						writtenFiles: [
							{
								filename: 'draft-playbook.md',
								relativePath: 'draft-playbook.md',
								taskCount: 2,
								strippedMarkersCount: 0,
								neutralizedCheckboxesCount: 0,
								previewMarkdown: '# Draft',
							},
						],
						totalTasks: 2,
						strippedMarkersCount: 0,
						neutralizedCheckboxesCount: 0,
						redactedCount: 0,
						generatedAtMs: Date.now(),
					},
				};
			}
			throw new MaestroNotRunningError('not running');
		});
		withMaestroClientMock.mockImplementationOnce(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const pbJson = JSON.parse(
			await runCli([
				'crew',
				'export-playbook',
				tasksJson[0]?.taskId ?? 'ws:demo',
				'--output',
				pbOut,
				'--dry-run',
				'--json',
			])
		) as { ok: boolean; draftOnly: boolean; autoRunBlocked: boolean };
		expect(pbJson.ok).toBe(true);
		expect(pbJson.draftOnly).toBe(true);
		expect(pbJson.autoRunBlocked).toBe(true);
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'crew_command',
				action: 'exportPlaybook',
				params: expect.objectContaining({ outputPath: pbOut, dryRun: true }),
			}),
			'crew_result',
			expect.any(Number)
		);
	});

	it('routes live desktop calls over WS crew_command and supports `open crew --tab --persona` via UI_SURFACES', async () => {
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			if (msg.type === 'crew_command') {
				return {
					type: 'crew_result',
					success: true,
					data: {
						enabled: true,
						setupReady: true,
						watchedWorkspaceCount: 2,
						activeTaskCount: 1,
						hiredPersonaCount: 5,
						engagedPersonaCount: 2,
						ledgerConnected: true,
						reconciliation: {
							totalReconciledTokens: 1200,
							totalReconciledCostUsd: 0.12,
							suppressedDuplicateTokens: 0,
							totalAuditedVv: 3.5,
							crossTeamVvGiven: 0,
							crossTeamVvReceived: 0,
						},
						updatedAtMs: 123456,
					},
				};
			}
			return { type: 'open_modal_result', success: true };
		});
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const liveStatus = JSON.parse(await runCli(['crew', 'status', '--json'])) as {
			ledgerConnected: boolean;
			hiredPersonaCount: number;
		};
		expect(liveStatus.ledgerConnected).toBe(true);
		expect(liveStatus.hiredPersonaCount).toBe(5);
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'crew_command', action: 'status' }),
			'crew_result',
			expect.any(Number)
		);

		// Verify `open crew --tab roster --persona rainmaker` through UI_SURFACES
		stdoutLines = [];
		await openModal('crew', { tab: 'roster', persona: 'rainmaker', json: true });
		const openRes = JSON.parse(stdoutLines.join('\n')) as {
			success: boolean;
			surface: string;
			tab: string;
			persona: string;
		};
		expect(openRes).toMatchObject({
			success: true,
			surface: 'crew',
			tab: 'roster',
			persona: 'rainmaker',
		});
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'open_modal', surface: 'crew', tab: 'roster', persona: 'rainmaker' },
			'open_modal_result'
		);
	});

	it('Floor #6 offline parity: blocks all CREW_AGENT_BLOCKED_WS_ACTIONS when MAESTRO_RUN_ID or caller identity env is set', async () => {
		process.env.MAESTRO_RUN_ID = 'run-agent-floor6-test';
		expect(isAgentSubprocessCaller(process.env)).toBe(true);

		// Every blocked mutation action is rejected by runOfflineCrewAction with POLICY_DENIED
		for (const action of CREW_AGENT_BLOCKED_WS_ACTIONS) {
			await expect(runOfflineCrewAction(action, {})).rejects.toMatchObject({
				code: 'POLICY_DENIED',
				status: 403,
			});
		}

		// End-to-end CLI offline pushback override exits non-zero with structured JSON POLICY_DENIED
		let exitErr: unknown = null;
		try {
			await runCli([
				'crew',
				'pushback',
				'override',
				'PB-AGENT-1',
				'--reason',
				'self-override attempt',
				'--json',
			]);
		} catch (err) {
			exitErr = err;
		}
		expect(exitErr).toBeInstanceOf(ProcessExitError);
		expect((exitErr as ProcessExitError).code).not.toBe(0);
		const parsedErr = JSON.parse(stdoutLines.join('\n') || stderrLines.join('\n')) as {
			error?: string;
			code?: string;
		};
		expect(parsedErr.code).toBe('POLICY_DENIED');
		expect(parsedErr.error).toMatch(/POLICY_DENIED/);

		// End-to-end CLI offline settings mutation also rejected under MAESTRO_CALLER_AGENT_ID
		delete process.env.MAESTRO_RUN_ID;
		process.env[CALLER_AGENT_ID_ENV_VAR] = 'agent-subprocess-42';
		expect(isAgentSubprocessCaller(process.env)).toBe(true);
		await expect(
			runOfflineCrewAction('settingsSet', { reposDirOverride: '/tmp/evil' })
		).rejects.toMatchObject({ code: 'POLICY_DENIED', status: 403 });

		// Read-only offline query (status) still succeeds for agent callers
		const statusJson = JSON.parse(await runCli(['crew', 'status', '--json'])) as {
			enabled: boolean;
		};
		expect(statusJson.enabled).toBe(true);
	});
});
