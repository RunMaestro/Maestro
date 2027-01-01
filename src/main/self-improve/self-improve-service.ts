/**
 * Maestro Built-in Recursive Self-Improvement Loop (Auto-Optimize Service).
 *
 * Zero-config, always-on (configurable in Settings) engine with two nested loops:
 *
 * 1. Inner Loop (Live Verify & Refine):
 *    After a coding turn completes cleanly, runs fast auto-detected workspace
 *    checks (when files changed) and/or a critic check. If failures or clear
 *    unfulfilled gaps exist, dispatches a surgical auto-refinement prompt back
 *    into the active tab (capped at `maxRefinements`, stopping early on repeat
 *    failure signatures).
 *
 * 2. Outer Loop (Cross-Task Meta-Learning):
 *    Scores every completed turn asynchronously (AI evaluator with deterministic
 *    fallback), captures zero-token implicit user corrections, distills reusable
 *    rules into `.maestro/self-improve/playbook.md` (+ global preferences),
 *    injects active rules into future agent turns, snapshots every version, and
 *    automatically rolls back if rolling scores regress.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type Store from 'electron-store';
import { logger } from '../utils/logger';
import { buildAgentArgs, applyAgentConfigOverrides } from '../utils/agent-args';
import { createOutputParser } from '../parsers/parser-factory';
import { cheapTurnSettings } from '../../shared/modelTiers';
import { isWindows } from '../../shared/platformDetection';
import type { ToolType } from '../../shared/types';
import type { ProcessManager } from '../process-manager';
import type { AgentDetector } from '../agents';
import type { AgentConfigsData, MaestroSettings } from '../stores/types';
import {
	DEFAULT_POLISH_MAX_REFINEMENTS,
	DEFAULT_SELF_IMPROVE_MAX_REFINEMENTS,
	DEFAULT_SELF_IMPROVE_MODE,
	MAX_GLOBAL_PLAYBOOK_RULES,
	MAX_RECENT_EVALUATIONS,
	MAX_SELF_IMPROVE_REFINEMENTS,
	MAX_STORED_SNAPSHOTS,
	MAX_WORKSPACE_PLAYBOOK_RULES,
	POLISH_AUTO_REFINE_THRESHOLD,
	VERIFY_AUTO_REFINE_THRESHOLD,
	buildAutoRefinePrompt,
	buildDistillerPrompt,
	buildEvaluatorPrompt,
	computeHeuristicScore,
	computeRollingScore,
	detectPlaybookRegression,
	detectUserCorrection,
	formatPlaybookForSystemPrompt,
	isAutoRefinePrompt,
	parseAiSearchResponse,
	parseDistillerResponse,
	parseEvaluatorResponse,
	renderPlaybookMarkdown,
	type AiSearchRequest,
	type AiSearchResult,
	type DistillerAIResult,
	type EvaluatorAIResult,
	type LiveBrowserSnapshot,
	type ObjectiveCheckResult,
	type PlaybookRule,
	type PlaybookRuleCategory,
	type PlaybookRuleScope,
	type PlaybookSnapshot,
	type SelfImproveActivityStatus,
	type SelfImproveMode,
	type SelfImproveState,
	type TurnEvaluation,
} from '../../shared/selfImprove';
import {
	discoverLinkedProjectDirs,
	hasRecentWorkspaceCodeChanges,
	runWorkspaceChecks,
} from './check-runner';

const LOG_CONTEXT = 'SelfImprove';
const MAX_TURN_BUFFER_CHARS = 12_288;
const USER_CORRECTION_WINDOW_MS = 10 * 60 * 1000;
const EPHEMERAL_AI_TIMEOUT_MS = 60_000;
const EPHEMERAL_AI_VISION_TIMEOUT_MS = 90_000;
const EPHEMERAL_PROVIDER_COOLDOWN_MS = 10 * 60 * 1000;
const DISTILL_EVERY_N_EVALS = 3;
const INTERNAL_SESSION_PREFIXES = [
	'tab-naming-',
	'workspace-naming-',
	'self-improve-',
	'group-chat-',
];

interface StoredWorkspacePlaybook {
	version: number;
	paused: boolean;
	rules: PlaybookRule[];
	snapshots: PlaybookSnapshot[];
	refinementsTriggered: number;
	autoRollbacks: number;
	evalsSinceDistill: number;
}

interface StoredGlobalPlaybook {
	rules: PlaybookRule[];
}

interface ActiveTurnContext {
	compoundSessionId: string;
	sessionId: string;
	tabId?: string;
	cwd: string;
	agentType: string;
	userPrompt: string;
	startedAt: number;
	readOnly: boolean;
	refinementAttempt: number;
	lastFailureSignature?: string;
	generation: number;
}

interface LastCompletedTurnRef {
	cwd: string;
	evalId: string;
	completedAt: number;
	agentType: string;
}

export interface SelfImproveDispatchParams {
	sessionId: string;
	tabId?: string;
	prompt: string;
	attempt: number;
}

export interface SelfImproveServiceDeps {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	settingsStore: Store<MaestroSettings>;
	agentConfigsStore: Store<AgentConfigsData>;
	getUserDataPath: () => string;
	isTabReadOnly?: (sessionId: string, tabId?: string) => boolean;
	dispatchContinuation: (params: SelfImproveDispatchParams) => boolean;
	/** Optional override for running workspace checks (used in unit tests). */
	runChecks?: (cwd: string, extraDirs?: readonly string[]) => Promise<ObjectiveCheckResult[]>;
	/** Optional override for detecting workspace code changes (used in unit tests). */
	hasCodeChanges?: (
		cwd: string,
		sinceMs: number,
		extraDirs?: readonly string[]
	) => Promise<boolean>;
	/** Optional live browser screenshot + DOM runtime probe for the session's active browser tab. */
	captureBrowserSnapshot?: (sessionId: string) => Promise<LiveBrowserSnapshot | null>;
	/** Optional override for running an ephemeral AI turn (used in unit tests). */
	runEphemeralAi?: (params: {
		agentType: string;
		cwd: string;
		prompt: string;
		purpose: 'eval' | 'distill';
		images?: string[];
	}) => Promise<string | null>;
}

function parseAiTargetId(compoundId: string): { sessionId: string; tabId?: string } {
	const idx = compoundId.indexOf('-ai-');
	if (idx === -1) return { sessionId: compoundId };
	return {
		sessionId: compoundId.slice(0, idx),
		tabId: compoundId.slice(idx + 4) || undefined,
	};
}

function tabKey(sessionId: string, tabId?: string): string {
	return `${sessionId}::${tabId ?? 'default'}`;
}

function normalizeCwdKey(cwd: string): string {
	return path.resolve(cwd).replace(/[/\\]+$/, '');
}

function isInternalSessionId(sessionId: string): boolean {
	if (!sessionId) return true;
	if (INTERNAL_SESSION_PREFIXES.some((prefix) => sessionId.startsWith(prefix))) return true;
	if (/-batch-\d+$|-synopsis-\d+$|-terminal$/.test(sessionId)) return true;
	return false;
}

function extractStreamText(agentType: string, raw: string): string | null {
	const parser = createOutputParser(agentType);
	if (!parser) return null;

	let sawJson = false;
	let resultText = '';
	let assistantText = '';

	for (const line of raw.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== 'object') continue;
		sawJson = true;
		const event = parser.parseJsonObject(parsed);
		if (!event) continue;
		if (parser.isResultMessage(event)) {
			if (event.text) resultText = event.text;
		} else if (event.type === 'text' && !event.isReasoning && event.text) {
			assistantText += event.text;
		}
	}

	if (!sawJson) return null;
	const combined = (resultText || assistantText).trim();
	return combined.length > 0 ? combined : null;
}

export class SelfImproveService {
	private deps: SelfImproveServiceDeps | null = null;
	private turnBuffers = new Map<string, string>();
	private activeTurns = new Map<string, ActiveTurnContext>();
	private activeTaskByTab = new Map<
		string,
		{ userPrompt: string; refinementAttempt: number; lastFailureSignature?: string }
	>();
	private tabTurnGeneration = new Map<string, number>();
	private lastCompletedByTab = new Map<string, LastCompletedTurnRef>();
	private activeStatusByCwd = new Map<
		string,
		{ status: SelfImproveActivityStatus; lastActivity?: string }
	>();
	private distillingCwds = new Set<string>();
	private ephemeralProviderCooldownUntil = new Map<string, number>();
	private listeners = new Set<(state: SelfImproveState) => void>();

