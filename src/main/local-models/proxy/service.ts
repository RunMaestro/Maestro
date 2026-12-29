/**
 * The Maestro token proxy's lifecycle: which port it owns, and when it listens.
 *
 * The server (`server.ts`) carries requests and has no opinions. This module
 * decides the things around it:
 *
 * 1. **The port is chosen once and kept.** An agent's stored gateway URL names
 *    the port, so a port that moved between launches would leave every such
 *    agent pointing at nothing (or at whatever took the old one). It is picked
 *    the first time something asks for it (`ensureTokenProxyPort`), written to
 *    `userData/token-proxy.json`, and reused from then on. When that port is
 *    taken at start, the proxy does NOT move: it fails by name.
 * 2. **It listens only while an agent needs it.** `syncTokenProxy()` starts it
 *    when at least one local agent's gateway points at it and stops it when
 *    none do, unless a turn was already given its address: a turn is many
 *    requests over many connections, so a proxy that went away mid-turn would
 *    fail the turn. It then listens until the app quits, which costs one idle
 *    loopback socket. It runs at startup and after every write of the sessions store
 *    (the store raises no change event of its own; see `deferred-writes.ts`),
 *    which every gateway edit goes through. Until a port exists it is a no-op,
 *    so a user who never uses the proxy pays nothing.
 * 3. **A launch never trusts that it is up.** `ensureTokenProxyForGateway()` is
 *    called by the spawn paths that live in this process (desktop, Cue, and
 *    through `applyAgentGatewayToSpawn()` Group Chat and cross-agent consults)
 *    for an agent whose gateway points here. It starts the proxy if needed and, when
 *    it cannot, fails the launch with a message that names the proxy. Without
 *    it a port held by another program would receive the agent's request,
 *    credentials included.
 *
 * 4. **It knows whose request it carries, and how that agent wants it carried.**
 *    A launch in this process gives the agent a base URL with its id in it
 *    (`tokenProxyLaunchGatewayUrl`). The server asks `modeFor` per request,
 *    which reads the agent's stored `tokenProxyMode`, so a mode the user
 *    changes applies to the next request, mid-turn. A request that names no
 *    agent, or an agent that is gone, is a passthrough.
 *
 * 5. **It knows where an agent's background requests go.** The server asks
 *    `backgroundRouteFor` per Anthropic Messages request, which reads the
 *    agent's stored `backgroundRequests`. The target is looked up and made
 *    ready (the Maestro model server started, the model loaded) only for a
 *    request the server has already decided IS a background request, so an
 *    agent's own turn never starts anything. A target that cannot be used
 *    fails that request by name; it is never sent to the provider instead.
 *
 * `maestro-cli send` spawns in the CLI's own process and cannot start anything
 * here. It relies on (2): the proxy is already up while the app is, and with
 * the app closed the agent's connection to the gateway URL is refused, which is
 * the error the user sees. A CLI launch also carries no agent id, so its
 * requests are passthrough and are counted without an agent.
 */

