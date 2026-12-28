/**
 * Single Main-Process Cue Policy Authority (`INV-CUE-POL-01`..`06`).
 *
 * Strictly Electron-free so Electron desktop IPC, WebSocket bridge for `maestro-cli`,
 * web-desktop remote bridge, standalone `cue engine start`, and offline CLI commands
 * all evaluate the exact same policy rules, hashes, confirmation phrases, enterprise
 * ceilings, and waiver lifecycle.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as yaml from 'js-yaml';
import type Database from 'better-sqlite3';
import { canonicalJson } from '../../../shared/canonicalJson';
import {
	CUE_BOUNDARY_PRESETS,
	CUE_PERMISSION_MODES,
	canonicalConfigHashPayload,
	canonicalContentHashPayload,
	canonicalSubscriptionHashPayload,
	type CueActorSurface,
	type CueAppliedWaiverSummary,
	type CueBlastRadiusPreview,
	type CueBoundaryDecision,
	type CueBoundaryPreset,
	type CueBoundaryPresetConfig,
	type CueConcreteBoundaryPreset,
	type CuePermissionMode,
	type CuePolicyActionOutcome,
	type CuePolicyAuditEvent,
	type CuePolicyAuditEventKind,
	type CuePolicyChokePoint,
	type CuePolicyEvaluation,
	type CuePolicySafeFix,
	type CuePolicyTier,
	type CuePolicyViolation,
	type CuePolicyViolationCode,
	type CueShellArgMode,
	type CueSusFactorFailMode,
	type CueWaiverRecord,
	type CueWaiverScope,
	isUntrustedExternalTrigger,
} from '../../../shared/cue/policy-contracts';
import {
	CUE_CHAIN_DEPTH_BOUNDS,
	CUE_CHAIN_RUNS_BOUNDS,
	CUE_GLOBAL_CONCURRENCY_BOUNDS,
	CUE_HEARTBEAT_INTERVAL_BOUNDS,
	CUE_MAX_CONCURRENT_BOUNDS,
	CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS,
	CUE_POLL_INTERVAL_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
	CUE_TIER3_MIN_REASON_LENGTH,
	DEFAULT_CUE_BOUNDARY_PRESET,
	cueDailyCapRaisesPreset,
	cuePolicyPinsAccessOnly,
	formatCueConfirmPhrase,
	getCueBoundaryPresetConfig,
	getCuePolicyRule,
	getMaxDurationForScope,
	isScopeAllowedForRule,
	listCuePolicyRules,
} from '../../../shared/cue/policy-registry';
import type { CueSettings, CueSubscription } from '../../../shared/cue/contracts';
import {
	clampPermissionModeToCeiling,
	clampPresetToCeiling,
	composeCuePolicyCeiling,
	effectiveSusFactorFailMode,
	readInstalledCueEnterpriseCeiling,
	type ComposedCuePolicyRule,
	type ResolvedCueEnterpriseCeiling,
} from '../../enterprise/cue-policy';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../../utils/real-path-containment';
import {
	allowSusFactorBlock as allowDbSusFactorBlock,
	dismissSusFactorBlock as dismissDbSusFactorBlock,
	getCueDbHandle,
	getSusFactorBlock as getDbSusFactorBlock,
	type CueSusFactorBlock,
} from '../cue-db';
import { CUE_POLICY_AUDIT_KEY_PREFIX, CuePolicyError } from './cue-policy-receipt-ledger';
import type { CuePolicyReceiptBackend } from './cue-policy-receipt-store';
import { buildPastedCommand } from './cue-pasted-arg';
import { CueWaiverStore, type CueWaiverListFilter } from './cue-waiver-store';
import { DEFAULT_SELF_EDIT_COOLDOWN_MS } from './cue-runtime-guards';

const SUB_NAME_SAFE_REGEX = /^[^:\r\n\u0000-\u001f\u007f]{1,128}$/;
const BROAD_WATCH_GLOBS = new Set(['*', '**', '**/*', './*', './**', './**/*']);
const MIN_WEBHOOK_SECRET_LENGTH = 16;

/** Subscription shape accepted by CP1 evaluation and canonical hashing. */
export type CueSubscriptionPolicyInput = Omit<Partial<CueSubscription>, 'fan_out_prompt_files'> & {
	name: string;
	event: string;
	prompt_file?: string;
	output_prompt_file?: string;
	fan_out_prompt_files?: Record<string, string> | string[];
	promptSpec?: { inline?: string; file?: string };
	outputPromptSpec?: { inline?: string; file?: string };
};

export interface CueConfigPolicyInput {
	settings?: Partial<CueSettings> & Record<string, unknown>;
	subscriptions: CueSubscriptionPolicyInput[];
}

export interface CueHashOptions {
	projectRoot?: string;
	autoRunFolderPath?: string;
	platform?: NodeJS.Platform;
	fileReader?: (resolvedPath: string) => Buffer | null;
	/** The config's `settings` block. The access digest covers its injection screening. */
	settings?: CueConfigPolicyInput['settings'];
}

export interface CueEvaluateConfigInput {
	/** Raw YAML text (parsed and scanned for 1-based line numbers when provided). */
	yamlText?: string;
	/** Pre-parsed config object (used directly when `yamlText` is omitted). */
	config?: CueConfigPolicyInput;
	projectRoot?: string;
	/** Optional owning session/agent ID used to match session-bound waivers. */
	sessionId?: string;
	autoRunFolderPath?: string;
	chokePoint?: 'config-load' | 'config-save';
	actorSurface?: CueActorSurface;
	platform?: NodeJS.Platform;
	fileReader?: (resolvedPath: string) => Buffer | null;
}

export interface CueActionEvaluationRequest {
	policyId: string;
	chokePoint: CuePolicyChokePoint;
	actorSurface?: CueActorSurface;
	projectRoot?: string;
	sessionId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	targetLabel?: string;
	configHash?: string;
	subscriptionHash?: string;
	bundleHash?: string;
	contentHash?: string;
	targetOrigin?: string;
	currentValue?: unknown;
	limitValue?: unknown;
	/** Optional bounds selector for multi-metric rules (e.g. `max_chain_runs` up to 250 on `cue.risk.high-fanout-amplification`). */
	overrideBoundsKind?: 'chain-runs';
	message?: string;
	blastRadius?: Partial<CueBlastRadiusPreview>;
	safeFix?: CuePolicySafeFix;
	/** When true and a matching `'once'` waiver authorizes this action, atomically consume it (`remainingUses: 1 -> 0`). */
	consumeOnceWaiver?: boolean;
	/** Match only waivers that expire and are not `'once'` (a lookup that backs a timed lift and must not spend a waiver). */
	timedWaiversOnly?: boolean;
	runId?: string;
}

export interface CueGrantWaiverRequest {
	policyId: string;
	scope: CueWaiverScope;
	actorSurface: CueActorSurface;
	actorId?: string;
	/** Required (`>= 8` chars) when the rule sets `requireReason`; otherwise defaults to the transport label. */
	reason?: string;
	/** Exact confirmation phrase, for rules that set `requireConfirmPhrase`. */
	confirmPhrase?: string;
	/** Target identifier used to compute `expectedConfirmPhrase` (falls back to `subscriptionName`, `pipelineName`, `projectRoot`, or `'cue'`). */
	targetLabel?: string;
	/** TTL in milliseconds for `'duration'` scope (and for a Tier 3 `'subscription'` scope with a managed cap). */
	durationMs?: number;
	overrideValue?: unknown;
	/** Optional bounds selector for multi-metric rules (e.g. `max_chain_runs` up to 250 on `cue.guard.chain-depth`). */
	overrideBoundsKind?: 'chain-runs';
	projectRoot?: string;
	sessionId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	configHash?: string;
	subscriptionHash?: string;
	bundleHash?: string;
	contentHash?: string;
	targetOrigin?: string;
	/** Optional deterministic waiverId (used by CP5 2-phase commit). */
	waiverId?: string;
	chokePoint?: CuePolicyChokePoint;
}

export interface CueRevokeWaiverOptions {
	actorSurface: CueActorSurface;
	actorId?: string;
	reason?: string;
}

export interface CueRevokeAllWaiversOptions extends CueRevokeWaiverOptions {
	projectRoot?: string;
	tier?: 1 | 2 | 3;
}

export interface CueAuditQueryOptions {
	limit?: number;
	cursor?: string;
	policyId?: string;
	kind?: CuePolicyAuditEventKind;
	since?: number;
}

export interface CueAuditQueryResult {
	events: CuePolicyAuditEvent[];
	nextCursor: string | null;
}

export interface CuePresetState {
	preset: CueBoundaryPreset;
	requestedPreset: CueBoundaryPreset;
	enterpriseMaxPreset: CueConcreteBoundaryPreset;
	clamped: boolean;
	config: CueBoundaryPresetConfig;
	managedPolicyRevision: number | null;
	/** True when an enterprise policy ceiling forces SusFactor screening to stay enabled and fail closed. */
	requireSusFactorFailClosed?: boolean;
}

export interface CuePresetStore {
	getPreset(): CueBoundaryPreset;
	setPreset(preset: CueBoundaryPreset): void;
}

export interface CueSusFactorAllowBlockRequest {
	subscriptionId: string;
	contentHash: string;
	actorSurface: CueActorSurface;
	actorId?: string;
	reason?: string;
	dispatch?: boolean;
	/** Optional live event re-dispatcher invoked when `dispatch: true`. */
	dispatchBlockedEvent?: (
		block: CueSusFactorBlock,
		policyService?: CuePolicyService
	) => Promise<boolean> | boolean;
}

export interface CueSusFactorDismissBlockRequest {
	subscriptionId: string;
	contentHash: string;
	actorSurface: CueActorSurface;
	actorId?: string;
	reason?: string;
}

export interface CueSusFactorBlockActionResult {
	ok: boolean;
	block?: CueSusFactorBlock;
	policyReceiptId?: string;
	waiverId?: string;
	dispatched?: boolean;
	error?: string;
}

export interface CuePolicyServiceOptions {
	receipts: CuePolicyReceiptBackend;
	waiverStore?: CueWaiverStore;
	getDb?: () => Database.Database | null;
	cueDbPath?: string;
	presetStore?: CuePresetStore;
	getEnterpriseCeiling?: () => ResolvedCueEnterpriseCeiling;
	headless?: boolean;
	platform?: NodeJS.Platform;
	now?: () => number;
	/** Optional live event re-dispatcher for `allowSusFactorBlock({ dispatch: true })`. */
	dispatchBlockedEvent?: (
		block: CueSusFactorBlock,
		policyService?: CuePolicyService
	) => Promise<boolean> | boolean;
}

// ============================================================================
// Pure & Filesystem Hash Helpers (`PM-03`, Section 2.3C)
// ============================================================================

function sha256Hex(data: string | Buffer): string {
	return createHash('sha256').update(data).digest('hex');
}

function hasLexicalTraversalOrAbsolute(rawPath: string): boolean {
	if (!rawPath) return false;
	const segments = rawPath.split(/[\\/]/);
	if (segments.includes('..')) return true;
	if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return true;
	if (/^[A-Za-z]:/.test(rawPath)) return true;
	return false;
}

function isPathInsideTrustedRoots(
	candidatePath: string,
	roots: readonly string[],
	platform: NodeJS.Platform = process.platform
): { contained: boolean; realPath?: string } {
	let realCandidate: string;
	try {
		realCandidate = fs.realpathSync.native(candidatePath);
	} catch {
		return { contained: false };
	}

	const foldedCandidate = foldPathCase(realCandidate, platform);
	for (const root of roots) {
		try {
			const realRoot = fs.realpathSync.native(root);
			if (isPathWithin(foldedCandidate, foldPathCase(realRoot, platform))) {
				return { contained: true, realPath: realCandidate };
			}
		} catch {
			/* root does not exist */
		}
	}
	return { contained: false, realPath: realCandidate };
}

function defaultReadFileBytes(filePath: string): Buffer | null {
	try {
		return fs.readFileSync(filePath);
	} catch {
		return null;
	}
}

function resolvePromptFileForHash(
	rawPath: string,
	baseDir: string | undefined,
	fileReader: (resolvedPath: string) => Buffer | null,
	options: { enforceContainment?: boolean; platform?: NodeJS.Platform } = {}
): string {
	const platform = options.platform ?? process.platform;
	const enforceContainment = options.enforceContainment === true;

	if (enforceContainment && hasLexicalTraversalOrAbsolute(rawPath)) {
		return `rejected:outside-root:${rawPath}`;
	}

	const resolved = baseDir
		? path.isAbsolute(rawPath)
			? path.resolve(rawPath)
			: path.resolve(baseDir, rawPath)
		: path.resolve(rawPath);

	let targetPath = resolved;
	if (enforceContainment && baseDir) {
		if (fs.existsSync(resolved)) {
			const check = isPathInsideTrustedRoots(resolved, [baseDir], platform);
			if (!check.contained || !check.realPath) {
				return `rejected:outside-root:${rawPath}`;
			}
			targetPath = check.realPath;
		} else {
			const realBase = realpathThroughAncestor(baseDir);
			const realCandidate = realpathThroughAncestor(resolved);
			if (!isPathWithin(foldPathCase(realCandidate, platform), foldPathCase(realBase, platform))) {
				return `rejected:outside-root:${rawPath}`;
			}
			targetPath = realCandidate;
		}
	} else {
		// Prefer canonical realpath when file exists on disk so symlink targets are hashed faithfully.
		try {
			targetPath = fs.realpathSync.native(resolved);
		} catch {
			/* fall back to resolved path for custom fileReader or missing file sentinel */
		}
	}

	const bytes = fileReader(targetPath);
	if (bytes === null) {
		return `missing:${rawPath}`;
	}
	return `sha256:${sha256Hex(bytes)}`;
}

/**
 * Compute canonical SHA-256 `subscriptionHash` covering YAML fields PLUS raw
 * bytes of `prompt_file`, `output_prompt_file`, `fan_out_prompt_files`, and
 * `auto_run.documents` (`PM-03`). Visual-only fields are excluded.
 */
export function computeSubscriptionHash(
	sub: CueSubscriptionPolicyInput,
	options: CueHashOptions = {}
): string {
	const fileReader = options.fileReader ?? defaultReadFileBytes;
	const projectRoot = options.projectRoot;
	const platform = options.platform ?? process.platform;

	const promptFileHashes: Record<string, string> = {};
	const promptFile = sub.prompt_file ?? sub.promptSpec?.file;
	if (typeof promptFile === 'string' && promptFile.trim().length > 0) {
		promptFileHashes[`prompt_file:${promptFile}`] = resolvePromptFileForHash(
			promptFile,
			projectRoot,
			fileReader,
			{ enforceContainment: true, platform }
		);
	}

	const outputPromptFile = sub.output_prompt_file ?? sub.outputPromptSpec?.file;
	if (typeof outputPromptFile === 'string' && outputPromptFile.trim().length > 0) {
		promptFileHashes[`output_prompt_file:${outputPromptFile}`] = resolvePromptFileForHash(
			outputPromptFile,
			projectRoot,
			fileReader,
			{ enforceContainment: true, platform }
		);
	}

	if (sub.fan_out_prompt_files && typeof sub.fan_out_prompt_files === 'object') {
		const entries: Array<[string, string | undefined]> = Array.isArray(sub.fan_out_prompt_files)
			? sub.fan_out_prompt_files.map((fileRef, idx) => [String(idx), fileRef])
			: Object.keys(sub.fan_out_prompt_files)
					.sort()
					.map((target) => [target, (sub.fan_out_prompt_files as Record<string, string>)[target]]);
		for (const [target, fileRef] of entries) {
			if (typeof fileRef === 'string' && fileRef.trim().length > 0) {
				promptFileHashes[`fan_out_prompt_file:${target}:${fileRef}`] = resolvePromptFileForHash(
					fileRef,
					projectRoot,
					fileReader,
					{ enforceContainment: true, platform }
				);
			}
		}
	}

	const autoRunDocHashes: Record<string, string> = {};
	const docs = sub.auto_run?.documents;
	if (Array.isArray(docs)) {
		const docBaseDir = options.autoRunFolderPath ?? projectRoot;
		for (const docPath of docs) {
			if (typeof docPath === 'string' && docPath.trim().length > 0) {
				autoRunDocHashes[docPath] = resolvePromptFileForHash(docPath, docBaseDir, fileReader, {
					enforceContainment: false,
					platform,
				});
			}
		}
	}

	const payload = canonicalSubscriptionHashPayload({
		name: sub.name,
		event: sub.event,
		action: sub.action,
		command: sub.command,
		prompt: sub.prompt,
		output_prompt: sub.output_prompt,
		promptFileHashes,
		autoRunDocHashes,
		agent_id: sub.agent_id,
		fan_out: sub.fan_out,
		fan_out_ids: sub.fan_out_ids,
		fan_out_prompts: sub.fan_out_prompts,
		auto_run: sub.auto_run,
		webhook: sub.webhook,
		watch: sub.watch,
		watch_ignore: sub.watch_ignore,
		permission_mode: sub.permission_mode,
		shell_arg_mode:
			sub.shell_arg_mode ??
			(sub.command && sub.command.mode === 'shell' ? sub.command.shell_arg_mode : undefined),
		filter: sub.filter,
	});

	return `sha256:${sha256Hex(payload)}`;
}

/**
 * Digest of what starts a subscription and what it may touch: the trigger, its
 * filters, the target agents, the command, the permission fields, and how the
 * config screens outside text. It leaves out prompts and Auto Run documents, so
 * an approval pinned to it survives a wording change.
 */
