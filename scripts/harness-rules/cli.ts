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

import { execFile, execFileSync, spawnSync } from 'node:child_process';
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
import {
	canaryResultEnvelope,
	canaryTurnArgs,
	interpretCanaryOutput,
} from '../../src/shared/claudeTuiCanary';
import { resolveHarnessRules, type HarnessDialogRule } from '../../src/shared/harness-rules';
import { encodeClaudeProjectPath } from '../../src/shared/pathUtils';
import { resolveUserDataDir } from '../../src/shared/userDataDir';
import { resolveSyncDir } from '../../src/shared/syncPath';
import {
	readSessionsStoreFile,
	SessionsStoreCorruptError,
} from '../../src/main/stores/sessions-store-file';
import { carryProviderSession } from '../../src/main/agents/provider-account-switch';
import { readClaudeAccountIdentity } from '../../src/main/agents/claude-account-identity';
import { claudeKeychainServices } from '../../src/main/agents/claude-oauth';
import {
	DIALOG_FOOTER_ROW_REGEX,
	readDialogSelection,
	readDialogShape,
} from '../../src/maestro-p/dialog-shape';
import {
	describeBlockingDialog,
	editorIsAcceptingInput,
} from '../../src/maestro-p/steering-screen';
import { gateDialogRows, postRowAlert, type GatedRows, type RowHolder } from './row-gate';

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
const DEFAULT_SUITE_CASES = 'T16,T17,T25';
const CANARY_TIMEOUT_MS = 3 * 60 * 1000;
const AUTH_STATUS_TIMEOUT_MS = 30 * 1000;
/** The account the resume checks start from when neither --config-dir nor CLAUDE_CONFIG_DIR names one. */
const DEFAULT_PRIMARY_CONFIG_DIR = path.join(os.homedir(), '.claude-gmail');
/** maestro-p failure codes whose `last_screen` the replay reads. */
const TUI_FAILURE_ERRORS = new Set(['tui_exited', 'ready_timeout', 'startup_dialog_blocked']);
/** How far back the first replay looks, before any cycle has recorded where it stopped. */
const REPLAY_FIRST_LOOKBACK_MS = 7 * DAY_MS;
/** The agent a stalled step 0 is reported to. */
const MAESTRO_AGENT_ID = 'b9bc0d08-5be2-4fdf-93cd-5618a8d53b35';
/** A stall, or withheld dialog rows, still standing after this long is reported again. */
const STALL_RENOTIFY_MS = 12 * 60 * 60 * 1000;
const MAESTRO_CLI_APP_BUNDLE = '/Applications/Maestro.app/Contents/Resources/maestro-cli.js';

export interface Options {
	repoRoot: string;
	outDir: string;
	keyId: string;
	days: number;
	source: string;
	serial?: number;
	claudeBin?: string;
	configDir?: string;
	secondConfigDir?: string;
	dataDir?: string;
	replaySince?: number;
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
		else if (a === '--second-config-dir') opts.secondConfigDir = path.resolve(value(i++));
		else if (a === '--data-dir') opts.dataDir = path.resolve(value(i++));
		else if (a === '--replay-since') {
			const raw = value(i++);
			const at = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
			if (!Number.isFinite(at)) throw new UsageError(`--replay-since: not a time: ${raw}`);
			opts.replaySince = at;
		} else if (a === '--suite-cases') opts.suiteCases = value(i++);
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

interface PublisherState {
	lastSerial?: number;
	/** Agent errors at or before this time (ms) were replayed by an earlier cycle. */
	replaySince?: number;
	/** Set while step 0 (preflight) cannot bring the checkout up to date. */
	stall?: { since: number; runs: number; reason: string; notifiedAt?: number };
	/** The last alert for withheld dialog rows: which rows, and when. */
	rowsAlert?: { key: string; notifiedAt: number };
}

function readState(o: Options): PublisherState {
	return readJson<PublisherState>(statePath(o)) ?? {};
}

/** Merge `patch` into the state file; an `undefined` field is removed. */
function updateState(o: Options, patch: Partial<PublisherState>): void {
	const next = { ...readState(o), ...patch };
	writeFile(statePath(o), `${JSON.stringify(next, null, '\t')}\n`);
}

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
	const state = readState(o);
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
	updateState(o, { lastSerial: serial });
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
	/** What the failed turn's screen shows. The screen itself is saved for a person and never named here. */
	screen?: ReplayVerdict;
}

