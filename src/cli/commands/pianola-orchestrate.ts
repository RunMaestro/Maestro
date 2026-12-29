/**
 * Pianola orchestration CLI commands.
 *
 * `pianola plan set|list|show` author and inspect task DAGs, and
 * `pianola orchestrate <planId>` runs the pure orchestration engine
 * (shared/pianola/pianola-orchestrator.ts) to completion. The engine, DAG, and
 * plan store already exist and are tested; this file is the I/O shell only:
 * reading plan JSON, the WebSocket round-trips for run state / history / agent
 * creation / dispatch, and console output. It mirrors pianola.ts (the watcher
 * shell) for the connect/SIGINT/loop/sleep/disconnect structure and the
 * Encore-flag gating, so a headless CLI cannot run autonomous behavior on an
 * install that has not opted in.
 *
 * The Encore gate is the shared one in `utils/encore-gate.ts`, so the
 * refusal reads the same as every other gated verb.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { planMarks } from '../../shared/pianola/plan-marks';
import { spawn } from 'child_process';
import { killProcessTreeNow } from '../../main/utils/processTree';
import { execFileNoThrow } from '../../shared/maestro-lib/launch/exec-file';
import { getAgentDefinition } from '../../shared/maestro-lib/providers/definitions';
import type { MemoryPacket } from '../../shared/pianola/memory';
import { repositoryOf } from '../../shared/pianola/turn/git';
import {
	applyReviewOutcomesToRun,
	buildExecutionReviewPrompt,
	buildReviewCliInvocation,
	chooseCrossFamilyReviewers,
	parseReviewCliOutput,
	parseReviewVerdict,
	SUPPORTED_REVIEW_PROVIDERS,
	type ReviewCliProvider,
	type ReviewerRunOutcome,
	type ReviewProviderCandidate,
} from '../../shared/pianola/pianola-review';
import { readAgentConfig, readLiveSessions, readSettingValue } from '../services/storage';
import { isEncoreEnabled, requireEncore } from '../utils/encore-gate';
import { failBare } from '../services/session-command';
import {
	readPianolaPlans,
	getPianolaPlan,
	upsertPianolaPlan,
	updatePianolaPlans,
	withPianolaPlanLock,
	readPianolaPrograms,
	readPianolaDecisions,
	readPianolaSupervisorTargets,
} from '../services/pianola-store';
import {
	appendAgentRunEvent,
	getAgentRun,
	updateAgentRun,
	upsertAgentRun,
	findActiveRunBySession,
	readAgentRuns,
} from '../services/agent-run-store';
import { MaestroClient } from '../services/maestro-client';
import { requestPianolaMemory } from './pianola-memory';
import { runDispatch } from './dispatch';
import {
	runOrchestratorIteration,
	initialOrchestratorState,
	type OrchestratorState,
	type OrchestratorDeps,
	type OrchestratorIterationResult,
	type PianolaTaskLedger,
} from '../../shared/pianola/pianola-orchestrator';
import {
	validatePlan,
	revisePlanTask,
	planProgress,
	type PianolaPlan,
	type PianolaTask,
	type PianolaTaskValidation,
} from '../../shared/pianola/pianola-tasks';
import {
	assertOneActivePlanPerProgram,
	type PianolaProgram,
} from '../../shared/pianola/pianola-programs';
import { drivenTaskState } from '../../shared/pianola/driven-task';
import type { DesktopAgentEntry } from '../../shared/desktopTabs';
import { generateUUID } from '../../shared/uuid';
import {
	checkFromVerdict,
	evaluateValidationWithBaseline,
	parsePersistedValidationBaseline,
	summarizeValidationBaseline,
	translatePianolaSandboxPath,
	validatePianolaVerdict,
	type PianolaSandboxObservation,
	type PianolaValidationBaseline,
} from '../../shared/pianola/pianola-validation';
import type { PianolaMessage, PianolaMessageRole } from '../../shared/pianola/types';
import { selectAgentForTask, type AgentCandidate } from '../../shared/pianola/pianola-agent-select';
import { getAgentCapabilities } from '../../shared/maestro-lib/providers/capabilities';
import { enrichWithAwaitingInput } from '../../shared/pianola/pianola-awaiting-detector';
import { classifyMessages } from '../../shared/pianola/pianola-classifier';
import { rateRisk } from '../../shared/pianola/pianola-risk';
import { AgentRunSignals } from '../../main/agent-run/signals';
import { pianolaTaskAgentRunId, type AgentRun, type AgentRunStatus } from '../../shared/agent-run';
import { tabProcessId } from '../../shared/maestro-lib/runtime/server-frames';
import { AGENT_CREATION_CLI_TIMEOUT_MS } from '../../shared/agentConstants';
import { isPathAtOrUnderRoot, normalizeWorktreePath } from '../../shared/worktreePaths';
import { exitIfMaestroNotRunning } from '../services/session-command';

const DEFAULT_INTERVAL_SECONDS = 5;
const DEFAULT_CONCURRENCY = 3;
const HISTORY_TAIL = 12;
// Memoize the desktop session list for this long so the many getRunState calls
// in one orchestration iteration reuse a single round-trip.
const SESSION_LIST_TTL_MS = 2000;
// Only these responses establish that the prompt did not cross the delivery boundary.
const UNDISPATCHED_CODES = new Set([
	'INVALID_OPTIONS',
	'FORCE_NOT_ALLOWED',
	'AGENT_NOT_FOUND',
	'SESSION_NOT_FOUND',
	'DISPATCH_REFUSED',
	'UNSUPPORTED',
	'MAESTRO_NOT_RUNNING',
]);
const SANDBOX_LAUNCH_GRACE_SECONDS = 60;

class SandboxRunnerConfigurationError extends Error {}

/** Resolve relative to the bundled CLI, never the caller's working directory. */
export function resolvePianolaSandboxRunner(
	cliDir = __dirname,
	platform = process.platform
): string[] {
	const candidates = [
		path.resolve(cliDir, 'scripts/pianola-sandbox/sandbox_runner.py'),
		// Repository fallback for development builds without copied resources.
		path.resolve(cliDir, '../../scripts/pianola-sandbox/sandbox_runner.py'),
		// Unbundled source execution (src/cli/commands).
		path.resolve(cliDir, '../../../scripts/pianola-sandbox/sandbox_runner.py'),
	];
	for (const candidate of candidates) {
		try {
			if (!fs.statSync(candidate).isFile()) continue;
			fs.accessSync(candidate, fs.constants.R_OK);
			return platform === 'win32'
				? ['wsl.exe', '--exec', 'python3', translatePianolaSandboxPath(candidate)]
				: ['python3', candidate];
		} catch {
			continue;
		}
	}
	throw new SandboxRunnerConfigurationError(
		'Cannot locate sandbox_runner.py beside the CLI or in its repository; configure pianola.sandboxRunner with a readable runner argv prefix'
	);
}

function sandboxRunnerPrefix(): string[] {
	const configured = readSettingValue('pianola.sandboxRunner');
	if (configured === undefined || configured === null) return resolvePianolaSandboxRunner();
	if (
		!Array.isArray(configured) ||
		!configured.length ||
		configured.some((part) => typeof part !== 'string' || !part)
	) {
		throw new SandboxRunnerConfigurationError(
			'Invalid pianola.sandboxRunner: expected a non-empty argv prefix'
		);
	}
	return configured as string[];
}

interface CreateSessionResult {
	success?: boolean;
	sessionId?: string;
	error?: string;
}

export interface DesktopSessionEntry {
	tabId: string;
	sessionId: string;
	agentId: string;
	toolType: string;
	state: 'idle' | 'busy' | 'unknown';
	active?: boolean;
}

interface DesktopSessionsList {
	success?: boolean;
	error?: string;
	sessions?: DesktopSessionEntry[];
	owners?: DesktopAgentEntry[];
}

interface RawHistoryMessage {
	id: string;
	role: PianolaMessageRole;
	source?: string;
	content: string;
	timestamp: string;
}

interface SessionHistoryResult {
	success?: boolean;
	error?: string;
	messages?: RawHistoryMessage[];
	agentId?: string;
	projectPath?: string;
}

/** Exit with a clear message if the Pianola Encore feature is disabled. */
function ensurePianolaEnabled(json?: boolean): void {
	requireEncore('pianola', json);
}

/**
 * Non-throwing Encore check, re-read each iteration so revoking consent in
 * Settings halts an in-flight orchestrate run (the startup guard only runs once).
 */
function pianolaEnabledNow(): boolean {
	return isEncoreEnabled('pianola');
}

/** Repair permission is separate from enabling Pianola. Re-read each action
 * so revocation takes effect without restarting the orchestrator. Legacy
 * encoreFeatures.autopilot never grants this explicit permission. */
function autopilotEnabledNow(): boolean {
	return pianolaEnabledNow() && readSettingValue('pianolaAutoFixEnabled') === true;
}

/**
 * Summarize concrete failing checks and open review findings from an AgentRun so
 * escalation messages and fix prompts state what is actually wrong.
 */
export function summarizeRunFailures(run: AgentRun | null | undefined, maxChars = 900): string {
	if (!run) return '';
	const parts: string[] = [];
	const failedChecks = (run.checks ?? []).filter(
		(check) => check.status === 'failed' || check.status === 'error'
	);
	for (const check of failedChecks.slice(0, 4)) {
		const summary = check.summary?.trim() || `status ${check.status}`;
		parts.push(`Check "${check.name}" (${check.status}): ${summary}`);
	}
	const openFindings = (run.reviews ?? []).filter((finding) => finding.status === 'open');
	for (const finding of openFindings.slice(0, 6)) {
		const where = finding.file
			? `${finding.file}${finding.line ? `:${finding.line}` : ''}`
			: finding.category;
		parts.push(`[${finding.severity}] ${where}: ${finding.message}`);
	}
	const joined = parts.join(' | ');
	return joined.length > maxChars ? `${joined.slice(0, maxChars)}...` : joined;
}

/**
 * Build a concrete repair prompt carrying exact failing check outputs and open
 * review findings. Never tells the worker to record or grade its own acceptance run.
 */