export function computeSubscriptionAccessHash(
	sub: CueSubscriptionPolicyInput,
	settings: CueConfigPolicyInput['settings'] = {}
): string {
	const command = sub.command as { mode?: string; shell_arg_mode?: string } | undefined;
	const payload = canonicalJson([
		'cue-subscription-access-v1',
		{
			name: sub.name,
			event: sub.event,
			filter: sub.filter ?? null,
			repo: sub.repo ?? null,
			gh_state: sub.gh_state ?? null,
			gh_label_target: sub.gh_label_target ?? null,
			gh_labels: sub.gh_labels ?? null,
			retrigger_on_comments: sub.retrigger_on_comments ?? null,
			webhook: sub.webhook ?? null,
			plugin: sub.plugin ?? null,
			agent_id: sub.agent_id ?? null,
			fan_out: sub.fan_out ?? null,
			fan_out_ids: sub.fan_out_ids ?? null,
			action: sub.action ?? 'prompt',
			command: sub.command ?? null,
			shell_arg_mode: sub.shell_arg_mode ?? command?.shell_arg_mode ?? null,
			permission_mode: sub.permission_mode ?? null,
			worktree: sub.auto_run?.worktree ?? null,
		},
		{
			susfactor_enabled: settings.susfactor_enabled ?? null,
			susfactor_threshold: settings.susfactor_threshold ?? null,
			susfactor_fail_mode: settings.susfactor_fail_mode ?? null,
			susfactor_max_chars: settings.susfactor_max_chars ?? null,
		},
	]);
	return `sha256:${sha256Hex(payload)}`;
}

/** The subscription digest an approval for `policyId` is pinned to. */
export function computePolicySubscriptionHash(
	policyId: string,
	sub: CueSubscriptionPolicyInput,
	options: CueHashOptions = {}
): string {
	return cuePolicyPinsAccessOnly(policyId)
		? computeSubscriptionAccessHash(sub, options.settings)
		: computeSubscriptionHash(sub, options);
}

/** Build canonical SHA-256 `configHash` from precomputed subscription hashes (single snapshot). */
export function computeConfigHashFromSubscriptionHashes(
	settings: Record<string, unknown>,
	subscriptionHashes: ReadonlyArray<{ name: string; hash: string }>
): string {
	const payload = canonicalConfigHashPayload({
		settings,
		subscriptionHashes,
	});
	return `sha256:${sha256Hex(payload)}`;
}

/** Compute canonical SHA-256 `configHash` over settings and sorted subscription hashes. */
export function computeConfigHash(
	config: CueConfigPolicyInput,
	options: CueHashOptions = {}
): string {
	const subscriptionHashes = config.subscriptions.map((sub) => ({
		name: sub.name,
		hash: computeSubscriptionHash(sub, options),
	}));
	return computeConfigHashFromSubscriptionHashes(
		(config.settings ?? {}) as Record<string, unknown>,
		subscriptionHashes
	);
}

/** Compute canonical SHA-256 `contentHash` aligned to `maxChars`. */
export function computeContentHash(text: string, maxChars: number): string {
	return `sha256:${sha256Hex(canonicalContentHashPayload(text, maxChars))}`;
}

// ============================================================================
// Lightweight YAML Line-Number Locator
// ============================================================================

interface YamlLineIndex {
	settingsLines: Map<string, number>;
	subscriptionLines: Map<string, { startLine: number; fieldLines: Map<string, number> }>;
}