interface TurnSpec {
	/** What the turn checks; names its saved screen. */
	label: 'canary' | 'resume' | 'cross-account-resume';
	/** The CLAUDE_CONFIG_DIR the turn runs as. */
	configDir: string;
	/** Real path: Claude files a conversation under the folder it runs in. */
	cwd: string;
	extraDir: string;
	resumeSessionId?: string;
}

interface TurnVerdict extends CanaryVerdict {
	configDir: string;
	sessionId?: string;
}

/** One maestro-p turn the way Maestro spawns a TUI-mode Claude agent. */
function runTurn(
	o: Options,
	claudeBin: string,
	maestroP: string,
	version: string,
	spec: TurnSpec
): TurnVerdict {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		ELECTRON_RUN_AS_NODE: '1',
		MAESTRO_CLAUDE_BIN: claudeBin,
		BROWSER: '/usr/bin/true',
		CLAUDE_CONFIG_DIR: spec.configDir,
	};
	// Exercise the signed pack in the out folder when there is one.
	if (fs.existsSync(packPath(o)) && fs.existsSync(sigPath(o)))
		env.MAESTRO_HARNESS_RULES_FILE = packPath(o);
	const args = [
		...(spec.resumeSessionId ? ['--resume', spec.resumeSessionId] : []),
		...canaryTurnArgs(spec.extraDir),
	];
	const r = spawnSync(electronNode(o.repoRoot), [maestroP, ...args], {
		cwd: spec.cwd,
		env,
		encoding: 'utf8',
		timeout: CANARY_TIMEOUT_MS,
		maxBuffer: 8 * 1024 * 1024,
	});
	const sessionId = canaryResultEnvelope(r.stdout ?? '')?.session_id;
	const { screen, error, ...verdict } = interpretCanaryOutput(r.stdout ?? '', r.status);
	const result: TurnVerdict = {
		...verdict,
		// maestro-p reports codes; anything else is text from the screen or the model.
		...(error ? { error: /^[a-z0-9_]{1,40}$/.test(error) ? error : 'failed' } : {}),
		configDir: spec.configDir,
		...(typeof sessionId === 'string' ? { sessionId } : {}),
	};
	if (!verdict.ok && screen) {
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const prefix = spec.label === 'canary' ? '' : `${spec.label}-`;
		const file = path.join(o.outDir, 'screens', `${prefix}claude-${version}-${stamp}.txt`);
		writeFile(file, screen);
		result.screen = classifyFailureScreen(screen, rulesInForce(o, version));
	}
	return result;
}

type ResumeVerdict = (TurnVerdict & { skipped?: undefined }) | { ok: false; skipped: string };

interface CrossAccountVerdict {
	ok: boolean;
	/** Why the check did not run; a skip does not fail the cycle. */
	skipped?: string;
	fromConfigDir: string;
	toConfigDir?: string;
	/** What carrying the conversation to the second account did. */
	carried?: string;
	turn?: TurnVerdict;
	/** Config dirs passed over because their account was at its usage limit. */
	limited?: string[];
	/** Config dirs passed over because Claude says their stored login has ended. */
	signedOut?: string[];
}

function realpathOrSelf(dir: string): string {
	try {
		return fs.realpathSync(dir);
	} catch {
		return path.resolve(dir);
	}
}

/** Whether `configDir` holds a Claude login: a Keychain item (looked up, never read) or a credentials file. */
function claudeLoginStored(configDir: string): boolean {
	const [service] = claudeKeychainServices(configDir, os.homedir(), true);
	const inKeychain =
		spawnSync('security', ['find-generic-password', '-s', service], { stdio: 'ignore' }).status ===
		0;
	return inKeychain || fs.existsSync(path.join(configDir, '.credentials.json'));
}

/** What `claude auth status --json` prints for `configDir`; it exits 1 when signed out, so the exit is ignored. */
function claudeAuthStatus(claudeBin: string, configDir: string): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			claudeBin,
			['auth', 'status', '--json'],
			{
				env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
				encoding: 'utf8',
				timeout: AUTH_STATUS_TIMEOUT_MS,
			},
			(_error, stdout) => resolve(stdout ?? '')
		);
	});
}