	configure(deps: SelfImproveServiceDeps): void {
		this.deps = deps;
	}

	resetForTests(): void {
		this.deps = null;
		this.turnBuffers.clear();
		this.activeTurns.clear();
		this.activeTaskByTab.clear();
		this.tabTurnGeneration.clear();
		this.lastCompletedByTab.clear();
		this.activeStatusByCwd.clear();
		this.distillingCwds.clear();
		this.ephemeralProviderCooldownUntil.clear();
		this.listeners.clear();
	}

	private isQuickChatCwd(cwd: string): boolean {
		if (!cwd) return false;
		const normalized = normalizeCwdKey(cwd);
		const lowerSegments = normalized
			.split(/[\\/]/)
			.filter(Boolean)
			.map((s) => s.toLowerCase());
		return lowerSegments[lowerSegments.length - 1] === 'maestro-quick-chat';
	}

	onChange(listener: (state: SelfImproveState) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	getMode(): SelfImproveMode {
		const raw = this.deps?.settingsStore.get('selfImproveMode', DEFAULT_SELF_IMPROVE_MODE);
		if (
			raw === 'off' ||
			raw === 'learn' ||
			raw === 'verify-and-learn' ||
			raw === 'polish-until-great'
		) {
			return raw;
		}
		return DEFAULT_SELF_IMPROVE_MODE;
	}

	getMaxRefinements(): number {
		const raw = this.deps?.settingsStore.get(
			'selfImproveMaxRefinements',
			DEFAULT_SELF_IMPROVE_MAX_REFINEMENTS
		);
		if (typeof raw === 'number' && Number.isFinite(raw)) {
			return Math.max(0, Math.min(MAX_SELF_IMPROVE_REFINEMENTS, Math.round(raw)));
		}
		return DEFAULT_SELF_IMPROVE_MAX_REFINEMENTS;
	}

	private getEffectiveMaxRefinements(mode: SelfImproveMode): number {
		const configured = this.getMaxRefinements();
		if (configured === 0) return 0;
		if (mode === 'polish-until-great') {
			return Math.max(configured, DEFAULT_POLISH_MAX_REFINEMENTS);
		}
		return configured;
	}

	private workspaceDir(cwd: string): string {
		return path.join(normalizeCwdKey(cwd), '.maestro', 'self-improve');
	}

	private globalDir(): string {
		const base = this.deps?.getUserDataPath() || path.join(os.tmpdir(), 'maestro-self-improve');
		return path.join(base, 'self-improve');
	}

	private readWorkspaceStore(cwd: string): StoredWorkspacePlaybook {
		const file = path.join(this.workspaceDir(cwd), 'playbook.json');
		try {
			if (fs.existsSync(file)) {
				const parsed = JSON.parse(
					fs.readFileSync(file, 'utf-8')
				) as Partial<StoredWorkspacePlaybook>;
				return {
					version: typeof parsed.version === 'number' && parsed.version >= 1 ? parsed.version : 1,
					paused: parsed.paused === true,
					rules: Array.isArray(parsed.rules) ? parsed.rules : [],
					snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
					refinementsTriggered:
						typeof parsed.refinementsTriggered === 'number' ? parsed.refinementsTriggered : 0,
					autoRollbacks: typeof parsed.autoRollbacks === 'number' ? parsed.autoRollbacks : 0,
					evalsSinceDistill:
						typeof parsed.evalsSinceDistill === 'number' ? parsed.evalsSinceDistill : 0,
				};
			}
		} catch (error) {
			logger.warn('Failed to read workspace playbook.json', LOG_CONTEXT, {
				cwd,
				error: String(error),
			});
		}
		return {
			version: 1,
			paused: false,
			rules: [],
			snapshots: [],
			refinementsTriggered: 0,
			autoRollbacks: 0,
			evalsSinceDistill: 0,
		};
	}

	private writeWorkspaceStore(
		cwd: string,
		store: StoredWorkspacePlaybook,
		evaluations?: readonly TurnEvaluation[]
	): void {
		try {
			const dir = this.workspaceDir(cwd);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'playbook.json'), JSON.stringify(store, null, 2), 'utf-8');

			const globalRules = this.readGlobalStore().rules;
			const allEvals = evaluations ?? this.readEvaluations(cwd);
			const markdown = renderPlaybookMarkdown({
				version: store.version,
				rules: [...store.rules, ...globalRules],
				rollingScore: computeRollingScore(allEvals),
				totalRuns: allEvals.length,
			});
			fs.writeFileSync(path.join(dir, 'playbook.md'), markdown, 'utf-8');
		} catch (error) {
			logger.warn('Failed to persist workspace self-improve playbook', LOG_CONTEXT, {
				cwd,
				error: String(error),
			});
		}
	}

	private readGlobalStore(): StoredGlobalPlaybook {
		const file = path.join(this.globalDir(), 'global-playbook.json');
		try {
			if (fs.existsSync(file)) {
				const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<StoredGlobalPlaybook>;
				return {
					rules: Array.isArray(parsed.rules) ? parsed.rules : [],
				};
			}
		} catch {
			// Ignore corrupted/missing global playbook.
		}
		return { rules: [] };
	}

	private writeGlobalStore(store: StoredGlobalPlaybook): void {
		try {
			const dir = this.globalDir();
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, 'global-playbook.json'),
				JSON.stringify(store, null, 2),
				'utf-8'
			);
		} catch (error) {
			logger.warn('Failed to persist global self-improve playbook', LOG_CONTEXT, {
				error: String(error),
			});
		}
	}

	private readEvaluations(cwd: string): TurnEvaluation[] {
		const file = path.join(this.workspaceDir(cwd), 'evaluations.jsonl');
		try {
			if (!fs.existsSync(file)) return [];
			const lines = fs
				.readFileSync(file, 'utf-8')
				.split('\n')
				.map((l) => l.trim())
				.filter(Boolean);
			const evals: TurnEvaluation[] = [];
			for (const line of lines) {
				try {
					const parsed = JSON.parse(line) as TurnEvaluation;
					if (parsed && typeof parsed.id === 'string' && typeof parsed.score === 'number') {
						evals.push(parsed);
					}
				} catch {
					// Skip malformed JSONL line.
				}
			}
			return evals;
		} catch {
			return [];
		}
	}

	private writeEvaluations(cwd: string, evaluations: readonly TurnEvaluation[]): void {
		try {
			const dir = this.workspaceDir(cwd);
			fs.mkdirSync(dir, { recursive: true });
			// Cap file at last 200 evaluations to stay lightweight.
			const bounded = evaluations.slice(-200);
			const body =
				bounded.map((ev) => JSON.stringify(ev)).join('\n') + (bounded.length ? '\n' : '');
			fs.writeFileSync(path.join(dir, 'evaluations.jsonl'), body, 'utf-8');
		} catch (error) {
			logger.warn('Failed to persist evaluations.jsonl', LOG_CONTEXT, {
				cwd,
				error: String(error),
			});
		}
	}

	private setActivity(cwd: string, status: SelfImproveActivityStatus, lastActivity?: string): void {
		const key = normalizeCwdKey(cwd);
		const prev = this.activeStatusByCwd.get(key);
		this.activeStatusByCwd.set(key, {
			status,
			lastActivity: lastActivity ?? prev?.lastActivity,
		});
		this.emitChange(key);
	}

	private emitChange(cwd: string): void {
		if (this.listeners.size === 0) return;
		const snapshot = this.getState(cwd);
		for (const listener of this.listeners) {
			try {
				listener(snapshot);
			} catch {
				// Ignore listener errors.
			}
		}
	}

	/**
	 * Build the state snapshot shown in the header pill & inspector popover.
	 */
	getState(cwd: string): SelfImproveState {
		const normalizedCwd = cwd ? normalizeCwdKey(cwd) : '';
		const workspaceStore = normalizedCwd
			? this.readWorkspaceStore(normalizedCwd)
			: {
					version: 1,
					paused: false,
					rules: [],
					snapshots: [],
					refinementsTriggered: 0,
					autoRollbacks: 0,
					evalsSinceDistill: 0,
				};
		const globalStore = this.readGlobalStore();
		const evaluations = normalizedCwd ? this.readEvaluations(normalizedCwd) : [];
		const activity = normalizedCwd ? this.activeStatusByCwd.get(normalizedCwd) : undefined;

		return {
			mode: this.getMode(),
			maxRefinements: this.getMaxRefinements(),
			paused: workspaceStore.paused,
			cwd: normalizedCwd,
			version: workspaceStore.version,
			rules: [...workspaceStore.rules, ...globalStore.rules],
			snapshots: workspaceStore.snapshots.slice(-MAX_STORED_SNAPSHOTS),
			recentEvaluations: evaluations.slice(-MAX_RECENT_EVALUATIONS).reverse(),
			rollingScore: computeRollingScore(evaluations),
			totalRuns: evaluations.length,
			refinementsTriggered: workspaceStore.refinementsTriggered,
			autoRollbacks: workspaceStore.autoRollbacks,
			activeStatus: activity?.status ?? 'idle',
			lastActivity: activity?.lastActivity,
		};
	}

	/**
	 * Return learned playbook text to append to an interactive agent turn's
	 * system prompt, or null when off/paused/empty.
	 */
	getSystemPromptAddition(params: {
		compoundSessionId: string;
		cwd: string;
		toolType: string;
	}): string | null {
		if (!params.cwd || params.toolType === 'terminal') return null;
		if (this.isQuickChatCwd(params.cwd)) return null;
		if (isInternalSessionId(params.compoundSessionId)) return null;
		if (this.getMode() === 'off') return null;

		const normalizedCwd = normalizeCwdKey(params.cwd);
		const workspaceStore = this.readWorkspaceStore(normalizedCwd);
		if (workspaceStore.paused) return null;

		const globalStore = this.readGlobalStore();
		return formatPlaybookForSystemPrompt(workspaceStore.rules, globalStore.rules);
	}

	/**
	 * Record that a new interactive AI turn is starting.
	 * Captures implicit user corrections against the prior completed turn at zero token cost.
	 */
	noteTurnStarted(params: {
		compoundSessionId: string;
		cwd: string;
		toolType: string;
		prompt: string | undefined;
		readOnly?: boolean;
	}): void {
		if (!params.cwd || !params.prompt || params.toolType === 'terminal') return;
		if (this.isQuickChatCwd(params.cwd)) return;
		if (
			!params.compoundSessionId.includes('-ai-') ||
			isInternalSessionId(params.compoundSessionId)
		) {
			return;
		}
		if (this.getMode() === 'off') return;

		const { sessionId, tabId } = parseAiTargetId(params.compoundSessionId);
		const tKey = tabKey(sessionId, tabId);
		const nextGeneration = (this.tabTurnGeneration.get(tKey) ?? 0) + 1;
		this.tabTurnGeneration.set(tKey, nextGeneration);
		const normalizedCwd = normalizeCwdKey(params.cwd);
		const workspaceStore = this.readWorkspaceStore(normalizedCwd);
		if (workspaceStore.paused) return;

		const isRefine = isAutoRefinePrompt(params.prompt);
		let userPrompt = params.prompt;
		let refinementAttempt = 0;
		let lastFailureSignature: string | undefined;

		if (isRefine) {
			const priorTask = this.activeTaskByTab.get(tKey);
			userPrompt = priorTask?.userPrompt ?? params.prompt;
			refinementAttempt = (priorTask?.refinementAttempt ?? 0) + 1;
			lastFailureSignature = priorTask?.lastFailureSignature;
			this.activeTaskByTab.set(tKey, {
				userPrompt,
				refinementAttempt,
				lastFailureSignature,
			});
		} else {
			// Fresh human turn: check if this is an implicit correction to the prior turn.
			const prev = this.lastCompletedByTab.get(tKey);
			if (prev && Date.now() - prev.completedAt <= USER_CORRECTION_WINDOW_MS) {
				const correction = detectUserCorrection(params.prompt);
				if (correction.isCorrection) {
					this.recordUserCorrection(
						prev.cwd,
						prev.evalId,
						prev.agentType,
						params.prompt,
						correction.reason
					);
				}
			}
			this.activeTaskByTab.set(tKey, {
				userPrompt: params.prompt,
				refinementAttempt: 0,
			});
		}

		this.activeTurns.set(params.compoundSessionId, {
			compoundSessionId: params.compoundSessionId,
			sessionId,
			tabId,
			cwd: normalizedCwd,
			agentType: params.toolType,
			userPrompt,
			startedAt: Date.now(),
			readOnly: Boolean(params.readOnly || this.deps?.isTabReadOnly?.(sessionId, tabId)),
			refinementAttempt,
			lastFailureSignature,
			generation: nextGeneration,
		});
		this.turnBuffers.delete(params.compoundSessionId);
	}

	/**
	 * Append streamed output text for an active AI turn (bounded tail buffer).
	 */
	appendTurnOutput(compoundSessionId: string, chunk: string): void {
		if (!chunk || !this.activeTurns.has(compoundSessionId)) return;
		const prev = this.turnBuffers.get(compoundSessionId) ?? '';
		const combined = prev + chunk;
		this.turnBuffers.set(
			compoundSessionId,
			combined.length > MAX_TURN_BUFFER_CHARS ? combined.slice(-MAX_TURN_BUFFER_CHARS) : combined
		);
	}

	private recordUserCorrection(
		cwd: string,
		evalId: string,
		agentType: string,
		userPrompt: string,
		reason?: string
	): void {
		const evals = this.readEvaluations(cwd);
		const target = evals.find((e) => e.id === evalId);
		if (!target || target.userCorrectionDetected) return;

		target.userCorrectionDetected = true;
		target.userCorrectionNote = `${reason ?? 'user correction'}: ${userPrompt.trim().slice(0, 140)}`;
		target.score = Math.max(0, target.score - 25);
		this.writeEvaluations(cwd, evals);

		logger.info('Captured implicit user correction signal for prior turn', LOG_CONTEXT, {
			cwd,
			evalId,
			reason,
			adjustedScore: target.score,
		});

		const store = this.readWorkspaceStore(cwd);
		this.maybeAutoRollback(cwd, store, evals);
		this.emitChange(cwd);
		// Trigger immediate background distillation so the agent learns from the mistake.
		void this.distillPlaybook(cwd, agentType, 'Learned from user correction');
	}

	/**
	 * Called when an interactive AI turn finishes. Runs inner verification/refinement
	 * and outer asynchronous evaluation/distillation.
	 */
	async handleInteractiveTurnExit(params: {
		compoundSessionId: string;
		exitCode: number | null;
		skippedForAutoPrivilege?: boolean;
	}): Promise<{ refined: boolean; evaluated: boolean }> {
		const turn = this.activeTurns.get(params.compoundSessionId);
		const output = this.turnBuffers.get(params.compoundSessionId) ?? '';
		this.activeTurns.delete(params.compoundSessionId);
		this.turnBuffers.delete(params.compoundSessionId);

		if (!turn || params.skippedForAutoPrivilege) {
			return { refined: false, evaluated: false };
		}

		const mode = this.getMode();
		if (mode === 'off') {
			return { refined: false, evaluated: false };
		}

		const workspaceStore = this.readWorkspaceStore(turn.cwd);
		if (workspaceStore.paused) {
			return { refined: false, evaluated: false };
		}

		const isPolishMode = mode === 'polish-until-great';
		const isVerifyMode = mode === 'verify-and-learn' || isPolishMode;
		const maxRefinements = this.getEffectiveMaxRefinements(mode);
		const autoRefineThreshold = isPolishMode
			? POLISH_AUTO_REFINE_THRESHOLD
			: VERIFY_AUTO_REFINE_THRESHOLD;
		const canRefine =
			isVerifyMode &&
			!turn.readOnly &&
			params.exitCode === 0 &&
			turn.refinementAttempt < maxRefinements;

		// Phase 2A: Objective workspace checks (including linked external repos) when files changed.
		let checks: ObjectiveCheckResult[] = [];
		const linkedDirs = isVerifyMode ? discoverLinkedProjectDirs(turn.cwd, output) : [];
		if (isVerifyMode && !turn.readOnly && params.exitCode === 0) {
			try {
				const changed = this.deps?.hasCodeChanges
					? await this.deps.hasCodeChanges(turn.cwd, turn.startedAt, linkedDirs)
					: await hasRecentWorkspaceCodeChanges(turn.cwd, turn.startedAt, linkedDirs);
				if (changed) {
					this.setActivity(turn.cwd, 'verifying', 'Running workspace verification checks...');
					checks = this.deps?.runChecks
						? await this.deps.runChecks(turn.cwd, linkedDirs)
						: await runWorkspaceChecks(turn.cwd, undefined, linkedDirs);
				}
			} catch (error) {
				logger.warn('Workspace verification check failed unexpectedly', LOG_CONTEXT, {
					cwd: turn.cwd,
					error: String(error),
				});
			}
		}

		// Phase 2A.5: Live Browser Visual + Runtime Probe for the session's active browser tab.
		let browserSnapshot: LiveBrowserSnapshot | null = null;
		if (
			isVerifyMode &&
			!turn.readOnly &&
			params.exitCode === 0 &&
			this.deps?.captureBrowserSnapshot
		) {
			try {
				this.setActivity(turn.cwd, 'verifying', 'Inspecting live browser tab...');
				browserSnapshot = await this.deps.captureBrowserSnapshot(turn.sessionId);
			} catch (error) {
				logger.debug('Live browser probe failed', LOG_CONTEXT, {
					sessionId: turn.sessionId,
					error: String(error),
				});
			}
		}

		const failedChecks = checks.filter((c) => !c.passed);
		const tKeyForTurn = tabKey(turn.sessionId, turn.tabId);
		const isTabSuperseded = () =>
			this.tabTurnGeneration.get(tKeyForTurn) !== turn.generation ||
			this.activeTurns.has(params.compoundSessionId);

		// If objective checks failed, trigger immediate surgical auto-refinement
		// (only if the user has not already started a newer turn in this tab).
		if (canRefine && failedChecks.length > 0 && !isTabSuperseded()) {
			const failureSignature = failedChecks
				.map((c) => `${c.name}:${(c.outputSnippet ?? '').slice(-160)}`)
				.join('|');
			const tKey = tKeyForTurn;

			// Stop early if the exact same failure repeated twice in a row.
			if (!turn.lastFailureSignature || turn.lastFailureSignature !== failureSignature) {
				const nextAttempt = turn.refinementAttempt + 1;
				this.activeTaskByTab.set(tKey, {
					userPrompt: turn.userPrompt,
					refinementAttempt: turn.refinementAttempt,
					lastFailureSignature: failureSignature,
				});

				const refinePrompt = buildAutoRefinePrompt({
					attempt: nextAttempt,
					maxAttempts: maxRefinements,
					originalPrompt: turn.userPrompt,
					failedChecks,
					browserSnapshot,
					polishMode: isPolishMode,
					targetScore: autoRefineThreshold,
				});

				const dispatched =
					this.deps?.dispatchContinuation({
						sessionId: turn.sessionId,
						tabId: turn.tabId,
						prompt: refinePrompt,
						attempt: nextAttempt,
					}) ?? false;

				if (dispatched) {
					const freshStore = this.readWorkspaceStore(turn.cwd);
					freshStore.refinementsTriggered += 1;
					const evalRecord = this.buildEvaluationRecord({
						turn,
						exitCode: params.exitCode,
						checks,
						playbookVersion: freshStore.version,
						aiResult: null,
						summaryOverride: `Auto-refining (${failedChecks.map((c) => c.name).join(', ')} failed)`,
					});
					const evals = [...this.readEvaluations(turn.cwd), evalRecord];
					this.writeEvaluations(turn.cwd, evals);
					this.writeWorkspaceStore(turn.cwd, freshStore, evals);
					this.setActivity(
						turn.cwd,
						'refining',
						`Auto-fixing failed check: ${failedChecks.map((c) => c.name).join(', ')} (${nextAttempt}/${maxRefinements})`
					);
					logger.info('Dispatched inner-loop auto-refinement for failed checks', LOG_CONTEXT, {
						cwd: turn.cwd,
						sessionId: turn.sessionId,
						attempt: nextAttempt,
						failedChecks: failedChecks.map((c) => c.name),
					});
					return { refined: true, evaluated: true };
				}
			}
		}

		// Phase 1 + Phase 2B: Asynchronous AI Evaluation (with live screenshot & DOM telemetry).
		this.setActivity(
			turn.cwd,
			'evaluating',
			browserSnapshot ? 'Evaluating live app & turn output...' : 'Evaluating completed turn...'
		);
		let aiEval: EvaluatorAIResult | null = null;
		if (output.trim().length > 20 || browserSnapshot) {
			const evalPrompt = buildEvaluatorPrompt({
				userPrompt: turn.userPrompt,
				agentOutput: output,
				checks,
				refinementAttempt: turn.refinementAttempt,
				browserSnapshot,
				strictPolish: isPolishMode,
			});
			const rawEval = await this.invokeEphemeralAi({
				agentType: turn.agentType,
				cwd: turn.cwd,
				prompt: evalPrompt,
				purpose: 'eval',
				images: browserSnapshot?.screenshotDataUrl
					? [browserSnapshot.screenshotDataUrl]
					: undefined,
			});
			if (rawEval) {
				aiEval = parseEvaluatorResponse(rawEval);
			}
		}

		// Phase 2B: Trigger auto-refinement when:
		// - live browser probe saw concrete runtime/visual defects, OR
		// - the AI critic scored below threshold with an actionable gap.
		const hasBrowserDefects = Boolean(
			browserSnapshot &&
			(browserSnapshot.brokenImages.length > 0 || browserSnapshot.errorSignals.length > 0)
		);
		const criticWantsRefine = Boolean(
			aiEval &&
			aiEval.score < autoRefineThreshold &&
			(isPolishMode
				? Boolean(aiEval.gap || hasBrowserDefects)
				: !aiEval.satisfied && Boolean(aiEval.gap || hasBrowserDefects))
		);
		const effectiveGap =
			aiEval?.gap ||
			(hasBrowserDefects && browserSnapshot
				? [
						...browserSnapshot.errorSignals,
						...browserSnapshot.brokenImages.map((src) => `Broken image: ${src}`),
					].join('; ')
				: null);

		if (
			canRefine &&
			failedChecks.length === 0 &&
			(criticWantsRefine || (hasBrowserDefects && !aiEval)) &&
			effectiveGap &&
			!isTabSuperseded()
		) {
			const gapSignature = `critic:${effectiveGap.slice(0, 120)}`;
			const tKey = tabKey(turn.sessionId, turn.tabId);
			if (!turn.lastFailureSignature || turn.lastFailureSignature !== gapSignature) {
				const nextAttempt = turn.refinementAttempt + 1;
				this.activeTaskByTab.set(tKey, {
					userPrompt: turn.userPrompt,
					refinementAttempt: turn.refinementAttempt,
					lastFailureSignature: gapSignature,
				});
				const refinePrompt = buildAutoRefinePrompt({
					attempt: nextAttempt,
					maxAttempts: maxRefinements,
					originalPrompt: turn.userPrompt,
					failedChecks: [],
					criticGap: effectiveGap,
					browserSnapshot,
					polishMode: isPolishMode,
					targetScore: autoRefineThreshold,
				});
				const dispatched =
					this.deps?.dispatchContinuation({
						sessionId: turn.sessionId,
						tabId: turn.tabId,
						prompt: refinePrompt,
						attempt: nextAttempt,
					}) ?? false;
				if (dispatched) {
					const freshStore = this.readWorkspaceStore(turn.cwd);
					freshStore.refinementsTriggered += 1;
					const evalRecord = this.buildEvaluationRecord({
						turn,
						exitCode: params.exitCode,
						checks,
						playbookVersion: freshStore.version,
						aiResult: aiEval,
					});
					const evals = [...this.readEvaluations(turn.cwd), evalRecord];
					this.writeEvaluations(turn.cwd, evals);
					this.writeWorkspaceStore(turn.cwd, freshStore, evals);
					this.setActivity(
						turn.cwd,
						'refining',
						isPolishMode
							? `Polish pass ${nextAttempt}/${maxRefinements} (${aiEval?.score ?? '?'}% -> ${autoRefineThreshold}%): ${effectiveGap.slice(0, 55)}`
							: `Auto-refining gap (${nextAttempt}/${maxRefinements}): ${effectiveGap.slice(0, 60)}`
					);
					return { refined: true, evaluated: true };
				}
			}
		}

		// Persist final evaluation for this turn.
		const freshStore = this.readWorkspaceStore(turn.cwd);
		const evalRecord = this.buildEvaluationRecord({
			turn,
			exitCode: params.exitCode,
			checks,
			playbookVersion: freshStore.version,
			aiResult: aiEval,
		});
		const evals = [...this.readEvaluations(turn.cwd), evalRecord];
		this.writeEvaluations(turn.cwd, evals);

		// Remember this completed turn so a quick user correction updates it.
		this.lastCompletedByTab.set(tabKey(turn.sessionId, turn.tabId), {
			cwd: turn.cwd,
			evalId: evalRecord.id,
			completedAt: Date.now(),
			agentType: turn.agentType,
		});

		freshStore.evalsSinceDistill += 1;
		const rolledBack = this.maybeAutoRollback(turn.cwd, freshStore, evals);
		this.writeWorkspaceStore(turn.cwd, freshStore, evals);

		const shouldDistill =
			!rolledBack &&
			(turn.refinementAttempt > 0 ||
				evalRecord.lessons.length > 0 ||
				freshStore.evalsSinceDistill >= DISTILL_EVERY_N_EVALS);

		if (shouldDistill) {
			void this.distillPlaybook(
				turn.cwd,
				turn.agentType,
				turn.refinementAttempt > 0
					? 'Distilling lessons from auto-refined task'
					: evalRecord.lessons.length > 0
						? 'Distilling newly captured turn lessons'
						: 'Periodic playbook optimization'
			);
		} else {
			this.setActivity(
				turn.cwd,
				'idle',
				`Last run scored ${evalRecord.score}%${checks.length ? ` (${checks.filter((c) => c.passed).length}/${checks.length} checks)` : ''}`
			);
		}

		return { refined: false, evaluated: true };
	}

	private buildEvaluationRecord(params: {
		turn: ActiveTurnContext;
		exitCode: number | null;
		checks: readonly ObjectiveCheckResult[];
		playbookVersion: number;
		aiResult: EvaluatorAIResult | null;
		summaryOverride?: string;
	}): TurnEvaluation {
		const { turn, exitCode, checks, playbookVersion, aiResult, summaryOverride } = params;
		const checkPassRate =
			checks.length > 0
				? Math.round((checks.filter((c) => c.passed).length / checks.length) * 100)
				: null;
		const heuristic = computeHeuristicScore({
			exitCode,
			checks,
			refinementAttempt: turn.refinementAttempt,
		});
		// Blend AI evaluation with objective checks when both exist so objective failures
		// always visibly impact the score.
		const score = aiResult
			? checkPassRate !== null
				? Math.round(aiResult.score * 0.55 + checkPassRate * 0.45)
				: aiResult.score
			: heuristic;

		return {
			id: uuidv4(),
			timestamp: Date.now(),
			sessionId: turn.sessionId,
			tabId: turn.tabId,
			cwd: turn.cwd,
			agentType: turn.agentType,
			promptSummary: turn.userPrompt.replace(/\s+/g, ' ').trim().slice(0, 120),
			score: Math.max(0, Math.min(100, score)),
			checks: [...checks],
			checkPassRate,
			refinementAttempt: turn.refinementAttempt,
			userCorrectionDetected: false,
			summary:
				summaryOverride ??
				aiResult?.summary ??
				(exitCode === 0 ? 'Turn completed cleanly.' : `Exited with code ${exitCode ?? 'unknown'}.`),
			lessons: aiResult?.lessons ?? [],
			playbookVersion,
			source: aiResult ? 'ai' : 'heuristic',
		};
	}

	private maybeAutoRollback(
		cwd: string,
		store: StoredWorkspacePlaybook,
		evaluations: readonly TurnEvaluation[]
	): boolean {
		const check = detectPlaybookRegression({
			evaluations,
			currentVersion: store.version,
			snapshots: store.snapshots,
		});
		if (!check.shouldRollback || check.targetVersion === undefined) {
			return false;
		}
		const targetSnap = store.snapshots.find((s) => s.version === check.targetVersion);
		if (!targetSnap) return false;

		const nextVersion = store.version + 1;
		store.snapshots = [
			...store.snapshots,
			{
				version: nextVersion,
				timestamp: Date.now(),
				rules: targetSnap.rules,
				reason: `Auto-rolled back to v${targetSnap.version} (score dropped ${check.baselineAvg}% -> ${check.currentAvg}%)`,
				avgScoreBefore: check.currentAvg ?? null,
			},
		].slice(-MAX_STORED_SNAPSHOTS);
		store.version = nextVersion;
		store.rules = targetSnap.rules.filter((r) => r.scope === 'workspace');
		store.autoRollbacks += 1;
		store.evalsSinceDistill = 0;

		logger.warn('Auto-rolled back playbook due to score regression', LOG_CONTEXT, {
			cwd,
			restoredVersion: targetSnap.version,
			newVersion: nextVersion,
			baselineAvg: check.baselineAvg,
			currentAvg: check.currentAvg,
		});
		this.setActivity(
			cwd,
			'idle',
			`Auto-rolled back to v${targetSnap.version} (${check.baselineAvg}% vs ${check.currentAvg}%)`
		);
		return true;
	}

	/**
	 * Distill recent evaluations & user corrections into updated workspace/global rules,
	 * preserving pinned rules and snapshotting every version for rollback.
	 */
	async distillPlaybook(
		cwd: string,
		preferredAgentType = 'claude-code',
		triggerReason = 'Playbook optimization'
	): Promise<SelfImproveState> {
		const normalizedCwd = normalizeCwdKey(cwd);
		if (this.isQuickChatCwd(normalizedCwd)) {
			return this.getState(normalizedCwd);
		}
		if (this.distillingCwds.has(normalizedCwd)) {
			return this.getState(normalizedCwd);
		}
		this.distillingCwds.add(normalizedCwd);
		this.setActivity(normalizedCwd, 'distilling', 'Distilling learned playbook rules...');

		try {
			const initialStore = this.readWorkspaceStore(normalizedCwd);
			const initialGlobalStore = this.readGlobalStore();
			const initialEvals = this.readEvaluations(normalizedCwd);

			if (initialEvals.length === 0) {
				this.setActivity(normalizedCwd, 'idle', 'No completed runs to distill yet');
				return this.getState(normalizedCwd);
			}

			const prompt = buildDistillerPrompt({
				currentWorkspaceRules: initialStore.rules,
				currentGlobalRules: initialGlobalStore.rules,
				recentEvaluations: initialEvals,
			});

			const raw = await this.invokeEphemeralAi({
				agentType: preferredAgentType,
				cwd: normalizedCwd,
				prompt,
				purpose: 'distill',
			});

			// Re-read fresh state after the async AI call so concurrent rule edits,
			// pins, pause toggles, or newly completed evaluations are never overwritten.
			const store = this.readWorkspaceStore(normalizedCwd);
			const globalStore = this.readGlobalStore();
			const evals = this.readEvaluations(normalizedCwd);

			let distilled: DistillerAIResult | null = raw ? parseDistillerResponse(raw) : null;

			// Heuristic fallback when AI distiller isn't available: promote explicit lessons
			// and user-correction notes directly into workspace rules.
			if (!distilled) {
				const fallbackCandidates: Array<{ text: string; category: PlaybookRuleCategory }> = [];
				for (const ev of evals.slice(-6)) {
					for (const lesson of ev.lessons) {
						fallbackCandidates.push({ text: lesson, category: 'workflow' });
					}
					if (ev.userCorrectionDetected && ev.userCorrectionNote) {
						fallbackCandidates.push({
							text: `Avoid repeating past correction: ${ev.userCorrectionNote.slice(0, 110)}`,
							category: 'pitfall',
						});
					}
				}
				if (fallbackCandidates.length > 0) {
					distilled = {
						workspaceRules: [
							...store.rules.map((r) => ({ text: r.text, category: r.category })),
							...fallbackCandidates,
						].slice(0, MAX_WORKSPACE_PLAYBOOK_RULES),
						globalRules: globalStore.rules.map((r) => ({ text: r.text, category: r.category })),
						reason: triggerReason,
					};
				}
			}

			if (!distilled) {
				store.evalsSinceDistill = 0;
				this.writeWorkspaceStore(normalizedCwd, store, evals);
				this.setActivity(normalizedCwd, 'idle', 'Playbook is up to date');
				return this.getState(normalizedCwd);
			}

			const mergeRules = (
				existing: readonly PlaybookRule[],
				incoming: ReadonlyArray<{ text: string; category: PlaybookRuleCategory }>,
				scope: PlaybookRuleScope,
				cap: number
			): PlaybookRule[] => {
				const now = Date.now();
				const pinned = existing.filter((r) => r.pinned);
				const byLower = new Map<string, PlaybookRule>();
				for (const rule of pinned) {
					byLower.set(rule.text.trim().toLowerCase(), rule);
				}
				const existingByLower = new Map(existing.map((r) => [r.text.trim().toLowerCase(), r]));
				for (const item of incoming) {
					if (byLower.size >= cap) break;
					const key = item.text.trim().toLowerCase();
					if (byLower.has(key)) continue;
					const prev = existingByLower.get(key);
					byLower.set(
						key,
						prev
							? { ...prev, category: item.category, updatedAt: now }
							: {
									id: uuidv4(),
									text: item.text.trim(),
									scope,
									category: item.category,
									createdAt: now,
									updatedAt: now,
								}
					);
				}
				return Array.from(byLower.values()).slice(0, cap);
			};

			const nextWorkspaceRules = mergeRules(
				store.rules,
				distilled.workspaceRules,
				'workspace',
				MAX_WORKSPACE_PLAYBOOK_RULES
			);
			const nextGlobalRules = mergeRules(
				globalStore.rules,
				distilled.globalRules,
				'global',
				MAX_GLOBAL_PLAYBOOK_RULES
			);

			// Seed initial v1 snapshot before first mutation so rollback always has a baseline.
			if (store.snapshots.length === 0) {
				store.snapshots.push({
					version: store.version,
					timestamp: Date.now(),
					rules: store.rules,
					reason: 'Initial baseline',
					avgScoreBefore: computeRollingScore(evals),
				});
			}

			const rulesChanged =
				JSON.stringify(nextWorkspaceRules.map((r) => r.text)) !==
					JSON.stringify(store.rules.map((r) => r.text)) ||
				JSON.stringify(nextGlobalRules.map((r) => r.text)) !==
					JSON.stringify(globalStore.rules.map((r) => r.text));

			store.evalsSinceDistill = 0;

			if (rulesChanged) {
				const avgBefore = computeRollingScore(evals);
				const nextVersion = store.version + 1;
				store.version = nextVersion;
				store.rules = nextWorkspaceRules;
				store.snapshots = [
					...store.snapshots,
					{
						version: nextVersion,
						timestamp: Date.now(),
						rules: nextWorkspaceRules,
						reason: distilled.reason || triggerReason,
						avgScoreBefore: avgBefore,
					},
				].slice(-MAX_STORED_SNAPSHOTS);

				this.writeGlobalStore({ rules: nextGlobalRules });
				this.writeWorkspaceStore(normalizedCwd, store, evals);
				logger.info('Distilled updated self-improvement playbook', LOG_CONTEXT, {
					cwd: normalizedCwd,
					version: nextVersion,
					workspaceRuleCount: nextWorkspaceRules.length,
					globalRuleCount: nextGlobalRules.length,
					reason: distilled.reason,
				});
				this.setActivity(
					normalizedCwd,
					'idle',
					`Updated playbook to v${nextVersion}: ${distilled.reason}`
				);
			} else {
				this.writeWorkspaceStore(normalizedCwd, store, evals);
				this.setActivity(
					normalizedCwd,
					'idle',
					`Playbook v${store.version} verified (no changes needed)`
				);
			}

			return this.getState(normalizedCwd);
		} finally {
			this.distillingCwds.delete(normalizedCwd);
		}
	}

	// =========================================================================
	// Interactive management APIs for UI popover & Settings
	// =========================================================================

	setWorkspacePaused(cwd: string, paused: boolean): SelfImproveState {
		const normalizedCwd = normalizeCwdKey(cwd);
		const store = this.readWorkspaceStore(normalizedCwd);
		store.paused = paused;
		this.writeWorkspaceStore(normalizedCwd, store);
		this.setActivity(normalizedCwd, 'idle', paused ? 'Paused for this workspace' : 'Resumed');
		return this.getState(normalizedCwd);
	}

	addRule(params: {
		cwd: string;
		text: string;
		scope: PlaybookRuleScope;
		category?: PlaybookRuleCategory;
		pinned?: boolean;
	}): SelfImproveState {
		const normalizedCwd = normalizeCwdKey(params.cwd);
		const trimmed = params.text.trim().slice(0, 160);
		if (!trimmed) return this.getState(normalizedCwd);

		const now = Date.now();
		const rule: PlaybookRule = {
			id: uuidv4(),
			text: trimmed,
			scope: params.scope,
			category: params.category ?? 'workflow',
			createdAt: now,
			updatedAt: now,
			pinned: params.pinned ?? true,
		};

		if (params.scope === 'global') {
			const globalStore = this.readGlobalStore();
			globalStore.rules = [rule, ...globalStore.rules].slice(0, MAX_GLOBAL_PLAYBOOK_RULES);
			this.writeGlobalStore(globalStore);
		} else {
			const store = this.readWorkspaceStore(normalizedCwd);
			if (store.snapshots.length === 0) {
				store.snapshots.push({
					version: store.version,
					timestamp: now,
					rules: store.rules,
					reason: 'Initial baseline',
				});
			}
			store.version += 1;
			store.rules = [rule, ...store.rules].slice(0, MAX_WORKSPACE_PLAYBOOK_RULES);
			store.snapshots = [
				...store.snapshots,
				{
					version: store.version,
					timestamp: now,
					rules: store.rules,
					reason: 'Manual rule added',
				},
			].slice(-MAX_STORED_SNAPSHOTS);
			this.writeWorkspaceStore(normalizedCwd, store);
		}

		this.setActivity(normalizedCwd, 'idle', `Added ${params.scope} rule`);
		return this.getState(normalizedCwd);
	}

	deleteRule(cwd: string, ruleId: string): SelfImproveState {
		const normalizedCwd = normalizeCwdKey(cwd);
		const store = this.readWorkspaceStore(normalizedCwd);
		const nextWs = store.rules.filter((r) => r.id !== ruleId);
		if (nextWs.length !== store.rules.length) {
			store.rules = nextWs;
			this.writeWorkspaceStore(normalizedCwd, store);
		} else {
			const globalStore = this.readGlobalStore();
			const nextGlobal = globalStore.rules.filter((r) => r.id !== ruleId);
			if (nextGlobal.length !== globalStore.rules.length) {
				globalStore.rules = nextGlobal;
				this.writeGlobalStore(globalStore);
			}
		}
		this.emitChange(normalizedCwd);
		return this.getState(normalizedCwd);
	}

	togglePinRule(cwd: string, ruleId: string): SelfImproveState {
		const normalizedCwd = normalizeCwdKey(cwd);
		const store = this.readWorkspaceStore(normalizedCwd);
		let touched = false;
		store.rules = store.rules.map((r) => {
			if (r.id !== ruleId) return r;
			touched = true;
			return { ...r, pinned: !r.pinned, updatedAt: Date.now() };
		});
		if (touched) {
			this.writeWorkspaceStore(normalizedCwd, store);
		} else {
			const globalStore = this.readGlobalStore();
			globalStore.rules = globalStore.rules.map((r) =>
				r.id === ruleId ? { ...r, pinned: !r.pinned, updatedAt: Date.now() } : r
			);
			this.writeGlobalStore(globalStore);
		}
		this.emitChange(normalizedCwd);
		return this.getState(normalizedCwd);
	}

	rollbackToVersion(cwd: string, targetVersion: number): SelfImproveState {
		const normalizedCwd = normalizeCwdKey(cwd);
		const store = this.readWorkspaceStore(normalizedCwd);
		const snap = store.snapshots.find((s) => s.version === targetVersion);
		if (!snap) return this.getState(normalizedCwd);

		const nextVersion = store.version + 1;
		store.version = nextVersion;
		store.rules = snap.rules.filter((r) => r.scope === 'workspace');
		store.snapshots = [
			...store.snapshots,
			{
				version: nextVersion,
				timestamp: Date.now(),
				rules: store.rules,
				reason: `Rolled back to v${targetVersion}`,
			},
		].slice(-MAX_STORED_SNAPSHOTS);
		this.writeWorkspaceStore(normalizedCwd, store);
		this.setActivity(normalizedCwd, 'idle', `Rolled back to v${targetVersion}`);
		return this.getState(normalizedCwd);
	}

	clearHistory(cwd: string): SelfImproveState {
		const normalizedCwd = normalizeCwdKey(cwd);
		this.writeEvaluations(normalizedCwd, []);
		const store = this.readWorkspaceStore(normalizedCwd);
		store.evalsSinceDistill = 0;
		this.writeWorkspaceStore(normalizedCwd, store, []);
		this.setActivity(normalizedCwd, 'idle', 'Cleared evaluation history');
		return this.getState(normalizedCwd);
	}

	/**
	 * Kick off an on-demand Polish Until Great critique + refinement cycle on the
	 * active session using live browser inspection and cross-repo checks.
	 */
	async polishNow(params: {
		sessionId: string;
		tabId?: string;
		cwd: string;
		agentType: string;
	}): Promise<{ dispatched: boolean; state: SelfImproveState; reason?: string }> {
		const normalizedCwd = normalizeCwdKey(params.cwd);
		const store = this.readWorkspaceStore(normalizedCwd);
		if (store.paused) {
			return { dispatched: false, state: this.getState(normalizedCwd), reason: 'Loop is paused' };
		}

		// Ensure polish-until-great mode is active so follow-up passes keep iterating until >= 95%.
		if (this.getMode() !== 'polish-until-great') {
			this.deps?.settingsStore.set('selfImproveMode', 'polish-until-great');
		}

		const maxRefinements = this.getEffectiveMaxRefinements('polish-until-great');
		if (maxRefinements === 0) {
			return {
				dispatched: false,
				state: this.getState(normalizedCwd),
				reason: 'Max auto-fix passes is set to 0',
			};
		}

		this.setActivity(normalizedCwd, 'verifying', 'Inspecting live app and workspace checks...');
		const linkedDirs = discoverLinkedProjectDirs(normalizedCwd);
		let checks: ObjectiveCheckResult[] = [];
		try {
			checks = this.deps?.runChecks
				? await this.deps.runChecks(normalizedCwd, linkedDirs)
				: await runWorkspaceChecks(normalizedCwd, undefined, linkedDirs);
		} catch {
			// Best-effort checks.
		}

		let browserSnapshot: LiveBrowserSnapshot | null = null;
		if (this.deps?.captureBrowserSnapshot) {
			try {
				browserSnapshot = await this.deps.captureBrowserSnapshot(params.sessionId);
			} catch {
				// Best-effort browser probe.
			}
		}

		const failedChecks = checks.filter((c) => !c.passed);
		let criticGap: string | null = null;
		if (failedChecks.length === 0) {
			this.setActivity(
				normalizedCwd,
				'evaluating',
				'Critiquing live app for highest-impact fix...'
			);
			const evalPrompt = buildEvaluatorPrompt({
				userPrompt:
					'Audit the current application state, live UI/data, and code quality. Identify the single highest-impact bug, data accuracy issue, or UX/visual polish gap to fix next.',
				agentOutput: 'On-demand Polish Until Great audit requested by user.',
				checks,
				refinementAttempt: 0,
				browserSnapshot,
				strictPolish: true,
			});
			const rawEval = await this.invokeEphemeralAi({
				agentType: params.agentType,
				cwd: normalizedCwd,
				prompt: evalPrompt,
				purpose: 'eval',
				images: browserSnapshot?.screenshotDataUrl
					? [browserSnapshot.screenshotDataUrl]
					: undefined,
			});
			const parsed = rawEval ? parseEvaluatorResponse(rawEval) : null;
			if (parsed && parsed.score >= POLISH_AUTO_REFINE_THRESHOLD && !parsed.gap) {
				this.setActivity(normalizedCwd, 'idle', `Polish audit passed (${parsed.score}%)`);
				return {
					dispatched: false,
					state: this.getState(normalizedCwd),
					reason: `Already at ${parsed.score}%`,
				};
			}
			criticGap =
				parsed?.gap ||
				'Audit the live running app, data accuracy, edge cases, and visual polish; fix the highest-impact defect and verify end-to-end.';
		}

		const tKey = tabKey(params.sessionId, params.tabId);
		this.activeTaskByTab.set(tKey, {
			userPrompt:
				'Continuously inspect, fix, and polish the running app until checks pass and the live UI and data are genuinely great.',
			refinementAttempt: 0,
			lastFailureSignature: criticGap ? `critic:${criticGap.slice(0, 120)}` : undefined,
		});

		const refinePrompt = buildAutoRefinePrompt({
			attempt: 1,
			maxAttempts: maxRefinements,
			originalPrompt:
				'Continuously inspect, fix, and polish the running app until checks pass and the live UI and data are genuinely great.',
			failedChecks,
			criticGap,
			browserSnapshot,
			polishMode: true,
			targetScore: POLISH_AUTO_REFINE_THRESHOLD,
		});

		const dispatched =
			this.deps?.dispatchContinuation({
				sessionId: params.sessionId,
				tabId: params.tabId,
				prompt: refinePrompt,
				attempt: 1,
			}) ?? false;

		if (dispatched) {
			const freshStore = this.readWorkspaceStore(normalizedCwd);
			freshStore.refinementsTriggered += 1;
			this.writeWorkspaceStore(normalizedCwd, freshStore);
			this.setActivity(
				normalizedCwd,
				'refining',
				`Polish pass 1/${maxRefinements}: ${(criticGap ?? failedChecks.map((c) => c.name).join(', ')).slice(0, 55)}`
			);
		} else {
			this.setActivity(normalizedCwd, 'idle');
		}

		return { dispatched, state: this.getState(normalizedCwd) };
	}

	async aiSearch(params: AiSearchRequest): Promise<AiSearchResult> {
		const query = params.query.trim().slice(0, 600);
		if (!query) {
			return { answer: '', matches: [] };
		}
		const contextSummary = params.contextSummary.slice(0, 10_000);
		const prompt = [
			'You are Maestro AI Search — a fast, concise assistant searching across the user’s Maestro workspace (agents, tabs, conversations, dev servers, group chats, and settings).',
			'',
			`User query: "${query}"`,
			'',
			'Workspace context:',
			contextSummary,
			'',
			'Respond with ONLY a single JSON object (no markdown fences) with this exact shape:',
			'{"answer":"Concise, direct answer in 1-3 sentences referencing specific agents/tabs/details found in the context (or clearly stating if not found).","matches":[{"label":"Short display title","reason":"Why it matches","sessionId":"optional exact sessionId from context","tabId":"optional exact tabId from context","groupChatId":"optional exact groupChatId","settingId":"optional exact settingId"}]}',
			'Only include IDs that appear verbatim in the workspace context. Include up to 5 highest-relevance matches.',
		].join('\n');

		const raw = await this.invokeEphemeralAi({
			agentType: params.agentType || 'antigravity',
			cwd: params.cwd || os.tmpdir(),
			prompt,
			purpose: 'eval',
		});

		if (!raw) {
			return {
				answer: '',
				matches: [],
				error: 'No authenticated AI provider responded. Try again or check agent sign-in.',
			};
		}

		return (
			parseAiSearchResponse(raw) ?? {
				answer: raw.trim().slice(0, 1500),
				matches: [],
			}
		);
	}

	// =========================================================================
	// Ephemeral background AI execution (reuses Maestro's cheap-turn pattern)
	// =========================================================================

	private async invokeEphemeralAi(params: {
		agentType: string;
		cwd: string;
		prompt: string;
		purpose: 'eval' | 'distill';
		images?: string[];
	}): Promise<string | null> {
		if (this.deps?.runEphemeralAi) {
			return this.deps.runEphemeralAi(params);
		}

		const processManager = this.deps?.getProcessManager();
		const agentDetector = this.deps?.getAgentDetector();
		if (!processManager || !agentDetector || !this.deps) return null;

		const utilityAgentId = this.deps.settingsStore.get('utilityAgentId', null) as string | null;
		const utilityModelId = this.deps.settingsStore.get('utilityModelId', null) as string | null;
		const hasImages = Boolean(params.images && params.images.length > 0);
		// Always prefer the explicitly configured utility agent, then the tab's own active
		// provider (which is already proven authenticated for this session), before trying
		// other installed CLIs as fallbacks.
		const preferredTypes = Array.from(
			new Set(
				[utilityAgentId, params.agentType, 'codex', 'claude-code'].filter((id): id is string =>
					Boolean(id)
				)
			)
		);

		type DetectedAgent = NonNullable<Awaited<ReturnType<AgentDetector['getAgent']>>>;
		const now = Date.now();
		const healthyCandidates: Array<{ id: string; agent: DetectedAgent }> = [];
		const cooledDownCandidates: Array<{ id: string; agent: DetectedAgent }> = [];
		for (const candidate of preferredTypes) {
			const found = await agentDetector.getAgent(candidate);
			if (!found?.available) continue;
			const cooldownUntil = this.ephemeralProviderCooldownUntil.get(candidate) ?? 0;
			if (cooldownUntil > now) {
				cooledDownCandidates.push({ id: candidate, agent: found });
			} else {
				healthyCandidates.push({ id: candidate, agent: found });
			}
		}

		// Try healthy providers first; if all healthy providers fail, still give cooled-down
		// providers one shot (e.g. user re-authenticated).
		const orderedCandidates = [...healthyCandidates, ...cooledDownCandidates];
		if (orderedCandidates.length === 0) return null;

		const spawnCwd = fs.existsSync(params.cwd) ? params.cwd : os.tmpdir();
		const globalShellEnvVars = this.deps.settingsStore.get('shellEnvVars', {}) as Record<
			string,
			string
		>;
		const allConfigs = this.deps.agentConfigsStore.get('configs', {});

		for (const { id: effectiveAgentType, agent: selectedAgent } of orderedCandidates) {
			const sessionId = `self-improve-${params.purpose}-${uuidv4()}`;
			const supportsImages =
				Boolean(selectedAgent.capabilities?.supportsImageInput) ||
				Boolean(selectedAgent.imageArgs) ||
				Boolean(selectedAgent.imagePromptBuilder);
			const attachImages = hasImages && supportsImages ? params.images : undefined;

			try {
				const baseArgs = (selectedAgent.args ?? []).filter(
					(arg) => arg !== '--dangerously-skip-permissions'
				);
				let finalArgs = buildAgentArgs(selectedAgent, {
					baseArgs,
					prompt: params.prompt,
					cwd: spawnCwd,
					readOnlyMode: true,
					modelId:
						utilityAgentId && effectiveAgentType === utilityAgentId
							? (utilityModelId ?? undefined)
							: undefined,
				});

				const cheapSettings = cheapTurnSettings(effectiveAgentType as ToolType);
				const agentConfigValues = allConfigs[effectiveAgentType] || {};
				const configResolution = applyAgentConfigOverrides(selectedAgent, finalArgs, {
					agentConfigValues,
					readOnlyMode: true,
					sessionCustomModel: cheapSettings.model,
					sessionCustomEffort: cheapSettings.effort,
				});
				finalArgs = configResolution.args;

				// Providers that inspect attached screenshots via imagePromptBuilder (e.g. antigravity
				// calling view_file on temp image paths) need read-only file access rather than
				// noToolsArgs, which denies even view_file. readOnlyMode above already blocks writes,
				// shell commands, and MCP calls.
				const needsReadToolForImages = Boolean(attachImages && selectedAgent.imagePromptBuilder);
				if (selectedAgent.noToolsArgs?.length && !needsReadToolForImages) {
					finalArgs = [...finalArgs, ...selectedAgent.noToolsArgs];
				}

				const command = selectedAgent.path || selectedAgent.command;
				const customEnvVars =
					agentConfigValues.customEnvVars && typeof agentConfigValues.customEnvVars === 'object'
						? (agentConfigValues.customEnvVars as Record<string, string>)
						: undefined;
				const timeoutMs = attachImages ? EPHEMERAL_AI_VISION_TIMEOUT_MS : EPHEMERAL_AI_TIMEOUT_MS;

				const attemptResult = await new Promise<string | null>((resolve) => {
					let output = '';
					let rawOutput = '';
					let resolved = false;

					const cleanup = () => {
						clearTimeout(timeoutId);
						processManager.off('data', onData);
						processManager.off('raw-stdout', onRawStdout);
						processManager.off('exit', onExit);
					};

					const finish = (text: string | null) => {
						if (resolved) return;
						resolved = true;
						cleanup();
						try {
							processManager.kill(sessionId);
						} catch {
							// Already exited.
						}
						resolve(text);
					};

					const extractBest = (): string | null => {
						if (rawOutput.trim()) {
							const structured = extractStreamText(effectiveAgentType, rawOutput);
							if (structured) return structured;
						}
						if (output.trim()) {
							const structured = extractStreamText(effectiveAgentType, output);
							return structured ?? output.trim();
						}
						return rawOutput.trim() || null;
					};

					const timeoutId = setTimeout(() => {
						finish(extractBest());
					}, timeoutMs);

					const onData = (sid: string, chunk: string) => {
						if (sid !== sessionId) return;
						output += chunk;
					};

					const onRawStdout = (sid: string, chunk: string) => {
						if (sid !== sessionId) return;
						rawOutput += chunk;
					};

					const onExit = (sid: string, code?: number) => {
						if (sid !== sessionId || resolved) return;
						if (code !== undefined && code !== 0) {
							finish(null);
							return;
						}
						finish(extractBest());
					};

					processManager.on('data', onData);
					processManager.on('raw-stdout', onRawStdout);
					processManager.on('exit', onExit);

					const sendPromptViaStdinRaw =
						isWindows() && (selectedAgent.capabilities?.supportsPromptViaStdin ?? false);

					try {
						const spawned = processManager.spawn({
							sessionId,
							toolType: effectiveAgentType,
							cwd: spawnCwd,
							command,
							args: finalArgs,
							prompt: params.prompt,
							images: attachImages,
							imageArgs: selectedAgent.imageArgs,
							imagePromptBuilder: selectedAgent.imagePromptBuilder,
							shellEnvVars: globalShellEnvVars,
							customEnvVars,
							promptArgs: selectedAgent.promptArgs,
							noPromptSeparator: selectedAgent.noPromptSeparator,
							sendPromptViaStdinRaw,
						});
						if (spawned && spawned.success === false) {
							finish(null);
						}
					} catch {
						finish(null);
					}
				});

				if (attemptResult) {
					this.ephemeralProviderCooldownUntil.delete(effectiveAgentType);
					return attemptResult;
				}

				this.ephemeralProviderCooldownUntil.set(
					effectiveAgentType,
					Date.now() + EPHEMERAL_PROVIDER_COOLDOWN_MS
				);
				logger.info(
					'Ephemeral self-improve AI provider failed; trying next fallback candidate',
					LOG_CONTEXT,
					{
						purpose: params.purpose,
						provider: effectiveAgentType,
					}
				);
			} catch (error) {
				this.ephemeralProviderCooldownUntil.set(
					effectiveAgentType,
					Date.now() + EPHEMERAL_PROVIDER_COOLDOWN_MS
				);
				logger.warn('Ephemeral self-improve AI turn failed', LOG_CONTEXT, {
					purpose: params.purpose,
					provider: effectiveAgentType,
					error: String(error),
				});
			}
		}

		return null;
	}
}

export const selfImproveService = new SelfImproveService();
