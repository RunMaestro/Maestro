/**
 * Memory Agent support.
 *
 * Installs the bundled agent-memory-kit (`scripts/agent-memory-kit`, shipped as
 * `Resources/agent-memory-kit`) into a new agent's working directory: a per-agent
 * technical memory bank, daily logs, a per-agent write lock, and the memory rules
 * (the kit's install.sh does this, run with `--no-cue --no-claude-local`). Two files are
 * written here instead: the rules block in CLAUDE.local.md (Claude Code agents), and the
 * agent's Cue heartbeat and dream subscriptions, merged into the project's cue.yaml with
 * the Cue engine's YAML merge and written atomically, so existing configuration is kept.
 *
 * Three operations, all serialized per project root:
 *   prepareMemoryKit (before the agent exists): reserve a free memory name atomically
 *     (`mkdir agents/<name>` + `.reserved`) and install the files, so the agent's very
 *     first turn finds its rules and `mem`;
 *   finishMemoryKit (once its id is known): bind the name to the id (`.agent-id`) and
 *     merge its Cue heartbeat/dream into cue.yaml;
 *   releaseMemoryKit: give back a reservation whose agent was refused.
 * A second agent with a colliding name gets `<name>-2`. A name is given back only when it
 * is certain that no agent uses it: creation refused in the app, the installer stopped on
 * its own failure (exit 3) or never started, or the CLAUDE.local.md write failed. When the
 * outcome is unknown (an installer timeout, no reply to the CLI, the app quit before
 * finish) the name stays taken, since an agent may already use it.
 */

import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import { execFileNoThrow } from './utils/execFile';
import { logger } from './utils/logger';
import { captureMessage } from './utils/sentry';
import { isWindows } from '../shared/platformDetection';
import { createKeyedWriteQueue } from '../shared/keyedWriteQueue';
import { CUE_CONFIG_PATH, LEGACY_CUE_CONFIG_PATH, MAESTRO_DIR } from '../shared/maestro-paths';
import { memoryAgentName, memoryAgentSessionMessage } from '../shared/memoryKit';
import { mergeSubscriptionsIntoCueYaml } from './cue/cue-scheduled-tasks';

export { memoryAgentName };

const LOG_CONTEXT = '[MemoryKit]';
const INSTALL_TIMEOUT_MS = 60_000;
/** Seconds the installer waits for another install's lock (well inside INSTALL_TIMEOUT_MS). */
const INSTALL_LOCK_TRIES = '45';
const MAX_NAME_SUFFIX = 50;
const installQueue = createKeyedWriteQueue();

export interface MemoryKitPrepareRequest {
	/** Agent working directory (local path). */
	cwd: string;
	/** Agent display name; turned into a memory-safe name. */
	agentName: string;
	/** Maestro provider id (e.g. `claude-code`, `codex`). */
	toolType: string;
}

export interface MemoryKitFinishRequest {
	cwd: string;
	/** The name prepareMemoryKit reserved. */
	memoryName: string;
	/** The created agent's id, so Cue runs target this agent only. */
	agentId: string;
}

export interface MemoryKitReleaseRequest {
	cwd: string;
	/** The name prepareMemoryKit reserved for an agent that was then not created. */
	memoryName: string;
}

export interface MemoryKitResult {
	success: boolean;
	/** The memory name the agent uses (`agents/<memoryName>/`). */
	memoryName: string;
	/** Text to put first in the agent's New Session Message (names the agent). */
	newSessionMessage?: string;
	/** Installer output, for the log and for error reports. */
	output: string;
	error?: string;
}

/** Claude Code reads the rules from CLAUDE.local.md; every other provider gets them via the New Session Message. */
export function memoryKitProvider(toolType: string): 'claude' | 'codex' {
	return toolType === 'claude-code' ? 'claude' : 'codex';
}

