/**
 * Electron-free loopback-only Local Inference & Zero-Tool Synthesizer for Maestro Crew.
 *
 * Security & Architecture Invariants:
 * - 100% Electron-free (`src/main/crew/`) and dash-clean.
 * - Strict loopback-only SSRF guard: ONLY `127.0.0.1`, `localhost`, or `[::1]` URLs
 *   (no credentials, no query/hash, no LAN/public/cloud-metadata egress).
 * - Structurally zero-tool: sends plain user-message text completion requests with ZERO
 *   `tools` definitions and `stream: false`, supporting both Ollama (`/api/tags`, `/api/chat`)
 *   and OpenAI-compatible local servers (`/v1/models`, `/v1/chat/completions`).
 * - Falls back cleanly to Maestro's canonical fail-closed zero-tool `groomContext` when
 *   local inference is disabled and a CLI provider is configured.
 */

import type {
	CrewLocalInferenceConfig,
	CrewLocalInferenceProbeResult,
	CrewLocalInferenceProtocol,
	CrewSettings,
} from '../../shared/crew/types';
import { AGENT_DEFINITIONS } from '../../shared/maestro-lib/providers/definitions';
import type { AgentDetector } from '../agents';
import {
	groomContext,
	type GroomContextOptions,
	type GroomContextResult,
	type GroomingProcessManager,
} from '../utils/context-groomer';
import { resolveSynopsisProvider } from '../utils/director-notes-provider';
import { fetchWithBodyTimeout } from '../utils/fetchWithTimeout';
import type { ZeroToolAgentDescriptor, ZeroToolSynthesizer } from './banter-engine';
import type { StandupAiPolishDeps } from './standup-service';

// ---------------------------------------------------------------------------
// Constants & Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434';
export const DEFAULT_OPENAI_COMPAT_ENDPOINT = 'http://127.0.0.1:1234';

export const DEFAULT_CREW_LOCAL_INFERENCE_CONFIG: CrewLocalInferenceConfig = {
	enabled: false,
	protocol: 'ollama',
	endpoint: DEFAULT_OLLAMA_ENDPOINT,
	model: '',
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const PROBE_TIMEOUT_MS = 4_000;
const MAX_LOCAL_RESPONSE_CHARS = 32_768;
const MAX_LOCAL_RESPONSE_BYTES = MAX_LOCAL_RESPONSE_CHARS * 4;

// ---------------------------------------------------------------------------
// Endpoint Validation & Normalization
// ---------------------------------------------------------------------------

/**
 * Strictly validate that a Crew local inference endpoint targets ONLY a loopback host
 * (`127.0.0.1`, `localhost`, or `[::1]`) over `http:` or `https:` with no embedded credentials.
 * Returns normalized origin/base URL without trailing slash.
 */
export function assertLoopbackInferenceEndpoint(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new Error('Local inference endpoint URL cannot be empty.');
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error(`Invalid local inference endpoint URL: "${trimmed}"`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(
			`Local inference endpoint must use http:// or https:// (got ${parsed.protocol})`
		);
	}
	if (parsed.username || parsed.password) {
		throw new Error('Local inference endpoint must not include embedded credentials.');
	}
	const hostLower = parsed.hostname.toLowerCase();
	if (!LOOPBACK_HOSTS.has(hostLower)) {
		throw new Error(
			`Local inference endpoint must target loopback (127.0.0.1, localhost, or [::1]); refused "${parsed.hostname}".`
		);
	}
	if (parsed.search || parsed.hash) {
		throw new Error('Local inference endpoint must not include query parameters or fragments.');
	}
	const cleanPath = parsed.pathname.replace(/\/+$/, '');
	return `${parsed.origin}${cleanPath}`;
}

export function normalizeCrewLocalInferenceConfig(
	raw: unknown,
	fallback: CrewLocalInferenceConfig = DEFAULT_CREW_LOCAL_INFERENCE_CONFIG
): CrewLocalInferenceConfig {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ...fallback };
	}
	const rec = raw as Partial<CrewLocalInferenceConfig>;
	const protocol: CrewLocalInferenceProtocol =
		rec.protocol === 'openai_compatible' || rec.protocol === 'ollama'
			? rec.protocol
			: fallback.protocol;

	let endpoint = fallback.endpoint;
	if (typeof rec.endpoint === 'string' && rec.endpoint.trim().length > 0) {
		try {
			endpoint = assertLoopbackInferenceEndpoint(rec.endpoint);
		} catch {
			endpoint = fallback.endpoint;
		}
	}

	const model = typeof rec.model === 'string' ? rec.model.trim().slice(0, 200) : fallback.model;

	return {
		enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
		protocol,
		endpoint,
		model,
	};
}

