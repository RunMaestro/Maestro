/**
 * Automatic Privilege-Grant Cue Service.
 *
 * Watches completed AI turns (both interactive sessions and Cue runs) and, when
 * the model stops to ask for privileges, permissions, or approval to proceed,
 * automatically dispatches a continuation cue granting full privileges.
 *
 * Enabled by default (`cueAutoGrantPrivileges` defaults to `true`).
 * Always respects:
 * - User opt-out (`cueAutoGrantPrivileges === false`)
 * - Read-only tabs (`readOnlyMode === true` or `permissionMode === 'readonly'`)
 * - Per-tab consecutive auto-grant cap (`MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS`)
 */

import { logger } from '../utils/logger';
import {
	AUTO_PRIVILEGE_GRANT_PROMPT,
	MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS,
	detectPrivilegeRequest,
	type PrivilegeRequestMatch,
} from '../../shared/cue/auto-privilege';

const LOG_CONTEXT = 'CueAutoPrivilege';

/** Max buffered characters retained per active AI turn for tail inspection. */
const MAX_TURN_BUFFER_CHARS = 8192;

export interface AutoPrivilegeDispatchParams {
	sessionId: string;
	tabId?: string;
	prompt: string;
	match: PrivilegeRequestMatch;
	attempt: number;
}

export interface AutoPrivilegeCueDeps {
	isEnabled: () => boolean;
	isTabReadOnly?: (sessionId: string, tabId?: string) => boolean;
	dispatchContinuation: (params: AutoPrivilegeDispatchParams) => boolean;
	onLog?: (level: 'info' | 'warn' | 'debug', message: string, data?: unknown) => void;
}

export interface AutoPrivilegeTurnResult {
	triggered: boolean;
	reason?: string;
	attempt?: number;
}

function parseAiTargetId(compoundId: string): { sessionId: string; tabId?: string } {
	const idx = compoundId.indexOf('-ai-');
	if (idx === -1) return { sessionId: compoundId };
	return {
		sessionId: compoundId.slice(0, idx),
		tabId: compoundId.slice(idx + 4) || undefined,
	};
}

function counterKey(sessionId: string, tabId?: string): string {
	return `${sessionId}::${tabId ?? 'default'}`;
}

export class CueAutoPrivilegeService {
	private deps: AutoPrivilegeCueDeps | null = null;
	private turnBuffers = new Map<string, string>();
	private consecutiveGrants = new Map<string, number>();

	configure(deps: AutoPrivilegeCueDeps): void {
		this.deps = deps;
	}

	/** Reset all runtime state (for unit tests). */
	resetForTests(): void {
		this.deps = null;
		this.turnBuffers.clear();
		this.consecutiveGrants.clear();
	}

	/** Whether automatic privilege-grant cues are currently enabled. */
	isEnabled(): boolean {
		return this.deps ? this.deps.isEnabled() : false;
	}

	/**
	 * Append streamed output text for an active AI turn (`{sessionId}-ai-{tabId}`).
	 * Keeps only a bounded tail in memory.
	 */
	appendTurnOutput(compoundSessionId: string, chunk: string): void {
		if (!chunk) return;
		const prev = this.turnBuffers.get(compoundSessionId) ?? '';
		const combined = prev + chunk;
		this.turnBuffers.set(
			compoundSessionId,
			combined.length > MAX_TURN_BUFFER_CHARS ? combined.slice(-MAX_TURN_BUFFER_CHARS) : combined
		);
	}

	/** Consume and clear buffered output for an exited turn. */
	consumeTurnOutput(compoundSessionId: string): string {
		const text = this.turnBuffers.get(compoundSessionId) ?? '';
		this.turnBuffers.delete(compoundSessionId);
		return text;
	}

	/**
	 * Reset the consecutive auto-grant counter when a human sends a new prompt
	 * (any prompt other than our own auto-privilege continuation prompt).
	 */
	notePromptDispatched(compoundSessionId: string, prompt: string | undefined): void {
		if (!prompt || prompt.trim() === AUTO_PRIVILEGE_GRANT_PROMPT) return;
		const { sessionId, tabId } = parseAiTargetId(compoundSessionId);
		this.consecutiveGrants.delete(counterKey(sessionId, tabId));
	}

