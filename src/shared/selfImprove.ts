/**
 * Shared types, defaults, prompt builders, parsers, and rollback logic for
 * Maestro's built-in Recursive Self-Improvement Loop (Auto-Optimize).
 */

export type SelfImproveMode = 'off' | 'learn' | 'verify-and-learn' | 'polish-until-great';

export type PlaybookRuleScope = 'workspace' | 'global';

export type PlaybookRuleCategory = 'verification' | 'workflow' | 'style' | 'pitfall';

export type SelfImproveActivityStatus =
	| 'idle'
	| 'verifying'
	| 'refining'
	| 'evaluating'
	| 'distilling';

export const DEFAULT_SELF_IMPROVE_MODE: SelfImproveMode = 'verify-and-learn';
export const DEFAULT_SELF_IMPROVE_MAX_REFINEMENTS = 2;
export const DEFAULT_POLISH_MAX_REFINEMENTS = 5;
export const MAX_SELF_IMPROVE_REFINEMENTS = 10;
export const VERIFY_AUTO_REFINE_THRESHOLD = 85;
export const POLISH_AUTO_REFINE_THRESHOLD = 95;
export const MAX_WORKSPACE_PLAYBOOK_RULES = 12;
export const MAX_GLOBAL_PLAYBOOK_RULES = 8;
export const MAX_PLAYBOOK_PROMPT_CHARS = 2400;
export const MAX_STORED_SNAPSHOTS = 20;
export const MAX_RECENT_EVALUATIONS = 25;

/**
 * Prefix embedded at the start of automatic inner-loop refinement prompts so
 * the engine recognizes its own follow-ups and never treats them as human
 * corrections or resets the per-task refinement cap.
 */
export interface AiSearchRequest {
	query: string;
	cwd?: string;
	agentType?: string;
	contextSummary: string;
}

export interface AiSearchMatchRef {
	label: string;
	reason: string;
	sessionId?: string;
	tabId?: string;
	groupChatId?: string;
	settingId?: string;
}

export interface AiSearchResult {
	answer: string;
	matches: AiSearchMatchRef[];
	error?: string;
}

export function parseAiSearchResponse(raw: string): AiSearchResult | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const parsed = (extractLastJsonObject(trimmed, 'answer') ??
		extractLastJsonObject(trimmed, 'matches')) as Partial<AiSearchResult> | null;
	if (parsed) {
		const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
		const matches: AiSearchMatchRef[] = Array.isArray(parsed.matches)
			? parsed.matches
					.filter((m): m is AiSearchMatchRef =>
						Boolean(m && typeof m === 'object' && typeof m.label === 'string')
					)
					.slice(0, 6)
					.map((m) => ({
						label: m.label.trim().slice(0, 120),
						reason: typeof m.reason === 'string' ? m.reason.trim().slice(0, 180) : '',
						...(typeof m.sessionId === 'string' && m.sessionId ? { sessionId: m.sessionId } : {}),
						...(typeof m.tabId === 'string' && m.tabId ? { tabId: m.tabId } : {}),
						...(typeof m.groupChatId === 'string' && m.groupChatId
							? { groupChatId: m.groupChatId }
							: {}),
						...(typeof m.settingId === 'string' && m.settingId ? { settingId: m.settingId } : {}),
					}))
			: [];
		if (answer || matches.length > 0) {
			return {
				answer: answer || 'Found matching items in your workspace.',
				matches,
			};
		}
	}
	return { answer: trimmed.slice(0, 2000), matches: [] };
}

export const AUTO_REFINE_PROMPT_MARKER = '[Maestro Auto-Optimize]';

export interface PlaybookRule {
	id: string;
	text: string;
	scope: PlaybookRuleScope;
	category: PlaybookRuleCategory;
	createdAt: number;
	updatedAt: number;
	pinned?: boolean;
}

export interface PlaybookSnapshot {
	version: number;
	timestamp: number;
	rules: PlaybookRule[];
	reason: string;
	avgScoreBefore?: number | null;
}

