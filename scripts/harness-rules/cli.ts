/**
 * Harness Rules publisher. Bundled and run by `scripts/harness-rules/run.mjs`;
 * every check below is the app's own code (src/shared/harness-rules/), so a
 * pack this tool signs is a pack the app accepts. Contract:
 * docs/agent-guides/HARNESS-RULES.md.
 *
 * The private key never leaves the macOS login Keychain except into this
 * process's memory: keygen writes it through `security -i` on stdin (never
 * argv), sign reads it back with `security find-generic-password -w` into a
 * variable. Nothing here prints, logs or writes it.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign as signBytes,
	type KeyObject,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import semver from 'semver';
import {
	BUILT_IN_HARNESS_RULE_WIRES,
	HARNESS_RULES_HARNESS,
	HARNESS_RULES_PUBLIC_KEYS,
	HARNESS_RULES_SCHEMA,
	HARNESS_RULES_SIG_URL,
	HARNESS_RULES_URL,
	parseHarnessRule,
	verifyHarnessRulesPack,
	type HarnessRuleWire,
	type HarnessRulesPackWire,
} from '../../src/shared/harness-rules';
import { canaryTurnArgs, interpretCanaryOutput } from '../../src/shared/claudeTuiCanary';

const KEYCHAIN_SERVICE = 'maestro-harness-rules';
const DEFAULT_KEY_ID = 'k1';
const DEFAULT_TTL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const PUBLISH_SCRIPT = path.join(
	os.homedir(),
	'Projects/RunMaestro.ai/scripts/publish-harness-rules.sh'
);
const CLAUDE_VERSIONS_DIR = path.join(os.homedir(), '.local/share/claude/versions');
const CLAUDE_NPM_PACKAGE = '@anthropic-ai/claude-code';
/** maestro-p-suite cases that drive Claude's startup dialogs. */
const DEFAULT_SUITE_CASES = 'T16,T17';
const CANARY_TIMEOUT_MS = 3 * 60 * 1000;

interface Options {
	repoRoot: string;
	outDir: string;
	keyId: string;
	days: number;
	source: string;
	serial?: number;
	claudeBin?: string;
	configDir?: string;
	suiteCases: string;
	noInstall: boolean;
}

class UsageError extends Error {}

function fail(message: string): never {
	throw new Error(message);
}

function parseOptions(repoRoot: string, argv: string[]): Options {
	const opts: Options = {
		repoRoot,
		outDir:
			process.env.HARNESS_RULES_OUT ??
			path.join(os.homedir(), '.local/share/maestro-harness-rules', HARNESS_RULES_HARNESS),
		keyId: DEFAULT_KEY_ID,
		days: DEFAULT_TTL_DAYS,
		source: path.join(repoRoot, 'scripts/harness-rules/rules.source.json'),
		suiteCases: DEFAULT_SUITE_CASES,
		noInstall: false,
	};
	const value = (i: number): string => {
		const v = argv[i + 1];
		if (v === undefined) throw new UsageError(`${argv[i]} needs a value`);
		return v;
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--out') opts.outDir = path.resolve(value(i++));
		else if (a === '--key-id') opts.keyId = value(i++);
		else if (a === '--days') opts.days = Number(value(i++));
		else if (a === '--source') opts.source = path.resolve(value(i++));
		else if (a === '--serial') opts.serial = Number(value(i++));
		else if (a === '--claude-bin') opts.claudeBin = path.resolve(value(i++));
		else if (a === '--config-dir') opts.configDir = path.resolve(value(i++));
		else if (a === '--suite-cases') opts.suiteCases = value(i++);
		else if (a === '--no-install') opts.noInstall = true;
		else throw new UsageError(`unknown option ${a}`);
	}
	if (!/^k[0-9]+$/.test(opts.keyId)) throw new UsageError(`bad key id ${opts.keyId}`);
	if (!(opts.days > 0 && opts.days <= 60)) throw new UsageError('--days must be 1-60');
	if (opts.serial !== undefined && !(Number.isInteger(opts.serial) && opts.serial >= 1))
		throw new UsageError('--serial must be a positive integer');
	return opts;
}

