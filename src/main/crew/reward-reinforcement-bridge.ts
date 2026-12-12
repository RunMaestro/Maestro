/**
 * Electron-Free Crew Reward -> Native Self-Learning Bridge (`reward-reinforcement-bridge.ts`).
 *
 * Bridges Maestro's task-linked Manager Awards / Kudos directly into whatever
 * self-learning / reinforcement engine is ALREADY installed in the user's Crew persona repos
 * (zero new self-learning engine invented here!):
 * - Standard Crew 3-Tier Memory & GRPO Engine (`<reposDir>/<Persona>/hooks/memory.js`,
 *   present in 13+ personas: NeckBeard, Hipster, RainMaker, HeadHoncho, EdgeLord,
 *   PropellerHead, MeasureUp, InfraSmith, StoryTeller, CloutChaser, DealMaker, RedLine, UserChamp):
 *   calls `recordGrpoSignal()` + `addMemory()` (`trustTier: 'verified-human'`).
 * - Security Persona Memory Engine (`<reposDir>/<Persona>/engine/memory.js`,
 *   TinFoil `pinMemory()` and CipherPunk `manageEnclaveMemory('pin', ...)`).
 *
 * Security & Accounting Invariants:
 * - 100% Electron-free (shared by Electron main and `maestro-cli`).
 * - Strictly preserves `INV-CREW-FUN-01`: NEVER mutates VV, CIS, or audited run metrics.
 * - Never `require()`s external repo code inside Electron main: runs an async isolated `node`
 *   child process via `execFile` with `shell: false`, strictly allowlisted child env,
 *   `AbortSignal.timeout(4000)`, full ancestor containment (`validateSafeReposDir` +
 *   `assertPathContainedInRoot`), FD-pinned `readBoundedFileSync` (`O_NOFOLLOW`) + SHA-256
 *   TOCTOU verification inside the child loader, and DLP-redacted output receipts.
 * - Fails cleanly (`not_installed` / `error`) when Crew repos are absent without failing the award.
 */

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CrewRewardReinforcementReceipt } from '../../shared/crew/types';
import { buildSpawnPath } from '../utils/spawnPath';
import { validateSafeReposDir } from './crew-setup-service';
import { redactCrewText } from './dlp-redactor';
import { resolveCrewConfigDir } from './ingestors/crew-ledger-reader';
import {
	assertPathContainedInRoot,
	readBoundedFileSync,
	sanitizeUntrustedText,
} from './path-safety';

export const REWARD_BRIDGE_TIMEOUT_MS = 4000;
const REWARD_BRIDGE_MAX_BUFFER = 64 * 1024;
const MAX_MEMORY_MODULE_BYTES = 512 * 1024;

/**
 * Static, zero-interpolation child runner executed via `node -e` receiving all inputs
 * strictly as JSON on stdin. Re-verifies full segment symlink containment, `O_NOFOLLOW`
 * regular-file identity, realpath containment, and SHA-256 digest before `require()`ing
 * the persona repo's existing `hooks/memory.js` or `engine/memory.js`.
 */