export function buildMemoryKitInstallArgs(
	installScript: string,
	cwd: string,
	memoryName: string,
	toolType: string
): string[] {
	return [
		installScript,
		cwd,
		memoryName,
		'--provider',
		memoryKitProvider(toolType),
		'--no-cue',
		'--no-claude-local',
	];
}

/** The heartbeat (weekdays) and dream (nightly) subscriptions for one agent, bound to its id. */
export function memoryCueSubscriptions(
	memoryName: string,
	agentId: string
): Record<string, unknown>[] {
	return [
		{
			name: `memory-heartbeat-${memoryName}`,
			label: `Memory heartbeat (${memoryName})`,
			event: 'time.scheduled',
			schedule_times: ['09:00', '13:00', '17:00'],
			schedule_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
			agent_id: agentId,
			tier: 'low',
			prompt_file: `.maestro/memory/prompts/${memoryName}-heartbeat.md`,
		},
		{
			name: `memory-dream-${memoryName}`,
			label: `Memory dream (${memoryName})`,
			event: 'time.scheduled',
			schedule_times: ['02:30'],
			agent_id: agentId,
			tier: 'medium',
			prompt_file: `.maestro/memory/prompts/${memoryName}-dream.md`,
		},
	];
}

export function resolveMemoryKitDir(): string {
	if (app.isPackaged) {
		return path.join(process.resourcesPath, 'agent-memory-kit');
	}
	return path.join(__dirname, '..', '..', 'scripts', 'agent-memory-kit');
}

const agentsDir = (cwd: string) => path.join(cwd, MAESTRO_DIR, 'memory', 'agents');

/** Throws for a symlink at `p`, dangling ones included. */
function refuseSymlink(p: string): void {
	if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`refusing to follow symlink ${p}`);
	}
}

/**
 * Write through a fresh, exclusively created temp file beside the target, then rename.
 * An existing file keeps its permissions (a private 0600 CLAUDE.local.md stays private).
 */
function writeFileAtomic(filePath: string, content: string): void {
	refuseSymlink(filePath);
	const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	const mode = fs.existsSync(filePath) ? fs.statSync(filePath).mode & 0o777 : undefined;
	try {
		// Created with the existing file's mode from the start, so a private file never has a
		// readable copy, then set exactly (creation applies the umask).
		fs.writeFileSync(tmp, content, { encoding: 'utf-8', flag: 'wx', mode: mode ?? 0o666 });
		if (mode !== undefined) fs.chmodSync(tmp, mode);
		fs.renameSync(tmp, filePath);
	} catch (error) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// nothing to clean up
		}
		throw error;
	}
}