const packPath = (o: Options) => path.join(o.outDir, 'rules.json');
const sigPath = (o: Options) => path.join(o.outDir, 'rules.json.sig');
const statePath = (o: Options) => path.join(o.outDir, 'publisher-state.json');

function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
}

function writeFile(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content, { mode: 0o644 });
	fs.renameSync(tmp, file);
}

function print(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// ── Keychain ────────────────────────────────────────────────────────────────

function keychainHas(keyId: string): boolean {
	return (
		spawnSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', keyId], {
			stdio: 'ignore',
		}).status === 0
	);
}

/** The private key from the Keychain. Held in memory only. */
function keychainPrivateKey(keyId: string): KeyObject {
	const r = spawnSync(
		'security',
		['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', keyId, '-w'],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
	);
	if (r.status !== 0)
		fail(`no Keychain item service=${KEYCHAIN_SERVICE} account=${keyId} (run keygen)`);
	return createPrivateKey({
		key: Buffer.from(r.stdout.trim(), 'base64'),
		format: 'der',
		type: 'pkcs8',
	});
}

function publicX(key: KeyObject): string {
	const pub = key.type === 'public' ? key : createPublicKey(key);
	const jwk = pub.export({ format: 'jwk' }) as { x?: string };
	if (!jwk.x) fail('could not derive the public key');
	return jwk.x;
}

