/**
 * AgentRun capture service (F1) - main-process lifecycle capture.
 *
 * Turns real agent sessions into ledger records. It is the single writer the
 * desktop seams call: `captureSpawn` at `ProcessManager.spawn`, `captureExit`
 * at the `process:exit` seam. All writes go through the injected store deps
 * (which run under the F0 cross-process lock) and every status change is guarded
 * by the pure lifecycle table and mirrored to a `status_change` event.
 *
 * Invariants:
 *   - Never throws into a lifecycle path: every public method swallows and logs
 *     its own errors (ISC-1.8).
 *   - Terminal (`-terminal-`), group-chat and one-shot background
 *     (`isGroomerSessionId`) sessions are never captured (ISC-1.7), filtered at BOTH creation and completion.
 *   - A re-spawn of a live session supersedes the prior run (ISC-1.11).
 *
 * Producers (git diff, usage, checks, reviews, PR, merge) are injected as an
 * optional `enrich` hook so F2 can populate rich fields on completion without
 * this file importing git/gh/child_process.
 */

import {
	assertTransition,
	isTerminalAgentRunStatus,
	resolveAgentRunProvider,
	deriveTerminalStatus,
	redactPrompt,
	redactAnswerTail,
	redactSecrets,
	type AgentRun,
	type AgentRunEvent,
	type AgentRunStatus,
} from '../../shared/agent-run';
import { nativeTabSession, type NativeTabSession } from '../pianola/pianola-queue-session';
import type { AgentError } from '../../shared/types';
import type { TurnSettlement } from '../process-manager/types';
import { canonicalJson } from '../../shared/canonicalJson';
import { isGroomerSessionId } from '../../shared/groomerSession';

const GROUP_CHAT_PREFIX = 'group-chat-';

/** Minimal shape of a spawn we capture, projected from ProcessConfig. */
export interface CaptureSpawnInput {
	transcriptBoundaryId?: string;
	nativeTabSession?: NativeTabSession;
	agentSessionId?: string;
	sessionId: string;
	toolType: string;
	cwd: string;
	tabId?: string;
	model?: string;
	agentId?: string;
	agentName?: string;
	repo?: string;
	worktreePath?: string;
	branch?: string;
	baseBranch?: string;
	prompt?: string;
	source?: string;
}

export interface CaptureExitInput {
	sessionId: string;
	exitCode: number;
	signal?: number;
	settlement?: TurnSettlement;
}

/** Everything the service touches that is not pure. Injected for testability. */
export interface CaptureServiceDeps {
	resolveNativeTabSession?: (input: CaptureSpawnInput) => NativeTabSession | undefined;
	getAgentRun: (runId: string) => AgentRun | undefined;
	/** Persist the run first, then pass ephemeral redacted output to native observers.
	 * The output must never be merged into the run ledger or a wire payload. */
	upsertAgentRun: (run: AgentRun, terminalOutput?: string) => AgentRun;
	appendAgentRunEvent: (event: AgentRunEvent) => AgentRunEvent;
	/** Find the live (non-terminal) run for a session, if any. */
	findActiveRunBySession: (sessionId: string) => AgentRun | undefined;
	/** Optional F2 hook: enrich a completed run with touchedFiles/usage/etc. */
	enrich?: (run: AgentRun, exitCode: number) => Promise<Partial<AgentRun>> | Partial<AgentRun>;
	/** Redaction/gating for prompt capture (F6 / D1). Defaults to storing verbatim. */
	preparePrompt?: (prompt: string | undefined) => string | undefined;
	now?: () => number;
	log?: (level: 'warn' | 'error', message: string, error?: unknown) => void;
}

/**
 * A run id is UNIQUE per spawn (not per session), so a re-spawn of the same
 * session produces a distinct record and the prior run can be superseded rather
 * than overwritten. Exits resolve the live run via findActiveRunBySession.
 */
export function newRunId(sessionId: string, ts: number): string {
	return `run:${sessionId}:${ts}:${Math.random().toString(36).slice(2, 8)}`;
}