/**
 * Split config dirs by whether Claude says their login has ended: the Keychain
 * item outlives the login, and a turn under such a dir fails before any dialog.
 * Only an explicit `loggedIn: false` counts. A status that cannot be read keeps
 * the dir, so the turn itself reports what is wrong.
 */
export async function splitSignedOut(
	dirs: string[],
	authStatus: (dir: string) => Promise<string>
): Promise<{ dirs: string[]; signedOut: string[] }> {
	const ended = await Promise.all(
		dirs.map(async (dir) => {
			try {
				return JSON.parse(await authStatus(dir))?.loggedIn === false;
			} catch (error) {
				if (error instanceof SyntaxError) return false;
				throw error;
			}
		})
	);
	return { dirs: dirs.filter((_, i) => !ended[i]), signedOut: dirs.filter((_, i) => ended[i]) };
}

/**
 * The `~/.claude-*` config dirs signed in to a DIFFERENT account than `primary`,
 * which is what makes Claude ask whose conversation a resume continues. Emails
 * stay in memory: only directory names are printed.
 */
async function otherClaudeAccounts(
	primary: string,
	claudeBin: string
): Promise<{ dirs: string[]; signedOut: string[] } | { skip: string; signedOut?: string[] }> {
	const home = os.homedir();
	const primaryReal = realpathOrSelf(primary);
	const primaryIdentity = await readClaudeAccountIdentity(primary);
	if (!primaryIdentity) return { skip: `${primary} is not signed in` };
	const sameAccount = (other: { accountUuid?: string; email?: string }) =>
		primaryIdentity.accountUuid && other.accountUuid
			? primaryIdentity.accountUuid === other.accountUuid
			: primaryIdentity.email === other.email;
	const candidates = fs
		.readdirSync(home, { withFileTypes: true })
		.filter((e) => e.isDirectory() && e.name.startsWith('.claude-'))
		.map((e) => path.join(home, e.name))
		.filter((dir) => realpathOrSelf(dir) !== primaryReal)
		.sort();
	const stored: string[] = [];
	for (const dir of candidates) {
		const identity = await readClaudeAccountIdentity(dir);
		if (!identity || (!identity.email && !identity.accountUuid) || sameAccount(identity)) continue;
		if (claudeLoginStored(dir)) stored.push(dir);
	}
	const { dirs, signedOut } = await splitSignedOut(stored, (dir) =>
		claudeAuthStatus(claudeBin, dir)
	);
	if (dirs.length > 0) return { dirs, signedOut };
	return {
		signedOut,
		skip: `no second signed-in Claude config dir with another account (checked ${candidates.length} ~/.claude-* dirs besides ${primary})`,
	};
}

/**
 * A conversation started under `from` and resumed under another account's
 * config dir, the way an account switch carries it (carryProviderSession):
 * Claude asks whose conversation it is before the input editor appears.
 */
async function runCrossAccountResume(
	o: Options,
	claudeBin: string,
	run: (spec: TurnSpec) => TurnVerdict,
	from: string,
	sessionId: string | undefined,
	cwd: string,
	extraDir: string,
	touched: Set<string>
): Promise<CrossAccountVerdict> {
	const verdict: CrossAccountVerdict = { ok: false, fromConfigDir: from };
	if (!sessionId) return { ...verdict, skipped: 'the canary turn reported no session to resume' };
	const others = o.secondConfigDir
		? { dirs: [o.secondConfigDir], signedOut: [] }
		: await otherClaudeAccounts(from, claudeBin);
	if (others.signedOut?.length) verdict.signedOut = others.signedOut;
	if ('skip' in others) return { ...verdict, ok: true, skipped: others.skip };
	// An account at its usage limit says nothing about the dialogs: try the
	// next one. Only when every account is at its limit does `limit` stand.
	const limited: string[] = [];
	for (const dir of others.dirs) {
		verdict.toConfigDir = dir;
		const carried = await carryProviderSession({
			toolType: 'claude-code',
			sessionId,
			fromAccountKey: from,
			toAccountKey: dir,
			cwd,
		});
		verdict.carried = carried;
		// 'shared': both dirs keep transcripts in one folder (a symlinked
		// projects/), so the conversation is already there to resume.
		if (carried === 'missing') return verdict;
		touched.add(dir);
		verdict.turn = run({
			label: 'cross-account-resume',
			configDir: dir,
			cwd,
			extraDir,
			resumeSessionId: sessionId,
		});
		verdict.ok = verdict.turn.ok;
		if (verdict.turn.error !== 'limit') break;
		limited.push(dir);
	}
	if (limited.length > 0) verdict.limited = limited;
	return verdict;
}

