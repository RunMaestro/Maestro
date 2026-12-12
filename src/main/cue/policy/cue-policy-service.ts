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
} from '../../../shared/cue/policy-contracts';
import {
	CUE_CHAIN_RUNS_BOUNDS,
	CUE_GLOBAL_CONCURRENCY_BOUNDS,
	CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS,
	CUE_TIER3_MIN_REASON_LENGTH,
	DEFAULT_CUE_BOUNDARY_PRESET,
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
import { CueWaiverStore, type CueWaiverListFilter } from './cue-waiver-store';

const EXTERNAL_TRIGGER_PREFIXES = ['github.', 'webhook.', 'plugin.'] as const;
const SUB_NAME_SAFE_REGEX = /^[^:\r\n\u0000-\u001f\u007f]{1,128}$/;
const BROAD_WATCH_GLOBS = new Set(['*', '**', '**/*', './*', './**', './**/*']);
const DEFAULT_SELF_EDIT_COOLDOWN_MS = 3_000;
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
	runId?: string;
}

export interface CueGrantWaiverRequest {
	policyId: string;
	scope: CueWaiverScope;
	actorSurface: CueActorSurface;
	actorId?: string;
	/** Optional for Tier 1/2 (defaults to transport label); required (`>= 8` chars) for Tier 3. */
	reason?: string;
	/** Exact confirmation phrase required for Tier 3 rules. */
	confirmPhrase?: string;
	/** Target identifier used to compute `expectedConfirmPhrase` (falls back to `subscriptionName`, `pipelineName`, `projectRoot`, or `'cue'`). */
	targetLabel?: string;
	/** TTL in milliseconds for `'duration'` scope (and mandatory for Tier 3 `'subscription'` scope). */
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

function isExternalTriggerEvent(event: string): boolean {
	return EXTERNAL_TRIGGER_PREFIXES.some((prefix) => event.startsWith(prefix));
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

function quoteCliArg(value: string): string {
	if (/^[A-Za-z0-9._:/@-]+$/.test(value)) return value;
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function pickDefaultScope(
	composed: ComposedCuePolicyRule,
	context: { subscriptionName?: string; projectRoot?: string }
): CueWaiverScope | null {
	if (!composed.overridable || composed.allowedScopes.length === 0) return null;
	if (composed.tier === 3) {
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
	}
): string | undefined {
	if (!composed.overridable || composed.tier === 0) return undefined;
	const scope = pickDefaultScope(composed, context);
	if (!scope) return undefined;

	const parts = ['maestro-cli cue policy waive', composed.policyId, '--scope', scope];
	const maxDur = getMaxDurationForScope(composed, scope);
	if (maxDur !== null) {
		parts.push('--ttl', formatDurationFlag(maxDur));
	}
	if (context.subscriptionName) {
		parts.push('--subscription', quoteCliArg(context.subscriptionName));
	} else if (context.projectRoot && scope === 'project') {
		parts.push('--project', quoteCliArg(context.projectRoot));
	}
	if (composed.requireReason) {
		parts.push('--reason', '"Explain why this override is safe"');
	}
	if (composed.requireConfirmPhrase && context.expectedConfirmPhrase) {
		parts.push('--confirm-phrase', quoteCliArg(context.expectedConfirmPhrase));
	}
	return parts.join(' ');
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
		const subSessionIds = new Map<string, string>();
		const configSubHashes: Array<{ name: string; hash: string }> = [];
		for (const sub of parsedConfig.subscriptions) {
			const hash = computeSubscriptionHash(sub, hashOpts);
			configSubHashes.push({ name: sub.name, hash });
			if (sub.name) {
				subHashes.set(sub.name, hash);
				if (isNonEmptyTarget(sub.agent_id)) {
					subSessionIds.set(sub.name, sub.agent_id);
				}
			}
		}
		const configHash = computeConfigHashFromSubscriptionHashes(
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
			const subHash = candidate.subscriptionName
				? subHashes.get(candidate.subscriptionName)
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

		// ---------------------------------------------------------------------
		// Settings-level checks (Tier 1 / Tier 2 / Tier 3)
		// ---------------------------------------------------------------------
		const maxConcurrent =
			typeof settings.max_concurrent === 'number' ? settings.max_concurrent : undefined;
		if (maxConcurrent !== undefined) {
			const rule = composeRule('cue.guard.max-concurrent');
			const minAllowed = rule.bounds?.minAllowed ?? 1;
			const maxAllowed = rule.bounds?.maxAllowed ?? 16;
			if (rule.boundsUnsatisfiable || maxConcurrent < minAllowed || maxConcurrent > maxAllowed) {
				await evaluateCandidate({
					policyId: 'cue.guard.max-concurrent',
					severity: 'block',
					code: rule.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_POLICY_BLOCKED',
					message: rule.boundsUnsatisfiable
						? `settings.max_concurrent (${maxConcurrent}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
						: `settings.max_concurrent (${maxConcurrent}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
					currentValue: maxConcurrent,
					limitValue: maxAllowed,
					line: lineIndex.settingsLines.get('max_concurrent'),
					...(rule.boundsUnsatisfiable
						? {}
						: {
								safeFix: {
									label: `Set max_concurrent to ${Math.max(minAllowed, Math.min(presetConfig.max_concurrent, maxAllowed))}`,
									patch: {
										settings: {
											max_concurrent: Math.max(
												minAllowed,
												Math.min(presetConfig.max_concurrent, maxAllowed)
											),
										},
									},
								},
							}),
					blastRadius: {
						summary: `Allows up to ${maxConcurrent} concurrent Cue runs per agent.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
						estimatedMaxParallelRuns: maxConcurrent,
					},
					remediationSummary: rule.boundsUnsatisfiable
						? 'Contradictory managed policy bounds forbid all values for settings.max_concurrent.'
						: `Keep settings.max_concurrent within ${minAllowed}..${maxAllowed}.`,
					forceUnoverridable: true,
				});
			} else if (maxConcurrent > presetConfig.max_concurrent) {
				const isSoftOnly =
					presetConfig.max_concurrent_soft_warn !== undefined &&
					maxConcurrent <= presetConfig.max_concurrent_soft_warn;
				await evaluateCandidate({
					policyId: 'cue.guard.max-concurrent',
					severity: isSoftOnly ? 'warn' : 'escalate',
					message: `settings.max_concurrent (${maxConcurrent}) exceeds ${presetState.preset} preset default (${presetConfig.max_concurrent}).`,
					currentValue: maxConcurrent,
					limitValue: presetConfig.max_concurrent,
					line: lineIndex.settingsLines.get('max_concurrent'),
					safeFix: {
						label: `Use preset default (${presetConfig.max_concurrent})`,
						patch: { settings: { max_concurrent: presetConfig.max_concurrent } },
					},
					blastRadius: {
						summary: `Allows up to ${maxConcurrent} parallel runs per session.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
						estimatedMaxParallelRuns: maxConcurrent,
					},
					remediationSummary: `Lower settings.max_concurrent to ${presetConfig.max_concurrent} or grant a Tier 1 waiver.`,
				});
			}
		}

		const maxGlobalConcurrent =
			typeof settings.max_global_concurrent === 'number'
				? settings.max_global_concurrent
				: undefined;
		if (maxGlobalConcurrent !== undefined) {
			if (
				maxGlobalConcurrent < CUE_GLOBAL_CONCURRENCY_BOUNDS.minAllowed ||
				maxGlobalConcurrent > CUE_GLOBAL_CONCURRENCY_BOUNDS.maxAllowed
			) {
				await evaluateCandidate({
					policyId: 'cue.guard.max-concurrent',
					severity: 'block',
					message: `settings.max_global_concurrent (${maxGlobalConcurrent}) is outside allowed bounds (${CUE_GLOBAL_CONCURRENCY_BOUNDS.minAllowed}..${CUE_GLOBAL_CONCURRENCY_BOUNDS.maxAllowed}).`,
					currentValue: maxGlobalConcurrent,
					limitValue: CUE_GLOBAL_CONCURRENCY_BOUNDS.maxAllowed,
					line: lineIndex.settingsLines.get('max_global_concurrent'),
					safeFix: {
						label: `Set max_global_concurrent to ${presetConfig.max_global_concurrent}`,
						patch: { settings: { max_global_concurrent: presetConfig.max_global_concurrent } },
					},
					blastRadius: {
						summary: `Allows up to ${maxGlobalConcurrent} concurrent Cue runs globally.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
						estimatedMaxParallelRuns: maxGlobalConcurrent,
					},
					remediationSummary: `Keep settings.max_global_concurrent within 1..${CUE_GLOBAL_CONCURRENCY_BOUNDS.maxAllowed}.`,
					forceUnoverridable: true,
				});
			} else if (maxGlobalConcurrent > presetConfig.max_global_concurrent) {
				await evaluateCandidate({
					policyId: 'cue.guard.max-concurrent',
					severity: 'escalate',
					message: `settings.max_global_concurrent (${maxGlobalConcurrent}) exceeds ${presetState.preset} preset default (${presetConfig.max_global_concurrent}).`,
					currentValue: maxGlobalConcurrent,
					limitValue: presetConfig.max_global_concurrent,
					line: lineIndex.settingsLines.get('max_global_concurrent'),
					safeFix: {
						label: `Set max_global_concurrent to ${presetConfig.max_global_concurrent}`,
						patch: { settings: { max_global_concurrent: presetConfig.max_global_concurrent } },
					},
					blastRadius: {
						summary: `Allows up to ${maxGlobalConcurrent} concurrent runs across all agents.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
						estimatedMaxParallelRuns: maxGlobalConcurrent,
					},
					remediationSummary: `Lower settings.max_global_concurrent to ${presetConfig.max_global_concurrent} or grant a Tier 1 waiver.`,
				});
			}
		}

		const queueSize = typeof settings.queue_size === 'number' ? settings.queue_size : undefined;
		if (queueSize !== undefined) {
			const rule = composeRule('cue.guard.queue-size');
			const minAllowed = rule.bounds?.minAllowed ?? 0;
			const maxAllowed = rule.bounds?.maxAllowed ?? 5_000;
			if (rule.boundsUnsatisfiable || queueSize < minAllowed || queueSize > maxAllowed) {
				await evaluateCandidate({
					policyId: 'cue.guard.queue-size',
					severity: 'block',
					code: rule.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_POLICY_BLOCKED',
					message: rule.boundsUnsatisfiable
						? `settings.queue_size (${queueSize}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
						: `settings.queue_size (${queueSize}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
					currentValue: queueSize,
					limitValue: maxAllowed,
					line: lineIndex.settingsLines.get('queue_size'),
					...(rule.boundsUnsatisfiable
						? {}
						: {
								safeFix: {
									label: 'Reset queue_size to 512',
									patch: { settings: { queue_size: 512 } },
								},
							}),
					blastRadius: {
						summary: `Persisted queue size ${queueSize}.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: rule.boundsUnsatisfiable
						? 'Contradictory managed policy bounds forbid all values for settings.queue_size.'
						: `Keep settings.queue_size between ${minAllowed} and ${maxAllowed}.`,
					forceUnoverridable: true,
				});
			} else if (queueSize === 0 || queueSize > 1_000) {
				await evaluateCandidate({
					policyId: 'cue.guard.queue-size',
					severity: 'warn',
					message:
						queueSize === 0
							? 'settings.queue_size is 0; incoming events while busy will be dropped immediately.'
							: `settings.queue_size (${queueSize}) exceeds recommended soft limit (1000).`,
					currentValue: queueSize,
					limitValue: 1_000,
					line: lineIndex.settingsLines.get('queue_size'),
					safeFix: {
						label: 'Set queue_size to 512',
						patch: { settings: { queue_size: 512 } },
					},
					blastRadius: {
						summary: `Queue buffer set to ${queueSize} entries.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary:
						'Use settings.queue_size between 1 and 1000 or waive cue.guard.queue-size.',
				});
			}
		}

		const maxChainDepth =
			typeof settings.max_chain_depth === 'number' ? settings.max_chain_depth : undefined;
		if (maxChainDepth !== undefined) {
			const rule = composeRule('cue.guard.chain-depth');
			const minAllowed = rule.bounds?.minAllowed ?? 1;
			const maxAllowed = rule.bounds?.maxAllowed ?? 15;
			if (rule.boundsUnsatisfiable || maxChainDepth < minAllowed || maxChainDepth > maxAllowed) {
				await evaluateCandidate({
					policyId: 'cue.guard.chain-depth',
					severity: 'block',
					code: rule.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_POLICY_BLOCKED',
					message: rule.boundsUnsatisfiable
						? `settings.max_chain_depth (${maxChainDepth}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
						: `settings.max_chain_depth (${maxChainDepth}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
					currentValue: maxChainDepth,
					limitValue: maxAllowed,
					line: lineIndex.settingsLines.get('max_chain_depth'),
					...(rule.boundsUnsatisfiable
						? {}
						: {
								safeFix: {
									label: `Set max_chain_depth to ${presetConfig.max_chain_depth}`,
									patch: { settings: { max_chain_depth: presetConfig.max_chain_depth } },
								},
							}),
					blastRadius: {
						summary: `Allows chain depth up to ${maxChainDepth} hops.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: rule.boundsUnsatisfiable
						? 'Contradictory managed policy bounds forbid all values for settings.max_chain_depth.'
						: `Keep settings.max_chain_depth between ${minAllowed} and ${maxAllowed}.`,
					forceUnoverridable: true,
				});
			} else if (maxChainDepth > presetConfig.max_chain_depth) {
				await evaluateCandidate({
					policyId: 'cue.guard.chain-depth',
					severity: 'escalate',
					message: `settings.max_chain_depth (${maxChainDepth}) exceeds ${presetState.preset} preset default (${presetConfig.max_chain_depth}).`,
					currentValue: maxChainDepth,
					limitValue: presetConfig.max_chain_depth,
					line: lineIndex.settingsLines.get('max_chain_depth'),
					safeFix: {
						label: `Set max_chain_depth to ${presetConfig.max_chain_depth}`,
						patch: { settings: { max_chain_depth: presetConfig.max_chain_depth } },
					},
					blastRadius: {
						summary: `Allows chain depth up to ${maxChainDepth} hops.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: `Lower settings.max_chain_depth to ${presetConfig.max_chain_depth} or grant a Tier 1 waiver.`,
				});
			} else if (maxChainDepth > 4) {
				await evaluateCandidate({
					policyId: 'cue.guard.chain-depth',
					severity: 'warn',
					message: `settings.max_chain_depth (${maxChainDepth}) exceeds soft recommendation (4).`,
					currentValue: maxChainDepth,
					limitValue: 4,
					line: lineIndex.settingsLines.get('max_chain_depth'),
					blastRadius: {
						summary: `Allows chain depth up to ${maxChainDepth} hops.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: 'Keep max_chain_depth <= 4 for low amplification risk.',
				});
			}
		}

		const maxChainRuns =
			typeof settings.max_chain_runs === 'number' ? settings.max_chain_runs : undefined;
		if (maxChainRuns !== undefined) {
			if (
				maxChainRuns < CUE_CHAIN_RUNS_BOUNDS.minAllowed ||
				maxChainRuns > CUE_CHAIN_RUNS_BOUNDS.maxAllowed
			) {
				await evaluateCandidate({
					policyId: 'cue.risk.high-fanout-amplification',
					severity: 'block',
					message: `settings.max_chain_runs (${maxChainRuns}) is outside allowed bounds (1..${CUE_CHAIN_RUNS_BOUNDS.maxAllowed}).`,
					currentValue: maxChainRuns,
					limitValue: CUE_CHAIN_RUNS_BOUNDS.maxAllowed,
					line: lineIndex.settingsLines.get('max_chain_runs'),
					safeFix: {
						label: `Set max_chain_runs to ${presetConfig.max_chain_runs}`,
						patch: { settings: { max_chain_runs: presetConfig.max_chain_runs } },
					},
					blastRadius: {
						summary: `Allows up to ${maxChainRuns} total runs per trigger chain tree.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
						estimatedMaxChainRuns: maxChainRuns,
					},
					remediationSummary: `Keep settings.max_chain_runs between 1 and ${CUE_CHAIN_RUNS_BOUNDS.maxAllowed}.`,
					forceUnoverridable: true,
				});
			} else if (maxChainRuns > presetConfig.max_chain_runs) {
				await evaluateCandidate({
					policyId: 'cue.risk.high-fanout-amplification',
					severity: 'escalate',
					message: `settings.max_chain_runs (${maxChainRuns}) exceeds ${presetState.preset} preset limit (${presetConfig.max_chain_runs}).`,
					currentValue: maxChainRuns,
					limitValue: presetConfig.max_chain_runs,
					line: lineIndex.settingsLines.get('max_chain_runs'),
					safeFix: {
						label: `Set max_chain_runs to ${presetConfig.max_chain_runs}`,
						patch: { settings: { max_chain_runs: presetConfig.max_chain_runs } },
					},
					blastRadius: {
						summary: `Allows up to ${maxChainRuns} total runs per chain tree.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
						estimatedMaxChainRuns: maxChainRuns,
					},
					remediationSummary: `Lower settings.max_chain_runs to ${presetConfig.max_chain_runs} or grant a Tier 2 waiver.`,
				});
			}
		}

		const timeoutMinutes =
			typeof settings.timeout_minutes === 'number' ? settings.timeout_minutes : undefined;
		if (timeoutMinutes !== undefined) {
			const rule = composeRule('cue.guard.timeout-minutes');
			const minAllowed = rule.bounds?.minAllowed ?? 1;
			const maxAllowed = rule.bounds?.maxAllowed ?? 480;
			if (rule.boundsUnsatisfiable || timeoutMinutes < minAllowed || timeoutMinutes > maxAllowed) {
				await evaluateCandidate({
					policyId: 'cue.guard.timeout-minutes',
					severity: 'block',
					code: rule.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_POLICY_BLOCKED',
					message: rule.boundsUnsatisfiable
						? `settings.timeout_minutes (${timeoutMinutes}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
						: `settings.timeout_minutes (${timeoutMinutes}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
					currentValue: timeoutMinutes,
					limitValue: maxAllowed,
					line: lineIndex.settingsLines.get('timeout_minutes'),
					...(rule.boundsUnsatisfiable
						? {}
						: {
								safeFix: {
									label: 'Set timeout_minutes to 30',
									patch: { settings: { timeout_minutes: 30 } },
								},
							}),
					blastRadius: {
						summary: `Per-run timeout set to ${timeoutMinutes} minutes.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary: rule.boundsUnsatisfiable
						? 'Contradictory managed policy bounds forbid all values for settings.timeout_minutes.'
						: `Keep settings.timeout_minutes between ${minAllowed} and ${maxAllowed}.`,
					forceUnoverridable: true,
				});
			} else if (timeoutMinutes > 120) {
				await evaluateCandidate({
					policyId: 'cue.guard.timeout-minutes',
					severity: 'warn',
					message: `settings.timeout_minutes (${timeoutMinutes}m) exceeds recommended 120m soft limit.`,
					currentValue: timeoutMinutes,
					limitValue: 120,
					line: lineIndex.settingsLines.get('timeout_minutes'),
					safeFix: {
						label: 'Set timeout_minutes to 120',
						patch: { settings: { timeout_minutes: 120 } },
					},
					blastRadius: {
						summary: `Runs may hold concurrency slots up to ${timeoutMinutes} minutes.`,
						affectedAgents: [],
						affectedSubscriptions: allSubNames,
					},
					remediationSummary:
						'Keep settings.timeout_minutes <= 120 or waive cue.guard.timeout-minutes.',
				});
			}
		}

		// Rate, budget, and SusFactor settings checks.
		const rateOrBudgetRaised =
			(typeof settings.max_runs_per_hour === 'number' &&
				settings.max_runs_per_hour > presetConfig.max_runs_per_hour) ||
			settings.max_cost_usd_per_day === null ||
			(typeof settings.max_cost_usd_per_day === 'number' &&
				settings.max_cost_usd_per_day > presetConfig.max_cost_usd_per_day) ||
			(typeof settings.max_tokens_per_day === 'number' &&
				settings.max_tokens_per_day > presetConfig.max_tokens_per_day);

		if (
			typeof settings.max_runs_per_hour === 'number' &&
			settings.max_runs_per_hour > presetConfig.max_runs_per_hour
		) {
			await evaluateCandidate({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				severity: 'escalate',
				message: `settings.max_runs_per_hour (${settings.max_runs_per_hour}) exceeds ${presetState.preset} preset cap (${presetConfig.max_runs_per_hour}).`,
				currentValue: settings.max_runs_per_hour,
				limitValue: presetConfig.max_runs_per_hour,
				line: lineIndex.settingsLines.get('max_runs_per_hour'),
				safeFix: {
					label: `Set max_runs_per_hour to ${presetConfig.max_runs_per_hour}`,
					patch: { settings: { max_runs_per_hour: presetConfig.max_runs_per_hour } },
				},
				blastRadius: {
					summary: `Permits up to ${settings.max_runs_per_hour} runs per hour.`,
					affectedAgents: [],
					affectedSubscriptions: allSubNames,
				},
				remediationSummary: `Keep max_runs_per_hour <= ${presetConfig.max_runs_per_hour} or grant a Tier 2 waiver.`,
			});
		}

		if (
			settings.max_cost_usd_per_day === null ||
			(typeof settings.max_cost_usd_per_day === 'number' &&
				settings.max_cost_usd_per_day > presetConfig.max_cost_usd_per_day)
		) {
			await evaluateCandidate({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				severity: 'escalate',
				message:
					settings.max_cost_usd_per_day === null
						? 'settings.max_cost_usd_per_day is null (unlimited daily USD spend).'
						: `settings.max_cost_usd_per_day ($${settings.max_cost_usd_per_day}) exceeds ${presetState.preset} preset cap ($${presetConfig.max_cost_usd_per_day}).`,
				currentValue: settings.max_cost_usd_per_day,
				limitValue: presetConfig.max_cost_usd_per_day,
				line: lineIndex.settingsLines.get('max_cost_usd_per_day'),
				safeFix: {
					label: `Set max_cost_usd_per_day to $${presetConfig.max_cost_usd_per_day}`,
					patch: { settings: { max_cost_usd_per_day: presetConfig.max_cost_usd_per_day } },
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
				remediationSummary: `Keep max_cost_usd_per_day <= $${presetConfig.max_cost_usd_per_day} or grant a Tier 2 waiver.`,
			});
		}

		if (
			typeof settings.max_tokens_per_day === 'number' &&
			settings.max_tokens_per_day > presetConfig.max_tokens_per_day
		) {
			await evaluateCandidate({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				severity: 'escalate',
				message: `settings.max_tokens_per_day (${settings.max_tokens_per_day}) exceeds ${presetState.preset} preset cap (${presetConfig.max_tokens_per_day}).`,
				currentValue: settings.max_tokens_per_day,
				limitValue: presetConfig.max_tokens_per_day,
				line: lineIndex.settingsLines.get('max_tokens_per_day'),
				safeFix: {
					label: `Set max_tokens_per_day to ${presetConfig.max_tokens_per_day}`,
					patch: { settings: { max_tokens_per_day: presetConfig.max_tokens_per_day } },
				},
				blastRadius: {
					summary: `Raises rolling 24h token cap to ${settings.max_tokens_per_day}.`,
					affectedAgents: [],
					affectedSubscriptions: allSubNames,
					estimatedMaxDailyTokens: settings.max_tokens_per_day,
				},
				remediationSummary: `Keep max_tokens_per_day <= ${presetConfig.max_tokens_per_day} or grant a Tier 2 waiver.`,
			});
		}

		if (
			typeof settings.circuit_breaker_failures === 'number' &&
			settings.circuit_breaker_failures > presetConfig.circuit_breaker_failures
		) {
			await evaluateCandidate({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				severity: 'escalate',
				message: `settings.circuit_breaker_failures (${settings.circuit_breaker_failures}) exceeds ${presetState.preset} preset threshold (${presetConfig.circuit_breaker_failures}).`,
				currentValue: settings.circuit_breaker_failures,
				limitValue: presetConfig.circuit_breaker_failures,
				line: lineIndex.settingsLines.get('circuit_breaker_failures'),
				safeFix: {
					label: `Set circuit_breaker_failures to ${presetConfig.circuit_breaker_failures}`,
					patch: {
						settings: { circuit_breaker_failures: presetConfig.circuit_breaker_failures },
					},
				},
				blastRadius: {
					summary: `Allows ${settings.circuit_breaker_failures} consecutive failures before circuit breaker trips.`,
					affectedAgents: [],
					affectedSubscriptions: allSubNames,
				},
				remediationSummary: `Keep circuit_breaker_failures <= ${presetConfig.circuit_breaker_failures} or grant a Tier 2 waiver.`,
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
			const evaluateSubCandidate = (
				candidate: Omit<Parameters<typeof evaluateCandidate>[0], 'sessionId'>
			) => evaluateCandidate({ ...candidate, sessionId: subSessionId });
			const nodeKey = sub.target_node_key ?? subName;
			const external = isExternalTriggerEvent(sub.event ?? '');
			const affectedAgents = [
				...(sub.agent_id ? [sub.agent_id] : []),
				...(Array.isArray(sub.fan_out) ? sub.fan_out : []),
			];

			// Tier 0: sub-name-identity
			if (subName && !SUB_NAME_SAFE_REGEX.test(subName)) {
				const sanitized =
					subName.replace(/[:\r\n\u0000-\u001f\u007f]/g, '-').slice(0, 128) || 'sub';
				await evaluateSubCandidate({
					policyId: 'cue.floor.sub-name-identity',
					severity: 'block',
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line: lookupSubLine(lineIndex, subName, 'name'),
					nodeKey,
					message: `Subscription name "${subName}" violates identity floor (must not contain colons or control characters and must be <= 128 chars).`,
					currentValue: subName,
					safeFix: {
						label: `Rename subscription to "${sanitized}"`,
						patch: { name: sanitized },
					},
					blastRadius: {
						summary:
							'Colons and control characters collide with internal fan-in and output phase keys.',
						affectedAgents,
						affectedSubscriptions: [subName],
					},
					remediationSummary: `Rename subscription to remove ':' and control characters (e.g. "${sanitized}").`,
				});
			}

			// Tier 0: path-containment on watch / prompt files
			if (typeof sub.watch === 'string' && hasLexicalTraversalOrAbsolute(sub.watch)) {
				await evaluateSubCandidate({
					policyId: 'cue.floor.path-containment',
					severity: 'block',
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line: lookupSubLine(lineIndex, subName, 'watch'),
					nodeKey,
					message: `Subscription "${subName}" watch glob "${sub.watch}" escapes projectRoot.`,
					currentValue: sub.watch,
					safeFix: {
						label: 'Scope watch glob to project-relative "src/**/*"',
						patch: { watch: 'src/**/*' },
					},
					blastRadius: {
						summary: 'File watcher pattern escapes projectRoot.',
						affectedAgents,
						affectedSubscriptions: [subName],
					},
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
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, ref.field.split('.')[0]),
						nodeKey,
						message: `Subscription "${subName}" ${ref.field} "${ref.filePath}" escapes projectRoot containment.`,
						currentValue: ref.filePath,
						blastRadius: {
							summary: 'Prompt file reference points outside projectRoot / .maestro.',
							affectedAgents,
							affectedSubscriptions: [subName],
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
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line:
						lookupSubLine(lineIndex, subName, 'secret') ??
						lookupSubLine(lineIndex, subName, 'webhook'),
					nodeKey,
					message: `Subscription "${subName}" webhook.secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters (got ${sub.webhook.secret.length}).`,
					currentValue: sub.webhook.secret.length,
					limitValue: MIN_WEBHOOK_SECRET_LENGTH,
					blastRadius: {
						summary: 'Weak webhook secret allows brute-forcing inbound webhook authentication.',
						affectedAgents,
						affectedSubscriptions: [subName],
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
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line:
						lookupSubLine(lineIndex, subName, 'shell_arg_mode') ??
						lookupSubLine(lineIndex, subName, 'command'),
					nodeKey,
					message: `Subscription "${subName}" uses shell_arg_mode: 'posix-quoted', which is forbidden on Windows cmd.exe.`,
					currentValue: 'posix-quoted',
					limitValue: 'env-only',
					safeFix: {
						label: 'Switch to env-only ($CUE_*)',
						patch: { shell_arg_mode: 'env-only' },
					},
					blastRadius: {
						summary:
							'POSIX single-quoting does not escape Windows cmd.exe metacharacters (^, %VAR%, &, |).',
						affectedAgents,
						affectedSubscriptions: [subName],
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
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line:
						lookupSubLine(lineIndex, subName, 'shell_arg_mode') ??
						lookupSubLine(lineIndex, subName, 'command'),
					nodeKey,
					message:
						effectiveShellArgMode === 'raw-legacy'
							? `Subscription "${subName}" uses shell_arg_mode: 'raw-legacy', which interpolates template values directly into shell syntax.`
							: `Subscription "${subName}" runs a shell command on external trigger "${sub.event}".`,
					currentValue: effectiveShellArgMode,
					limitValue: 'env-only',
					safeFix: {
						label: 'Switch to env-only ($CUE_*)',
						patch: { shell_arg_mode: 'env-only' },
					},
					blastRadius: {
						summary: `Executes shell command in projectRoot on ${sub.event} (mode: ${effectiveShellArgMode}).`,
						affectedAgents,
						affectedSubscriptions: [subName],
						triggerSource: sub.event,
						shellCommands: shellText ? [shellText] : undefined,
					},
					remediationSummary:
						'Switch to env-only / prompt action or grant a scoped Tier 2 waiver for cue.risk.shell-untrusted-payload.',
				});
			}

			// Tier 1: heartbeat-interval
			if (sub.event === 'time.heartbeat' && typeof sub.interval_minutes === 'number') {
				const rule = composeRule('cue.guard.heartbeat-interval');
				const minAllowed = rule.bounds?.minAllowed ?? 0.25;
				const maxAllowed = rule.bounds?.maxAllowed ?? 10_080;
				if (
					rule.boundsUnsatisfiable ||
					sub.interval_minutes < minAllowed ||
					sub.interval_minutes > maxAllowed
				) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.heartbeat-interval',
						severity: 'block',
						code: rule.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_POLICY_BLOCKED',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, 'interval_minutes'),
						nodeKey,
						message: rule.boundsUnsatisfiable
							? `Subscription "${subName}" interval_minutes (${sub.interval_minutes}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
							: `Subscription "${subName}" interval_minutes (${sub.interval_minutes}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
						currentValue: sub.interval_minutes,
						limitValue: minAllowed,
						...(rule.boundsUnsatisfiable
							? {}
							: {
									safeFix: { label: 'Set interval_minutes to 5', patch: { interval_minutes: 5 } },
								}),
						blastRadius: {
							summary: `Heartbeat fires every ${sub.interval_minutes} minutes.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary: rule.boundsUnsatisfiable
							? 'Contradictory managed policy bounds forbid all values for interval_minutes.'
							: `Keep interval_minutes within ${minAllowed}..${maxAllowed}.`,
						forceUnoverridable: true,
					});
				} else if (sub.interval_minutes < 1 || !Number.isInteger(sub.interval_minutes)) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.heartbeat-interval',
						severity: 'escalate',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, 'interval_minutes'),
						nodeKey,
						message: `Subscription "${subName}" uses sub-minute/fractional interval_minutes (${sub.interval_minutes}); integer >= 1m is required by default.`,
						currentValue: sub.interval_minutes,
						limitValue: 1,
						safeFix: { label: 'Set interval_minutes to 1', patch: { interval_minutes: 1 } },
						blastRadius: {
							summary: `High-frequency heartbeat (${sub.interval_minutes}m) can generate rapid recurring runs.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary:
							'Use integer interval_minutes >= 1 (recommended >= 5) or grant a Tier 1 waiver.',
					});
				} else if (sub.interval_minutes < 5) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.heartbeat-interval',
						severity: 'warn',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, 'interval_minutes'),
						nodeKey,
						message: `Subscription "${subName}" interval_minutes (${sub.interval_minutes}m) is below the 5m recommendation.`,
						currentValue: sub.interval_minutes,
						limitValue: 5,
						safeFix: { label: 'Set interval_minutes to 5', patch: { interval_minutes: 5 } },
						blastRadius: {
							summary: `Fires ${Math.round(60 / sub.interval_minutes)} times per hour.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary:
							'Consider interval_minutes >= 5 or waive cue.guard.heartbeat-interval.',
					});
				}
			}

			// Tier 1: poll-interval
			if (sub.event?.startsWith('github.') && typeof sub.poll_minutes === 'number') {
				const rule = composeRule('cue.guard.poll-interval');
				const minAllowed = rule.bounds?.minAllowed ?? 1;
				const maxAllowed = rule.bounds?.maxAllowed ?? 1_440;
				if (
					rule.boundsUnsatisfiable ||
					sub.poll_minutes < minAllowed ||
					sub.poll_minutes > maxAllowed
				) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.poll-interval',
						severity: 'block',
						code: rule.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_POLICY_BLOCKED',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, 'poll_minutes'),
						nodeKey,
						message: rule.boundsUnsatisfiable
							? `Subscription "${subName}" poll_minutes (${sub.poll_minutes}) cannot satisfy contradictory managed bounds (${minAllowed}..${maxAllowed}).`
							: `Subscription "${subName}" poll_minutes (${sub.poll_minutes}) is outside allowed bounds (${minAllowed}..${maxAllowed}).`,
						currentValue: sub.poll_minutes,
						limitValue: minAllowed,
						...(rule.boundsUnsatisfiable
							? {}
							: { safeFix: { label: 'Set poll_minutes to 5', patch: { poll_minutes: 5 } } }),
						blastRadius: {
							summary: `Polls GitHub API every ${sub.poll_minutes} minutes.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary: rule.boundsUnsatisfiable
							? 'Contradictory managed policy bounds forbid all values for poll_minutes.'
							: `Keep poll_minutes within ${minAllowed}..${maxAllowed}.`,
						forceUnoverridable: true,
					});
				} else if (sub.poll_minutes < 5) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.poll-interval',
						severity: 'warn',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, 'poll_minutes'),
						nodeKey,
						message: `Subscription "${subName}" poll_minutes (${sub.poll_minutes}m) is below the 5m recommendation.`,
						currentValue: sub.poll_minutes,
						limitValue: 5,
						safeFix: { label: 'Set poll_minutes to 5', patch: { poll_minutes: 5 } },
						blastRadius: {
							summary: `Polls GitHub every ${sub.poll_minutes}m.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary: 'Use poll_minutes >= 5 or waive cue.guard.poll-interval.',
					});
				}
			}

			// Tier 1: payload-and-debounce-limits
			const checkSubLimit = async (
				field: keyof typeof CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS,
				value: number | undefined,
				yamlKey: string
			) => {
				if (value === undefined) return;
				const bounds = CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS[field];
				if (value < bounds.minAllowed || value > bounds.maxAllowed) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.payload-and-debounce-limits',
						severity: 'block',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, yamlKey),
						nodeKey,
						message: `Subscription "${subName}" ${yamlKey} (${value}) is outside allowed bounds (${bounds.minAllowed}..${bounds.maxAllowed}).`,
						currentValue: value,
						limitValue: bounds.maxAllowed,
						safeFix: {
							label: `Reset ${yamlKey} to ${bounds.defaultValue}`,
							patch: { [yamlKey]: bounds.defaultValue },
						},
						blastRadius: {
							summary: `${yamlKey} set to ${value} ${bounds.unit}.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary: `Keep ${yamlKey} between ${bounds.minAllowed} and ${bounds.maxAllowed}.`,
						forceUnoverridable: true,
					});
				} else if (value > bounds.defaultValue) {
					await evaluateSubCandidate({
						policyId: 'cue.guard.payload-and-debounce-limits',
						severity: 'warn',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, yamlKey),
						nodeKey,
						message: `Subscription "${subName}" ${yamlKey} (${value}) exceeds default (${bounds.defaultValue}).`,
						currentValue: value,
						limitValue: bounds.defaultValue,
						blastRadius: {
							summary: `${yamlKey} raised to ${value} ${bounds.unit}.`,
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary: `Use default ${yamlKey}=${bounds.defaultValue} or waive cue.guard.payload-and-debounce-limits.`,
					});
				}
			};

			await checkSubLimit(
				'source_output_max_chars',
				sub.source_output_max_chars ?? sub.max_output_chars,
				sub.source_output_max_chars !== undefined ? 'source_output_max_chars' : 'max_output_chars'
			);
			await checkSubLimit(
				'webhook_body_max_chars',
				sub.webhook_body_max_chars,
				'webhook_body_max_chars'
			);
			await checkSubLimit('cli_send_timeout_ms', sub.cli_send_timeout_ms, 'cli_send_timeout_ms');
			await checkSubLimit(
				'file_debounce_ms',
				sub.file_debounce_ms ?? sub.debounce_ms,
				sub.file_debounce_ms !== undefined ? 'file_debounce_ms' : 'debounce_ms'
			);
			await checkSubLimit(
				'fan_in_timeout_minutes',
				sub.fan_in_timeout_minutes,
				'fan_in_timeout_minutes'
			);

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
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line: lookupSubLine(lineIndex, subName, 'fan_out'),
					nodeKey,
					message: `Subscription "${subName}" fans out to ${sub.fan_out.length} agents (default cap 5, max ${maxAllowed}).`,
					currentValue: sub.fan_out.length,
					limitValue: 5,
					blastRadius: {
						summary: `Each trigger spawns ${sub.fan_out.length} parallel runs.`,
						affectedAgents,
						affectedSubscriptions: [subName],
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
				if (combinedTier3) {
					await evaluateSubCandidate({
						policyId: 'cue.critical.disable-all-rate-limits',
						severity: 'escalate',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						targetLabel: subName || 'cue',
						line: lookupSubLine(lineIndex, subName, 'max_notifications'),
						nodeKey,
						message: `Subscription "${subName}" combines max_notifications: 0 with elevated concurrency/rate/budget limits.`,
						currentValue: 0,
						limitValue: 1,
						safeFix: {
							label: 'Set max_notifications to 10',
							patch: { max_notifications: 10 },
						},
						blastRadius: {
							summary:
								'Unbounded notifications combined with lifted rate/budget caps or high concurrency.',
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary:
							'Set a finite max_notifications cap or grant a Tier 3 waiver with reason (>= 8 chars) and confirmation phrase.',
					});
				} else {
					await evaluateSubCandidate({
						policyId: 'cue.risk.cost-or-rate-cap-bypass',
						severity: 'escalate',
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line: lookupSubLine(lineIndex, subName, 'max_notifications'),
						nodeKey,
						message: `Subscription "${subName}" sets max_notifications: 0 (unlimited fires).`,
						currentValue: 0,
						limitValue: 1,
						safeFix: {
							label: 'Set max_notifications to 10',
							patch: { max_notifications: 10 },
						},
						blastRadius: {
							summary: 'Removes the per-subscription total fire cap.',
							affectedAgents,
							affectedSubscriptions: [subName],
						},
						remediationSummary: 'Set a positive max_notifications limit or grant a Tier 2 waiver.',
					});
				}
			}

			// Tier 2: per-subscription max_runs_per_hour
			if (
				typeof sub.max_runs_per_hour === 'number' &&
				sub.max_runs_per_hour > presetConfig.max_runs_per_hour
			) {
				await evaluateSubCandidate({
					policyId: 'cue.risk.cost-or-rate-cap-bypass',
					severity: 'escalate',
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					line: lookupSubLine(lineIndex, subName, 'max_runs_per_hour'),
					nodeKey,
					message: `Subscription "${subName}" max_runs_per_hour (${sub.max_runs_per_hour}) exceeds ${presetState.preset} preset cap (${presetConfig.max_runs_per_hour}).`,
					currentValue: sub.max_runs_per_hour,
					limitValue: presetConfig.max_runs_per_hour,
					safeFix: {
						label: `Set max_runs_per_hour to ${presetConfig.max_runs_per_hour}`,
						patch: { max_runs_per_hour: presetConfig.max_runs_per_hour },
					},
					blastRadius: {
						summary: `Allows up to ${sub.max_runs_per_hour} runs per hour for "${subName}".`,
						affectedAgents,
						affectedSubscriptions: [subName],
					},
					remediationSummary: `Keep max_runs_per_hour <= ${presetConfig.max_runs_per_hour} or grant a Tier 2 waiver.`,
				});
			}

			// Tier 2: autorun-external-doc
			if (sub.action === 'autorun' && Array.isArray(sub.auto_run?.documents)) {
				const allowedRoots: string[] = [];
				if (input.projectRoot) allowedRoots.push(input.projectRoot);
				if (input.autoRunFolderPath) allowedRoots.push(input.autoRunFolderPath);
				if (allowedRoots.length > 0) {
					// Match the exact root used when hashing and executing relative Auto Run docs.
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
						if (!inside) {
							externalDocs.push(docPath);
						}
					}
					if (externalDocs.length > 0) {
						await evaluateSubCandidate({
							policyId: 'cue.risk.autorun-external-doc',
							severity: 'escalate',
							subscriptionName: subName,
							pipelineName: sub.pipeline_name,
							line: lookupSubLine(lineIndex, subName, 'auto_run'),
							nodeKey,
							message: `Subscription "${subName}" references Auto Run document(s) outside projectRoot/autoRunFolderPath: ${externalDocs.join(', ')}.`,
							currentValue: externalDocs,
							blastRadius: {
								summary: `Executes ${externalDocs.length} external Auto Run playbook document(s).`,
								affectedAgents,
								affectedSubscriptions: [subName],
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
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						line:
							lookupSubLine(lineIndex, subName, 'allow_self_retrigger') ??
							lookupSubLine(lineIndex, subName, 'self_edit_cooldown_ms') ??
							lookupSubLine(lineIndex, subName, 'watch'),
						nodeKey,
						message:
							sub.allow_self_retrigger === true
								? `Subscription "${subName}" enables allow_self_retrigger on file.changed, risking infinite edit loops.`
								: lowCooldown
									? `Subscription "${subName}" lowers self_edit_cooldown_ms (${sub.self_edit_cooldown_ms}ms) below 3000ms.`
									: `Subscription "${subName}" combines broad watch glob "${sub.watch}" with empty watch_ignore.`,
						currentValue: sub.allow_self_retrigger ?? sub.self_edit_cooldown_ms ?? sub.watch,
						safeFix: {
							label: 'Disable allow_self_retrigger and restore 3000ms cooldown',
							patch: { allow_self_retrigger: false, self_edit_cooldown_ms: 3000 },
						},
						blastRadius: {
							summary: 'Agent file writes can re-trigger the file.changed watcher continuously.',
							affectedAgents,
							affectedSubscriptions: [subName],
							triggerSource: 'file.changed',
						},
						remediationSummary:
							'Keep self-edit suppression enabled with >= 3000ms cooldown and default ignores, or grant a Tier 2 waiver.',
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
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						targetLabel: subName || 'cue',
						line: lookupSubLine(lineIndex, subName, 'permission_mode'),
						nodeKey,
						message: `Managed policy caps external-trigger permission_mode at '${clampedMode.effectiveMode}' (subscription "${subName}" requested '${requestedPermission}').`,
						currentValue: requestedPermission,
						limitValue: clampedMode.effectiveMode,
						safeFix: {
							label: `Switch permission_mode to '${clampedMode.effectiveMode}'`,
							patch: { permission_mode: clampedMode.effectiveMode },
						},
						blastRadius: {
							summary: `External trigger "${sub.event}" requested permission_mode=${requestedPermission} above managed ceiling.`,
							affectedAgents,
							affectedSubscriptions: [subName],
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
						subscriptionName: subName,
						pipelineName: sub.pipeline_name,
						targetLabel: subName || 'cue',
						line: lookupSubLine(lineIndex, subName, 'permission_mode'),
						nodeKey,
						message: `External trigger "${sub.event}" on subscription "${subName}" requests permission_mode: 'full' (unattended full access).`,
						currentValue: 'full',
						limitValue: presetConfig.external_trigger_permission_mode,
						safeFix: {
							label: `Switch permission_mode to '${presetConfig.external_trigger_permission_mode}'`,
							patch: { permission_mode: presetConfig.external_trigger_permission_mode },
						},
						blastRadius: {
							summary: `Unattended ${sub.event} trigger with permission_mode=full on ${affectedAgents.join(', ') || subName}.`,
							affectedAgents,
							affectedSubscriptions: [subName],
							triggerSource: sub.event,
							permissionMode: 'full',
						},
						remediationSummary: `Grant a scoped Tier 3 waiver with typed confirmation or switch permission_mode to '${presetConfig.external_trigger_permission_mode}'.`,
					});
				}
			}

			if (external && sub.auto_run?.worktree?.create_pr === true) {
				await evaluateSubCandidate({
					policyId: 'cue.critical.unattended-full-access',
					severity: 'escalate',
					subscriptionName: subName,
					pipelineName: sub.pipeline_name,
					targetLabel: subName || 'cue',
					line: lookupSubLine(lineIndex, subName, 'auto_run'),
					nodeKey,
					message: `External trigger "${sub.event}" on subscription "${subName}" enables unattended auto_run.worktree.create_pr: true.`,
					currentValue: true,
					limitValue: false,
					safeFix: {
						label: 'Disable unattended create_pr',
						patch: { auto_run: { worktree: { create_pr: false } } },
					},
					blastRadius: {
						summary: `Allows unattended external trigger "${sub.event}" to push branches and open pull requests.`,
						affectedAgents,
						affectedSubscriptions: [subName],
						triggerSource: sub.event,
					},
					remediationSummary:
						'Disable auto_run.worktree.create_pr or grant a scoped Tier 3 waiver with typed confirmation.',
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
			const evaluation: CuePolicyEvaluation = {
				ok: false,
				outcome: 'block',
				chokePoint: request.chokePoint,
				preset: presetState.preset,
				managedPolicyRevision: enterprise.policyRevision,
				violations: [violation],
				appliedWaivers: [],
				evaluatedAt,
			};
			return { allowed: false, outcome: 'block', evaluation };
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

		// Tier 0 floors NEVER check waivers and ALWAYS fail closed (INV-CUE-POL-02).
		if (composed.tier === 0) {
			const violation = this.buildViolation({
				composed,
				outcome: 'block',
				code: 'CUE_SAFETY_FLOOR_VIOLATION',
				message: request.message ?? `${composed.title} is an immutable Tier 0 safety floor.`,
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
				details: {
					message: violation.message.slice(0, 256),
				},
			});
			const evaluation: CuePolicyEvaluation = {
				ok: false,
				outcome: 'block',
				chokePoint: request.chokePoint,
				preset: presetState.preset,
				managedPolicyRevision: enterprise.policyRevision,
				violations: [violation],
				appliedWaivers: [],
				evaluatedAt,
			};
			return { allowed: false, outcome: 'block', evaluation };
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
					const evaluation: CuePolicyEvaluation = {
						ok: true,
						outcome: 'allow',
						chokePoint: request.chokePoint,
						preset: presetState.preset,
						managedPolicyRevision: enterprise.policyRevision,
						violations: [],
						appliedWaivers: [
							{
								waiverId: effectiveWaiver.waiverId,
								policyId: effectiveWaiver.policyId,
								receiptId: effectiveWaiver.receiptId,
								scope: effectiveWaiver.scope,
								expiresAt: effectiveWaiver.expiresAt,
							},
						],
						evaluatedAt,
					};
					return {
						allowed: true,
						outcome: 'allow',
						policyReceiptId: effectiveWaiver.receiptId,
						evaluation,
					};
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
			composed,
			outcome,
			code,
			message:
				request.message ??
				(isEnterpriseBlocked && enterprise.failClosedForNewElevatedWaivers
					? `Managed host is not online-ready; new Tier ${composed.tier} overrides for ${composed.policyId} fail closed.`
					: `${composed.title} requires an active Tier ${composed.tier} waiver.`),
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
				details: {
					code,
					enterpriseLocked: violation.enterpriseLocked,
				},
			});
		}

		const evaluation: CuePolicyEvaluation = {
			ok: false,
			outcome,
			chokePoint: request.chokePoint,
			preset: presetState.preset,
			managedPolicyRevision: enterprise.policyRevision,
			violations: [violation],
			appliedWaivers: [],
			evaluatedAt,
		};

		return { allowed: false, outcome, evaluation };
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

		let expiresAt: number | null = null;
		if (requiresTtl) {
			if (
				typeof request.durationMs !== 'number' ||
				!Number.isFinite(request.durationMs) ||
				request.durationMs <= 0
			) {
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`Scope '${request.scope}' for ${composed.policyId} requires a positive durationMs TTL.`
				);
			}
			if (maxDuration !== null && request.durationMs > maxDuration) {
				throw new CuePolicyError(
					composed.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_WAIVER_INVALID',
					`Requested TTL (${request.durationMs}ms) exceeds maximum allowed (${maxDuration}ms) for ${composed.policyId} (${request.scope}).`
				);
			}
			expiresAt = now + request.durationMs;
		} else if (request.durationMs !== undefined) {
			if (!Number.isFinite(request.durationMs) || request.durationMs <= 0) {
				throw new CuePolicyError('CUE_WAIVER_INVALID', 'durationMs must be a positive number.');
			}
			if (maxDuration !== null && request.durationMs > maxDuration) {
				throw new CuePolicyError(
					composed.enterpriseLocked ? 'CUE_MANAGED_CEILING_EXCEEDED' : 'CUE_WAIVER_INVALID',
					`Requested TTL (${request.durationMs}ms) exceeds maximum allowed (${maxDuration}ms).`
				);
			}
			expiresAt = now + request.durationMs;
		}

		// Reason validation: optional for Tier 1/2 (defaults to transport label), required (>= 8 chars) for Tier 3.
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

		// Tier 3 confirmation phrase verification.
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
