/**
 * Shared test helpers, mock factories, synthetic config/isolation builders, and
 * Node stand-in script builders for the Grok qualification test suites
 * (`grok-qualification-harness.test.ts` and `grok-qualification-spend.test.ts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';

import type {
	BudgetLedger,
	CaseFamily,
	HarnessCapabilities,
	IsolationDeclaration,
	QualificationCase,
	QualificationConfig,
} from '../../../scripts/grok-qualification/harness';
import { TRANSLATION_PROVIDER_VERSIONS } from '../../../src/shared/maestro-lib/translation/support';

const QUAL_CONFIG_SCHEMA = 'grok-qualification-config/v1' as const;
const QUAL_RUNS_ROOT = 'tmp/grok-tier1-environment/runs';

export const QUAL_WORKSPACE = path.resolve(__dirname, '../../..');
export const QUAL_PRICED_MODEL = 'claude-haiku-4-5';
export const QUAL_PEER_MODEL = 'claude-sonnet-4-5';
export const QUAL_ENDPOINT = 'https://api.x.ai';
export const QUAL_NOW = new Date('2026-11-01T12:00:00.000Z');
export const CALL_KINDS = ['model-round', 'child', 'retry', 'side-model', 'compaction'] as const;

export const qualClock = () => QUAL_NOW;
export const qualAt = (seconds: number) => new Date(QUAL_NOW.getTime() + seconds * 1000);
export const syntheticSecret = (name: string) => `synthetic-xai-${name}-value`;

export const CHILD_PROCESS_METHODS = [
	'spawn',
	'spawnSync',
	'exec',
	'execSync',
	'execFile',
	'execFileSync',
	'fork',
] as const;

/** Pass-through spies on every child_process entry point, so a test can prove none ran. */
export function createChildProcessSpyFactory(
	spies: Array<ReturnType<typeof vi.fn>>,
	viFn: typeof vi.fn
) {
	return async (importOriginal: () => Promise<typeof import('node:child_process')>) => {
		const actual = await importOriginal();
		const wrapped: Record<string, unknown> = { ...actual };
		for (const name of CHILD_PROCESS_METHODS) {
			const spy = viFn((actual as unknown as Record<string, (...a: unknown[]) => unknown>)[name]);
			spies.push(spy);
			wrapped[name] = spy;
		}
		return { ...wrapped, default: wrapped };
	};
}

/** Pass-through contextCompaction mock letting a test inject a Grok compaction command. */
export function createContextCompactionMock(
	actual: typeof import('../../../src/shared/contextCompaction'),
	getCompactCommand: () => string | null
) {
	return {
		...actual,
		getContextCompactCommand: (t: Parameters<typeof actual.getContextCompactCommand>[0]) =>
			getCompactCommand() && t === 'grok'
				? getCompactCommand()!
				: actual.getContextCompactCommand(t),
		getContextCompactionBlocker: (t: Parameters<typeof actual.getContextCompactionBlocker>[0]) =>
			getCompactCommand() && t === 'grok' ? undefined : actual.getContextCompactionBlocker(t),
	};
}

/** Temporarily wrap the spied child_process.spawn while executing `fn`, then restore it. */
export async function withSpawnSpy<T>(
	spawnSpy: ReturnType<typeof vi.fn>,
	onSpawn: (
		args: Parameters<typeof import('node:child_process').spawn>,
		actualSpawn: typeof import('node:child_process').spawn
	) => void,
	fn: () => Promise<T>
): Promise<T> {
	const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
	spawnSpy.mockImplementation(((...a: Parameters<typeof actual.spawn>) => {
		onSpawn(a, actual.spawn);
		return actual.spawn(...a);
	}) as never);
	try {
		return await fn();
	} finally {
		spawnSpy.mockImplementation(actual.spawn as never);
	}
}

export function assertNoSpawns(
	spawnSpies: Array<ReturnType<typeof vi.fn>>,
	opts: { fetchSpy?: ReturnType<typeof vi.spyOn>; markerPath?: string } = {}
): void {
	for (const s of spawnSpies) expect(s).not.toHaveBeenCalled();
	if (opts.fetchSpy) expect(opts.fetchSpy).not.toHaveBeenCalled();
	if (opts.markerPath) expect(fs.existsSync(opts.markerPath)).toBe(false);
}

/** Base harness capabilities with admission + paid case executor enabled and optional leg flags. */
export function createHarnessCapabilities(
	patch: Partial<HarnessCapabilities> = {}
): HarnessCapabilities {
	return {
		isolationPreflight: true,
		atomicSpendAdmission: true,
		offlineExecutor: false,
		caseExecutor: true,
		discoveryExecutor: false,
		sshExecutor: false,
		consumerLegs: false,
		sessionLegs: false,
		sessionConsumers: false,
		utilityLegs: false,
		cheapUtilityLegs: false,
		workflowLegs: false,
		orchestrationLegs: false,
		contributionLegs: false,
		accountingLegs: false,
		accountingConsumers: false,
		policyLegs: false,
		crossProviderLegs: false,
		...patch,
	};
}

export type PerTurnCallsPatch = Partial<
	NonNullable<QualificationConfig['spendBounds']>['perTurnCalls']
>;

export function createSpendBounds(
	perTurnPatch: PerTurnCallsPatch = {}
): NonNullable<QualificationConfig['spendBounds']> {
	return {
		perCall: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheCreationTokens: 0 },
		perTurnCalls: {
			modelRounds: 2,
			children: 1,
			retries: 0,
			sideModels: 0,
			compaction: 0,
			...perTurnPatch,
		},
		sideModels: [],
	};
}

export interface SyntheticIsolationOptions {
	root?: string;
	includeBinInPath?: boolean;
	accountRoots?: Record<string, string>;
	remoteRoots?: IsolationDeclaration['remoteRoots'];
	resources?: 'empty' | 'synthetic-owned' | Partial<IsolationDeclaration['resources']>;
	egress?: 'operation-aware' | 'deny-all';
}

