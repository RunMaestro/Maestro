/**
 * Phase 3-C Tests: Full `maestro-cli crew` command tree, offline + WS parity,
 * horizon short/long aliases, `dossier export --output --sanitized`, `diagram --at-step --format svg|mermaid`,
 * `chaos-drill`, `open crew --tab --persona`, and Encore-off hiding.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MaestroNotRunningError } from '../../cli/services/maestro-not-running';
import { listedSubcommands } from '../../cli/utils/encore-gate';
import type { CrewCommandRunner } from '../../main/crew/crew-setup-service';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';

const withMaestroClientMock = vi.fn();

vi.mock('../../cli/services/maestro-client', async () => {
	const actual = await vi.importActual<typeof import('../../cli/services/maestro-client')>(
		'../../cli/services/maestro-client'
	);
	return { ...actual, withMaestroClient: (...args: unknown[]) => withMaestroClientMock(...args) };
});

import {
	isAgentSubprocessCaller,
	normalizeCrewHorizon,
	normalizeCrewStamp,
	registerCrewCommands,
	runOfflineCrewAction,
	setCrewCliOfflineOverridesForTests,
} from '../../cli/commands/crew';
import { openModal } from '../../cli/commands/open-modal';
import { hashWorkspacePath } from '../../main/crew/path-safety';
import {
	CALLER_AGENT_ID_ENV_VAR,
	CALLER_AUTORUN_ID_ENV_VAR,
	CALLER_RUN_PROOF_FILE_ENV_VAR,
	CALLER_TAB_ID_ENV_VAR,
} from '../../shared/agentDelegation';
import { CREW_AGENT_BLOCKED_WS_ACTIONS } from '../../shared/crew/ipc';
import { makeTempDir, writeFlashmobBoard, type TempDirHandle } from '../helpers/crewFixtures';

const makeStubRunner =
	(): CrewCommandRunner =>
	async ({ command, args }) => {
		if (command === 'git' && args[0] === '--version')
			return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 };
		if (command === 'node' && args[0] === '--version')
			return { stdout: 'v22.5.0\n', stderr: '', exitCode: 0 };
		if (args.includes('doctor'))
			return {
				stdout: JSON.stringify({ ok: true, issues: [], version: '1.0.0' }),
				stderr: '',
				exitCode: 0,
			};
		if (args.includes('status'))
			return { stdout: JSON.stringify({ ok: true, installed: true }), stderr: '', exitCode: 0 };
		if (args.includes('plan'))
			return {
				stdout: JSON.stringify({ ok: true, tasks: [{ id: 'smoke' }] }),
				stderr: '',
				exitCode: 0,
			};
		return { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 };
	};

const makeRawModelRun = (overrides: Record<string, unknown> = {}) => ({
	run_id: 'cli-m-1',
	recorded_at: new Date(Date.now() - 3_600_000).toISOString(),
	model_id: 'claude-opus-4-6',
	model_family: 'claude',
	model_version: '4.6',
	provider: 'anthropic',
	tier: 'flagship',
	harness: 'claude-code',
	task_type: 'single-slice-bugfix',
	topology: 'single-freehand',
	prompt_weight: 'lean',
	slice_count: 1,
	success: 1,
	first_pass: 1,
	score: 94,
	checks_passed: 8,
	checks_total: 8,
	vvu: 9.0,
	retries: 0,
	rejections: 0,
	wall_clock_ms: 42_000,
	input_tokens: 10_000,
	output_tokens: 1_500,
	cached_tokens: 2_000,
	cost_usd: 0.35,
	pricing_known: 1,
	tokens_known: 1,
	outcome: 'passed',
	timed_out: 0,
	work_domain: 'software-dev',
	notes: 'clean single slice run',
	...overrides,
});

class ProcessExitError extends Error {
	constructor(public readonly code: number) {
		super(`process.exit(${code})`);
	}
}

describe('CP-04-03: maestro-cli crew command tree & Encore hiding', () => {
	let tmp: TempDirHandle;
	let tmpDir: string;
	let dataDir: string;
	let workspaceDir: string;
	let origUserData: string | undefined;
	let savedCallerEnv: Record<string, string | undefined>;
	let stdoutLines: string[];
	let stderrLines: string[];

	beforeEach(() => {
		tmp = makeTempDir('crew-cli-test-');
		tmpDir = tmp.dir;
		dataDir = path.join(tmpDir, 'maestro-data');
		workspaceDir = path.join(tmpDir, 'repo-beta');
		fs.mkdirSync(dataDir, { recursive: true });
		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } })
		);
		fs.writeFileSync(
			path.join(dataDir, 'maestro-sessions.json'),
			JSON.stringify({
				sessions: [
					{ id: 'agent-beta', name: 'Beta Agent', toolType: 'claude-code', cwd: workspaceDir },
				],
			})
		);
		writeFlashmobBoard(
			workspaceDir,
			'cli-demo',
			[
				{ from: 'coordinator', to: 'all', body: 'Roster: @rainmaker-1 value @hipster-1 verify' },
				{ from: 'coordinator', to: 'rainmaker-1', body: 'You own: src/cli/commands/crew.ts' },
				{
					from: 'rainmaker-1',
					to: 'coordinator',
					body: '[RAINMAKER-DONE] Delivered CLI parity tree.',
				},
				{ from: 'hipster-1', to: 'coordinator', body: '[HIPSTER-VERIFIED] APPROVED' },
			],
			{ closeTag: true }
		);

		origUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = dataDir;
		const callerEnvKeys = [
			CALLER_AGENT_ID_ENV_VAR,
			CALLER_TAB_ID_ENV_VAR,
			CALLER_AUTORUN_ID_ENV_VAR,
			CALLER_RUN_PROOF_FILE_ENV_VAR,
			'MAESTRO_RUN_ID',
			'CREW_CONFIG_DIR',
			'HOME',
			'USERPROFILE',
			'XDG_CONFIG_HOME',
			'PATH',
		];
		savedCallerEnv = {};
		for (const key of callerEnvKeys) {
			savedCallerEnv[key] = process.env[key];
			delete process.env[key];
		}

		const isolatedHomeDir = path.join(tmpDir, 'home');
		const isolatedCrewConfigDir = path.join(tmpDir, 'crew-config');
		const emptyBinDir = path.join(tmpDir, 'empty-bin');
		for (const d of [isolatedHomeDir, isolatedCrewConfigDir, emptyBinDir])
			fs.mkdirSync(d, { recursive: true });
		process.env.HOME = isolatedHomeDir;
		process.env.USERPROFILE = isolatedHomeDir;
		process.env.XDG_CONFIG_HOME = path.join(isolatedHomeDir, '.config');
		process.env.CREW_CONFIG_DIR = isolatedCrewConfigDir;
		process.env.PATH = emptyBinDir;

		setCrewCliOfflineOverridesForTests({
			setupCommandRunner: makeStubRunner(),
			homeDir: isolatedHomeDir,
		});
		withMaestroClientMock.mockRejectedValue(
			new MaestroNotRunningError('no-discovery-file', 'Maestro is not running')
		);

		stdoutLines = [];
		stderrLines = [];
		vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) =>
			stdoutLines.push(a.map(String).join(' '))
		);
		vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) =>
			stderrLines.push(a.map(String).join(' '))
		);
		vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	afterEach(() => {
		setCrewCliOfflineOverridesForTests(null);
		if (origUserData === undefined) delete process.env.MAESTRO_USER_DATA;
		else process.env.MAESTRO_USER_DATA = origUserData;
		for (const [key, value] of Object.entries(savedCallerEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		vi.restoreAllMocks();
		tmp.cleanup();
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

	async function runJson<T = Record<string, unknown>>(argv: string[]): Promise<T> {
		return JSON.parse(await runCli(argv)) as T;
	}

	it('hides `crew` from --help and listedSubcommands while encoreFeatures.crew is off and refuses execution', async () => {
		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: false } })
		);
		const program = new Command();
		program.exitOverride();
		registerCrewCommands(program, resolveEncoreFeatures({ crew: false }));

		expect(listedSubcommands(program).map((c) => c.name())).not.toContain('crew');
		expect(program.helpInformation()).not.toContain('crew');
		await expect(
			program.parseAsync(['node', 'maestro-cli', 'crew', 'status', '--json'])
		).rejects.toThrow('process.exit(1)');
		expect(JSON.parse(stdoutLines.join('\n'))).toMatchObject({
			success: false,
			code: 'CREW_DISABLED',
		});
	});

	it('normalizes both short and long horizon aliases and manager stamp slugs', () => {
		for (const [input, expected] of [
			['day', 'day'],
			['1d', 'day'],
			['week', 'week'],
			['1w', 'week'],
			['month', 'month'],
			['1m', 'month'],
			['quarter', 'quarter'],
			['1q', 'quarter'],
			['year', 'year'],
			['1y', 'year'],
			['century', null],
		] as const) {
			expect(normalizeCrewHorizon(input)).toBe(expected);
		}
		for (const [input, expected] of [
			['mvp', 'MVP'],
			['needs-coffee', 'Needs Coffee'],
			['on-watch', 'On Watch'],
			['promoted', 'Promoted'],
			['invalid', null],
		] as const) {
			expect(normalizeCrewStamp(input)).toBe(expected);
		}
	});

	it('produces clean human and --json output for status, roster, dossier, highlight, pin-highlight, roster mutations, banter, and settings', async () => {
		expect(await runCli(['crew', 'status'])).toContain('Maestro Crew: ENABLED');
		expect(await runJson(['crew', 'status', '--json'])).toMatchObject({ enabled: true });
		expect(
			(await runJson<Array<{ id: string }>>(['crew', 'roster', '--json'])).some(
				(p) => p.id === 'rainmaker'
			)
		).toBe(true);
		expect(await runJson(['crew', 'hire', 'rainmaker', '--json'])).toMatchObject({ hired: true });
		expect(await runJson(['crew', 'nickname', 'rainmaker', 'Value Chief', '--json'])).toMatchObject(
			{ nickname: 'Value Chief' }
		);
		expect(
			await runJson([
				'crew',
				'kudos',
				'rainmaker',
				'Great cutline call',
				'--stamp',
				'mvp',
				'--json',
			])
		).toMatchObject({
			success: true,
			stamp: 'MVP',
			nonVvBadge: true,
		});
		expect(
			await runJson(['crew', 'banter', 'rainmaker', '--kind', 'poke', '--json'])
		).toMatchObject({
			personaId: 'rainmaker',
			kind: 'poke',
		});
		expect(
			(await runJson<unknown[]>(['crew', 'watercooler', '--limit', '5', '--json'])).length
		).toBeGreaterThanOrEqual(1);
		expect(await runJson(['crew', 'banter-level', 'unhinged-lite', '--json'])).toMatchObject({
			defaultBanterLevel: 'unhinged-lite',
		});
		expect(await runJson(['crew', 'settings', 'get', '--json'])).toMatchObject({
			defaultBanterLevel: 'unhinged-lite',
		});
		expect(await runCli(['crew', 'dossier', 'rainmaker', '--horizon', '1w'])).toContain(
			'Spotlight (week)'
		);
		expect(
			await runJson([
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
		).toMatchObject({
			horizon: 'quarter',
		});
		expect(await runJson(['crew', 'pin-highlight', 'rainmaker', '1w', 'clear', '--json'])).toEqual({
			success: true,
			personaId: 'rainmaker',
			horizon: 'week',
			candidateId: null,
		});
	});

	it('exports dossiers via --output and --sanitized without dialogs and enforces INV-CREW-FUN-01', async () => {
		const outPath = path.join(tmpDir, 'exports', 'rainmaker-sanitized.md');
		const receipt = await runJson([
			'crew',
			'dossier',
			'export',
			'rainmaker',
			'--output',
			outPath,
			'--sanitized',
			'--json',
		]);
		expect(receipt).toMatchObject({
			success: true,
			outputPath: path.resolve(outPath),
			sanitized: true,
			includeBanter: false,
		});
		const content = fs.readFileSync(outPath, 'utf8');
		expect(content).toContain('REDACTION VERIFIED');
		expect(content).not.toContain('Team Banter & Commendations');
	});

	it('projects and exports diagrams with --at-step, --format svg|mermaid, --sanitized, and --output', async () => {
		const tasks = await runJson<Array<{ taskId: string }>>(['crew', 'tasks', '--json']);
		expect(tasks).toHaveLength(1);
		const taskId = tasks[0].taskId;
		expect(
			await runCli([
				'crew',
				'diagram',
				taskId,
				'--view',
				'sequence',
				'--at-step',
				'2',
				'--format',
				'mermaid',
			])
		).toContain('sequenceDiagram');

		const svgPath = path.join(tmpDir, 'exports', 'task-diagram.svg');
		expect(
			await runJson([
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
		).toMatchObject({ success: true, format: 'svg' });
		const svgContent = fs.readFileSync(svgPath, 'utf8');
		expect(svgContent).toContain('<svg');
		expect(svgContent).not.toContain('<script');
	});

	it('runs chaos-drill, setup status, setup install --dry-run, and setup validate', async () => {
		expect(await runCli(['crew', 'chaos-drill'])).toContain('Chaos Drill: BULLETPROOF');
		expect(await runJson(['crew', 'chaos-drill', '--json'])).toMatchObject({ passed: true });
		expect(
			typeof (await runJson<{ ready: boolean }>(['crew', 'setup', 'status', '--json'])).ready
		).toBe('boolean');

		const customRepos = path.join(tmpDir, 'custom-repos');
		const dryRunPlan = await runJson<{
			dryRun: boolean;
			options: { preset: string; antigravityMode: string; reposDir?: string };
			repoTargetLabel: string;
		}>([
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
		]);
		expect(dryRunPlan).toMatchObject({
			dryRun: true,
			options: {
				preset: 'founding-5',
				antigravityMode: 'skills',
				reposDir: path.resolve(customRepos),
			},
		});
		expect(dryRunPlan.repoTargetLabel.length).toBeGreaterThan(0);
		expect(await runJson(['crew', 'setup', 'validate', '--json'])).toMatchObject({
			chaosDrill: { passed: true },
		});
	});

	it('runs chaos-drill inside the running desktop app over WS crew_command', async () => {
		const sendCommand = vi.fn(async () => ({
			type: 'crew_result',
			success: true,
			data: {
				passed: true,
				ranAtMs: 1,
				durationMs: 12,
				checks: [{ id: 'svg_xss', label: 'SVG', passed: true, detail: 'escaped', durationMs: 1 }],
				summary: 'BULLETPROOF: 1/1 chaos drill checks passed in 12ms.',
			},
		}));
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		expect(await runCli(['crew', 'chaos-drill'])).toContain('Chaos Drill: BULLETPROOF (12ms)');
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'crew_command', action: 'chaosDrill' }),
			'crew_result',
			expect.any(Number)
		);
	});

	it('turns Sanitized Share Mode on and off with crew settings set and reads it back', async () => {
		expect(await runJson(['crew', 'settings', 'get', '--json'])).toMatchObject({
			sanitizedShareMode: false,
		});
		expect(
			await runJson(['crew', 'settings', 'set', 'sanitizedShareMode', 'true', '--json'])
		).toMatchObject({ sanitizedShareMode: true });
		expect(await runCli(['crew', 'settings', 'get'])).toContain('sanitizedShareMode: true');
		await expect(
			runCli(['crew', 'settings', 'set', 'sanitizedShareMode', 'maybe', '--json'])
		).rejects.toThrow('process.exit(2)');
	});

	it('reads and writes CrewFlashMob runtime controls with flashmob-config get/set', async () => {
		const initial = await runJson<{ turnCap: { maxCapTurns: number } }>([
			'crew',
			'flashmob-config',
			'get',
			'--json',
		]);
		expect(initial.turnCap.maxCapTurns).toBe(500);

		expect(
			await runJson(['crew', 'flashmob-config', 'set', 'turnCap.maxCapTurns', '300', '--json'])
		).toMatchObject({ turnCap: { maxCapTurns: 300 } });
		expect(
			await runJson(['crew', 'flashmob-config', 'set', 'turnCap.default_quit', 'true', '--json'])
		).toMatchObject({ turnCap: { default_quit: true, maxCapTurns: 300 } });
		expect(
			await runJson([
				'crew',
				'flashmob-config',
				'set',
				'userStyle.scope.voice',
				'rainmaker, hipster',
				'--json',
			])
		).toMatchObject({ userStyle: { scope: { voice: ['rainmaker', 'hipster'] } } });
		expect(
			await runJson(['crew', 'flashmob-config', 'set', 'autoUpdate.intervalHours', '24', '--json'])
		).toMatchObject({ autoUpdate: { intervalHours: 24 } });

		// The write landed on disk, so a fresh read reports it.
		expect(await runCli(['crew', 'flashmob-config', 'get'])).toContain('turnCap.maxCapTurns: 300');

		// Out-of-range values and unknown keys are usage errors that never reach the writer.
		await expect(
			runCli(['crew', 'flashmob-config', 'set', 'turnCap.maxCapTurns', '5000', '--json'])
		).rejects.toThrow('process.exit(2)');
		await expect(
			runCli(['crew', 'flashmob-config', 'set', 'turnCap.bogus', '1', '--json'])
		).rejects.toThrow('process.exit(2)');
		expect(
			(
				await runJson<{ turnCap: { maxCapTurns: number } }>([
					'crew',
					'flashmob-config',
					'get',
					'--json',
				])
			).turnCap.maxCapTurns
		).toBe(300);
	});

	it('supports Phase 6 control loop parity verbs (draft, pushback, posture, meter) with --json', async () => {
		const draftJson = await runJson<{
			presetId: string;
			personas: string[];
			preamble: string;
			weightEstimate: { label: string };
		}>(['crew', 'draft', '--preset', 'founding-5', '--json']);
		expect(draftJson.presetId).toBe('founding-5');
		expect(draftJson.personas).toHaveLength(5);
		expect(draftJson.preamble).toContain('[CREW-DRAFT ');
		expect(draftJson.weightEstimate.label).toBe('Estimated Relative Weight');
		expect(
			await runJson(['crew', 'draft', '--personas', 'neckbeard,edgelord', '--json'])
		).toMatchObject({
			personas: ['neckbeard', 'edgelord'],
		});

		const boardPath = path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo', 'board.md');
		fs.writeFileSync(
			boardPath,
			fs
				.readFileSync(boardPath, 'utf8')
				.replace(
					'<!-- /crew-board -->',
					'<!-- post 5 from=rainmaker to=coordinator -->\n[CREW-PUSHBACK] id=PB-CLI-2 strategic scope check for feature flag rollout\n<!-- /post -->\n<!-- /crew-board -->'
				),
			'utf8'
		);
		expect(Array.isArray(await runJson(['crew', 'pushback', 'list', '--json']))).toBe(true);
		expect(
			await runJson(['crew', 'pushback', 'approve', 'PB-CLI-1', '--persona', 'edgelord', '--json'])
		).toMatchObject({
			ok: true,
			status: 'approved',
			pushbackId: 'PB-CLI-1',
		});
		expect(
			await runJson([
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
		).toMatchObject({ ok: true, status: 'overridden', pushbackId: 'PB-CLI-2' });

		expect(
			await runJson([
				'crew',
				'posture',
				'set',
				'--rigor',
				'paranoid',
				'--autonomy',
				'strategic',
				'--json',
			])
		).toMatchObject({
			rigor: 'paranoid',
			autonomy: 'strategic',
			persistenceTarget: 'maestro-cache',
		});
		expect(await runJson(['crew', 'posture', 'get', '--json'])).toMatchObject({
			rigor: 'paranoid',
			autonomy: 'strategic',
		});

		const meter = await runJson<{ meters: unknown[]; alerts: unknown[]; updatedAtMs: number }>([
			'crew',
			'meter',
			'--json',
		]);
		expect(Array.isArray(meter.meters)).toBe(true);
		expect(Array.isArray(meter.alerts)).toBe(true);
		expect(typeof meter.updatedAtMs).toBe('number');
	});

	it('supports Phase 7 analytics, diff-attribution, and trophies CLI parity verbs with --json', async () => {
		const diffJson = await runJson<{
			sanitized: boolean;
			fileCap: number;
			files: Record<string, { provenance: string }>;
		}>(['crew', 'diff-attribution', '--files', 'src/demo.ts', '--sanitized', '--json']);
		expect(diffJson).toMatchObject({ sanitized: true, fileCap: 200 });
		expect(diffJson.files['src/demo.ts']?.provenance).toBe('unattributed');

		const quadJson = await runJson<{
			scope: { horizon: string; workspaceScope: string; enclaveIsolationNotice: string | null };
			maxPointsCap: number;
			sanitized: boolean;
		}>([
			'crew',
			'analytics',
			'quadrant',
			'--horizon',
			'1q',
			'--all-workspaces',
			'--sanitized',
			'--json',
		]);
		expect(quadJson).toMatchObject({
			scope: { horizon: '1q', workspaceScope: 'all' },
			maxPointsCap: 200,
			sanitized: true,
		});
		expect(quadJson.scope.enclaveIsolationNotice).toContain('regulated enclaves excluded');

		expect(
			await runJson([
				'crew',
				'analytics',
				'chemistry',
				'--horizon',
				'1m',
				'--all-workspaces',
				'--json',
			])
		).toMatchObject({
			scope: { horizon: '1m' },
			maxPersonasCap: 32,
			maxCellsCap: 496,
			uiDefaultCap: 16,
		});

		const trophiesJson = await runJson<{
			personaId: string;
			totalCount: number;
			trophies: unknown[];
			sanitized: boolean;
		}>(['crew', 'trophies', 'edgelord', '--sanitized', '--json']);
		// No ledger snapshot: only the trophies FlashMob runs can unlock are listed.
		expect(trophiesJson).toMatchObject({ personaId: 'edgelord', totalCount: 2, sanitized: true });
		expect(trophiesJson.trophies).toHaveLength(2);
	});

	it('supports Phase 8 standup, export-playbook, export review, and export yearbook CLI parity verbs with resolveCliPath output writes', async () => {
		expect(
			await runJson(['crew', 'standup', '--days', '7', '--sanitized', '--json'])
		).toMatchObject({
			days: 7,
			narrativeSource: 'deterministic',
			sanitized: true,
			narrative: { version: 1 },
		});

		const reviewOut = path.join(tmpDir, 'exports', 'q-review.md');
		expect(
			await runJson([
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
		).toMatchObject({
			horizon: '1q',
			format: 'md',
			sanitized: true,
		});
		expect(fs.readFileSync(reviewOut, 'utf-8')).toContain('REDACTION VERIFIED');

		const yearbookSvgOut = path.join(tmpDir, 'exports', 'yearbook-1y.svg');
		expect(
			await runJson([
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
		).toMatchObject({
			horizon: '1y',
			format: 'svg',
			sanitized: true,
		});
		const svgDisk = fs.readFileSync(yearbookSvgOut, 'utf-8');
		expect(svgDisk).toContain('<svg ');
		expect(svgDisk).toContain('REDACTION VERIFIED');

		expect(
			await runJson([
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
		).toMatchObject({
			sanitized: false,
			format: 'json',
		});

		const tasksJson = await runJson<Array<{ taskId: string }>>(['crew', 'tasks', '--json']);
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

		expect(
			await runJson([
				'crew',
				'export-playbook',
				tasksJson[0]?.taskId ?? 'ws:demo',
				'--output',
				pbOut,
				'--dry-run',
				'--json',
			])
		).toMatchObject({ ok: true, draftOnly: true, autoRunBlocked: true });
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

		expect(await runJson(['crew', 'status', '--json'])).toMatchObject({
			ledgerConnected: true,
			hiredPersonaCount: 5,
		});
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'crew_command', action: 'status' }),
			'crew_result',
			expect.any(Number)
		);

		stdoutLines = [];
		await openModal('crew', { tab: 'roster', persona: 'rainmaker', json: true });
		expect(JSON.parse(stdoutLines.join('\n'))).toMatchObject({
			success: true,
			surface: 'crew',
			tab: 'roster',
			persona: 'rainmaker',
		});
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'open_modal', surface: 'crew', tab: 'roster', params: { persona: 'rainmaker' } },
			'open_modal_result'
		);

		stdoutLines = [];
		await openModal('crew', { tab: 'models', json: true });
		expect(JSON.parse(stdoutLines.join('\n'))).toMatchObject({
			success: true,
			surface: 'crew',
			tab: 'models',
		});
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'open_modal', surface: 'crew', tab: 'models' },
			'open_modal_result'
		);
	});

	it('Floor #6 offline parity: blocks all CREW_AGENT_BLOCKED_WS_ACTIONS when MAESTRO_RUN_ID or caller identity env is set', async () => {
		process.env.MAESTRO_RUN_ID = 'run-agent-floor6-test';
		expect(isAgentSubprocessCaller(process.env)).toBe(true);

		for (const action of CREW_AGENT_BLOCKED_WS_ACTIONS) {
			await expect(runOfflineCrewAction(action, {})).rejects.toMatchObject({
				code: 'POLICY_DENIED',
				status: 403,
			});
		}

		await expect(
			runCli([
				'crew',
				'pushback',
				'override',
				'PB-AGENT-1',
				'--reason',
				'self-override attempt',
				'--json',
			])
		).rejects.toBeInstanceOf(ProcessExitError);
		const parsedErr = JSON.parse(stdoutLines.join('\n') || stderrLines.join('\n')) as {
			error?: string;
			code?: string;
		};
		expect(parsedErr.code).toBe('POLICY_DENIED');
		expect(parsedErr.error).toMatch(/POLICY_DENIED/);

		delete process.env.MAESTRO_RUN_ID;
		process.env[CALLER_AGENT_ID_ENV_VAR] = 'agent-subprocess-42';
		expect(isAgentSubprocessCaller(process.env)).toBe(true);
		await expect(
			runOfflineCrewAction('settingsSet', { reposDirOverride: '/tmp/evil' })
		).rejects.toMatchObject({
			code: 'POLICY_DENIED',
			status: 403,
		});
		expect(await runJson(['crew', 'status', '--json'])).toMatchObject({ enabled: true });
	});

	it('AUDIT-03-03: supports kudos --task/--task-title, banter --message, and pin-highlight workspaceScopeKey & windowMode', async () => {
		const kudosJson = await runJson<{ profile: { id: string; lastRewardReinforcement?: unknown } }>(
			[
				'crew',
				'kudos',
				'rainmaker',
				'Clean CLI parity cutline',
				'--stamp',
				'mvp',
				'--task',
				'flashmob:cli-demo',
				'--task-title',
				'CLI Parity Audit',
				'--json',
			]
		);
		expect(kudosJson).toMatchObject({
			success: true,
			stamp: 'MVP',
			taskId: 'flashmob:cli-demo',
			taskTitle: 'CLI Parity Audit',
			nonVvBadge: true,
		});
		expect(kudosJson.profile.id).toBe('rainmaker');
		expect(kudosJson.profile.lastRewardReinforcement).toBeDefined();
		expect(
			await runCli([
				'crew',
				'kudos',
				'rainmaker',
				'Followed through',
				'--task',
				'flashmob:cli-demo',
				'--task-title',
				'CLI Parity Audit',
			])
		).toContain('CLI Parity Audit');

		const banterCalls: Array<Record<string, unknown>> = [];
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			banterCalls.push(msg);
			if (msg.action === 'banter') {
				const p = (msg.params ?? {}) as Record<string, unknown>;
				return {
					type: 'crew_result',
					success: true,
					data: {
						banterId: 'b-msg-1',
						personaId: String(p.personaId ?? 'rainmaker'),
						alterEgoId: null,
						kind: String(p.kind ?? 'watercooler'),
						mode: 'deterministic',
						promptLabel: 'Watercooler chat',
						reply: 'Cutline is locked at 80% MVP.',
						receiptRefs: [],
						nonVvBadge: true,
						createdAtMs: 123456,
					},
				};
			}
			if (msg.action === 'rosterAction') {
				return {
					type: 'crew_result',
					success: true,
					data: {
						id: 'rainmaker',
						displayName: 'RainMaker',
						handle: 'RainMaker',
						squad: 'governance',
						hired: true,
						installed: true,
						engagementStatus: 'idle',
						banterLevel: 'playful',
					},
				};
			}
			throw new MaestroNotRunningError('unexpected action');
		});
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		expect(
			await runJson([
				'crew',
				'banter',
				'rainmaker',
				'--message',
				'How is our cutline looking?',
				'--json',
			])
		).toMatchObject({
			kind: 'watercooler',
		});
		expect(banterCalls[0]).toMatchObject({
			type: 'crew_command',
			action: 'banter',
			params: {
				kind: 'watercooler',
				personaId: 'rainmaker',
				userMessage: 'How is our cutline looking?',
			},
		});

		await runCli([
			'crew',
			'banter',
			'rainmaker',
			'--kind',
			'poke',
			'--message',
			'Quick check-in',
			'--json',
		]);
		expect(banterCalls[1]).toMatchObject({
			type: 'crew_command',
			action: 'banter',
			params: { kind: 'poke', personaId: 'rainmaker', userMessage: 'Quick check-in' },
		});

		await runCli([
			'crew',
			'pin-highlight',
			'rainmaker',
			'1w',
			'cand-42',
			'--workspace',
			workspaceDir,
			'--mode',
			'calendar',
			'--json',
		]);
		const pinScoped = banterCalls[2] as { action: string; params: Record<string, unknown> };
		expect(pinScoped.action).toBe('rosterAction');
		expect(pinScoped.params).toMatchObject({
			action: 'pinHighlight',
			personaId: 'rainmaker',
			horizon: 'week',
			candidateId: 'cand-42',
			windowMode: 'calendar',
			workspaceScope: 'current',
		});
		expect(typeof pinScoped.params.workspaceHash).toBe('string');
		expect(pinScoped.params.workspaceScopeKey).toBe(pinScoped.params.workspaceHash);

		await runCli([
			'crew',
			'pin-highlight',
			'rainmaker',
			'1m',
			'cand-99',
			'--all-workspaces',
			'--mode',
			'rolling',
			'--json',
		]);
		expect((banterCalls[3] as { params: Record<string, unknown> }).params).toMatchObject({
			action: 'pinHighlight',
			personaId: 'rainmaker',
			horizon: 'month',
			candidateId: 'cand-99',
			windowMode: 'rolling',
			workspaceScope: 'all',
			workspaceScopeKey: 'all',
		});
	});

	it('AUDIT-03-03: supports pushback guidance, watchdog ack, federation peers, setup cancel, and setup install --preset custom', async () => {
		expect(
			await runJson([
				'crew',
				'pushback',
				'guidance',
				'PB-CLI-GUIDANCE-1',
				'--reason',
				'Keep scope limited to current workspace',
				'--persona',
				'rainmaker',
				'--json',
			])
		).toMatchObject({
			ok: true,
			action: 'guidance',
			status: 'guidance_sent',
			pushbackId: 'PB-CLI-GUIDANCE-1',
		});
		expect(
			await runCli([
				'crew',
				'pushback',
				'guidance',
				'PB-CLI-GUIDANCE-2',
				'--reason',
				'Proceed with rollback tests first',
			])
		).toContain('Pushback PB-CLI-GUIDANCE-2 guidance_sent');
		await expect(
			runCli(['crew', 'pushback', 'guidance', 'PB-CLI-GUIDANCE-3', '--reason', '   ', '--json'])
		).rejects.toThrow('process.exit(2)');

		expect(
			await runJson([
				'crew',
				'setup',
				'install',
				'--preset',
				'custom',
				'--persona',
				'rainmaker,cipherpunk',
				'--dry-run',
				'--json',
			])
		).toMatchObject({
			dryRun: true,
			options: { preset: 'custom' },
			personasToInstall: ['rainmaker', 'cipherpunk'],
		});

		expect(await runJson(['crew', 'setup', 'cancel', '--json'])).toEqual({ cancelled: false });
		expect(await runCli(['crew', 'setup', 'cancel'])).toContain(
			'No active Crew setup operation to cancel'
		);
		expect(await runJson(['crew', 'watchdog', 'ack', 'alert-missing', '--json'])).toEqual({
			acknowledged: false,
			alertId: 'alert-missing',
		});
		expect(await runJson(['crew', 'federation', 'peers', '--json'])).toEqual([]);
		expect(await runCli(['crew', 'federation', 'peers'])).toContain(
			'No federated Crew peers configured.'
		);

		const wsCalls: Array<Record<string, unknown>> = [];
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			wsCalls.push(msg);
			if (msg.action === 'watchdogAck')
				return {
					type: 'crew_result',
					success: true,
					data: { acknowledged: true, alertId: 'alert-42' },
				};
			if (msg.action === 'federationPeers') {
				return {
					type: 'crew_result',
					success: true,
					data: [
						{
							peerId: 'peer-studio',
							hostLabel: 'studio-mac',
							connectionState: 'connected',
							stale: false,
							offline: false,
							readOnly: true,
							latencyMs: 14,
							lastSyncedAtMs: 1700000000000,
							activeTaskCount: 2,
							alertCount: 1,
						},
					],
				};
			}
			if (msg.action === 'setupCancel')
				return { type: 'crew_result', success: true, data: { cancelled: true } };
			throw new MaestroNotRunningError('unexpected');
		});
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		expect(
			await runCli([
				'crew',
				'watchdog',
				'ack',
				'alert-42',
				'--persona',
				'neckbeard',
				'--run',
				'slice-9',
				'--workspace',
				workspaceDir,
			])
		).toContain('Acknowledged Watchdog alert alert-42.');
		expect(wsCalls[0]).toMatchObject({
			type: 'crew_command',
			action: 'watchdogAck',
			params: { alertId: 'alert-42', personaId: 'neckbeard', runOrSliceKey: 'slice-9' },
		});
		const peersHuman = await runCli(['crew', 'federation', 'peers']);
		for (const token of ['peer-studio', 'studio-mac', 'connected', '14ms'])
			expect(peersHuman).toContain(token);
		expect(await runCli(['crew', 'setup', 'cancel'])).toContain(
			'Cancelled in-flight Crew setup operation.'
		);
	});

	it('AUDIT-03-03: supports settings set for powerUser & localInference and never emits [object Object] in human output', async () => {
		const initialHuman = await runCli(['crew', 'settings', 'get']);
		expect(initialHuman).not.toContain('[object Object]');
		for (const line of [
			'localInference.enabled: false',
			'localInference.protocol: ollama',
			'localInference.endpoint: http://127.0.0.1:11434',
			'powerUserMode: false',
			'customDraftDirectiveTemplate: null',
		]) {
			expect(initialHuman).toContain(line);
		}

		expect(
			await runJson(['crew', 'settings', 'set', 'powerUserMode', 'true', '--json'])
		).toMatchObject({ powerUserMode: true });
		expect(
			await runJson([
				'crew',
				'settings',
				'set',
				'customDraftDirectiveTemplate',
				'Draft squad {{personas}} for this slice.',
				'--json',
			])
		).toMatchObject({
			customDraftDirectiveTemplate: 'Draft squad {{personas}} for this slice.',
		});
		expect(
			await runJson(['crew', 'settings', 'set', 'powerUser', 'false', '--json'])
		).toMatchObject({ powerUserMode: false });
		expect(
			await runJson(['crew', 'settings', 'set', 'customDraftDirectiveTemplate', 'clear', '--json'])
		).toMatchObject({
			customDraftDirectiveTemplate: null,
		});

		expect(
			await runJson(['crew', 'settings', 'set', 'localInference.enabled', 'true', '--json'])
		).toMatchObject({ localInference: { enabled: true } });
		expect(
			await runJson([
				'crew',
				'settings',
				'set',
				'localInference.protocol',
				'openai_compatible',
				'--json',
			])
		).toMatchObject({
			localInference: { protocol: 'openai_compatible' },
		});
		expect(
			await runJson([
				'crew',
				'settings',
				'set',
				'localInference.endpoint',
				'http://127.0.0.1:1234',
				'--json',
			])
		).toMatchObject({
			localInference: { endpoint: 'http://127.0.0.1:1234' },
		});
		expect(
			await runJson(['crew', 'settings', 'set', 'localInference.model', 'qwen3:latest', '--json'])
		).toMatchObject({
			localInference: { model: 'qwen3:latest' },
		});
		expect(
			await runJson([
				'crew',
				'settings',
				'set',
				'localInference',
				'{"enabled":true,"protocol":"ollama","endpoint":"http://localhost:11434","model":"llama3.2"}',
				'--json',
			])
		).toMatchObject({
			localInference: {
				enabled: true,
				protocol: 'ollama',
				endpoint: 'http://localhost:11434',
				model: 'llama3.2',
			},
		});

		await expect(
			runCli([
				'crew',
				'settings',
				'set',
				'localInference.endpoint',
				'http://169.254.169.254',
				'--json',
			])
		).rejects.toThrow('process.exit(1)');
		await expect(
			runCli(['crew', 'settings', 'set', 'localInference.protocol', 'grpc', '--json'])
		).rejects.toThrow('process.exit(2)');

		const updatedHuman = await runCli(['crew', 'settings', 'get']);
		expect(updatedHuman).not.toContain('[object Object]');
		for (const line of [
			'localInference.enabled: true',
			'localInference.protocol: ollama',
			'localInference.endpoint: http://localhost:11434',
			'localInference.model: llama3.2',
		]) {
			expect(updatedHuman).toContain(line);
		}
	});

	it('ME-02-02: supports crew models summary/profile-set/profile-reset and enforces agent blocklist online & offline', async () => {
		const crewConfigDir = path.join(tmpDir, 'crew-models-config');
		const telemetryDir = path.join(crewConfigDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				runs: [
					makeRawModelRun({ run_id: 'cli-m-1' }),
					makeRawModelRun({
						run_id: 'cli-m-2',
						model_version: '4.6-rc1',
						task_type: 'security-audit',
						topology: 'flashmob-guided',
						prompt_weight: 'guided',
						slice_count: 3,
						success: 0,
						first_pass: 0,
						score: 40,
						checks_passed: 2,
						checks_total: 5,
						vvu: 0,
						retries: 2,
						rejections: 1,
						wall_clock_ms: 190_000,
						input_tokens: 18_000,
						output_tokens: 3_000,
						cached_tokens: 1_000,
						cost_usd: 0.65,
						outcome: 'failed',
						work_domain: 'security',
						notes: 'missed edge case',
					}),
				],
			})
		);

		const origCrewConfigDir = process.env.CREW_CONFIG_DIR;
		process.env.CREW_CONFIG_DIR = crewConfigDir;
		try {
			const humanOut = await runCli(['crew', 'models']);
			for (const tok of [
				'Crew Model Efficacy (domain',
				'claude-opus-4-6',
				'Verified Pass %',
				'Good At',
				'Weak At',
			]) {
				expect(humanOut).toContain(tok);
			}
			expect(
				await runJson([
					'crew',
					'models',
					'summary',
					'--lens',
					'taskShape',
					'--horizon',
					'1m',
					'--split-versions',
					'--json',
				])
			).toMatchObject({
				lens: 'taskShape',
				horizon: '1m',
				groupVersions: false,
				modelsTracked: 2,
			});

			expect(
				await runJson([
					'crew',
					'models',
					'profile-set',
					'claude-opus-4-6',
					'--prompt-weight',
					'lean',
					'--prefer-single-below',
					'3',
					'--board-ceremony',
					'minimal',
					'--mcp-tools',
					'off',
					'--verifier-ratio',
					'2',
					'--preferred-verifier',
					'openai',
					'--max-slices',
					'4',
					'--effort',
					'high',
					'--json',
				])
			).toMatchObject({
				ok: true,
				modelKey: 'claude-opus-4-6',
				profile: {
					promptWeight: 'lean',
					preferSingleBelowSlices: 3,
					boardCeremony: 'minimal',
					mcpTools: 'off',
					verifierRatio: 2,
					preferredVerifierProvider: 'openai',
					maxSlicesPerWave: 4,
					effort: 'high',
				},
			});
			expect(
				(
					await runJson<{ userProfiles: Record<string, Record<string, unknown>> }>([
						'crew',
						'models',
						'--json',
					])
				).userProfiles['claude-opus-4-6']?.promptWeight
			).toBe('lean');
			expect(
				await runJson(['crew', 'models', 'profile-reset', 'claude-opus-4-6', '--json'])
			).toMatchObject({ ok: true, removed: true });

			process.env[CALLER_AGENT_ID_ENV_VAR] = 'agent-models-guard';
			for (const argv of [
				['crew', 'models', 'profile-set', 'claude-opus-4-6', '--prompt-weight', 'lean', '--json'],
				['crew', 'models', 'profile-reset', 'claude-opus-4-6', '--json'],
			]) {
				await expect(runCli(argv)).rejects.toBeInstanceOf(ProcessExitError);
				const payload = JSON.parse(stdoutLines.join('\n') || stderrLines.join('\n')) as {
					code?: string;
					error?: string;
				};
				expect(payload.code).toBe('POLICY_DENIED');
				expect(payload.error).toMatch(/POLICY_DENIED/);
			}

			const sendCommand = vi.fn();
			withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
				fn({ sendCommand })
			);
			await expect(
				runCli([
					'crew',
					'models',
					'profile-set',
					'claude-opus-4-6',
					'--prompt-weight',
					'guided',
					'--json',
				])
			).rejects.toBeInstanceOf(ProcessExitError);
			expect(sendCommand).not.toHaveBeenCalled();

			withMaestroClientMock.mockRejectedValue(
				new MaestroNotRunningError('no-discovery-file', 'Maestro is not running')
			);
			expect(await runJson(['crew', 'models', '--json'])).toMatchObject({ totalRuns: 2 });
		} finally {
			if (origCrewConfigDir === undefined) delete process.env.CREW_CONFIG_DIR;
			else process.env.CREW_CONFIG_DIR = origCrewConfigDir;
		}
	});

	it('renders active in_progress-only runs cleanly in crew models human output and skips liftedTo/legacy SSH sessions offline', async () => {
		const crewConfigDir = path.join(tmpDir, 'crew-live-models-config');
		const telemetryDir = path.join(crewConfigDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const liveBase = {
			recorded_at: new Date().toISOString(),
			model_id: 'claude-sonnet-4-6',
			tier: 'balanced',
			task_type: 'multi-slice-feature',
			topology: 'flashmob-guided',
			prompt_weight: 'guided',
			slice_count: 2,
			success: 0,
			first_pass: 0,
			score: 0,
			checks_passed: 0,
			checks_total: 0,
			vvu: 0,
			wall_clock_ms: 0,
			cached_tokens: 0,
			outcome: 'in_progress',
			run_source: 'live_flashmob',
			workspace_hash: hashWorkspacePath(workspaceDir),
		};
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				runs: [
					makeRawModelRun({
						...liveBase,
						run_id: 'live-active-1',
						input_tokens: 4_000,
						output_tokens: 800,
						cost_usd: 0.04,
					}),
					makeRawModelRun({
						...liveBase,
						run_id: 'live-active-2',
						input_tokens: 3_000,
						output_tokens: 500,
						cost_usd: 0.03,
					}),
				],
			})
		);

		const liftedRepo = path.join(tmpDir, 'repo-lifted');
		const legacySshRepo = path.join(tmpDir, 'repo-legacy-ssh');
		writeFlashmobBoard(
			liftedRepo,
			'lifted-only',
			[{ from: 'coordinator', to: 'all', body: 'Roster: @edgelord-1 sec' }],
			{ closeTag: true }
		);
		writeFlashmobBoard(
			legacySshRepo,
			'legacy-ssh-only',
			[{ from: 'coordinator', to: 'all', body: 'Roster: @neckbeard-1 arch' }],
			{ closeTag: true }
		);
		fs.writeFileSync(
			path.join(dataDir, 'maestro-sessions.json'),
			JSON.stringify({
				sessions: [
					{ id: 'agent-beta', name: 'Beta Agent', toolType: 'claude-code', cwd: workspaceDir },
					{
						id: 'agent-lifted',
						name: 'Lifted Agent',
						toolType: 'claude-code',
						cwd: liftedRepo,
						liftedTo: { peerId: 'peer-remote', agentId: 'remote-1' },
					},
					{
						id: 'agent-legacy-ssh',
						name: 'Legacy SSH Agent',
						toolType: 'claude-code',
						cwd: legacySshRepo,
						sshRemoteConfig: { enabled: true, remoteId: 'legacy-1' },
					},
				],
			})
		);

		const origCrewConfigDir = process.env.CREW_CONFIG_DIR;
		process.env.CREW_CONFIG_DIR = crewConfigDir;
		try {
			const humanOut = await runCli(['crew', 'models']);
			for (const tok of [
				'live=2',
				'in_progress=2',
				'claude-sonnet-4-6',
				'LIVE (2 active)',
				'in progress',
			]) {
				expect(humanOut).toContain(tok);
			}
			expect(humanOut).not.toContain('0% (0/0)');

			const slugs = (
				await runJson<Array<{ flashmobSlug: string | null }>>([
					'crew',
					'tasks',
					'--all-workspaces',
					'--json',
				])
			).map((t) => t.flashmobSlug);
			expect(slugs).toContain('cli-demo');
			expect(slugs).not.toContain('lifted-only');
			expect(slugs).not.toContain('legacy-ssh-only');
		} finally {
			if (origCrewConfigDir === undefined) delete process.env.CREW_CONFIG_DIR;
			else process.env.CREW_CONFIG_DIR = origCrewConfigDir;
		}
	});

	it('wires --data-dir uniformly across Crew subcommands and switches target data directory', async () => {
		const altDataDir = path.join(tmpDir, 'alt-maestro-data');
		const altWorkspace = path.join(tmpDir, 'repo-alt-datadir');
		fs.mkdirSync(altDataDir, { recursive: true });
		fs.writeFileSync(
			path.join(altDataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } })
		);
		fs.writeFileSync(
			path.join(altDataDir, 'maestro-sessions.json'),
			JSON.stringify({
				sessions: [
					{ id: 'agent-alt', name: 'Alt Agent', toolType: 'claude-code', cwd: altWorkspace },
				],
			})
		);
		writeFlashmobBoard(
			altWorkspace,
			'alt-datadir-demo',
			[{ from: 'coordinator', to: 'all', body: 'Roster: @rainmaker-1 value' }],
			{ closeTag: true }
		);

		const probeProgram = new Command();
		const crewRoot = registerCrewCommands(probeProgram, resolveEncoreFeatures({ crew: true }));
		const collectLeaves = (cmd: Command): Command[] =>
			cmd.commands.length === 0 ? [cmd] : cmd.commands.flatMap((child) => collectLeaves(child));
		const leafCommands = collectLeaves(crewRoot);
		expect(leafCommands.length).toBeGreaterThanOrEqual(45);
		for (const leaf of leafCommands) {
			expect(
				leaf.options.map((o) => o.long),
				`missing --data-dir on crew ${leaf.name()}`
			).toContain('--data-dir');
		}

		const slugs = (
			await runJson<Array<{ flashmobSlug: string | null }>>([
				'crew',
				'tasks',
				'--data-dir',
				altDataDir,
				'--json',
			])
		).map((t) => t.flashmobSlug);
		expect(slugs).toContain('alt-datadir-demo');
		expect(slugs).not.toContain('cli-demo');
	});

	it('rejects invalid --mode on dossier export and guides autonomyLevel settings set to crew posture set', async () => {
		const outPath = path.join(tmpDir, 'exports', 'invalid-mode.md');
		await expect(
			runCli([
				'crew',
				'dossier',
				'export',
				'rainmaker',
				'--output',
				outPath,
				'--mode',
				'bogus',
				'--json',
			])
		).rejects.toThrow('process.exit(2)');
		const modeErr = JSON.parse(stdoutLines.join('\n')) as { success: boolean; error: string };
		expect(modeErr.success).toBe(false);
		expect(modeErr.error).toContain('Invalid --mode "bogus"');
		expect(fs.existsSync(outPath)).toBe(false);

		await expect(
			runCli(['crew', 'settings', 'set', 'autonomyLevel', 'autopilot', '--json'])
		).rejects.toThrow('process.exit(2)');
		const autonomyErr = JSON.parse(stdoutLines.join('\n')) as { success: boolean; error: string };
		expect(autonomyErr.success).toBe(false);
		expect(autonomyErr.error).toContain('crew posture set --autonomy');
		expect(autonomyErr.error).not.toContain('read-only in MVP');
	});

	it('passes terminal maxWidth when rendering `crew packs list` human table', async () => {
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			if (msg.type === 'crew_command' && msg.action === 'packsList') {
				return {
					type: 'crew_result',
					success: true,
					data: [
						{
							packId: 'com.community.very-long-pack-identifier-for-width-check/retro-arcade',
							label: 'Extremely Long Community Persona Pack Label That Should Wrap Or Truncate',
							provenanceBadge: 'Community / Unverified',
							optedIn: true,
							active: true,
							personaCount: 4,
						},
					],
				};
			}
			throw new MaestroNotRunningError('unexpected');
		});
		withMaestroClientMock.mockImplementationOnce(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
		const origColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
		Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
		Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
		try {
			const lines = (await runCli(['crew', 'packs', 'list']))
				.split('\n')
				.filter((line) => line.length > 0);
			expect(lines.length).toBeGreaterThanOrEqual(2);
			for (const line of lines) expect(line.length).toBeLessThanOrEqual(60);
		} finally {
			if (origIsTTY) Object.defineProperty(process.stdout, 'isTTY', origIsTTY);
			else delete (process.stdout as { isTTY?: boolean }).isTTY;
			if (origColumns) Object.defineProperty(process.stdout, 'columns', origColumns);
			else delete (process.stdout as { columns?: number }).columns;
		}
	});
});