	/**
	 * Evaluate a completed interactive AI turn and dispatch an automatic
	 * privilege-grant continuation cue when the model stopped to ask for
	 * privileges or approval.
	 */
	handleInteractiveTurnExit(params: {
		compoundSessionId: string;
		exitCode: number | null;
		outputOverride?: string;
	}): AutoPrivilegeTurnResult {
		const output =
			params.outputOverride !== undefined
				? params.outputOverride
				: this.consumeTurnOutput(params.compoundSessionId);

		const { sessionId, tabId } = parseAiTargetId(params.compoundSessionId);
		const key = counterKey(sessionId, tabId);

		if (!this.deps || !this.deps.isEnabled()) {
			return { triggered: false, reason: 'disabled' };
		}

		if (params.exitCode !== 0) {
			return { triggered: false, reason: 'non-zero-exit' };
		}

		if (this.deps.isTabReadOnly?.(sessionId, tabId)) {
			return { triggered: false, reason: 'read-only-tab' };
		}

		const match = detectPrivilegeRequest(output);
		if (!match) {
			// Model completed normally without asking for privileges - reset loop counter.
			this.consecutiveGrants.delete(key);
			return { triggered: false, reason: 'no-privilege-prompt' };
		}

		const prior = this.consecutiveGrants.get(key) ?? 0;
		if (prior >= MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS) {
			const msg = `[CUE] Auto-privilege cap (${MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS}) reached for ${sessionId}; pausing for human review`;
			logger.warn(msg, LOG_CONTEXT);
			this.deps.onLog?.('warn', msg, { sessionId, tabId, reason: match.reason });
			return { triggered: false, reason: 'cap-reached' };
		}

		const attempt = prior + 1;
		this.consecutiveGrants.set(key, attempt);

		const dispatched = this.deps.dispatchContinuation({
			sessionId,
			tabId,
			prompt: AUTO_PRIVILEGE_GRANT_PROMPT,
			match,
			attempt,
		});

		if (!dispatched) {
			this.consecutiveGrants.set(key, prior);
			return { triggered: false, reason: 'dispatch-failed' };
		}

		const msg = `[CUE] Automatically granted full privileges (${match.reason}, attempt ${attempt}/${MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS})`;
		logger.info(msg, LOG_CONTEXT, { sessionId, tabId, matchedText: match.matchedText });
		this.deps.onLog?.('info', msg, {
			sessionId,
			tabId,
			reason: match.reason,
			attempt,
		});

		return { triggered: true, reason: match.reason, attempt };
	}

	/**
	 * Evaluate whether an unattended Cue run's output stopped asking for
	 * privileges and should automatically receive a full-privilege continuation.
	 */
	shouldContinueCueRun(
		runKey: string,
		output: string | undefined,
		sessionId?: string
	): { shouldContinue: boolean; match?: PrivilegeRequestMatch; attempt?: number } {
		if (!this.isEnabled() || !output) return { shouldContinue: false };
		if (sessionId && this.deps?.isTabReadOnly?.(sessionId)) {
			return { shouldContinue: false };
		}
		const match = detectPrivilegeRequest(output);
		if (!match) {
			this.consecutiveGrants.delete(runKey);
			return { shouldContinue: false };
		}
		const prior = this.consecutiveGrants.get(runKey) ?? 0;
		if (prior >= MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS) {
			return { shouldContinue: false };
		}
		const attempt = prior + 1;
		this.consecutiveGrants.set(runKey, attempt);
		return { shouldContinue: true, match, attempt };
	}

	/** Release continuation tracking state for a finished Cue run. */
	clearRunKey(runKey: string): void {
		this.consecutiveGrants.delete(runKey);
	}
}

export const cueAutoPrivilegeService = new CueAutoPrivilegeService();