export function buildOrchestratorFixPrompt(
	task: Pick<PianolaTask, 'title' | 'prompt' | 'error' | 'requiredChecks'>,
	ledger: Pick<PianolaTaskLedger, 'runId' | 'openFindings' | 'failureSummary'>,
	run?: AgentRun | null
): string {
	const sections: string[] = [`Original task (${task.title}):\n${task.prompt.slice(0, 2500)}`];

	const failedChecks = (run?.checks ?? []).filter(
		(check) => check.status === 'failed' || check.status === 'error'
	);
	if (failedChecks.length > 0) {
		const lines = failedChecks.slice(0, 6).map((check, idx) => {
			const header = `${idx + 1}. ${check.name} (${check.status})${check.command ? ` [${check.command}]` : ''}`;
			const detail = check.summary?.trim() ? `\n   ${check.summary.trim().slice(0, 1400)}` : '';
			return `${header}${detail}`;
		});
		sections.push(`Failing validation checks:\n${lines.join('\n')}`);
	}

	const openFindings = (run?.reviews ?? []).filter((finding) => finding.status === 'open');
	if (openFindings.length > 0) {
		const lines = openFindings.slice(0, 10).map((finding, idx) => {
			const loc = finding.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ''})` : '';
			const meta = (finding.metadata ?? {}) as {
				command?: string;
				observed?: string;
				expected?: string;
			};
			const extras = [
				meta.command ? `   Command: ${meta.command}` : '',
				meta.observed ? `   Observed: ${meta.observed}` : '',
				meta.expected || finding.suggestedFix
					? `   Expected/Fix: ${meta.expected ?? finding.suggestedFix}`
					: '',
			]
				.filter(Boolean)
				.join('\n');
			return `${idx + 1}. [${finding.severity}]${loc} ${finding.message}${extras ? `\n${extras}` : ''}`;
		});
		sections.push(`Open review findings (${openFindings.length}):\n${lines.join('\n')}`);
	}

	if (failedChecks.length === 0 && openFindings.length === 0) {
		const fallback = ledger.failureSummary?.trim() || task.error?.trim();
		if (fallback) {
			sections.push(`Last error/failure:\n${fallback.slice(0, 1400)}`);
		} else if (ledger.openFindings && ledger.openFindings > 0) {
			sections.push(`Open review findings reported on ledger: ${ledger.openFindings}.`);
		}
	}

	const required = (task.requiredChecks ?? []).join(', ');
	sections.push(
		[
			'Find the root cause of every issue above, fix it cleanly on this branch, run the affected tests locally to verify, and commit with a clean tree.',
			ledger.runId ? `Acceptance run reference (orchestrator-managed): ${ledger.runId}.` : '',
			required ? `Required acceptance checks that the orchestrator will re-run: ${required}.` : '',
			'Do not attempt to edit or record acceptance run verdicts directly; the orchestrator re-validates and re-reviews independently once you stop.',
		]
			.filter(Boolean)
			.join(' ')
	);

	return sections.join('\n\n');
}

/** Project a captured AgentRun into the engine's ledger view (F8 / ISC-8.3). */
function ledgerForTask(task: PianolaTask): PianolaTaskLedger | undefined {
	const execution = capturedRunForTask(task);
	const followsContinuation =
		task.status === 'running' &&
		task.runId === task.executionRunId &&
		execution &&
		execution.id !== task.executionRunId;
	const run = followsContinuation ? execution : task.runId ? getAgentRun(task.runId) : execution;
	if (!run) return undefined;
	const openFindings = run.reviews.filter((r) => r.status === 'open');
	const openCriticalOrHigh = openFindings.filter(
		(r) => r.severity === 'critical' || r.severity === 'high'
	).length;
	const checks = run.checks ?? [];
	const required = task.requiredChecks ?? [];
	const missing = required.some((name) => !checks.some((check) => check.name === name));
	const checksPending =
		missing || checks.some((check) => check.status === 'pending' || check.status === 'running');
	const checksPassed = missing
		? false
		: checks.length === 0
			? undefined
			: checks.every((c) => c.status === 'passed');
	const failureSummary = summarizeRunFailures(run);
	return {
		runId: run.id,
		executionRunId: execution?.id,
		executionFailed:
			!!execution &&
			(['failed', 'cancelled', 'discarded'].includes(execution.status) ||
				!!execution.metadata?.agentError),
		executionComplete:
			!!execution &&
			execution.metadata?.completedAt !== undefined &&
			(execution.status === 'completed' ||
				execution.status === 'needs_review' ||
				execution.metadata?.outcome === 'completed' ||
				execution.metadata?.outcome === 'completed-with-warning'),
		transcriptSettled:
			typeof execution?.metadata?.answerTail === 'string' && !!execution.metadata.answerTail.trim(),
		checksPassed,
		checksPending,
		openCriticalOrHighFindings: openCriticalOrHigh,
		openFindings: openFindings.length,
		...(failureSummary ? { failureSummary } : {}),
		pullRequestUrl: run.pullRequest?.url,
		merged: run.merge?.status === 'merged',
	};
}

/** Append an audit-before-action ledger event for an autonomous F8 action
 *  (ISC-8.9): the record is written BEFORE the action is attempted, so an
 *  auto-fix or auto-merge always leaves a trail even if the action then fails. */
function auditAgentRunAction(
	runId: string | undefined,
	action: string,
	detail: Record<string, unknown>
): void {
	if (!runId) return;
	const now = Date.now();
	try {
		appendAgentRunEvent({
			id: `evt_${runId}_audit_${action}_${now}`,
			runId,
			timestamp: now,
			type: 'audit',
			message: `autonomous ${action}`,
			data: { action, ...detail },
		});
	} catch {
		// Audit is best-effort; never break the orchestration loop on a log failure.
	}
}

/** Single-quote one argument for a POSIX shell (`'` becomes `'\''`). */
function quoteForPosixShell(value: string): string {
	return "'" + value.replace(/'/g, "'\\''") + "'";
}

function quoteForWindowsCommandLine(value: string): string {
	if (!/[\s"]/.test(value)) return value;
	return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/** Shell-mode WSL needs POSIX quotes without Node adding a second Windows quoting layer. */
export function sandboxLaunchOptions(
	launcher: string,
	args: readonly string[],
	prefix: readonly string[] = []
): { args: string[]; windowsVerbatimArguments: boolean } {
	const crossesWsl = /(^|[\\/])wsl(\.exe)?$/i.test(launcher);
	if (!crossesWsl) return { args: [...prefix, ...args], windowsVerbatimArguments: false };
	const separator = prefix.indexOf('--');
	const options = separator >= 0 ? prefix.slice(0, separator) : prefix;
	const directExec = options.some(
		(value, index) =>
			value === '--exec' ||
			value === '-e' ||
			(value === '--shell-type' && options[index + 1] === 'none')
	);
	if (directExec) return { args: [...prefix, ...args], windowsVerbatimArguments: false };
	return {
		args:
			separator >= 0
				? [
						...prefix.slice(0, separator + 1).map(quoteForWindowsCommandLine),
						...prefix.slice(separator + 1).map(quoteForPosixShell),
						...args.map(quoteForPosixShell),
					]
				: [...prefix.map(quoteForWindowsCommandLine), ...args.map(quoteForPosixShell)],
		windowsVerbatimArguments: true,
	};
}

async function runSandbox(
	task: PianolaTask,
	trustedRoot: string
): Promise<PianolaSandboxObservation> {
	const spec = task.validation!;
	const prefix = sandboxRunnerPrefix();
	const runnerArgs = [
		'--workspace',
		translatePianolaSandboxPath(spec.target),
		'--trusted-root',
		translatePianolaSandboxPath(trustedRoot),
		'--timeout',
		String(spec.timeoutSeconds ?? 120),
		// Leads name artifacts relative to the root; the runner wants absolute sandbox paths.
		...(spec.artifacts ?? []).flatMap((artifact) => [
			'--artifact',
			translatePianolaSandboxPath(
				/^[a-zA-Z]:[\\/]|^\//.test(artifact)
					? artifact
					: `${spec.target.replace(/[\\/]+$/, '')}/${artifact}`
			),
		]),
		'--',
		...spec.command,
	];
	const launch = sandboxLaunchOptions(prefix[0], runnerArgs, prefix.slice(1));
	return new Promise((resolve) => {
		const child = spawn(prefix[0], launch.args, {
			windowsHide: true,
			windowsVerbatimArguments: launch.windowsVerbatimArguments,
		});
		let stdout = '';
		let stderr = '';
		const wallSeconds = (spec.timeoutSeconds ?? 120) + SANDBOX_LAUNCH_GRACE_SECONDS;
		let settled = false;
		const finish = (observation: PianolaSandboxObservation): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(observation);
		};
		const timer = setTimeout(() => {
			if (child.pid) killProcessTreeNow(child.pid, { label: 'Pianola sandbox launcher' });
			finish({
				observed: false,
				returncode: null,
				stdout,
				stderr,
				timedOut: true,
				error: `Sandbox launcher exceeded wall-clock ceiling of ${wallSeconds}s (validation timeout plus launch grace)`,
			});
		}, wallSeconds * 1000);
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on('error', (error) =>
			finish({
				observed: false,
				returncode: null,
				stdout: '',
				stderr,
				timedOut: false,
				error: error.message,
			})
		);
		child.on('close', (code) => {
			if (settled) return;
			try {
				if (!stdout.trim()) {
					// The runner never printed an observation: wsl.exe or python refused to start.
					throw new Error(`runner exited ${code ?? 'null'} with no output`);
				}
				const observation = JSON.parse(stdout.trim()) as PianolaSandboxObservation;
				if (
					typeof observation.observed !== 'boolean' ||
					typeof observation.stderr !== 'string' ||
					typeof observation.timedOut !== 'boolean' ||
					(observation.returncode !== null && typeof observation.returncode !== 'number')
				)
					throw new Error('Invalid sandbox observation');
				finish(observation);
			} catch (error) {
				const detail = stderr.trim().slice(-300);
				finish({
					observed: false,
					returncode: null,
					stdout,
					stderr,
					timedOut: false,
					error: `Sandbox runner returned no valid JSON observation (${error instanceof Error ? error.message : String(error)})${detail ? `: ${detail}` : ''}`,
				});
			}
		});
	});
}

export function checkoutKey(p: string): string {
	const normalized = normalizeWorktreePath(path.resolve(p));
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function sameCheckoutPath(a: string, b: string): boolean {
	return checkoutKey(a) === checkoutKey(b);
}

function isSameOrInsideCheckout(root: string, candidate: string): boolean {
	return isPathAtOrUnderRoot(checkoutKey(candidate), checkoutKey(root));
}

function isAbsoluteOrDrivePath(p: string): boolean {
	return path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

/**
 * Rebase a task's validation workspace target and any absolute artifacts inside
 * `originalCwd` so independent validation inspects the isolated worktree checkout.
 */
export function rebaseTaskValidationForWorktree(
	validation: PianolaTaskValidation | undefined,
	originalCwd: string,
	worktreeCwd: string
): PianolaTaskValidation | undefined {
	if (!validation || sameCheckoutPath(originalCwd, worktreeCwd)) return validation;
	const rebasePath = (target: string): string => {
		if (!isAbsoluteOrDrivePath(target)) {
			return path.resolve(worktreeCwd, target);
		}
		if (!isSameOrInsideCheckout(originalCwd, target)) return target;
		const rel = path.relative(path.resolve(originalCwd), path.resolve(target));
		return rel ? path.join(worktreeCwd, rel) : worktreeCwd;
	};
	const nextTarget = rebasePath(validation.target);
	const nextArtifacts = validation.artifacts?.map((artifact) =>
		isAbsoluteOrDrivePath(artifact) && isSameOrInsideCheckout(originalCwd, artifact)
			? rebasePath(artifact)
			: artifact
	);
	return {
		...validation,
		target: nextTarget,
		...(nextArtifacts !== undefined ? { artifacts: nextArtifacts } : {}),
	};
}

/**
 * Whether another task in the current plan or same-iteration checkout claims is
 * already bound to `targetCwd`.
 */
export function siblingUsesCheckout(
	tasks: readonly Pick<PianolaTask, 'id' | 'status' | 'agentId' | 'cwd'>[],
	claimedCwds: ReadonlyMap<string, string>,
	taskId: string,
	targetCwd: string,
	fallbackCwd = process.cwd()
): boolean {
	const key = checkoutKey(targetCwd);
	const claimedBy = claimedCwds.get(key);
	if (claimedBy && claimedBy !== taskId) return true;
	return tasks.some(
		(other) =>
			other.id !== taskId &&
			(other.status === 'running' || other.status === 'fixing' || !!other.agentId) &&
			sameCheckoutPath(other.cwd || fallbackCwd, targetCwd)
	);
}

/**
 * Choose a local non-Pianola parent agent at `targetCwd` whose effective root
 * parent uses `requestedToolType`, because `create_worktree_session` inherits
 * the root parent's provider.
 */
export function resolveWorktreeParentOwner(
	owners: readonly Pick<
		DesktopAgentEntry,
		'id' | 'cwd' | 'parentSessionId' | 'isPianola' | 'remote'
	>[],
	desktopSessions: readonly Pick<DesktopSessionEntry, 'agentId' | 'toolType'>[],
	liveSessions: readonly { id: string; toolType?: string; parentSessionId?: string }[],
	targetCwd: string,
	requestedToolType: string
): Pick<DesktopAgentEntry, 'id' | 'cwd' | 'parentSessionId' | 'isPianola' | 'remote'> | undefined {
	const ownerById = new Map(owners.map((owner) => [owner.id, owner]));
	const toolTypeByAgentId = new Map<string, string>();
	for (const session of liveSessions) {
		if (session.toolType) toolTypeByAgentId.set(session.id, session.toolType);
	}
	for (const entry of desktopSessions) {
		if (entry.toolType) toolTypeByAgentId.set(entry.agentId, entry.toolType);
	}

	const rootParentIdOf = (startId: string): string => {
		let currentId = startId;
		const seen = new Set<string>([currentId]);
		for (;;) {
			const ownerParent = ownerById.get(currentId)?.parentSessionId;
			const liveParent = liveSessions.find((s) => s.id === currentId)?.parentSessionId;
			const nextParent = ownerParent || liveParent;
			if (!nextParent || seen.has(nextParent)) return currentId;
			seen.add(nextParent);
			currentId = nextParent;
		}
	};

	return owners.find((owner) => {
		if (owner.isPianola || owner.remote !== false || !owner.cwd) return false;
		if (!sameCheckoutPath(owner.cwd, targetCwd)) return false;
		const rootId = rootParentIdOf(owner.id);
		return toolTypeByAgentId.get(rootId) === requestedToolType;
	});
}

/**
 * Resolve the sandbox `--trusted-root` for a task. Program tasks stay anchored
 * to `program.root`, except when the task is bound to a verified Maestro worktree
 * child session whose ancestor resides inside `program.root`.
 */
export function resolveValidationTrustedRoot(
	plan: Pick<PianolaPlan, 'programId'> | undefined,
	task: Pick<PianolaTask, 'agentId' | 'cwd'>,
	programs: readonly Pick<PianolaProgram, 'id' | 'root'>[],
	owners: readonly Pick<DesktopAgentEntry, 'id' | 'cwd' | 'parentSessionId'>[]
): string | undefined {
	if (!plan?.programId) return task.cwd;
	const programRoot = programs.find((program) => program.id === plan.programId)?.root;
	if (!programRoot) return undefined;
	if (task.agentId && task.cwd) {
		const ownerById = new Map(owners.map((owner) => [owner.id, owner]));
		const agent = ownerById.get(task.agentId);
		if (agent?.parentSessionId && agent.cwd && sameCheckoutPath(agent.cwd, task.cwd)) {
			const seen = new Set<string>([agent.id]);
			let parentId: string | null | undefined = agent.parentSessionId;
			while (parentId && !seen.has(parentId)) {
				seen.add(parentId);
				const parent = ownerById.get(parentId);
				if (!parent) break;
				if (parent.cwd && isSameOrInsideCheckout(programRoot, parent.cwd)) {
					return agent.cwd;
				}
				parentId = parent.parentSessionId;
			}
		}
	}
	return programRoot;
}

async function captureReviewedCommit(cwd: string | undefined): Promise<{
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
	repo?: string;
}> {
	if (!cwd) return {};
	const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
	const [statusRes, headRes, topRes, repo] = await Promise.all([
		execFileNoThrow('git', ['status', '--porcelain'], cwd, { timeout: 5_000, env: gitEnv }),
		execFileNoThrow('git', ['rev-parse', 'HEAD'], cwd, { timeout: 5_000, env: gitEnv }),
		execFileNoThrow('git', ['rev-parse', '--show-toplevel'], cwd, { timeout: 5_000, env: gitEnv }),
		repositoryOf(cwd).catch(() => null),
	]);
	if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0 || headRes.exitCode !== 0) {
		return {};
	}
	const reviewedCommit = headRes.stdout.trim();
	if (!/^[0-9a-f]{40}$/i.test(reviewedCommit)) return {};
	return {
		reviewedCommit,
		...(repo?.branch ? { branch: repo.branch } : {}),
		...(repo?.main ? { baseBranch: repo.main } : {}),
		...(topRes.exitCode === 0 && topRes.stdout.trim() ? { repo: topRes.stdout.trim() } : {}),
	};
}

async function validateTask(
	planId: string,
	task: PianolaTask,
	owners?: readonly Pick<DesktopAgentEntry, 'id' | 'cwd' | 'parentSessionId'>[],
	baselineObservation?: PianolaSandboxObservation | PianolaValidationBaseline | null,
	options?: { reviewRequired?: boolean }
) {
	const spec = task.validation!;
	const runId = resolvePianolaRunId(planId, task);
	const plan = getPianolaPlan(planId);
	const effectiveOwners =
		owners && (!task.agentId || owners.some((owner) => owner.id === task.agentId))
			? owners
			: readLiveSessions().map((session) => ({
					id: session.id,
					cwd: session.cwd,
					parentSessionId: session.parentSessionId ?? null,
				}));
	const trustedRoot = resolveValidationTrustedRoot(
		plan ?? undefined,
		task,
		readPianolaPrograms(),
		effectiveOwners
	);
	const startedAt = Date.now();
	const preflight = validatePianolaVerdict(spec, {
		observed: false,
		returncode: null,
		stdout: '',
		stderr: '',
		timedOut: false,
		error: null,
		...(!trustedRoot?.trim()
			? {
					policyViolation:
						'Validation trusted-root policy requires a declared program root or standalone task cwd',
				}
			: {}),
	});
	// Capture the clean HEAD before running validation so a commit created mid-run
	// can never be stamped as validated.
	const beforeCommitInfo =
		preflight.verdict === 'failed' ? {} : await captureReviewedCommit(task.cwd);
	const observation = preflight.verdict === 'failed' ? null : await runSandbox(task, trustedRoot!);
	let evaluated: {
		verdict: 'verified' | 'failed' | 'unknown';
		reason: string;
		newFailures: string[];
	};
	const baselineAlreadyFailed = Boolean(
		baselineObservation &&
		('observed' in baselineObservation
			? baselineObservation.observed && baselineObservation.returncode !== 0
			: baselineObservation.verdict === 'failed')
	);
	if (!observation) {
		evaluated = { ...preflight, newFailures: [] };
	} else {
		const initial = evaluateValidationWithBaseline({
			spec,
			after: observation,
			baseline: baselineObservation,
		});
		// When baseline already failed and new failures appeared, rerun once to filter flakes.
		if (initial.verdict === 'failed' && baselineAlreadyFailed && initial.newFailures.length > 0) {
			const rerun = await runSandbox(task, trustedRoot!);
			evaluated = evaluateValidationWithBaseline({
				spec,
				after: observation,
				baseline: baselineObservation,
				rerun,
			});
		} else {
			evaluated = initial;
		}
	}
	const { verdict: evaluatedVerdict, reason: evaluatedReason } = evaluated;
	const afterCommitInfo =
		evaluatedVerdict === 'verified' ? await captureReviewedCommit(task.cwd) : {};
	const checkoutMutatedDuringValidation =
		evaluatedVerdict === 'verified' &&
		Boolean(beforeCommitInfo.reviewedCommit) &&
		afterCommitInfo.reviewedCommit !== beforeCommitInfo.reviewedCommit;
	const verdict = checkoutMutatedDuringValidation ? 'unknown' : evaluatedVerdict;
	const reason = checkoutMutatedDuringValidation
		? 'Task checkout changed during validation; re-validation required.'
		: evaluatedReason;
	const check = checkFromVerdict(verdict, reason, spec.command, startedAt, Date.now());
	let run = getAgentRun(runId);
	if (!run) {
		upsertPianolaTaskRun(planId, task, taskRunStatus(task, 'running'), 'pianola.validation');
		run = getAgentRun(runId);
	}
	if (!run) throw new Error('Could not create Agent Run for validation');
	const verifiedCleanCommit =
		verdict === 'verified' &&
		beforeCommitInfo.reviewedCommit &&
		afterCommitInfo.reviewedCommit === beforeCommitInfo.reviewedCommit
			? beforeCommitInfo.reviewedCommit
			: undefined;
	const commitBranch = afterCommitInfo.branch ?? beforeCommitInfo.branch;
	const commitBaseBranch = afterCommitInfo.baseBranch ?? beforeCommitInfo.baseBranch;
	const commitRepo = afterCommitInfo.repo ?? beforeCommitInfo.repo;
	const now = Date.now();
	const persistedBaseline =
		baselineObservation && !('observed' in baselineObservation) ? baselineObservation : undefined;
	const applyValidationPatch = (current: typeof run) => {
		const reviewRequired = Boolean(options?.reviewRequired || current.metadata?.reviewRequired);
		const priorReviewedCommit =
			typeof current.metadata?.reviewedCommit === 'string'
				? current.metadata.reviewedCommit.trim()
				: undefined;
		const preservesAcceptedReview =
			verdict === 'verified' &&
			Boolean(verifiedCleanCommit) &&
			current.metadata?.reviewStatus === 'accepted' &&
			priorReviewedCommit?.toLowerCase() === verifiedCleanCommit!.toLowerCase() &&
			!(current.reviews ?? []).some((finding) => finding.status === 'open');
		const nextReviewedCommit = reviewRequired
			? preservesAcceptedReview
				? verifiedCleanCommit
				: undefined
			: verifiedCleanCommit;
		const nextReviewStatus = reviewRequired
			? preservesAcceptedReview
				? 'accepted'
				: 'pending'
			: current.metadata?.reviewStatus;
		const nextMetadata: Record<string, unknown> = {
			...current.metadata,
			pianola: current.metadata?.pianola ?? {
				planId,
				taskId: task.id,
				taskStatus: task.status,
			},
			validatedCommit: verifiedCleanCommit,
			reviewedCommit: nextReviewedCommit,
			...(reviewRequired ? { reviewRequired: true, reviewStatus: nextReviewStatus } : {}),
			...(persistedBaseline && !current.metadata?.validationBaseline
				? { validationBaseline: persistedBaseline }
				: {}),
			newFailures:
				verdict === 'verified'
					? undefined
					: evaluated.newFailures.length > 0
						? evaluated.newFailures
						: undefined,
		};
		return {
			...current,
			updatedAt: now,
			...(commitBranch ? { branch: commitBranch } : {}),
			...(commitBaseBranch ? { baseBranch: commitBaseBranch } : {}),
			...(commitRepo ? { repo: commitRepo } : {}),
			checks: [...current.checks.filter((entry) => entry.name !== check.name), check],
			metadata: nextMetadata,
		};
	};
	if (!updateAgentRun(runId, applyValidationPatch)) {
		upsertAgentRun(applyValidationPatch(run));
	}
	appendAgentRunEvent({
		id: `evt_${runId}_check_${Date.now()}`,
		runId,
		timestamp: Date.now(),
		type: 'check',
		message: reason,
		data: { verdict, check },
	});
	auditAgentRunAction(runId, 'validate', {
		verdict,
		reason,
		attempt: (task.validationUnknownAttempts ?? 0) + 1,
	});
	return { verdict, reason, check, runId };
}

const REVIEW_TIMEOUT_MS = 180_000;

/** Locate an executable on PATH without spawning a shell subprocess. */
function resolveExecutableOnPath(binaryName: string): string | null {
	if (!binaryName) return null;
	if (path.isAbsolute(binaryName)) {
		return fs.existsSync(binaryName) ? binaryName : null;
	}
	const pathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
	const isWin = process.platform === 'win32';
	const extensions = isWin
		? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
				.split(';')
				.map((ext) => ext.trim())
				.filter(Boolean)
		: [''];
	const hasExt = isWin && /\.[a-z0-9]+$/i.test(binaryName);
	for (const dir of pathEntries) {
		const candidates = hasExt ? [binaryName] : extensions.map((ext) => `${binaryName}${ext}`);
		for (const file of candidates) {
			const full = path.join(dir, file);
			try {
				fs.accessSync(full, isWin ? fs.constants.F_OK : fs.constants.X_OK);
				if (fs.statSync(full).isFile()) return full;
			} catch {
				// Continue searching PATH.
			}
		}
	}
	return null;
}

function readConfiguredProviderModel(providerId: string | undefined): string | undefined {
	if (!providerId) return undefined;
	try {
		const model = readAgentConfig(providerId).model;
		return typeof model === 'string' && model.trim() ? model.trim() : undefined;
	} catch {
		return undefined;
	}
}

function resolveCliReviewCandidates(explicitList?: string): {
	candidates: ReviewProviderCandidate[];
	invalidIds: string[];
	missingBinaries: string[];
} {
	const rawIds = explicitList
		? explicitList
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean)
		: [...SUPPORTED_REVIEW_PROVIDERS];
	const candidates: ReviewProviderCandidate[] = [];
	const invalidIds: string[] = [];
	const missingBinaries: string[] = [];
	for (const id of rawIds) {
		if (!(SUPPORTED_REVIEW_PROVIDERS as readonly string[]).includes(id)) {
			invalidIds.push(id);
			continue;
		}
		const binaryName = getAgentDefinition(id)?.binaryName ?? id;
		const resolvedPath = resolveExecutableOnPath(binaryName);
		if (!resolvedPath) {
			missingBinaries.push(`${id} (${binaryName})`);
			continue;
		}
		const configuredModel = readConfiguredProviderModel(id);
		candidates.push({
			id,
			path: resolvedPath,
			...(configuredModel ? { model: configuredModel } : {}),
		});
	}
	return { candidates, invalidIds, missingBinaries };
}

async function runSingleCliReview(
	candidate: ReviewProviderCandidate,
	prompt: string,
	scratchDir: string
): Promise<ReviewerRunOutcome> {
	const provider = candidate.id as ReviewCliProvider;
	const binaryPath = candidate.path || getAgentDefinition(provider)?.binaryName || provider;
	const def = getAgentDefinition(provider);
	const caps = getAgentCapabilities(provider);
	const usesPromptFile = caps.supportsPromptViaStdin === false && Boolean(def?.promptFileArgs);
	const promptFilePath = usesPromptFile
		? path.join(os.tmpdir(), `maestro-pianola-review-prompt-${generateUUID()}.txt`)
		: undefined;
	const invocation = buildReviewCliInvocation(provider, binaryPath, prompt, candidate.model, {
		...(promptFilePath ? { promptFilePath } : {}),
	});
	try {
		if (invocation.promptFile) {
			await fs.promises.writeFile(invocation.promptFile.path, invocation.promptFile.content, {
				encoding: 'utf8',
				mode: 0o600,
			});
		}
		let lastError = 'Reviewer produced no verdict';
		for (let attempt = 0; attempt < 2; attempt++) {
			const res = await execFileNoThrow(invocation.command, invocation.args, scratchDir, {
				timeout: REVIEW_TIMEOUT_MS,
				...(invocation.input !== undefined ? { input: invocation.input } : {}),
				env: { ...process.env, ...invocation.env },
			});
			if (res.exitCode !== 0) {
				lastError = `${provider} exited ${res.exitCode}: ${(res.stderr || res.stdout).trim().slice(-240)}`;
				continue;
			}
			try {
				const parsedOutput = parseReviewCliOutput(provider, res.stdout);
				const checked = parseReviewVerdict(parsedOutput.content, {
					requireObservedToolCall: parsedOutput.tracksToolCalls,
					observedToolCalls: parsedOutput.toolCallCount,
				});
				if (checked.ok) {
					return { ok: true, reviewer: provider, verdict: checked.verdict };
				}
				lastError = checked.error;
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
			}
		}
		return { ok: false, reviewer: provider, error: lastError };
	} finally {
		if (invocation.promptFile) {
			await fs.promises.rm(invocation.promptFile.path, { force: true }).catch(() => undefined);
		}
	}
}

async function computeReviewDiff(
	cwd: string,
	headSha: string,
	mainBranch: string | null | undefined,
	gitEnv: NodeJS.ProcessEnv
): Promise<string> {
	const ranges = [
		...(mainBranch ? [`origin/${mainBranch}...${headSha}`, `${mainBranch}...${headSha}`] : []),
		`${headSha}~1...${headSha}`,
	];
	for (const range of ranges) {
		const res = await execFileNoThrow('git', ['diff', '--no-ext-diff', range], cwd, {
			timeout: 10_000,
			env: gitEnv,
		});
		if (res.exitCode === 0 && res.stdout.trim()) return res.stdout;
	}
	const fallback = await execFileNoThrow('git', ['diff', '--no-ext-diff', 'HEAD'], cwd, {
		timeout: 10_000,
		env: gitEnv,
	});
	return fallback.stdout.trim() || '(no diff output available)';
}

function resolveWorkerModel(
	task: PianolaTask,
	run: ReturnType<typeof getAgentRun>,
	capturedRun?: ReturnType<typeof getAgentRun>
): string | undefined {
	if (typeof capturedRun?.model === 'string' && capturedRun.model.trim()) {
		return capturedRun.model.trim();
	}
	if (typeof run?.model === 'string' && run.model.trim()) {
		return run.model.trim();
	}
	const live = task.agentId
		? readLiveSessions().find((session) => session.id === task.agentId)
		: undefined;
	if (typeof live?.customModel === 'string' && live.customModel.trim()) {
		return live.customModel.trim();
	}
	return readConfiguredProviderModel(task.agentType ?? live?.toolType);
}

/**
 * Run up to two independent cross-family reviewers against separate disposable
 * worktrees of the task's exact clean HEAD commit, apply reproduced blocking
 * findings (and non-blocking minor notes) onto the task's acceptance AgentRun,
 * and stamp `reviewedCommit` only when accepted and HEAD has not moved.
 */
async function reviewTaskIndependently(
	planId: string,
	task: PianolaTask,
	candidates: readonly ReviewProviderCandidate[],
	capturedRun?: ReturnType<typeof getAgentRun>,
	options?: { validationRequired?: boolean }
): Promise<{ verdict: 'accept' | 'fix' | 'unavailable'; reason: string }> {
	const runId = resolvePianolaRunId(planId, task);
	let run = getAgentRun(runId);
	if (!run) {
		upsertPianolaTaskRun(planId, task, taskRunStatus(task, 'running'), 'pianola.review');
		run = getAgentRun(runId);
	}
	if (!run) return { verdict: 'unavailable', reason: 'Could not open AgentRun for review.' };

	const markReviewState = (
		reviewStatus: 'pending' | 'unavailable' | 'changes_requested' | 'accepted',
		extraMetadata?: Record<string, unknown>
	) => {
		const now = Date.now();
		const patch = (current: NonNullable<typeof run>) => ({
			...current,
			updatedAt: now,
			metadata: {
				...current.metadata,
				pianola: current.metadata?.pianola ?? {
					planId,
					taskId: task.id,
					taskStatus: task.status,
				},
				reviewRequired: true,
				reviewStatus,
				reviewedCommit: undefined,
				...extraMetadata,
			},
		});
		if (!updateAgentRun(runId, patch)) {
			upsertAgentRun(patch(run!));
		}
	};

	// Always clear any prior reviewedCommit and mark review required before any
	// early return so merge-reviewed can never bypass a pending or failed review.
	markReviewState('pending');

	const workerProvider = task.agentType ?? capturedRun?.provider ?? run.provider ?? 'unknown';
	const workerModel = resolveWorkerModel(task, run, capturedRun);
	const reviewers = chooseCrossFamilyReviewers(workerProvider, candidates, {
		workerModel,
		maxReviewers: 2,
	});
	if (reviewers.length === 0) {
		const reason =
			'No installed cross-family CLI reviewers with a known distinct model family are available for the worker provider.';
		markReviewState('unavailable', { lastReviewError: reason, lastReviewAt: Date.now() });
		return { verdict: 'unavailable', reason };
	}

	const cwd = task.cwd || process.cwd();
	const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
	const beforeInfo = await captureReviewedCommit(cwd);
	if (!beforeInfo.reviewedCommit) {
		const reason =
			'Task checkout must be a clean git repository with a committed HEAD before independent review.';
		markReviewState('unavailable', { lastReviewError: reason, lastReviewAt: Date.now() });
		return { verdict: 'unavailable', reason };
	}
	const reviewedHead = beforeInfo.reviewedCommit;
	const latestBeforeReview = getAgentRun(runId) ?? run;
	if (task.validation && options?.validationRequired !== false) {
		const validatedCommit =
			typeof latestBeforeReview.metadata?.validatedCommit === 'string'
				? latestBeforeReview.metadata.validatedCommit.trim()
				: undefined;
		if (!validatedCommit || validatedCommit.toLowerCase() !== reviewedHead.toLowerCase()) {
			const reason =
				'Task checkout HEAD does not match the commit verified by validation; re-validation required before independent review.';
			markReviewState('unavailable', { lastReviewError: reason, lastReviewAt: Date.now() });
			return { verdict: 'unavailable', reason };
		}
	}
	const repo = await repositoryOf(cwd).catch(() => null);
	const diffText = await computeReviewDiff(cwd, reviewedHead, repo?.main, gitEnv);
	const latestForPrompt = latestBeforeReview;
	const checksSummary = (latestForPrompt.checks ?? [])
		.map((c) => `${c.name}: ${c.status}${c.summary ? ` - ${c.summary.slice(0, 300)}` : ''}`)
		.join('\n');
	const newFailures = Array.isArray(latestForPrompt.metadata?.newFailures)
		? (latestForPrompt.metadata.newFailures as string[])
		: undefined;
	const prompt = buildExecutionReviewPrompt({
		request: task.prompt,
		diff: diffText,
		checksSummary,
		newFailures,
	});

	const createdWorktrees: Array<{ dir: string; registered: boolean }> = [];
	try {
		for (const reviewer of reviewers) {
			const dir = await fs.promises.mkdtemp(
				path.join(os.tmpdir(), `maestro-pianola-review-${reviewer.id}-`)
			);
			const wtAdd = await execFileNoThrow(
				'git',
				['worktree', 'add', '--detach', '--force', dir, reviewedHead],
				cwd,
				{ timeout: 15_000, env: gitEnv }
			);
			createdWorktrees.push({ dir, registered: wtAdd.exitCode === 0 });
			if (wtAdd.exitCode !== 0) {
				const reason = `Could not create disposable review worktree for ${reviewer.id}: ${(wtAdd.stderr || wtAdd.stdout).trim().slice(0, 240)}`;
				markReviewState('unavailable', { lastReviewError: reason, lastReviewAt: Date.now() });
				return { verdict: 'unavailable', reason };
			}
		}
		const outcomes = await Promise.all(
			reviewers.map((candidate, index) =>
				runSingleCliReview(candidate, prompt, createdWorktrees[index].dir)
			)
		);
		const latestRun = getAgentRun(runId) ?? run;
		const applied = applyReviewOutcomesToRun(latestRun, outcomes);
		const afterInfo = applied.verdict === 'accept' ? await captureReviewedCommit(cwd) : {};
		const now = Date.now();
		if (applied.verdict === 'accept' && afterInfo.reviewedCommit !== reviewedHead) {
			const reason = 'Task checkout changed during independent review; re-review required.';
			const applyChangedPatch = (current: NonNullable<typeof run>) => {
				const freshApplied = applyReviewOutcomesToRun(current, outcomes, now);
				return {
					...freshApplied.nextRun,
					updatedAt: now,
					metadata: {
						...freshApplied.nextRun.metadata,
						pianola: current.metadata?.pianola ?? {
							planId,
							taskId: task.id,
							taskStatus: task.status,
						},
						reviewRequired: true,
						reviewStatus: 'unavailable',
						reviewedCommit: undefined,
						lastReviewError: reason,
					},
				};
			};
			if (!updateAgentRun(runId, applyChangedPatch)) {
				upsertAgentRun(applyChangedPatch(latestRun));
			}
			return { verdict: 'unavailable', reason };
		}
		const stampedCommit = applied.verdict === 'accept' ? reviewedHead : undefined;
		const nextReviewStatus =
			applied.verdict === 'accept'
				? 'accepted'
				: applied.verdict === 'fix'
					? 'changes_requested'
					: 'unavailable';
		const applyFinalPatch = (current: NonNullable<typeof run>) => {
			const freshApplied = applyReviewOutcomesToRun(current, outcomes, now);
			return {
				...freshApplied.nextRun,
				...(beforeInfo.branch ? { branch: beforeInfo.branch } : {}),
				...(beforeInfo.baseBranch ? { baseBranch: beforeInfo.baseBranch } : {}),
				...(beforeInfo.repo ? { repo: beforeInfo.repo } : {}),
				metadata: {
					...freshApplied.nextRun.metadata,
					pianola: current.metadata?.pianola ?? {
						planId,
						taskId: task.id,
						taskStatus: task.status,
					},
					reviewRequired: true,
					reviewStatus: nextReviewStatus,
					reviewedCommit: stampedCommit,
				},
			};
		};
		if (!updateAgentRun(runId, applyFinalPatch)) {
			upsertAgentRun(applyFinalPatch(latestRun));
		}
		auditAgentRunAction(runId, 'independent-review', {
			verdict: applied.verdict,
			blockingCount: applied.blockingCount,
			minorCount: applied.minorCount,
			reviewers: reviewers.map((r) => r.id),
			...(stampedCommit ? { reviewedCommit: stampedCommit } : {}),
		});
		return { verdict: applied.verdict, reason: applied.reason };
	} finally {
		let needsPrune = false;
		for (const wt of createdWorktrees) {
			if (wt.registered) {
				const rmRes = await execFileNoThrow('git', ['worktree', 'remove', '--force', wt.dir], cwd, {
					timeout: 10_000,
					env: gitEnv,
				}).catch(() => ({ exitCode: 1 }));
				if (rmRes.exitCode !== 0) needsPrune = true;
			}
			await fs.promises.rm(wt.dir, { recursive: true, force: true }).catch(() => undefined);
		}
		if (needsPrune) {
			await execFileNoThrow('git', ['worktree', 'prune'], cwd, {
				timeout: 10_000,
				env: gitEnv,
			}).catch(() => undefined);
		}
	}
}

export async function pianolaValidate(
	planId: string,
	taskId: string,
	options: { json?: boolean }
): Promise<void> {
	ensurePianolaEnabled(options.json);
	return withPianolaPlanLock(
		planId,
		async () => {
			const plan = getPianolaPlan(planId);
			const task = plan?.tasks.find((entry) => entry.id === taskId);
			if (!task?.validation) {
				const error = !plan
					? 'Plan not found: ' + planId
					: !task
						? 'Task not found: ' + taskId
						: 'Task has no validation spec: ' + taskId;
				if (options.json) console.log(JSON.stringify({ success: false, error }));
				else console.error(error);
				process.exitCode = 1;
				return;
			}
			let result;
			try {
				result = await validateTask(planId, task);
			} catch (error) {
				if (!(error instanceof SandboxRunnerConfigurationError)) throw error;
				if (options.json)
					console.log(
						JSON.stringify({
							success: false,
							code: 'PIANOLA_SANDBOX_CONFIGURATION',
							error: error.message,
						})
					);
				else console.error(error.message);
				process.exitCode = 1;
				return;
			}
			console.log(options.json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
			process.exitCode = result.verdict === 'verified' ? 0 : result.verdict === 'failed' ? 2 : 3;
		},
		{ waitForTurn: true }
	);
}

/** Parse `--interval` as seconds ("5" or "5s"); defaults to 5, minimum 1. */
function parseIntervalSeconds(raw?: string): number {
	if (!raw) return DEFAULT_INTERVAL_SECONDS;
	const match = raw.trim().match(/^(\d+)s?$/i);
	if (!match) return DEFAULT_INTERVAL_SECONDS;
	return Math.max(1, parseInt(match[1], 10));
}

/** Parse `--concurrency`; defaults to 3, minimum 1. */
function parseConcurrency(raw?: string): number {
	if (!raw) return DEFAULT_CONCURRENCY;
	const parsed = parseInt(raw.trim(), 10);
	if (isNaN(parsed)) return DEFAULT_CONCURRENCY;
	return Math.max(1, parsed);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One-line progress summary shared by list, show, and the orchestrate loop. */
function progressLine(plan: PianolaPlan): string {
	const pr = planProgress(plan);
	return `${pr.done}/${pr.total} done, ${pr.running} running, ${pr.pending} pending, ${pr.blocked} blocked, ${pr.failed} failed`;
}

/** Build a red, sticky desktop toast for a failed task, with click-to-jump. */
function buildTaskFailedToastCommand(task: PianolaTask): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		type: 'notify_toast',
		title: 'Pianola',
		message: `Task failed: ${task.title}`,
		color: 'red',
		dismissible: true,
		sourceAgent: 'Pianola',
	};
	if (task.agentId) {
		payload.sessionId = task.agentId;
		if (task.tabId) payload.tabId = task.tabId;
		payload.clickAction = {
			kind: 'jump-session',
			sessionId: task.agentId,
			tabId: task.tabId,
		};
	}
	return payload;
}

/** One notice for the whole outcome. Its tasks finished without any of their own. */
async function reportOutcome(client: MaestroClient, plan: PianolaPlan): Promise<void> {
	const { done, total } = planProgress(plan);
	try {
		await client.sendCommand(
			{
				type: 'notify_toast',
				title: done === total ? 'Finished' : 'Not finished',
				message: done === total ? plan.title : `${plan.title}. ${done} of ${total} parts are done.`,
				color: done === total ? 'green' : 'orange',
				dismissible: done !== total,
				sourceAgent: 'Pianola',
			},
			'notify_toast_result'
		);
	} catch {
		// The plan stands without the notice, and the page lists what was done.
	}
}

export function resolveExistingPianolaAgentType(
	task: Pick<PianolaTask, 'agentId' | 'agentType'>,
	sessions: readonly DesktopSessionEntry[]
): string | undefined {
	if (task.agentType) return task.agentType;
	if (!task.agentId) return undefined;
	const matches = sessions.filter(
		(session) => session.agentId === task.agentId || session.sessionId === task.agentId
	);
	return (matches.find((session) => session.active) ?? matches[0])?.toolType;
}

/** The provider a fresh session is created with when a task names none. */
export const PIANOLA_COLD_START_TOOL_TYPE = 'claude-code';

export interface PianolaToolTypeChoice {
	toolType: string;
	/** Why the choice is not a plain selection, for the orchestrator log. */
	note?: string;
}

/**
 * Choose the provider a FRESH session is created with for a task that names
 * none, through the shared selector over the live session pool. One candidate
 * per distinct live tool type (present in the pool means runnable, status
 * 'ok'), with that provider's real capability record, so a required flag the
 * provider lacks (Grok's included) excludes it. Load is this plan's tasks
 * occupying that type: `running` and `fixing` both hold a live agent. A type
 * counts as busy only when every one of its sessions is mid-turn.
 *
 * When every live type is busy the fresh session is still made of a type the
 * pool runs (the least-loaded, through the same selector with busy cleared,
 * because a freshly created session is never itself busy): the provider the
 * user chose is never substituted by another one. Only a cold start, an empty
 * pool, where no provider has been chosen yet, creates the default provider;
 * failing there would deadlock the plan (no session would ever appear). Total
 * parallelism stays bounded by the dispatch loop's concurrency limit.
 */
export function choosePianolaToolType(
	task: PianolaTask,
	sessions: readonly DesktopSessionEntry[],
	planTasks: readonly PianolaTask[]
): PianolaToolTypeChoice {
	const load: Record<string, number> = {};
	for (const t of planTasks) {
		if ((t.status === 'running' || t.status === 'fixing') && t.agentType) {
			load[t.agentType] = (load[t.agentType] ?? 0) + 1;
		}
	}
	const pool = new Map<string, { total: number; busy: number }>();
	for (const s of sessions) {
		const e = pool.get(s.toolType) ?? { total: 0, busy: 0 };
		e.total += 1;
		if (s.state === 'busy') e.busy += 1;
		pool.set(s.toolType, e);
	}
	const candidates: AgentCandidate[] = [...pool.entries()].map(([type, e]) => ({
		agentId: type,
		capabilities: getAgentCapabilities(type),
		status: 'ok',
		busy: e.total > 0 && e.busy === e.total,
		inFlight: load[type] ?? 0,
	}));
	const selection = selectAgentForTask(task, candidates);
	if ('agentId' in selection) return { toolType: selection.agentId };
	if (candidates.length > 0) {
		const fresh = selectAgentForTask(
			task,
			candidates.map((c) => ({ ...c, busy: false }))
		);
		if ('agentId' in fresh) {
			return {
				toolType: fresh.agentId,
				note: `${selection.escalate}; creating a fresh ${fresh.agentId} session`,
			};
		}
	}
	return {
		toolType: PIANOLA_COLD_START_TOOL_TYPE,
		note: `${selection.escalate}; defaulting to ${PIANOLA_COLD_START_TOOL_TYPE}`,
	};
}

function campaignIdForPianolaPlan(planId: string): string {
	return `pianola:${planId}`;
}

function taskRunStatus(task: PianolaTask, fallback: AgentRunStatus): AgentRunStatus {
	if (task.status === 'done') return 'completed';
	if (task.status === 'failed' || task.status === 'blocked') return 'failed';
	if (task.status === 'running') return 'running';
	return fallback;
}

/** Resolve only this worker's capture, including already-terminal fast runs. Never borrow another tab's active run. */
function capturedRunForTask(task: PianolaTask): AgentRun | undefined {
	if (!task.agentId || !task.tabId) return undefined;
	const processId = tabProcessId(task.agentId, task.tabId);
	const followsLiveContinuation = task.status === 'running' || task.status === 'fixing';
	const pinnedRunId = task.executionRunId ?? (!followsLiveContinuation ? task.runId : undefined);
	const prior = pinnedRunId ? getAgentRun(pinnedRunId) : undefined;
	if (
		pinnedRunId &&
		(!prior || prior.sessionId !== processId || (prior.tabId && prior.tabId !== task.tabId))
	)
		return undefined;
	// Settled tasks retain their physical receipt. Later work in the same chat
	// belongs to a different turn and cannot revoke this task's acceptance.
	if (!followsLiveContinuation) return prior;
	const newest = readAgentRuns()
		.filter((run) => run.sessionId === processId && (!run.tabId || run.tabId === task.tabId))
		.sort((a, b) => b.createdAt - a.createdAt)[0];
	// A native watcher answer starts a fresh process generation on the SAME tab.
	// Follow that continuation instead of keeping the completed question receipt.
	if (!prior) return newest;
	return newest &&
		(newest.createdAt > prior.createdAt || prior.metadata?.supersededBy === newest.id)
		? newest
		: prior;
}

function resolvePianolaRunId(planId: string, task: PianolaTask): string {
	return task.runId ?? capturedRunForTask(task)?.id ?? pianolaTaskAgentRunId(planId, task.id);
}

function upsertPianolaTaskRun(
	planId: string,
	task: PianolaTask,
	status: AgentRunStatus,
	eventType: string
): void {
	const runId = resolvePianolaRunId(planId, task);
	const now = Date.now();
	const buildRun = (existing: AgentRun | undefined): AgentRun => ({
		...(existing ?? {
			id: runId,
			createdAt: now,
			provider: task.agentType ?? 'unknown',
			status,
			artifacts: [],
			touchedFiles: [],
			checks: [],
			reviews: [],
		}),
		id: runId,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
		provider: existing?.provider ?? task.agentType ?? 'unknown',
		status:
			existing &&
			(['failed', 'cancelled', 'discarded', 'merged'].includes(existing.status) ||
				(existing.metadata?.completedAt !== undefined && status === 'running'))
				? existing.status
				: status,
		agentId: task.agentId,
		agentName: task.title,
		sessionId: existing?.sessionId ?? task.agentId,
		tabId: existing?.tabId ?? task.tabId,
		cwd: task.cwd,
		prompt: task.prompt,
		source: campaignIdForPianolaPlan(planId),
		checks: eventType === 'pianola.dispatched' ? [] : (existing?.checks ?? []),
		reviews: eventType === 'pianola.dispatched' ? [] : (existing?.reviews ?? []),
		metadata: {
			...(existing?.metadata ?? {}),
			pianola: {
				planId,
				taskId: task.id,
				taskStatus: task.status,
			},
		},
	});
	const saved =
		updateAgentRun(runId, (existing) => buildRun(existing)) ?? upsertAgentRun(buildRun(undefined));
	appendAgentRunEvent({
		id: `evt_${runId}_${eventType}_${now}`,
		runId,
		timestamp: now,
		type: eventType,
		status: saved.status,
		message: task.title,
		data: { planId, taskId: task.id },
	});
}

function recordPianolaAgentRunProgress(
	result: OrchestratorIterationResult,
	signals: AgentRunSignals
): void {
	const plan = result.state.plan;
	const tasksById = new Map(plan.tasks.map((task) => [task.id, task]));
	for (const taskId of result.dispatchedTaskIds) {
		const task = tasksById.get(taskId);
		if (task && capturedRunForTask(task))
			upsertPianolaTaskRun(plan.id, task, 'running', 'pianola.dispatched');
	}
	for (const taskId of result.completedTaskIds) {
		const task = tasksById.get(taskId);
		if (task)
			upsertPianolaTaskRun(plan.id, task, taskRunStatus(task, 'completed'), 'pianola.completed');
	}
	for (const taskId of result.failedTaskIds) {
		const task = tasksById.get(taskId);
		if (task) upsertPianolaTaskRun(plan.id, task, taskRunStatus(task, 'failed'), 'pianola.failed');
	}
	// Mirror this plan's acceptance decision onto its selected run. The generic
	// review producer still requires findings and protects terminal records. The
	// controller's typed acceptance holds use a distinct audited Pianola event
	// for both late findings and check evidence.
	for (const task of plan.tasks) {
		if (task.status === 'needs_review' && task.runId) {
			const ledger = ledgerForTask(task);
			if (task.holdReason === 'acceptance' || ledger?.checksPassed === false) {
				const run = getAgentRun(task.runId);
				if (run && run.status !== 'needs_review')
					upsertPianolaTaskRun(plan.id, task, 'needs_review', 'pianola.acceptance_pending');
			} else signals.markNeedsReview(task.runId);
		}
	}
}

/** Read plan JSON from --file (resolved) or piped stdin. Mirrors pianolaSetProfile. */
function readPlanInput(options: { file?: string }, fail: (message: string) => never): string {
	if (options.file) {
		try {
			return fs.readFileSync(path.resolve(options.file), 'utf-8');
		} catch (error) {
			return fail(
				`Could not read --file: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}
	if (process.stdin.isTTY) {
		return fail('Provide the plan via --file <path> or piped stdin');
	}
	try {
		return fs.readFileSync(0, 'utf-8');
	} catch {
		return fail('Could not read the plan from stdin; use --file <path> instead');
	}
}