const OPEN_THINK_TAG = '<think>';
const CLOSE_THINK_TAG = '</think>';

function indexOfAsciiCaseInsensitive(haystack: string, needle: string, fromIndex: number): number {
	const needleLen = needle.length;
	const limit = haystack.length - needleLen;
	const firstLower = needle.charCodeAt(0);
	for (let i = Math.max(0, fromIndex); i <= limit; i += 1) {
		const c0 = haystack.charCodeAt(i);
		const norm0 = c0 >= 65 && c0 <= 90 ? c0 + 32 : c0;
		if (norm0 !== firstLower) continue;
		let matched = true;
		for (let j = 1; j < needleLen; j += 1) {
			const cj = haystack.charCodeAt(i + j);
			const normJ = cj >= 65 && cj <= 90 ? cj + 32 : cj;
			if (normJ !== needle.charCodeAt(j)) {
				matched = false;
				break;
			}
		}
		if (matched) return i;
	}
	return -1;
}

/**
 * Strip `<think>...</think>` blocks emitted by local reasoning models (e.g. Qwen3 / Inkling)
 * so Crew Spotlight, Banter, and Standup outputs stay concise and parse cleanly.
 */
export function stripThinkingBlocks(raw: string): string {
	if (!raw) return '';
	// Single-pass forward scan strips all closed `<think>...</think>` blocks and any
	// unclosed trailing `<think>...` block in strictly O(N) without regex backtracking
	// or `.toLowerCase()` UTF-16 offset drift on characters like `İ`.
	const parts: string[] = [];
	let cursor = 0;
	while (cursor < raw.length) {
		const openIdx = indexOfAsciiCaseInsensitive(raw, OPEN_THINK_TAG, cursor);
		if (openIdx === -1) {
			parts.push(raw.slice(cursor));
			break;
		}
		if (openIdx > cursor) {
			parts.push(raw.slice(cursor, openIdx));
		}
		const closeIdx = indexOfAsciiCaseInsensitive(
			raw,
			CLOSE_THINK_TAG,
			openIdx + OPEN_THINK_TAG.length
		);
		if (closeIdx === -1) {
			break;
		}
		cursor = closeIdx + CLOSE_THINK_TAG.length;
	}
	return parts.join('').trim();
}

// ---------------------------------------------------------------------------
// Loopback Fetch Helper
// ---------------------------------------------------------------------------

export type LocalInferenceFetch = typeof fetch;

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
	if (response.body && typeof response.body.getReader === 'function') {
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let totalBytes = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				totalBytes += value.byteLength;
				if (totalBytes > maxBytes) {
					// CodeRabbit I25: initiate stream cancellation without awaiting reader.cancel()
					// indefinitely (a stalled loopback producer can block cancel() forever).
					try {
						void Promise.resolve(reader.cancel()).catch(() => {});
					} catch {
						// Best-effort cancel
					}
					throw new Error(`Local inference response exceeded maximum size (${maxBytes} bytes).`);
				}
				chunks.push(value);
			}
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// Already released
			}
		}
		const merged = new Uint8Array(totalBytes);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return new TextDecoder('utf-8').decode(merged);
	}

	const text = await response.text();
	if (Buffer.byteLength(text, 'utf8') > maxBytes) {
		throw new Error(`Local inference response exceeded maximum size (${maxBytes} bytes).`);
	}
	return text;
}

async function consumeBoundedJsonResponse(
	response: Response
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
	const text = await readBoundedResponseText(response, MAX_LOCAL_RESPONSE_BYTES);
	let data: unknown = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = null;
	}
	return { ok: response.ok, status: response.status, data, text };
}

async function fetchJsonWithTimeout(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	fetchImpl: LocalInferenceFetch = fetch
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
	const budgetMs = Math.max(1, Math.floor(timeoutMs));
	const requestInit: RequestInit = {
		...init,
		redirect: 'error',
	};

	if (fetchImpl === fetch) {
		return fetchWithBodyTimeout(url, consumeBoundedJsonResponse, requestInit, budgetMs);
	}

	// Custom injected fetchImpl (unit tests): apply the same shared deadline covering headers + body.
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(
			new DOMException(`Request to ${url} timed out after ${budgetMs}ms`, 'TimeoutError')
		);
	}, budgetMs);
	const signal = requestInit.signal
		? AbortSignal.any([requestInit.signal, controller.signal])
		: controller.signal;
	try {
		const response = await fetchImpl(url, { ...requestInit, signal });
		return await new Promise<{ ok: boolean; status: number; data: unknown; text: string }>(
			(resolve, reject) => {
				if (signal.aborted) {
					reject(signal.reason);
					return;
				}
				const onAbort = () => reject(signal.reason);
				signal.addEventListener('abort', onAbort, { once: true });
				consumeBoundedJsonResponse(response).then(
					(value) => {
						signal.removeEventListener('abort', onAbort);
						resolve(value);
					},
					(err) => {
						signal.removeEventListener('abort', onAbort);
						reject(err);
					}
				);
			}
		);
	} finally {
		clearTimeout(timer);
	}
}