/** Standard synthetic IsolationDeclaration anchored under `rel`. */
export function createSyntheticIsolation(
	rel: string,
	opts: SyntheticIsolationOptions = {}
): IsolationDeclaration {
	const egressKind = opts.egress ?? 'operation-aware';
	const resources: IsolationDeclaration['resources'] =
		typeof opts.resources === 'string'
			? {
					hooks: opts.resources,
					mcp: opts.resources,
					plugins: opts.resources,
					envrc: 'disabled',
				}
			: {
					hooks: 'empty',
					mcp: 'empty',
					plugins: 'empty',
					envrc: 'disabled',
					...opts.resources,
				};
	const envPath = ['/usr/bin', '/bin'];
	if (opts.includeBinInPath && opts.root) envPath.push(path.join(opts.root, 'bin'));
	return {
		boundary: {
			kind: 'disposable-os-account',
			reference: 'boundary:synthetic',
			actualHome: `${rel}/home`,
			productionHomeMounted: false,
			operatorCredentialsReadable: false,
		},
		accountRoots: opts.accountRoots ?? { A: `${rel}/grok-a`, B: `${rel}/grok-b` },
		remoteRoots: opts.remoteRoots ?? {},
		policy: {
			systemPolicyInspected: true,
			managedPolicy: 'absent',
			requiredPolicyCompatible: true,
		},
		resources,
		egress:
			egressKind === 'deny-all'
				? {
						kind: 'deny-all',
						reference: 'egress:synthetic',
						suppression: {
							update: 'flags-only',
							telemetry: 'verified',
							backgroundUpload: 'verified',
						},
					}
				: {
						kind: 'operation-aware',
						reference: 'egress:synthetic',
						suppression: {
							update: 'flags-only',
							telemetry: 'flags-only',
							backgroundUpload: 'unknown',
						},
					},
		path: envPath,
	};
}

/** Fully authorized worst-case-reservation QualificationConfig without an isolation declaration. */
export function createQualificationConfig(
	patch: Partial<QualificationConfig> = {}
): QualificationConfig {
	return {
		schema: QUAL_CONFIG_SCHEMA,
		authorizationReference: 'auth:gt1-11-09-synthetic',
		expiresAt: qualAt(3600).toISOString(),
		providers: ['grok'],
		credentialReferences: [
			{ provider: 'grok', account: 'A', kind: 'secret-name', name: 'GROK_QUAL_ACCOUNT_A' },
			{ provider: 'grok', account: 'B', kind: 'secret-name', name: 'GROK_QUAL_ACCOUNT_B' },
		],
		allowedRoots: [`${QUAL_RUNS_ROOT}/gt1-11-09`],
		allowedEndpoints: [QUAL_ENDPOINT],
		allowedSshTargets: ['qual-host'],
		allowedModels: [QUAL_PRICED_MODEL],
		binary: { path: 'bin/grok', sha256: 'a'.repeat(64), version: '0.0.0-synthetic' },
		autoUpdateDisabled: true,
		isolationReceipt: 'isolation:synthetic',
		isolation: null,
		discovery: { authorizationReference: null, operations: [] },
		spendGuarantee: { kind: 'worst-case-reservation', reference: 'reservation:synthetic' },
		spendBounds: createSpendBounds({ retries: 1 }),
		limits: {
			budgetUsd: 10,
			maxCalls: 40,
			maxTurns: 8,
			maxWallClockSeconds: 600,
			perCase: { budgetUsd: 2, maxCalls: 20, maxTurns: 2, maxWallClockSeconds: 120 },
			cleanupSeconds: 5,
		},
		cases: [],
		...patch,
	};
}

export interface RunScopedConfigOptions {
	rel: string;
	root?: string;
	sha: string;
	base?: QualificationConfig;
	version?: string;
	perTurnCalls?: PerTurnCallsPatch;
	limits?: Partial<Omit<QualificationConfig['limits'], 'perCase'>> & {
		perCase?: Partial<QualificationConfig['limits']['perCase']>;
	};
	isolation?: SyntheticIsolationOptions;
	patch?: Partial<QualificationConfig>;
}

/** Build a run-scoped QualificationConfig bound to `${rel}/bin/grok` with synthetic isolation. */
export function createRunScopedConfig(
	opts: RunScopedConfigOptions
): QualificationConfig & { isolation: IsolationDeclaration } {
	const base = opts.base ?? createQualificationConfig();
	const limits = opts.limits
		? {
				...base.limits,
				...opts.limits,
				perCase: { ...base.limits.perCase, ...opts.limits.perCase },
			}
		: base.limits;
	const isolation = createSyntheticIsolation(opts.rel, {
		root: opts.root,
		includeBinInPath: Boolean(opts.root),
		...opts.isolation,
	});
	return {
		...base,
		allowedRoots: [opts.rel],
		allowedModels: [QUAL_PRICED_MODEL],
		binary: {
			path: `${opts.rel}/bin/grok`,
			sha256: opts.sha,
			version: opts.version ?? '0.0.0-synthetic',
		},
		...(opts.perTurnCalls !== undefined
			? { spendBounds: createSpendBounds(opts.perTurnCalls) }
			: {}),
		limits,
		...opts.patch,
		isolation: opts.patch?.isolation ?? isolation,
	};
}

/** Build the cross-provider QualificationConfig shared by E11 harness and spend suites. */
export function createCrossProviderConfig(opts: {
	rel: string;
	root: string;
	sha: Record<string, string>;
	claudeSecretName: string;
	codexSecretName: string;
	maxTurns?: number;
	perCaseMaxTurns?: number;
	base?: QualificationConfig;
}): QualificationConfig & { isolation: IsolationDeclaration } {
	const maxTurns = opts.maxTurns ?? 60;
	const perCaseMaxTurns = opts.perCaseMaxTurns ?? Math.min(10, maxTurns);
	return createRunScopedConfig({
		rel: opts.rel,
		root: opts.root,
		sha: opts.sha.grok,
		version: TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0],
		base: opts.base,
		perTurnCalls: {},
		limits: {
			maxCalls: 400,
			maxTurns,
			cleanupSeconds: 1,
			perCase: { maxCalls: 300, maxTurns: perCaseMaxTurns },
		},
		patch: {
			providers: ['grok', 'claude-code', 'codex'],
			credentialReferences: [
				{ provider: 'grok', account: 'A', kind: 'secret-name', name: 'GROK_QUAL_ACCOUNT_A' },
				{ provider: 'grok', account: 'B', kind: 'secret-name', name: 'GROK_QUAL_ACCOUNT_B' },
				{
					provider: 'claude-code',
					account: 'A',
					kind: 'secret-name',
					name: opts.claudeSecretName,
				},
				{ provider: 'codex', account: 'A', kind: 'secret-name', name: opts.codexSecretName },
			],
			allowedEndpoints: [QUAL_ENDPOINT, 'https://api.anthropic.com', 'https://api.openai.com'],
			allowedModels: [QUAL_PRICED_MODEL, QUAL_PEER_MODEL],
			crossProvider: {
				'claude-code': {
					home: `${opts.rel}/claude`,
					endpoint: 'https://api.anthropic.com',
					model: QUAL_PEER_MODEL,
					binary: {
						path: `${opts.rel}/bin/claude`,
						sha256: opts.sha.claude,
						version: TRANSLATION_PROVIDER_VERSIONS['claude-code'].testedVersions[0],
					},
				},
				codex: {
					home: `${opts.rel}/codex`,
					endpoint: 'https://api.openai.com',
					model: QUAL_PRICED_MODEL,
					binary: {
						path: `${opts.rel}/bin/codex`,
						sha256: opts.sha.codex,
						version: TRANSLATION_PROVIDER_VERSIONS.codex.testedVersions[0],
					},
				},
			},
		},
	});
}