export interface ObjectiveCheckResult {
	name: string;
	command: string;
	passed: boolean;
	durationMs: number;
	outputSnippet?: string;
	timedOut?: boolean;
}

export interface LiveBrowserSnapshot {
	url: string;
	title: string;
	visibleTextSnippet: string;
	brokenImages: string[];
	errorSignals: string[];
	screenshotDataUrl?: string;
}

export interface TurnEvaluation {
	id: string;
	timestamp: number;
	sessionId: string;
	tabId?: string;
	cwd: string;
	agentType: string;
	promptSummary: string;
	score: number;
	checks: ObjectiveCheckResult[];
	checkPassRate: number | null;
	refinementAttempt: number;
	userCorrectionDetected: boolean;
	userCorrectionNote?: string;
	summary: string;
	lessons: string[];
	playbookVersion: number;
	source: 'ai' | 'heuristic';
}

export interface SelfImproveState {
	mode: SelfImproveMode;
	maxRefinements: number;
	paused: boolean;
	cwd: string;
	version: number;
	rules: PlaybookRule[];
	snapshots: PlaybookSnapshot[];
	recentEvaluations: TurnEvaluation[];
	rollingScore: number | null;
	totalRuns: number;
	refinementsTriggered: number;
	autoRollbacks: number;
	activeStatus: SelfImproveActivityStatus;
	lastActivity?: string;
}

export interface EvaluatorAIResult {
	score: number;
	satisfied: boolean;
	gap: string | null;
	summary: string;
	lessons: string[];
}

export interface DistillerAIResult {
	workspaceRules: Array<{ text: string; category: PlaybookRuleCategory }>;
	globalRules: Array<{ text: string; category: PlaybookRuleCategory }>;
	reason: string;
}

/**
 * Check whether a prompt was dispatched by Maestro's own inner refinement loop.
 */
export function isAutoRefinePrompt(prompt: string | undefined): boolean {
	return Boolean(prompt && prompt.trimStart().startsWith(AUTO_REFINE_PROMPT_MARKER));
}