function extractOllamaModels(data: unknown): string[] {
	if (!data || typeof data !== 'object') return [];
	const models = (data as { models?: unknown }).models;
	if (!Array.isArray(models)) return [];
	const names: string[] = [];
	for (const entry of models) {
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as { name?: unknown; model?: unknown };
		const id =
			typeof rec.name === 'string' && rec.name.trim()
				? rec.name.trim()
				: typeof rec.model === 'string' && rec.model.trim()
					? rec.model.trim()
					: '';
		if (id && !names.includes(id)) names.push(id);
	}
	return names;
}

function extractOpenAiModels(data: unknown): string[] {
	if (!data || typeof data !== 'object') return [];
	const list = (data as { data?: unknown }).data;
	if (!Array.isArray(list)) return [];
	const names: string[] = [];
	for (const entry of list) {
		if (!entry || typeof entry !== 'object') continue;
		const id = (entry as { id?: unknown }).id;
		if (typeof id === 'string' && id.trim() && !names.includes(id.trim())) {
			names.push(id.trim());
		}
	}
	return names;
}

// ---------------------------------------------------------------------------
// Loopback Probe & Zero-Tool Completion
// ---------------------------------------------------------------------------

export interface ProbeLoopbackLocalInferenceOptions {
	endpoint?: string;
	protocol?: CrewLocalInferenceProtocol;
	model?: string;
	timeoutMs?: number;
	fetchImpl?: LocalInferenceFetch;
}

/**
 * Probe a loopback Ollama or OpenAI-compatible local inference server and discover available models.
 * Read-only, bounded timeout, strictly loopback-only.
 */
export async function probeLoopbackLocalInference(
	options: ProbeLoopbackLocalInferenceOptions = {}
): Promise<CrewLocalInferenceProbeResult> {
	const startedAt = Date.now();
	const requestedProtocol: CrewLocalInferenceProtocol = options.protocol ?? 'ollama';
	const rawEndpoint =
		options.endpoint?.trim() ||
		(requestedProtocol === 'openai_compatible'
			? DEFAULT_OPENAI_COMPAT_ENDPOINT
			: DEFAULT_OLLAMA_ENDPOINT);
	const requestedModel = options.model?.trim() ?? '';
	const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
	const fetchImpl = options.fetchImpl ?? fetch;

	let endpoint: string;
	try {
		endpoint = assertLoopbackInferenceEndpoint(rawEndpoint);
	} catch (err) {
		return {
			reachable: false,
			endpoint: rawEndpoint,
			protocol: requestedProtocol,
			models: [],
			selectedModelAvailable: false,
			latencyMs: Date.now() - startedAt,
			error: err instanceof Error ? err.message : String(err),
		};
	}

	const tryOrder: CrewLocalInferenceProtocol[] =
		requestedProtocol === 'ollama'
			? ['ollama', 'openai_compatible']
			: ['openai_compatible', 'ollama'];

	const deadlineMs = startedAt + Math.max(1, timeoutMs);
	let lastError = 'Local inference server is not reachable.';

	for (const proto of tryOrder) {
		const remainingMs = deadlineMs - Date.now();
		if (remainingMs <= 0) {
			lastError = `Local inference probe timed out after ${timeoutMs}ms.`;
			break;
		}
		const pathSuffix = proto === 'ollama' ? '/api/tags' : '/v1/models';
		try {
			const res = await fetchJsonWithTimeout(
				`${endpoint}${pathSuffix}`,
				{ method: 'GET', headers: { Accept: 'application/json' } },
				remainingMs,
				fetchImpl
			);
			if (!res.ok) {
				lastError = `HTTP ${res.status} from ${endpoint}${pathSuffix}`;
				continue;
			}
			const models =
				proto === 'ollama' ? extractOllamaModels(res.data) : extractOpenAiModels(res.data);
			return {
				reachable: true,
				endpoint,
				protocol: proto,
				models,
				selectedModelAvailable: requestedModel
					? models.includes(requestedModel)
					: models.length > 0,
				latencyMs: Date.now() - startedAt,
			};
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
		}
	}

	return {
		reachable: false,
		endpoint,
		protocol: requestedProtocol,
		models: [],
		selectedModelAvailable: false,
		latencyMs: Date.now() - startedAt,
		error: lastError,
	};
}