function isCapturable(sessionId: string): boolean {
	if (!sessionId) return false;
	if (sessionId.includes('-terminal-') || sessionId.endsWith('-terminal')) return false;
	if (sessionId.startsWith(GROUP_CHAT_PREFIX)) return false;
	// The ledger keeps the end of an answer and goes to every web client; a
	// background turn's answer is its asker's alone.
	if (isGroomerSessionId(sessionId)) return false;
	return true;
}

export class AgentRunCaptureService {
	private readonly deps: CaptureServiceDeps;

	constructor(deps: CaptureServiceDeps) {
		this.deps = deps;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	private report(level: 'warn' | 'error', message: string, error?: unknown): void {
		this.deps.log?.(level, message, error);
	}

	/**
	 * Create (or supersede+recreate) the AgentRun for a spawning session. A live
	 * prior run for the same session is marked superseded so a re-spawn/replay
	 * never leaves an orphan (ISC-1.11). Filtered for terminal/group-chat
	 * (ISC-1.7). Never throws (ISC-1.8).
	 */
	captureSpawn(input: CaptureSpawnInput): AgentRun | undefined {
		try {
			if (!isCapturable(input.sessionId)) return undefined;
			const ts = this.now();
			const runId = newRunId(input.sessionId, ts);

			const prior = this.deps.findActiveRunBySession(input.sessionId);
			if (prior && !isTerminalAgentRunStatus(prior.status)) {
				this.supersede(prior, runId, ts);
			}

			const prepared = (this.deps.preparePrompt ?? ((p) => p))(input.prompt);
			const nativeIdentity = this.deps.resolveNativeTabSession?.(input) ?? input.nativeTabSession;
			const run: AgentRun = {
				id: runId,
				createdAt: ts,
				updatedAt: ts,
				provider: resolveAgentRunProvider(input.toolType),
				status: 'running',
				model: input.model,
				agentId: input.agentId,
				agentName: input.agentName,
				sessionId: input.sessionId,
				tabId: nativeIdentity?.tabId ?? input.tabId,
				cwd: input.cwd,
				repo: input.repo,
				worktreePath: input.worktreePath,
				branch: input.branch,
				baseBranch: input.baseBranch,
				prompt: prepared,
				source: input.source,
				...(nativeIdentity
					? {
							metadata: {
								nativeTabSession: nativeIdentity,
								...(input.transcriptBoundaryId && {
									transcriptBoundaryId: input.transcriptBoundaryId,
								}),
							},
						}
					: {}),
				artifacts: [],
				touchedFiles: [],
				checks: [],
				reviews: [],
			};
			const saved = this.deps.upsertAgentRun(run);
			this.emit(runId, 'status_change', ts, 'running', 'run spawned');
			return saved;
		} catch (error) {
			this.report('error', `captureSpawn failed for ${input.sessionId}`, error);
			return undefined;
		}
	}

	/** The native session announcement belongs only to this live capture. */
	captureSessionAnnouncement(sessionId: string, announcedSessionId: string): void {
		try {
			const run = this.deps.findActiveRunBySession(sessionId);
			const identity = run && nativeTabSession(run);
			if (!run || !identity || !announcedSessionId) return;
			this.deps.upsertAgentRun({
				...run,
				metadata: {
					...run.metadata,
					nativeTabSession: {
						...identity,
						announcedSessionId,
						...((identity.announcedSessionId &&
							identity.announcedSessionId !== announcedSessionId) ||
						(identity.initialSessionId && identity.initialSessionId !== announcedSessionId)
							? { conflicted: true }
							: {}),
					},
				},
			});
		} catch (error) {
			this.report('error', `captureSessionAnnouncement failed for ${sessionId}`, error);
		}
	}

	/** Retain a structured provider failure without copying raw provider payloads. */
	captureError(sessionId: string, error: AgentError): void {
		try {
			if (!isCapturable(sessionId)) return;
			const run = this.deps.findActiveRunBySession(sessionId);
			if (!run || isTerminalAgentRunStatus(run.status)) return;
			this.deps.upsertAgentRun({
				...run,
				updatedAt: this.now(),
				metadata: {
					...run.metadata,
					agentError: {
						type: error.type,
						message: redactPrompt(error.message),
						recoverable: error.recoverable,
						timestamp: error.timestamp,
					},
				},
			});
		} catch (error) {
			this.report('error', `captureError failed for ${sessionId}`, error);
		}
	}

	/**
	 * Settle a run to completed (exit 0) or failed (nonzero) at process exit,
	 * recording exitCode + duration and running the optional F2 enrich hook.
	 * Filtered and guarded like captureSpawn.
	 */
	async captureExit(input: CaptureExitInput): Promise<AgentRun | undefined> {
		try {
			if (!isCapturable(input.sessionId)) return undefined;
			const existing = this.deps.findActiveRunBySession(input.sessionId);
			if (!existing || isTerminalAgentRunStatus(existing.status)) return undefined;
			const runId = existing.id;

			const ts = this.now();

			let enrichment: Partial<AgentRun> = {};
			if (this.deps.enrich) {
				try {
					enrichment = await this.deps.enrich(existing, input.exitCode);
				} catch (error) {
					this.report('warn', `enrich failed for ${runId}`, error);
				}
			}

			// Merge enrichment first so review findings are visible, THEN derive the
			// terminal status: an exit-0 run with open critical/high findings settles
			// to needs_review, not completed (ISC-8.4/5.8).
			const current = this.deps.getAgentRun(runId);
			if (!current || isTerminalAgentRunStatus(current.status)) return undefined;
			// An enrich hook can wait on git/network while checks, review findings,
			// or a provider error arrive. Apply only fields unchanged since it began;
			// never resurrect a superseded run or overwrite those newer facts.
			const merged: AgentRun = { ...current };
			for (const key of Object.keys(enrichment) as (keyof AgentRun)[]) {
				if (
					['id', 'status', 'createdAt', 'updatedAt', 'sessionId', 'tabId', 'metadata'].includes(key)
				)
					continue;
				if (canonicalJson({ value: existing[key] }) === canonicalJson({ value: current[key] })) {
					Object.assign(merged, { [key]: enrichment[key] });
				}
			}
			const outcome = input.settlement?.outcome;
			const target =
				outcome === 'interrupted'
					? 'cancelled'
					: outcome === 'crashed' || input.signal || current.metadata?.agentError
						? 'failed'
						: deriveTerminalStatus(merged, input.exitCode);
			assertTransition(current.status, target);

			const durationMs = Math.max(0, ts - existing.createdAt);
			const { nativeAnswer, ...settlement } = input.settlement ?? {};
			const next: AgentRun = {
				...merged,
				status: target,
				updatedAt: ts,
				metadata: {
					...(enrichment.metadata ?? {}),
					...(current.metadata ?? {}),
					exitCode: input.exitCode,
					...(input.signal ? { signal: input.signal } : {}),
					...settlement,
					...(input.settlement?.answerTail
						? { answerTail: redactAnswerTail(input.settlement.answerTail) }
						: {}),
					durationMs,
					completedAt: ts,
				},
			};
			const saved = this.deps.upsertAgentRun(
				next,
				nativeAnswer !== undefined
					? redactSecrets(nativeAnswer)
					: input.settlement?.answerTail === undefined
						? undefined
						: redactSecrets(input.settlement.answerTail)
			);
			this.emit(runId, 'status_change', ts, target, `run ${target} (exit ${input.exitCode})`);
			return saved;
		} catch (error) {
			this.report('error', `captureExit failed for ${input.sessionId}`, error);
			return undefined;
		}
	}

	private supersede(prior: AgentRun, replacedBy: string, ts: number): void {
		try {
			assertTransition(prior.status, 'cancelled', { audited: true });
			this.deps.upsertAgentRun({
				...prior,
				status: 'cancelled',
				updatedAt: ts,
				metadata: { ...(prior.metadata ?? {}), supersededBy: replacedBy },
			});
			this.emit(prior.id, 'status_change', ts, 'cancelled', `superseded by ${replacedBy}`);
		} catch (error) {
			this.report('warn', `supersede failed for ${prior.id}`, error);
		}
	}

	private emit(
		runId: string,
		type: string,
		timestamp: number,
		status: AgentRunStatus,
		message: string
	): void {
		try {
			this.deps.appendAgentRunEvent({
				id: `evt:${runId}:${type}:${timestamp}`,
				runId,
				timestamp,
				type,
				status,
				message,
			});
		} catch (error) {
			this.report('warn', `event append failed for ${runId}`, error);
		}
	}
}