/** True only for http:// or https:// URLs safe to inspect in the browser probe. */
export function isHttpOrHttpsUrl(rawUrl: string): boolean {
	if (typeof rawUrl !== 'string') return false;
	const trimmed = rawUrl.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

const USER_CORRECTION_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{
		pattern: /\b(that didn'?t work|still broken|still failing|not working|doesn'?t work)\b/i,
		reason: 'reported broken outcome',
	},
	{
		pattern: /\b(why did (this|that|it) fail|why isn'?t (this|that|it))\b/i,
		reason: 'asked why it failed',
	},
	{ pattern: /^(no[,!\s]|nope[,!\s]|wrong[,!\s]|wait[,!\s])/i, reason: 'direct correction' },
	{
		pattern: /\b(you forgot|you missed|didn'?t (rename|update|fix|add|remove|change)|forgot to)\b/i,
		reason: 'pointed out missed requirement',
	},
	{
		pattern: /\b(undo|revert|roll ?back|put it back|don'?t do that|stop doing)\b/i,
		reason: 'requested undo or restraint',
	},
	{
		pattern: /\b(fix (that|this|it)|try again|broken again|still (shows?|has|broken))\b/i,
		reason: 'requested follow-up fix',
	},
];

/**
 * Lightweight zero-token detector for implicit negative feedback when a user
 * follows up on a completed turn with a correction or failure report.
 */
export function detectUserCorrection(prompt: string): { isCorrection: boolean; reason?: string } {
	const trimmed = prompt.trim();
	if (!trimmed || trimmed.length > 600 || isAutoRefinePrompt(trimmed)) {
		return { isCorrection: false };
	}
	for (const { pattern, reason } of USER_CORRECTION_PATTERNS) {
		if (pattern.test(trimmed)) {
			return { isCorrection: true, reason };
		}
	}
	return { isCorrection: false };
}

/**
 * Format active workspace and global playbook rules into a compact,
 * token-bounded system-prompt appendix injected into new agent turns.
 */
export function formatPlaybookForSystemPrompt(
	workspaceRules: readonly PlaybookRule[],
	globalRules: readonly PlaybookRule[]
): string | null {
	if (workspaceRules.length === 0 && globalRules.length === 0) {
		return null;
	}

	const lines: string[] = [
		'## Maestro Auto-Optimize Playbook (Learned From Past Runs)',
		'Apply these concise project and user guidelines automatically unless the current request explicitly overrides them:',
	];

	if (workspaceRules.length > 0) {
		lines.push('', '### Workspace Guidelines');
		for (const rule of workspaceRules) {
			lines.push(`- [${rule.category}] ${rule.text.trim()}`);
		}
	}

	if (globalRules.length > 0) {
		lines.push('', '### User Preferences');
		for (const rule of globalRules) {
			lines.push(`- [${rule.category}] ${rule.text.trim()}`);
		}
	}

	const joined = lines.join('\n');
	if (joined.length <= MAX_PLAYBOOK_PROMPT_CHARS) {
		return joined;
	}
	return `${joined.slice(0, MAX_PLAYBOOK_PROMPT_CHARS - 20).trimEnd()}\n- (truncated)`;
}

/**
 * Build a crisp, surgical follow-up prompt for the inner verify-and-refine loop.
 */
export function buildAutoRefinePrompt(params: {
	attempt: number;
	maxAttempts: number;
	originalPrompt: string;
	failedChecks: readonly ObjectiveCheckResult[];
	criticGap?: string | null;
	browserSnapshot?: LiveBrowserSnapshot | null;
	polishMode?: boolean;
	targetScore?: number;
}): string {
	const header = params.polishMode
		? `${AUTO_REFINE_PROMPT_MARKER} Polish pass ${params.attempt}/${params.maxAttempts} (target >= ${params.targetScore ?? POLISH_AUTO_REFINE_THRESHOLD}%) found high-impact issues to fix before finishing.`
		: `${AUTO_REFINE_PROMPT_MARKER} Automated verification pass ${params.attempt}/${params.maxAttempts} found issues to resolve before finishing.`;

	const sections: string[] = [header];

	if (params.failedChecks.length > 0) {
		sections.push('', 'Failed workspace checks:');
		for (const check of params.failedChecks) {
			const statusLabel = check.timedOut ? 'TIMED OUT' : 'FAILED';
			sections.push(`- \`${check.command}\` (${check.name}: ${statusLabel})`);
			if (check.outputSnippet?.trim()) {
				sections.push('```', check.outputSnippet.trim().slice(-1200), '```');
			}
		}
	}

	if (params.browserSnapshot) {
		const snap = params.browserSnapshot;
		const issues: string[] = [];
		if (snap.brokenImages.length > 0) {
			issues.push(
				`- Broken images (${snap.brokenImages.length}): ${snap.brokenImages.slice(0, 5).join(', ')}`
			);
		}
		if (snap.errorSignals.length > 0) {
			issues.push(`- Visible/runtime error signals: ${snap.errorSignals.slice(0, 6).join(' | ')}`);
		}
		if (issues.length > 0) {
			sections.push('', `Live browser inspection (${snap.url}):`, ...issues);
		}
	}

	if (params.criticGap?.trim()) {
		sections.push('', `Unresolved gap vs. user request: ${params.criticGap.trim()}`);
	}

	sections.push(
		'',
		params.polishMode
			? 'Fix the root cause(s) above cleanly, verify the live behavior and automated checks (not just compilation), and briefly summarize what you improved. Do not undo unrelated working changes.'
			: 'Fix the root cause(s) above cleanly, re-verify that the failing checks pass, and briefly summarize what you fixed. Do not undo unrelated working changes.'
	);

	return sections.join('\n');
}

/**
 * Build a compact single-turn prompt for the background AI evaluator.
 */
export function buildEvaluatorPrompt(params: {
	userPrompt: string;
	agentOutput: string;
	checks: readonly ObjectiveCheckResult[];
	refinementAttempt: number;
	browserSnapshot?: LiveBrowserSnapshot | null;
	strictPolish?: boolean;
}): string {
	const checkSummary =
		params.checks.length > 0
			? params.checks
					.map(
						(c) =>
							`- ${c.name} (${c.command}): ${c.passed ? 'PASS' : c.timedOut ? 'TIMEOUT' : 'FAIL'}${
								!c.passed && c.outputSnippet
									? ` | ${c.outputSnippet.slice(-260).replace(/\s+/g, ' ')}`
									: ''
							}`
					)
					.join('\n')
			: '(no automated workspace checks ran)';

	const browserLines: string[] = [];
	if (params.browserSnapshot) {
		const snap = params.browserSnapshot;
		browserLines.push(
			'',
			'Live Browser Inspection (captured from active app tab after turn):',
			`- URL: ${snap.url}`,
			`- Title: ${snap.title || '(none)'}`,
			`- Screenshot attached: ${snap.screenshotDataUrl ? 'YES (inspect visual layout, charts, data, and polish carefully)' : 'no'}`,
			`- Broken images: ${snap.brokenImages.length > 0 ? snap.brokenImages.slice(0, 5).join(', ') : 'none'}`,
			`- Runtime/UI error signals: ${snap.errorSignals.length > 0 ? snap.errorSignals.slice(0, 6).join(' | ') : 'none'}`,
			`- Visible page text excerpt: ${snap.visibleTextSnippet ? snap.visibleTextSnippet.slice(0, 1000) : '(empty)'}`
		);
	}

	const rubricLines = params.strictPolish
		? [
				'Scoring rubric (0-100, STRICT POLISH MODE - target >= 95):',
				'- 95-100: Genuinely great. Live UI/data looks accurate and polished, all checks passed, zero runtime/visual defects or domain plausibility issues.',
				'- 80-94: Working but still has a clear visual, UX, data accuracy, edge-case, or verification improvement worth fixing in the next pass.',
				'- 50-79: Partial completion, unverified claims, domain/data bugs, or missing polish.',
				'- 0-49: Failed, crashed, broken UI, or missed core goal.',
				'',
				'Rules:',
				'1. Be skeptical of the agent prose. Trust the Live Browser Inspection, attached screenshot, and Automated Workspace Checks over self-reported claims.',
				'2. If score < 95, set "satisfied": false and provide the SINGLE highest-impact concrete, actionable "gap" to fix next. Only set "satisfied": true and "gap": null when score >= 95.',
				'3. Only include "lessons" if there is a genuinely reusable, specific pattern or pitfall for future tasks (otherwise []). Keep each lesson under 120 chars.',
				`4. Refinement attempt count so far: ${params.refinementAttempt}.`,
			]
		: [
				'Scoring rubric (0-100):',
				'- 90-100: Fully satisfied request, all checks passed, clean execution.',
				'- 70-89: Mostly satisfied, minor polish or non-critical issue.',
				'- 40-69: Partial completion, skipped requirement, or failing check.',
				'- 0-39: Failed, errored, or missed core goal.',
				'',
				'Rules:',
				'1. Trust the Live Browser Inspection, attached screenshot, and Automated Workspace Checks over agent self-reports.',
				'2. Set "satisfied" to false and provide a concrete, actionable "gap" if a clear requirement was missed, broken, or shows live UI/data defects. Otherwise set "gap": null.',
				'3. Only include "lessons" if there is a genuinely reusable, specific pattern or pitfall for future tasks (otherwise []). Keep each lesson under 120 chars.',
				`4. Refinement attempt count so far: ${params.refinementAttempt}.`,
			];

	return [
		'You are Maestro Auto-Optimize Evaluator. Score the completed agent turn and extract reusable lessons.',
		'Reply with ONLY a single-line JSON object and no markdown fences or extra text:',
		'{"score":0,"satisfied":true,"gap":null,"summary":"<1 short sentence>","lessons":["<0-2 concise reusable rules>"]}',
		'',
		...rubricLines,
		'',
		'User Request:',
		params.userPrompt.slice(0, 1200),
		'',
		'Automated Workspace Checks:',
		checkSummary,
		...browserLines,
		'',
		'Agent Output Tail:',
		params.agentOutput.slice(-3000),
	].join('\n');
}

/**
 * Build a compact single-turn prompt for the background Playbook Distiller.
 */
export function buildDistillerPrompt(params: {
	currentWorkspaceRules: readonly PlaybookRule[];
	currentGlobalRules: readonly PlaybookRule[];
	recentEvaluations: readonly TurnEvaluation[];
}): string {
	const formatRules = (rules: readonly PlaybookRule[]) =>
		rules.length > 0
			? rules.map((r) => `- [${r.category}]${r.pinned ? ' (PINNED)' : ''} ${r.text}`).join('\n')
			: '(none)';

	const evalLines = params.recentEvaluations.slice(-12).map((ev) => {
		const parts = [
			`score=${ev.score}`,
			ev.refinementAttempt > 0 ? `retries=${ev.refinementAttempt}` : null,
			ev.userCorrectionDetected ? `USER_CORRECTION="${ev.userCorrectionNote ?? 'yes'}"` : null,
			ev.checks.length > 0
				? `checks=${ev.checks.filter((c) => c.passed).length}/${ev.checks.length}`
				: null,
			`prompt="${ev.promptSummary}"`,
			ev.summary ? `summary="${ev.summary}"` : null,
			ev.lessons.length > 0 ? `lessons=[${ev.lessons.join('; ')}]` : null,
		].filter(Boolean);
		return `- ${parts.join(' | ')}`;
	});

	return [
		'You are Maestro Auto-Optimize Distiller. Maintain a crisp, high-signal playbook of rules that help future coding/agent tasks succeed on the first try.',
		'Reply with ONLY a single-line JSON object and no markdown fences or extra text:',
		'{"workspaceRules":[{"text":"...","category":"verification|workflow|style|pitfall"}],"globalRules":[{"text":"...","category":"verification|workflow|style|pitfall"}],"reason":"<short 1-line summary of what changed>"}',
		'',
		'Rules:',
		`1. Keep at most ${MAX_WORKSPACE_PLAYBOOK_RULES} workspaceRules (repo-specific commands, build/test steps, architecture pitfalls) and at most ${MAX_GLOBAL_PLAYBOOK_RULES} globalRules (cross-project user style/preferences).`,
		'2. Preserve all (PINNED) rules verbatim.',
		'3. Merge duplicates, prune stale or vague platitudes ("write clean code"), and keep every rule concrete and <= 140 chars.',
		'4. Prioritize lessons from USER_CORRECTION entries, failed checks, and multi-retry tasks.',
		'',
		'Current Workspace Rules:',
		formatRules(params.currentWorkspaceRules),
		'',
		'Current Global Rules:',
		formatRules(params.currentGlobalRules),
		'',
		'Recent Run Evaluations:',
		evalLines.join('\n') || '(none)',
	].join('\n');
}

function stripAnsi(text: string): string {
	return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

function extractLastJsonObject(raw: string, requiredKey: string): Record<string, unknown> | null {
	const cleaned = stripAnsi(raw).trim();
	if (!cleaned) return null;

	const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const direct = fenceMatch ? fenceMatch[1].trim() : cleaned;
	try {
		const parsed = JSON.parse(direct);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && requiredKey in parsed) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// Fall through to balanced-brace scan.
	}

	let last: Record<string, unknown> | null = null;
	for (let i = 0; i < cleaned.length; i++) {
		if (cleaned[i] !== '{') continue;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let j = i; j < cleaned.length; j++) {
			const ch = cleaned[j];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === '\\') escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === '{') depth++;
			else if (ch === '}') {
				depth--;
				if (depth === 0) {
					const slice = cleaned.slice(i, j + 1);
					if (slice.includes(`"${requiredKey}"`)) {
						try {
							const parsed = JSON.parse(slice);
							if (
								parsed &&
								typeof parsed === 'object' &&
								!Array.isArray(parsed) &&
								requiredKey in parsed
							) {
								last = parsed as Record<string, unknown>;
							}
						} catch {
							// Ignore malformed candidates.
						}
					}
					break;
				}
			}
		}
	}

	return last;
}