/**
 * Execute a strictly zero-tool loopback text completion against Ollama or an OpenAI-compatible
 * local server. Never passes any `tools` definitions and enforces loopback-only URL validation.
 */
export async function invokeLoopbackLocalInference(
	config: CrewLocalInferenceConfig,
	prompt: string,
	timeoutMs = 25_000,
	fetchImpl: LocalInferenceFetch = fetch
): Promise<{ text: string; modelId: string }> {
	const endpoint = assertLoopbackInferenceEndpoint(config.endpoint);
	// CodeRabbit I26: enforce ONE shared deadline across model discovery probes and completion.
	const deadlineMs = Date.now() + Math.max(1, timeoutMs);
	let model = config.model.trim();
	let protocol: CrewLocalInferenceProtocol = config.protocol;

	if (!model) {
		const probeBudgetMs = Math.min(deadlineMs - Date.now(), PROBE_TIMEOUT_MS);
		if (probeBudgetMs <= 0) {
			throw new DOMException(
				`Local inference request to ${endpoint} timed out after ${timeoutMs}ms`,
				'TimeoutError'
			);
		}
		const probe = await probeLoopbackLocalInference({
			endpoint,
			protocol,
			timeoutMs: probeBudgetMs,
			fetchImpl,
		});
		if (!probe.reachable || probe.models.length === 0) {
			throw new Error(probe.error || `No local models available at ${endpoint}`);
		}
		model = probe.models[0];
		protocol = probe.protocol;
	}

	const remainingMs = deadlineMs - Date.now();
	if (remainingMs <= 0) {
		throw new DOMException(
			`Local inference request to ${endpoint} timed out after ${timeoutMs}ms`,
			'TimeoutError'
		);
	}

	if (protocol === 'ollama') {
		const res = await fetchJsonWithTimeout(
			`${endpoint}/api/chat`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					model,
					messages: [{ role: 'user', content: prompt }],
					stream: false,
					think: false,
					options: { temperature: 0.3 },
				}),
			},
			remainingMs,
			fetchImpl
		);
		if (!res.ok) {
			throw new Error(`Ollama returned HTTP ${res.status}: ${res.text.slice(0, 200)}`);
		}
		const content =
			res.data && typeof res.data === 'object'
				? ((res.data as { message?: { content?: unknown }; response?: unknown }).message?.content ??
					(res.data as { response?: unknown }).response)
				: null;
		const cleaned = stripThinkingBlocks(typeof content === 'string' ? content : '').slice(
			0,
			MAX_LOCAL_RESPONSE_CHARS
		);
		if (!cleaned) {
			throw new Error(`Ollama model "${model}" returned an empty response.`);
		}
		return { text: cleaned, modelId: `local:${model}` };
	}

	// OpenAI-compatible local server (/v1/chat/completions) - strictly zero tools
	const res = await fetchJsonWithTimeout(
		`${endpoint}/v1/chat/completions`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model,
				messages: [{ role: 'user', content: prompt }],
				stream: false,
				temperature: 0.3,
			}),
		},
		remainingMs,
		fetchImpl
	);
	if (!res.ok) {
		throw new Error(`Local OpenAI server returned HTTP ${res.status}: ${res.text.slice(0, 200)}`);
	}
	const choices =
		res.data && typeof res.data === 'object'
			? (res.data as { choices?: Array<{ message?: { content?: unknown } }> }).choices
			: null;
	const rawText = Array.isArray(choices) ? choices[0]?.message?.content : null;
	const cleaned = stripThinkingBlocks(typeof rawText === 'string' ? rawText : '').slice(
		0,
		MAX_LOCAL_RESPONSE_CHARS
	);
	if (!cleaned) {
		throw new Error(`Local model "${model}" returned an empty response.`);
	}
	return { text: cleaned, modelId: `local:${model}` };
}

// ---------------------------------------------------------------------------
// Live Crew Zero-Tool Synthesizer + Standup Polish Adapter
// ---------------------------------------------------------------------------

export interface CreateCrewSynthesizerDeps {
	getSettings: () => CrewSettings;
	getProcessManager: () => GroomingProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	fetchImpl?: LocalInferenceFetch;
}

const ZERO_TOOL_PREFERRED_CLI_ORDER: readonly string[] = [
	'claude-code',
	'codex',
	'opencode',
	'grok',
	'gemini-cli',
];