const STATIC_CREW_MEMORY_DISPATCH_RUNNER = `
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));

function fail(msg) {
  process.stderr.write(String(msg));
  process.exit(1);
}

function foldCase(p) {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;
}

function isWithin(child, parent) {
  const c = foldCase(path.resolve(child));
  const p = foldCase(path.resolve(parent));
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

const realRoot = fs.realpathSync(payload.reposRoot);
const resolvedTarget = path.resolve(payload.modulePath);
if (!isWithin(resolvedTarget, realRoot)) {
  fail('module path escapes repos root');
}
const relSegs = path.relative(realRoot, resolvedTarget).split(path.sep).filter(Boolean);
let cursor = realRoot;
for (const seg of relSegs) {
  if (seg === '..') fail('parent traversal rejected');
  cursor = path.join(cursor, seg);
  const st = fs.lstatSync(cursor);
  if (st.isSymbolicLink()) fail('symlink segment rejected');
}

let openFlags = fs.constants.O_RDONLY;
if (typeof fs.constants.O_NOFOLLOW === 'number') openFlags |= fs.constants.O_NOFOLLOW;
const fd = fs.openSync(resolvedTarget, openFlags);
let fileBytes;
try {
  const fstat = fs.fstatSync(fd);
  if (!fstat.isFile()) fail('module is not a regular file');
  if (fstat.size <= 0 || fstat.size > 512 * 1024) fail('module size out of bounds');
  fileBytes = fs.readFileSync(fd);
} finally {
  fs.closeSync(fd);
}

const realModulePath = fs.realpathSync(resolvedTarget);
if (!isWithin(realModulePath, realRoot)) {
  fail('resolved module realpath escapes repos root');
}
const actualSha256 = crypto.createHash('sha256').update(fileBytes).digest('hex');
if (actualSha256 !== payload.expectedSha256) {
  fail('module digest changed between validation and load');
}

// Compile the exact verified bytes read from the FD rather than reopening realModulePath via
// require(), closing the post-verification TOCTOU gap on the entry module while preserving
// relative require() resolution inside it. Note: verifying the entry module digest does not
// verify transitive dependencies loaded by the entry module.
const rawSource = fileBytes.toString('utf8');
const verifiedSource = rawSource.charCodeAt(0) === 0xFEFF ? rawSource.slice(1) : rawSource;
const loadedModule = new Module(realModulePath, module);
loadedModule.filename = realModulePath;
loadedModule.paths = Module._nodeModulePaths(path.dirname(realModulePath));
loadedModule._compile(verifiedSource, realModulePath);
loadedModule.loaded = true;
const mod = loadedModule.exports;
const env = process.env;
if (typeof mod.recordGrpoSignal === 'function' && typeof mod.addMemory === 'function') {
  const grpo = mod.recordGrpoSignal(
    {
      event: 'human_award',
      delta: payload.grpoDelta,
      summary: payload.summary,
      tags: payload.tags,
    },
    {},
    env
  );
  const mem = mod.addMemory(
    payload.bucket,
    {
      summary: payload.summary,
      trustTier: 'verified-human',
      confidence: payload.confidence,
      grpoScore: payload.grpoDelta,
      pinned: Boolean(payload.pinned),
      tags: payload.tags,
    },
    {},
    env
  );
  process.stdout.write(JSON.stringify({
    ok: true,
    engine: 'hooks/memory.js',
    bucket: payload.bucket,
    grpoDelta: payload.grpoDelta,
    memoryId: mem && mem.id ? String(mem.id) : null,
    grpoId: grpo && grpo.id ? String(grpo.id) : null,
  }));
} else if (typeof mod.pinMemory === 'function') {
  mod.pinMemory(payload.pinKey, payload.summary, env);
  process.stdout.write(JSON.stringify({
    ok: true,
    engine: 'engine/memory.js',
    bucket: 'pinned',
    grpoDelta: null,
    memoryId: payload.pinKey,
    grpoId: null,
  }));
} else if (typeof mod.manageEnclaveMemory === 'function') {
  mod.manageEnclaveMemory('pin', { key: payload.pinKey, value: payload.summary }, env);
  process.stdout.write(JSON.stringify({
    ok: true,
    engine: 'engine/memory.js',
    bucket: 'enclave-pinned',
    grpoDelta: null,
    memoryId: payload.pinKey,
    grpoId: null,
  }));
} else {
  process.stdout.write(JSON.stringify({
    ok: false,
    reason: 'unsupported_memory_module_exports',
  }));
}
`;

export interface CrewRewardNodeScriptResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
	unresolved?: boolean;
}

export interface CrewRewardBridgeInput {
	personaId: string;
	stamp: string | null;
	note: string;
	taskId?: string | null;
	taskTitle?: string | null;
	flashmobSlug?: string | null;
	workSummary?: string | null;
	reposDir?: string | null;
	configDirOverride?: string | null;
	homeDir?: string;
	/** Optional timeout cap in ms (clamped strictly to `<= 4000ms`). */
	timeoutMs?: number;
	/** Optional injectable child runner for deterministic unit testing. */
	runNodeScript?: (input: {
		script: string;
		stdinJson: string;
		env: NodeJS.ProcessEnv;
		timeoutMs: number;
	}) => Promise<CrewRewardNodeScriptResult> | CrewRewardNodeScriptResult;
}