/** Remove the transcripts the cycle's turns left under each account. */
function removeCycleTranscripts(configDirs: Iterable<string>, cwd: string): void {
	const folder = encodeClaudeProjectPath(cwd);
	// Only ever a folder named after the cycle's own temp dir.
	if (!folder.includes('harness-rules-canary-')) return;
	for (const dir of configDirs)
		fs.rmSync(path.join(dir, 'projects', folder), { recursive: true, force: true });
}

// ── replay of real TUI failures ─────────────────────────────────────────────

interface FailureScreen {
	at: number;
	error: string;
	agentId: string;
	tabId: string;
	screen: string;
}

/**
 * The `last_screen` of every Claude TUI failure (tui_exited, ready_timeout,
 * startup_dialog_blocked) recorded in the agents' tab logs after `since`.
 */
function collectFailureScreens(dataDir: string, since: number): FailureScreen[] {
	type Obj = Record<string, unknown>;
	const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
	const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
	const found: FailureScreen[] = [];
	const { sessions } = readSessionsStoreFile(resolveSyncDir(dataDir));
	for (const agent of sessions as unknown as Obj[]) {
		for (const tab of list(agent.aiTabs)) {
			for (const log of list(tab.logs)) {
				const agentError = log.agentError;
				if (!isObj(agentError) || !isObj(agentError.parsedJson)) continue;
				const { error, last_screen: screen } = agentError.parsedJson;
				if (typeof error !== 'string' || !TUI_FAILURE_ERRORS.has(error)) continue;
				if (typeof screen !== 'string' || screen.trim() === '') continue;
				if ((agentError.agentId ?? agent.toolType) !== 'claude-code') continue;
				const at = typeof agentError.timestamp === 'number' ? agentError.timestamp : log.timestamp;
				if (typeof at !== 'number' || at <= since) continue;
				found.push({
					at,
					error,
					agentId: String(agent.id ?? ''),
					tabId: String(tab.id ?? ''),
					screen,
				});
			}
		}
	}
	return found.sort((a, b) => a.at - b.at);
}

const HORIZONTAL_RULE_ROW = /^[\s│]*[▔▁─━═╌┄]{8,}[\s│]*$/;
const OPTION_ROW = /^[\s│]*(?:[›❯]|\d+\.\s)/;
const DIALOG_BLOCK_MAX_ROWS = 16;
const QUOTED_ROW_MAX_CHARS = 160;
const EMAIL = /[^\s@│<>()]+@[^\s@│<>()]+\.[A-Za-z]{2,}/g;

/**
 * The rows of a select dialog drawn at the bottom of `screen`, or null when
 * none is: the input editor is up, there is no dialog footer, or no option row
 * above it. The block runs up to the rule claude draws over a dialog; with no
 * rule in reach it starts at the first option row, so conversation text above
 * a dialog is never taken for part of it.
 */
function selectDialogBlock(screen: string): string[] | null {
	if (editorIsAcceptingInput(screen)) return null;
	const rows = screen.split('\n');
	let footer = rows.length - 1;
	while (footer >= 0 && !DIALOG_FOOTER_ROW_REGEX.test(rows[footer])) footer -= 1;
	if (footer < 0) return null;
	let start = footer;
	while (
		start > 0 &&
		footer - start < DIALOG_BLOCK_MAX_ROWS &&
		!HORIZONTAL_RULE_ROW.test(rows[start - 1])
	)
		start -= 1;
	let block = rows.slice(start, footer + 1);
	const firstOption = block.findIndex((row) => OPTION_ROW.test(row));
	if (firstOption < 0) return null;
	if (start > 0 && !HORIZONTAL_RULE_ROW.test(rows[start - 1])) block = block.slice(firstOption);
	return block;
}