function keygen(o: Options): void {
	if (keychainHas(o.keyId))
		fail(
			`Keychain already holds ${KEYCHAIN_SERVICE}/${o.keyId}; refusing to replace a signing key. Rotate to the next slot instead.`
		);
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	const secret = (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64');
	// `security -i` reads the command from stdin, so the key is never on argv
	// (visible to `ps`). Its output is discarded: it is never echoed back.
	const r = spawnSync('security', ['-i'], {
		input: `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${o.keyId} -l "Maestro Harness Rules signing key ${o.keyId}" -w ${secret}\n`,
		stdio: ['pipe', 'ignore', 'ignore'],
	});
	if (r.status !== 0 || !keychainHas(o.keyId)) fail('storing the key in the Keychain failed');
	const x = publicX(publicKey);
	if (publicX(keychainPrivateKey(o.keyId)) !== x) fail('Keychain read-back does not match');
	print({ keyId: o.keyId, publicKeyX: x, keychain: `${KEYCHAIN_SERVICE}/${o.keyId}` });
}

/** The public key of the Keychain key `keyId`, for the app's compiled slot. */
function pubkey(o: Options): void {
	print({ keyId: o.keyId, publicKeyX: publicX(keychainPrivateKey(o.keyId)) });
}

// ── build / sign / verify ───────────────────────────────────────────────────

interface RulesSource {
	/** `id` may be left out on a `from` entry: it then takes the built-in's id. */
	rules: Array<Omit<HarnessRuleWire, 'id'> & { id?: string; from?: string }>;
}

/**
 * The pack's rules from the source file. An entry with `from: "<built-in id>"`
 * starts from that built-in rule, takes the entry's fields over it, and
 * replaces it (the usual fix: a built-in whose wording Claude changed, scoped
 * by a `claude` range). Any other entry is a new rule. Built-ins themselves
 * are not republished: every build already ships them.
 */
function sourceRules(o: Options): HarnessRuleWire[] {
	const source = readJson<RulesSource>(o.source) ?? fail(`no rules source at ${o.source}`);
	if (!Array.isArray(source.rules)) fail(`${o.source} has no "rules" array`);
	const builtIns = new Map(BUILT_IN_HARNESS_RULE_WIRES.map((r) => [r.id, r]));
	const ids = new Set<string>();
	return source.rules.map((entry) => {
		const { from, ...fields } = entry;
		let wire: HarnessRuleWire;
		if (from !== undefined) {
			const base = builtIns.get(from) ?? fail(`rule ${entry.id}: no built-in ${from}`);
			const { note: _note, ...baseFields } = base;
			wire = { ...baseFields, ...fields, id: fields.id ?? from, replaces: from };
		} else {
			if (fields.id === undefined) fail('a rule without "from" needs an "id"');
			wire = fields as HarnessRuleWire;
		}
		// A built-in's id is taken, except by the rule that replaces it (the
		// contract's own example reuses it: `"id": "account-switch",
		// "replaces": "account-switch"`).
		if (builtIns.has(wire.id) && wire.replaces !== wire.id)
			fail(`rule id ${wire.id} is a built-in id; replace it or pick another id`);
		if (ids.has(wire.id)) fail(`duplicate rule id ${wire.id}`);
		ids.add(wire.id);
		if (wire.replaces !== undefined && !builtIns.has(wire.replaces))
			fail(`rule ${wire.id} replaces unknown built-in ${wire.replaces}`);
		const parsed = parseHarnessRule(wire, 'pack');
		if ('skip' in parsed) fail(`rule ${wire.id}: ${parsed.skip.reason}`);
		return wire;
	});
}

async function liveSerial(): Promise<number | null> {
	const res = await fetch(HARNESS_RULES_URL, { signal: AbortSignal.timeout(20_000) });
	if (res.status === 404) return null;
	if (!res.ok) fail(`${HARNESS_RULES_URL} returned ${res.status}`);
	const pack = (await res.json()) as { serial?: unknown };
	return typeof pack.serial === 'number' ? pack.serial : null;
}

async function build(o: Options): Promise<void> {
	const rules = sourceRules(o);
	const state = readJson<{ lastSerial?: number }>(statePath(o)) ?? {};
	let serial = o.serial;
	if (serial === undefined) {
		const live = await liveSerial().catch((err: Error) =>
			fail(`could not read the live serial (${err.message}); pass --serial`)
		);
		serial = Math.max(state.lastSerial ?? 0, live ?? 0) + 1;
	}
	const now = Date.now();
	const pack: HarnessRulesPackWire = {
		schema: HARNESS_RULES_SCHEMA,
		harness: HARNESS_RULES_HARNESS,
		serial,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + o.days * DAY_MS).toISOString(),
		keyId: o.keyId,
		rules,
	};
	writeFile(packPath(o), `${JSON.stringify(pack, null, '\t')}\n`);
	fs.rmSync(sigPath(o), { force: true });
	writeFile(statePath(o), `${JSON.stringify({ ...state, lastSerial: serial }, null, '\t')}\n`);
	print({ built: packPath(o), serial, expiresAt: pack.expiresAt, rules: rules.map((r) => r.id) });
}

function sign(o: Options): void {
	const raw = fs.readFileSync(packPath(o), 'utf8');
	const keyId = (JSON.parse(raw) as { keyId?: string }).keyId ?? fail('pack has no keyId');
	const key = keychainPrivateKey(keyId);
	const compiled = HARNESS_RULES_PUBLIC_KEYS[keyId];
	if (!compiled) fail(`the app has no public key in slot ${keyId}`);
	if (publicX(key) !== compiled)
		fail(`the Keychain key ${keyId} does not match the app's compiled public key ${keyId}`);
	const sig = signBytes(null, Buffer.from(raw, 'utf8'), key).toString('base64');
	writeFile(sigPath(o), `${sig}\n`);
	verify(o);
}