export interface CrewRewardSignalPolicy {
	grpoDelta: number;
	bucket: 'preferences' | 'insights' | 'dead-ends';
	confidence: number;
	pinned: boolean;
}

/**
 * Map a Manager Stamp / Kudos choice to Crew's existing 3-tier memory bucket & GRPO delta.
 */
export function resolveRewardSignalPolicy(
	stamp: string | null | undefined
): CrewRewardSignalPolicy {
	switch (stamp) {
		case 'MVP':
			return { grpoDelta: 1.0, bucket: 'preferences', confidence: 0.95, pinned: true };
		case 'Promoted':
			return { grpoDelta: 0.85, bucket: 'preferences', confidence: 0.9, pinned: false };
		case 'Needs Coffee':
			return { grpoDelta: -0.4, bucket: 'dead-ends', confidence: 0.85, pinned: false };
		case 'On Watch':
			return { grpoDelta: -0.6, bucket: 'dead-ends', confidence: 0.9, pinned: false };
		default:
			return { grpoDelta: 0.5, bucket: 'insights', confidence: 0.85, pinned: false };
	}
}

/**
 * Build a strictly allowlisted child environment matching `buildScrubbedCrewCliEnv()`:
 * retains ONLY `PATH` (via `buildSpawnPath()`), `HOME`/`USERPROFILE`, `CREW_CONFIG_DIR`,
 * `TMPDIR`/`TEMP`/`TMP`, and minimal Windows system variables on `win32`.
 * Strips all host API keys, tokens, Electron variables, and loader/hook overrides.
 */
export function buildRewardBridgeChildEnv(
	configDir: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		CREW_CONFIG_DIR: configDir,
	};

	const pathValue = baseEnv === process.env ? buildSpawnPath() : (baseEnv.PATH ?? baseEnv.Path);
	if (typeof pathValue === 'string' && pathValue.length > 0) {
		env.PATH = pathValue;
	}

	const homeValue =
		platform === 'win32'
			? (baseEnv.USERPROFILE ?? baseEnv.HOME ?? os.homedir())
			: (baseEnv.HOME ?? os.homedir());
	if (typeof homeValue === 'string' && homeValue.length > 0) {
		env.HOME = homeValue;
		if (platform === 'win32') {
			env.USERPROFILE = homeValue;
		}
	}

	for (const tmpKey of ['TMPDIR', 'TEMP', 'TMP'] as const) {
		const val = baseEnv[tmpKey];
		if (typeof val === 'string' && val.length > 0) {
			env[tmpKey] = val;
		}
	}

	if (platform === 'win32') {
		for (const winKey of [
			'SYSTEMROOT',
			'COMSPEC',
			'WINDIR',
			'PATHEXT',
			'APPDATA',
			'LOCALAPPDATA',
		] as const) {
			const val = baseEnv[winKey];
			if (typeof val === 'string' && val.length > 0) {
				env[winKey] = val;
			}
		}
	}

	return env;
}

interface VerifiedMemoryModule {
	modulePath: string;
	reposRoot: string;
	engine: 'hooks/memory.js' | 'engine/memory.js';
	expectedSha256: string;
}

function findInstalledPersonaMemoryModule(
	personaId: string,
	reposDir: string | null | undefined,
	homeDir?: string
): VerifiedMemoryModule | null {
	if (!reposDir || typeof reposDir !== 'string' || !reposDir.trim()) return null;
	const dirCheck = validateSafeReposDir(reposDir.trim(), { homeDir });
	if (!dirCheck.ok) return null;

	const resolvedReposDir = dirCheck.resolvedPath;
	try {
		const rootStat = fs.lstatSync(resolvedReposDir);
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
	} catch {
		return null;
	}

	const normTarget = personaId.toLowerCase().replace(/[^a-z0-9]/g, '');
	if (!normTarget) return null;

	let repoFolder: string | null = null;
	try {
		const entries = fs.readdirSync(resolvedReposDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			const key = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
			if (key === normTarget) {
				repoFolder = entry.name;
				break;
			}
		}
	} catch {
		return null;
	}
	if (!repoFolder) return null;

	const candidates: Array<{ rel: string; engine: 'hooks/memory.js' | 'engine/memory.js' }> = [
		{ rel: path.join(repoFolder, 'hooks', 'memory.js'), engine: 'hooks/memory.js' },
		{ rel: path.join(repoFolder, 'engine', 'memory.js'), engine: 'engine/memory.js' },
	];
	for (const cand of candidates) {
		const fullPath = path.join(resolvedReposDir, cand.rel);
		const contained = assertPathContainedInRoot(fullPath, resolvedReposDir);
		if (!contained.ok) continue;

		const readRes = readBoundedFileSync(contained.realPath, {
			allowedRoot: resolvedReposDir,
			maxBytes: MAX_MEMORY_MODULE_BYTES,
		});
		if (!readRes.ok || readRes.byteLength === 0 || readRes.truncated) {
			continue;
		}
		const expectedSha256 = crypto.createHash('sha256').update(readRes.buffer).digest('hex');
		return {
			modulePath: contained.realPath,
			reposRoot: contained.realRoot,
			engine: cand.engine,
			expectedSha256,
		};
	}
	return null;
}