/**
 * Create a live, settings-aware `ZeroToolSynthesizer` and `StandupAiPolishDeps` pair for
 * `CrewService`. Routes to loopback local inference when `settings.localInference.enabled`
 * (or `spotlightProvider === 'local'`), and otherwise fails closed onto zero-tool `groomContext`.
 */
export function createCrewSynthesizer(deps: CreateCrewSynthesizerDeps): {
	synthesizer: ZeroToolSynthesizer;
	standupAiPolishDeps: StandupAiPolishDeps;
} {
	const fetchImpl = deps.fetchImpl ?? fetch;

	const shouldUseLocalInference = (settings: CrewSettings): boolean =>
		settings.localInference.enabled || settings.spotlightProvider === 'local';

	const resolveCliZeroToolAgent = (preferred: string): ZeroToolAgentDescriptor | null => {
		const detector = deps.getAgentDetector();
		if (!detector) return null;
		const cachedIds = detector.getCachedAvailableAgentIds();
		const candidates =
			preferred && preferred !== 'auto' && preferred !== 'local'
				? [preferred]
				: [
						...ZERO_TOOL_PREFERRED_CLI_ORDER.filter((id) => cachedIds.includes(id)),
						...cachedIds.filter((id) => !ZERO_TOOL_PREFERRED_CLI_ORDER.includes(id)),
					];

		for (const id of candidates) {
			const def = AGENT_DEFINITIONS.find((d) => d.id === id);
			if (def && Array.isArray(def.noToolsArgs) && def.noToolsArgs.length > 0) {
				return { id: def.id, noToolsArgs: def.noToolsArgs };
			}
		}
		return null;
	};

	const synthesizer: ZeroToolSynthesizer = {
		resolveAgent: (): ZeroToolAgentDescriptor | null => {
			const settings = deps.getSettings();
			if (shouldUseLocalInference(settings)) {
				const modelLabel = settings.localInference.model.trim() || 'auto';
				return {
					id: `local:${modelLabel}`,
					// Structurally zero-tool: loopback text completion sends zero tool schemas.
					noToolsArgs: ['--local-loopback-zero-tool'],
				};
			}
			return resolveCliZeroToolAgent(settings.spotlightProvider);
		},
		groom: async (request) => {
			const settings = deps.getSettings();
			if (shouldUseLocalInference(settings) || request.agentType.startsWith('local:')) {
				const result = await invokeLoopbackLocalInference(
					settings.localInference,
					request.prompt,
					request.timeoutMs,
					fetchImpl
				);
				return result.text;
			}
			const pm = deps.getProcessManager();
			const detector = deps.getAgentDetector();
			if (!pm || !detector) {
				throw new Error('Zero-tool CLI synthesizer is unavailable.');
			}
			const result = await groomContext(
				{
					projectRoot: request.projectRoot,
					agentType: request.agentType,
					prompt: request.prompt,
					disableTools: true,
					requireDisabledTools: true,
					timeoutMs: request.timeoutMs,
				},
				pm,
				detector
			);
			return result.response;
		},
	};

	const standupAiPolishDeps: StandupAiPolishDeps = {
		groomContextFn: async (
			options: GroomContextOptions
		): Promise<Pick<GroomContextResult, 'response'>> => {
			const settings = deps.getSettings();
			if (shouldUseLocalInference(settings)) {
				const result = await invokeLoopbackLocalInference(
					settings.localInference,
					options.prompt,
					options.timeoutMs ?? 25_000,
					fetchImpl
				);
				return { response: result.text };
			}
			const pm = deps.getProcessManager();
			const detector = deps.getAgentDetector();
			if (!pm || !detector) {
				throw new Error('No CLI provider is available for zero-tool standup polish.');
			}
			let agentType =
				settings.spotlightProvider && settings.spotlightProvider !== 'auto'
					? settings.spotlightProvider
					: options.agentType;
			if (!agentType || agentType === 'auto') {
				const zeroTool = resolveCliZeroToolAgent('auto');
				if (zeroTool) {
					agentType = zeroTool.id;
				} else {
					const resolved = await resolveSynopsisProvider('auto', detector);
					if ('error' in resolved) {
						throw new Error(resolved.error);
					}
					agentType = resolved.provider;
				}
			}
			const result = await groomContext(
				{
					...options,
					agentType,
					disableTools: true,
					requireDisabledTools: true,
				},
				pm,
				detector
			);
			return { response: result.response };
		},
	};

	return { synthesizer, standupAiPolishDeps };
}