import * as fs from 'fs/promises';
import { randomBytes } from 'crypto';
import * as path from 'path';
import { applyEnvVarMerges } from '../../../shared/agentEnvironment';
import { estimateTokenCount } from '../../../shared/formatters';
import {
	backgroundRequestsUnavailable,
	parseBackgroundRequests,
	type BackgroundRequestsRefusalCode,
} from '../../../shared/local-models/background-requests';
import { endpointServesAnthropicMessages } from '../../../shared/local-models/endpoints';
import { resolveAgentGateway } from '../../../shared/local-models/gateway';
import { placeSubcommandArgs } from '../../../shared/maestro-lib/launch/agent-args';
import type { LaunchPlanAgent } from '../../../shared/maestro-lib/launch/launch-plan';
import { formatRunOnSpec, type RunOnSourceTarget } from '../../../shared/local-models/run-on';
import {
	asStoredTokenProxyMode,
	gatewayPointsAtTokenProxy,
	isTokenProxyRetrievalInEffect,
	isTokenProxyRetrievalOn,
	resolveTokenProxyTarget,
	TOKEN_PROXY_HOST,
	TOKEN_PROXY_NAME,
	TOKEN_PROXY_ROUTES,
	tokenProxyAgentGatewayUrl,
	tokenProxyGatewayUrl,
	validateTokenProxyOriginalLineRange,
	type TokenProxyAgentRow,
	type TokenProxyBlockDetail,
	type TokenProxyOriginalLineRange,
	type TokenProxyRecoveryCaller,
	type TokenProxyRecoveryObservations,
	type TokenProxyRecoveryReadCounts,
	type TokenProxyReport,
	type TokenProxyRequestMode,
	type TokenProxyRouteId,
	type TokenProxyStatus,
} from '../../../shared/local-models/token-proxy';
import { TOKEN_PROXY_HOLDOUT_SETTING_KEY } from '../../../shared/local-models/token-proxy-holdout';
import { isStatsCollectionEnabled } from '../../stats/utils';
import { getSettingsStore } from '../../stores/getters';
import { atomicWriteJson, createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { logger } from '../../utils/logger';
import type { SafeSendFn } from '../../utils/safe-send';
import { captureException } from '../../utils/sentry';
import { isTcpPort, pickFreePort } from '../../utils/tcp-port';
import { localModelsDataDir } from '../paths';
import { resolveSourceCallTarget, type SourceCallTarget } from '../run-on';
import { reportLocalTaskUnavailable } from '../task-notices';
import { compressRequestBody, opensConversation, type LaunchCapability } from './compress';
import {
	getCompressionCache,
	isContentHash,
	MIN_PRUNE_IDLE_MS,
	type CompressionCachePruneResult,
	type CompressionCacheUsage,
} from './compression-cache';
import { findProxyConflicts } from './conflicts';
import { conversationKey, createHoldoutEnrollment } from './holdout';
import { createOpportunityObserver } from './opportunity-observer';
import {
	readRecordedConversation,
	readTokenProxyUsage,
	recordTokenProxyRequest,
} from './request-stats';
import {
	createTokenProxyServer,
	type TokenProxyBackgroundRoute,
	type TokenProxyBackgroundTarget,
	type TokenProxyRequestLog,
	type TokenProxyServer,
	type TokenProxyServerOptions,
} from './server';

const LOG_CONTEXT = '[TokenProxy]';

/** The file that remembers the port, relative to the data dir. */
export const TOKEN_PROXY_STATE_FILE = 'token-proxy.json';

export interface TokenProxyDeps {
	/** The stored agent records (the main-process sessions store). */
	sessions: () => Array<Record<string, unknown>>;
	/** Where the state file lives. Defaults to the Maestro data dir. */
	dataDir?: () => string;
	/** Builds the server. A seam for tests. */
	createServer?: (options: TokenProxyServerOptions) => TokenProxyServer;
	/** Raises the one toast that says the `token-proxy` model could not run. */
	safeSend?: SafeSendFn;
}

export type { TokenProxyStatus };

export type TokenProxyEnsureResult = { ok: true } | { ok: false; error: string };

let deps: TokenProxyDeps | null = null;
let server: TokenProxyServer | null = null;
/** `undefined` until the state file has been read once. */
let knownPort: number | null | undefined;
let lastError: string | null = null;
/**
 * Whether a turn may hold this listener's address: a launch here was given it,
 * or a request arrived (a `maestro-cli` launch reads the stored URL itself, so
 * its requests are the only sign of it). See rule 2 above.
 */
let addressInUse = false;

/** No eviction: at capacity, a new launch retains hash-only recovery. */
const MAX_RECOVERY_LAUNCHES = 256;
let recoveryLaunchGeneration = 0;
const recoveryLaunches = new Map<
	string,
	{
		agentId: string;
		route: string;
		recovery: Readonly<LaunchCapability>;
	}
>();

// Fixed-size process-lifetime observations, not a second request ledger.
// No hash, command, path, agent or session content is retained here.
function emptyRecoveryReadCounts(): TokenProxyRecoveryReadCounts {
	return {
		invocations: 0,
		rangedInvocations: 0,
		recoveredOriginals: 0,
		unavailableBlocks: 0,
		missingOriginals: 0,
		failedReads: 0,
		returnedOriginalBytes: 0,
		returnedOriginalTokenEstimate: 0,
	};
}

// Every caller together, as the counters always were, and the same eight
// counters per caller. A read bumps the total and its caller's part in one step,
// so the two cannot disagree. The total is its own tally, not a sum: a sum of
// two saturated parts would no longer be a safe integer.
const recoveryReadCounters = emptyRecoveryReadCounts();
const recoveryReadsByCaller: Record<TokenProxyRecoveryCaller, TokenProxyRecoveryReadCounts> = {
	mcpRetrieveTool: emptyRecoveryReadCounts(),
	otherReads: emptyRecoveryReadCounts(),
};
const allRecoveryTallies = [
	recoveryReadCounters,
	recoveryReadsByCaller.mcpRetrieveTool,
	recoveryReadsByCaller.otherReads,
];

function countRecoveryRead(
	caller: TokenProxyRecoveryCaller,
	counter: keyof TokenProxyRecoveryReadCounts,
	amount = 1
): void {
	for (const tally of [recoveryReadCounters, recoveryReadsByCaller[caller]]) {
		tally[counter] = Math.min(Number.MAX_SAFE_INTEGER, tally[counter] + amount);
	}
}

/** Read-only snapshot for phase 06; forwarding historical tool text never increments it. */
export function getTokenProxyRecoveryObservations(): TokenProxyRecoveryObservations {
	return {
		...recoveryReadCounters,
		scope: 'process-lifetime' as const,
		coverage: 'canonical-block-reader' as const,
		tokenCountKind: 'character-estimate' as const,
		// Inspection, the CLI (including --compressed) and any other read are one
		// `otherReads` group, so the CLI is not counted on its own.
		// Returned archive text is not proof that a model received it.
		cliInvocations: null,
		modelExposure: 'unknown' as const,
		unobservedRetrievals: 'unknown' as const,
		byCaller: {
			mcpRetrieveTool: { ...recoveryReadsByCaller.mcpRetrieveTool },
			otherReads: { ...recoveryReadsByCaller.otherReads },
		},
		saturated: allRecoveryTallies.some((tally) =>
			Object.values(tally).some((value) => value === Number.MAX_SAFE_INTEGER)
		),
	};
}

/**
 * Where an agent works, read from its stored record: the roots a file it reads
 * must sit under for the opportunity analyzer to compare it with another read.
 */
function workspaceRoots(agentId: string | null): string[] {
	const record = agentId === null ? undefined : agentRecord(agentId);
	return [record?.projectRoot, record?.cwd].filter(
		(root): root is string => typeof root === 'string' && root !== ''
	);
}

// Read opportunities (phase 04), observed on the requests the proxy reads, off
// the forwarding path. Fixed-size tallies; no request text outlives a pass.
const opportunityObserver = createOpportunityObserver({
	rootsFor: workspaceRoots,
	onFailure: (error) => {
		logger.warn(`Read opportunity observation failed: ${error}`, LOG_CONTEXT);
		void captureException(error instanceof Error ? error : new Error(String(error)), {
			operation: 'tokenProxy:observeReadOpportunities',
		});
	},
});

function isHoldoutOn(): boolean {
	return getSettingsStore().get(TOKEN_PROXY_HOLDOUT_SETTING_KEY) === true;
}

// Which conversations the holdout test keeps whole (`holdout.ts`). The setting is
// read per new conversation, so the switch needs no restart.
const holdoutEnrollment = createHoldoutEnrollment({
	isOn: isHoldoutOn,
	recorded: readRecordedConversation,
});

// Every start, stop and port choice runs on one chain: a stop requested while
// a start is still binding must wait for it, not race it.
const lifecycle = createKeyedWriteQueue();
const LIFECYCLE_KEY = 'token-proxy';

/** Point the proxy at the app's stores. Starts nothing. */
export function configureTokenProxy(next: TokenProxyDeps): void {
	recoveryLaunchGeneration++;
	recoveryLaunches.clear();
	deps = next;
}

function stateFilePath(): string {
	return path.join((deps?.dataDir ?? localModelsDataDir)(), TOKEN_PROXY_STATE_FILE);
}

/** The persisted port, or null. Reads the file once per process. */
async function readPort(): Promise<number | null> {
	if (knownPort !== undefined) return knownPort;
	let port: number | null = null;
	try {
		const parsed = JSON.parse(await fs.readFile(stateFilePath(), 'utf-8')) as { port?: unknown };
		if (isTcpPort(parsed?.port)) port = parsed.port;
		else logger.warn(`Ignoring ${TOKEN_PROXY_STATE_FILE}: it holds no usable port`, LOG_CONTEXT);
	} catch (error) {
		// No file is the normal state for a user who has never used the proxy.
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
			logger.warn(`Could not read ${TOKEN_PROXY_STATE_FILE}`, LOG_CONTEXT, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	knownPort = port;
	return port;
}

function agentsPointingAt(port: number): string[] {
	if (!deps) return [];
	const ids: string[] = [];
	for (const record of deps.sessions()) {
		if (typeof record?.gatewayUrl !== 'string') continue;
		if (!gatewayPointsAtTokenProxy(record.gatewayUrl, port)) continue;
		// An agent on an SSH remote cannot reach this machine's loopback, and
		// its launch is refused for it (`gateway-loopback-on-remote`).
		if ((record.sessionSshRemoteConfig as { enabled?: boolean } | undefined)?.enabled === true) {
			continue;
		}
		ids.push(String(record.id));
	}
	return ids;
}

/** The stored record of one agent, or undefined when there is none. */
function agentRecord(agentId: string): Record<string, unknown> | undefined {
	return deps?.sessions().find((record) => record?.id === agentId);
}

/**
 * How one agent's requests are carried, read from its stored record each time
 * so a change applies to the next request. Passthrough for a request that
 * names no agent and for an agent that no longer exists: compression is
 * something an agent asks for, never a default.
 */
function modeFor(agentId: string | null): TokenProxyRequestMode {
	if (agentId === null) return 'passthrough';
	return asStoredTokenProxyMode(agentRecord(agentId)?.tokenProxyMode);
}

/**
 * Whether one stored agent's model may be given the retrieve tool now: it is
 * local, retrieval is on, and the proxy compresses its requests. Read from the
 * stored record each time, so turning the switch off removes the tool from the
 * next `tools/list` and refuses the next call.
 */
export async function agentHasTokenProxyRetrieval(agentId: string): Promise<boolean> {
	const record = agentRecord(agentId);
	if (!record) return false;
	// An agent on an SSH remote cannot reach this machine's loopback proxy.
	if ((record.sessionSshRemoteConfig as { enabled?: boolean } | undefined)?.enabled === true) {
		return false;
	}
	return isTokenProxyRetrievalInEffect({
		retrieval: record.tokenProxyRetrieval,
		gatewayUrl: typeof record.gatewayUrl === 'string' ? record.gatewayUrl : null,
		storedMode: record.tokenProxyMode,
		port: await readPort(),
	});
}

/** Why a source cannot be sent a request, as a background requests refusal. */
const SOURCE_REFUSAL_CODES: Readonly<
	Record<Extract<SourceCallTarget, { ok: false }>['reason'], BackgroundRequestsRefusalCode>
> = {
	missing: 'background-source-missing',
	disabled: 'background-source-disabled',
	'server-failed': 'background-server-failed',
};

/**
 * Make one background target ready for a request: its source looked up, the
 * Maestro model server started when the target is on it, and the source
 * checked for the one route a background request uses.
 */
async function resolveBackgroundTarget(
	target: RunOnSourceTarget
): Promise<TokenProxyBackgroundTarget> {
	const source = await resolveSourceCallTarget(target);
	if (!source.ok) {
		return {
			ok: false,
			error: backgroundRequestsUnavailable(
				SOURCE_REFUSAL_CODES[source.reason],
				target,
				source.endpoint,
				source.detail
			),
		};
	}
	if (!endpointServesAnthropicMessages(source.endpoint)) {
		return {
			ok: false,
			error: backgroundRequestsUnavailable(
				'background-source-not-anthropic',
				target,
				source.endpoint
			),
		};
	}
	return { ok: true, baseUrl: source.endpoint.baseUrl, key: source.key, model: target.model };
}

/**
 * Where one agent's background requests go, read from its stored record each
 * time so a change applies to the next request. Null for a request that names
 * no agent and for an agent that sends them nowhere. A stored value that is
 * not a target still answers with a route, one that fails by name: a setting
 * the user made is never read as "send it to the provider".
 */
function backgroundRouteFor(agentId: string | null): TokenProxyBackgroundRoute | null {
	if (agentId === null) return null;
	const record = agentRecord(agentId);
	const parsed = parseBackgroundRequests(record?.backgroundRequests);
	const toolType = typeof record?.toolType === 'string' ? record.toolType : '';
	if (!parsed.ok) {
		const error = backgroundRequestsUnavailable(
			'background-invalid-target',
			null,
			null,
			parsed.error
		);
		return { toolType, resolve: async () => ({ ok: false, error }) };
	}
	if (!parsed.backgroundRequests) return null;
	const target = parsed.backgroundRequests.target;
	const routedTo = formatRunOnSpec(target);
	return {
		toolType,
		routedTo,
		resolve: () =>
			resolveBackgroundTarget(target).catch((error: unknown) => {
				// A target that cannot be used is an answer, not a throw. A throw
				// means the lookup itself is broken: the server still fails the
				// request by name, and this is how the bug is heard about.
				void captureException(error instanceof Error ? error : new Error(String(error)), {
					operation: 'tokenProxy:resolveBackgroundTarget',
					agentId,
					routedTo,
				});
				throw error;
			}),
	};
}

function logRequest(entry: TokenProxyRequestLog): void {
	const compression = entry.compression;
	const background = entry.background;
	const data = {
		route: entry.route,
		kind: entry.kind,
		agentId: entry.agentId,
		mode: entry.mode,
		method: entry.method,
		path: entry.path,
		status: entry.status,
		requestBytes: entry.requestBytes,
		sentBytes: entry.sentBytes,
		responseBytes: entry.responseBytes,
		durationMs: entry.durationMs,
		outcome: entry.outcome,
		...(compression
			? {
					compression: {
						skipped: compression.skipped,
						error: compression.error,
						changed: compression.changed,
						addedLatencyMs: compression.addedLatencyMs,
						originalTokens: compression.originalTokens,
						sentTokens: compression.sentTokens,
						compressed: compression.stats?.compressed,
						cacheHits: compression.stats?.cacheHits,
					},
				}
			: {}),
		...(background
			? {
					routedTo: background.routedTo,
					background: {
						skipped: background.skipped,
						error: background.error,
						addedLatencyMs: background.addedLatencyMs,
					},
				}
			: {}),
	};
	if (compression?.skipped === 'failed') {
		logger.warn(
			`${TOKEN_PROXY_NAME} could not compress a request and sent it as it arrived: ${compression.error ?? 'unknown error'}`,
			LOG_CONTEXT,
			data
		);
	}
	if (entry.outcome === 'upstream-failed' || entry.outcome === 'unknown-route') {
		logger.warn(entry.error ?? `${TOKEN_PROXY_NAME} failed a request`, LOG_CONTEXT, data);
		return;
	}
	if (background?.skipped === 'failed') {
		logger.warn(
			`${TOKEN_PROXY_NAME} could not read a request for background routing and sent it to the provider: ${background.error ?? 'unknown error'}`,
			LOG_CONTEXT,
			data
		);
	}
	logger.info(
		`${entry.method} /${entry.route}${entry.path} -> ${entry.status}: ${entry.sentBytes} bytes sent, ${entry.responseBytes} bytes received${background?.routedTo ? `, routed to ${background.routedTo}` : ''}`,
		LOG_CONTEXT,
		data
	);
}

/** Why a start on `port` failed, as the end of a sentence. */
function startFailureReason(port: number, error: unknown): string {
	if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
		return `another program is using ${TOKEN_PROXY_HOST}:${port}. Quit that program, or clear the gateway on the agents that point at this port`;
	}
	return error instanceof Error ? error.message : String(error);
}

/** Listen on `port`. Throws with the reason; records it as `lastError`. */
async function start(port: number): Promise<void> {
	if (server) return;
	let next: TokenProxyServer;
	try {
		next = (deps?.createServer ?? createTokenProxyServer)({
			onRequest: (entry) => {
				logRequest(entry);
				recordTokenProxyRequest(entry);
			},
			observe: (request) => opportunityObserver.observe(request),
			// Asked as each request arrives, before it is answered.
			modeFor: (agentId) => {
				addressInUse = true;
				return modeFor(agentId);
			},
			backgroundRouteFor,
			recoveryFor: (target) => {
				const launch = target.launchBinding
					? recoveryLaunches.get(target.launchBinding)
					: undefined;
				if (!launch || launch.agentId !== target.agentId || launch.route !== target.route)
					return undefined;
				if (launch.recovery.kind === 'mcp-retrieve-tool') {
					// The launch was given the tool, AND the switch is still on: a
					// switch turned off mid-launch refuses the next call, so its
					// requests must not get blocks only the tool could bring back.
					const record = agentRecord(launch.agentId);
					return record && isTokenProxyRetrievalOn(record.tokenProxyRetrieval)
						? { ...launch.recovery }
						: undefined;
				}
				if (launch.recovery.dataDir !== localModelsDataDir()) {
					recoveryLaunches.delete(target.launchBinding!);
					return undefined;
				}
				return { ...launch.recovery };
			},
			holdoutFor: ({ route, kind, headers, body }) => {
				const key = conversationKey(route, headers);
				if (key === null) return null;
				const arm = holdoutEnrollment.armOf(key, () => opensConversation(kind, body));
				return { conversationKey: key, arm };
			},
			compress: (kind, body, { early, recovery }) =>
				compressRequestBody(kind, body, {
					early,
					...(recovery ? { recovery } : {}),
					onModelUnavailable: (verdict) =>
						reportLocalTaskUnavailable({
							safeSend: deps?.safeSend,
							taskId: 'token-proxy',
							verdict,
						}),
				}),
		});
		await next.listen(port);
	} catch (error) {
		lastError = startFailureReason(port, error);
		logger.error(`${TOKEN_PROXY_NAME} could not start: ${lastError}`, LOG_CONTEXT);
		throw new Error(lastError);
	}
	server = next;
	lastError = null;
	logger.info(`${TOKEN_PROXY_NAME} listening on ${TOKEN_PROXY_HOST}:${port}`, LOG_CONTEXT);
	schedulePrune();
}

/** The first prune waits for startup to settle; later ones run once a day. */
const PRUNE_FIRST_DELAY_MS = 60 * 1000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let pruneTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Prune the compression cache while the proxy listens (it only grows then):
 * soon after a start, then daily. A failed prune is logged and retried at the
 * next interval; it never touches a request.
 */
function schedulePrune(): void {
	if (pruneTimer) return;
	const run = (delay: number): void => {
		pruneTimer = setTimeout(() => {
			void getCompressionCache()
				.prune()
				.catch((error: unknown) => {
					logger.warn(`${TOKEN_PROXY_NAME} cache prune failed: ${String(error)}`, LOG_CONTEXT);
				})
				.finally(() => {
					if (pruneTimer) run(PRUNE_INTERVAL_MS);
				});
		}, delay);
		pruneTimer.unref?.();
	};
	run(PRUNE_FIRST_DELAY_MS);
}

function cancelPrune(): void {
	if (pruneTimer) clearTimeout(pruneTimer);
	pruneTimer = null;
}

/** What the compression cache holds, for `maestro-cli models proxy cache`. */
export function getTokenProxyCacheUsage(): Promise<CompressionCacheUsage> {
	return getCompressionCache().usage();
}

/**
 * Prune the compression cache now, for `maestro-cli models proxy cache prune`.
 * `olderThanMs` lowers the idle limit; it is never below the floor that keeps a
 * live conversation's entries ({@link MIN_PRUNE_IDLE_MS}).
 */
export function pruneTokenProxyCache(options: {
	olderThanMs?: unknown;
}): Promise<CompressionCachePruneResult> {
	const { olderThanMs } = options;
	if (
		olderThanMs !== undefined &&
		(typeof olderThanMs !== 'number' || !Number.isFinite(olderThanMs) || olderThanMs < 0)
	) {
		throw new Error('The idle limit is a non-negative number of milliseconds.');
	}
	return getCompressionCache().prune(
		olderThanMs === undefined ? {} : { maxIdleMs: Math.max(MIN_PRUNE_IDLE_MS, olderThanMs) }
	);
}

/**
 * Stop listening. The port is released at once; a request in flight finishes
 * unless `force` is set. The turn it belongs to does not: its next connection
 * is refused, so a caller that is not shutting down checks `addressInUse`.
 */
async function stop(force: boolean): Promise<void> {
	cancelPrune();
	recoveryLaunchGeneration++;
	recoveryLaunches.clear();
	const closing = server;
	if (!closing) return;
	server = null;
	addressInUse = false;
	logger.info(`${TOKEN_PROXY_NAME} stopped`, LOG_CONTEXT);
	const drained = closing.close({ force });
	if (force) await drained;
	else void drained;
}

/**
 * The proxy's port, chosen and persisted on the first call. This is the only
 * function that creates the state file: call it when the user asks for the
 * proxy's address, not at startup.
 */
export function ensureTokenProxyPort(): Promise<number> {
	return lifecycle.enqueue(LIFECYCLE_KEY, async () => {
		const existing = await readPort();
		if (existing !== null) return existing;
		const port = await pickFreePort(TOKEN_PROXY_HOST);
		await atomicWriteJson(stateFilePath(), { port });
		knownPort = port;
		logger.info(`${TOKEN_PROXY_NAME} will use port ${port}`, LOG_CONTEXT);
		return port;
	});
}

/**
 * Bring the listener in line with the stored agents: up when at least one
 * local agent's gateway points at the proxy, down when none do and no turn was
 * given its address. Never throws:
 * a failed start is logged and reported by `getTokenProxyStatus()`, and the
 * launch that needs the proxy fails by name in `ensureTokenProxyForGateway()`.
 */
export function syncTokenProxy(): Promise<void> {
	return lifecycle.enqueue(LIFECYCLE_KEY, async () => {
		const port = await readPort();
		if (port === null) return;
		if (agentsPointingAt(port).length === 0) {
			if (!addressInUse) await stop(false);
			return;
		}
		try {
			await start(port);
		} catch {
			// Recorded and logged by start().
		}
	});
}

/**
 * Called by a launch whose agent has a gateway. A gateway that is not the
 * Maestro proxy is none of this module's business (`ok`). One that is gets a
 * running proxy or a failure that names it; the caller must then refuse the
 * launch rather than send the turn to a port the proxy does not hold.
 */
export function ensureTokenProxyForGateway(gatewayUrl: string): Promise<TokenProxyEnsureResult> {
	return lifecycle.enqueue(LIFECYCLE_KEY, async (): Promise<TokenProxyEnsureResult> => {
		const port = await readPort();
		if (port === null || !gatewayPointsAtTokenProxy(gatewayUrl, port)) return { ok: true };
		try {
			await start(port);
			addressInUse = true;
			return { ok: true };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				error: `This agent's Local Models gateway (${gatewayUrl}) is the ${TOKEN_PROXY_NAME}, which could not start: ${reason}. The turn was not sent.`,
			};
		}
	});
}

/**
 * The base URL to give one agent's process for a launch: its stored gateway,
 * with the agent in front of the route when that gateway is the Maestro proxy
 * (`tokenProxyAgentGatewayUrl`). Any other gateway, and no gateway, come back
 * as they were. Reads the port; never chooses one.
 */
export async function tokenProxyLaunchGatewayUrl(
	agentId: string | undefined,
	gatewayUrl: string | undefined
): Promise<string | undefined> {
	if (!agentId || !gatewayUrl) return gatewayUrl;
	const port = await readPort();
	return port === null ? gatewayUrl : tokenProxyAgentGatewayUrl(gatewayUrl, port, agentId);
}

/** Bounded syntax of one capability; the host proves what it means. */
function isRegistrableCapability(recovery: LaunchCapability | undefined): boolean {
	if (recovery?.kind === 'mcp-retrieve-tool') return true;
	return (
		recovery?.kind === 'local-posix-cli' &&
		isContentHash(recovery.environmentId) &&
		recovery.environmentId.length === 64 &&
		[recovery.runtimePath, recovery.cliPath, recovery.dataDir].every(
			(value) => typeof value === 'string' && value.length <= 2048
		) &&
		recovery.dataDir === localModelsDataDir()
	);
}

/**
 * Main-process-only registration of what one launch was given. Never expose it
 * over IPC/HTTP. Starts nothing, persists nothing; the proxy must already be
 * running (`ensureTokenProxyForGateway()`), or there is nothing to bind to.
 * The launch owner must release on exit, failed spawn or any change to the
 * proven execution environment.
 *
 * - `mcp-retrieve-tool`: the spawn injected the MCP bridge that offers
 *   `retrieve_compressed_original` to this launch (`handle-spawn.ts`). Its
 *   early-mode requests are decided with the `full` profile.
 * - `local-posix-cli`: a caller proved the launch's shell, CLI and archive
 *   visibility. No launch caller supplies it (03.4b3, superseded by the tool).
 */
export function registerTokenProxyRecoveryLaunch(
	agentId: string,
	gatewayUrl: string,
	recovery: LaunchCapability
): Promise<{ gatewayUrl: string; release: () => void } | null> {
	const generation = recoveryLaunchGeneration;
	return lifecycle.enqueue(LIFECYCLE_KEY, async () => {
		const port = await readPort();
		if (
			generation !== recoveryLaunchGeneration ||
			!server ||
			port === null ||
			recoveryLaunches.size >= MAX_RECOVERY_LAUNCHES ||
			!agentId ||
			agentId.length > 256 ||
			/[\x00-\x1f\x7f]/.test(agentId) ||
			!isRegistrableCapability(recovery) ||
			!gatewayPointsAtTokenProxy(gatewayUrl, port)
		)
			return null;
		const source = new URL(gatewayUrl);
		if (
			source.protocol !== 'http:' ||
			source.username ||
			source.password ||
			source.search ||
			source.hash
		)
			return null;
		const binding = randomBytes(32).toString('hex');
		if (recoveryLaunches.has(binding)) return null;
		const url = tokenProxyAgentGatewayUrl(gatewayUrl, port, agentId, binding);
		const parsed = new URL(url);
		const target = resolveTokenProxyTarget('POST', parsed.pathname);
		if (
			!target.ok ||
			target.agentId !== agentId ||
			target.launchBinding !== binding ||
			parsed.search ||
			parsed.hash ||
			parsed.username ||
			parsed.password ||
			!Object.values(TOKEN_PROXY_ROUTES).some(
				(route) => route.gatewayPath === `/${target.route}${target.path}`
			)
		)
			return null;
		recoveryLaunches.set(binding, {
			agentId,
			route: target.route,
			recovery: Object.freeze(
				recovery.kind === 'mcp-retrieve-tool'
					? { kind: recovery.kind }
					: {
							kind: recovery.kind,
							environmentId: recovery.environmentId,
							runtimePath: recovery.runtimePath,
							cliPath: recovery.cliPath,
							dataDir: recovery.dataDir,
						}
			),
		});
		return {
			gatewayUrl: url,
			release: () => {
				recoveryLaunches.delete(binding);
			},
		};
	});
}

export interface SpawnGatewayInput {
	/** The Maestro agent whose stored gateway applies. */
	agentId: string;
	/** That agent's provider, e.g. `claude-code`. */
	toolType: string;
	/**
	 * The provider's definition: its batch subcommand places the gateway's
	 * subcommand arguments, and its default variables are what a config
	 * document merge builds on when the agent sets none (OpenCode).
	 */
	agent?: Pick<LaunchPlanAgent, 'batchModePrefix' | 'defaultEnvVars'> | null;
	/** The arguments the spawn was about to use. */
	args: string[];
	/** The agent's effective custom vars; a base-URL variable set here wins. */
	customEnvVars?: Record<string, string>;
	/** The SSH remote the process runs on, when it runs on one. */
	remote?: { name: string } | null;
}

export type SpawnGatewayResult =
	| {
			ok: true;
			args: string[];
			customEnvVars: Record<string, string> | undefined;
			/** What was applied, or null when the agent has no gateway in effect. */
			gateway: { envVar: string; url: string } | null;
	  }
	| { ok: false; error: string };

/**
 * Apply an agent's Local Models gateway to a spawn that does not build a launch
 * plan (a Group Chat participant, a cross-agent consult). The same three steps
 * the plan-based paths take, in one call so a new spawn site cannot do two of
 * them: give the proxy the agent's id, resolve the gateway with the same rules
 * (`resolveAgentGateway`), and make sure the proxy is up before the turn goes
 * to its port. A gateway that cannot be used comes back as an error the caller
 * must refuse the spawn with; it never falls back to a direct connection.
 */
export async function applyAgentGatewayToSpawn(
	input: SpawnGatewayInput
): Promise<SpawnGatewayResult> {
	const unchanged: SpawnGatewayResult = {
		ok: true,
		args: input.args,
		customEnvVars: input.customEnvVars,
		gateway: null,
	};
	const stored = agentRecord(input.agentId)?.gatewayUrl;
	if (typeof stored !== 'string' || stored.trim() === '') return unchanged;

	const gateway = resolveAgentGateway({
		toolType: input.toolType,
		gatewayUrl: await tokenProxyLaunchGatewayUrl(input.agentId, stored),
		userEnvVars: input.customEnvVars,
		remote: input.remote ?? null,
	});
	if (gateway.kind === 'refused') return { ok: false, error: gateway.message };
	if (gateway.kind !== 'inject') return unchanged;

	const proxy = await ensureTokenProxyForGateway(gateway.url);
	if (!proxy.ok) return { ok: false, error: proxy.error };
	const customEnvVars = { ...(input.customEnvVars ?? {}), ...gateway.envVars };
	// The spawn puts these over the provider's defaults, so a config document
	// (OpenCode's inline config) is built here from the default it will cover.
	applyEnvVarMerges(customEnvVars, gateway.envVarMerges, input.agent?.defaultEnvVars);
	return {
		ok: true,
		// A global option: ahead of the agent's own arguments, subcommand
		// included. A subcommand option: right after the subcommand.
		args: [
			...gateway.args,
			...placeSubcommandArgs(input.agent, input.args, gateway.subcommandArgs),
		],
		customEnvVars,
		gateway: { envVar: gateway.envVar, url: gateway.url },
	};
}

/** What the proxy is doing now. Reads only; never chooses a port. */
export async function getTokenProxyStatus(): Promise<TokenProxyStatus> {
	const port = await readPort();
	let gatewayUrls: TokenProxyStatus['gatewayUrls'] = null;
	if (port !== null) {
		const urls = {} as Record<TokenProxyRouteId, string>;
		for (const route of Object.keys(TOKEN_PROXY_ROUTES) as TokenProxyRouteId[]) {
			urls[route] = tokenProxyGatewayUrl(port, route);
		}
		gatewayUrls = urls;
	}
	return {
		port,
		running: server !== null,
		agentIds: port === null ? [] : agentsPointingAt(port),
		lastError,
		gatewayUrls,
	};
}

/**
 * The proxy's whole picture, for the Gateway section and `maestro-cli models
 * proxy status`: the listener, the agents on it with their mode, what it
 * carried lately, the blocks it last shortened, the read opportunities it
 * observed, the originals read back since the app started, and the settings that
 * send an agent's traffic past it. The opportunities
 * are potential only, and the reads are a process-lifetime count that belongs to
 * no range; both are separate from the others. Reads only.
 */
export async function getTokenProxyReport(): Promise<TokenProxyReport> {
	const status = await getTokenProxyStatus();
	const agents: TokenProxyAgentRow[] = [];
	const records: Array<Record<string, unknown>> = [];
	for (const id of status.agentIds) {
		const record = agentRecord(id);
		if (!record) continue;
		records.push(record);
		agents.push({
			id,
			name: typeof record.name === 'string' ? record.name : id,
			toolType: typeof record.toolType === 'string' ? record.toolType : '',
			mode: asStoredTokenProxyMode(record.tokenProxyMode),
			gatewayUrl: String(record.gatewayUrl),
		});
	}
	return {
		status,
		agents,
		...readTokenProxyUsage(),
		readOpportunities: opportunityObserver.snapshot(),
		recovery: getTokenProxyRecoveryObservations(),
		holdout: { on: isHoldoutOn(), recording: isStatsCollectionEnabled(getSettingsStore()) },
		conflicts: status.port === null ? [] : await findProxyConflicts(records, status.port),
	};
}

/**
 * Both sides of one compressed block, from the content-addressed cache: what
 * the agent sent and what went out in its place. Null for a hash the cache
 * holds no compressed verdict for. `hash` arrives over IPC and the CLI, so it
 * is checked before it is used as a path. A range selects original lines only;
 * the replacement and token totals still describe the entire frozen block.
 *
 * Every read is counted (`getTokenProxyRecoveryObservations()`), in the total
 * and under its caller. Only the retrieve tool says who it is
 * (`{ caller: 'mcpRetrieveTool' }`); a read that names no caller is counted as
 * `otherReads`, whose actor is unknown. The IPC and WebSocket routes that
 * inspect a block never pass the option, and nothing they receive can set it.
 */
export async function readTokenProxyBlock(
	hash: unknown,
	range?: TokenProxyOriginalLineRange,
	options: { caller?: TokenProxyRecoveryCaller } = {}
): Promise<TokenProxyBlockDetail | null> {
	if (!isContentHash(hash)) {
		throw new Error(
			'A compressed block is named by its SHA-256 hash: 64 lowercase hex characters.'
		);
	}
	const requested = range === undefined ? undefined : validateTokenProxyOriginalLineRange(range);
	const caller: TokenProxyRecoveryCaller =
		options.caller === 'mcpRetrieveTool' ? 'mcpRetrieveTool' : 'otherReads';
	countRecoveryRead(caller, 'invocations');
	if (requested !== undefined) countRecoveryRead(caller, 'rangedInvocations');
	try {
		const cache = getCompressionCache();
		const verdict = await cache.read(hash);
		if (!verdict || verdict.outcome !== 'compressed') {
			countRecoveryRead(caller, 'unavailableBlocks');
			return null;
		}
		const original = requested === undefined ? await cache.readOriginal(hash) : undefined;
		const ranged = requested === undefined ? undefined : await cache.readOriginal(hash, requested);
		const text = requested === undefined ? (original ?? null) : (ranged?.text ?? null);
		if (text === null) countRecoveryRead(caller, 'missingOriginals');
		else {
			countRecoveryRead(caller, 'recoveredOriginals');
			countRecoveryRead(caller, 'returnedOriginalBytes', Buffer.byteLength(text, 'utf8'));
			countRecoveryRead(caller, 'returnedOriginalTokenEstimate', estimateTokenCount(text));
		}
		return {
			hash,
			original: text,
			...(requested === undefined ? {} : { originalRange: ranged?.range ?? null }),
			compressed: verdict.text,
			originalTokens: verdict.originalTokens,
			compressedTokens: verdict.compressedTokens,
			compressors: [...verdict.compressors],
			createdAt: verdict.createdAt,
		};
	} catch (error) {
		countRecoveryRead(caller, 'failedReads');
		throw error;
	}
}

/** Stop the proxy and cut what it is carrying. For app shutdown and tests. */
export function stopTokenProxy(): Promise<void> {
	return lifecycle.enqueue(LIFECYCLE_KEY, () => stop(true));
}

/** Forget everything, so each test starts from a process that never ran it. */
export async function resetTokenProxyForTests(): Promise<void> {
	await stopTokenProxy();
	deps = null;
	knownPort = undefined;
	lastError = null;
	for (const tally of allRecoveryTallies) Object.assign(tally, emptyRecoveryReadCounts());
	holdoutEnrollment.reset();
	await opportunityObserver.idle();
	opportunityObserver.reset();
}