function sanitizeTagPart(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 24);
}

function redactBridgeOutput(raw: string, maxChars = 140): string {
	const cleaned = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars: maxChars * 2 });
	return redactCrewText(cleaned, { preserveNewlines: false }).text.trim().slice(0, maxChars);
}

function runAsyncNodeScript(input: {
	script: string;
	stdinJson: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
}): Promise<CrewRewardNodeScriptResult> {
	return new Promise((resolvePromise) => {
		const clampedTimeout = Math.max(50, Math.min(input.timeoutMs, REWARD_BRIDGE_TIMEOUT_MS));
		const killGraceMs = Math.min(500, Math.max(50, Math.floor(clampedTimeout / 2)));
		const forceSettleMs = 500;

		let settled = false;
		let timedOut = false;
		let overflowed = false;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
		let killTimer: ReturnType<typeof setTimeout> | null = null;
		let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

		const clearTimers = (): void => {
			if (deadlineTimer !== null) {
				clearTimeout(deadlineTimer);
				deadlineTimer = null;
			}
			if (killTimer !== null) {
				clearTimeout(killTimer);
				killTimer = null;
			}
			if (forceSettleTimer !== null) {
				clearTimeout(forceSettleTimer);
				forceSettleTimer = null;
			}
		};

		const finish = (result: CrewRewardNodeScriptResult): void => {
			if (settled) return;
			settled = true;
			clearTimers();
			resolvePromise(result);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn('node', ['-e', input.script], {
				env: input.env,
				shell: false,
				windowsHide: true,
				stdio: ['pipe', 'pipe', 'pipe'],
			});
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			finish({
				exitCode: 1,
				stdout: '',
				stderr: e?.message ?? String(err),
				timedOut: false,
				unresolved: false,
			});
			return;
		}

		const terminateChild = (): void => {
			if (settled) return;
			try {
				child.kill('SIGTERM');
			} catch {
				// Ignore if child already exited
			}
			if (killTimer !== null) return;
			killTimer = setTimeout(() => {
				if (settled) return;
				try {
					child.kill('SIGKILL');
				} catch {
					// Ignore if child already exited
				}
				forceSettleTimer = setTimeout(() => {
					finish({
						exitCode: 1,
						stdout: Buffer.concat(stdoutChunks).toString('utf8'),
						stderr: timedOut
							? `timed out after ${clampedTimeout}ms; child termination unconfirmed`
							: `output exceeded maxBuffer (${REWARD_BRIDGE_MAX_BUFFER} bytes)`,
						timedOut,
						unresolved: timedOut,
					});
				}, forceSettleMs);
			}, killGraceMs);
		};

		const appendChunk = (
			chunk: Buffer | string,
			target: Buffer[],
			currentBytes: number
		): number => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
			if (currentBytes + buf.byteLength > REWARD_BRIDGE_MAX_BUFFER) {
				const remaining = Math.max(0, REWARD_BRIDGE_MAX_BUFFER - currentBytes);
				if (remaining > 0) target.push(buf.subarray(0, remaining));
				overflowed = true;
				terminateChild();
				return REWARD_BRIDGE_MAX_BUFFER;
			}
			target.push(buf);
			return currentBytes + buf.byteLength;
		};

		child.stdout?.on('data', (chunk: Buffer | string) => {
			stdoutBytes = appendChunk(chunk, stdoutChunks, stdoutBytes);
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			stderrBytes = appendChunk(chunk, stderrChunks, stderrBytes);
		});

		deadlineTimer = setTimeout(() => {
			timedOut = true;
			terminateChild();
		}, clampedTimeout);

		if (child.stdin) {
			child.stdin.on('error', () => {
				// Ignore EPIPE if child exits before consuming stdin
			});
			child.stdin.end(input.stdinJson, 'utf8');
		}

		child.on('error', (err: NodeJS.ErrnoException) => {
			finish({
				exitCode: 1,
				stdout: Buffer.concat(stdoutChunks).toString('utf8'),
				stderr: Buffer.concat(stderrChunks).toString('utf8') || err.message,
				timedOut,
				unresolved: timedOut,
			});
		});

		child.on('close', (code, signal) => {
			const outStr = Buffer.concat(stdoutChunks).toString('utf8');
			const errStr = Buffer.concat(stderrChunks).toString('utf8');
			if (timedOut) {
				finish({
					exitCode: typeof code === 'number' && code !== 0 ? code : 1,
					stdout: outStr,
					stderr: `timed out after ${clampedTimeout}ms`,
					timedOut: true,
					unresolved: true,
				});
				return;
			}
			if (overflowed) {
				finish({
					exitCode: typeof code === 'number' && code !== 0 ? code : 1,
					stdout: outStr,
					stderr: errStr || `output exceeded maxBuffer (${REWARD_BRIDGE_MAX_BUFFER} bytes)`,
					timedOut: false,
					unresolved: false,
				});
				return;
			}
			if (code === 0) {
				finish({
					exitCode: 0,
					stdout: outStr,
					stderr: errStr,
					timedOut: false,
					unresolved: false,
				});
				return;
			}
			finish({
				exitCode: typeof code === 'number' ? code : 1,
				stdout: outStr,
				stderr: errStr || (signal ? `terminated by ${signal}` : 'bridge exited non-zero'),
				timedOut: false,
				unresolved: false,
			});
		});
	});
}