/** Dialog rows as a report may quote them: emails masked, long rows cut. */
function quoteDialogRows(rows: string[]): string[] {
	return rows
		.map((row) => row.replace(EMAIL, '<email>').trimEnd().slice(0, QUOTED_ROW_MAX_CHARS))
		.filter((row, i, all) => row !== '' || (i > 0 && all[i - 1] !== ''));
}

type ReplayVerdict =
	/** A rule in force reads the dialog and where its selector sits. */
	| { verdict: 'explained'; rule: string }
	/** A rule's dialog is up, but its selector sits on a row the rule does not know. */
	| ({ verdict: 'unreadable'; rule: string } & RowHolder)
	/** maestro-p's own code names this dialog (bypass gate, permission prompt, ...). */
	| ({ verdict: 'named'; dialog: string } & RowHolder)
	/** A select dialog no rule explains: needs a rule or a code fix. */
	| ({ verdict: 'unexplained' } & RowHolder)
	| { verdict: 'no-dialog' };

export function classifyFailureScreen(
	screen: string,
	rules: readonly HarnessDialogRule[]
): ReplayVerdict {
	for (const rule of rules) {
		const read = readDialogShape(screen, rule.shape);
		if (read.kind === 'none') continue;
		if (
			read.kind === 'shown' &&
			rule.kind === 'select-dialog' &&
			readDialogSelection(screen, rule.shape) === null
		)
			return { verdict: 'unreadable', rule: rule.id, dialogRows: quoteDialogRows(read.rows) };
		return { verdict: 'explained', rule: rule.id };
	}
	const block = selectDialogBlock(screen);
	if (!block) return { verdict: 'no-dialog' };
	const named = describeBlockingDialog(block.join('\n'));
	if (named) return { verdict: 'named', dialog: named, dialogRows: quoteDialogRows(block) };
	return { verdict: 'unexplained', dialogRows: quoteDialogRows(block) };
}

interface ReplayReport {
	ok: boolean;
	since: string;
	scanned: number;
	counts: Record<ReplayVerdict['verdict'], number>;
	/** Failures that need a rule or a code fix, by their dialog rows only. The full screen stays in the agent's tab, for a person. */
	needsWork: Array<Omit<FailureScreen, 'screen' | 'at'> & { at: string } & ReplayVerdict>;
	/** A rule explains the dialog and the turn failed anyway: a driver bug, or one fixed since. */
	explainedButFailed: Array<{
		at: string;
		error: string;
		agentId: string;
		tabId: string;
		rule: string;
	}>;
	problem?: string;
}

/** The rules a maestro-p run would answer with now: built-ins plus the pack in the out folder. */
function rulesInForce(o: Options, claudeVersion: string): readonly HarnessDialogRule[] {
	let source: { raw: string; sig: string } | null = null;
	try {
		source = {
			raw: fs.readFileSync(packPath(o), 'utf8'),
			sig: fs.readFileSync(sigPath(o), 'utf8').trim(),
		};
	} catch {
		source = null;
	}
	const pkg = readJson<{ version?: string }>(path.join(o.repoRoot, 'package.json'));
	return resolveHarnessRules({
		source,
		claudeVersion: () => claudeVersion,
		maestroVersion: pkg?.version ?? null,
		now: Date.now(),
	}).rules;
}

/**
 * Read every Claude TUI failure since the last cycle through maestro-p's
 * dialog readers. The watermark moves only when nothing needs work, so an
 * unexplained screen is reported again until a rule or a fix explains it.
 */
