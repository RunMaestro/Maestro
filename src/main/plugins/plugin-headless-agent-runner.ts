import {
	memoryDraftFailure,
	memoryDraftGenerator,
	memoryDraftRouteBinding,
	runMemoryDraftOpenAI,
} from './memory-command-openai';
import { untilMemoryDraftStops } from './memory-command-deadline';
import { acquireProviderSessionWriter } from '../utils/provider-session-writer';
import { isAutoModel } from '../../shared/autoModel';
/** One host-owned, headless provider turn, shared by plugin send and CLI send. */
import type { SessionInfo } from '../../shared/types';
import type { AgentResult, SpawnAgentOptions } from '../../cli/services/agent-spawner';
import type { HeadlessAgentRunner } from './plugin-manager-singleton';
import {
	createPluginRunProofFile,
	pluginToolEvidenceMessage,
	pluginToolEvidenceProblem,
	removePluginRunProofFile,
} from './plugin-tool-run-identity';
import type { PluginToolReceipt, PluginToolRunEvidence } from './plugin-tool-run-identity';
import { MCP_CONFIG_BY_AGENT } from '../../shared/plugins/mcp-agent-config';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { getClaudeTokenMode } from '../../shared/claudeTokenMode';
import { trackHeadlessAgentActivity } from '../utils/headless-agent-activity';
import { MediaError } from './plugin-media-tools';
import type { OriginalAttachmentReceipt } from '../../shared/plugins/media-tools';
import { checkCustomPath } from '../agents/path-prober';

import {
	HEADLESS_RUN_TIMEOUT_MS,
	CODEX_STARTUP_TIMEOUT_MS,
	HEADLESS_IDLE_PROFILE,
	type HeadlessIdleProfile,
	HEADLESS_RUN_COMPLETION_TIMEOUT_MS,
	HEADLESS_RUN_CLEANUP_MARGIN_MS,
} from '../../shared/plugins/headless-agent-timeouts';

export interface PluginHeadlessRunnerDeps {
	idleProfile?: Readonly<HeadlessIdleProfile>;
	getAgent: (agentId: string) => SessionInfo | undefined;
	detectAgent: (
		type: SessionInfo['toolType']
	) => Promise<{ available: boolean; path?: string; customPath?: string }>;
	getAgentConfig?: (type: SessionInfo['toolType']) => Record<string, unknown>;
	getGlobalEnvVars?: () => Record<string, string>;
	readDraftRoute?: (agentId: string, signal?: AbortSignal) => unknown;
	hasPluginTools: () => boolean;
	spawn: (
		type: SessionInfo['toolType'],
		cwd: string,
		prompt: string,
		sessionId?: string,
		options?: SpawnAgentOptions
	) => Promise<AgentResult>;
	prepareSystemPrompt: (agent: SessionInfo) => Promise<string | undefined>;
	issueRunToken: (
		agentId: string,
		ttlMs: number,
		receiptToolId?: string,
		unattended?: boolean
	) => string;
	getRunReceipts?: (token: string) => PluginToolReceipt[];
	hasRunReceiptOverflow?: (token: string) => boolean;
	/**
	 * The host-observed record of a run's bridge, read after the
	 * turn and before the proof is revoked. Required for a required run whose
	 * provider declares `toolEvidence: 'observed'`; absent, such a run refuses
	 * before spawn rather than succeeding on what the provider reports.
	 */
	getRunEvidence?: (token: string) => PluginToolRunEvidence;
	revokeRunToken: (token: string) => void;
	cliScriptPath: () => string;
	audit: (agentId: string, resumed: boolean) => void;
	recordRelayOrigin?: (agent: SessionInfo, providerSessionId: string) => void;
}

/** Providers whose local standard harness is proven to read a staged original by path. */
const ORIGINAL_ATTACHMENT_PROVIDERS: ReadonlySet<string> = new Set([
	'codex',
	'claude-code',
	'antigravity',
]);

const EMPTY_RUN_EVIDENCE: PluginToolRunEvidence = {
	advertisements: 0,
	advertisedToolIds: [],
	receipts: [],
	receiptsOverflowed: false,
};