/** Try to take `name` for a new agent: an atomic mkdir; any existing folder is taken. */
function tryReserve(cwd: string, name: string): boolean {
	const dir = path.join(agentsDir(cwd), name);
	try {
		fs.mkdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	}
	const marker = path.join(dir, '.reserved');
	let created = false;
	try {
		const fd = fs.openSync(marker, 'wx');
		created = true;
		try {
			fs.writeSync(fd, `${Date.now()}\n`);
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		// Give the name back (a full disk, a quota), touching nothing but what this attempt
		// made: the folder is already visible to a standalone installer, which may write into it.
		try {
			if (created) fs.unlinkSync(marker);
			fs.rmdirSync(dir);
		} catch {
			// something else is in the folder: the name stays taken
		}
		throw error;
	}
	return true;
}

/** Refuse a symlink anywhere on the way to an agent's memory folder (or at a file in it). */
function refuseSymlinkedMemoryPath(cwd: string, ...rest: string[]): void {
	let p = cwd;
	for (const part of [MAESTRO_DIR, 'memory', 'agents', ...rest]) {
		p = path.join(p, part);
		refuseSymlink(p);
	}
}

/** Reserve a memory name no other agent in this folder owns (`<name>`, `<name>-2`, ...). */
export function reserveMemoryName(cwd: string, agentName: string): string {
	refuseSymlinkedMemoryPath(cwd);
	fs.mkdirSync(agentsDir(cwd), { recursive: true });
	const base = memoryAgentName(agentName);
	for (let i = 1; i <= MAX_NAME_SUFFIX; i++) {
		const candidate = i === 1 ? base : memoryAgentName(`${base.slice(0, 60)}-${i}`);
		if (tryReserve(cwd, candidate)) return candidate;
	}
	throw new Error(`no free memory name for "${agentName}" in ${cwd}`);
}

/**
 * Merge this agent's subscriptions into the project's Cue config, keeping everything else.
 * The file Cue reads is updated in place: a legacy `maestro-cue.yaml` (possibly tracked in
 * git) stays where it is rather than being shadowed by a new canonical file.
 */
export function writeMemoryCueSubscriptions(
	cwd: string,
	memoryName: string,
	agentId: string
): void {
	const canonical = path.join(cwd, CUE_CONFIG_PATH);
	const legacy = path.join(cwd, LEGACY_CUE_CONFIG_PATH);
	refuseSymlink(path.join(cwd, MAESTRO_DIR));
	const target = fs.existsSync(canonical) || !fs.existsSync(legacy) ? canonical : legacy;
	refuseSymlink(target);
	const merge = mergeSubscriptionsIntoCueYaml(
		fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : null,
		memoryCueSubscriptions(memoryName, agentId),
		{ replaceExisting: true }
	);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	writeFileAtomic(target, merge.content);
}

const RULES_BEGIN = '<!-- agent-memory-kit:begin -->';
const RULES_END = '<!-- agent-memory-kit:end -->';

/** Problem with the project's CLAUDE.local.md that must stop the install before any write. */
export function claudeLocalProblem(cwd: string): string | undefined {
	const file = path.join(cwd, 'CLAUDE.local.md');
	let text: string;
	try {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat) return undefined;
		if (stat.isSymbolicLink()) return `refusing to follow symlink ${file}`;
		text = fs.readFileSync(file, 'utf-8');
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') return undefined; // gone since the check: there is no file
		if (code === 'EISDIR' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
			return `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`;
		}
		throw error;
	}
	const begins = text.split(RULES_BEGIN).length - 1;
	const ends = text.split(RULES_END).length - 1;
	if (begins === 0 && ends === 0) return undefined;
	if (begins === 1 && ends === 1 && text.indexOf(RULES_BEGIN) < text.indexOf(RULES_END))
		return undefined;
	return `${file} has a damaged agent-memory-kit block (${begins} begin, ${ends} end markers); fix it by hand`;
}

/** Add or refresh the memory rules block in CLAUDE.local.md (Claude Code loads it every session). */
export function writeClaudeLocalRules(cwd: string, rules: string): void {
	const problem = claudeLocalProblem(cwd);
	if (problem) throw new Error(problem);
	const file = path.join(cwd, 'CLAUDE.local.md');
	const block = rules.trim();
	const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
	const begin = text.indexOf(RULES_BEGIN);
	const next =
		begin === -1
			? `${text.trim() ? `${text.replace(/\n+$/, '')}\n\n` : ''}${block}\n`
			: text.slice(0, begin) + block + text.slice(text.indexOf(RULES_END) + RULES_END.length);
	writeFileAtomic(file, next);
}

function failure(memoryName: string, error: string, output = ''): MemoryKitResult {
	return { success: false, memoryName, output, error };
}

/**
 * Whether a failed installer run gives its reserved name back. Only when nothing of the
 * install can still be running: the installer stopped on a failure of its own (exit 3),
 * or it never started (a spawn error). A timeout or an output-limit kill stops only the
 * shell, and a signal or any other code is not understood, so the name stays taken.
 */