function normalizeCategory(raw: unknown): PlaybookRuleCategory {
	if (raw === 'verification' || raw === 'workflow' || raw === 'style' || raw === 'pitfall') {
		return raw;
	}
	return 'workflow';
}

export function parseEvaluatorResponse(raw: string): EvaluatorAIResult | null {
	const obj = extractLastJsonObject(raw, 'score');
	if (!obj) return null;

	const rawScore = Number(obj.score);
	if (!Number.isFinite(rawScore)) return null;
	const score = Math.max(0, Math.min(100, Math.round(rawScore)));
	const satisfied = typeof obj.satisfied === 'boolean' ? obj.satisfied : score >= 70;
	const gap =
		typeof obj.gap === 'string' && obj.gap.trim().length > 0 ? obj.gap.trim().slice(0, 400) : null;
	const summary =
		typeof obj.summary === 'string' && obj.summary.trim().length > 0
			? obj.summary.trim().slice(0, 220)
			: satisfied
				? 'Completed cleanly.'
				: 'Completed with gaps.';
	const lessons = Array.isArray(obj.lessons)
		? obj.lessons
				.filter((item): item is string => typeof item === 'string' && item.trim().length > 5)
				.map((item) => item.trim().slice(0, 160))
				.slice(0, 3)
		: [];

	return { score, satisfied, gap, summary, lessons };
}

