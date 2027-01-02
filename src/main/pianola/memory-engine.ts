/**
 * Pianola Memory v2 Engine ("Lean Signal-First Memory").
 *
 * Key efficiency upgrades over v1:
 * - Zero ONNX / sqlite-vec overhead: instant sub-5ms FTS5 BM25 + path/scope/recency recall.
 * - Signal-first distiller strips tool JSON, code blocks, and trivial turns before any LLM call.
 * - Zero-signal chats complete with 0 LLM calls and 0 tokens.
 * - Single-pass extraction (1 call per high-signal chat instead of 2 calls per 16KB chunk).
 * - Parallel worker pool with zero DB locks held across network/LLM I/O.
 * - Instant zero-token `remember`, `correct`, `pin`, and `forget` with permanent suppression.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
	ContextualMemory,
	MemoryCliProviderInfo,
	MemoryConfig,
	MemoryPacket,
	MemoryRequest,
	MemorySource,
} from '../../shared/pianola/memory';
import { buildMemoryPacket, MEMORY_CLI_PROVIDER_IDS } from '../../shared/pianola/memory';
import { memoryProviderPreset } from '../../shared/pianola/memory-providers';
import { PIANOLA_PROFILES_FILENAME, validatePianolaProfiles } from '../../shared/pianola/storage';
import { redactSecrets } from '../../shared/agent-run/redact';
import {
	defaultHistoryRoots,
	discoverHistoricalSources,
	historicalProjectIdentity,
	HistoryExclusions,
	isHistoryExcluded,
	readHistoricalWindow,
	sourceHash,
} from '../storage/historical-inventory';
import { chunkDistilledTurns, distillConversation } from './memory-distill';
import {
	EXTRACTION_MAX_OUTPUT_TOKENS,
	MemoryExtractor,
	resolveSafeHostedEndpoint,
	sanitizeMemoryProviderError,
} from './memory-extractor';
import { isLoopbackHostname } from './memory-http-common';
import type { MemoryCliEnvironments } from './memory-provider-discovery';
import { resolveMemoryCliConfig } from './memory-provider-discovery';
import { canonicalRootPath, MEMORY_ENGINE_SPACE, MemoryStore } from './memory-store';

interface MemoryEngineCliOptions {
	cliProviders?: () => MemoryCliProviderInfo[];
	cliEnvironments?: () => MemoryCliEnvironments;
}

const READ_WINDOW_BYTES = 256_000;
const MAX_FAST_FORWARD_WINDOWS = 32;

/**
 * Bring a v1 off-device config to one v2 can run. v1 called the provider's own host whatever
 * `endpoint` held, so its configs still carry the local Ollama default, and v2 has no Batch mode:
 * Batch becomes hosted OpenAI. Excerpts go to the provider the person already chose, so consent,
 * model, prices and budgets stay as they were.
 */
function upgradeLegacyHostedConfig(config: MemoryConfig): MemoryConfig {
	if (config.mode !== 'batch' && config.mode !== 'hosted') return config;
	const provider = config.mode === 'batch' ? 'openai' : (config.hostedProvider ?? 'openai');
	let endpoint = config.endpoint;
	try {
		resolveSafeHostedEndpoint(provider, endpoint);
	} catch {
		endpoint = memoryProviderPreset(provider).endpoint;
	}
	if (config.mode === 'hosted' && endpoint === config.endpoint) return config;
	return { ...config, mode: 'hosted', hostedProvider: provider, endpoint };
}

export class MemoryEngine {
	readonly store: MemoryStore;
	readonly extractor: MemoryExtractor;

	get database(): MemoryStore {
		return this.store;
	}
	private tickWork: Promise<void> | null = null;
	private timer: NodeJS.Timeout | null = null;
	private running = false;
	private draining = false;
	private phase = 'idle';
	private error: string | null = null;
	private policy: HistoryExclusions | null = null;
	private policyKey = '';
	private visibilityWork: Promise<void> = Promise.resolve();
	private configGeneration = 0;
	private readonly cliProviders: () => MemoryCliProviderInfo[];