export function installFailureReleasesName(exitCode: number | string): boolean {
	if (exitCode === 3) return true;
	if (typeof exitCode !== 'string') return false;
	return exitCode !== 'ETIMEDOUT' && exitCode !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

async function runPrepare(request: MemoryKitPrepareRequest): Promise<MemoryKitResult> {
	const fallbackName = memoryAgentName(request.agentName);
	if (isWindows()) {
		return failure(fallbackName, 'Memory agents need bash and are not supported on Windows.');
	}
	const installScript = path.join(resolveMemoryKitDir(), 'install.sh');
	if (!fs.existsSync(installScript))
		return failure(fallbackName, `Memory kit not found at ${installScript}`);
	if (!fs.existsSync(request.cwd)) {
		return failure(fallbackName, `Working directory does not exist: ${request.cwd}`);
	}
	const claude = memoryKitProvider(request.toolType) === 'claude';
	const localProblem = claude ? claudeLocalProblem(request.cwd) : undefined;
	if (localProblem) return failure(fallbackName, localProblem);
	let memoryName: string;
	try {
		memoryName = reserveMemoryName(request.cwd, request.agentName);
	} catch (error) {
		return failure(fallbackName, error instanceof Error ? error.message : String(error));
	}
	const result = await execFileNoThrow(
		'bash',
		buildMemoryKitInstallArgs(installScript, request.cwd, memoryName, request.toolType),
		request.cwd,
		{
			timeout: INSTALL_TIMEOUT_MS,
			// The installer gives up waiting for another install's lock before our timeout,
			// so a busy project ends in its own failure (the name is released), not a kill.
			env: {
				...process.env,
				// `||`: an empty inherited value would read as unset (60 tries, past our timeout).
				MEMORY_KIT_LOCK_TRIES: process.env.MEMORY_KIT_LOCK_TRIES || INSTALL_LOCK_TRIES,
			},
		}
	);
	const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`.trim();
	if (result.exitCode !== 0) {
		logger.warn(`install failed for ${memoryName} (exit ${result.exitCode})`, LOG_CONTEXT, {
			output,
		});
		// Already inside this project's queue task: release directly (queueing would wait on itself).
		if (installFailureReleasesName(result.exitCode)) runRelease({ cwd: request.cwd, memoryName });
		return failure(
			memoryName,
			output.split('\n').filter(Boolean).pop() || 'Memory kit install failed',
			output
		);
	}
	if (claude) {
		try {
			const rules = fs.readFileSync(
				path.join(resolveMemoryKitDir(), 'templates', 'memory-rules.md'),
				'utf-8'
			);
			writeClaudeLocalRules(request.cwd, rules);
		} catch (error) {
			runRelease({ cwd: request.cwd, memoryName });
			return failure(memoryName, error instanceof Error ? error.message : String(error), output);
		}
	}
	return {
		success: true,
		memoryName,
		newSessionMessage: memoryAgentSessionMessage(memoryName),
		output,
	};
}

function runFinish(request: MemoryKitFinishRequest): MemoryKitResult {
	const { cwd, memoryName, agentId } = request;
	try {
		if (memoryName !== memoryAgentName(memoryName))
			throw new Error(`invalid memory name "${memoryName}"`);
		refuseSymlinkedMemoryPath(cwd, memoryName, '.agent-id');
		refuseSymlinkedMemoryPath(cwd, memoryName, '.reserved');
		const dir = path.join(agentsDir(cwd), memoryName);
		const owner = path.join(dir, '.agent-id');
		const reserved = path.join(dir, '.reserved');
		if (fs.existsSync(owner)) {
			const current = fs.readFileSync(owner, 'utf8').trim();
			if (current !== agentId)
				throw new Error(`memory name "${memoryName}" already belongs to another agent`);
		} else if (!fs.existsSync(reserved)) {
			throw new Error(`memory name "${memoryName}" was not reserved for a new agent`);
		} else {
			fs.writeFileSync(owner, `${agentId}\n`, { flag: 'wx' });
		}
		fs.rmSync(reserved, { force: true });
		writeMemoryCueSubscriptions(cwd, memoryName, agentId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`finish failed for ${memoryName}: ${message}`, LOG_CONTEXT);
		return failure(memoryName, message);
	}
	logger.info(`memory ready for ${memoryName} (${agentId}) in ${cwd}`, LOG_CONTEXT);
	return {
		success: true,
		memoryName,
		newSessionMessage: memoryAgentSessionMessage(memoryName),
		output: '',
	};
}

/** Give back a reservation whose agent was never created (its files go too). */
function runRelease(request: MemoryKitReleaseRequest): MemoryKitResult {
	const { cwd, memoryName } = request;
	try {
		if (memoryName !== memoryAgentName(memoryName))
			throw new Error(`invalid memory name "${memoryName}"`);
		refuseSymlinkedMemoryPath(cwd, memoryName);
		const dir = path.join(agentsDir(cwd), memoryName);
		if (fs.existsSync(path.join(dir, '.agent-id')) || !fs.existsSync(path.join(dir, '.reserved')))
			throw new Error(`memory name "${memoryName}" is not an unclaimed reservation`);
		fs.rmSync(dir, { recursive: true, force: true });
		const prompts = path.join(cwd, MAESTRO_DIR, 'memory', 'prompts');
		refuseSymlink(prompts);
		for (const p of ['heartbeat', 'dream']) {
			fs.rmSync(path.join(prompts, `${memoryName}-${p}.md`), { force: true });
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`release failed for ${memoryName}: ${message}`, LOG_CONTEXT);
		return failure(memoryName, message);
	}
	return { success: true, memoryName, output: '' };
}

const REQUEST_FIELDS = {
	prepare: ['cwd', 'agentName', 'toolType'],
	finish: ['cwd', 'memoryName', 'agentId'],
	release: ['cwd', 'memoryName'],
} as const;

/**
 * A request that does not have the shape its type promises is a bug in the caller (an IPC
 * handler handing over the wrong argument once looked like a failed install). It is logged
 * and reported as an internal error, and nothing on disk is touched.
 */
function malformedRequest(
	operation: keyof typeof REQUEST_FIELDS,
	request: unknown
): MemoryKitResult | undefined {
	const record =
		request !== null && typeof request === 'object'
			? (request as Record<string, unknown>)
			: undefined;
	const problems = record
		? REQUEST_FIELDS[operation].flatMap((field) => {
				const value = record[field];
				if (typeof value !== 'string')
					return [`${field}: ${value === undefined ? 'missing' : typeof value}`];
				if (!value) return [`${field}: empty`];
				if (field === 'cwd' && !path.isAbsolute(value)) return ['cwd: not an absolute path'];
				return [];
			})
		: [`request: ${request === null ? 'null' : typeof request}`];
	if (problems.length === 0) return undefined;
	const message = `internal error: malformed memory kit request (${operation}; ${problems.join(', ')})`;
	logger.error(message, LOG_CONTEXT);
	void captureMessage(message, 'error', { operation, problems });
	const memoryName = typeof record?.memoryName === 'string' ? record.memoryName : '';
	return failure(memoryName, message);
}

function queueKey(cwd: string): string {
	try {
		return fs.realpathSync(cwd);
	} catch {
		return cwd; // a missing folder is reported by the step itself
	}
}

export async function prepareMemoryKit(request: MemoryKitPrepareRequest): Promise<MemoryKitResult> {
	const malformed = malformedRequest('prepare', request);
	if (malformed) return malformed;
	return installQueue.enqueue(queueKey(request.cwd), () => runPrepare(request));
}

export async function finishMemoryKit(request: MemoryKitFinishRequest): Promise<MemoryKitResult> {
	const malformed = malformedRequest('finish', request);
	if (malformed) return malformed;
	return installQueue.enqueue(queueKey(request.cwd), async () => runFinish(request));
}

export async function releaseMemoryKit(request: MemoryKitReleaseRequest): Promise<MemoryKitResult> {
	const malformed = malformedRequest('release', request);
	if (malformed) return malformed;
	return installQueue.enqueue(queueKey(request.cwd), async () => runRelease(request));
}