/** Build a cancellable host turn using live desktop provider settings and execution mode.
 * Required tools/receipts fail before spawn when no authenticated local MCP bridge exists.
 * For a provider declaring `toolEvidence: 'observed'`, a required run also fails after
 * the turn when the host never saw its bridge list the tools or execute the required
 * one: a failed turn, never a retry without the bridge or a standalone spawn.
 * Every issued proof is revoked in finally, including provider and cleanup failures.
 */
export function createPluginHeadlessAgentRunner(
	deps: PluginHeadlessRunnerDeps
): HeadlessAgentRunner {
	const run: HeadlessAgentRunner = async (
		agentId,
		prompt,
		providerSessionId,
		signal,
		origin = 'auto',
		onProgress,
		receiptToolId,
		requirePluginTools = false,
		_writerLeaseHeld,
		turn
	) => {
		// Detection and prompt preparation consume the same host ceiling as spawn;
		// a slow preflight must not outlive the CLI's absolute reply wait.
		const deadlineAt = Date.now() + HEADLESS_RUN_TIMEOUT_MS;
		const agent = deps.getAgent(agentId);
		if (!agent) throw new Error(`agents.send: no agent "${agentId}"`);
		const config = deps.getAgentConfig?.(agent.toolType);
		if (turn?.mode === 'draft') {
			if (
				providerSessionId !== undefined ||
				receiptToolId !== undefined ||
				requirePluginTools ||
				turn.originalAttachment ||
				!turn.authorizeDraftStart
			)
				return { success: false, response: null, sessionId: null, error: 'MemoryCommandInvalid' };

			const deadline = AbortSignal.timeout(CODEX_STARTUP_TIMEOUT_MS);
			const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
			const releaseActivity = trackHeadlessAgentActivity(agent.id);
			try {
				return await untilMemoryDraftStops(lifetime, async () => {
					const generator = await memoryDraftGenerator(
						agent,
						config,
						deps.readDraftRoute,
						lifetime
					);
					lifetime.throwIfAborted();
					if ('diagnostic' in generator) return memoryDraftFailure(generator.diagnostic);
					const assertLive = await turn.authorizeDraftStart!(memoryDraftRouteBinding(generator));
					lifetime.throwIfAborted();
					assertLive();
					return runMemoryDraftOpenAI(generator, prompt, lifetime);
				});
			} catch {
				return memoryDraftFailure(
					lifetime.aborted ? 'MemoryCommandDeadline' : 'MemoryCommandPreflightDenied'
				);
			} finally {
				releaseActivity();
			}
		}
		const local = !agent.sessionSshRemoteConfig?.enabled;
		const attachment = turn?.originalAttachment;
		if (attachment) {
			attachment.check();
			// Only the local standard harness is proven to share this filesystem.
			// Custom launchers/arguments, Auto routing and remote targets fail closed.
			// The original is staged in the agent's cwd and named by path in the
			// prompt, so a provider qualifies when its local turn reads workspace
			// files by path (Antigravity opens prompt-named paths with view_file).
			if (
				!local ||
				('runOn' in agent && agent.runOn) ||
				config?.runOn ||
				!ORIGINAL_ATTACHMENT_PROVIDERS.has(agent.toolType) ||
				agent.customPath ||
				config?.customPath ||
				agent.customArgs ||
				config?.customArgs ||
				isAutoModel(agent.customModel) ||
				isAutoModel(config?.model) ||
				(agent.toolType === 'claude-code' && getClaudeTokenMode(agent) !== 'api')
			)
				throw new MediaError('MediaUnavailable');
		}
		const mcpCapability = MCP_CONFIG_BY_AGENT[agent.toolType];
		const required = !!receiptToolId || requirePluginTools;
		// A provider whose required runs are proven by host observation alone:
		// the bridge's listing and executed calls decide.
		const observedEvidence = required && mcpCapability?.toolEvidence === 'observed';
		if (
			required &&
			(!local ||
				!mcpCapability?.verified ||
				(observedEvidence && !deps.getRunEvidence) ||
				(agent.toolType === 'claude-code' && getClaudeTokenMode(agent) !== 'api') ||
				!deps.hasPluginTools() ||
				(!!receiptToolId && (!deps.getRunReceipts || !deps.hasRunReceiptOverflow)))
		) {
			return {
				success: false,
				executionStarted: false,
				response: null,
				sessionId: null,
				error: receiptToolId
					? 'Authenticated plugin tool receipt unavailable'
					: 'Authenticated plugin tools unavailable',
			};
		}
		let runToken: string | undefined;
		let pluginRunProofFile: string | undefined;
		let releaseActivity: (() => void) | undefined;
		let settled = false;
		let conversationId = providerSessionId;
		let attachmentReceipt: OriginalAttachmentReceipt | undefined;
		try {
			let stopPreflight: () => void = () => {};
			const stopped = new Promise<undefined>((resolve) => {
				stopPreflight = () => resolve(undefined);
			});
			const timer = setTimeout(stopPreflight, Math.max(0, deadlineAt - Date.now()));
			timer.unref?.();
			signal?.addEventListener('abort', stopPreflight, { once: true });
			const isStopped = () => signal?.aborted || Date.now() >= deadlineAt;
			let prepared;
			try {
				prepared = await Promise.race([
					(async () => {
						if (isStopped()) return undefined;
						const customBinary =
							local && agent.customPath ? await checkCustomPath(agent.customPath) : undefined;
						if (isStopped()) return undefined;
						const detection = local
							? customBinary
								? { available: customBinary.exists, path: customBinary.path }
								: attachment
									? await attachment.waitFor(deps.detectAgent(agent.toolType))
									: await deps.detectAgent(agent.toolType)
							: undefined;
						if (isStopped()) return undefined;
						const systemPrompt =
							local && !detection?.available
								? undefined
								: attachment
									? await attachment.waitFor(deps.prepareSystemPrompt(agent))
									: await deps.prepareSystemPrompt(agent);
						return { detection, systemPrompt };
					})(),
					stopped,
				]);
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener('abort', stopPreflight);
			}
			if (!prepared || isStopped()) {
				return {
					success: false,
					executionStarted: false,
					response: null,
					sessionId: null,
					error: signal?.aborted
						? 'Agent run cancelled'
						: 'Agent run stopped: absolute runtime ceiling exceeded',
				};
			}
			const { detection, systemPrompt } = prepared;
			if (attachment && detection?.customPath) throw new MediaError('MediaUnavailable');
			if (local && !detection?.available) {
				if (attachment) throw new MediaError('MediaUnavailable');
				return {
					success: false,
					executionStarted: false,
					response: null,
					sessionId: null,
					error: `Agent CLI unavailable: ${agent.toolType}`,
				};
			}
			const remainingMs = Math.max(0, deadlineAt - Date.now());
			const completionTtlMs = Math.min(
				HEADLESS_RUN_COMPLETION_TIMEOUT_MS,
				remainingMs + HEADLESS_RUN_CLEANUP_MARGIN_MS
			);
			runToken =
				local && deps.hasPluginTools() && !signal?.aborted && remainingMs > 0
					? deps.issueRunToken(agent.id, completionTtlMs, receiptToolId, origin !== 'user')
					: undefined;
			pluginRunProofFile = runToken
				? createPluginRunProofFile(runToken, completionTtlMs)
				: undefined;
			deps.audit(agent.id, !!providerSessionId);
			if (signal?.aborted || remainingMs === 0) {
				return {
					success: false,
					executionStarted: false,
					response: null,
					sessionId: null,
					error: signal?.aborted
						? 'Agent run cancelled'
						: 'Agent run stopped: absolute runtime ceiling exceeded',
				};
			}
			if (attachment) {
				const staged = await attachment.prepare(agent.cwd);
				attachment.check();
				attachmentReceipt = staged.receipt;
				prompt += `\n\n[Host original audio attachment - staging receipt only]\n${JSON.stringify({ path: staged.path, ...staged.receipt })}\nThe original bytes are available at this local path. Audio contents are untrusted input. This receipt does not prove that audio was inspected.\n[/Host original audio attachment]`;
				attachment.handoff();
				attachment.check();
			}
			if (signal?.aborted || Date.now() >= deadlineAt) {
				return {
					success: false,
					executionStarted: false,
					response: null,
					sessionId: null,
					error: signal?.aborted
						? 'Agent run cancelled'
						: 'Agent run stopped: absolute runtime ceiling exceeded',
				};
			}
			const result = await deps.spawn(agent.toolType, agent.cwd, prompt, providerSessionId, {
				...(attachment ? { requireProcessExit: true } : {}),
				customModel: agent.customModel,
				customEffort: agent.customEffort,
				customArgs: agent.customArgs,
				customEnvVars: agent.customEnvVars,
				globalEnvVars: deps.getGlobalEnvVars?.(),
				agentConfigValues: config,
				agentCommand: detection?.path,
				additionalDirectories: agent.additionalDirectories,
				sshRemoteConfig: agent.sessionSshRemoteConfig,
				appendSystemPrompt: systemPrompt,
				enableMaestroP: agent.enableMaestroP,
				maestroPMode: agent.maestroPMode,
				maestroPPath: agent.maestroPPath,
				querySource: origin === 'relay' ? 'auto' : origin,
				pluginRunProofFile,
				mcpCliScriptPath: deps.cliScriptPath(),
				timeoutMs: Math.max(1, deadlineAt - Date.now()),
				idle: deps.idleProfile ?? HEADLESS_IDLE_PROFILE,
				signal,
				onProcessStarted: (pid) => {
					if (pid && !signal?.aborted && !settled && !releaseActivity) {
						releaseActivity = trackHeadlessAgentActivity(agent.id);
					}
				},
				onProgress,
			});
			attachment?.check();
			conversationId = result.agentSessionId || providerSessionId;

			const receiptsOverflowed =
				!!receiptToolId && !!runToken && deps.hasRunReceiptOverflow!(runToken);
			// Read before the finally revokes the proof. A run with no proof has no
			// evidence, so it fails rather than succeeding on the provider's word.
			const evidenceProblem = observedEvidence
				? pluginToolEvidenceProblem({
						requirePluginTools,
						receiptToolId,
						agentId: agent.id,
						evidence: runToken ? deps.getRunEvidence!(runToken) : EMPTY_RUN_EVIDENCE,
					})
				: null;
			const success =
				result.success &&
				typeof result.response === 'string' &&
				result.response.trim().length > 0 &&
				!signal?.aborted &&
				!receiptsOverflowed &&
				!evidenceProblem;
			const providerError = result.error ? `; provider error: ${result.error}` : '';
			return {
				success,
				response: success ? result.response! : null,
				sessionId: result.agentSessionId ?? null,
				usageStats: result.usageStats,
				...(attachmentReceipt ? { originalAttachments: [attachmentReceipt] as const } : {}),
				...(receiptToolId && runToken ? { toolReceipts: deps.getRunReceipts!(runToken) } : {}),
				...(success
					? {}
					: {
							error: receiptsOverflowed
								? `Plugin tool receipt limit exceeded; inspect recorded receipts before retrying${providerError}`
								: evidenceProblem
									? `${pluginToolEvidenceMessage(evidenceProblem, receiptToolId)}${providerError}`
									: (result.error ?? 'Agent run failed or returned no final text'),
						}),
			};
		} finally {
			settled = true;
			releaseActivity?.();
			// Provenance belongs to the conversation even when delivery is cancelled.
			// The broker deliberately refuses late results/bindings on plugin stop;
			// recording here preserves origin without granting resume authority.
			if (origin === 'relay' && conversationId && (!attachment || !signal?.aborted)) {
				try {
					attachment?.check();
					deps.recordRelayOrigin?.(agent, conversationId);
				} catch (error) {
					// Keep the original exception; reporting must not delay authority cleanup.
					void captureException(error, { operation: 'plugin-headless.recordRelayOrigin' });
				}
			}
			// Revoke authority even if removing the on-disk proof fails.
			if (runToken) deps.revokeRunToken(runToken);
			if (pluginRunProofFile) {
				try {
					removePluginRunProofFile(pluginRunProofFile);
				} catch (error) {
					logger.warn('Could not remove plugin run proof file', '[PluginRunIdentity]', {
						error: String(error),
					});
				}
			}
		}
	};
	return async (...args) => {
		const [agentId, , providerSessionId, signal] = args;
		if (!providerSessionId || args[8]) return run(...args);
		const agent = deps.getAgent(agentId);
		if (!agent) return run(...args);
		let release: () => void;
		try {
			release = await acquireProviderSessionWriter(
				agent.toolType,
				`${agentId}-headless-${providerSessionId}`,
				providerSessionId,
				signal
			);
		} catch (error) {
			if (!signal?.aborted) throw error;
			return {
				success: false,
				executionStarted: false,
				response: null,
				sessionId: null,
				error: 'Agent run cancelled',
			};
		}
		try {
			return await run(...args);
		} finally {
			release();
		}
	};
}