	constructor(
		readonly directory: string,
		private readonly platformEnabled: () => boolean = () => true,
		options: MemoryEngineCliOptions = {}
	) {
		this.cliProviders = options.cliProviders ?? (() => []);
		this.store = new MemoryStore(path.join(directory, 'pianola-memory.sqlite'));
		this.extractor = new MemoryExtractor((provider) => options.cliEnvironments?.()[provider] ?? {});
		const stored = this.store.config();
		const upgraded = upgradeLegacyHostedConfig(stored);
		const config = upgraded.roots.length ? upgraded : { ...upgraded, roots: defaultHistoryRoots() };
		if (config !== stored) this.store.set('config', config);
	}

	private prepareVisibility(config?: MemoryConfig): Promise<void> {
		const work = this.visibilityWork.then(async () => {
			const current = config ?? this.store.config();
			const key = JSON.stringify([current.userId, current.roots, current.exclusions]);
			if (this.policy && key === this.policyKey) return;
			const scopes = this.store.scopes();
			const policy = await HistoryExclusions.create(current.exclusions, scopes);
			this.store.applyExclusions(policy, current);
			this.policy = policy;
			this.policyKey = key;
		});
		this.visibilityWork = work.catch(() => undefined);
		return work;
	}

	private enabledSource(source: MemorySource, config: MemoryConfig): boolean {
		return (
			!!this.policy &&
			this.platformEnabled() &&
			config.enabled &&
			source.userId === config.userId &&
			!this.policy.excludesProjectMetadata(source.projectPath, source.projectId) &&
			!isHistoryExcluded(source.filePath, config.exclusions) &&
			!isHistoryExcluded(source.projectPath, config.exclusions) &&
			config.roots.some(
				(r) =>
					r.enabled &&
					canonicalRootPath(r.path) === canonicalRootPath(source.root) &&
					r.provider === source.provider &&
					r.userId === config.userId
			)
		);
	}

	private validateConfig(config: MemoryConfig): void {
		if (config.mode === 'batch') {
			throw new Error('Batch mode is not supported in Memory v2; use hosted mode instead');
		}
		if (
			typeof config.enabled !== 'boolean' ||
			typeof config.ongoing !== 'boolean' ||
			typeof config.hostedConsent !== 'boolean' ||
			!['local', 'cli', 'hosted'].includes(config.mode) ||
			(config.cliProvider !== undefined && !MEMORY_CLI_PROVIDER_IDS.includes(config.cliProvider)) ||
			(config.mode === 'cli' &&
				(!config.cliProvider || !config.cliPath || !path.isAbsolute(config.cliPath))) ||
			(config.hostedProvider !== undefined && !['openai', 'nan'].includes(config.hostedProvider)) ||
			typeof config.model !== 'string' ||
			(config.mode !== 'cli' && !config.model.trim()) ||
			typeof config.endpoint !== 'string' ||
			typeof config.userId !== 'string' ||
			!config.userId ||
			!Array.isArray(config.roots) ||
			!Array.isArray(config.exclusions) ||
			!config.exclusions.every((p) => typeof p === 'string' && path.isAbsolute(p))
		) {
			throw new Error('Invalid memory configuration');
		}
		if (config.mode === 'local' && config.endpoint) {
			const parsed = new URL(config.endpoint);
			if (!isLoopbackHostname(parsed.hostname)) {
				throw new Error('Local memory endpoint must use loopback (127.0.0.1 / localhost)');
			}
		}
		if (config.mode === 'hosted') {
			const provider = config.hostedProvider === 'nan' ? 'nan' : 'openai';
			resolveSafeHostedEndpoint(provider, config.endpoint);
		}
		for (const n of [
			config.tokenBudget,
			config.dollarBudget,
			config.inputPrice,
			config.outputPrice,
		]) {
			if (!Number.isFinite(n) || n < 0) {
				throw new Error('Memory budgets and prices must be finite nonnegative values');
			}
		}
	}