export function replayFailures(o: Options, claudeVersion: string): ReplayReport {
	const startedAt = Date.now();
	const since = o.replaySince ?? readState(o).replaySince ?? startedAt - REPLAY_FIRST_LOOKBACK_MS;
	const counts: ReplayReport['counts'] = {
		explained: 0,
		unreadable: 0,
		named: 0,
		unexplained: 0,
		'no-dialog': 0,
	};
	const report: ReplayReport = {
		ok: true,
		since: new Date(since).toISOString(),
		scanned: 0,
		counts,
		needsWork: [],
		explainedButFailed: [],
	};
	let screens: FailureScreen[];
	try {
		screens = collectFailureScreens(o.dataDir ?? resolveUserDataDir(), since);
	} catch (err) {
		return {
			...report,
			ok: false,
			// A JSON parse error quotes the file, which holds conversation text.
			problem: `could not read the agents' tab logs: ${
				err instanceof SessionsStoreCorruptError ? 'the file is not JSON' : (err as Error).message
			}`,
		};
	}
	const rules = rulesInForce(o, claudeVersion);
	report.scanned = screens.length;
	for (const failure of screens) {
		const result = classifyFailureScreen(failure.screen, rules);
		counts[result.verdict] += 1;
		const at = new Date(failure.at).toISOString();
		if (result.verdict === 'unexplained' || result.verdict === 'unreadable') {
			const { error, agentId, tabId } = failure;
			report.needsWork.push({ error, agentId, tabId, at, ...result });
		} else if (result.verdict === 'explained') {
			report.explainedButFailed.push({
				at,
				error: failure.error,
				agentId: failure.agentId,
				tabId: failure.tabId,
				rule: result.rule,
			});
		}
	}
	report.ok = report.needsWork.length === 0;
	if (report.ok && o.replaySince === undefined) updateState(o, { replaySince: startedAt });
	return report;
}

/**
 * Screen every dialog row the report would show. When they do not all pass, the
 * rows are gone from the report and the maintainer is told, on the first cycle that
 * holds these rows and again every STALL_RENOTIFY_MS while they stand. Returns
 * the report's `rowGate` field and whether the cycle must stop.
 */