/** Verify with the app's verifier and compiled keys; throws on a bad pack. */
function verify(o: Options, files?: { pack: string; sig: string }): void {
	const raw = fs.readFileSync(files?.pack ?? packPath(o), 'utf8');
	const sig = fs.readFileSync(files?.sig ?? sigPath(o), 'utf8').trim();
	const verdict = verifyHarnessRulesPack(raw, sig, { now: Date.now() });
	if (!verdict.ok) fail(`pack rejected: ${verdict.reason}`);
	const { pack } = verdict;
	if (pack.skipped.length > 0)
		fail(`this build skips rules: ${pack.skipped.map((s) => `${s.id} (${s.reason})`).join(', ')}`);
	print({
		verified: files?.pack ?? packPath(o),
		serial: pack.serial,
		keyId: pack.keyId,
		issuedAt: pack.issuedAt,
		expiresAt: pack.expiresAt,
		rules: pack.rules.map((r) => r.id),
	});
}

function publish(o: Options): void {
	verify(o);
	if (!fs.existsSync(PUBLISH_SCRIPT))
		fail(`no publisher at ${PUBLISH_SCRIPT}; the signed pack is at ${packPath(o)}`);
	const r = spawnSync(
		PUBLISH_SCRIPT,
		[HARNESS_RULES_HARNESS, String(HARNESS_RULES_SCHEMA), packPath(o), sigPath(o)],
		{ stdio: 'inherit' }
	);
	if (r.status !== 0) fail(`publish failed (exit ${r.status})`);
}

/**
 * Re-sign the LIVE pack with a fresh issuedAt and expiry. Same serial and
 * rules: an app accepts an equal serial, so this only moves the dead-man
 * switch. Publish afterwards.
 */
async function refresh(o: Options): Promise<void> {
	const res = await fetch(HARNESS_RULES_URL, { signal: AbortSignal.timeout(20_000) });
	if (!res.ok) fail(`${HARNESS_RULES_URL} returned ${res.status}`);
	const raw = await res.text();
	const sigRes = await fetch(HARNESS_RULES_SIG_URL, { signal: AbortSignal.timeout(20_000) });
	if (!sigRes.ok) fail(`${HARNESS_RULES_SIG_URL} returned ${sigRes.status}`);
	// Refresh only what the app would accept today (expiry aside: a lapsed pack
	// is exactly what refresh revives).
	const live = JSON.parse(raw) as HarnessRulesPackWire;
	const verdict = verifyHarnessRulesPack(raw, (await sigRes.text()).trim(), {
		now: Date.parse(live.issuedAt),
	});
	if (!verdict.ok) fail(`the live pack does not verify: ${verdict.reason}`);
	const now = Date.now();
	const pack: HarnessRulesPackWire = {
		...live,
		keyId: o.keyId,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + o.days * DAY_MS).toISOString(),
	};
	writeFile(packPath(o), `${JSON.stringify(pack, null, '\t')}\n`);
	sign(o);
}

// ── cycle ───────────────────────────────────────────────────────────────────

function installedClaudeVersions(): string[] {
	if (!fs.existsSync(CLAUDE_VERSIONS_DIR)) return [];
	return fs
		.readdirSync(CLAUDE_VERSIONS_DIR)
		.filter((v) => semver.valid(v))
		.sort(semver.compare);
}

function npmLatestClaude(): string {
	const out = execFileSync('npm', ['view', CLAUDE_NPM_PACKAGE, 'version'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'ignore'],
	}).trim();
	return semver.valid(out) ?? fail(`npm returned no version for ${CLAUDE_NPM_PACKAGE}`);
}

/**
 * Put `version`'s native binary in the versions folder beside the others.
 * `~/.local/bin/claude` is left alone: the daily harness-update job owns the
 * active version.
 */