	private async automatedSessionIds(): Promise<Set<string>> {
		const ids = new Set<string>();
		for (const [file, legacy] of [
			['maestro-claude-session-origins.json', true],
			['maestro-agent-session-origins.json', false],
		] as const) {
			let data: { origins?: Record<string, unknown> };
			try {
				data = JSON.parse(await fs.readFile(path.join(this.directory, file), 'utf8'));
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
				throw err;
			}
			const providers = legacy ? { 'claude-code': data.origins ?? {} } : (data.origins ?? {});
			for (const [provider, projects] of Object.entries(providers)) {
				if (!projects || typeof projects !== 'object') continue;
				for (const sessions of Object.values(projects)) {
					if (!sessions || typeof sessions !== 'object') continue;
					for (const [id, info] of Object.entries(sessions)) {
						if (
							info === 'auto' ||
							(info && typeof info === 'object' && 'origin' in info && info.origin === 'auto')
						) {
							ids.add(`${provider}:${id}`);
						}
					}
				}
			}
		}
		return ids;
	}

	async discover(): Promise<MemorySource[]> {
		const config = this.store.config();
		await this.prepareVisibility(config);
		if (!config.enabled) throw new Error('Pianola memory is disabled');
		this.phase = 'discovering';
		const automated = await this.automatedSessionIds();
		const policy = this.policy!;
		for (const root of config.roots) {
			if (!root.enabled || isHistoryExcluded(root.path, config.exclusions)) continue;
			try {
				for await (const source of discoverHistoricalSources(root, policy)) {
					if (!this.store.config().enabled) break;
					if (automated.has(`${source.provider}:${source.sessionId}`)) {
						source.authorship = 'automated';
					}
					this.store.upsertSource(source);
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.store.upsertSource({
					id: sourceHash(`${root.provider}:${root.path}:discovery-error`),
					provider: root.provider,
					root: root.path,
					host: 'local',
					sessionId: 'discovery',
					projectPath: root.path,
					projectId: sourceHash(root.path),
					filePath: root.path,
					revision: String(Date.now()),
					size: 0,
					modifiedAt: Date.now(),
					userId: root.userId,
					authorship: root.authorship,
					cursor: 0,
					state: 'failed',
					error: message,
				});
				this.error = message;
			}
		}
		this.store.applyExclusions(policy, config);
		this.phase = 'idle';
		return this.store.sourceList(config.userId);
	}

	start(): void {
		this.draining = false;
		this.store.set('paused', false);
		if (!this.timer) {
			this.timer = setInterval(() => {
				void this.tick();
			}, 3000);
			this.timer.unref();
		}
		void this.tick();
	}

	pause(): void {
		this.store.set('paused', true);
	}

	stop(): void {
		clearInterval(this.timer ?? undefined);
		this.timer = null;
	}

	async drain(): Promise<{ state: 'ready'; activeOwners: number }> {
		this.draining = true;
		this.stop();
		await this.tickWork;
		await this.visibilityWork;
		return { state: 'ready', activeOwners: 0 };
	}

	tick(): Promise<void> {
		if (this.tickWork) return this.tickWork;
		const work = this.runTick();
		this.tickWork = work;
		void work
			.finally(() => {
				if (this.tickWork === work) this.tickWork = null;
			})
			.catch(() => undefined);
		return work;
	}

	private processingEnabled(): boolean {
		return (
			!this.draining &&
			this.platformEnabled() &&
			!(this.store.get<boolean>('paused') ?? false) &&
			this.store.config().enabled
		);
	}

	private withinBudget(config: MemoryConfig): boolean {
		if (config.mode === 'local' || config.mode === 'cli') return true;
		const u = this.store.usage();
		if (config.tokenBudget > 0 && u.inputTokens + u.outputTokens >= config.tokenBudget) {
			return false;
		}
		if (config.dollarBudget === 0 && (config.inputPrice > 0 || config.outputPrice > 0)) {
			return false;
		}
		if (config.dollarBudget > 0 && u.dollars >= config.dollarBudget) {
			return false;
		}
		return true;
	}

	private async runTick(): Promise<void> {
		if (this.running || !this.processingEnabled()) return;
		this.running = true;
		this.error = null;
		try {
			await this.prepareVisibility();
			const config = this.store.config();
			const concurrency = config.mode === 'hosted' ? 6 : 2;
			const pending = this.store
				.sourceList(config.userId)
				.filter((s) => s.state === 'pending' && this.enabledSource(s, config))
				.sort((a, b) => b.modifiedAt - a.modifiedAt);

			if (pending.length === 0) {
				this.phase = this.store.sourceList(config.userId).some((s) => s.state === 'failed')
					? 'complete with source failures'
					: 'up to date';
				if (
					config.ongoing &&
					(this.store.get<number>('lastDiscovery') ?? 0) < Date.now() - 60_000
				) {
					await this.discover();
					this.store.set('lastDiscovery', Date.now());
				}
				return;
			}

			// Group by project and process chats within the same project chronologically in order,
			// while running different projects concurrently. Prevents conflicting same-project
			// decisions from racing past each other's `existing` context.
			const projectQueues: MemorySource[][] = [];
			const byProject = new Map<string, MemorySource[]>();
			for (const src of pending) {
				const key = src.projectId || src.projectPath || src.id;
				let list = byProject.get(key);
				if (!list) {
					list = [];
					byProject.set(key, list);
					projectQueues.push(list);
				}
				list.push(src);
			}
			for (const queue of projectQueues) {
				queue.sort((a, b) => a.modifiedAt - b.modifiedAt);
			}

			const generation = this.configGeneration;
			let queueIdx = 0;
			const worker = async (): Promise<void> => {
				while (this.processingEnabled() && generation === this.configGeneration) {
					const queue = projectQueues[queueIdx++];
					if (!queue) return;
					for (const source of queue) {
						if (!this.processingEnabled() || generation !== this.configGeneration) return;
						const currentConfig = this.store.config();
						if (!this.withinBudget(currentConfig)) {
							this.error = 'Memory spend or token budget reached';
							this.pause();
							return;
						}
						await this.ingestSource(source, generation);
					}
				}
			};

			await Promise.all(
				Array.from({ length: Math.min(concurrency, projectQueues.length) }, () => worker())
			);

			const stillPending = this.store
				.sourceList(config.userId)
				.some((s) => s.state === 'pending' && this.enabledSource(s, config));
			if (!stillPending && !this.error) {
				this.phase = 'up to date';
			}
		} catch (err) {
			this.error = err instanceof Error ? err.message : String(err);
			this.phase = 'needs attention';
			this.pause();
		} finally {
			this.running = false;
		}
	}

	private async ingestSource(source: MemorySource, generation: number): Promise<void> {
		// Commit authorization checks consent, config generation, and scope, while allowing an
		// already-completed in-flight extraction to persist when drain() or pause() stops new intake:
		// that call is already paid for, and dropping its result would bill the same turns again.
		const canCommitResult = (): MemoryConfig | null => {
			if (generation !== this.configGeneration || !this.platformEnabled()) return null;
			const liveConfig = this.store.config();
			if (!liveConfig.enabled) return null;
			if (!this.enabledSource(source, liveConfig)) return null;
			if (
				(liveConfig.mode === 'hosted' || liveConfig.mode === 'cli') &&
				!liveConfig.hostedConsent
			) {
				return null;
			}
			return liveConfig;
		};
		const isStillAuthorized = (): MemoryConfig | null => {
			if (!this.processingEnabled()) return null;
			return canCommitResult();
		};

		if (!isStillAuthorized()) return;
		this.phase = `distilling ${source.provider}`;
		let cursor = source.cursor;
		try {
			// Fast-forward consecutive zero-signal or already-processed windows without yielding back
			// to the outer tick loop, while preserving 100% of late-session and rewritten turns.
			let window!: Awaited<ReturnType<typeof readHistoricalWindow>>;
			let distilled!: ReturnType<typeof distillConversation>;
			let unprocessedTurns: ReturnType<typeof distillConversation>['turns'] = [];
			let windowHash = '';
			for (let hop = 0; hop < MAX_FAST_FORWARD_WINDOWS; hop++) {
				if (!isStillAuthorized()) {
					if (cursor !== source.cursor) {
						this.store.sourceState(source.id, cursor, 'pending');
					}
					return;
				}
				window = await readHistoricalWindow(source, cursor, this.policy!, READ_WINDOW_BYTES, () =>
					Boolean(isStillAuthorized())
				);
				distilled = distillConversation(source, window.messages);
				if (!distilled.hasDurableSignal) {
					this.store.incrementSkippedLowSignal();
					cursor = window.cursor;
					if (window.complete || hop === MAX_FAST_FORWARD_WINDOWS - 1) {
						this.store.sourceState(source.id, cursor, window.complete ? 'complete' : 'pending');
						return;
					}
					continue;
				}
				windowHash = sourceHash(distilled.turns.map((t) => t.evidence.id).join('|'));
				if (this.store.hasProcessedWindow(source.id, windowHash)) {
					cursor = window.cursor;
					if (window.complete || hop === MAX_FAST_FORWARD_WINDOWS - 1) {
						this.store.sourceState(source.id, cursor, window.complete ? 'complete' : 'pending');
						return;
					}
					continue;
				}
				// Filter out already-processed turns so appending to the final window of a growing
				// transcript only extracts newly added turns instead of re-billing earlier turns.
				unprocessedTurns = distilled.turns.filter(
					(t) => !this.store.hasProcessedTurn(source.id, t.evidence.id)
				);
				if (unprocessedTurns.length === 0) {
					this.store.markProcessedWindow(source.id, windowHash);
					cursor = window.cursor;
					if (window.complete || hop === MAX_FAST_FORWARD_WINDOWS - 1) {
						this.store.sourceState(source.id, cursor, window.complete ? 'complete' : 'pending');
						return;
					}
					continue;
				}
				break;
			}

			if (!isStillAuthorized()) return;

			this.phase = `extracting ${source.provider}`;
			const batches = chunkDistilledTurns(unprocessedTurns);

			// An interrupted window resumes from processed turns, which `unprocessedTurns` leaves out.
			for (const batch of batches) {
				const liveConfig = isStillAuthorized();
				if (!liveConfig) return;

				// Prioritize FTS5-relevant existing facts plus latest project-specific memories so
				// superseding decisions always see prior conflicting claims (even past pinned global rows).
				const batchQuery = batch
					.map((t) => t.compact)
					.join(' ')
					.slice(0, 1200);
				const relevantHits = this.store
					.recall(source.userId!, source.projectId, batchQuery, { mode: 'current' }, 15)
					.map((h) => h.memory);
				const recentInScope = this.store
					.list(source.userId!, source.projectId, false)
					.sort(
						(a, b) =>
							Number(b.projectId === source.projectId) - Number(a.projectId === source.projectId) ||
							b.learnedAt - a.learnedAt
					);
				const seenExisting = new Set<string>();
				const existing: ContextualMemory[] = [];
				for (const item of [...relevantHits, ...recentInScope]) {
					if (seenExisting.has(item.id)) continue;
					seenExisting.add(item.id);
					existing.push(item);
					if (existing.length >= 25) break;
				}
				const estInput = this.extractor.estimateInputTokens(source, batch, existing);
				const estOutput = EXTRACTION_MAX_OUTPUT_TOKENS;
				const estDollars =
					liveConfig.mode === 'hosted'
						? (estInput * liveConfig.inputPrice + estOutput * liveConfig.outputPrice) / 1_000_000
						: 0;
				const reservation = this.store.reserveBudget(estInput + estOutput, estDollars, liveConfig);
				if (!reservation) {
					this.error = 'Memory spend or token budget reached';
					this.pause();
					return;
				}

				try {
					const result = await this.extractor.extract(liveConfig, source, batch, existing, {
						isAuthorized: () => Boolean(isStillAuthorized()),
						onUsage: (inputTokens, outputTokens, dollars) => {
							this.store.addUsage(inputTokens, outputTokens, dollars);
						},
					});
					if (!canCommitResult()) return;
					if (result.memories.length > 0) {
						this.store.storeMany(result.memories);
					}
					this.store.markProcessedTurns(
						source.id,
						batch.map((t) => t.evidence.id)
					);
				} finally {
					this.store.releaseBudget(reservation);
				}
			}

			this.store.markProcessedWindow(source.id, windowHash);
			const latestSource = this.store.source(source.id);
			if (latestSource && latestSource.revision === source.revision) {
				this.store.sourceState(source.id, window.cursor, window.complete ? 'complete' : 'pending');
			}
		} catch (err) {
			// A pause or drain cancels a read or a provider retry part-way. The source did not fail, so
			// it stays pending for resume, and a budget message that caused the pause is kept.
			const stopped = !this.processingEnabled() && canCommitResult() !== null;
			const message = sanitizeMemoryProviderError(err);
			const latestSource = this.store.source(source.id);
			if (latestSource && latestSource.revision === source.revision) {
				if (stopped) this.store.sourceState(source.id, cursor, 'pending');
				else this.store.sourceState(source.id, cursor, 'failed', message);
			}
			if (!stopped) this.error = message;
		}
	}

	async remember(
		text: string,
		projectPath: string | undefined,
		kind: ContextualMemory['kind'] = 'preference',
		replaces?: string,
		agentAuthored = false
	): Promise<ContextualMemory> {
		const config = this.store.config();
		await this.prepareVisibility(config);
		if (!this.platformEnabled() || !config.enabled) throw new Error('Pianola memory is disabled');
		const cleaned = redactSecrets(text.trim());
		if (!cleaned || cleaned.length > 16_000) {
			throw new Error('Remember text must contain 1-16000 characters');
		}
		if (projectPath && (await this.policy!.excludesProject(projectPath))) {
			throw new Error('Project is excluded');
		}
		const previous = replaces ? this.store.find(replaces, config.userId) : null;
		if (replaces && !previous) throw new Error('Memory not found');
		// Agents can only propose new facts; they cannot overwrite or supersede authoritative human facts.
		if (agentAuthored && previous && previous.status !== 'proposed') {
			throw new Error('Agents cannot overwrite authoritative memories without human approval');
		}
		// When correcting an existing memory, preserve its original scope (e.g. global stays global
		// even when edited from a project-filtered view).
		const projectId = previous
			? previous.projectId
			: projectPath
				? await historicalProjectIdentity(projectPath)
				: null;

		const now = Date.now();
		const iso = new Date(now).toISOString();
		const id = crypto.randomUUID();
		const memory: ContextualMemory = {
			id,
			userId: config.userId,
			projectId,
			projectPath: previous ? previous.projectPath : projectPath,
			kind: previous?.kind ?? kind,
			text: cleaned,
			rationale: previous ? (agentAuthored ? 'Proposed update by agent' : 'Updated by user') : '',
			alternatives: [],
			support: agentAuthored ? 'unverified' : 'explicit',
			status: agentAuthored ? 'proposed' : 'current',
			validFrom: iso,
			validTo: null,
			learnedAt: now,
			pinned: agentAuthored ? false : (previous?.pinned ?? false),
			evidence: [
				{
					id: sourceHash(`explicit:${id}`),
					sourceId: `explicit:${id}`,
					messageId: id,
					role: agentAuthored ? 'assistant' : 'user',
					text: cleaned,
					timestamp: iso,
					provenance: 'conversation',
					authorship: agentAuthored ? 'assistant' : 'human',
					durability: 'durable',
					attribution: agentAuthored ? 'automated' : 'human',
				},
			],
			related: [],
			supersedes: agentAuthored ? null : (previous?.id ?? null),
		};
		const [saved] = this.store.storeMany([memory]);
		if (!saved) {
			throw new Error('Memory is suppressed by a previous forget');
		}
		return saved;
	}

	async recall(
		query: NonNullable<Extract<MemoryRequest, { action: 'recall' }>['query']>
	): Promise<MemoryPacket> {
		const config = this.store.config();
		await this.prepareVisibility(config);
		if (!this.platformEnabled() || !config.enabled) throw new Error('Pianola memory is disabled');
		if (query.qualify || query.rerank) {
			throw new Error(
				'LLM recall qualification and reranking are not supported in Memory v2 (FTS5 recall runs locally)'
			);
		}
		const projectId = query.projectPath ? await historicalProjectIdentity(query.projectPath) : null;
		if (query.projectPath && (await this.policy!.excludesProject(query.projectPath))) {
			return buildMemoryPacket([], MEMORY_ENGINE_SPACE, query.maxCharacters);
		}
		const intent = query.intent ?? { mode: 'current' };
		const limit = Math.min(Math.max(query.limit ?? 10, 1), 50);
		const hits = this.store.recall(
			config.userId,
			projectId,
			query.query,
			intent,
			limit,
			Boolean(query.allProjects),
			query.states,
			query.category
		);
		const memories = hits.map((h) => h.memory);
		const packet = buildMemoryPacket(memories, MEMORY_ENGINE_SPACE, query.maxCharacters);
		const includedIds = new Set(packet.memories.map((m) => m.id));
		packet.ranking = hits
			.filter((h) => includedIds.has(h.memory.id))
			.map((h) => ({
				id: h.memory.id,
				cosineSimilarity: Number(Math.min(1, h.score).toFixed(4)),
			}));
		return packet;
	}

	async migrateProfiles(): Promise<void> {
		if (this.store.get<boolean>('profilesMigrated')) return;
		const config = this.store.config();
		if (!config.enabled) return;
		let raw: string;
		try {
			raw = await fs.readFile(path.join(this.directory, PIANOLA_PROFILES_FILENAME), 'utf8');
		} catch {
			this.store.set('profilesMigrated', true);
			return;
		}
		try {
			const validated = validatePianolaProfiles(JSON.parse(raw));
			if (validated?.global?.profile?.trim()) {
				await this.remember(validated.global.profile.trim(), undefined, 'preference');
			}
			for (const [proj, entry] of Object.entries(validated?.projects ?? {})) {
				if (entry?.profile?.trim()) {
					await this.remember(entry.profile.trim(), proj, 'project').catch(() => undefined);
				}
			}
		} catch {
			// Ignore malformed legacy profiles.
		}
		this.store.set('profilesMigrated', true);
	}

	async request(req: MemoryRequest): Promise<unknown> {
		switch (req.action) {
			case 'status': {
				await this.prepareVisibility();
				return {
					config: this.store.config(),
					progress: this.store.progress(this.running, this.phase, this.error),
				};
			}
			case 'sources': {
				await this.prepareVisibility();
				const config = this.store.config();
				return this.store.sourceList(config.userId);
			}
			case 'configure': {
				const current = this.store.config();
				const nextMode = req.config.mode ?? current.mode;
				const nextHosted = req.config.hostedProvider ?? current.hostedProvider;
				const nextCli = req.config.cliProvider ?? current.cliProvider;
				const switchingCli =
					nextMode === 'cli' &&
					(current.mode !== 'cli' ||
						(req.config.cliProvider !== undefined &&
							req.config.cliProvider !== current.cliProvider));
				const providerChanged =
					nextMode !== current.mode ||
					(nextMode === 'hosted' && nextHosted !== current.hostedProvider) ||
					(nextMode === 'cli' && nextCli !== current.cliProvider) ||
					(req.config.endpoint !== undefined && req.config.endpoint !== current.endpoint);
				const defaultEndpoint =
					nextMode === 'hosted'
						? nextHosted === 'nan'
							? 'https://api.nan.builders'
							: 'https://api.openai.com'
						: nextMode === 'local'
							? 'http://127.0.0.1:11434'
							: '';
				const merged: MemoryConfig = {
					...current,
					...req.config,
					...(providerChanged && req.config.endpoint === undefined
						? { endpoint: defaultEndpoint }
						: {}),
					...(providerChanged && req.config.hostedConsent === undefined
						? { hostedConsent: false }
						: {}),
					...(switchingCli && req.config.model === undefined ? { model: '' } : {}),
				};
				const resolved = resolveMemoryCliConfig(merged, this.cliProviders());
				this.validateConfig(resolved);
				this.configGeneration++;
				this.store.set('config', resolved);
				await this.prepareVisibility(resolved);
				if (!resolved.enabled) {
					this.stop();
				}
				return {
					config: resolved,
					progress: this.store.progress(this.running, this.phase, this.error),
				};
			}
			case 'discover':
				return this.discover();
			case 'start':
			case 'resume':
				this.start();
				return this.store.progress(this.running, this.phase, this.error);
			case 'pause':
				this.pause();
				return this.store.progress(this.running, this.phase, this.error);
			case 'retry':
				this.error = null;
				this.store.resetFailedSources();
				this.start();
				return this.store.progress(this.running, this.phase, this.error);
			case 'remember':
				return this.remember(
					req.text,
					req.projectPath,
					req.kind ?? 'preference',
					undefined,
					req.actor === 'agent'
				);
			case 'correct':
				return this.remember(
					req.text,
					req.projectPath,
					'preference',
					req.id,
					req.actor === 'agent'
				);
			case 'approve': {
				if (req.actor === 'agent') {
					throw new Error('Agents cannot approve memories without human confirmation');
				}
				const config = this.store.config();
				await this.prepareVisibility(config);
				if (!this.platformEnabled() || !config.enabled)
					throw new Error('Pianola memory is disabled');
				return this.store.approve(config.userId, req.id);
			}
			case 'pin': {
				const config = this.store.config();
				return this.store.pin(config.userId, req.id, req.pinned);
			}
			case 'forget': {
				const config = this.store.config();
				return { forgotten: this.store.forget(config.userId, req.id) };
			}
			case 'list': {
				const config = this.store.config();
				await this.prepareVisibility(config);
				if (!config.enabled) return [];
				const projectId = req.projectPath
					? await historicalProjectIdentity(req.projectPath)
					: undefined;
				return this.store.list(config.userId, projectId, {
					includeHistory: req.includeHistory ?? false,
					includeProposed: req.includeProposed ?? true,
					category: req.category ?? 'all',
					limit: req.limit ?? 300,
				});
			}
			case 'recall':
				return this.recall(req.query);
			case 'evidence': {
				const config = this.store.config();
				await this.prepareVisibility(config);
				if (!this.platformEnabled() || !config.enabled) return [];
				const found = this.store.find(req.id, config.userId);
				return found?.evidence ?? [];
			}
			case 'export': {
				const config = this.store.config();
				await this.prepareVisibility(config);
				return this.store.exportAll(config.userId);
			}
			case 'transport-status':
				return { state: 'ready', activeOwners: 0 };
			case 'transport-drain':
			case 'transport-fence':
				return this.drain();
			case 'transport-activate':
			case 'transport-admit':
				return { state: 'ready', activeOwners: 0 };
		}
	}
}