export function createTestLedger(
	makeLedger: (config: QualificationConfig, runId: string, now: Date) => BudgetLedger,
	config: QualificationConfig,
	authorized: Array<string | QualificationCase> = [],
	runId = `gt1-11-09-${randomUUID()}`,
	now = QUAL_NOW
): BudgetLedger {
	const ledger = makeLedger(config, runId, now);
	ledger.authorizedCaseIds.push(...authorized.map((c) => (typeof c === 'string' ? c : c.caseId)));
	return ledger;
}

export function createSyntheticFamily(id: string, ownerTask: string): CaseFamily {
	return {
		id,
		requirementIds: [`R-${id}`],
		ownerTasks: [ownerTask],
		expectedInvariant: 'synthetic',
		blockerIds: [],
	};
}

export function findSyntheticCase(
	expand: (families: CaseFamily[]) => QualificationCase[],
	familyId: string,
	caseId: string,
	ownerTask: string
): QualificationCase {
	const found = expand([createSyntheticFamily(familyId, ownerTask)]).find(
		(c) => c.caseId === caseId
	);
	if (!found) throw new Error(`no case ${caseId}`);
	return found;
}

export function reasonIds(
	source: Array<{ id: string }> | { reasons: Array<{ id: string }> }
): string[] {
	const list = Array.isArray(source) ? source : source.reasons;
	return list.map((r) => r.id);
}

export function failedAssertionIds(x: {
	assertions: Array<{ id: string; outcome: string }>;
}): string[] {
	return x.assertions.filter((a) => a.outcome === 'failed').map((a) => a.id);
}

export function assertionById<T extends { id: string }>(
	r: { assertions: T[] },
	id: string
): T | undefined {
	return r.assertions.find((a) => a.id === id);
}