export function parseDistillerResponse(raw: string): DistillerAIResult | null {
	const obj = extractLastJsonObject(raw, 'workspaceRules');
	if (!obj) return null;

	const parseRuleList = (
		list: unknown,
		cap: number
	): Array<{ text: string; category: PlaybookRuleCategory }> => {
		if (!Array.isArray(list)) return [];
		const out: Array<{ text: string; category: PlaybookRuleCategory }> = [];
		const seen = new Set<string>();
		for (const item of list) {
			if (out.length >= cap) break;
			if (!item || typeof item !== 'object') continue;
			const record = item as { text?: unknown; category?: unknown };
			if (typeof record.text !== 'string') continue;
			const text = record.text.trim().slice(0, 160);
			if (text.length < 6) continue;
			const key = text.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ text, category: normalizeCategory(record.category) });
		}
		return out;
	};

	const workspaceRules = parseRuleList(obj.workspaceRules, MAX_WORKSPACE_PLAYBOOK_RULES);
	const globalRules = parseRuleList(obj.globalRules, MAX_GLOBAL_PLAYBOOK_RULES);
	const reason =
		typeof obj.reason === 'string' && obj.reason.trim().length > 0
			? obj.reason.trim().slice(0, 180)
			: 'Updated learned rules from recent evaluations';

	return { workspaceRules, globalRules, reason };
}