function buildYamlLineIndex(yamlText: string | undefined): YamlLineIndex {
	const settingsLines = new Map<string, number>();
	const subscriptionLines = new Map<
		string,
		{ startLine: number; fieldLines: Map<string, number> }
	>();
	if (!yamlText) return { settingsLines, subscriptionLines };

	const lines = yamlText.split(/\r?\n/);
	let section: 'root' | 'settings' | 'subscriptions' = 'root';
	let currentSub: { startLine: number; fieldLines: Map<string, number> } | null = null;
	let pendingFields = new Map<string, number>();
	let pendingStartLine = 0;

	const unquote = (raw: string): string => {
		const trimmed = raw.trim();
		if (
			(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'"))
		) {
			return trimmed.slice(1, -1);
		}
		return trimmed;
	};

	for (let i = 0; i < lines.length; i++) {
		const lineNo = i + 1;
		const line = lines[i];
		if (/^\s*(?:#.*)?$/.test(line)) continue;

		if (/^settings\s*:/.test(line)) {
			section = 'settings';
			currentSub = null;
			continue;
		}
		if (/^subscriptions\s*:/.test(line)) {
			section = 'subscriptions';
			currentSub = null;
			continue;
		}
		if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
			section = 'root';
			currentSub = null;
			continue;
		}

		if (section === 'settings') {
			const match = line.match(/^\s+([A-Za-z0-9_]+)\s*:/);
			if (match && !settingsLines.has(match[1])) {
				settingsLines.set(match[1], lineNo);
			}
			continue;
		}

		if (section === 'subscriptions') {
			const itemMatch = line.match(/^\s*-\s+(?:([A-Za-z0-9_]+)\s*:\s*(.*))?$/);
			if (itemMatch) {
				currentSub = null;
				pendingFields = new Map<string, number>();
				pendingStartLine = lineNo;
				const key = itemMatch[1];
				const val = itemMatch[2] ?? '';
				if (key) {
					pendingFields.set(key, lineNo);
					if (key === 'name' && val.trim().length > 0) {
						const name = unquote(val);
						currentSub = { startLine: lineNo, fieldLines: pendingFields };
						subscriptionLines.set(name, currentSub);
					}
				}
				continue;
			}

			const fieldMatch = line.match(/^\s+([A-Za-z0-9_]+)\s*:\s*(.*)$/);
			if (fieldMatch) {
				const key = fieldMatch[1];
				const val = fieldMatch[2] ?? '';
				if (currentSub) {
					if (!currentSub.fieldLines.has(key)) {
						currentSub.fieldLines.set(key, lineNo);
					}
				} else {
					if (!pendingFields.has(key)) {
						pendingFields.set(key, lineNo);
					}
					if (key === 'name' && val.trim().length > 0) {
						const name = unquote(val);
						currentSub = {
							startLine: pendingStartLine || lineNo,
							fieldLines: pendingFields,
						};
						subscriptionLines.set(name, currentSub);
					}
				}
			}
		}
	}

	return { settingsLines, subscriptionLines };
}

function lookupSubLine(index: YamlLineIndex, subName: string, field?: string): number | undefined {
	const entry = index.subscriptionLines.get(subName);
	if (!entry) return undefined;
	if (field && entry.fieldLines.has(field)) {
		return entry.fieldLines.get(field);
	}
	return entry.startLine;
}

// ============================================================================
// Static DFS Cycle Detection for `agent.completed` Graph
// ============================================================================

function detectAgentCompletedCycles(
	subscriptions: readonly CueSubscriptionPolicyInput[]
): string[] {
	const subsByName = new Map<string, CueSubscriptionPolicyInput>();
	for (const sub of subscriptions) {
		if (sub.name) subsByName.set(sub.name, sub);
	}

	// Build directed adjacency: upstreamSub -> downstreamSub
	const adj = new Map<string, Set<string>>();
	const addEdge = (from: string, to: string) => {
		let set = adj.get(from);
		if (!set) {
			set = new Set();
			adj.set(from, set);
		}
		set.add(to);
	};

	for (const downstream of subscriptions) {
		if (downstream.event !== 'agent.completed') continue;
		const sourceSubs = Array.isArray(downstream.source_sub)
			? downstream.source_sub
			: typeof downstream.source_sub === 'string'
				? [downstream.source_sub]
				: [];

		if (sourceSubs.length > 0) {
			for (const upstreamName of sourceSubs) {
				if (subsByName.has(upstreamName)) {
					addEdge(upstreamName, downstream.name);
				}
			}
			continue;
		}

		// When source_sub is omitted, connect by matching source_session against upstream agent_id/fan_out.
		const sourceSessions = Array.isArray(downstream.source_session)
			? downstream.source_session
			: typeof downstream.source_session === 'string'
				? [downstream.source_session]
				: [];
		if (sourceSessions.length === 0) continue;

		for (const upstream of subscriptions) {
			const upstreamTargets = new Set<string>();
			if (upstream.agent_id) upstreamTargets.add(upstream.agent_id);
			if (Array.isArray(upstream.fan_out)) {
				for (const target of upstream.fan_out) upstreamTargets.add(target);
			}
			if (Array.isArray(upstream.fan_out_ids)) {
				for (const target of upstream.fan_out_ids) upstreamTargets.add(target);
			}
			if (sourceSessions.some((s) => upstreamTargets.has(s))) {
				addEdge(upstream.name, downstream.name);
			}
		}
	}

	const visiting = new Set<string>();
	const visited = new Set<string>();
	const cyclicMembers = new Set<string>();
	const stack: string[] = [];

	const dfs = (node: string) => {
		visiting.add(node);
		stack.push(node);
		for (const next of adj.get(node) ?? []) {
			if (visiting.has(next)) {
				const idx = stack.indexOf(next);
				for (let i = Math.max(0, idx); i < stack.length; i++) {
					cyclicMembers.add(stack[i]);
				}
			} else if (!visited.has(next)) {
				dfs(next);
			}
		}
		stack.pop();
		visiting.delete(node);
		visited.add(node);
	};

	for (const node of adj.keys()) {
		if (!visited.has(node)) {
			dfs(node);
		}
	}

	return [...cyclicMembers].sort();
}

// ============================================================================
// CLI Remediation Command Builder (Single Source of Truth)
// ============================================================================

function formatDurationFlag(ms: number): string {
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (ms >= day && ms % day === 0) return `${ms / day}d`;
	if (ms >= hour && ms % hour === 0) return `${ms / hour}h`;
	if (ms >= minute && ms % minute === 0) return `${ms / minute}m`;
	return `${Math.max(1, Math.ceil(ms / minute))}m`;
}

function pickDefaultScope(
	composed: ComposedCuePolicyRule,
	context: { subscriptionName?: string; projectRoot?: string }
): CueWaiverScope | null {
	if (!composed.overridable || composed.allowedScopes.length === 0) return null;
	if (composed.tier === 3) {
		if (
			context.subscriptionName &&
			composed.allowedScopes.includes('subscription') &&
			getMaxDurationForScope(composed, 'subscription') === null
		) {
			return 'subscription';
		}
		if (composed.allowedScopes.includes('duration')) return 'duration';
		if (composed.allowedScopes.includes('once')) return 'once';
		return composed.allowedScopes[0];
	}
	if (context.subscriptionName && composed.allowedScopes.includes('subscription')) {
		return 'subscription';
	}
	if (composed.allowedScopes.includes('duration')) return 'duration';
	if (context.projectRoot && composed.allowedScopes.includes('project')) return 'project';
	return composed.allowedScopes[0];
}

function buildRemediationCliCommand(
	composed: ComposedCuePolicyRule,
	context: {
		subscriptionName?: string;
		projectRoot?: string;
		expectedConfirmPhrase?: string;
		platform: NodeJS.Platform;
	}
): string | undefined {
	if (!composed.overridable || composed.tier === 0) return undefined;
	const scope = pickDefaultScope(composed, context);
	if (!scope) return undefined;

	const parts: Array<string | { value: string }> = [
		'maestro-cli cue policy waive',
		composed.policyId,
		'--scope',
		scope,
	];
	const maxDur = getMaxDurationForScope(composed, scope);
	if (maxDur !== null) {
		parts.push('--ttl', formatDurationFlag(maxDur));
	}
	if (context.subscriptionName) {
		parts.push('--subscription', { value: context.subscriptionName });
	}
	const needsProject = context.subscriptionName
		? cuePolicyPinsAccessOnly(composed.policyId)
		: scope === 'project';
	if (context.projectRoot && needsProject) {
		parts.push('--project', { value: context.projectRoot });
	}
	if (composed.requireReason) {
		parts.push('--reason', '"Explain why this override is safe"');
	}
	if (composed.requireConfirmPhrase && context.expectedConfirmPhrase) {
		parts.push('--confirm-phrase', { value: context.expectedConfirmPhrase });
	}
	return buildPastedCommand(parts, context.platform);
}

// ============================================================================
// Waiver Matching & Drift Checking
// ============================================================================

interface WaiverMatchContext {
	policyId: string;
	projectRoot?: string;
	sessionId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	configHash?: string;
	subscriptionHash?: string;
	bundleHash?: string;
	contentHash?: string;
	targetOrigin?: string;
	currentValue?: unknown;
	managedPolicyRevision: number | null;
	now: number;
}

type WaiverCheckResult =
	| { matched: true; waiver: CueWaiverRecord }
	| { matched: false; driftReason?: string; waiver?: CueWaiverRecord };

function isWithinOverrideValue(
	policyId: string,
	overrideValue: unknown,
	currentValue: unknown
): boolean {
	if (overrideValue === undefined) return true;
	if (typeof overrideValue === 'number' && typeof currentValue === 'number') {
		// Lower-bound guardrails (heartbeat/poll intervals) allow values >= overrideValue.
		if (policyId === 'cue.guard.heartbeat-interval' || policyId === 'cue.guard.poll-interval') {
			return currentValue >= overrideValue;
		}
		// Upper-bound guardrails allow values <= overrideValue.
		return currentValue <= overrideValue;
	}
	return overrideValue === currentValue;
}

function isNonEmptyTarget(value: string | undefined): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function resolveEffectivePolicyBounds(
	composed: ComposedCuePolicyRule,
	enterprise: ResolvedCueEnterpriseCeiling,
	overrideBoundsKind?: 'chain-runs'
): { minAllowed: number; maxAllowed: number; unsatisfiable: boolean } | undefined {
	if (
		overrideBoundsKind === 'chain-runs' &&
		(composed.policyId === 'cue.guard.chain-depth' ||
			composed.policyId === 'cue.risk.high-fanout-amplification')
	) {
		const ruleOverride = enterprise.ceiling?.rules?.[composed.policyId];
		const minAllowed = Math.max(
			CUE_CHAIN_RUNS_BOUNDS.minAllowed,
			ruleOverride?.minValue ?? -Infinity
		);
		const maxAllowed = Math.min(
			CUE_CHAIN_RUNS_BOUNDS.maxAllowed,
			ruleOverride?.maxValue ?? Infinity
		);
		return { minAllowed, maxAllowed, unsatisfiable: minAllowed > maxAllowed };
	}
	if (!composed.bounds) return undefined;
	return {
		minAllowed: composed.bounds.minAllowed,
		maxAllowed: composed.bounds.maxAllowed,
		unsatisfiable:
			composed.boundsUnsatisfiable === true ||
			composed.bounds.minAllowed > composed.bounds.maxAllowed,
	};
}

function checkWaiverAgainstContext(
	waiver: CueWaiverRecord,
	ctx: WaiverMatchContext
): WaiverCheckResult {
	if (waiver.policyId !== ctx.policyId) return { matched: false };
	if (waiver.revokedAt !== null) return { matched: false };
	if (waiver.expiresAt !== null && ctx.now >= waiver.expiresAt) return { matched: false };
	if (waiver.remainingUses !== null && waiver.remainingUses <= 0) return { matched: false };

	// Strict session binding: whenever a waiver records a sessionId, require exact equality.
	if (isNonEmptyTarget(waiver.sessionId) && ctx.sessionId !== waiver.sessionId) {
		return { matched: false };
	}

	// Scope containment check. Incomplete legacy records missing their scope target fail closed.
	switch (waiver.scope) {
		case 'global':
			break;
		case 'project':
			if (!isNonEmptyTarget(waiver.projectRoot)) return { matched: false };
			if (waiver.projectRoot !== ctx.projectRoot) return { matched: false };
			break;
		case 'pipeline':
			if (!isNonEmptyTarget(waiver.pipelineName)) return { matched: false };
			if (waiver.pipelineName !== ctx.pipelineName) return { matched: false };
			if (waiver.projectRoot && ctx.projectRoot && waiver.projectRoot !== ctx.projectRoot) {
				return { matched: false };
			}
			break;
		case 'subscription':
			if (!isNonEmptyTarget(waiver.subscriptionName)) return { matched: false };
			if (waiver.subscriptionName !== ctx.subscriptionName) return { matched: false };
			if (
				waiver.expiresAt === null &&
				cuePolicyPinsAccessOnly(waiver.policyId) &&
				!(isNonEmptyTarget(waiver.subscriptionHash) && isNonEmptyTarget(waiver.projectRoot))
			) {
				return { matched: false };
			}
			if (waiver.projectRoot && ctx.projectRoot && waiver.projectRoot !== ctx.projectRoot) {
				return { matched: false };
			}
			break;
		case 'duration':
		case 'once':
			if (waiver.subscriptionName && waiver.subscriptionName !== ctx.subscriptionName) {
				return { matched: false };
			}
			if (waiver.projectRoot && ctx.projectRoot && waiver.projectRoot !== ctx.projectRoot) {
				return { matched: false };
			}
			break;
	}

	// Automatic enterprise revision invalidation (INV-CUE-POL-03).
	if (waiver.managedPolicyRevision !== ctx.managedPolicyRevision) {
		return { matched: false, driftReason: 'managed_policy_revision_advanced', waiver };
	}

	// Automatic canonical hash pin invalidation (PM-03). Fail closed when a
	// hash-pinned waiver is evaluated without the corresponding digest.
	if (waiver.subscriptionHash) {
		if (!ctx.subscriptionHash) return { matched: false };
		if (waiver.subscriptionHash !== ctx.subscriptionHash) {
			return { matched: false, driftReason: 'subscription_hash_drift', waiver };
		}
	}
	if (waiver.configHash) {
		if (!ctx.configHash) return { matched: false };
		if (waiver.configHash !== ctx.configHash) {
			return { matched: false, driftReason: 'config_hash_drift', waiver };
		}
	}
	if (waiver.bundleHash) {
		if (!ctx.bundleHash) return { matched: false };
		if (waiver.bundleHash !== ctx.bundleHash) {
			return { matched: false, driftReason: 'bundle_hash_drift', waiver };
		}
	}
	if (waiver.contentHash) {
		if (!ctx.contentHash) return { matched: false };
		if (waiver.contentHash !== ctx.contentHash) {
			return { matched: false, driftReason: 'content_hash_drift', waiver };
		}
	}
	if (waiver.targetOrigin) {
		if (!ctx.targetOrigin) return { matched: false };
		if (waiver.targetOrigin !== ctx.targetOrigin) {
			return { matched: false, driftReason: 'target_origin_drift', waiver };
		}
	}

	if (!isWithinOverrideValue(waiver.policyId, waiver.overrideValue, ctx.currentValue)) {
		return { matched: false };
	}

	return { matched: true, waiver };
}

// ============================================================================
// CuePolicyService
// ============================================================================

export class CuePolicyService {
	private readonly receipts: CuePolicyReceiptBackend;
	private readonly waiverStore: CueWaiverStore;
	private readonly cueDbPath?: string;
	private readonly presetStore: CuePresetStore;
	private readonly getEnterpriseCeiling: () => ResolvedCueEnterpriseCeiling;
	private readonly headless: boolean;
	private readonly platform: NodeJS.Platform;
	private readonly now: () => number;
	private readonly dispatchBlockedEvent?: (
		block: CueSusFactorBlock,
		policyService?: CuePolicyService
	) => Promise<boolean> | boolean;
	private readonly reportedDrifts = new Set<string>();

	constructor(options: CuePolicyServiceOptions) {
		this.receipts = options.receipts;
		this.cueDbPath = options.cueDbPath;
		this.waiverStore =
			options.waiverStore ??
			new CueWaiverStore({
				receipts: options.receipts,
				getDb: options.getDb ?? getCueDbHandle,
			});

		let inMemoryPreset: CueBoundaryPreset = DEFAULT_CUE_BOUNDARY_PRESET;
		this.presetStore = options.presetStore ?? {
			getPreset: () => inMemoryPreset,
			setPreset: (next) => {
				inMemoryPreset = next;
			},
		};
		this.getEnterpriseCeiling = options.getEnterpriseCeiling ?? readInstalledCueEnterpriseCeiling;
		this.headless = options.headless === true;
		this.platform = options.platform ?? process.platform;
		this.now = options.now ?? (() => Date.now());
		this.dispatchBlockedEvent = options.dispatchBlockedEvent;
	}

	/**
	 * Initialize the policy ledger checkpoint and idempotently install the
	 * `cue.db` reader floor when `cueDbPath` is configured (`PM-02`).
	 */
	async init(): Promise<void> {
		await this.receipts.anchorInfo();
		if (this.cueDbPath) {
			await this.waiverStore.installReaderFloor(this.cueDbPath);
		}
	}

	async dispose(): Promise<void> {
		await this.receipts.dispose();
	}

	computeSubscriptionHash(sub: CueSubscriptionPolicyInput, options?: CueHashOptions): string {
		return computeSubscriptionHash(sub, options);
	}

	computePolicySubscriptionHash(
		policyId: string,
		sub: CueSubscriptionPolicyInput,
		options?: CueHashOptions
	): string {
		return computePolicySubscriptionHash(policyId, sub, options);
	}

	computeConfigHash(config: CueConfigPolicyInput, options?: CueHashOptions): string {
		return computeConfigHash(config, options);
	}

	computeContentHash(text: string, maxChars: number): string {
		return computeContentHash(text, maxChars);
	}

	/** List all registered rules composed monotonically against the active enterprise ceiling. */
	listRules(tier?: CuePolicyTier): ComposedCuePolicyRule[] {
		const enterprise = this.getEnterpriseCeiling();
		return listCuePolicyRules(tier).map((rule) =>
			composeCuePolicyCeiling(rule, enterprise.ceiling)
		);
	}

	/** Read active preset clamped against any enterprise ceiling. */
	getPreset(): CuePresetState {
		const enterprise = this.getEnterpriseCeiling();
		const requested = this.presetStore.getPreset();
		const clamped = clampPresetToCeiling(requested, enterprise.ceiling);
		const concreteKey: CueConcreteBoundaryPreset =
			clamped.effectivePreset === 'custom' ? clamped.maxConcretePreset : clamped.effectivePreset;
		return {
			preset: clamped.effectivePreset,
			requestedPreset: requested,
			enterpriseMaxPreset: clamped.maxConcretePreset,
			clamped: clamped.clamped,
			config: getCueBoundaryPresetConfig(concreteKey),
			managedPolicyRevision: enterprise.policyRevision,
			requireSusFactorFailClosed: enterprise.ceiling?.requireSusFactorFailClosed === true,
		};
	}

	/** Update host boundary preset with enterprise ceiling and remote-actor enforcement. */
	async setPreset(
		preset: CueBoundaryPreset,
		options: { actorSurface: CueActorSurface; actorId?: string }
	): Promise<CuePresetState> {
		if (!(CUE_BOUNDARY_PRESETS as readonly string[]).includes(preset)) {
			throw new CuePolicyError('CUE_WAIVER_INVALID', `Unknown boundary preset: ${String(preset)}`);
		}
		if (options.actorSurface === 'web-desktop') {
			throw new CuePolicyError(
				'CUE_REMOTE_ACTOR_FORBIDDEN',
				'Changing the Cue boundary preset is restricted to Desktop and local maestro-cli.'
			);
		}
		const enterprise = this.getEnterpriseCeiling();
		const check = clampPresetToCeiling(preset, enterprise.ceiling);
		if (check.clamped) {
			throw new CuePolicyError(
				'CUE_MANAGED_CEILING_EXCEEDED',
				`Managed policy caps the maximum Cue boundary preset at '${check.maxConcretePreset}' (requested '${preset}').`
			);
		}

		const previous = this.presetStore.getPreset();
		this.presetStore.setPreset(preset);
		try {
			await this.receipts.appendAudit({
				kind: 'preset_changed',
				policyId: 'cue.floor.ipc-and-managed-fence',
				tier: 1,
				chokePoint: 'config-save',
				actorSurface: options.actorSurface,
				managedPolicyRevision: enterprise.policyRevision,
				details: {
					previousPreset: previous,
					nextPreset: preset,
					actorId: options.actorId ?? null,
				},
			});
		} catch (auditErr) {
			try {
				this.presetStore.setPreset(previous);
			} catch (rollbackErr) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					`Failed to persist preset_changed audit receipt and failed to roll back preset from '${preset}' to '${previous}': ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
					{
						actualPreset: preset,
						previousPreset: previous,
						auditError: auditErr instanceof Error ? auditErr.message : String(auditErr),
						rollbackError: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
					}
				);
			}
			throw auditErr;
		}
		return this.getPreset();
	}

	private async recordDriftOnce(
		waiver: CueWaiverRecord,
		driftReason: string,
		chokePoint: CuePolicyChokePoint,
		actorSurface: CueActorSurface,
		currentManagedRevision: number | null,
		currentDigest?: string
	): Promise<void> {
		const key = `${waiver.waiverId}:${driftReason}:${currentDigest ?? String(currentManagedRevision)}`;
		if (this.reportedDrifts.has(key)) return;
		this.reportedDrifts.add(key);
		try {
			await this.receipts.appendAudit({
				kind: 'waiver_invalidated_drift',
				policyId: waiver.policyId,
				tier: waiver.tier,
				chokePoint,
				actorSurface,
				waiverId: waiver.waiverId,
				subscriptionName: waiver.subscriptionName,
				managedPolicyRevision: currentManagedRevision,
				details: {
					driftReason,
					waiverRevision: waiver.managedPolicyRevision,
					currentRevision: currentManagedRevision,
				},
			});
		} catch {
			/* never block evaluation on audit logging */
		}
	}

	private buildViolation(params: {
		composed: ComposedCuePolicyRule;
		outcome: Exclude<CuePolicyActionOutcome, 'allow'>;
		code: CuePolicyViolationCode;
		message: string;
		targetLabel?: string;
		currentValue?: unknown;
		limitValue?: unknown;
		line?: number;
		nodeKey?: string;
		sessionId?: string;
		safeFix?: CuePolicySafeFix;
		configHash?: string;
		subscriptionHash?: string;
		bundleHash?: string;
		contentHash?: string;
		projectRoot?: string;
		subscriptionName?: string;
		blastRadius: CueBlastRadiusPreview;
		remediationSummary: string;
		forceUnoverridable?: boolean;
	}): CuePolicyViolation {
		const { composed } = params;
		const overridable = !params.forceUnoverridable && composed.overridable && composed.tier > 0;
		const target = params.targetLabel ?? params.subscriptionName ?? 'cue';
		const expectedConfirmPhrase =
			overridable && composed.requireConfirmPhrase
				? formatCueConfirmPhrase(composed, target)
				: undefined;
		const cliCommand = overridable
			? buildRemediationCliCommand(composed, {
					subscriptionName: params.subscriptionName,
					projectRoot: params.projectRoot,
					expectedConfirmPhrase,
					platform: this.platform,
				})
			: undefined;

		return {
			policyId: composed.policyId,
			tier: composed.tier,
			outcome: params.outcome,
			code: params.code,
			message: params.message,
			overridable,
			allowedScopes: overridable ? [...composed.allowedScopes] : [],
			maxDurationMs: overridable ? composed.maxDurationMs : null,
			requireConfirmPhrase: overridable && composed.requireConfirmPhrase,
			...(expectedConfirmPhrase ? { expectedConfirmPhrase } : {}),
			requireReason: overridable && composed.requireReason,
			...(overridable && composed.minReasonLength !== undefined
				? { minReasonLength: composed.minReasonLength }
				: {}),
			...(params.currentValue !== undefined ? { currentValue: params.currentValue } : {}),
			...(params.limitValue !== undefined ? { limitValue: params.limitValue } : {}),
			enterpriseLocked: composed.enterpriseLocked || params.code === 'CUE_MANAGED_CEILING_EXCEEDED',
			...(composed.enterpriseReason ? { enterpriseReason: composed.enterpriseReason } : {}),
			...(params.line !== undefined ? { line: params.line } : {}),
			...(params.nodeKey !== undefined ? { nodeKey: params.nodeKey } : {}),
			...(params.sessionId ? { sessionId: params.sessionId } : {}),
			...(params.safeFix ? { safeFix: params.safeFix } : {}),
			...(params.configHash ? { configHash: params.configHash } : {}),
			...(params.subscriptionHash ? { subscriptionHash: params.subscriptionHash } : {}),
			...(params.bundleHash ? { bundleHash: params.bundleHash } : {}),
			...(params.contentHash ? { contentHash: params.contentHash } : {}),
			blastRadius: params.blastRadius,
			remediation: {
				summary: params.remediationSummary,
				...(cliCommand ? { cliCommand } : {}),
			},
		};
	}

	/**
	 * CP1 config evaluation: inspects `cue.yaml` settings and subscriptions against
	 * Tier 0 immutable floors, Tier 1 guardrails, Tier 2 advisories, Tier 3 critical
	 * rules, enterprise ceilings, and active verified waivers.
	 */
	async evaluateConfig(input: CueEvaluateConfigInput): Promise<CuePolicyEvaluation> {
		const evaluatedAt = this.now();
		const chokePoint = input.chokePoint ?? 'config-save';
		const actorSurface = input.actorSurface ?? 'system';
		const platform = input.platform ?? this.platform;
		const enterprise = this.getEnterpriseCeiling();
		const presetState = this.getPreset();
		const presetConfig = presetState.config;

		let parsedConfig: CueConfigPolicyInput;
		if (input.config) {
			parsedConfig = input.config;
		} else if (input.yamlText !== undefined) {
			const loaded = yaml.load(input.yamlText);
			if (!loaded || typeof loaded !== 'object') {
				const floorRule = composeCuePolicyCeiling(
					getCuePolicyRule('cue.floor.receipt-integrity')!,
					enterprise.ceiling
				);
				return {
					ok: false,
					outcome: 'block',
					chokePoint,
					preset: presetState.preset,
					managedPolicyRevision: enterprise.policyRevision,
					violations: [
						this.buildViolation({
							composed: floorRule,
							outcome: 'block',
							code: 'CUE_SAFETY_FLOOR_VIOLATION',
							message: 'Cue configuration root must be a YAML mapping.',
							blastRadius: {
								summary: 'Malformed cue.yaml cannot be evaluated safely.',
								affectedAgents: [],
								affectedSubscriptions: [],
							},
							remediationSummary: 'Fix the YAML syntax so the root document is a mapping.',
							forceUnoverridable: true,
						}),
					],
					appliedWaivers: [],
					evaluatedAt,
				};
			}
			const doc = loaded as Record<string, unknown>;
			const subs = Array.isArray(doc.subscriptions)
				? (doc.subscriptions.filter(
						(s) => s && typeof s === 'object'
					) as CueSubscriptionPolicyInput[])
				: [];
			parsedConfig = {
				settings:
					doc.settings && typeof doc.settings === 'object' && !Array.isArray(doc.settings)
						? (doc.settings as Partial<CueSettings> & Record<string, unknown>)
						: {},
				subscriptions: subs,
			};
		} else {
			parsedConfig = { settings: {}, subscriptions: [] };
		}

		const lineIndex = buildYamlLineIndex(input.yamlText);
		const hashOpts: CueHashOptions = {
			projectRoot: input.projectRoot,
			autoRunFolderPath: input.autoRunFolderPath,
			platform,
			fileReader: input.fileReader,
		};

		const subHashes = new Map<string, string>();
		const subAccessHashes = new Map<string, string>();
		const subSessionIds = new Map<string, string>();
		const configSubHashes: Array<{ name: string; hash: string }> = [];
		for (const sub of parsedConfig.subscriptions) {
			const hash = computeSubscriptionHash(sub, hashOpts);
			configSubHashes.push({ name: sub.name, hash });
			if (sub.name) {
				subHashes.set(sub.name, hash);
				subAccessHashes.set(sub.name, computeSubscriptionAccessHash(sub, parsedConfig.settings));
				if (isNonEmptyTarget(sub.agent_id)) {
					subSessionIds.set(sub.name, sub.agent_id);
				}
			}
		}
		const wholeConfigHash = computeConfigHashFromSubscriptionHashes(
			(parsedConfig.settings ?? {}) as Record<string, unknown>,
			configSubHashes
		);

		// Pre-load verified waivers once for the config evaluation.
		const allWaivers = await this.waiverStore.listWaivers({ now: evaluatedAt });

		const violations: CuePolicyViolation[] = [];
		const appliedWaivers: CueAppliedWaiverSummary[] = [];
		const appliedWaiverIds = new Set<string>();

		const composeRule = (policyId: string): ComposedCuePolicyRule => {
			const base = getCuePolicyRule(policyId);
			if (!base) {
				throw new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', `Unknown policy rule: ${policyId}`);
			}
			return composeCuePolicyCeiling(base, enterprise.ceiling);
		};

		const evaluateCandidate = async (candidate: {
			policyId: string;
			message: string;
			severity: 'block' | 'escalate' | 'warn';
			code?: CuePolicyViolationCode;
			targetLabel?: string;
			sessionId?: string;
			subscriptionName?: string;
			pipelineName?: string;
			currentValue?: unknown;
			limitValue?: unknown;
			line?: number;
			nodeKey?: string;
			safeFix?: CuePolicySafeFix;
			blastRadius: CueBlastRadiusPreview;
			remediationSummary: string;
			forceUnoverridable?: boolean;
		}) => {
			const composed = composeRule(candidate.policyId);
			const pinsAccessOnly = cuePolicyPinsAccessOnly(candidate.policyId);
			const configHash = pinsAccessOnly ? undefined : wholeConfigHash;
			const subHash = candidate.subscriptionName
				? (pinsAccessOnly ? subAccessHashes : subHashes).get(candidate.subscriptionName)
				: undefined;
			const candidateSessionId = isNonEmptyTarget(candidate.sessionId)
				? candidate.sessionId
				: candidate.subscriptionName && subSessionIds.has(candidate.subscriptionName)
					? subSessionIds.get(candidate.subscriptionName)
					: isNonEmptyTarget(input.sessionId)
						? input.sessionId
						: undefined;

			// Tier 0 floors NEVER consult waivers (INV-CUE-POL-02).
			if (composed.tier === 0) {
				violations.push(
					this.buildViolation({
						composed,
						outcome: 'block',
						code: 'CUE_SAFETY_FLOOR_VIOLATION',
						message: candidate.message,
						targetLabel: candidate.targetLabel,
						currentValue: candidate.currentValue,
						limitValue: candidate.limitValue,
						line: candidate.line,
						nodeKey: candidate.nodeKey,
						sessionId: candidateSessionId,
						safeFix: candidate.safeFix,
						configHash,
						subscriptionHash: subHash,
						projectRoot: input.projectRoot,
						subscriptionName: candidate.subscriptionName,
						blastRadius: candidate.blastRadius,
						remediationSummary: candidate.remediationSummary,
						forceUnoverridable: true,
					})
				);
				return;
			}

			// Enterprise forbidWaiver or hard out-of-envelope values cannot be waived.
			const canConsultWaiver = !candidate.forceUnoverridable && composed.overridable;
			if (canConsultWaiver) {
				for (const waiver of allWaivers) {
					const check = checkWaiverAgainstContext(waiver, {
						policyId: composed.policyId,
						projectRoot: input.projectRoot,
						sessionId: candidateSessionId,
						subscriptionName: candidate.subscriptionName,
						pipelineName: candidate.pipelineName,
						configHash,
						subscriptionHash: subHash,
						currentValue: candidate.currentValue,
						managedPolicyRevision: enterprise.policyRevision,
						now: evaluatedAt,
					});
					if (check.matched) {
						if (!appliedWaiverIds.has(check.waiver.waiverId)) {
							appliedWaiverIds.add(check.waiver.waiverId);
							appliedWaivers.push({
								waiverId: check.waiver.waiverId,
								policyId: check.waiver.policyId,
								receiptId: check.waiver.receiptId,
								scope: check.waiver.scope,
								expiresAt: check.waiver.expiresAt,
							});
						}
						return;
					}
					if (check.driftReason && check.waiver) {
						await this.recordDriftOnce(
							check.waiver,
							check.driftReason,
							chokePoint,
							actorSurface,
							enterprise.policyRevision,
							subHash ?? configHash
						);
					}
				}
			}

			const isEnterpriseBlocked = !composed.overridable && composed.enterpriseLocked;
			const code: CuePolicyViolationCode =
				candidate.code ??
				(isEnterpriseBlocked
					? 'CUE_MANAGED_CEILING_EXCEEDED'
					: candidate.severity === 'warn'
						? 'CUE_POLICY_WARNING'
						: 'CUE_POLICY_BLOCKED');
			const outcome: Exclude<CuePolicyActionOutcome, 'allow'> =
				candidate.forceUnoverridable || isEnterpriseBlocked
					? 'block'
					: candidate.severity === 'warn'
						? 'warn'
						: this.headless
							? 'block'
							: candidate.severity;

			violations.push(
				this.buildViolation({
					composed,
					outcome,
					code,
					message: candidate.message,
					targetLabel: candidate.targetLabel,
					currentValue: candidate.currentValue,
					limitValue: candidate.limitValue,
					line: candidate.line,
					nodeKey: candidate.nodeKey,
					sessionId: candidateSessionId,
					safeFix: candidate.safeFix,
					configHash,
					subscriptionHash: subHash,
					projectRoot: input.projectRoot,
					subscriptionName: candidate.subscriptionName,
					blastRadius: candidate.blastRadius,
					remediationSummary: candidate.remediationSummary,
					forceUnoverridable: candidate.forceUnoverridable || isEnterpriseBlocked,
				})
			);
		};

		const settings = parsedConfig.settings ?? {};
		const allSubNames = parsedConfig.subscriptions.map((s) => s.name).filter(Boolean);

		interface BoundedNumericSoftBranch {
			when: (value: number) => boolean;
			severity: 'warn' | 'escalate';
			message: (value: number) => string;
			limitValue: number;
			safeFix?: CuePolicySafeFix;
			blastRadiusSummary?: (value: number) => string;
			remediationSummary: string;
		}

		interface BoundedNumericRuleSpec {
			policyId: string;
			value: number | undefined;
			fieldPath: string;
			subjectPrefix?: string;
			line?: number;
			subscriptionName?: string;
			pipelineName?: string;
			nodeKey?: string;
			sessionId?: string;
			affectedAgents?: string[];
			affectedSubscriptions: string[];
			composedBounds?: { defaultMin: number; defaultMax: number };
			staticBounds?: { minAllowed: number; maxAllowed: number };
			hardLimitKind?: 'min' | 'max';
			hardSafeFix?: (minAllowed: number, maxAllowed: number) => CuePolicySafeFix;
			hardBlastRadiusSummary?: (value: number) => string;
			blastRadiusExtra?: (value: number) => Partial<CueBlastRadiusPreview>;
			hardRemediationRange?: (minAllowed: number, maxAllowed: number) => string;
			softBranches?: BoundedNumericSoftBranch[];
		}

		const evaluateBoundedNumericRule = async (spec: BoundedNumericRuleSpec): Promise<void> => {
			if (spec.value === undefined) return;
			const value = spec.value;
			const prefix = spec.subjectPrefix ?? '';
			const common = {
				policyId: spec.policyId,
				currentValue: value,
				line: spec.line,
				...(spec.subscriptionName !== undefined ? { subscriptionName: spec.subscriptionName } : {}),
				...(spec.pipelineName !== undefined ? { pipelineName: spec.pipelineName } : {}),
				...(spec.nodeKey !== undefined ? { nodeKey: spec.nodeKey } : {}),
				...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
			};
			const extraBlast = spec.blastRadiusExtra ? spec.blastRadiusExtra(value) : {};
			const buildBlast = (summary: string): CueBlastRadiusPreview => ({
				summary,
				affectedAgents: spec.affectedAgents ?? [],
				affectedSubscriptions: spec.affectedSubscriptions,
				...extraBlast,
			});

			if (spec.composedBounds || spec.staticBounds) {
				const composed = spec.composedBounds ? composeRule(spec.policyId) : undefined;
				const minAllowed = spec.composedBounds
					? (composed?.bounds?.minAllowed ?? spec.composedBounds.defaultMin)
					: spec.staticBounds!.minAllowed;
				const maxAllowed = spec.composedBounds
					? (composed?.bounds?.maxAllowed ?? spec.composedBounds.defaultMax)
					: spec.staticBounds!.maxAllowed;
				const unsatisfiable = composed?.boundsUnsatisfiable === true;

				if (unsatisfiable || value < minAllowed || value > maxAllowed) {
					const hardRange = spec.hardRemediationRange
						? spec.hardRemediationRange(minAllowed, maxAllowed)
						: `between ${minAllowed} and ${maxAllowed}`;
					await evaluateCandidate({
						...common,
						severity: 'block',
						...(composed
							? {
									code: composed.enterpriseLocked
										? 'CUE_MANAGED_CEILING_EXCEEDED'
										: 'CUE_POLICY_BLOCKED',
								}
							: {}),
						message: unsatisfiable
							? `${prefix}${spec.fieldPath} (${value}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
							: `${prefix}${spec.fieldPath} (${value}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
						limitValue: spec.hardLimitKind === 'min' ? minAllowed : maxAllowed,
						...(!unsatisfiable && spec.hardSafeFix
							? { safeFix: spec.hardSafeFix(minAllowed, maxAllowed) }
							: {}),
						blastRadius: buildBlast(
							spec.hardBlastRadiusSummary
								? spec.hardBlastRadiusSummary(value)
								: `${spec.fieldPath} set to ${value}.`
						),
						remediationSummary: unsatisfiable
							? `Contradictory managed policy bounds forbid all values for ${spec.fieldPath}.`
							: `Keep ${spec.fieldPath} ${hardRange}.`,
						forceUnoverridable: true,
					});
					return;
				}
			}

			for (const branch of spec.softBranches ?? []) {
				if (branch.when(value)) {
					await evaluateCandidate({
						...common,
						severity: branch.severity,
						message: branch.message(value),
						limitValue: branch.limitValue,
						...(branch.safeFix ? { safeFix: branch.safeFix } : {}),
						blastRadius: buildBlast(
							branch.blastRadiusSummary
								? branch.blastRadiusSummary(value)
								: spec.hardBlastRadiusSummary
									? spec.hardBlastRadiusSummary(value)
									: `${spec.fieldPath} set to ${value}.`
						),
						remediationSummary: branch.remediationSummary,
					});
					return;
				}
			}
		};

		// ---------------------------------------------------------------------
		// Settings-level checks (Tier 1 / Tier 2 / Tier 3)
		// ---------------------------------------------------------------------
		const settingsSafeFix = (
			key: string,
			value: number | string,
			label = `Set ${key} to ${value}`
		): CuePolicySafeFix => ({
			label,
			patch: { settings: { [key]: value } },
		});
		const settingsNum = (key: keyof typeof settings): number | undefined =>
			typeof settings[key] === 'number' ? (settings[key] as number) : undefined;
		const settingsRule = (
			key: keyof typeof settings & string,
			spec: Omit<BoundedNumericRuleSpec, 'value' | 'fieldPath' | 'line' | 'affectedSubscriptions'>
		): BoundedNumericRuleSpec => ({
			...spec,
			value: settingsNum(key),
			fieldPath: `settings.${key}`,
			line: lineIndex.settingsLines.get(key),
			affectedSubscriptions: allSubNames,
		});
		const maxConcurrent = settingsNum('max_concurrent');
		// Null on presets that ship no daily cap: then any configured cap tightens.
		const presetTokenCap = presetConfig.max_tokens_per_day;
		const presetUsdCap = presetConfig.max_cost_usd_per_day;

		const settingsBoundedNumericRules: BoundedNumericRuleSpec[] = [
			settingsRule('max_concurrent', {
				policyId: 'cue.guard.max-concurrent',
				composedBounds: {
					defaultMin: CUE_MAX_CONCURRENT_BOUNDS.minAllowed,
					defaultMax: CUE_MAX_CONCURRENT_BOUNDS.maxAllowed,
				},
				hardSafeFix: (minAllowed, maxAllowed) =>
					settingsSafeFix(
						'max_concurrent',
						Math.max(minAllowed, Math.min(presetConfig.max_concurrent, maxAllowed))
					),
				hardBlastRadiusSummary: (v) => `Allows up to ${v} concurrent Cue runs per agent.`,
				blastRadiusExtra: (v) => ({ estimatedMaxParallelRuns: v }),
				hardRemediationRange: (minAllowed, maxAllowed) => `within ${minAllowed}..${maxAllowed}`,
				softBranches: [
					{
						when: (v) => v > presetConfig.max_concurrent,
						severity:
							presetConfig.max_concurrent_soft_warn !== undefined &&
							(maxConcurrent ?? 0) <= presetConfig.max_concurrent_soft_warn
								? 'warn'
								: 'escalate',
						message: (v) =>
							`settings.max_concurrent (${v}) exceeds ${presetState.preset} preset default (${presetConfig.max_concurrent}).`,
						limitValue: presetConfig.max_concurrent,
						safeFix: settingsSafeFix(
							'max_concurrent',
							presetConfig.max_concurrent,
							`Use preset default (${presetConfig.max_concurrent})`
						),
						blastRadiusSummary: (v) => `Allows up to ${v} parallel runs per session.`,
						remediationSummary: `Lower settings.max_concurrent to ${presetConfig.max_concurrent} or grant a Tier 1 waiver.`,
					},
				],
			}),
			settingsRule('max_global_concurrent', {
				policyId: 'cue.guard.max-concurrent',
				staticBounds: CUE_GLOBAL_CONCURRENCY_BOUNDS,
				hardSafeFix: () =>
					settingsSafeFix('max_global_concurrent', presetConfig.max_global_concurrent),
				hardBlastRadiusSummary: (v) => `Allows up to ${v} concurrent Cue runs globally.`,
				blastRadiusExtra: (v) => ({ estimatedMaxParallelRuns: v }),
				hardRemediationRange: (_minAllowed, maxAllowed) => `within 1..${maxAllowed}`,
				softBranches: [
					{
						when: (v) => v > presetConfig.max_global_concurrent,
						severity: 'escalate',
						message: (v) =>
							`settings.max_global_concurrent (${v}) exceeds ${presetState.preset} preset default (${presetConfig.max_global_concurrent}).`,
						limitValue: presetConfig.max_global_concurrent,
						safeFix: settingsSafeFix('max_global_concurrent', presetConfig.max_global_concurrent),
						blastRadiusSummary: (v) => `Allows up to ${v} concurrent runs across all agents.`,
						remediationSummary: `Lower settings.max_global_concurrent to ${presetConfig.max_global_concurrent} or grant a Tier 1 waiver.`,
					},
				],
			}),
			settingsRule('queue_size', {
				policyId: 'cue.guard.queue-size',
				composedBounds: {
					defaultMin: CUE_QUEUE_SIZE_BOUNDS.minAllowed,
					defaultMax: CUE_QUEUE_SIZE_BOUNDS.maxAllowed,
				},
				hardSafeFix: () => settingsSafeFix('queue_size', 512, 'Reset queue_size to 512'),
				hardBlastRadiusSummary: (v) => `Persisted queue size ${v}.`,
				softBranches: [
					{
						when: (v) => v === 0 || v > 1_000,
						severity: 'warn',
						message: (v) =>
							v === 0
								? 'settings.queue_size is 0; incoming events while busy will be dropped immediately.'
								: `settings.queue_size (${v}) exceeds recommended soft limit (1000).`,
						limitValue: 1_000,
						safeFix: settingsSafeFix('queue_size', 512),
						blastRadiusSummary: (v) => `Queue buffer set to ${v} entries.`,
						remediationSummary:
							'Use settings.queue_size between 1 and 1000 or waive cue.guard.queue-size.',
					},
				],
			}),
			settingsRule('max_chain_depth', {
				policyId: 'cue.guard.chain-depth',
				composedBounds: {
					defaultMin: CUE_CHAIN_DEPTH_BOUNDS.minAllowed,
					defaultMax: CUE_CHAIN_DEPTH_BOUNDS.maxAllowed,
				},
				hardSafeFix: () => settingsSafeFix('max_chain_depth', presetConfig.max_chain_depth),
				hardBlastRadiusSummary: (v) => `Allows chain depth up to ${v} hops.`,
				softBranches: [
					{
						when: (v) => v > presetConfig.max_chain_depth,
						severity: 'escalate',
						message: (v) =>
							`settings.max_chain_depth (${v}) exceeds ${presetState.preset} preset default (${presetConfig.max_chain_depth}).`,
						limitValue: presetConfig.max_chain_depth,
						safeFix: settingsSafeFix('max_chain_depth', presetConfig.max_chain_depth),
						remediationSummary: `Lower settings.max_chain_depth to ${presetConfig.max_chain_depth} or grant a Tier 1 waiver.`,
					},
				],
			}),
			settingsRule('max_chain_runs', {
				policyId: 'cue.risk.high-fanout-amplification',
				staticBounds: CUE_CHAIN_RUNS_BOUNDS,
				hardSafeFix: () => settingsSafeFix('max_chain_runs', presetConfig.max_chain_runs),
				hardBlastRadiusSummary: (v) => `Allows up to ${v} total runs per trigger chain tree.`,
				blastRadiusExtra: (v) => ({ estimatedMaxChainRuns: v }),
				softBranches: [
					{
						when: (v) => v > presetConfig.max_chain_runs,
						severity: 'escalate',
						message: (v) =>
							`settings.max_chain_runs (${v}) exceeds ${presetState.preset} preset limit (${presetConfig.max_chain_runs}).`,
						limitValue: presetConfig.max_chain_runs,
						safeFix: settingsSafeFix('max_chain_runs', presetConfig.max_chain_runs),
						blastRadiusSummary: (v) => `Allows up to ${v} total runs per chain tree.`,
						remediationSummary: `Lower settings.max_chain_runs to ${presetConfig.max_chain_runs} or grant a Tier 2 waiver.`,
					},
				],
			}),
			settingsRule('timeout_minutes', {
				policyId: 'cue.guard.timeout-minutes',
				composedBounds: {
					defaultMin: CUE_TIMEOUT_MINUTES_BOUNDS.minAllowed,
					defaultMax: CUE_TIMEOUT_MINUTES_BOUNDS.maxAllowed,
				},
				hardSafeFix: () => settingsSafeFix('timeout_minutes', 30),
				hardBlastRadiusSummary: (v) => `Per-run timeout set to ${v} minutes.`,
				softBranches: [
					{
						when: (v) => v > 120,
						severity: 'warn',
						message: (v) => `settings.timeout_minutes (${v}m) exceeds recommended 120m soft limit.`,
						limitValue: 120,
						safeFix: settingsSafeFix('timeout_minutes', 120),
						blastRadiusSummary: (v) => `Runs may hold concurrency slots up to ${v} minutes.`,
						remediationSummary:
							'Keep settings.timeout_minutes <= 120 or waive cue.guard.timeout-minutes.',
					},
				],
			}),
			settingsRule('max_runs_per_hour', {
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				softBranches: [
					{
						when: (v) => v > presetConfig.max_runs_per_hour,
						severity: 'escalate',
						message: (v) =>
							`settings.max_runs_per_hour (${v}) exceeds ${presetState.preset} preset cap (${presetConfig.max_runs_per_hour}).`,
						limitValue: presetConfig.max_runs_per_hour,
						safeFix: settingsSafeFix('max_runs_per_hour', presetConfig.max_runs_per_hour),
						blastRadiusSummary: (v) => `Permits up to ${v} runs per hour.`,
						remediationSummary: `Keep max_runs_per_hour <= ${presetConfig.max_runs_per_hour} or grant a Tier 2 waiver.`,
					},
				],
			}),
			settingsRule('max_tokens_per_day', {
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				blastRadiusExtra: (v) => ({ estimatedMaxDailyTokens: v }),
				softBranches:
					presetTokenCap === null
						? []
						: [
								{
									when: (v) => cueDailyCapRaisesPreset(v, presetTokenCap),
									severity: 'escalate',
									message: (v) =>
										`settings.max_tokens_per_day (${v}) exceeds ${presetState.preset} preset cap (${presetTokenCap}).`,
									limitValue: presetTokenCap,
									safeFix: settingsSafeFix('max_tokens_per_day', presetTokenCap),
									blastRadiusSummary: (v) => `Raises rolling 24h token cap to ${v}.`,
									remediationSummary: `Keep max_tokens_per_day <= ${presetTokenCap} or grant a Tier 2 waiver.`,
								},
							],
			}),
			settingsRule('circuit_breaker_failures', {
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				softBranches: [
					{
						when: (v) => v > presetConfig.circuit_breaker_failures,
						severity: 'escalate',
						message: (v) =>
							`settings.circuit_breaker_failures (${v}) exceeds ${presetState.preset} preset threshold (${presetConfig.circuit_breaker_failures}).`,
						limitValue: presetConfig.circuit_breaker_failures,
						safeFix: settingsSafeFix(
							'circuit_breaker_failures',
							presetConfig.circuit_breaker_failures
						),
						blastRadiusSummary: (v) =>
							`Allows ${v} consecutive failures before circuit breaker trips.`,
						remediationSummary: `Keep circuit_breaker_failures <= ${presetConfig.circuit_breaker_failures} or grant a Tier 2 waiver.`,
					},
				],
			}),
		];
		for (const spec of settingsBoundedNumericRules) {
			await evaluateBoundedNumericRule(spec);
		}

		// Rate, budget, and SusFactor settings checks.
		const rateOrBudgetRaised =
			(typeof settings.max_runs_per_hour === 'number' &&
				settings.max_runs_per_hour > presetConfig.max_runs_per_hour) ||
			cueDailyCapRaisesPreset(settings.max_cost_usd_per_day, presetUsdCap) ||
			(typeof settings.max_tokens_per_day === 'number' &&
				cueDailyCapRaisesPreset(settings.max_tokens_per_day, presetTokenCap));

		if (
			presetUsdCap !== null &&
			cueDailyCapRaisesPreset(settings.max_cost_usd_per_day, presetUsdCap)
		) {
			await evaluateCandidate({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				severity: 'escalate',
				message:
					settings.max_cost_usd_per_day === null
						? 'settings.max_cost_usd_per_day is null (unlimited daily USD spend).'
						: `settings.max_cost_usd_per_day ($${settings.max_cost_usd_per_day}) exceeds ${presetState.preset} preset cap ($${presetUsdCap}).`,
				currentValue: settings.max_cost_usd_per_day,
				limitValue: presetUsdCap,
				line: lineIndex.settingsLines.get('max_cost_usd_per_day'),
				safeFix: {
					label: `Set max_cost_usd_per_day to $${presetUsdCap}`,
					patch: { settings: { max_cost_usd_per_day: presetUsdCap } },
				},
				blastRadius: {
					summary:
						settings.max_cost_usd_per_day === null
							? 'Disables rolling 24h USD spend cap.'
							: `Raises rolling 24h USD cap to $${settings.max_cost_usd_per_day}.`,
					affectedAgents: [],
					affectedSubscriptions: allSubNames,
					...(typeof settings.max_cost_usd_per_day === 'number'
						? { estimatedMaxDailyUsd: settings.max_cost_usd_per_day }
						: {}),
				},
				remediationSummary: `Keep max_cost_usd_per_day <= $${presetUsdCap} or grant a Tier 2 waiver.`,
			});
		}

		if (typeof settings.susfactor_fail_mode === 'string') {
			const requestedFailMode = settings.susfactor_fail_mode as CueSusFactorFailMode;
			const enforcedFailMode = effectiveSusFactorFailMode(requestedFailMode, enterprise.ceiling);
			if (enforcedFailMode !== requestedFailMode) {
				await evaluateCandidate({
					policyId: 'cue.risk.susfactor-bypass',
					severity: 'block',
					code: 'CUE_MANAGED_CEILING_EXCEEDED',
					message: `Managed policy requires susfactor_fail_mode: 'closed' (requested '${requestedFailMode}').`,
					currentValue: requestedFailMode,
					limitValue: 'closed',
					line: lineIndex.settingsLines.get('susfactor_fail_mode'),
					safeFix: {
						label: "Switch susfactor_fail_mode to 'closed'",
						patch: { settings: { susfactor_fail_mode: 'closed' } },
					},
					blastRadius: {
						summary:
							'Enterprise policy enforces fail-closed SusFactor prompt-injection protection.',
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: "Set settings.susfactor_fail_mode to 'closed'.",
					forceUnoverridable: true,
				});
			} else if (
				requestedFailMode === 'open' &&
				presetConfig.susfactor_fail_mode_desktop !== 'open'
			) {
				await evaluateCandidate({
					policyId: 'cue.risk.susfactor-bypass',
					severity: 'escalate',
					message: `settings.susfactor_fail_mode: 'open' weakens ${presetState.preset} preset protection (${presetConfig.susfactor_fail_mode_desktop}).`,
					currentValue: requestedFailMode,
					limitValue: presetConfig.susfactor_fail_mode_desktop,
					line: lineIndex.settingsLines.get('susfactor_fail_mode'),
					safeFix: {
						label: `Switch susfactor_fail_mode to '${presetConfig.susfactor_fail_mode_desktop}'`,
						patch: { settings: { susfactor_fail_mode: presetConfig.susfactor_fail_mode_desktop } },
					},
					blastRadius: {
						summary:
							'External payloads reach agents unscreened when a connected 0DIN SusFactor returns no usable score.',
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: `Use susfactor_fail_mode: '${presetConfig.susfactor_fail_mode_desktop}' or grant a Tier 2 waiver.`,
				});
			}
		}

		// Static cycle check across `agent.completed` graph.
		const cyclicSubs = detectAgentCompletedCycles(parsedConfig.subscriptions);
		if (cyclicSubs.length > 0) {
			await evaluateCandidate({
				policyId: 'cue.risk.high-fanout-amplification',
				severity: 'escalate',
				subscriptionName: cyclicSubs[0],
				line: lookupSubLine(lineIndex, cyclicSubs[0]),
				nodeKey: cyclicSubs[0],
				message: `Static cycle detected in agent.completed chain involving: ${cyclicSubs.join(', ')}.`,
				currentValue: cyclicSubs,
				blastRadius: {
					summary: `Cyclic agent.completed chain across ${cyclicSubs.length} subscription(s) can amplify runs until max_chain_runs trips.`,
					affectedAgents: [],
					affectedSubscriptions: cyclicSubs,
				},
				remediationSummary:
					'Break the agent.completed cycle by scoping source_sub or removing the circular edge, or grant a Tier 2 waiver.',
			});
		}

		// ---------------------------------------------------------------------
		// Per-subscription checks (Tier 0 -> Tier 1 -> Tier 2 -> Tier 3)
		// ---------------------------------------------------------------------
		for (const sub of parsedConfig.subscriptions) {
			const subName = sub.name ?? '';
			const subSessionId = isNonEmptyTarget(sub.agent_id) ? sub.agent_id : undefined;
			const nodeKey = sub.target_node_key ?? subName;
			const external = isUntrustedExternalTrigger(sub.event ?? '');
			const affectedAgents = [
				...(sub.agent_id ? [sub.agent_id] : []),
				...(Array.isArray(sub.fan_out) ? sub.fan_out : []),
			];
			const evaluateSubCandidate = (
				candidate: Omit<
					Parameters<typeof evaluateCandidate>[0],
					'sessionId' | 'subscriptionName' | 'pipelineName' | 'nodeKey' | 'blastRadius'
				> & {
					blastRadius: Omit<CueBlastRadiusPreview, 'affectedAgents' | 'affectedSubscriptions'>;
				}
			) =>
				evaluateCandidate({
					...candidate,
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					nodeKey,
					sessionId: subSessionId,
					blastRadius: {
						affectedAgents,
						affectedSubscriptions: [subName],
						...candidate.blastRadius,
					},
				});

			// Tier 0: sub-name-identity
			if (subName && !SUB_NAME_SAFE_REGEX.test(subName)) {
				const sanitized =
					subName.replace(/[:\r\n\u0000-\u001f\u007f]/g, '-').slice(0, 128) || 'sub';
				await evaluateSubCandidate({
					policyId: 'cue.floor.sub-name-identity',
					severity: 'block',
					line: lookupSubLine(lineIndex, subName, 'name'),
					message: `Subscription name "${subName}" violates identity floor (must not contain colons or control characters and must be <= 128 chars).`,
					currentValue: subName,
					safeFix: { label: `Rename subscription to "${sanitized}"`, patch: { name: sanitized } },
					blastRadius: {
						summary:
							'Colons and control characters collide with internal fan-in and output phase keys.',
					},
					remediationSummary: `Rename subscription to remove ':' and control characters (e.g. "${sanitized}").`,
				});
			}

			// Tier 0: path-containment on watch / prompt files
			if (typeof sub.watch === 'string' && hasLexicalTraversalOrAbsolute(sub.watch)) {
				await evaluateSubCandidate({
					policyId: 'cue.floor.path-containment',
					severity: 'block',
					line: lookupSubLine(lineIndex, subName, 'watch'),
					message: `Subscription "${subName}" watch glob "${sub.watch}" escapes projectRoot.`,
					currentValue: sub.watch,
					safeFix: {
						label: 'Scope watch glob to project-relative "src/**/*"',
						patch: { watch: 'src/**/*' },
					},
					blastRadius: { summary: 'File watcher pattern escapes projectRoot.' },
					remediationSummary:
						'Use a project-relative watch glob with no ".." segments or leading drive/root.',
				});
			}

			const promptFileRefs: Array<{ field: string; filePath: string }> = [];
			const mainPromptFile = sub.prompt_file ?? sub.promptSpec?.file;
			if (typeof mainPromptFile === 'string' && mainPromptFile.trim().length > 0) {
				promptFileRefs.push({ field: 'prompt_file', filePath: mainPromptFile });
			}
			const outPromptFile = sub.output_prompt_file ?? sub.outputPromptSpec?.file;
			if (typeof outPromptFile === 'string' && outPromptFile.trim().length > 0) {
				promptFileRefs.push({ field: 'output_prompt_file', filePath: outPromptFile });
			}
			if (sub.fan_out_prompt_files && typeof sub.fan_out_prompt_files === 'object') {
				for (const [target, fileRef] of Object.entries(sub.fan_out_prompt_files)) {
					if (typeof fileRef === 'string' && fileRef.trim().length > 0) {
						promptFileRefs.push({ field: `fan_out_prompt_files.${target}`, filePath: fileRef });
					}
				}
			}

			for (const ref of promptFileRefs) {
				let escapes = hasLexicalTraversalOrAbsolute(ref.filePath);
				if (!escapes && input.projectRoot) {
					const resolved = path.resolve(input.projectRoot, ref.filePath);
					if (fs.existsSync(resolved)) {
						// Validate against canonical projectRoot only (a regular .maestro dir
						// inside projectRoot passes; a symlinked .maestro escaping outside fails).
						escapes = !isPathInsideTrustedRoots(resolved, [input.projectRoot], platform).contained;
					} else {
						const realBase = realpathThroughAncestor(input.projectRoot);
						const realCandidate = realpathThroughAncestor(resolved);
						escapes = !isPathWithin(
							foldPathCase(realCandidate, platform),
							foldPathCase(realBase, platform)
						);
					}
				}
				if (escapes) {
					await evaluateSubCandidate({
						policyId: 'cue.floor.path-containment',
						severity: 'block',
						line: lookupSubLine(lineIndex, subName, ref.field.split('.')[0]),
						message: `Subscription "${subName}" ${ref.field} "${ref.filePath}" escapes projectRoot containment.`,
						currentValue: ref.filePath,
						blastRadius: {
							summary: 'Prompt file reference points outside projectRoot / .maestro.',
						},
						remediationSummary: `Place ${ref.field} inside projectRoot or .maestro/prompts/ without symlinks escaping the project.`,
					});
				}
			}

			// Tier 0: webhook secret minimum entropy (>= 16 chars)
			if (
				sub.event === 'webhook.received' &&
				sub.webhook &&
				typeof sub.webhook.secret === 'string' &&
				sub.webhook.secret.length < MIN_WEBHOOK_SECRET_LENGTH
			) {
				await evaluateSubCandidate({
					policyId: 'cue.floor.secret-redaction',
					severity: 'block',
					line:
						lookupSubLine(lineIndex, subName, 'secret') ??
						lookupSubLine(lineIndex, subName, 'webhook'),
					message: `Subscription "${subName}" webhook.secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters (got ${sub.webhook.secret.length}).`,
					currentValue: sub.webhook.secret.length,
					limitValue: MIN_WEBHOOK_SECRET_LENGTH,
					blastRadius: {
						summary: 'Weak webhook secret allows brute-forcing inbound webhook authentication.',
					},
					remediationSummary: `Set webhook.secret to a high-entropy string of at least ${MIN_WEBHOOK_SECRET_LENGTH} characters.`,
				});
			}

			// Tier 0 + Tier 2: shell-arg-safety & shell-untrusted-payload
			const isShellAction = sub.action === 'command' && sub.command?.mode === 'shell';
			const effectiveShellArgMode: CueShellArgMode =
				sub.shell_arg_mode ??
				(sub.command?.mode === 'shell' ? sub.command.shell_arg_mode : undefined) ??
				'env-only';

			if (isShellAction && effectiveShellArgMode === 'posix-quoted' && platform === 'win32') {
				await evaluateSubCandidate({
					policyId: 'cue.floor.shell-arg-safety',
					severity: 'block',
					line:
						lookupSubLine(lineIndex, subName, 'shell_arg_mode') ??
						lookupSubLine(lineIndex, subName, 'command'),
					message: `Subscription "${subName}" uses shell_arg_mode: 'posix-quoted', which is forbidden on Windows cmd.exe.`,
					currentValue: 'posix-quoted',
					limitValue: 'env-only',
					safeFix: { label: 'Switch to env-only ($CUE_*)', patch: { shell_arg_mode: 'env-only' } },
					blastRadius: {
						summary:
							'POSIX single-quoting does not escape Windows cmd.exe metacharacters (^, %VAR%, &, |).',
						shellCommands: sub.command?.mode === 'shell' ? [sub.command.shell] : undefined,
					},
					remediationSummary:
						"Switch shell_arg_mode to 'env-only' and read values via environment variables.",
				});
			}

			if (isShellAction && (external || effectiveShellArgMode === 'raw-legacy')) {
				const shellText = sub.command?.mode === 'shell' ? sub.command.shell : '';
				await evaluateSubCandidate({
					policyId: 'cue.risk.shell-untrusted-payload',
					severity: 'escalate',
					line:
						lookupSubLine(lineIndex, subName, 'shell_arg_mode') ??
						lookupSubLine(lineIndex, subName, 'command'),
					message:
						effectiveShellArgMode === 'raw-legacy'
							? `Subscription "${subName}" uses shell_arg_mode: 'raw-legacy', which interpolates template values directly into shell syntax.`
							: `Subscription "${subName}" runs a shell command on external trigger "${sub.event}".`,
					currentValue: effectiveShellArgMode,
					limitValue: 'env-only',
					safeFix: { label: 'Switch to env-only ($CUE_*)', patch: { shell_arg_mode: 'env-only' } },
					blastRadius: {
						summary: `Executes shell command in projectRoot on ${sub.event} (mode: ${effectiveShellArgMode}).`,
						triggerSource: sub.event,
						shellCommands: shellText ? [shellText] : undefined,
					},
					remediationSummary:
						'Switch to env-only / prompt action or grant a scoped Tier 2 waiver for cue.risk.shell-untrusted-payload.',
				});
			}

			// Tier 1: heartbeat-interval, poll-interval, payload/debounce limits
			const subRuleContext = {
				subjectPrefix: `Subscription "${subName}" `,
				subscriptionName: subName,
				pipelineName: sub.pipeline_name,
				nodeKey,
				sessionId: subSessionId,
				affectedAgents,
				affectedSubscriptions: [subName],
			};

			if (sub.event === 'time.heartbeat' && typeof sub.interval_minutes === 'number') {
				await evaluateBoundedNumericRule({
					...subRuleContext,
					policyId: 'cue.guard.heartbeat-interval',
					value: sub.interval_minutes,
					fieldPath: 'interval_minutes',
					line: lookupSubLine(lineIndex, subName, 'interval_minutes'),
					composedBounds: {
						defaultMin: CUE_HEARTBEAT_INTERVAL_BOUNDS.minAllowed,
						defaultMax: CUE_HEARTBEAT_INTERVAL_BOUNDS.maxAllowed,
					},
					hardLimitKind: 'min',
					hardSafeFix: () => ({
						label: 'Set interval_minutes to 5',
						patch: { interval_minutes: 5 },
					}),
					hardBlastRadiusSummary: (v) => `Heartbeat fires every ${v} minutes.`,
					hardRemediationRange: (minAllowed, maxAllowed) => `within ${minAllowed}..${maxAllowed}`,
					softBranches: [
						{
							when: (v) => v < 1 || !Number.isInteger(v),
							severity: 'escalate',
							message: (v) =>
								`Subscription "${subName}" uses sub-minute/fractional interval_minutes (${v}); integer >= 1m is required by default.`,
							limitValue: 1,
							safeFix: { label: 'Set interval_minutes to 1', patch: { interval_minutes: 1 } },
							blastRadiusSummary: (v) =>
								`High-frequency heartbeat (${v}m) can generate rapid recurring runs.`,
							remediationSummary: 'Use integer interval_minutes >= 1 or grant a Tier 1 waiver.',
						},
					],
				});
			}

			if (sub.event?.startsWith('github.') && typeof sub.poll_minutes === 'number') {
				await evaluateBoundedNumericRule({
					...subRuleContext,
					policyId: 'cue.guard.poll-interval',
					value: sub.poll_minutes,
					fieldPath: 'poll_minutes',
					line: lookupSubLine(lineIndex, subName, 'poll_minutes'),
					composedBounds: {
						defaultMin: CUE_POLL_INTERVAL_BOUNDS.minAllowed,
						defaultMax: CUE_POLL_INTERVAL_BOUNDS.maxAllowed,
					},
					hardLimitKind: 'min',
					hardSafeFix: () => ({ label: 'Set poll_minutes to 5', patch: { poll_minutes: 5 } }),
					hardBlastRadiusSummary: (v) => `Polls GitHub API every ${v} minutes.`,
					hardRemediationRange: (minAllowed, maxAllowed) => `within ${minAllowed}..${maxAllowed}`,
					softBranches: [
						{
							when: (v) => v < 5,
							severity: 'warn',
							message: (v) =>
								`Subscription "${subName}" poll_minutes (${v}m) is below the 5m recommendation.`,
							limitValue: 5,
							safeFix: { label: 'Set poll_minutes to 5', patch: { poll_minutes: 5 } },
							blastRadiusSummary: (v) => `Polls GitHub every ${v}m.`,
							remediationSummary: 'Use poll_minutes >= 5 or waive cue.guard.poll-interval.',
						},
					],
				});
			}

			// Tier 1: payload-and-debounce-limits
			const subLimitChecks: Array<
				[keyof typeof CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS, number | undefined, string]
			> = [
				[
					'source_output_max_chars',
					sub.source_output_max_chars ?? sub.max_output_chars,
					sub.source_output_max_chars !== undefined
						? 'source_output_max_chars'
						: 'max_output_chars',
				],
				['webhook_body_max_chars', sub.webhook_body_max_chars, 'webhook_body_max_chars'],
				['cli_send_timeout_ms', sub.cli_send_timeout_ms, 'cli_send_timeout_ms'],
				// Same precedence as the file watcher, so the value checked is the
				// value that runs.
				[
					'file_debounce_ms',
					sub.debounce_ms ?? sub.file_debounce_ms,
					sub.debounce_ms !== undefined ? 'debounce_ms' : 'file_debounce_ms',
				],
				['fan_in_timeout_minutes', sub.fan_in_timeout_minutes, 'fan_in_timeout_minutes'],
			];
			for (const [field, value, yamlKey] of subLimitChecks) {
				const bounds = CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS[field];
				await evaluateBoundedNumericRule({
					...subRuleContext,
					policyId: 'cue.guard.payload-and-debounce-limits',
					value,
					fieldPath: yamlKey,
					line: lookupSubLine(lineIndex, subName, yamlKey),
					staticBounds: bounds,
					hardSafeFix: () => ({
						label: `Reset ${yamlKey} to ${bounds.defaultValue}`,
						patch: { [yamlKey]: bounds.defaultValue },
					}),
					hardBlastRadiusSummary: (v) => `${yamlKey} set to ${v} ${bounds.unit}.`,
					// A longer debounce fires less often, so only its hard range is
					// checked. Every other field here grows a run when it is raised.
					softBranches:
						field === 'file_debounce_ms'
							? []
							: [
									{
										when: (v) => v > bounds.defaultValue,
										severity: 'warn',
										message: (v) =>
											`Subscription "${subName}" ${yamlKey} (${v}) exceeds default (${bounds.defaultValue}).`,
										limitValue: bounds.defaultValue,
										blastRadiusSummary: (v) => `${yamlKey} raised to ${v} ${bounds.unit}.`,
										remediationSummary: `Use default ${yamlKey}=${bounds.defaultValue} or waive cue.guard.payload-and-debounce-limits.`,
									},
								],
				});
			}

			// Tier 2: high-fanout-amplification (fan_out > 5)
			if (Array.isArray(sub.fan_out) && sub.fan_out.length > 5) {
				const rule = composeRule('cue.risk.high-fanout-amplification');
				const maxAllowed = rule.bounds?.maxAllowed ?? 25;
				const exceedsHard = rule.boundsUnsatisfiable || sub.fan_out.length > maxAllowed;
				await evaluateSubCandidate({
					policyId: 'cue.risk.high-fanout-amplification',
					severity: exceedsHard ? 'block' : 'escalate',
					...(exceedsHard && rule.enterpriseLocked
						? { code: 'CUE_MANAGED_CEILING_EXCEEDED' as const }
						: {}),
					line: lookupSubLine(lineIndex, subName, 'fan_out'),
					message: `Subscription "${subName}" fans out to ${sub.fan_out.length} agents (default cap 5, max ${maxAllowed}).`,
					currentValue: sub.fan_out.length,
					limitValue: 5,
					blastRadius: {
						summary: `Each trigger spawns ${sub.fan_out.length} parallel runs.`,
						estimatedMaxParallelRuns: sub.fan_out.length,
					},
					remediationSummary: `Reduce fan_out to <= 5 targets or grant a Tier 2 waiver (up to ${maxAllowed}).`,
					forceUnoverridable: exceedsHard,
				});
			}

			// Tier 2 vs Tier 3: max_notifications === 0 (Post #14 rule)
			if (sub.max_notifications === 0) {
				const combinedTier3 =
					rateOrBudgetRaised || (maxConcurrent !== undefined && maxConcurrent >= 8);
				await evaluateSubCandidate({
					policyId: combinedTier3
						? 'cue.critical.disable-all-rate-limits'
						: 'cue.risk.cost-or-rate-cap-bypass',
					severity: 'escalate',
					...(combinedTier3 ? { targetLabel: subName || 'cue' } : {}),
					line: lookupSubLine(lineIndex, subName, 'max_notifications'),
					message: combinedTier3
						? `Subscription "${subName}" combines max_notifications: 0 with elevated concurrency/rate/budget limits.`
						: `Subscription "${subName}" sets max_notifications: 0 (unlimited fires).`,
					currentValue: 0,
					limitValue: 1,
					safeFix: { label: 'Set max_notifications to 10', patch: { max_notifications: 10 } },
					blastRadius: {
						summary: combinedTier3
							? 'Unbounded notifications combined with lifted rate/budget caps or high concurrency.'
							: 'Removes the per-subscription total fire cap.',
					},
					remediationSummary: combinedTier3
						? 'Set a finite max_notifications cap or grant a Tier 3 waiver with reason (>= 8 chars) and confirmation phrase.'
						: 'Set a positive max_notifications limit or grant a Tier 2 waiver.',
				});
			}

			// Tier 2: per-subscription max_runs_per_hour
			await evaluateBoundedNumericRule({
				...subRuleContext,
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				value: typeof sub.max_runs_per_hour === 'number' ? sub.max_runs_per_hour : undefined,
				fieldPath: 'max_runs_per_hour',
				line: lookupSubLine(lineIndex, subName, 'max_runs_per_hour'),
				softBranches: [
					{
						when: (v) => v > presetConfig.max_runs_per_hour,
						severity: 'escalate',
						message: (v) =>
							`Subscription "${subName}" max_runs_per_hour (${v}) exceeds ${presetState.preset} preset cap (${presetConfig.max_runs_per_hour}).`,
						limitValue: presetConfig.max_runs_per_hour,
						safeFix: {
							label: `Set max_runs_per_hour to ${presetConfig.max_runs_per_hour}`,
							patch: { max_runs_per_hour: presetConfig.max_runs_per_hour },
						},
						blastRadiusSummary: (v) => `Allows up to ${v} runs per hour for "${subName}".`,
						remediationSummary: `Keep max_runs_per_hour <= ${presetConfig.max_runs_per_hour} or grant a Tier 2 waiver.`,
					},
				],
			});

			// Tier 2: autorun-external-doc
			if (sub.action === 'autorun' && Array.isArray(sub.auto_run?.documents)) {
				const allowedRoots: string[] = [];
				if (input.projectRoot) allowedRoots.push(input.projectRoot);
				if (input.autoRunFolderPath) allowedRoots.push(input.autoRunFolderPath);
				if (allowedRoots.length > 0) {
					const docBaseDir = input.autoRunFolderPath ?? input.projectRoot!;
					const externalDocs: string[] = [];
					for (const docPath of sub.auto_run.documents) {
						const absDoc = path.isAbsolute(docPath)
							? path.resolve(docPath)
							: path.resolve(docBaseDir, docPath);
						const inside = fs.existsSync(absDoc)
							? isPathInsideTrustedRoots(absDoc, allowedRoots, platform).contained
							: allowedRoots.some((root) =>
									isPathWithin(
										foldPathCase(realpathThroughAncestor(absDoc), platform),
										foldPathCase(realpathThroughAncestor(root), platform)
									)
								);
						if (!inside) externalDocs.push(docPath);
					}
					if (externalDocs.length > 0) {
						await evaluateSubCandidate({
							policyId: 'cue.risk.autorun-external-doc',
							severity: 'escalate',
							line: lookupSubLine(lineIndex, subName, 'auto_run'),
							message: `Subscription "${subName}" references Auto Run document(s) outside projectRoot/autoRunFolderPath: ${externalDocs.join(', ')}.`,
							currentValue: externalDocs,
							blastRadius: {
								summary: `Executes ${externalDocs.length} external Auto Run playbook document(s).`,
							},
							remediationSummary:
								'Move documents inside projectRoot or the agent Auto Run folder, or grant a Tier 2 waiver pinned to document content hash.',
						});
					}
				}
			}

			// Tier 2: file-watcher-broad-glob
			if (sub.event === 'file.changed') {
				const lowCooldown =
					typeof sub.self_edit_cooldown_ms === 'number' &&
					sub.self_edit_cooldown_ms < DEFAULT_SELF_EDIT_COOLDOWN_MS;
				const broadWithEmptyIgnore =
					typeof sub.watch === 'string' &&
					BROAD_WATCH_GLOBS.has(sub.watch.trim()) &&
					Array.isArray(sub.watch_ignore) &&
					sub.watch_ignore.length === 0;
				if (sub.allow_self_retrigger === true || lowCooldown || broadWithEmptyIgnore) {
					await evaluateSubCandidate({
						policyId: 'cue.risk.file-watcher-broad-glob',
						severity: 'escalate',
						line:
							lookupSubLine(lineIndex, subName, 'allow_self_retrigger') ??
							lookupSubLine(lineIndex, subName, 'self_edit_cooldown_ms') ??
							lookupSubLine(lineIndex, subName, 'watch'),
						message:
							sub.allow_self_retrigger === true
								? `Subscription "${subName}" enables allow_self_retrigger on file.changed, risking infinite edit loops.`
								: lowCooldown
									? `Subscription "${subName}" lowers self_edit_cooldown_ms (${sub.self_edit_cooldown_ms}ms) below ${DEFAULT_SELF_EDIT_COOLDOWN_MS}ms.`
									: `Subscription "${subName}" combines broad watch glob "${sub.watch}" with empty watch_ignore.`,
						currentValue: sub.allow_self_retrigger ?? sub.self_edit_cooldown_ms ?? sub.watch,
						safeFix: {
							label: `Disable allow_self_retrigger and restore the ${DEFAULT_SELF_EDIT_COOLDOWN_MS}ms cooldown`,
							patch: {
								allow_self_retrigger: false,
								self_edit_cooldown_ms: DEFAULT_SELF_EDIT_COOLDOWN_MS,
							},
						},
						blastRadius: {
							summary: 'Agent file writes can re-trigger the file.changed watcher continuously.',
							triggerSource: 'file.changed',
						},
						remediationSummary: `Keep self-edit suppression enabled with >= ${DEFAULT_SELF_EDIT_COOLDOWN_MS}ms cooldown and default ignores, or grant a Tier 2 waiver.`,
					});
				}
			}

			// Tier 3: unattended-full-access (permission_mode: 'full' on external trigger OR enterprise mode clamp OR create_pr: true on external trigger)
			const requestedPermission = sub.permission_mode;
			if (external && requestedPermission !== undefined) {
				const clampedMode = clampPermissionModeToCeiling(requestedPermission, enterprise.ceiling);
				if (clampedMode.clamped) {
					await evaluateSubCandidate({
						policyId: 'cue.critical.unattended-full-access',
						severity: 'block',
						code: 'CUE_MANAGED_CEILING_EXCEEDED',
						targetLabel: subName || 'cue',
						line: lookupSubLine(lineIndex, subName, 'permission_mode'),
						message: `Managed policy caps external-trigger permission_mode at '${clampedMode.effectiveMode}' (subscription "${subName}" requested '${requestedPermission}').`,
						currentValue: requestedPermission,
						limitValue: clampedMode.effectiveMode,
						safeFix: {
							label: `Switch permission_mode to '${clampedMode.effectiveMode}'`,
							patch: { permission_mode: clampedMode.effectiveMode },
						},
						blastRadius: {
							summary: `External trigger "${sub.event}" requested permission_mode=${requestedPermission} above managed ceiling.`,
							triggerSource: sub.event,
							permissionMode: requestedPermission,
						},
						remediationSummary: `Set permission_mode to '${clampedMode.effectiveMode}' or stricter.`,
						forceUnoverridable: true,
					});
				} else if (requestedPermission === 'full') {
					await evaluateSubCandidate({
						policyId: 'cue.critical.unattended-full-access',
						severity: 'escalate',
						targetLabel: subName || 'cue',
						line: lookupSubLine(lineIndex, subName, 'permission_mode'),
						message: `External trigger "${sub.event}" on subscription "${subName}" requests permission_mode: 'full' (unattended full access).`,
						currentValue: 'full',
						limitValue: presetConfig.external_trigger_permission_mode,
						safeFix: {
							label: `Switch permission_mode to '${presetConfig.external_trigger_permission_mode}'`,
							patch: { permission_mode: presetConfig.external_trigger_permission_mode },
						},
						blastRadius: {
							summary: `Unattended ${sub.event} trigger with permission_mode=full on ${affectedAgents.join(', ') || subName}.`,
							triggerSource: sub.event,
							permissionMode: 'full',
						},
						remediationSummary: `Approve full access for this job, or switch permission_mode to '${presetConfig.external_trigger_permission_mode}'.`,
					});
				}
			}

			if (external && sub.auto_run?.worktree?.create_pr === true) {
				await evaluateSubCandidate({
					policyId: 'cue.critical.unattended-full-access',
					severity: 'escalate',
					targetLabel: subName || 'cue',
					line: lookupSubLine(lineIndex, subName, 'auto_run'),
					message: `External trigger "${sub.event}" on subscription "${subName}" enables unattended auto_run.worktree.create_pr: true.`,
					currentValue: true,
					limitValue: false,
					safeFix: {
						label: 'Disable unattended create_pr',
						patch: { auto_run: { worktree: { create_pr: false } } },
					},
					blastRadius: {
						summary: `Allows unattended external trigger "${sub.event}" to push branches and open pull requests.`,
						triggerSource: sub.event,
					},
					remediationSummary:
						'Approve full access for this job, or disable auto_run.worktree.create_pr.',
				});
			}
		}

		const hasBlock = violations.some((v) => v.outcome === 'block');
		const hasEscalate = violations.some((v) => v.outcome === 'escalate');
		const hasWarn = violations.some((v) => v.outcome === 'warn');
		const outcome: CuePolicyActionOutcome = hasBlock
			? 'block'
			: hasEscalate
				? 'escalate'
				: hasWarn
					? 'warn'
					: 'allow';

		return {
			ok: !hasBlock && !hasEscalate,
			outcome,
			chokePoint,
			preset: presetState.preset,
			managedPolicyRevision: enterprise.policyRevision,
			violations,
			appliedWaivers,
			evaluatedAt,
		};
	}

	/**
	 * Runtime admission check for any single policy rule at a runtime choke point.
	 * Enforces Tier 0 unwaivability, enterprise ceilings, verified receipt lookup,
	 * automatic hash/revision/TTL invalidation, and optional atomic `'once'` consumption.
	 */
	async evaluateAction(request: CueActionEvaluationRequest): Promise<CueBoundaryDecision> {
		const evaluatedAt = this.now();
		const actorSurface = request.actorSurface ?? 'system';
		const enterprise = this.getEnterpriseCeiling();
		const presetState = this.getPreset();
		const baseRule = getCuePolicyRule(request.policyId);
		const makeDecision = (
			outcome: CuePolicyActionOutcome,
			violations: CuePolicyViolation[],
			appliedWaivers: CueAppliedWaiverSummary[] = [],
			policyReceiptId?: string
		): CueBoundaryDecision => ({
			allowed: outcome === 'allow',
			outcome,
			...(policyReceiptId !== undefined ? { policyReceiptId } : {}),
			evaluation: {
				ok: outcome === 'allow',
				outcome,
				chokePoint: request.chokePoint,
				preset: presetState.preset,
				managedPolicyRevision: enterprise.policyRevision,
				violations,
				appliedWaivers,
				evaluatedAt,
			},
		});

		if (!baseRule) {
			const fallbackRule = composeCuePolicyCeiling(
				getCuePolicyRule('cue.floor.ipc-and-managed-fence')!,
				enterprise.ceiling
			);
			const violation = this.buildViolation({
				composed: fallbackRule,
				outcome: 'block',
				code: 'CUE_SAFETY_FLOOR_VIOLATION',
				message: `Unknown policy ID "${request.policyId}" rejected fail-closed.`,
				blastRadius: {
					summary: 'Unregistered policy ID cannot be evaluated safely.',
					affectedAgents: [],
					affectedSubscriptions: request.subscriptionName ? [request.subscriptionName] : [],
					...request.blastRadius,
				},
				remediationSummary: 'Use a registered canonical policy ID from policy-registry.ts.',
				forceUnoverridable: true,
			});
			return makeDecision('block', [violation]);
		}

		const composed = composeCuePolicyCeiling(baseRule, enterprise.ceiling);
		const blastRadius: CueBlastRadiusPreview = {
			summary: request.blastRadius?.summary ?? composed.summary,
			affectedAgents: request.blastRadius?.affectedAgents ?? [],
			affectedSubscriptions:
				request.blastRadius?.affectedSubscriptions ??
				(request.subscriptionName ? [request.subscriptionName] : []),
			...request.blastRadius,
		};
		const sharedViolationFields = {
			composed,
			targetLabel: request.targetLabel,
			currentValue: request.currentValue,
			limitValue: request.limitValue,
			safeFix: request.safeFix,
			configHash: request.configHash,
			subscriptionHash: request.subscriptionHash,
			bundleHash: request.bundleHash,
			contentHash: request.contentHash,
			projectRoot: request.projectRoot,
			sessionId: request.sessionId,
			subscriptionName: request.subscriptionName,
			blastRadius,
		};

		// Tier 0 floors NEVER check waivers and ALWAYS fail closed (INV-CUE-POL-02).
		if (composed.tier === 0) {
			const violation = this.buildViolation({
				...sharedViolationFields,
				outcome: 'block',
				code: 'CUE_SAFETY_FLOOR_VIOLATION',
				message: request.message ?? `${composed.title} is an immutable Tier 0 safety floor.`,
				remediationSummary: `Resolve the Tier 0 floor violation (${composed.policyId}); safety floors cannot be waived.`,
				forceUnoverridable: true,
			});
			await this.receipts.appendAudit({
				kind: 'floor_violation',
				policyId: composed.policyId,
				tier: 0,
				chokePoint: request.chokePoint,
				actorSurface,
				runId: request.runId,
				sessionId: request.sessionId,
				subscriptionName: request.subscriptionName,
				managedPolicyRevision: enterprise.policyRevision,
				details: { message: violation.message.slice(0, 256) },
			});
			return makeDecision('block', [violation]);
		}

		// Check enterprise hard prohibition before looking up waivers (using override-kind-aware bounds).
		const effectiveActionBounds = resolveEffectivePolicyBounds(
			composed,
			enterprise,
			request.overrideBoundsKind
		);
		const enterpriseHardBlock =
			!composed.overridable ||
			(effectiveActionBounds !== undefined &&
				(effectiveActionBounds.unsatisfiable ||
					(typeof request.currentValue === 'number' &&
						(request.currentValue > effectiveActionBounds.maxAllowed ||
							request.currentValue < effectiveActionBounds.minAllowed))));

		if (!enterpriseHardBlock) {
			const waivers = await this.waiverStore.listWaivers({
				policyId: composed.policyId,
				now: evaluatedAt,
			});
			for (const waiver of waivers) {
				if (request.timedWaiversOnly && (waiver.scope === 'once' || waiver.expiresAt === null)) {
					continue;
				}
				const check = checkWaiverAgainstContext(waiver, {
					policyId: composed.policyId,
					projectRoot: request.projectRoot,
					sessionId: request.sessionId,
					subscriptionName: request.subscriptionName,
					pipelineName: request.pipelineName,
					configHash: request.configHash,
					subscriptionHash: request.subscriptionHash,
					bundleHash: request.bundleHash,
					contentHash: request.contentHash,
					targetOrigin: request.targetOrigin,
					currentValue: request.currentValue,
					managedPolicyRevision: enterprise.policyRevision,
					now: evaluatedAt,
				});
				if (check.matched) {
					let effectiveWaiver = check.waiver;
					if (effectiveWaiver.scope === 'once' && request.consumeOnceWaiver) {
						effectiveWaiver = await this.waiverStore.consumeOnce(effectiveWaiver);
						await this.receipts.appendAudit({
							kind: 'waiver_consumed',
							policyId: composed.policyId,
							tier: composed.tier,
							chokePoint: request.chokePoint,
							actorSurface,
							waiverId: effectiveWaiver.waiverId,
							runId: request.runId,
							sessionId: request.sessionId,
							subscriptionName: request.subscriptionName,
							managedPolicyRevision: enterprise.policyRevision,
							details: {
								scope: effectiveWaiver.scope,
								remainingUses: effectiveWaiver.remainingUses,
							},
						});
					}
					return makeDecision(
						'allow',
						[],
						[
							{
								waiverId: effectiveWaiver.waiverId,
								policyId: effectiveWaiver.policyId,
								receiptId: effectiveWaiver.receiptId,
								scope: effectiveWaiver.scope,
								expiresAt: effectiveWaiver.expiresAt,
							},
						],
						effectiveWaiver.receiptId
					);
				}
				if (check.driftReason && check.waiver) {
					await this.recordDriftOnce(
						check.waiver,
						check.driftReason,
						request.chokePoint,
						actorSurface,
						enterprise.policyRevision,
						request.subscriptionHash ??
							request.bundleHash ??
							request.contentHash ??
							request.configHash
					);
				}
			}
		}

		const isEnterpriseBlocked =
			enterpriseHardBlock || (enterprise.failClosedForNewElevatedWaivers && composed.tier >= 2);
		const outcome: Exclude<CuePolicyActionOutcome, 'allow'> =
			isEnterpriseBlocked || this.headless ? 'block' : 'escalate';
		const code: CuePolicyViolationCode = isEnterpriseBlocked
			? 'CUE_MANAGED_CEILING_EXCEEDED'
			: 'CUE_POLICY_BLOCKED';

		const violation = this.buildViolation({
			...sharedViolationFields,
			outcome,
			code,
			message:
				request.message ??
				(isEnterpriseBlocked && enterprise.failClosedForNewElevatedWaivers
					? `Managed host is not online-ready; new Tier ${composed.tier} overrides for ${composed.policyId} fail closed.`
					: `${composed.title} requires an active Tier ${composed.tier} waiver.`),
			remediationSummary: isEnterpriseBlocked
				? 'Blocked by active managed enterprise policy ceiling.'
				: `Grant a scoped Tier ${composed.tier} waiver for ${composed.policyId}.`,
			forceUnoverridable: isEnterpriseBlocked,
		});

		if (outcome === 'block') {
			await this.receipts.appendAudit({
				kind: 'policy_blocked',
				policyId: composed.policyId,
				tier: composed.tier,
				chokePoint: request.chokePoint,
				actorSurface,
				runId: request.runId,
				sessionId: request.sessionId,
				subscriptionName: request.subscriptionName,
				managedPolicyRevision: enterprise.policyRevision,
				details: { code, enterpriseLocked: violation.enterpriseLocked },
			});
		}

		return makeDecision(outcome, [violation]);
	}

	/** Validate a waiver grant request and return the prepared `CueWaiverRecord` without mutating state. */
	private async validateAndPrepareWaiver(request: CueGrantWaiverRequest): Promise<{
		record: CueWaiverRecord;
		composed: ComposedCuePolicyRule;
		chokePoint: CuePolicyChokePoint;
	}> {
		const baseRule = getCuePolicyRule(request.policyId);
		if (!baseRule) {
			throw new CuePolicyError('CUE_WAIVER_INVALID', `Unknown policy ID: ${request.policyId}`);
		}
		if (baseRule.tier === 0) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				`Tier 0 safety floor "${baseRule.policyId}" is immutable and cannot be waived.`
			);
		}

		const enterprise = this.getEnterpriseCeiling();
		const composed = composeCuePolicyCeiling(baseRule, enterprise.ceiling);

		if (!composed.overridable) {
			throw new CuePolicyError(
				'CUE_MANAGED_CEILING_EXCEEDED',
				`Managed policy forbids granting waivers for ${composed.policyId}.`
			);
		}

		if (enterprise.failClosedForNewElevatedWaivers && composed.tier >= 2) {
			throw new CuePolicyError(
				'CUE_MANAGED_CEILING_EXCEEDED',
				`Managed host is offline or out of sync (${enterprise.reason ?? 'not-online-ready'}); new Tier ${composed.tier} waivers fail closed.`
			);
		}

		// Remote web-desktop restriction (PM-04): Tier 1 remote-allowed only.
		if (
			request.actorSurface === 'web-desktop' &&
			(!composed.allowRemoteGrant || composed.tier >= 2)
		) {
			throw new CuePolicyError(
				'CUE_REMOTE_ACTOR_FORBIDDEN',
				`Granting a Tier ${composed.tier} waiver for ${composed.policyId} is restricted to Desktop and local maestro-cli.`
			);
		}

		// Scope validation.
		if (!isScopeAllowedForRule(composed, request.scope)) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`Scope '${request.scope}' is not allowed for ${composed.policyId} (allowed: ${composed.allowedScopes.join(', ')}).`
			);
		}
		if (request.scope === 'project' && !isNonEmptyTarget(request.projectRoot)) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`Scope 'project' for ${composed.policyId} requires a non-empty projectRoot.`
			);
		}
		if (request.scope === 'pipeline' && !isNonEmptyTarget(request.pipelineName)) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`Scope 'pipeline' for ${composed.policyId} requires a non-empty pipelineName.`
			);
		}
		if (request.scope === 'subscription' && !isNonEmptyTarget(request.subscriptionName)) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`Scope 'subscription' for ${composed.policyId} requires a non-empty subscriptionName.`
			);
		}

		// Override value validation against composed bounds.
		const effectiveBounds = resolveEffectivePolicyBounds(
			composed,
			enterprise,
			request.overrideBoundsKind
		);
		if (request.overrideValue !== undefined && effectiveBounds) {
			if (typeof request.overrideValue !== 'number' || !Number.isFinite(request.overrideValue)) {
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`overrideValue for ${composed.policyId} must be a finite number.`
				);
			}
			if (
				effectiveBounds.unsatisfiable ||
				request.overrideValue < effectiveBounds.minAllowed ||
				request.overrideValue > effectiveBounds.maxAllowed
			) {
				throw new CuePolicyError(
					composed.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_WAIVER_INVALID',
					`overrideValue ${request.overrideValue} for ${composed.policyId} is outside allowed bounds (${effectiveBounds.minAllowed}..${effectiveBounds.maxAllowed}).`
				);
			}
		}

		// TTL validation.
		const now = this.now();
		const maxDuration = getMaxDurationForScope(composed, request.scope);
		const requiresTtl =
			request.scope === 'duration' ||
			(composed.tier === 3 && request.scope === 'subscription' && maxDuration !== null);

		// A managed limit on an approval for one job ends it at that limit when
		// the request does not name a shorter time.
		const durationMs =
			request.durationMs ??
			(requiresTtl && request.scope === 'subscription' ? (maxDuration ?? undefined) : undefined);

		let expiresAt: number | null = null;
		if (requiresTtl) {
			if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`Scope '${request.scope}' for ${composed.policyId} requires a positive durationMs TTL.`
				);
			}
			if (maxDuration !== null && durationMs > maxDuration) {
				throw new CuePolicyError(
					composed.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_WAIVER_INVALID',
					`Requested TTL (${durationMs}ms) exceeds maximum allowed (${maxDuration}ms) for ${composed.policyId} (${request.scope}).`
				);
			}
			expiresAt = now + durationMs;
		} else if (durationMs !== undefined) {
			if (!Number.isFinite(durationMs) || durationMs <= 0) {
				throw new CuePolicyError('CUE_WAIVER_INVALID', 'durationMs must be a positive number.');
			}
			if (maxDuration !== null && durationMs > maxDuration) {
				throw new CuePolicyError(
					composed.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_WAIVER_INVALID',
					`Requested TTL (${durationMs}ms) exceeds maximum allowed (${maxDuration}ms).`
				);
			}
			expiresAt = now + durationMs;
		}

		// An approval with no end date must name one exact job, or it would cover
		// every job of that name, whatever its trigger and access become.
		if (
			expiresAt === null &&
			request.scope === 'subscription' &&
			cuePolicyPinsAccessOnly(composed.policyId) &&
			!(isNonEmptyTarget(request.subscriptionHash) && isNonEmptyTarget(request.projectRoot))
		) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`An approval of ${composed.policyId} with no end date must be pinned to a saved subscription. Name the project folder and a subscription that is in its cue.yaml, or set a time limit.`
			);
		}

		// Reason validation: optional (defaults to transport label) unless the rule requires one.
		const trimmedReason = typeof request.reason === 'string' ? request.reason.trim() : '';
		const minReason = composed.minReasonLength ?? CUE_TIER3_MIN_REASON_LENGTH;
		if (composed.requireReason) {
			if (trimmedReason.length < minReason) {
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`Tier ${composed.tier} waiver for ${composed.policyId} requires a reason of at least ${minReason} characters.`
				);
			}
		}
		const effectiveReason = trimmedReason || `Granted via ${request.actorSurface}`;

		// Typed confirmation phrase verification, for rules that require it.
		let confirmPhraseVerified = false;
		if (composed.requireConfirmPhrase) {
			const target =
				request.targetLabel ??
				request.subscriptionName ??
				request.pipelineName ??
				request.projectRoot ??
				'cue';
			const expected = formatCueConfirmPhrase(composed, target);
			if (!expected || request.confirmPhrase !== expected) {
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`Tier 3 waiver requires exact confirmation phrase: "${expected ?? ''}".`,
					{ expectedConfirmPhrase: expected }
				);
			}
			confirmPhraseVerified = true;
		}

		// Anchor strength check (INV-CUE-POL-06): Tier 3 requires keyring, managed-host, or explicit --policy-key-file.
		const anchorInfo = await this.receipts.anchorInfo();
		if (composed.tier === 3 && !anchorInfo.allowsTier3) {
			throw new CuePolicyError(
				'CUE_ANCHOR_UNAVAILABLE',
				`Tier 3 waivers require OS keyring, managed-host attestation, or an explicit --policy-key-file (current anchor: '${anchorInfo.anchorKind}').`
			);
		}

		const waiverId = request.waiverId ?? randomUUID();
		const baseRecord: Omit<CueWaiverRecord, 'receiptId'> = {
			waiverId,
			policyId: composed.policyId,
			tier: composed.tier as 1 | 2 | 3,
			scope: request.scope,
			...(request.overrideValue !== undefined ? { overrideValue: request.overrideValue } : {}),
			...(request.projectRoot !== undefined ? { projectRoot: request.projectRoot } : {}),
			...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
			...(request.subscriptionName !== undefined
				? { subscriptionName: request.subscriptionName }
				: {}),
			...(request.pipelineName !== undefined ? { pipelineName: request.pipelineName } : {}),
			...(request.configHash !== undefined ? { configHash: request.configHash } : {}),
			...(request.subscriptionHash !== undefined
				? { subscriptionHash: request.subscriptionHash }
				: {}),
			...(request.bundleHash !== undefined ? { bundleHash: request.bundleHash } : {}),
			...(request.contentHash !== undefined ? { contentHash: request.contentHash } : {}),
			...(request.targetOrigin !== undefined ? { targetOrigin: request.targetOrigin } : {}),
			managedPolicyRevision: enterprise.policyRevision,
			actorSurface: request.actorSurface,
			...(request.actorId !== undefined ? { actorId: request.actorId } : {}),
			reason: effectiveReason,
			confirmPhraseVerified,
			anchorKind: anchorInfo.anchorKind,
			createdAt: now,
			expiresAt,
			remainingUses: request.scope === 'once' ? 1 : null,
			revokedAt: null,
		};

		const receiptId =
			'wr_' + sha256Hex(canonicalJson(['cue-policy-waiver-v1', baseRecord])).slice(0, 32);

		const record: CueWaiverRecord = {
			...baseRecord,
			receiptId,
		};

		return {
			record,
			composed,
			chokePoint: request.chokePoint ?? composed.chokePoints[0] ?? 'config-save',
		};
	}

	/**
	 * Validate a waiver request (enterprise ceiling, remote actor restriction,
	 * scope, TTL, override bounds, reason, Tier 3 confirm phrase, anchor strength)
	 * and build the deterministic `CueWaiverRecord` without persisting it yet.
	 * Used by CP5 `CueEscalationGate` before Phase 1 CAS.
	 */
	async prepareWaiver(request: CueGrantWaiverRequest): Promise<{
		record: CueWaiverRecord;
		composed: ComposedCuePolicyRule;
		chokePoint: CuePolicyChokePoint;
	}> {
		return this.validateAndPrepareWaiver(request);
	}

	/**
	 * Phase 2 helper for CP5 `CueEscalationGate`: persist a prepared waiver
	 * idempotently to `policy-receipts.sqlite` ONLY. Phase 3 then mirrors it
	 * into `cuePhysicalTable(db, 'cue_policy_waivers')` in the same SQLite
	 * transaction as `approving -> approved` and `cue_event_queue` insertion.
	 */
	async putWaiverLedgerOnly(record: CueWaiverRecord): Promise<CueWaiverRecord> {
		return this.receipts.putWaiver(record);
	}

	/**
	 * Read an authoritative waiver directly from `policy-receipts.sqlite`
	 * (used by CP5 `CueEscalationGate.reconcileInFlight()` during crash recovery).
	 */
	async getLedgerWaiver(waiverId: string): Promise<CueWaiverRecord | null> {
		return this.receipts.getWaiver(waiverId);
	}

	/**
	 * Append a hash-chained policy audit event to `policy-receipts.sqlite`.
	 */
	async appendPolicyAudit(input: {
		kind: CuePolicyAuditEventKind;
		policyId: string;
		tier: CuePolicyTier;
		chokePoint: CuePolicyChokePoint;
		actorSurface: CueActorSurface;
		waiverId?: string;
		escalationId?: string;
		runId?: string;
		sessionId?: string;
		subscriptionName?: string;
		managedPolicyRevision?: number | null;
		details?: Record<string, string | number | boolean | null>;
	}): Promise<CuePolicyAuditEvent> {
		const enterprise = this.getEnterpriseCeiling();
		return this.receipts.appendAudit({
			...input,
			managedPolicyRevision:
				input.managedPolicyRevision !== undefined
					? input.managedPolicyRevision
					: enterprise.policyRevision,
		});
	}

	/** Return the current resolved enterprise ceiling state. */
	getResolvedEnterpriseCeiling(): ResolvedCueEnterpriseCeiling {
		return this.getEnterpriseCeiling();
	}

	/** Grant a single verified waiver, writing the ledger receipt BEFORE returning. */
	async grantWaiver(request: CueGrantWaiverRequest): Promise<CueWaiverRecord> {
		const prepared = await this.validateAndPrepareWaiver(request);
		const stored = await this.waiverStore.putWaiver(prepared.record);
		await this.receipts.appendAudit({
			kind: 'waiver_granted',
			policyId: stored.policyId,
			tier: stored.tier,
			chokePoint: prepared.chokePoint,
			actorSurface: stored.actorSurface,
			waiverId: stored.waiverId,
			sessionId: stored.sessionId,
			subscriptionName: stored.subscriptionName,
			managedPolicyRevision: stored.managedPolicyRevision,
			details: {
				scope: stored.scope,
				expiresAt: stored.expiresAt,
				confirmPhraseVerified: stored.confirmPhraseVerified,
			},
		});
		return stored;
	}

	/**
	 * Atomically validate and grant a batch of waivers from a single Save/Bundle
	 * consent review. Pre-validates every item before persisting any waiver so
	 * an invalid or denied request never leaves partial grants behind.
	 */
	async batchGrantWaivers(requests: readonly CueGrantWaiverRequest[]): Promise<CueWaiverRecord[]> {
		if (requests.length === 0) return [];
		const preparedList = [];
		for (const req of requests) {
			preparedList.push(await this.validateAndPrepareWaiver(req));
		}

		const batchId = randomUUID();
		const granted: CueWaiverRecord[] = [];
		try {
			for (const item of preparedList) {
				const stored = await this.waiverStore.putWaiver(item.record);
				granted.push(stored);
				await this.receipts.appendAudit({
					kind: 'waiver_granted',
					policyId: stored.policyId,
					tier: stored.tier,
					chokePoint: item.chokePoint,
					actorSurface: stored.actorSurface,
					waiverId: stored.waiverId,
					sessionId: stored.sessionId,
					subscriptionName: stored.subscriptionName,
					managedPolicyRevision: stored.managedPolicyRevision,
					details: {
						batchId,
						scope: stored.scope,
						expiresAt: stored.expiresAt,
						confirmPhraseVerified: stored.confirmPhraseVerified,
					},
				});
			}
			return granted;
		} catch (err) {
			// Roll back every waiver already persisted in this batch so a failed write
			// leaves zero partial active waivers behind.
			for (let i = granted.length - 1; i >= 0; i--) {
				const written = granted[i];
				try {
					await this.waiverStore.casWaiver(written.waiverId, written, null);
				} catch {
					try {
						const current = await this.waiverStore.verifyWaiver(written.waiverId);
						if (current && current.revokedAt === null) {
							await this.waiverStore.casWaiver(written.waiverId, current, {
								...current,
								revokedAt: this.now(),
								revokedBy: 'system',
								revokeReason: `Batch grant ${batchId} rolled back after write failure`,
							});
						}
					} catch {
						/* best-effort rollback */
					}
				}
			}
			throw err;
		}
	}

	/** Revoke a single waiver by ID (safe on both Desktop/CLI and remote web-desktop). */
	async revokeWaiver(
		waiverId: string,
		options: CueRevokeWaiverOptions
	): Promise<CueWaiverRecord | null> {
		const existing = await this.waiverStore.verifyWaiver(waiverId);
		if (!existing) return null;
		if (existing.revokedAt !== null) return existing;

		const enterprise = this.getEnterpriseCeiling();
		const next: CueWaiverRecord = {
			...existing,
			revokedAt: this.now(),
			revokedBy: options.actorId ?? options.actorSurface,
			revokeReason: options.reason?.trim() || `Revoked via ${options.actorSurface}`,
		};
		const updated = await this.waiverStore.casWaiver(waiverId, existing, next);
		if (!updated) return null;

		await this.receipts.appendAudit({
			kind: 'waiver_revoked',
			policyId: updated.policyId,
			tier: updated.tier,
			chokePoint: 'config-save',
			actorSurface: options.actorSurface,
			waiverId: updated.waiverId,
			sessionId: updated.sessionId,
			subscriptionName: updated.subscriptionName,
			managedPolicyRevision: enterprise.policyRevision,
			details: {
				revokedBy: updated.revokedBy ?? null,
			},
		});
		return updated;
	}

	/** Revoke all active waivers (optionally filtered by projectRoot or tier). Desktop/CLI only. */
	async revokeAllWaivers(options: CueRevokeAllWaiversOptions): Promise<CueWaiverRecord[]> {
		if (options.actorSurface === 'web-desktop') {
			throw new CuePolicyError(
				'CUE_REMOTE_ACTOR_FORBIDDEN',
				'Revoking all waivers is restricted to Desktop and local maestro-cli.'
			);
		}
		const active = await this.waiverStore.listWaivers({
			activeOnly: true,
			projectRoot: options.projectRoot,
			tier: options.tier,
			now: this.now(),
		});
		const revoked: CueWaiverRecord[] = [];
		for (const waiver of active) {
			const updated = await this.revokeWaiver(waiver.waiverId, options);
			if (updated) revoked.push(updated);
		}
		return revoked;
	}

	/** List verified waivers from `policy-receipts.sqlite` cross-checked against `cue.db`. */
	async listWaivers(filter: CueWaiverListFilter = {}): Promise<CueWaiverRecord[]> {
		return this.waiverStore.listWaivers({
			...filter,
			now: filter.now ?? this.now(),
		});
	}

	/** Query hash-chained audit events in reverse chronological order. */
	async listAudit(options: CueAuditQueryOptions = {}): Promise<CueAuditQueryResult> {
		const targetLimit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 100)));
		const events: CuePolicyAuditEvent[] = [];
		let cursor = options.cursor;
		let nextCursor: string | null = null;

		while (events.length < targetLimit) {
			const page = await this.receipts.listByPrefix(CUE_POLICY_AUDIT_KEY_PREFIX, {
				limit: Math.min(250, targetLimit - events.length + 32),
				cursor,
				reverse: true,
			});
			if (page.items.length === 0) {
				nextCursor = null;
				break;
			}

			let exhaustedPage = true;
			for (let i = 0; i < page.items.length; i++) {
				const item = page.items[i];
				const event = JSON.parse(item.value) as CuePolicyAuditEvent;
				if (options.since !== undefined && event.timestamp < options.since) {
					// Audit keys are monotonically ordered by sequence/time; stop scanning older entries.
					return { events, nextCursor: null };
				}
				if (options.policyId !== undefined && event.policyId !== options.policyId) continue;
				if (options.kind !== undefined && event.kind !== options.kind) continue;
				events.push(event);
				if (events.length >= targetLimit) {
					const hasMoreInPage = i + 1 < page.items.length;
					nextCursor = hasMoreInPage || page.nextCursor !== null ? item.key : null;
					exhaustedPage = false;
					break;
				}
			}

			if (!exhaustedPage) break;
			if (!page.nextCursor) {
				nextCursor = null;
				break;
			}
			cursor = page.nextCursor;
		}

		return { events, nextCursor };
	}

	/** Alias for `listAudit` matching IPC `cuePolicy:queryAudit`. */
	queryAudit(options?: CueAuditQueryOptions): Promise<CueAuditQueryResult> {
		return this.listAudit(options);
	}

	/**
	 * Resolve the effective SusFactor fail mode (`'closed' | 'escalate' | 'open'`)
	 * for the active preset, optional per-config `settings.susfactor_fail_mode`,
	 * and any active enterprise ceiling. The mode covers a connected SusFactor that
	 * gives no verdict; one that is not connected never holds an event unless
	 * `required` is true (see `isSusFactorUnconnected` in `cue-susfactor.ts`).
	 */
	resolveSusFactorFailMode(requested?: CueSusFactorFailMode): {
		failMode: CueSusFactorFailMode;
		required: boolean;
	} {
		const presetState = this.getPreset();
		const enterprise = this.getEnterpriseCeiling();
		const defaultMode = this.headless
			? presetState.config.susfactor_fail_mode_headless
			: presetState.config.susfactor_fail_mode_desktop;
		const failMode = effectiveSusFactorFailMode(requested ?? defaultMode, enterprise.ceiling);
		return {
			failMode,
			required: enterprise.ceiling?.requireSusFactorFailClosed === true,
		};
	}

	/**
	 * Resolve the effective external-trigger permission mode default and managed
	 * ceiling for `cue-spawn-builder.ts`.
	 */
	resolveExternalPermissionDefaults(): {
		defaultMode: CuePermissionMode;
		maxExternalMode: CuePermissionMode;
		preset: CueBoundaryPreset;
	} {
		const presetState = this.getPreset();
		const enterprise = this.getEnterpriseCeiling();
		const presetDefault = presetState.config.external_trigger_permission_mode;
		const clampedDefault = clampPermissionModeToCeiling(presetDefault, enterprise.ceiling);
		const maxExternalMode = enterprise.ceiling?.maxExternalPermissionMode ?? 'full';
		return {
			defaultMode: clampedDefault.effectiveMode,
			maxExternalMode,
			preset: presetState.preset,
		};
	}

	/**
	 * Verify and atomically consume an active, unrevoked `cue.risk.susfactor-bypass`
	 * waiver bound to the exact `(sessionId, subscriptionName, contentHash)` (and
	 * optional `waiverId`). Used at SusFactor admission time so revoking a waiver or
	 * invoking "Revert All Safety Overrides" immediately restores protection instead
	 * of trusting a permanent `cue_susfactor_blocks.allowed` flag.
	 */
	async verifyAndConsumeSusFactorWaiver(input: {
		sessionId: string;
		subscriptionName: string;
		contentHash: string;
		waiverId?: string;
	}): Promise<{
		allowed: boolean;
		waiverId?: string;
		receiptId?: string;
		policyReceiptId?: string;
	}> {
		if (
			!isNonEmptyTarget(input.sessionId) ||
			!isNonEmptyTarget(input.subscriptionName) ||
			!isNonEmptyTarget(input.contentHash)
		) {
			return { allowed: false };
		}

		const now = this.now();
		const enterprise = this.getEnterpriseCeiling();
		const baseRule = getCuePolicyRule('cue.risk.susfactor-bypass');
		if (!baseRule) return { allowed: false };
		const composed = composeCuePolicyCeiling(baseRule, enterprise.ceiling);
		if (!composed.overridable) {
			return { allowed: false };
		}

		let candidates: CueWaiverRecord[];
		if (isNonEmptyTarget(input.waiverId)) {
			const exact = await this.waiverStore.verifyWaiver(input.waiverId);
			candidates = exact ? [exact] : [];
		} else {
			candidates = await this.waiverStore.listWaivers({
				policyId: 'cue.risk.susfactor-bypass',
				subscriptionName: input.subscriptionName,
				activeOnly: true,
				now,
			});
		}

		for (const waiver of candidates) {
			if (
				waiver.sessionId !== input.sessionId ||
				waiver.subscriptionName !== input.subscriptionName ||
				waiver.contentHash !== input.contentHash
			) {
				continue;
			}
			const check = checkWaiverAgainstContext(waiver, {
				policyId: 'cue.risk.susfactor-bypass',
				sessionId: input.sessionId,
				subscriptionName: input.subscriptionName,
				contentHash: input.contentHash,
				managedPolicyRevision: enterprise.policyRevision,
				now,
			});
			if (check.matched) {
				let effective = check.waiver;
				if (effective.remainingUses !== null) {
					try {
						effective = await this.waiverStore.consumeOnce(effective);
					} catch (err) {
						if (
							err instanceof CuePolicyError &&
							(err.code === 'CUE_ESCALATION_CONFLICT' || err.code === 'CUE_WAIVER_INVALID')
						) {
							continue;
						}
						throw err;
					}
					await this.receipts.appendAudit({
						kind: 'waiver_consumed',
						policyId: 'cue.risk.susfactor-bypass',
						tier: composed.tier,
						chokePoint: 'trigger-admit',
						actorSurface: 'system',
						waiverId: effective.waiverId,
						sessionId: input.sessionId,
						subscriptionName: input.subscriptionName,
						managedPolicyRevision: enterprise.policyRevision,
						details: {
							scope: effective.scope,
							remainingUses: effective.remainingUses,
							contentHash: input.contentHash,
						},
					});
				}
				return {
					allowed: true,
					waiverId: effective.waiverId,
					receiptId: effective.receiptId,
					policyReceiptId: effective.receiptId,
				};
			}
			if (check.driftReason && check.waiver) {
				await this.recordDriftOnce(
					check.waiver,
					check.driftReason,
					'trigger-admit',
					'system',
					enterprise.policyRevision,
					input.contentHash
				);
			}
		}

		return { allowed: false };
	}

	/**
	 * Approve a quarantined SusFactor block scoped to `(subscriptionId, contentHash)`.
	 *
	 * Backed by a `'once'` `cue.risk.susfactor-bypass` waiver receipt in
	 * `policy-receipts.sqlite` + a `'susfactor_allowed'` audit entry, stamped onto
	 * `cue_susfactor_blocks.policy_receipt_id`. Optionally re-dispatches the stored
	 * event when `dispatch: true` and a live dispatcher is configured.
	 */
	async allowSusFactorBlock(
		request: CueSusFactorAllowBlockRequest
	): Promise<CueSusFactorBlockActionResult> {
		if (request.actorSurface === 'web-desktop') {
			throw new CuePolicyError(
				'CUE_REMOTE_ACTOR_FORBIDDEN',
				'Allowing a quarantined SusFactor block is restricted to Desktop and local maestro-cli.'
			);
		}

		const existing = getDbSusFactorBlock(request.subscriptionId, request.contentHash);
		if (!existing) {
			return { ok: false, error: 'Quarantined SusFactor block was not found.' };
		}

		const dispatcher = request.dispatchBlockedEvent ?? this.dispatchBlockedEvent;
		if (request.dispatch && !dispatcher) {
			return {
				ok: false,
				dispatched: false,
				error:
					'Cannot dispatch quarantined SusFactor event: no live event dispatcher is installed.',
			};
		}

		const waiver = await this.grantWaiver({
			policyId: 'cue.risk.susfactor-bypass',
			scope: 'once',
			actorSurface: request.actorSurface,
			actorId: request.actorId,
			sessionId: existing.sessionId,
			subscriptionName: existing.subscriptionName,
			contentHash: existing.contentHash,
			reason: request.reason,
			chokePoint: 'trigger-admit',
		});

		const updated = allowDbSusFactorBlock(request.subscriptionId, request.contentHash, {
			policyReceiptId: waiver.receiptId,
			allowedBy: request.actorId ?? request.actorSurface,
			allowedReason: waiver.reason,
		});
		if (!updated) {
			return {
				ok: false,
				policyReceiptId: waiver.receiptId,
				waiverId: waiver.waiverId,
				dispatched: false,
				error: 'Failed to update quarantined SusFactor block record.',
			};
		}

		const enterprise = this.getEnterpriseCeiling();
		let dispatched = false;
		let dispatchError: string | undefined;
		if (request.dispatch && dispatcher) {
			try {
				dispatched = Boolean(await dispatcher(updated, this));
				if (!dispatched) {
					dispatchError = 'SusFactor event could not be dispatched by the live Cue engine.';
				}
			} catch (err) {
				dispatched = false;
				dispatchError =
					err instanceof Error ? err.message : 'SusFactor event dispatch failed unexpectedly.';
			}
		}

		await this.receipts.appendAudit({
			kind: 'susfactor_allowed',
			policyId: 'cue.risk.susfactor-bypass',
			tier: 2,
			chokePoint: 'trigger-admit',
			actorSurface: request.actorSurface,
			waiverId: waiver.waiverId,
			sessionId: updated.sessionId,
			subscriptionName: updated.subscriptionName,
			managedPolicyRevision: enterprise.policyRevision,
			details: {
				subscriptionId: updated.subscriptionId,
				contentHash: updated.contentHash,
				dispatched,
				...(dispatchError ? { dispatchError: dispatchError.slice(0, 256) } : {}),
				reason: waiver.reason,
			},
		});

		if (request.dispatch && !dispatched) {
			return {
				ok: false,
				block: updated,
				policyReceiptId: waiver.receiptId,
				waiverId: waiver.waiverId,
				dispatched: false,
				error: dispatchError ?? 'SusFactor event dispatch failed.',
			};
		}

		return {
			ok: true,
			block: updated,
			policyReceiptId: waiver.receiptId,
			waiverId: waiver.waiverId,
			dispatched,
		};
	}

	/**
	 * Permanently dismiss a quarantined SusFactor block scoped to
	 * `(subscriptionId, contentHash)` without dispatching it, recording a
	 * `'susfactor_dismissed'` audit receipt.
	 */
	async dismissSusFactorBlock(
		request: CueSusFactorDismissBlockRequest
	): Promise<CueSusFactorBlockActionResult> {
		if (request.actorSurface === 'web-desktop') {
			throw new CuePolicyError(
				'CUE_REMOTE_ACTOR_FORBIDDEN',
				'Dismissing a quarantined SusFactor block is restricted to Desktop and local maestro-cli.'
			);
		}

		const existing = getDbSusFactorBlock(request.subscriptionId, request.contentHash);
		if (!existing) {
			return { ok: false };
		}

		const enterprise = this.getEnterpriseCeiling();
		const audit = await this.receipts.appendAudit({
			kind: 'susfactor_dismissed',
			policyId: 'cue.risk.susfactor-bypass',
			tier: 2,
			chokePoint: 'trigger-admit',
			actorSurface: request.actorSurface,
			sessionId: existing.sessionId,
			subscriptionName: existing.subscriptionName,
			managedPolicyRevision: enterprise.policyRevision,
			details: {
				subscriptionId: existing.subscriptionId,
				contentHash: existing.contentHash,
				reason: request.reason?.trim() || `Dismissed via ${request.actorSurface}`,
			},
		});

		const updated = dismissDbSusFactorBlock(request.subscriptionId, request.contentHash, {
			policyReceiptId: audit.receiptId,
			dismissedBy: request.actorId ?? request.actorSurface,
		});

		return {
			ok: Boolean(updated),
			...(updated ? { block: updated } : {}),
			policyReceiptId: audit.receiptId,
		};
	}
}

export { CUE_PERMISSION_MODES };