export interface PianolaPlanSetOptions {
	file?: string;
	json?: boolean;
}

/**
 * Author a plan: read its JSON from --file or stdin, validate it via the pure
 * validatePlan, and persist it. Validation errors are reported and exit 1 rather
 * than writing a broken plan the orchestrator could not run.
 */
export function pianolaPlanSet(options: PianolaPlanSetOptions): void {
	ensurePianolaEnabled(options.json);

	const fail = (message: string): never => failBare(message, options.json);

	const raw = readPlanInput(options, fail);

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return fail(
			`Plan is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
		);
	}

	const { plan, errors } = validatePlan(parsed);
	if (!plan) {
		if (options.json) {
			console.log(JSON.stringify({ success: false, errors }));
		} else {
			console.error('Plan is invalid:');
			for (const e of errors) console.error(`  - ${e}`);
		}
		process.exit(1);
		return;
	}

	try {
		updatePianolaPlans((existingPlans) => {
			// Started plans are history: reject replacements inside the same transaction.
			const started = existingPlans.find(
				(p) => p.id === plan.id && p.tasks.some((task) => task.status !== 'pending')
			);
			if (started)
				throw new Error(
					`Plan "${plan.id}" has already started (${started.title}); save the new plan under a new id`
				);
			assertOneActivePlanPerProgram(plan, existingPlans);
			return existingPlans.some((p) => p.id === plan.id)
				? existingPlans.map((p) => (p.id === plan.id ? plan : p))
				: [...existingPlans, plan];
		});
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				planId: plan.id,
				taskCount: plan.tasks.length,
				tasks: planMarks(plan),
			})
		);
	} else {
		console.log(`Saved Pianola plan ${plan.id} (${plan.tasks.length} task(s)).`);
	}
}

/** Apply a founder correction without replacing started-plan history or its oracle. */
export async function pianolaPlanRevise(
	planId: string,
	taskId: string,
	options: { prompt: string; json?: boolean }
): Promise<void> {
	ensurePianolaEnabled(options.json);
	try {
		await withPianolaPlanLock(
			planId,
			async () => {
				updatePianolaPlans((plans) => {
					const plan = plans.find((entry) => entry.id === planId);
					if (!plan) throw new Error(`No Pianola plan with id "${planId}".`);
					const revised = revisePlanTask(plan, taskId, options.prompt, generateUUID());
					assertOneActivePlanPerProgram(revised, plans);
					return plans.map((entry) => (entry.id === planId ? revised : entry));
				});
			},
			{ waitForTurn: true }
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (options.json) console.log(JSON.stringify({ success: false, error: message }));
		else console.error(message);
		process.exitCode = 1;
		return;
	}
	const revised = getPianolaPlan(planId);
	if (options.json)
		console.log(
			JSON.stringify({
				success: true,
				planId,
				taskId,
				status: 'pending',
				...(revised ? { tasks: planMarks(revised) } : {}),
			})
		);
	else console.log(`Revised Pianola task ${planId}/${taskId}; awaiting supervised dispatch.`);
}

/** Skip a failed task through the same main-process handler used by the dashboard. */
export async function pianolaPlanSkip(
	planId: string,
	taskId: string,
	options: { json?: boolean }
): Promise<void> {
	ensurePianolaEnabled(options.json);
	const client = new MaestroClient();
	try {
		await client.connect();
		const response = await client.sendCommand<{
			ok: boolean;
			result?: PianolaPlan;
			error?: string;
		}>(
			{ type: 'bridge.invoke', channel: 'pianola:skip-plan-task', args: [planId, taskId] },
			'bridge.response',
			300000
		);
		if (!response.ok) throw new Error(response.error ?? 'Skip task failed');
		if (!response.result) throw new Error('Skip task returned no plan');
		if (options.json)
			console.log(JSON.stringify({ success: true, planId, taskId, status: 'skipped' }));
		else console.log(`Skipped Pianola task ${planId}/${taskId}; dependents remain blocked.`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (options.json) console.log(JSON.stringify({ success: false, error: message }));
		else console.error(message);
		process.exitCode = 1;
	} finally {
		client.disconnect();
	}
}

export interface PianolaPlanListOptions {
	json?: boolean;
}

/** List saved plans with a one-line progress summary each. */
export function pianolaPlanList(options: PianolaPlanListOptions): void {
	ensurePianolaEnabled(options.json);
	const plans = readPianolaPlans();
	if (options.json) {
		console.log(
			JSON.stringify({
				plans: plans.map((p) => ({ id: p.id, title: p.title, progress: planProgress(p) })),
			})
		);
		return;
	}
	if (plans.length === 0) {
		console.log('No Pianola plans saved.');
		return;
	}
	console.log('Pianola plans:');
	for (const plan of plans) {
		console.log(`  ${plan.id}  ${plan.title}  [${progressLine(plan)}]`);
	}
}

export interface PianolaPlanShowOptions {
	json?: boolean;
}

/** Show one plan's tasks (id, status, dependsOn, title), or the JSON plan + progress. */
export function pianolaPlanShow(planId: string, options: PianolaPlanShowOptions): void {
	ensurePianolaEnabled(options.json);
	const plan = getPianolaPlan(planId);
	if (!plan) {
		const message = `No Pianola plan with id "${planId}".`;
		if (options.json) console.log(JSON.stringify({ success: false, error: message }));
		else console.error(message);
		process.exit(1);
		return;
	}
	if (options.json) {
		console.log(JSON.stringify({ success: true, plan, progress: planProgress(plan) }));
		return;
	}
	console.log(`Plan ${plan.id}: ${plan.title}`);
	console.log(`  ${progressLine(plan)}`);
	console.log('Tasks:');
	for (const task of plan.tasks) {
		const deps = task.dependsOn.length > 0 ? ` depends on [${task.dependsOn.join(', ')}]` : '';
		console.log(`  ${task.status.padEnd(8)} ${task.id}  ${task.title}${deps}`);
	}
}

export interface PianolaOrchestrateOptions {
	interval?: string;
	concurrency?: string;
	once?: boolean;
	json?: boolean;
	baseline?: boolean;
	review?: boolean;
	reviewers?: string;
}

/**
 * Run the pure orchestration engine against a saved plan. Loads the plan, opens
 * one MaestroClient, and ticks runOrchestratorIteration: each iteration polls
 * running tasks for completion, dispatches newly-ready work up to the concurrency
 * limit, persists the plan, and reports progress. Stops when the plan is done,
 * on --once, on SIGINT, or when Pianola is disabled mid-run.
 */
export async function pianolaOrchestrate(
	planId: string,
	options: PianolaOrchestrateOptions
): Promise<void> {
	ensurePianolaEnabled(options.json);

	const plan = getPianolaPlan(planId);
	if (!plan) {
		const message = `No Pianola plan with id "${planId}". Save one first with: pianola plan set --file <plan.json>`;
		if (options.json) console.log(JSON.stringify({ success: false, error: message }));
		else console.error(message);
		process.exit(1);
		return;
	}
	const program = plan.programId
		? readPianolaPrograms().find((entry) => entry.id === plan.programId)
		: undefined;
	const programPausedNow = (): boolean =>
		!!plan.programId &&
		readPianolaPrograms().find((entry) => entry.id === plan.programId)?.status === 'paused';
	if (program?.status === 'paused') {
		console.log('[orchestrator] Program paused; stopping.');
		return;
	}
	if (program?.charter.validationRequired !== false && plan.tasks.some((task) => task.validation)) {
		try {
			sandboxRunnerPrefix();
		} catch (error) {
			if (!(error instanceof SandboxRunnerConfigurationError)) throw error;
			if (options.json)
				console.log(
					JSON.stringify({
						success: false,
						code: 'PIANOLA_SANDBOX_CONFIGURATION',
						error: error.message,
					})
				);
			else console.error(error.message);
			process.exitCode = 1;
			return;
		}
	}

	const intervalMs = parseIntervalSeconds(options.interval) * 1000;
	const concurrencyLimit = parseConcurrency(options.concurrency);
	const once = !!options.once;

	let stopped = false;
	const onSignal = (): void => {
		stopped = true;
	};
	process.on('SIGINT', onSignal);

	const client = new MaestroClient();
	try {
		await client.connect();
	} catch (error) {
		exitIfMaestroNotRunning(error, {});
		process.off('SIGINT', onSignal);
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[orchestrator] could not connect to Maestro: ${message}`);
		process.exit(1);
		return;
	}

	// Short-lived cache so all getRunState calls in one iteration share one
	// list_desktop_sessions round-trip instead of hammering the desktop.
	let sessionsCache: {
		at: number;
		entries: DesktopSessionEntry[];
		owners?: DesktopAgentEntry[];
	} | null = null;
	const listDesktopSessions = async (): Promise<DesktopSessionEntry[]> => {
		const now = Date.now();
		if (sessionsCache && now - sessionsCache.at < SESSION_LIST_TTL_MS) {
			return sessionsCache.entries;
		}
		const result = await client.sendCommand<DesktopSessionsList>(
			{ type: 'list_desktop_sessions' },
			'desktop_sessions_list'
		);
		if (result.success === false || !Array.isArray(result.sessions))
			throw new Error(result.error ?? 'Desktop session snapshot unavailable');
		const entries = result.sessions;
		sessionsCache = { at: now, entries, owners: result.owners };
		return entries;
	};
	const currentOwners = (): DesktopAgentEntry[] => sessionsCache?.owners ?? [];

	// Short-lived per-tab transcript cache so getRunState (awaiting-input check)
	// and getRecentMessages share one get_session_history round-trip per tick.
	const historyCache = new Map<string, { at: number; messages: PianolaMessage[] }>();
	const getHistory = async (tabId: string, fresh = false): Promise<PianolaMessage[]> => {
		const now = Date.now();
		const cached = historyCache.get(tabId);
		if (!fresh && cached && now - cached.at < SESSION_LIST_TTL_MS) return cached.messages;
		const result = await client.sendCommand<SessionHistoryResult>(
			{ type: 'get_session_history', tabId, tail: HISTORY_TAIL },
			'session_history_result'
		);
		if (result.success === false || !Array.isArray(result.messages))
			throw new Error(result.error ?? 'Worker transcript unavailable');
		const messages = result.messages.map(
			(m): PianolaMessage => ({
				id: m.id,
				role: m.role,
				source: m.source ?? '',
				content: m.content,
				timestamp: m.timestamp,
			})
		);
		historyCache.set(tabId, { at: now, messages });
		return messages;
	};

	const getTaskMessages = async (task: PianolaTask, fresh = false): Promise<PianolaMessage[]> => {
		const run = capturedRunForTask(task);
		const finalText = run?.metadata?.answerTail;
		if (
			run &&
			typeof finalText === 'string' &&
			finalText.trim() &&
			run.metadata?.completedAt !== undefined
		) {
			return [
				{
					id: `capture:${run.id}`,
					role: 'assistant',
					source: 'ai',
					content: finalText,
					timestamp: new Date(Number(run.metadata.completedAt)).toISOString(),
				},
			];
		}
		return task.tabId ? getHistory(task.tabId, fresh) : [];
	};

	const signals = new AgentRunSignals({
		getAgentRun,
		findActiveRunBySession,
		upsertAgentRun,
		appendAgentRunEvent,
		// Surface producer failures: an autonomous loop must not swallow store
		// I/O errors invisibly (the class already guards; this makes it loud).
		log: (level, message) => console.error(`[orchestrator] agent-run signal ${level}: ${message}`),
	});

	// Tracks checkouts claimed by tasks started within the current iteration so
	// independent pending tasks dispatched in parallel do not share one checkout.
	const claimedCwds = new Map<string, string>();

	const reviewRequested = Boolean(options.review || options.reviewers);
	const resolvedReviewers = reviewRequested
		? resolveCliReviewCandidates(options.reviewers)
		: { candidates: [], invalidIds: [], missingBinaries: [] };
	if (options.reviewers && resolvedReviewers.candidates.length === 0) {
		const detail = [
			resolvedReviewers.invalidIds.length > 0
				? `unsupported: ${resolvedReviewers.invalidIds.join(', ')}`
				: '',
			resolvedReviewers.missingBinaries.length > 0
				? `not installed on PATH: ${resolvedReviewers.missingBinaries.join(', ')}`
				: '',
		]
			.filter(Boolean)
			.join('; ');
		client.disconnect();
		process.off('SIGINT', onSignal);
		failBare(
			`No usable independent reviewers found for --reviewers (${detail || 'empty'}). Supported providers: ${SUPPORTED_REVIEW_PROVIDERS.join(', ')}`,
			options.json
		);
		return;
	}
	const reviewCandidates = resolvedReviewers.candidates;
	const baselineByKey = new Map<string, PianolaValidationBaseline>();
	// Include task.id so each task captures its own baseline on a shared checkout;
	// if task 1 fixes failure A and task 2 reintroduces A, task 2 still catches it.
	const baselineKeyFor = (task: PianolaTask): string | null =>
		task.validation
			? `${task.id}::${checkoutKey(task.validation.target)}::${task.validation.command.join('\0')}`
			: null;

	const readPersistedBaselineForTask = (
		task: PianolaTask,
		expectedKey: string | null
	): PianolaValidationBaseline | undefined => {
		// Check both the deterministic synthetic Pianola run ID (always written at
		// dispatch time before a captured UUID run exists) and the current acceptance
		// run ID so restarts never lose the baseline after capture assigns a UUID.
		const candidateRunIds = [
			...new Set([
				pianolaTaskAgentRunId(plan.id, task.id),
				resolvePianolaRunId(plan.id, task),
				...(task.runId ? [task.runId] : []),
			]),
		];
		for (const candidateRunId of candidateRunIds) {
			const persisted = parsePersistedValidationBaseline(
				getAgentRun(candidateRunId)?.metadata?.validationBaseline
			);
			if (!persisted) continue;
			if (expectedKey && persisted.key && persisted.key !== expectedKey) continue;
			return persisted;
		}
		return undefined;
	};

	const persistBaselineOnTaskRun = (
		task: PianolaTask,
		baseline: PianolaValidationBaseline
	): void => {
		const canonicalRunId = pianolaTaskAgentRunId(plan.id, task.id);
		const activeRunId = resolvePianolaRunId(plan.id, task);
		const now = Date.now();
		if (!getAgentRun(canonicalRunId)) {
			upsertAgentRun({
				id: canonicalRunId,
				createdAt: now,
				updatedAt: now,
				provider: task.agentType ?? 'unknown',
				status: taskRunStatus(task, 'running'),
				agentId: task.agentId,
				agentName: task.title,
				sessionId: task.agentId,
				tabId: task.tabId,
				cwd: task.cwd,
				prompt: task.prompt,
				source: campaignIdForPianolaPlan(plan.id),
				artifacts: [],
				touchedFiles: [],
				checks: [],
				reviews: [],
				metadata: {
					pianola: { planId: plan.id, taskId: task.id, taskStatus: task.status },
					validationBaseline: baseline,
				},
			});
		} else {
			updateAgentRun(canonicalRunId, (current) => ({
				...current,
				updatedAt: now,
				metadata: {
					...current.metadata,
					pianola: current.metadata?.pianola ?? {
						planId: plan.id,
						taskId: task.id,
						taskStatus: task.status,
					},
					validationBaseline: baseline,
				},
			}));
		}
		if (activeRunId !== canonicalRunId && getAgentRun(activeRunId)) {
			updateAgentRun(activeRunId, (current) => ({
				...current,
				updatedAt: now,
				metadata: {
					...current.metadata,
					pianola: current.metadata?.pianola ?? {
						planId: plan.id,
						taskId: task.id,
						taskStatus: task.status,
					},
					validationBaseline: baseline,
				},
			}));
		}
	};

	// Hydrate persisted baselines only when --baseline is active so resuming
	// without --baseline restores normal strict validation.
	if (options.baseline) {
		for (const existingTask of plan.tasks) {
			const key = baselineKeyFor(existingTask);
			if (!key || baselineByKey.has(key)) continue;
			const persisted = readPersistedBaselineForTask(existingTask, key);
			if (persisted) baselineByKey.set(key, persisted);
		}
	}

	const captureBaselineIfEnabled = async (task: PianolaTask): Promise<void> => {
		if (!options.baseline || !task.validation) return;
		const key = baselineKeyFor(task);
		if (!key) return;
		const existing = baselineByKey.get(key) ?? readPersistedBaselineForTask(task, key);
		if (existing) {
			baselineByKey.set(key, existing);
			persistBaselineOnTaskRun(task, existing);
			return;
		}
		try {
			const owners =
				sessionsCache?.owners &&
				(!task.agentId || sessionsCache.owners.some((owner) => owner.id === task.agentId))
					? sessionsCache.owners
					: readLiveSessions().map((session) => ({
							id: session.id,
							cwd: session.cwd,
							parentSessionId: session.parentSessionId ?? null,
						}));
			const trustedRoot = resolveValidationTrustedRoot(plan, task, readPianolaPrograms(), owners);
			if (!trustedRoot?.trim()) return;
			const preflight = validatePianolaVerdict(task.validation, {
				observed: false,
				returncode: null,
				stdout: '',
				stderr: '',
				timedOut: false,
				error: null,
			});
			if (preflight.verdict === 'failed') return;
			const obs = await runSandbox(task, trustedRoot);
			const summary = summarizeValidationBaseline(task.validation, obs, key);
			baselineByKey.set(key, summary);
			persistBaselineOnTaskRun(task, summary);
		} catch (error) {
			console.error(
				`[orchestrator] baseline capture skipped: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	};

	const deps: OrchestratorDeps = {
		getRunState: async (task) => {
			if (!task.tabId || !task.agentId) return 'unknown';
			const entries = await listDesktopSessions();
			const entry = entries.find((e) => e.tabId === task.tabId && e.agentId === task.agentId);
			if (!entry) return 'unknown';
			const run = capturedRunForTask(task);
			if (
				run &&
				(run.status === 'failed' ||
					run.status === 'cancelled' ||
					run.status === 'discarded' ||
					run.metadata?.agentError)
			)
				return 'error';
			if (entry.state === 'busy') return 'busy';
			if (entry.state !== 'idle') return 'unknown';
			const driven =
				run?.metadata?.completedAt === undefined
					? null
					: drivenTaskState(
							{ agentId: task.agentId, tabId: task.tabId },
							{ startedAt: run.createdAt, endedAt: Number(run.metadata.completedAt) },
							{
								targets: readPianolaSupervisorTargets(),
								owners: sessionsCache?.owners ?? [],
								decisions: readPianolaDecisions(),
								now: Date.now(),
							}
						);
			// Neither done nor failed, whatever the turn said: "unknown" settles nothing.
			if (driven === 'moving') return 'unknown';
			const messages = await getTaskMessages(task);
			const classification = classifyMessages(enrichWithAwaitingInput(messages));
			if (driven !== 'done' && classification.kind !== 'none') return 'waiting_input';
			// Idle is also a queued/unstarted dispatch. Only its own terminal capture
			// can prove that this worker ran, including runs between two polls.
			if (
				!run ||
				(run.status !== 'completed' && run.status !== 'needs_review') ||
				run.metadata?.completedAt === undefined
			)
				return 'connecting';
			if (!messages.some((message) => message.role === 'assistant' || message.role === 'error'))
				return 'connecting';
			return 'completed';
		},
		getRecentMessages: async (task, options) => {
			if (!task.tabId) return [];
			return getTaskMessages(task, options?.fresh);
		},
		ensureAgent: async (task) => {
			if (programPausedNow()) return { error: 'program paused' };
			if (task.agentId) {
				let agentType = task.agentType;
				let tabId = task.tabId;
				try {
					const sessions = await listDesktopSessions();
					const matching = sessions.filter((entry) => entry.agentId === task.agentId);
					const target = tabId
						? sessions.find((entry) => entry.tabId === tabId)
						: (matching.find((entry) => entry.active) ?? matching[0]);
					tabId ??= target?.tabId;
					agentType ??= target?.toolType ?? resolveExistingPianolaAgentType(task, sessions);
				} catch {
					// Retain the binding on transient discovery failure; dispatch requires a known tab.
				}
				claimedCwds.set(checkoutKey(task.cwd || process.cwd()), task.id);
				return {
					agentId: task.agentId,
					...(agentType ? { agentType } : {}),
					...(tabId ? { tabId } : {}),
				};
			}
			// Capability/load-aware selection (choosePianolaToolType): a task that
			// names a provider keeps it; otherwise a ready, least-loaded tool type
			// from the live pool. Selection creates a FRESH session of the chosen
			// type (no cross-task reuse, so task transcripts never bleed together).
			const latestPlan = getPianolaPlan(plan.id) ?? state.plan;
			let desktopSessions: DesktopSessionEntry[] | undefined;
			let toolType = task.agentType;
			if (!toolType) {
				desktopSessions = await listDesktopSessions();
				const choice = choosePianolaToolType(task, desktopSessions, latestPlan.tasks);
				if (choice.note) console.log(`[orchestrator] ${choice.note}`);
				toolType = choice.toolType;
			}

			const targetCwd = task.cwd || process.cwd();
			const siblingUsesSameCwd = siblingUsesCheckout(
				latestPlan.tasks,
				claimedCwds,
				task.id,
				targetCwd
			);
			let parentOwner;
			if (siblingUsesSameCwd) {
				desktopSessions ??= await listDesktopSessions();
				parentOwner = resolveWorktreeParentOwner(
					sessionsCache?.owners ?? [],
					desktopSessions,
					readLiveSessions(),
					targetCwd,
					toolType
				);
			}

			let result: CreateSessionResult | undefined;
			let createdInWorktree = false;
			if (parentOwner && fs.existsSync(path.join(targetCwd, '.git'))) {
				const safeTaskSlug = task.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 20) || 'task';
				const suffix = generateUUID().slice(0, 6);
				const branchName = `pianola/${plan.id.slice(0, 8)}-${safeTaskSlug}-${suffix}`;
				try {
					const worktreeResult = await client.sendCommand<CreateSessionResult>(
						{
							type: 'create_worktree_session',
							parentSessionId: parentOwner.id,
							branchName,
							background: true,
						},
						'create_worktree_session_result',
						AGENT_CREATION_CLI_TIMEOUT_MS
					);
					if (worktreeResult.success && worktreeResult.sessionId) {
						console.log(
							`[orchestrator] isolated parallel task "${task.title}" in worktree branch ${branchName}`
						);
						result = worktreeResult;
						createdInWorktree = true;
					} else if (
						worktreeResult.error &&
						/was created but is not saved yet/i.test(worktreeResult.error)
					) {
						const createdId =
							worktreeResult.sessionId ||
							/Worktree agent\s+(\S+)\s+was created/i.exec(worktreeResult.error)?.[1];
						// Hold for reconciliation with the created child ID so retries never spawn duplicate worktrees.
						return {
							error: worktreeResult.error,
							...(createdId ? { agentId: createdId } : {}),
							holdForReconciliation: true,
						};
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (/timed out|timeout|disconnected|closed/i.test(message)) {
						// Outcome is unconfirmed; hold for reconciliation instead of spawning duplicate worktrees.
						return {
							error: `create_worktree_session outcome unconfirmed (branch ${branchName}): ${message}`,
							holdForReconciliation: true,
						};
					}
					// Confirmed unsupported/rejected on this host: fall back to standard session.
				}
			}

			result ??= await client.sendCommand<CreateSessionResult>(
				{
					type: 'create_session',
					name: task.title,
					toolType,
					cwd: targetCwd,
				},
				'create_session_result'
			);
			if (!result.success || !result.sessionId) {
				return { error: result.error ?? 'create_session did not return a sessionId' };
			}
			sessionsCache = null;
			try {
				const sessions = await listDesktopSessions();
				const matching = sessions.filter((entry) => entry.agentId === result.sessionId);
				const target = matching.find((entry) => entry.active) ?? matching[0];
				const createdOwner = currentOwners().find((owner) => owner.id === result.sessionId);
				const createdLive = readLiveSessions().find((entry) => entry.id === result.sessionId);
				const actualToolType = target?.toolType ?? createdLive?.toolType ?? toolType;
				const worktreeCwd = createdInWorktree
					? createdOwner?.cwd || createdLive?.cwd || undefined
					: undefined;
				const resolvedCwd = worktreeCwd || targetCwd;
				const rebasedValidation = worktreeCwd
					? rebaseTaskValidationForWorktree(task.validation, targetCwd, worktreeCwd)
					: undefined;
				claimedCwds.set(checkoutKey(resolvedCwd), task.id);
				return {
					agentId: result.sessionId,
					agentType: actualToolType,
					tabId: target?.tabId,
					...(worktreeCwd ? { cwd: worktreeCwd } : {}),
					...(rebasedValidation ? { validation: rebasedValidation } : {}),
				};
			} catch {
				const createdLive = readLiveSessions().find((entry) => entry.id === result.sessionId);
				const actualToolType = createdLive?.toolType ?? toolType;
				const worktreeCwd = createdInWorktree ? createdLive?.cwd || undefined : undefined;
				const resolvedCwd = worktreeCwd || targetCwd;
				const rebasedValidation = worktreeCwd
					? rebaseTaskValidationForWorktree(task.validation, targetCwd, worktreeCwd)
					: undefined;
				claimedCwds.set(checkoutKey(resolvedCwd), task.id);
				// Preserve the newly created agent so a discovery timeout cannot orphan it.
				return {
					agentId: result.sessionId,
					agentType: actualToolType,
					...(worktreeCwd ? { cwd: worktreeCwd } : {}),
					...(rebasedValidation ? { validation: rebasedValidation } : {}),
				};
			}
		},
		dispatch: async (task, agentId) => {
			if (programPausedNow()) return { success: false, error: 'program paused' };
			await captureBaselineIfEnabled(task);
			let context = '';
			try {
				const packet = await requestPianolaMemory<MemoryPacket>({
					action: 'recall',
					query: { query: task.prompt.slice(0, 16000), projectPath: task.cwd || process.cwd() },
				});
				context = packet.context ?? '';
			} catch (error) {
				console.error(
					`[orchestrator] memory recall skipped: ${error instanceof Error ? error.message : String(error)}`
				);
			}
			const currentPlan = getPianolaPlan(plan.id) ?? plan;
			const completedDeps = (task.dependsOn ?? [])
				.map((depId) => currentPlan.tasks.find((candidate) => candidate.id === depId))
				.filter((dep): dep is NonNullable<typeof dep> => !!dep && dep.status === 'done');
			const upstreamLines = await Promise.all(
				completedDeps.map(async (dep) => {
					try {
						const messages = await getTaskMessages(dep);
						const lastReply = [...messages]
							.reverse()
							.find((m) => m.role === 'assistant' || m.source === 'ai');
						const summary = (lastReply?.content ?? '').trim().slice(0, 1200);
						return summary ? `- ${dep.title} (${dep.id}): ${summary}` : null;
					} catch {
						return null;
					}
				})
			);
			const upstreamSummary = upstreamLines
				.filter((line): line is string => line !== null)
				.join('\n');
			const upstreamBlock = upstreamSummary ? `Upstream completed tasks:\n${upstreamSummary}` : '';
			const prompt = [task.prompt, upstreamBlock, context].filter(Boolean).join('\n\n');
			if (programPausedNow()) return { success: false, error: 'program paused' };
			const currentLimit = plan.programId
				? (readPianolaPrograms().find((entry) => entry.id === plan.programId)?.charter
						.maxConcurrent ?? concurrencyLimit)
				: concurrencyLimit;
			const activeCount = currentPlan.tasks.filter(
				(entry) => entry.id !== task.id && (entry.status === 'running' || entry.status === 'fixing')
			).length;
			if (activeCount >= currentLimit)
				return { success: false, error: 'program concurrency limit reached' };
			const res = await runDispatch(agentId, prompt, { newTab: true, background: true });
			// Dispatch success is delivery, not a run receipt. Never retry a delivered
			// but unaddressable prompt: that could duplicate work. The engine parks it.
			const tabId = res.tabId ?? res.sessionId ?? undefined;
			if (res.success && tabId) historyCache.delete(tabId);
			return {
				success: !!res.success,
				tabId,
				error: res.error,
				deliveryUncertain: !res.success && !UNDISPATCHED_CODES.has(res.code ?? ''),
			};
		},
		persist: (p) => {
			upsertPianolaPlan(p);
		},
		log: (line) => console.log(line),
		notify: async (event) => {
			try {
				await client.sendCommand(buildTaskFailedToastCommand(event.task), 'notify_toast_result');
			} catch {
				// A failed toast must never break autonomous orchestration.
			}
		},
		reactiveEnabled: () => autopilotEnabledNow(),
		getProgramCharter: (programId) =>
			readPianolaPrograms().find((entry) => entry.id === programId)?.charter,
		getRunLedger: async (task) => ledgerForTask(task),
		validate: async (task) => {
			const program = plan.programId
				? readPianolaPrograms().find((entry) => entry.id === plan.programId)
				: undefined;
			if (program?.charter.validationRequired === false)
				return { verdict: 'verified', reason: 'Validation not required by program charter' };
			let baselineObs: PianolaValidationBaseline | undefined;
			if (options.baseline) {
				const key = baselineKeyFor(task);
				baselineObs =
					(key ? baselineByKey.get(key) : undefined) ?? readPersistedBaselineForTask(task, key);
				if (key && baselineObs && !baselineByKey.has(key)) {
					baselineByKey.set(key, baselineObs);
				}
			}
			const { verdict, reason } = await validateTask(
				plan.id,
				task,
				sessionsCache?.owners,
				baselineObs,
				{ reviewRequired: reviewRequested }
			);
			return { verdict, reason };
		},
		...(reviewRequested
			? {
					review: async (task: PianolaTask) => {
						const currentProgram = plan.programId
							? readPianolaPrograms().find((entry) => entry.id === plan.programId)
							: undefined;
						return reviewTaskIndependently(
							plan.id,
							task,
							reviewCandidates,
							capturedRunForTask(task),
							{
								validationRequired: currentProgram?.charter.validationRequired !== false,
							}
						);
					},
				}
			: {}),
		dispatchFix: async (task, ledger) => {
			// Gated + audited: only auto-fix with explicit repair permission.
			if (!autopilotEnabledNow())
				return { success: false, error: 'Pianola automatic repairs are disabled' };
			const acceptanceRun = ledger.runId ? getAgentRun(ledger.runId) : undefined;
			const fixPrompt = buildOrchestratorFixPrompt(task, ledger, acceptanceRun);
			const agentId = task.agentId;
			if (!agentId) return { success: false, error: 'no agent bound' };
			if (programPausedNow()) return { success: false, error: 'program paused' };
			auditAgentRunAction(ledger.runId, 'auto-fix', {
				taskId: task.id,
				openFindings: ledger.openFindings ?? 0,
				checksPassed: ledger.checksPassed,
				attempt: (task.fixAttempts ?? 0) + 1,
			});
			try {
				if (task.tabId) historyCache.delete(task.tabId);
				if (programPausedNow()) return { success: false, error: 'program paused' };
				const res = await runDispatch(agentId, fixPrompt, { newTab: true, background: true });
				const tabId = res.tabId ?? res.sessionId;
				if (tabId) historyCache.delete(tabId);
				const uncertain = !res.success && !UNDISPATCHED_CODES.has(res.code ?? '');
				if ((res.success || uncertain) && !tabId)
					return {
						success: true,
						error: 'repair dispatch missing confirmed tab identity; reconcile manually',
					};
				// F5/F8 (ISC-5.9): a REAL dispatch just happened - reflect it on the run
				// through the guarded producer. The dispatch object is the evidence; on
				// a failed dispatch nothing is written (the task also stays needs_review).
				if (res.success && ledger.runId) {
					signals.markFixing(ledger.runId, {
						agentId,
						reason: `auto-fix attempt ${(task.fixAttempts ?? 0) + 1}`,
					});
				}
				return {
					success: !!res.success,
					tabId: tabId ?? undefined,
					error: res.error,
					deliveryUncertain: uncertain,
				};
			} catch (error) {
				// The transport may have lost a response after delivery. Park the claim
				// without an identity instead of automatically repeating the repair.
				return { success: true, error: `repair delivery outcome unknown: ${String(error)}` };
			}
		},
		requestMerge: async (task, ledger) => {
			// Repair permission does not authorize a merge. This adapter only records
			// a skipped outcome for eligible runs; no merge executor is available.
			// Eligibility still requires a fully green run (checks passed AND
			// zero open findings of ANY severity), and never when the merge action
			// rates high-risk (high-risk-always-escalates).
			if (!autopilotEnabledNow())
				return { merged: false, error: 'Pianola automatic repairs are disabled' };
			if (programPausedNow()) return { merged: false, error: 'program paused' };
			if (ledger.checksPassed !== true || (ledger.openFindings ?? 0) > 0) {
				return { merged: false, error: 'not green (needs passing checks + zero open findings)' };
			}
			const risk = rateRisk(`merge branch for task ${task.title}: ${task.prompt}`);
			if (risk === 'high') {
				deps.log(`[orchestrator] task "${task.id}" merge escalated (high risk), not auto-merging`);
				return { merged: false, error: 'high risk: escalated to user' };
			}
			auditAgentRunAction(ledger.runId, 'auto-merge', { taskId: task.id, risk });
			// No git-merge execution path is reachable from the control plane today
			// (git.ts exposes status/diff/commit/createPR but no branch merge). Record
			// an honest 'skipped' merge outcome on the run rather than fabricating a
			// merge or sending a command with no handler. When a merge path lands,
			// this is the single site to wire it to.
			if (ledger.runId) {
				const now = Date.now();
				updateAgentRun(ledger.runId, (current) => {
					if (current.status === 'merged' || current.merge?.status === 'merged') {
						return current;
					}
					return {
						...current,
						updatedAt: now,
						merge: {
							status: 'skipped',
							error:
								'No git-merge path reachable from the AgentRun control plane; merge not attempted.',
							metadata: { requestedAt: now, risk },
						},
					};
				});
			}
			return { merged: false, error: 'merge path not available (recorded skipped)' };
		},
	};

	let state: OrchestratorState = initialOrchestratorState(plan);

	if (!once) {
		console.log(
			`[orchestrator] running plan ${plan.id} every ${intervalMs / 1000}s, concurrency ${concurrencyLimit}. Ctrl+C to stop.`
		);
	}

	try {
		for (;;) {
			// Re-check consent each iteration: if Pianola was toggled off in Settings,
			// stop acting immediately rather than running until the process is killed.
			if (!pianolaEnabledNow()) {
				console.error('[orchestrator] Pianola disabled in Settings; stopping.');
				break;
			}
			if (programPausedNow()) {
				console.log('[orchestrator] Program paused; stopping.');
				break;
			}

			let result: OrchestratorIterationResult;
			claimedCwds.clear();
			try {
				result = await withPianolaPlanLock(planId, async () => {
					const saved = getPianolaPlan(planId);
					if (!saved) throw new Error(`No Pianola plan with id "${planId}".`);
					return runOrchestratorIteration({ ...state, plan: saved }, deps, { concurrencyLimit });
				});
			} catch (error) {
				if (error instanceof SandboxRunnerConfigurationError) {
					if (options.json)
						console.log(
							JSON.stringify({
								success: false,
								code: 'PIANOLA_SANDBOX_CONFIGURATION',
								error: error.message,
							})
						);
					else console.error(error.message);
					process.exitCode = 1;
					break;
				}
				// A transient failure (e.g. a WS sendCommand timeout) must not tear down
				// the whole run. Mirror the watcher: log and keep orchestrating - the next
				// tick re-polls and re-dispatches from the persisted plan.
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[orchestrator] iteration error: ${message}`);
				const persisted = getPianolaPlan(plan.id);
				if (persisted) state = initialOrchestratorState(persisted);
				if (once || stopped) break;
				await sleep(intervalMs);
				continue;
			}
			recordPianolaAgentRunProgress(result, signals);
			state = result.state;
			console.log(`[orchestrator] ${progressLine(state.plan)}`);

			if (result.done) {
				const pr = result.progress;
				if (!plan.programId) {
					await reportOutcome(client, state.plan);
					if (!once) {
						try {
							const pianolaAgent = readLiveSessions().find((entry) => entry.isPianola === true);
							if (pianolaAgent) {
								const lines = state.plan.tasks
									.map(
										(task) =>
											`- ${task.title} (${task.id}): ${task.status}${task.error ? ` (${task.error.slice(0, 160)})` : ''}`
									)
									.join('\n');
								await runDispatch(
									pianolaAgent.id,
									`Plan "${state.plan.title}" (${state.plan.id}) finished (${pr.done}/${pr.total} done, ${pr.failed} failed, ${pr.blocked} blocked).\n\n${lines}\n\nVerify the result and give the user one concise report.`,
									{ background: true }
								);
							}
						} catch {
							// Best-effort completion report wake; never fail plan completion.
						}
					}
				}
				if (options.json) {
					console.log(JSON.stringify({ success: true, done: true, progress: pr }));
				} else {
					console.log(
						`[orchestrator] plan ${state.plan.id} complete: ${pr.done}/${pr.total} done, ${pr.failed} failed, ${pr.blocked} blocked.`
					);
				}
				break;
			}

			if (once || stopped) break;
			await sleep(intervalMs);
		}
	} finally {
		process.off('SIGINT', onSignal);
		client.disconnect();
	}
}