/**
 * Compute deterministic fallback score when AI evaluation is unavailable or
 * skipped (e.g., offline or CLI timeout).
 */
export function computeHeuristicScore(params: {
	exitCode: number | null;
	checks: readonly ObjectiveCheckResult[];
	refinementAttempt: number;
	userCorrectionDetected?: boolean;
}): number {
	let score = params.exitCode === 0 ? 84 : 32;
	if (params.checks.length > 0) {
		const passed = params.checks.filter((c) => c.passed).length;
		const ratio = passed / params.checks.length;
		score = Math.round(score * 0.35 + ratio * 100 * 0.65);
	}
	if (params.refinementAttempt > 0) {
		score = Math.max(0, score - params.refinementAttempt * 6);
	}
	if (params.userCorrectionDetected) {
		score = Math.max(0, score - 25);
	}
	return Math.max(0, Math.min(100, score));
}

/**
 * Compute rolling average score over the most recent evaluations (up to `window`).
 */
export function computeRollingScore(
	evaluations: readonly TurnEvaluation[],
	window = 10
): number | null {
	if (evaluations.length === 0) return null;
	const slice = evaluations.slice(-window);
	const sum = slice.reduce((acc, ev) => acc + ev.score, 0);
	return Math.round(sum / slice.length);
}