export async function screenReport(
	o: Options,
	turns: Array<Partial<TurnVerdict> | undefined>,
	replay: ReplayReport,
	scorer?: string
) {
	const gated: GatedRows[] = [];
	for (const turn of turns)
		if (turn?.screen)
			gated.push({
				id: `cycle turn under ${path.basename(turn.configDir ?? '')}`,
				holder: turn.screen as RowHolder,
			});
	for (const entry of replay.needsWork)
		gated.push({
			id: `${entry.error} at ${entry.at}, agent ${entry.agentId}, tab ${entry.tabId}`,
			holder: entry as RowHolder,
		});
	const gate = gateDialogRows(gated, scorer);
	if (gate.verdict === 'clean') return { stop: false, rowGate: gate };

	const { key, ...rowGate } = gate;
	const last = readState(o).rowsAlert;
	const now = Date.now();
	if (last?.key === key && now - last.notifiedAt < STALL_RENOTIFY_MS)
		return {
			stop: true,
			rowGate: { ...rowGate, alert: `already sent at ${new Date(last.notifiedAt).toISOString()}` },
		};
	const why =
		gate.verdict === 'flagged'
			? gate.hits.map((hit) => `- ${hit.id}: ${hit.model} ${hit.score}`)
			: [`- could not screen: ${gate.reason}`];
	const problem = await postRowAlert(
		[
			'🛑 **Harness Rules cycle stopped: dialog rows withheld.** No rule was written and nothing was pushed.',
			...why.slice(0, 5),
			...(why.length > 5 ? [`- and ${why.length - 5} more`] : []),
			`Read the screen in that tab, or in \`${path.join(o.outDir, 'screens')}\` for a cycle turn. A flag alone proves no attack: the scorer flags most real dialogs. For a false alarm, write the rule yourself, or move \`replaySince\` in \`${statePath(o)}\` past that time.`,
		],
		scorer
	);
	// The scorer file also holds the alert route, so a missing one needs another.
	const toast = problem
		? maestroCli([
				'notify',
				'toast',
				'Harness Rules cycle stopped',
				`Dialog rows withheld (${gate.verdict}); the Discord alert did not post. Nothing was pushed.`,
				'--color',
				'red',
				'--dismissible',
			])
		: null;
	if (!problem || toast?.ok) updateState(o, { rowsAlert: { key, notifiedAt: now } });
	const alert = !problem
		? 'posted'
		: toast?.ok
			? 'toast only'
			: `NOT SENT: ${problem}; ${toast?.detail}`;
	return { stop: true, rowGate: { ...rowGate, alert } };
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

async function cycle(o: Options): Promise<number> {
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
	const primary = o.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? DEFAULT_PRIMARY_CONFIG_DIR;
	const run = (spec: TurnSpec) => runTurn(o, claudeBin!, maestroP, version!, spec);
	// One folder for every turn: Claude files the conversation under it, and a
	// resume finds it there.
	const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-canary-')));
	const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-canary-extra-'));
	const touched = new Set<string>([primary]);
	let canary: TurnVerdict;
	let resume: ResumeVerdict;
	let crossAccount: CrossAccountVerdict;
	try {
		canary = run({ label: 'canary', configDir: primary, cwd, extraDir: extra });
		// (a) The same conversation resumed on the same account: claude repaints
		// the past prompt as "❯ <text>" above any dialog (the 2026-12-10 tui_exited).
		resume = canary.sessionId
			? run({
					label: 'resume',
					configDir: primary,
					cwd,
					extraDir: extra,
					resumeSessionId: canary.sessionId,
				})
			: { ok: false, skipped: 'the canary turn reported no session to resume' };
		// (b) The same conversation resumed under a second signed-in account.
		crossAccount = await runCrossAccountResume(
			o,
			claudeBin,
			run,
			primary,
			canary.sessionId,
			cwd,
			extra,
			touched
		);
	} finally {
		removeCycleTranscripts(touched, cwd);
		fs.rmSync(cwd, { recursive: true, force: true });
		fs.rmSync(extra, { recursive: true, force: true });
	}
	const suite = runDialogSuite(o, claudeBin);
	const replay = replayFailures(o, version!);
	const { stop, rowGate } = await screenReport(o, [canary, resume, crossAccount.turn], replay);
	const pass = !stop && canary.ok && resume.ok && crossAccount.ok && suite.ok && replay.ok;
	const checks = [
		`canary: ${canary.ok ? 'pass' : `fail (${canary.error})`}`,
		`resume, same account: ${resume.ok ? 'pass' : `fail (${resume.skipped ?? resume.error})`}`,
		`resume, second account: ${
			crossAccount.skipped
				? `skipped, ${crossAccount.skipped}`
				: crossAccount.ok
					? `pass (${crossAccount.fromConfigDir} -> ${crossAccount.toConfigDir}${crossAccount.limited ? `; at usage limit: ${crossAccount.limited.join(', ')}` : ''})`
					: `fail (${crossAccount.turn?.error ?? `conversation ${crossAccount.carried ?? 'not carried'}`})`
		}${crossAccount.signedOut ? `; signed out: ${crossAccount.signedOut.join(', ')}` : ''}`,
		`dialog suite: ${suite.ok ? 'pass' : `fail (${suite.failed.join(', ')})`}`,
		`failure replay: ${replay.scanned} screen(s) since ${replay.since}, ${
			replay.problem ?? `${replay.needsWork.length} need a rule or a fix`
		}`,
		`dialog row screen: ${rowGate.verdict}${stop ? ', rows withheld: stop here, push nothing' : ''}`,
	];
	print({
		verdict: stop ? 'stop' : pass ? 'pass' : 'fail',
		checks,
		claudeVersion: version,
		claudeBin,
		newestInstalled,
		npmLatest,
		installed: installedNow,
		canary,
		resume,
		crossAccount,
		suite,
		replay,
		rowGate,
	});
	return stop ? 3 : pass ? 0 : 1;
}

// ── preflight (step 0) ──────────────────────────────────────────────────────

/** Run maestro-cli: $MAESTRO_CLI, then `maestro-cli` on PATH, then the installed app's copy. */
function maestroCli(args: string[]): { ok: boolean; detail: string } {
	const attempts: Array<[string, string[]]> = process.env.MAESTRO_CLI
		? [[process.env.MAESTRO_CLI, args]]
		: [
				['maestro-cli', args],
				['node', [MAESTRO_CLI_APP_BUNDLE, ...args]],
			];
	let detail = 'maestro-cli not found';
	for (const [bin, argv] of attempts) {
		const r = spawnSync(bin, argv, { encoding: 'utf8', timeout: 60_000 });
		if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
		if (r.status === 0) return { ok: true, detail: 'sent' };
		detail = (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n').pop() ?? '';
		break;
	}
	return { ok: false, detail };
}

/**
 * Tell the Maestro agent, and the user with a toast, that step 0 stopped the
 * cycle. A dispatch lands in a new tab of that agent; the cycle's own output
 * alone reaches no one.
 */
function notifyStall(o: Options, stall: NonNullable<PublisherState['stall']>) {
	const since = new Date(stall.since).toISOString();
	const message = [
		`Harness Rules publisher cycle is stalled at step 0 (git preflight) in ${o.repoRoot}: ${stall.reason}.`,
		`Stalled since ${since}, ${stall.runs} run(s) so far. Until the rc checkout fast-forwards to origin/rc, the 3-hourly cycle (TUI canary, resume checks, failure replay, pack refresh) does not run and the signed pack is not re-signed before it expires.`,
		`Fix: reconcile that checkout with origin/rc (do not discard commits that are not on origin), then run \`node scripts/harness-rules/run.mjs preflight\` there.`,
	].join('\n');
	return {
		dispatch: maestroCli(['dispatch', MAESTRO_AGENT_ID, message, '--new-tab']),
		toast: maestroCli([
			'notify',
			'toast',
			'Harness Rules cycle stalled',
			`rc checkout cannot fast-forward (${stall.runs} run(s) since ${since}); Maestro agent notified`,
		]),
	};
}

/**
 * Step 0: bring the rc checkout up to date. A checkout that is not on rc or
 * cannot fast-forward stops the cycle, and the FIRST stalled run reports it to
 * the Maestro agent (again every STALL_RENOTIFY_MS while it stands).
 */
function preflight(o: Options): number {
	const git = (args: string[]) =>
		spawnSync('git', args, { cwd: o.repoRoot, encoding: 'utf8', timeout: 120_000 });
	const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout?.trim() ?? '';
	let problem: string | null = null;
	if (branch !== 'rc') problem = `the checkout is on ${branch || 'no branch'}, not rc`;
	else {
		const pull = git(['pull', '--ff-only']);
		if (pull.status !== 0) {
			const why = (pull.stderr || pull.stdout || `exit ${pull.status}`).trim().split('\n');
			const status = git(['status', '-sb']).stdout?.split('\n')[0] ?? '';
			problem = `git pull --ff-only failed (${why.find((l) => /^fatal/i.test(l)) ?? why.find((l) => /error|diverg/i.test(l)) ?? why[0]}); ${status}`;
		}
	}
	const state = readState(o);
	const now = Date.now();
	if (!problem) {
		updateState(o, { stall: undefined });
		print({
			preflight: 'ok',
			head: git(['rev-parse', '--short', 'HEAD']).stdout?.trim(),
			...(state.stall
				? { recoveredFromStallSince: new Date(state.stall.since).toISOString() }
				: {}),
		});
		return 0;
	}
	const stall: NonNullable<PublisherState['stall']> = {
		...(state.stall ?? { since: now, runs: 0 }),
		reason: problem,
	};
	stall.runs += 1;
	const due = stall.notifiedAt === undefined || now - stall.notifiedAt >= STALL_RENOTIFY_MS;
	const notified = due ? notifyStall(o, stall) : null;
	if (notified?.dispatch.ok || notified?.toast.ok) stall.notifiedAt = now;
	updateState(o, { stall });
	print({
		preflight: 'stalled',
		reason: problem,
		since: new Date(stall.since).toISOString(),
		runs: stall.runs,
		notified: notified ?? `already notified at ${new Date(stall.notifiedAt!).toISOString()}`,
	});
	return 1;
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
  preflight                           step 0: git pull --ff-only on rc; exit 1 when it cannot,
                                      and the first stalled run notifies the Maestro agent
  cycle    [--claude-bin p] [--config-dir d] [--second-config-dir d] [--suite-cases T16,T17,T25]
           [--no-install] [--data-dir d] [--replay-since t]
                                      newest Claude Code vs the TUI canary, a resumed turn on the
                                      same account and on a second one, the maestro-p dialog
                                      cases, and a replay of real TUI failure screens since the
                                      last cycle; prints a JSON verdict, exit 0 pass / 1 fail /
	                                      3 stop (dialog rows withheld by the injection screen)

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
			case 'preflight':
				return preflight(o);
			case 'cycle':
				return await cycle(o);
			default:
				process.stderr.write(`${USAGE}\n`);
				return 2;
		}
	} catch (err) {
		process.stderr.write(`harness-rules: ${(err as Error).message}\n`);
		return err instanceof UsageError ? 2 : 1;
	}
}