function installClaudeSideBySide(version: string): string {
	const target = path.join(CLAUDE_VERSIONS_DIR, version);
	if (fs.existsSync(target)) return target;
	const platformPkg = `${CLAUDE_NPM_PACKAGE}-${process.platform}-${process.arch}@${version}`;
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-claude-'));
	try {
		const tgz = execFileSync('npm', ['pack', platformPkg, '--silent'], {
			cwd: tmp,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		})
			.trim()
			.split('\n')
			.pop()!;
		execFileSync('tar', ['-xzf', tgz], { cwd: tmp, stdio: 'ignore' });
		const pkgDir = path.join(tmp, 'package');
		const files = fs
			.readdirSync(pkgDir)
			.map((name) => path.join(pkgDir, name))
			.filter((p) => fs.statSync(p).isFile());
		const bin =
			files.find((p) => path.basename(p) === 'claude') ??
			files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0] ??
			fail(`${platformPkg} has no binary`);
		const staged = `${target}.partial`;
		fs.copyFileSync(bin, staged);
		fs.chmodSync(staged, 0o755);
		const reported = execFileSync(staged, ['--version'], { encoding: 'utf8' });
		if (!reported.includes(version)) fail(`${platformPkg} reports ${reported.trim()}`);
		fs.renameSync(staged, target);
		return target;
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

function electronNode(repoRoot: string): string {
	// node-pty in this checkout is built for Electron's ABI: run maestro-p the
	// way the packaged app does, Electron in Node mode.
	return execFileSync(process.execPath, ['-p', "require('electron')"], {
		cwd: repoRoot,
		encoding: 'utf8',
	}).trim();
}

interface CanaryVerdict {
	ok: boolean;
	error?: string;
	exitCode: number | null;
	harnessRulesSerial?: number | null;
	screenPath?: string;
}

function runCanary(
	o: Options,
	claudeBin: string,
	maestroP: string,
	version: string
): CanaryVerdict {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-canary-'));
	const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-canary-extra-'));
	const env: NodeJS.ProcessEnv = {
		...process.env,
		ELECTRON_RUN_AS_NODE: '1',
		MAESTRO_CLAUDE_BIN: claudeBin,
		BROWSER: '/usr/bin/true',
	};
	if (o.configDir) env.CLAUDE_CONFIG_DIR = o.configDir;
	// Exercise the signed pack in the out folder when there is one.
	if (fs.existsSync(packPath(o)) && fs.existsSync(sigPath(o)))
		env.MAESTRO_HARNESS_RULES_FILE = packPath(o);
	try {
		const r = spawnSync(electronNode(o.repoRoot), [maestroP, ...canaryTurnArgs(extra)], {
			cwd,
			env,
			encoding: 'utf8',
			timeout: CANARY_TIMEOUT_MS,
			maxBuffer: 8 * 1024 * 1024,
		});
		const verdict: CanaryVerdict = interpretCanaryOutput(r.stdout ?? '', r.status);
		const screen = (verdict as { screen?: string }).screen;
		delete (verdict as { screen?: string }).screen;
		if (!verdict.ok && screen) {
			const file = path.join(
				o.outDir,
				'screens',
				`claude-${version}-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`
			);
			writeFile(file, screen);
			verdict.screenPath = file;
		}
		return verdict;
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
		fs.rmSync(extra, { recursive: true, force: true });
	}
}

interface SuiteVerdict {
	ok: boolean;
	exitCode: number | null;
	ran: string[];
	failed: string[];
}

function runDialogSuite(o: Options, claudeBin: string): SuiteVerdict {
	const args = [
		path.join(o.repoRoot, 'scripts/maestro-p-suite.mjs'),
		'--local',
		'--json',
		'--claude-bin',
		claudeBin,
		'--only',
		o.suiteCases,
	];
	if (o.configDir) args.push('--config-dir', o.configDir);
	const r = spawnSync(process.execPath, args, {
		cwd: o.repoRoot,
		encoding: 'utf8',
		maxBuffer: 8 * 1024 * 1024,
	});
	let ran: string[] = [];
	let failed: string[] = [];
	try {
		const out = JSON.parse(r.stdout) as { verdicts: Array<{ case: string; ok: boolean }> };
		ran = out.verdicts.map((v) => v.case);
		failed = out.verdicts.filter((v) => !v.ok).map((v) => v.case);
	} catch {
		failed = ['(no suite output)'];
	}
	// A run that executed no case proves nothing.
	const ok = r.status === 0 && ran.length > 0 && failed.length === 0;
	return { ok, exitCode: r.status, ran, failed };
}

function cycle(o: Options): number {
	const installed = installedClaudeVersions();
	const newestInstalled = installed.at(-1) ?? null;
	let npmLatest: string | null = null;
	let installedNow = false;
	let claudeBin = o.claudeBin;
	let version: string | null = null;
	if (!claudeBin) {
		npmLatest = npmLatestClaude();
		version =
			newestInstalled && semver.gte(newestInstalled, npmLatest) ? newestInstalled : npmLatest;
		if (version === npmLatest && version !== newestInstalled) {
			if (o.noInstall)
				fail(`Claude Code ${npmLatest} is newer than ${newestInstalled}; --no-install`);
			claudeBin = installClaudeSideBySide(npmLatest);
			installedNow = true;
		} else {
			claudeBin = path.join(CLAUDE_VERSIONS_DIR, version);
		}
	}
	if (!version) {
		version =
			semver.coerce(execFileSync(claudeBin, ['--version'], { encoding: 'utf8' }))?.version ??
			'unknown';
	}
	execFileSync(process.execPath, [path.join(o.repoRoot, 'scripts/build-maestro-p.mjs')], {
		cwd: o.repoRoot,
		stdio: 'ignore',
	});
	const maestroP = path.join(o.repoRoot, 'dist/cli/maestro-p.js');
	const canary = runCanary(o, claudeBin, maestroP, version);
	const suite = runDialogSuite(o, claudeBin);
	const pass = canary.ok && suite.ok;
	print({
		verdict: pass ? 'pass' : 'fail',
		claudeVersion: version,
		claudeBin,
		newestInstalled,
		npmLatest,
		installed: installedNow,
		canary,
		suite,
		...(canary.screenPath ? { screenPath: canary.screenPath } : {}),
	});
	return pass ? 0 : 1;
}

// ── entry ───────────────────────────────────────────────────────────────────

const USAGE = `usage: harness-rules <command> [options]

  keygen   [--key-id k1]              new Ed25519 key into the login Keychain; prints the public key
  pubkey   [--key-id k1]              the public key of a Keychain key (for the app's slot)
  build    [--source f] [--days 14] [--serial n] [--key-id k1]
                                      rules.json from the built-ins + rules source, next serial
  sign                                sign rules.json with the Keychain key (then verifies)
  verify   [rules.json rules.json.sig]
                                      check a pack exactly as the app does
  publish                             verify, then upload with RunMaestro.ai's publisher
  refresh  [--days 14]                re-sign the live pack with a new expiry (then publish)
  cycle    [--claude-bin p] [--config-dir d] [--suite-cases T16,T17] [--no-install]
                                      newest Claude Code vs the TUI canary + maestro-p dialog
                                      cases; prints a JSON verdict, exit 0 pass / 1 fail

  --out <dir>   pack folder (default ~/.local/share/maestro-harness-rules/claude-code)`;

export async function main(repoRoot: string, argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	try {
		if (command === 'verify' && rest.length >= 2 && !rest[0].startsWith('--')) {
			verify(parseOptions(repoRoot, rest.slice(2)), {
				pack: path.resolve(rest[0]),
				sig: path.resolve(rest[1]),
			});
			return 0;
		}
		const o = parseOptions(repoRoot, rest);
		switch (command) {
			case 'keygen':
				keygen(o);
				return 0;
			case 'pubkey':
				pubkey(o);
				return 0;
			case 'build':
				await build(o);
				return 0;
			case 'sign':
				sign(o);
				return 0;
			case 'verify':
				verify(o);
				return 0;
			case 'publish':
				publish(o);
				return 0;
			case 'refresh':
				await refresh(o);
				return 0;
			case 'cycle':
				return cycle(o);
			default:
				process.stderr.write(`${USAGE}\n`);
				return 2;
		}
	} catch (err) {
		process.stderr.write(`harness-rules: ${(err as Error).message}\n`);
		return err instanceof UsageError ? 2 : 1;
	}
}