/**
 * Determine whether the current playbook version caused a meaningful quality
 * regression and should automatically roll back to the previous best snapshot.
 */
export function detectPlaybookRegression(params: {
	evaluations: readonly TurnEvaluation[];
	currentVersion: number;
	snapshots: readonly PlaybookSnapshot[];
	minRunsOnVersion?: number;
	dropThreshold?: number;
}): { shouldRollback: boolean; targetVersion?: number; currentAvg?: number; baselineAvg?: number } {
	const minRuns = params.minRunsOnVersion ?? 3;
	const dropThreshold = params.dropThreshold ?? 12;

	if (params.currentVersion <= 1 || params.snapshots.length < 2) {
		return { shouldRollback: false };
	}

	// Ignore critic-failure heuristic scores that have neither objective checks nor an
	// explicit user correction so an offline/unauthenticated evaluator never triggers a
	// false playbook rollback.
	const currentRuns = params.evaluations.filter(
		(e) =>
			e.playbookVersion === params.currentVersion &&
			(e.source === 'ai' || e.userCorrectionDetected || e.checkPassRate !== null)
	);
	if (currentRuns.length < minRuns) {
		return { shouldRollback: false };
	}

	const currentAvg =
		currentRuns.reduce((sum, ev) => sum + ev.score, 0) / Math.max(1, currentRuns.length);

	// Compare against the highest-scoring prior snapshot baseline.
	const priorSnapshots = params.snapshots.filter((s) => s.version < params.currentVersion);
	let bestBaseline: { version: number; avg: number } | null = null;
	for (const snap of priorSnapshots) {
		const priorRuns = params.evaluations.filter((e) => e.playbookVersion === snap.version);
		const avg =
			priorRuns.length >= 2
				? priorRuns.reduce((sum, ev) => sum + ev.score, 0) / priorRuns.length
				: (snap.avgScoreBefore ?? null);
		if (avg !== null && (!bestBaseline || avg > bestBaseline.avg)) {
			bestBaseline = { version: snap.version, avg };
		}
	}

	if (!bestBaseline) {
		return { shouldRollback: false };
	}

	if (bestBaseline.avg - currentAvg >= dropThreshold) {
		return {
			shouldRollback: true,
			targetVersion: bestBaseline.version,
			currentAvg: Math.round(currentAvg),
			baselineAvg: Math.round(bestBaseline.avg),
		};
	}

	return { shouldRollback: false };
}

/**
 * Render a clean human-readable markdown mirror of the playbook for
 * `.maestro/self-improve/playbook.md`.
 */
export function renderPlaybookMarkdown(params: {
	version: number;
	rules: readonly PlaybookRule[];
	rollingScore: number | null;
	totalRuns: number;
}): string {
	const workspaceRules = params.rules.filter((r) => r.scope === 'workspace');
	const globalRules = params.rules.filter((r) => r.scope === 'global');

	const lines: string[] = [
		`# Maestro Auto-Optimize Playbook (v${params.version})`,
		'',
		`> Managed automatically by Maestro's Recursive Self-Improvement Loop.`,
		`> Runs evaluated: ${params.totalRuns}${params.rollingScore !== null ? ` | Rolling score: ${params.rollingScore}%` : ''}`,
		'',
		'## Workspace Rules',
		...(workspaceRules.length > 0
			? workspaceRules.map((r) => `- **[${r.category}]**${r.pinned ? ' *(pinned)*' : ''} ${r.text}`)
			: ['- *(No workspace rules learned yet)*']),
		'',
		'## Global User Preferences',
		...(globalRules.length > 0
			? globalRules.map((r) => `- **[${r.category}]**${r.pinned ? ' *(pinned)*' : ''} ${r.text}`)
			: ['- *(No global rules learned yet)*']),
		'',
	];

	return lines.join('\n');
}
