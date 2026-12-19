// Harness rules: whether this Maestro checks for new packs, and what it reports.
// Node-free, so the Settings panel and the CLI read the same rule the main
// process applies. See docs/agent-guides/HARNESS-RULES.md.

import { claudeTurnMayUseTui, type ClaudeTokenModeSource } from '../claudeTokenMode';

/** Settings key. Default on. */
export const HARNESS_RULE_UPDATES_SETTING = 'harnessRuleUpdates';
export const HARNESS_RULE_UPDATES_DEFAULT = true;

/**
 * Settings key, for the machine that publishes packs. The name of a Cue
 * subscription (the publisher cycle) fired as soon as a Claude TUI turn or the
 * canary fails and no newer pack cures it, instead of waiting for its schedule.
 * Unset (the default) does nothing. No UI: set it with `maestro-cli settings set`.
 */
export const HARNESS_RULES_FAILURE_CUE_SETTING = 'harnessRulesFailureCue';

/** The agent fields the effective state reads. */
export type HarnessRulesAgentFields = ClaudeTokenModeSource & {
	toolType: string;
	customPath?: string | null;
	sessionSshRemoteConfig?: { enabled?: boolean } | null;
};

/** Whether any Claude Code agent's turns can run through the claude TUI (maestro-p). */
export function anyClaudeAgentUsesTui(agents: readonly HarnessRulesAgentFields[]): boolean {
	return agents.some(
		(agent) =>
			agent.toolType === 'claude-code' &&
			claudeTurnMayUseTui(agent, { sshEnabled: agent.sessionSshRemoteConfig?.enabled === true })
	);
}

export type HarnessRulesInactiveReason = 'disabled' | 'no-tui-agents';

/**
 * Whether harness rule updates run. Off means no network call at all: the
 * user turned the setting off, or no Claude Code agent runs in TUI mode, so
 * no dialog rule would ever be used.
 */
export type HarnessRulesEffectiveState =
	| { active: true }
	| { active: false; reason: HarnessRulesInactiveReason };

export function harnessRulesEffectiveState(
	settingEnabled: boolean,
	agents: readonly HarnessRulesAgentFields[]
): HarnessRulesEffectiveState {
	if (!settingEnabled) return { active: false, reason: 'disabled' };
	if (!anyClaudeAgentUsesTui(agents)) return { active: false, reason: 'no-tui-agents' };
	return { active: true };
}

/** One sentence for why updates are off, for the Settings panel and the CLI. */
export function harnessRulesInactiveText(reason: HarnessRulesInactiveReason): string {
	return reason === 'disabled'
		? 'Off: harness rule updates are turned off.'
		: 'Off for now: no Claude Code agent runs in TUI (maestro-p) mode, so no dialog fix would be used. It turns on by itself when one does.';
}

/** How the last check for a pack went. */
export interface HarnessRulesFetchResult {
	at: number;
	/** A forced check (a failed TUI turn, the canary, `maestro-cli harness-rules check`). */
	forced: boolean;
	outcome: 'updated' | 'unchanged' | 'rejected' | 'error' | 'throttled';
	/** The serial in force after the check. */
	serial: number | null;
	detail?: string;
}

/** The pack in force, as the status reports it. */
export interface HarnessRulesPackInfo {
	serial: number;
	issuedAt: string;
	expiresAt: string;
	keyId: string;
}

/** What `maestro-cli harness-rules status` and the Settings panel show. */
export interface HarnessRulesStatus {
	setting: boolean;
	effective: HarnessRulesEffectiveState;
	pack: HarnessRulesPackInfo | null;
	/** Why a stored pack is not in force (expired, bad signature), when one is stored. */
	packProblem?: string;
	/** The installed Claude Code version the rule ids below were matched against. */
	claudeVersion: string | null;
	/** Rules in force for that version, built-ins included, in order. */
	ruleIds: string[];
	/** Of those, the ones a downloaded pack added or replaced. */
	downloadedRuleIds: string[];
	lastFetch: HarnessRulesFetchResult | null;
	nextCheckAt: number | null;
}

/** Why a check was asked for. `failure` and `canary` are throttled; `cli` is a person asking. */
export type HarnessRulesCheckSource = 'schedule' | 'failure' | 'canary' | 'cli';

/** What one check did: ran (and how it went), or did not run and why. */
export type HarnessRulesCheckOutcome =
	| { ran: true; result: HarnessRulesFetchResult }
	| { ran: false; reason: string; effective: HarnessRulesEffectiveState };

/**
 * maestro-p failure codes that a dialog rule can cause or cure: Claude never
 * reached its input prompt (`ready_timeout`), quit under an unanswered dialog
 * (`tui_exited`), or held a blocking dialog no rule answered
 * (`startup_dialog_blocked`). A turn that ends on one of these forces a pack
 * check (src/main/harness-rules/harness-rules-service.ts).
 */
export const HARNESS_RULES_RECOVERY_FAILURES: ReadonlySet<string> = new Set([
	'ready_timeout',
	'tui_exited',
	'startup_dialog_blocked',
]);

/** A TUI failure a newer pack may cure, read off maestro-p's failed `result` envelope. */
export interface HarnessRulesFailure {
	code: string;
	/** The pack serial the failed turn ran with; null when it ran on built-ins only. */
	ranWithSerial: number | null;
}

/**
 * The harness-rules failure in an agent error's `parsedJson`, or null when the
 * error is anything else. maestro-p stamps `harness_rules_serial` on the
 * envelope when a downloaded pack was in use.
 */
export function harnessRulesFailureOf(parsedJson: unknown): HarnessRulesFailure | null {
	if (!parsedJson || typeof parsedJson !== 'object') return null;
	const obj = parsedJson as Record<string, unknown>;
	if (obj.type !== 'result' || obj.is_error !== true) return null;
	const code = typeof obj.error === 'string' ? obj.error.trim() : '';
	if (!HARNESS_RULES_RECOVERY_FAILURES.has(code)) return null;
	const serial = obj.harness_rules_serial;
	return {
		code,
		ranWithSerial: typeof serial === 'number' && Number.isInteger(serial) ? serial : null,
	};
}