/**
 * Asynchronously dispatch a task-linked Maestro Award into the installed Crew persona's existing
 * 3-tier memory & GRPO self-learning engine. Never throws; always returns a DLP-scrubbed receipt.
 */
export async function dispatchAwardToCrewReinforcement(
	input: CrewRewardBridgeInput
): Promise<CrewRewardReinforcementReceipt> {
	const personaId = input.personaId.trim().toLowerCase();
	const found = findInstalledPersonaMemoryModule(personaId, input.reposDir, input.homeDir);
	if (!found) {
		return {
			status: 'not_installed',
			engine: 'none',
			bucket: null,
			grpoDelta: null,
			detail: 'Saved locally (no installed Crew memory engine found for this persona)',
		};
	}

	const policy = resolveRewardSignalPolicy(input.stamp);
	const cleanNote = redactCrewText(
		sanitizeUntrustedText(input.note, { preserveNewlines: false, maxChars: 240 }),
		{ preserveNewlines: false }
	).text.trim();
	const cleanTaskTitle = input.taskTitle
		? redactCrewText(
				sanitizeUntrustedText(input.taskTitle, { preserveNewlines: false, maxChars: 120 }),
				{ preserveNewlines: false }
			).text.trim()
		: '';
	const cleanWorkSummary = input.workSummary
		? redactCrewText(
				sanitizeUntrustedText(input.workSummary, { preserveNewlines: false, maxChars: 140 }),
				{ preserveNewlines: false }
			).text.trim()
		: '';

	const labelPrefix = input.stamp ? `[Award: ${input.stamp}]` : '[Award: Kudos]';
	const parts = [labelPrefix];
	if (cleanTaskTitle) {
		parts.push(`Task "${cleanTaskTitle}"`);
	}
	if (cleanWorkSummary && cleanWorkSummary !== cleanTaskTitle) {
		parts.push(`(${cleanWorkSummary})`);
	}
	if (cleanNote) {
		parts.push(`- ${cleanNote}`);
	}
	const summary = parts.join(' ').slice(0, 480);

	const tags = ['maestro-award'];
	if (input.stamp) {
		const stampTag = sanitizeTagPart(input.stamp);
		if (stampTag) tags.push(`stamp:${stampTag}`);
	}
	const taskSlugSource = input.flashmobSlug || input.taskId || cleanTaskTitle;
	if (taskSlugSource) {
		const taskTag = sanitizeTagPart(taskSlugSource);
		if (taskTag) tags.push(`task:${taskTag}`);
	}

	const pinKey =
		`award_${sanitizeTagPart(taskSlugSource || input.stamp || 'kudos').replace(/[^a-z0-9_]/g, '_') || 'feedback'}`
			.slice(0, 48)
			.replace(/[^a-z0-9._-]/g, '_');

	const configDir = resolveCrewConfigDir(input.configDirOverride);
	const env = buildRewardBridgeChildEnv(configDir);
	const effectiveTimeoutMs = Math.max(
		50,
		Math.min(input.timeoutMs ?? REWARD_BRIDGE_TIMEOUT_MS, REWARD_BRIDGE_TIMEOUT_MS)
	);
	const stdinJson = JSON.stringify({
		modulePath: found.modulePath,
		reposRoot: found.reposRoot,
		expectedSha256: found.expectedSha256,
		personaId,
		bucket: policy.bucket,
		grpoDelta: policy.grpoDelta,
		confidence: policy.confidence,
		pinned: policy.pinned,
		summary,
		tags,
		pinKey,
	});

	const runner = input.runNodeScript ?? runAsyncNodeScript;

	try {
		const result = await runner({
			script: STATIC_CREW_MEMORY_DISPATCH_RUNNER,
			stdinJson,
			env,
			timeoutMs: effectiveTimeoutMs,
		});
		if (result.timedOut || result.unresolved) {
			const safeErr = redactBridgeOutput(
				result.stderr || `timed out after ${effectiveTimeoutMs}ms`,
				140
			);
			return {
				status: 'error',
				engine: found.engine,
				bucket: null,
				grpoDelta: null,
				detail: `Crew memory reinforcement outcome unresolved (${safeErr || 'timed out'})`,
			};
		}
		if (result.exitCode !== 0) {
			const safeErr = redactBridgeOutput(result.stderr || 'bridge exited non-zero', 140);
			return {
				status: 'error',
				engine: found.engine,
				bucket: null,
				grpoDelta: null,
				detail: `Crew memory engine declined signal (${safeErr || 'bridge exited non-zero'})`,
			};
		}

		const parsed = JSON.parse(result.stdout.trim() || '{}') as {
			ok?: boolean;
			engine?: string;
			bucket?: string | null;
			grpoDelta?: number | null;
			reason?: string;
		};
		if (!parsed.ok) {
			const safeReason = redactBridgeOutput(parsed.reason ?? 'unsupported', 120);
			return {
				status: 'error',
				engine: found.engine,
				bucket: null,
				grpoDelta: null,
				detail: `Crew memory engine skipped (${safeReason || 'unsupported'})`,
			};
		}

		const safeEngine =
			parsed.engine === 'hooks/memory.js' || parsed.engine === 'engine/memory.js'
				? parsed.engine
				: found.engine;
		const safeBucket =
			typeof parsed.bucket === 'string' && parsed.bucket.trim()
				? redactBridgeOutput(parsed.bucket, 48)
				: policy.bucket;
		const deltaText =
			typeof parsed.grpoDelta === 'number' && Number.isFinite(parsed.grpoDelta)
				? ` (GRPO ${parsed.grpoDelta >= 0 ? '+' : ''}${parsed.grpoDelta.toFixed(2)} -> ${safeBucket})`
				: ` (${safeBucket || 'pinned'})`;
		return {
			status: 'recorded',
			engine: safeEngine,
			bucket: safeBucket,
			grpoDelta:
				typeof parsed.grpoDelta === 'number' && Number.isFinite(parsed.grpoDelta)
					? parsed.grpoDelta
					: null,
			detail: redactBridgeOutput(`Fed into Crew ${safeEngine}${deltaText}`, 220),
		};
	} catch (err) {
		const safeErr = redactBridgeOutput(err instanceof Error ? err.message : String(err), 140);
		return {
			status: 'error',
			engine: found.engine,
			bucket: null,
			grpoDelta: null,
			detail: `Crew memory bridge failed (${safeErr || 'unknown error'})`,
		};
	}
}