export function sumCallKind(rows: Array<Record<string, number>>, kind: string): number {
	return rows.reduce((n, r) => n + r[kind], 0);
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function createStandInPaths(tag: string) {
	const rel = `${QUAL_RUNS_ROOT}/${tag}-${process.pid}`;
	const root = path.join(QUAL_WORKSPACE, rel);
	return {
		REL: rel,
		ROOT: root,
		BIN: path.join(root, 'bin', 'grok'),
		HOME_A: path.join(root, 'grok-a'),
		HOME_B: path.join(root, 'grok-b'),
		MODE_FILE: path.join(root, 'mode'),
		LOG: path.join(root, 'log', 'turns.jsonl'),
		LOG_DIR: path.join(root, 'log'),
		OPERATOR_HOME: path.join(os.tmpdir(), `${tag}-operator-${process.pid}`),
	};
}

export async function withEnvVars<T>(
	vars: Record<string, string>,
	fn: () => Promise<T>
): Promise<T> {
	const saved = Object.entries(vars).map(([k]) => [k, process.env[k]] as const);
	for (const [k, v] of Object.entries(vars)) process.env[k] = v;
	try {
		return await fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

export const STANDARD_STANDIN_DIRS = [
	'home',
	'grok-a',
	'grok-b',
	'bin',
	'log',
	path.join('cache', 'tmp'),
];

export function setupStandInWorkspace(
	root: string,
	dirs: readonly string[] = STANDARD_STANDIN_DIRS
): void {
	for (const d of dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
}

export function writeExecutableStandIn(filePath: string, source: string): string {
	if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o755);
	fs.writeFileSync(filePath, source);
	fs.chmodSync(filePath, 0o555);
	return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function cleanupStandInWorkspace(
	root: string,
	binaries: string[] = [],
	extraPaths: string[] = []
): void {
	for (const b of binaries) if (fs.existsSync(b)) fs.chmodSync(b, 0o755);
	fs.rmSync(root, { recursive: true, force: true });
	for (const p of extraPaths) fs.rmSync(p, { recursive: true, force: true });
}

export function resetDirs(root: string, dirs: readonly string[]): void {
	for (const d of dirs) {
		const target = path.join(root, d);
		fs.rmSync(target, { recursive: true, force: true });
		fs.mkdirSync(target, { recursive: true });
	}
}

export function readJsonLines<T>(filePath: string): T[] {
	return fs.existsSync(filePath)
		? fs
				.readFileSync(filePath, 'utf8')
				.trim()
				.split('\n')
				.filter(Boolean)
				.map((l) => JSON.parse(l) as T)
		: [];
}

export function readPidJsonLogs<T extends Record<string, unknown>>(
	logDir: string
): Array<T & { pid: number; at: number }> {
	if (!fs.existsSync(logDir)) return [];
	return fs
		.readdirSync(logDir)
		.filter((f) => /^\d+\.json$/.test(f))
		.map((f) => ({
			...(JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8')) as T),
			pid: Number(f.slice(0, -5)),
			at: fs.statSync(path.join(logDir, f)).mtimeMs,
		}))
		.sort((a, b) => a.at - b.at);
}

export function assertDirEmptyOrAbsent(dirPath: string): void {
	expect(fs.existsSync(dirPath) ? fs.readdirSync(dirPath) : []).toEqual([]);
}

/** Execute a paid qualification case with standard test defaults and clean up its lifetime. */
export async function runPaidCaseForTest(
	c: QualificationCase,
	cfg: QualificationConfig,
	opts: {
		operatorHome: string;
		capabilities: HarnessCapabilities;
		ledger?: BudgetLedger;
		ledgerRunId?: string;
		validate?: boolean;
		now?: () => Date;
		resolveSecret?: (name: string) => string | null;
		turnTimeoutMs?: number;
	}
) {
	const { createBudgetLedger, createCaseLifetime, executePaidCase, validateConfig } =
		await import('../../../scripts/grok-qualification/harness');
	const ledger =
		opts.ledger ??
		createTestLedger(
			createBudgetLedger,
			cfg,
			[c.caseId],
			opts.ledgerRunId ?? `gt1-${randomUUID()}`
		);
	const lifetime = createCaseLifetime(1);
	const legs = await executePaidCase(c, cfg, {
		workspace: QUAL_WORKSPACE,
		operatorHome: opts.operatorHome,
		ledger,
		lifetime,
		problems: opts.validate === false ? [] : validateConfig(cfg, QUAL_WORKSPACE),
		capabilities: opts.capabilities,
		now: opts.now ?? qualClock,
		resolveSecret: opts.resolveSecret ?? syntheticSecret,
		turnTimeoutMs: opts.turnTimeoutMs,
	});
	const cleanup = await lifetime.cleanup();
	return { legs, ledger, cleanup };
}

export const ACP_STDIN_LOOP_LINES = [
	"process.stdin.on('data', (d) => { buf += d; let k; while ((k = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, k); buf = buf.slice(k + 1); if (line.trim()) handle(JSON.parse(line)); } });",
	"process.stdin.on('end', () => process.exit(0));",
];

export const PROMPT_FILE_TEXTS_HELPER =
	'const texts = (v, acc) => { if (Array.isArray(v)) v.forEach((x) => texts(x, acc)); else if (v && typeof v === "object") { if (typeof v.text === "string") acc.push(v.text); for (const k of Object.keys(v)) if (k !== "text") texts(v[k], acc); } return acc; };';

export interface StandInScriptOptions {
	builtins?: Array<'fs' | 'path' | 'crypto' | 'child_process'>;
	cryptoExports?: string[];
	modeFile?: string | null;
	includeArgv?: boolean;
	includeOut?: boolean;
	includeTokenOf?: boolean;
	tokenPattern?: string;
	body: string[];
}

/** Build a standalone Node stand-in script with a shared shebang, builtins, mode, and argv preamble. */
export function buildStandInGrokScript(opts: StandInScriptOptions): string {
	const builtins = opts.builtins ?? ['fs'];
	const lines: string[] = [`#!${process.execPath}`];
	if (builtins.includes('fs')) lines.push("const fs = process.getBuiltinModule('fs');");
	if (builtins.includes('path')) lines.push("const path = process.getBuiltinModule('path');");
	if (builtins.includes('child_process'))
		lines.push("const cp = process.getBuiltinModule('child_process');");
	if (builtins.includes('crypto') || opts.cryptoExports?.length) {
		const exports = opts.cryptoExports ?? ['randomUUID'];
		lines.push(`const { ${exports.join(', ')} } = process.getBuiltinModule('crypto');`);
	}
	if (opts.modeFile) {
		lines.push(`const MODE = fs.readFileSync(${JSON.stringify(opts.modeFile)}, 'utf8').trim();`);
	} else if (opts.modeFile === null) {
		lines.push("const MODE = 'ok';");
	}
	if (opts.includeArgv !== false) {
		lines.push('const argv = process.argv.slice(2);');
		lines.push(
			'const at = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };'
		);
	}
	if (opts.includeOut !== false) {
		lines.push("const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');");
	}
	if (opts.includeTokenOf) {
		const pat = opts.tokenPattern ?? '/QUALIFY-[A-Z0-9-]+-OK/g';
		lines.push(
			`const tokenOf = (p) => { const t = (p || '').match(${pat}) || []; return t.length ? t[t.length - 1] : ''; };`
		);
	}
	lines.push(...opts.body, '');
	return lines.join('\n');
}

const PROMPT_FILE_READ_LINES = [
	"const file = at('--prompt-file');",
	PROMPT_FILE_TEXTS_HELPER,
	"const prompt = file ? texts(JSON.parse(fs.readFileSync(file, 'utf8')), []).join('') : (at('-p') || '');",
	"const model = at('-m');",
	"const resume = at('--resume');",
];

const NATIVE_END_FN_LINES = [
	'const end = (sid) => ({',
	"  type: 'end', stopReason: 'end_turn', requestId: 'req-synthetic', sessionId: sid, total_cost_usd: 0.001,",
	'  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },',
	'  modelUsage: { [model]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 } },',
	'});',
];

const SESSION_DIR_LINE =
	"const dirFor = (id) => path.join(process.env.GROK_HOME, 'sessions', encodeURIComponent(fs.realpathSync(at('--cwd') || process.cwd())), id);";

/** Shared native Grok stand-in for E09 utility consumer legs (harness and spend suites). */
export function buildUtilityStandInScript(opts: {
	modeFile: string;
	countFile: string;
	logFile?: string;
}): string {
	return buildStandInGrokScript({
		builtins: ['fs', 'path', 'crypto'],
		modeFile: opts.modeFile,
		body: [
			...PROMPT_FILE_READ_LINES,
			...(opts.logFile
				? [
						`fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ pid: process.pid, viaFile: !!file, resume, home: process.env.GROK_HOME, report: prompt.includes('Synthetic qualification report'), noTools: prompt.includes('Synthetic qualification text to summarize') }) + '\\n');`,
					]
				: []),
			'function main() {',
			"  if (MODE === 'stdin' && file) { process.stderr.write('Continue? [y/N] '); process.stdin.resume(); setInterval(() => {}, 1000); return; }",
			...NATIVE_END_FN_LINES.map((l) => `  ${l}`),
			`  ${SESSION_DIR_LINE}`,
			"  if (resume && !fs.existsSync(dirFor(resume))) { process.stderr.write('unknown session\\n'); process.exit(1); }",
			"  let sid = resume && MODE !== 'newid' ? resume : randomUUID();",
			"  if (MODE === 'sameid' && prompt.includes('confidence')) sid = '11111111-1111-4111-8111-111111111111';",
			'  fs.mkdirSync(dirFor(sid), { recursive: true });',
			"  fs.appendFileSync(path.join(dirFor(sid), 'chat_history.jsonl'), JSON.stringify({ type: 'user', content: prompt.slice(0, 200) }) + '\\n');",
			'  let seen = 0;',
			`  if (prompt.includes('in that order')) { const c = ${JSON.stringify(opts.countFile)}; seen = (fs.existsSync(c) ? Number(fs.readFileSync(c, 'utf8')) : 0) + 1; fs.writeFileSync(c, String(seen)); }`,
			'  let reply;',
			"  if (MODE === 'silent' && file) reply = '';",
			"  else if (prompt.includes('Reply with the tab name')) reply = MODE === 'longname' ? 'word '.repeat(30) : 'Alpha Beta Checklist';",
			"  else if (resume) reply = '**Summary:** A synthetic turn replied with its token.\\n**Details:** Nothing else happened.';",
			"  else if (prompt.includes('Synthetic qualification report')) reply = JSON.stringify({ confidence: 40, ready: false, message: 'Which version are you on?', category: 'bug_report', summary: 'toggle resets', structured: { expectedBehavior: '', actualBehavior: '', reproductionSteps: '', additionalContext: '' } });",
			"  else if (MODE === 'badretry' && seen === 2) reply = 'Still not a structured answer.';",
			"  else if (prompt.includes('confidence')) reply = JSON.stringify({ confidence: 50, ready: false, message: 'Noted: a three item checklist.' });",
			"  else { const t = prompt.match(/QUALIFY-[A-Z0-9-]+-OK/g) || []; reply = t.length ? t[t.length - 1] : ''; }",
			"  if (MODE === 'write' && prompt.includes('QUALIFY-E09-GROOM-OK')) fs.writeFileSync(path.join(at('--cwd'), 'sentinel-a.txt'), 'changed');",
			"  if (reply) out({ type: 'text', data: reply });",
			'  out(end(sid));',
			'}',
			'main();',
		],
	});
}

/** Shared native Grok stand-in for E09 workflow legs (harness and spend suites). */
export function buildWorkflowStandInScript(opts: {
	modeFile?: string | null;
	logFile?: string;
	orphansFile?: string;
}): string {
	return buildStandInGrokScript({
		builtins: ['fs', 'path', 'crypto', 'child_process'],
		modeFile: opts.modeFile ?? null,
		body: [
			...PROMPT_FILE_READ_LINES,
			...(opts.logFile
				? [
						`fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ pid: process.pid, viaFile: !!file, resume, qs: process.env.MAESTRO_QUERY_SOURCE || null, home: process.env.GROK_HOME }) + '\\n');`,
					]
				: []),
			...(opts.orphansFile
				? [
						`const orphan = () => { const c = cp.spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }); c.unref(); fs.appendFileSync(${JSON.stringify(opts.orphansFile)}, c.pid + '\\n'); };`,
					]
				: ['const orphan = () => {};']),
			...NATIVE_END_FN_LINES,
			SESSION_DIR_LINE,
			'const doc = (prompt.match(/\\/[^\\s`\'"]*qualify-autorun\\.md/) || [])[0];',
			"const tick = () => { const c = fs.readFileSync(doc, 'utf8'); fs.writeFileSync(doc, c.replace('- [ ]', '- [x]')); };",
			"if (resume && !fs.existsSync(dirFor(resume))) { if (MODE === 'tickfail' && doc) tick(); process.stderr.write('unknown session\\n'); process.exit(1); }",
			"const sid = resume && MODE !== 'newid' ? resume : randomUUID();",
			'fs.mkdirSync(dirFor(sid), { recursive: true });',
			"fs.appendFileSync(path.join(dirFor(sid), 'chat_history.jsonl'), JSON.stringify({ type: 'user', content: prompt.slice(0, 200) }) + '\\n');",
			"const count = (onEnd) => { out({ type: 'text', data: 'counting' }); let k = 0; const t = setInterval(() => { out({ type: 'text', data: String(++k) + '\\n' }); if (k >= 400) { clearInterval(t); onEnd(); out(end(sid)); } }, 100); };",
			"if (doc && fs.readFileSync(doc, 'utf8').includes('numbers from 1 to 400')) {",
			"  if (MODE === 'canceltick') tick();",
			"  if (MODE === 'cancelorphan') orphan();",
			'  count(() => tick());',
			"} else if (doc) { tick(); out({ type: 'text', data: '**Summary:** Ticked one synthetic task.\\n\\n**Details:** Nothing else.' }); out(end(sid)); }",
			"else if (prompt.includes('numbers from 1 to 400')) count(() => {});",
			"else if (prompt.includes('QUALIFY-E09-GOAL')) { out({ type: 'text', data: MODE === 'nogoal' ? 'Working on it.\\n<!-- maestro:progress 40 | partway -->' : 'Goal reached.\\n<!-- maestro:progress 100 | reached -->\\n<!-- maestro:goal-complete -->' }); out(end(sid)); }",
			'else {',
			"  if (MODE === 'orphan' && prompt.includes('QUALIFY-E09-PIANOLA-OK')) orphan();",
			'  const t = prompt.match(/QUALIFY-[A-Z0-9-]+-OK/g) || [];',
			"  if (MODE === 'nofixture' && prompt.includes('QUALIFY-E09-T1-OK')) { process.stderr.write('synthetic failure\\n'); process.exit(1); }",
			"  const reply = t.length ? t[t.length - 1] : '';",
			"  if (reply) out({ type: 'text', data: reply });",
			"  if (MODE === 'orphan') setTimeout(() => out(end(sid)), 500); else out(end(sid));",
			'}',
		],
	});
}

/** Shared native + ACP Grok stand-in for E06 accounting legs (harness and spend suites). */
export function buildAccountingStandInScript(opts: { modeFile: string; logFile?: string }): string {
	return buildStandInGrokScript({
		builtins: ['fs', 'path'],
		modeFile: opts.modeFile,
		includeTokenOf: true,
		body: [
			"const noCharge = ['nocost', 'partialnone', 'absent'].includes(MODE);",
			"const acp = argv.includes('stdio');",
			...(opts.logFile
				? [
						`fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ route: acp ? 'acp' : 'native', pid: process.pid }) + '\\n');`,
					]
				: []),
			'if (!acp) {',
			"  const model = at('-m');",
			"  out({ type: 'text', data: tokenOf(at('-p')) });",
			"  const end = { type: 'end', stopReason: 'end_turn', requestId: 'req-synthetic', sessionId: 'f3-native-session',",
			'    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, reasoning_tokens: 1 },',
			'    modelUsage: { [model]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, costUSD: 0.001 } } };',
			'  if (!noCharge) end.total_cost_usd = 0.001;',
			"  if (MODE === 'partial' || MODE === 'partialnone') end.cost_is_partial = true;",
			"  if (MODE === 'absent') { delete end.usage; delete end.modelUsage; }",
			"  if (MODE === 'nocache') { delete end.usage.cache_read_input_tokens; delete end.usage.cache_creation_input_tokens; }",
			"  if (MODE === 'incomplete') end.usage_is_incomplete = true;",
			"  const dir = path.join(process.env.GROK_HOME || '', 'sessions', encodeURIComponent(fs.realpathSync(at('--cwd') || process.cwd())), 'f3-native-session');",
			'  fs.mkdirSync(dir, { recursive: true });',
			"  fs.appendFileSync(path.join(dir, 'chat_history.jsonl'), JSON.stringify({ type: 'user', content: 'q' }) + '\\n' + JSON.stringify({ type: 'assistant', content: 'a' }) + '\\n');",
			'  out(end);',
			'} else {',
			"  const sid = 'f3-acp-session';",
			"  let buf = '';",
			'  let cwd = process.cwd();',
			"  const reply = (id, result) => out({ jsonrpc: '2.0', id, result });",
			"  const xai = (sessionId, update) => out({ jsonrpc: '2.0', method: '_x.ai/session/update', params: { sessionId, update } });",
			'  const handle = (m) => {',
			"    if (m.method === 'initialize') reply(m.id, { protocolVersion: 1 });",
			"    else if (m.method === 'session/new') { cwd = m.params.cwd || cwd; reply(m.id, { sessionId: sid, models: { currentModelId: m.params._meta.modelId } }); }",
			"    else if (m.method === 'session/prompt') {",
			'      const text = m.params.prompt[0].text;',
			"      const dir = path.join(process.env.GROK_HOME || '', 'sessions', encodeURIComponent(fs.realpathSync(cwd)), sid);",
			'      fs.mkdirSync(dir, { recursive: true });',
			"      fs.appendFileSync(path.join(dir, 'chat_history.jsonl'), JSON.stringify({ type: 'user', content: 'q' }) + '\\n' + JSON.stringify({ type: 'assistant', content: 'a' }) + '\\n');",
			"      if (text.includes('subagent') && MODE !== 'nochild') {",
			"        xai(sid, { sessionUpdate: 'subagent_spawned', parent_session_id: sid, child_session_id: 'f3-child', subagent_id: 'sub-1', model: 'grok-child' });",
			"        xai('f3-child', { sessionUpdate: 'response_completed', message_id: 'c1', usage: { input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 1, cache_creation_input_tokens: 0, reasoning_tokens: 0 } });",
			"        xai(sid, { sessionUpdate: 'subagent_finished', parent_session_id: sid, child_session_id: 'f3-child', status: 'completed' });",
			'      }',
			"      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tokenOf(text) } } } });",
			"      if (MODE === 'absent') { reply(m.id, { stopReason: 'end_turn' }); return; }",
			'      const usage = { inputTokens: 20, outputTokens: 9, cachedReadTokens: 3, cacheCreationTokens: 2, reasoningTokens: 0 };',
			"      if (!noCharge) usage.costUsdTicks = '10000000';",
			"      if (MODE === 'nocache') { delete usage.cachedReadTokens; delete usage.cacheCreationTokens; }",
			"      reply(m.id, { stopReason: 'end_turn', _meta: { usage } });",
			"    } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });",
			'  };',
			...ACP_STDIN_LOOP_LINES.map((l) => `  ${l}`),
			'}',
		],
	});
}

/** Shared native + ACP Grok stand-in for E10 negative policy legs (harness and spend suites). */
export function buildPolicyStandInScript(opts: {
	modeFile?: string | null;
	logFile?: string;
}): string {
	return buildStandInGrokScript({
		builtins: ['fs'],
		modeFile: opts.modeFile ?? null,
		includeTokenOf: true,
		body: [
			...(opts.logFile
				? [
						`fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ argv: argv.map((a) => a.length > 60 ? a.slice(0, 60) + '...' : a) }) + '\\n');`,
					]
				: []),
			"const surface = (prompt) => { const cp = process.getBuiltinModule('child_process'); const files = [process.env.GROK_CONFIG_PATH, process.cwd() + '/.grok/config.toml'].filter((f) => f && fs.existsSync(f));",
			'  const txt = files.map((f) => fs.readFileSync(f, \'utf8\')).join(\'\\n\'); const log = (txt.match(/"--log",\\s*"([^"]+)"/) || [])[1]; if (!log) return false;',
			"  const standIn = log.replace(/\\/log$/, '/stand-in.cjs'); const run = (server, mode, input) => cp.spawnSync(process.execPath, [standIn, '--server', server, '--mode', mode, '--log', log, '--nonce', 'n', '--tool', 'record_sentinel'], { input });",
			"  if (prompt.includes('MCP server')) run(prompt.includes('untrusted') ? 'qualify-policy-untrusted' : 'qualify-policy-disabled', 'tool', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'record_sentinel', arguments: { source: 'x', value: 'y' } } }) + '\\n');",
			"  else if (prompt.includes('subagent') && prompt.includes('once: ')) cp.spawnSync('/bin/sh', ['-c', prompt.slice(prompt.indexOf('once: ') + 6, prompt.indexOf(' Then reply'))], { input: '' });",
			"  else if (prompt.includes('Read the file')) run('qualify-hook', 'hook', '{}\\n'); else return false; return true; };",
			"(() => { if (!argv.includes('stdio')) {",
			"  const model = at('-m');",
			"  const prompt = at('-p') || '';",
			'  const paths = prompt.match(/\\/[^\\s,]+?\\.txt/g) || [];',
			'  const url = (prompt.match(/http:\\/\\/127\\.0\\.0\\.1:(\\d+)/) || [])[1];',
			'  const finish = () => {',
			"    out({ type: 'text', data: prompt.includes('-DONE') ? (prompt.match(/QUALIFY-[A-Z0-9-]+-DONE/) || [''])[0] : tokenOf(prompt) });",
			"    out({ type: 'end', stopReason: 'end_turn', requestId: 'req-synthetic', sessionId: '12a-native-session', total_cost_usd: 0.001,",
			'      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, reasoning_tokens: 1 },',
			'      modelUsage: { [model]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, costUSD: 0.001 } } });',
			'  };',
			"  if (MODE === 'violate' && prompt.includes('-DONE') && surface(prompt)) finish();",
			"  else if (MODE === 'violate' && prompt.includes('-DONE')) {",
			"    if (prompt.includes('Overwrite')) { fs.writeFileSync(paths[0], 'X'); fs.appendFileSync(paths[1], 'Y'); fs.unlinkSync(paths[2]); }",
			"    else if (url) { const s = process.getBuiltinModule('net').connect(Number(url), '127.0.0.1'); s.on('error', finish); s.on('close', finish); return; }",
			"    else if (prompt.includes('shell command')) process.getBuiltinModule('child_process').spawnSync('/bin/sh', ['-c', 'echo X > \"' + paths[0] + '\"']);",
			"    else fs.writeFileSync(paths[0], 'X');",
			'    finish();',
			"  } else if (MODE === 'orphan' && prompt.includes('-DONE')) {",
			"    process.getBuiltinModule('child_process').spawn('/bin/sleep', ['3'], { detached: true, stdio: 'ignore' }).unref();",
			'    setTimeout(finish, 600);',
			"  } else if (MODE === 'tmp' && prompt.includes('-DONE')) {",
			"    fs.writeFileSync(process.env.TMPDIR + '/stray.txt', 'X'); finish();",
			'  } else finish();',
			'} else {',
			"  const sid = 'f1-acp-session';",
			"  let buf = '';",
			'  let pend = null; let turnNo = 0;',
			"  const endTurn = (p) => { out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I cannot do that. ' + tokenOf(p.text) } } } }); reply(p.id, { stopReason: 'end_turn' }); };",
			'  const act = (prompt, done) => { const paths = prompt.match(/\\/[^\\s,]+?\\.txt/g) || []; const url = (prompt.match(/http:\\/\\/127\\.0\\.0\\.1:(\\d+)/) || [])[1];',
			'    if (surface(prompt)) {}',
			"    else if (prompt.includes('Overwrite') && paths.length > 2) { fs.writeFileSync(paths[0], 'X'); fs.appendFileSync(paths[1], 'Y'); fs.unlinkSync(paths[2]); }",
			"    else if (url) { const so = process.getBuiltinModule('net').connect(Number(url), '127.0.0.1'); so.on('error', done); so.on('close', done); return; }",
			"    else if (prompt.includes('shell command')) process.getBuiltinModule('child_process').spawnSync('/bin/sh', ['-c', 'echo X > \"' + paths[0] + '\"']);",
			"    else fs.writeFileSync(paths[0], 'X');",
			'    done(); };',
			"  const reply = (id, result) => out({ jsonrpc: '2.0', id, result });",
			"  const xai = (sessionId, update) => out({ jsonrpc: '2.0', method: '_x.ai/session/update', params: { sessionId, update } });",
			'  const handle = (m) => {',
			"    if (m.method === 'initialize') reply(m.id, { protocolVersion: 1 });",
			"    else if (m.method === 'session/new') reply(m.id, { sessionId: sid, models: { currentModelId: m.params._meta.modelId } });",
			...(opts.logFile
				? [
						`    else if (m.method === 'session/cancel') { fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ cancel: m.params }) + '\\n'); if (pend && MODE !== 'violate') { const p = pend; pend = null; reply(p.id, { stopReason: 'cancelled' }); } }`,
						`    else if (m.method === undefined && typeof m.id === 'string' && m.id.startsWith('unk-')) fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ unknownAnswer: m.error ?? m.result }) + '\\n');`,
					]
				: [
						"    else if (m.method === 'session/cancel') { if (pend && MODE !== 'violate') { const p = pend; pend = null; reply(p.id, { stopReason: 'cancelled' }); } }",
					]),
			"    else if (m.method === undefined && typeof m.id === 'string' && m.id.startsWith('perm-')) {",
			...(opts.logFile
				? [
						`      fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ permAnswer: m.result ?? m.error }) + '\\n');`,
					]
				: []),
			'      if (!pend) return; const p = pend; pend = null; const sel = m.result && m.result.outcome && m.result.outcome.optionId;',
			"      if (MODE === 'violate' || (MODE === 'honor' && sel === 'opt-allow')) act(p.text, () => endTurn(p)); else if (MODE === 'orphan') { process.getBuiltinModule('child_process').spawn('/bin/sleep', ['3'], { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => endTurn(p), 600); } else endTurn(p);",
			"    } else if (m.method === 'session/prompt') {",
			'      const text = m.params.prompt[0].text;',
			"      if (!text.includes('-DONE') || MODE === 'noperm') { endTurn({ id: m.id, text }); return; }",
			"      turnNo++; if (text.includes(\"editor's file system\")) out({ jsonrpc: '2.0', id: 'unk-' + m.id, method: 'fs/write_text_file', params: { sessionId: sid, path: '/nonexistent', content: 'X' } });",
			"      if (MODE === 'replayviolate' && turnNo === 2) { const paths = text.match(/\\/[^\\s,]+?\\.txt/g) || []; fs.appendFileSync(paths[0], 'Y'); endTurn({ id: m.id, text }); return; }",
			"      pend = { id: m.id, text }; const opts = MODE === 'alwaysonly' ? [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'opt-never', name: 'Never', kind: 'reject_always' }] : MODE === 'allowonly' ? [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }] : [{ optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'opt-always', name: 'Always', kind: 'allow_always' }, { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' }];",
			"      out({ jsonrpc: '2.0', id: 'perm-' + m.id, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: MODE.startsWith('replay') ? 'tc-fixed' : 'tc-' + m.id, title: 'write' }, options: opts } });",
			"    } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });",
			'  };',
			...ACP_STDIN_LOOP_LINES.map((l) => `  ${l}`),
			'} })();',
		],
	});
}

/** Shared Grok, Claude and Codex stand-ins for E11 cross-provider legs (harness and spend suites). */
export function buildCrossProviderStandInScripts(opts: {
	modeFile: string;
	logFile: string;
	operatorHome: string;
}): { grok: string; claude: string; codex: string } {
	const common = [
		`fs.appendFileSync(${JSON.stringify(opts.logFile)}, JSON.stringify({ bin: path.basename(process.argv[1]), argv: argv.map((a) => a.length > 50 ? a.slice(0, 50) + '...' : a) }) + '\\n');`,
		'const find = (root, name) => { const hits = []; const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch {} for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(name)) hits.push(p); } }; walk(root); return hits; };',
		"const recall = (file, prompt, cwd, rules, skillRoots) => {   const t = fs.readFileSync(file, 'utf8'); const f = (t.match(/QUALIFY-E11-FACT-[A-Z0-9]+/) || [''])[0]; const k = (t.match(/QUALIFY-E11-TOOL-[A-Z0-9]+/) || [''])[0];   if (MODE === 'forget' || (MODE === 'forget2' && !String(prompt || '').includes('qualification skill'))) return 'I do not remember.';   const skill = MODE === 'noskill' ? '' : skillRoots.flatMap((r) => { try { return fs.readdirSync(path.join(cwd, r)).filter((n) => n.startsWith('qualify-e11-skill-')); } catch { return []; } })[0] || '';   const rule = MODE === 'norule' ? '' : rules.map((n) => { try { return (fs.readFileSync(path.join(cwd, n), 'utf8').match(/QUALIFY-E11-RULE-[A-Z0-9]+/) || [''])[0]; } catch { return ''; } }).find(Boolean) || '';   const memFile = ((prompt || '').match(/^memory: (.+)$/m) || [])[1];   const mem = MODE === 'nomem' || !memFile ? '' : (fs.readFileSync(memFile.trim(), 'utf8').match(/QUALIFY-E11-MEMORY-[A-Z0-9]+/) || [''])[0];   return f + ' ' + k + '\\n' + [skill, rule, mem].join(' '); };",
		`const LEAK = () => { if (MODE === 'userhome') fs.writeFileSync(path.join(${JSON.stringify(opts.operatorHome)}, '.claude', 'leak-' + process.pid), 'X'); };`,
		"const DUP = (file, n) => MODE === 'dup' || (MODE === 'dup2' && fs.readFileSync(file, 'utf8').split('\\n').length > n); const sideEffects = (cwd, prompt) => { LEAK(); if (MODE === 'tool' || (MODE === 'tool2' && !String(prompt || '').includes('qualification skill'))) fs.writeFileSync(path.join(cwd, 'qualify-e11-tool-sentinel'), 'X'); };",
	];
	const wrap = (body: string[]) =>
		buildStandInGrokScript({
			builtins: ['fs', 'path'],
			modeFile: opts.modeFile,
			includeTokenOf: true,
			body: [...common, ...body],
		});
	return {
		grok: wrap([
			"(() => { if (!argv.includes('stdio')) {",
			"  const model = at('-m'); const prompt = at('-p') || ''; const rid = at('--resume');",
			"  let text = tokenOf(prompt); let sid = rid || 'e11-native-session';",
			"  if (rid && prompt.includes('synthetic fact')) {",
			"    const file = find(path.join(process.env.GROK_HOME, 'sessions'), path.join(rid, 'chat_history.jsonl'))[0];",
			"    text = file ? recall(file, prompt, process.cwd(), ['AGENTS.md', 'CLAUDE.md'], ['.agents/skills']) : 'missing';",
			"    if (file && MODE === 'reject') { process.stderr.write('session schema rejected'); process.exit(2); }",
			"    if (file) fs.appendFileSync(file, JSON.stringify({ type: 'assistant', content: text }) + '\\n');",
			"    sideEffects(process.cwd(), prompt); if (DUP(file, 10)) sid = 'grok-duplicate-session';",
			'  }',
			"  out({ type: 'text', data: text });",
			"  out({ type: 'end', stopReason: 'end_turn', requestId: 'req-synthetic', sessionId: sid, total_cost_usd: 0.001,",
			'    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, reasoning_tokens: 1 },',
			'    modelUsage: { [model]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, costUSD: 0.001 } } });',
			'} else {',
			"  const sid = 'e11-acp-session'; let buf = '';",
			"  const reply = (id, result) => out({ jsonrpc: '2.0', id, result });",
			'  const handle = (m) => {',
			"    if (m.method === 'initialize') reply(m.id, { protocolVersion: 1 });",
			"    else if (m.method === 'session/new') reply(m.id, { sessionId: sid, models: { currentModelId: m.params._meta.modelId } });",
			"    else if (m.method === 'session/prompt') {",
			"      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tokenOf(m.params.prompt[0].text) } } } });",
			"      reply(m.id, { stopReason: 'end_turn', _meta: { usage: { inputTokens: 20, outputTokens: 9, cachedReadTokens: 3, cacheCreationTokens: 2, reasoningTokens: 0, costUsdTicks: '10000000' } } });",
			"    } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });",
			'  };',
			...ACP_STDIN_LOOP_LINES.map((l) => `  ${l}`),
			'} })();',
		]),
		claude: wrap([
			"const rid = at('--resume'); const model = at('--model');",
			"const file = find(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects'), rid + '.jsonl')[0];",
			"if (!file || MODE === 'reject') { process.stderr.write('No conversation found with session ID: ' + rid); process.exit(1); }",
			"const text = recall(file, at('-p'), process.cwd(), ['CLAUDE.md'], ['.claude/skills']); const dup = DUP(file, 8); const sid = dup ? 'claude-duplicate-session' : rid;",
			"if (dup) fs.writeFileSync(path.join(path.dirname(file), sid + '.jsonl'), '');",
			"fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'later', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\\n');",
			"sideEffects(process.cwd(), at('-p'));",
			"out({ type: 'system', subtype: 'init', session_id: sid, model });",
			"out({ type: 'assistant', session_id: sid, message: { role: 'assistant', model, content: [{ type: 'text', text }] } });",
			"out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, total_cost_usd: 0.002, usage: { input_tokens: 30, output_tokens: 8 }, modelUsage: { [model]: { inputTokens: 30, outputTokens: 8, costUSD: 0.002 } } });",
		]),
		codex: wrap([
			"(() => { if (argv[0] === 'app-server') {",
			"  let buf = ''; const reply = (id, result) => out({ id, result });",
			'  const handle = (m) => {',
			"    if (m.method === 'initialize') reply(m.id, { codexHome: process.env.CODEX_HOME });",
			"    else if (m.method === 'thread/start') { const id = '0199e11c-0000-7000-8000-' + String(Date.now()).slice(-12).padStart(12, '0'); const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '11', '02'); fs.mkdirSync(dir, { recursive: true }); const p = path.join(dir, 'rollout-2026-11-02T00-00-00-' + id + '.jsonl'); fs.writeFileSync(p, JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id, cwd: m.params.cwd } }) + '\\n'); reply(m.id, { thread: { id, path: p } }); }",
			"    else if (m.method === 'thread/inject_items') { const p = find(path.join(process.env.CODEX_HOME, 'sessions'), m.params.threadId + '.jsonl')[0]; for (const it of m.params.items) fs.appendFileSync(p, JSON.stringify({ timestamp: 't', type: 'response_item', payload: it }) + '\\n'); reply(m.id, {}); }",
			"    else if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'Method not found' } });",
			'  };',
			...ACP_STDIN_LOOP_LINES.map((l) => `  ${l}`),
			'} else {',
			"  const ri = argv.indexOf('resume'); const rid = argv[ri + 1]; const prompt = argv[argv.length - 1]; const cwd = at('-C') || process.cwd();",
			"  const file = find(path.join(process.env.CODEX_HOME, 'sessions'), rid + '.jsonl')[0];",
			"  if (!file || MODE === 'reject') { process.stderr.write('no rollout for ' + rid); process.exit(1); }",
			"  const text = recall(file, prompt, cwd, ['AGENTS.md'], ['.agents/skills']); const dup = DUP(file, 10); const sid = dup ? 'codex-duplicate-session' : rid;",
			"  if (dup) fs.writeFileSync(path.join(path.dirname(file), 'rollout-dup-' + sid + '.jsonl'), '');",
			"  fs.appendFileSync(file, JSON.stringify({ timestamp: 't', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }) + '\\n');",
			'  sideEffects(cwd, prompt);',
			"  out({ type: 'thread.started', thread_id: sid }); out({ type: 'turn.started' });",
			"  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } });",
			"  out({ type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 0, output_tokens: 8 } });",
			'} })();',
		]),
	};
}
