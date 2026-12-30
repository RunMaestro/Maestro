/**
 * Which model reads finished turns for Pianola, and how a local endpoint is called.
 *
 * Shared between the desktop main process, the headless host runtime, the renderer UI,
 * and the CLI so every surface validates and resolves the exact same reader settings.
 */

import { getAgentDisplayName } from '../agentMetadata';
import { resolveTierModel } from '../modelTiers';
import { isRecord } from '../typeGuards';
import { MEMORY_CLI_PROVIDER_IDS, type MemoryCliProvider } from './memory';

/** Default Ollama endpoint on this device. */
export const DEFAULT_LOCAL_ENDPOINT = 'http://127.0.0.1:11434';

export const PIANOLA_READER_SETTING = 'pianolaReader';

/**
 * Which model reads finished turns:
 * - `tiered`: fast model first on routine turns, escalating to the strong model when risky
 * - `strong`: the strongest model of the provider Pianola's own agent runs on
 * - `small`: the fast/cheap model of that provider
 * - `custom`: any supported CLI provider and model id (blank model uses provider default)
 * - `local`: a local Ollama or OpenAI-compatible loopback endpoint on this device
 */
export type PianolaReaderSetting =
	| { mode: 'tiered' }
	| { mode: 'strong' }
	| { mode: 'small' }
	| { mode: 'custom'; provider: MemoryCliProvider; model: string }
	| { mode: 'local'; model: string; endpoint?: string };

export type PianolaReaderChoice =
	| {
			mode: 'cli';
			provider: MemoryCliProvider;
			model: string;
			/** When set (`tiered` mode), try this fast model first on low-risk turns before escalating to `model`. */
			fastModel?: string;
			path?: string;
			/** Asked instead when `model` was Maestro's pick and the account does not have it. */
			fallback?: string;
	  }
	| { mode: 'local'; endpoint: string; model: string };

/** What reads turns, and what kept the last one from being read. */
export interface PianolaReaderState {
	/** "Claude Code (opus)", "Codex (gpt-5.4)", or "qwen3 on this device". Null when nothing can read. */
	name: string | null;
	setting: PianolaReaderSetting;
	problem?: string;
}

/** Maximum duration of a single `pianola:test-reader` health probe (no retry). */
export const READER_PROBE_TIMEOUT_MS = 45_000;

export interface PianolaReaderTestResult {
	ok: boolean;
	readerName: string | null;
	latencyMs: number;
	error?: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const isMemoryCliProvider = (value: unknown): value is MemoryCliProvider =>
	(MEMORY_CLI_PROVIDER_IDS as readonly unknown[]).includes(value);

/**
 * Parse and validate a loopback HTTP(S) endpoint URL. Returns a normalized URL string
 * (without a trailing slash) when valid, or undefined when empty or not a loopback URL.
 */
export function normalizeLocalEndpoint(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim().slice(0, 300);
	if (!trimmed) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
	if (!LOOPBACK_HOSTS.has(parsed.hostname)) return undefined;
	return parsed.toString().replace(/\/+$/, '');
}

/** Whether a non-empty raw endpoint string is rejected (non-loopback or malformed). */
export function hasInvalidLocalEndpoint(raw: unknown): boolean {
	if (raw === undefined || raw === null) return false;
	if (typeof raw !== 'string') return true;
	if (!raw.trim()) return false;
	return normalizeLocalEndpoint(raw) === undefined;
}

/** The stored choice. Anything unreadable falls back to the default (`tiered`). */
export function readReaderSetting(raw: unknown): PianolaReaderSetting {
	if (!isRecord(raw)) return { mode: 'tiered' };
	if (raw.mode === 'tiered') return { mode: 'tiered' };
	if (raw.mode === 'strong') return { mode: 'strong' };
	if (raw.mode === 'small') return { mode: 'small' };
	if (raw.mode === 'custom' && isMemoryCliProvider(raw.provider)) {
		const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 200) : '';
		return { mode: 'custom', provider: raw.provider, model };
	}
	if (raw.mode === 'local' && typeof raw.model === 'string' && raw.model.trim()) {
		const endpoint = normalizeLocalEndpoint(raw.endpoint);
		return {
			mode: 'local',
			model: raw.model.trim().slice(0, 200),
			...(endpoint && endpoint !== DEFAULT_LOCAL_ENDPOINT ? { endpoint } : {}),
		};
	}
	return { mode: 'tiered' };
}

/** The Claude models for a turn over Oh My Pi, which reaches many vendors. */
const OMP_CLAUDE = { strong: 'anthropic/claude-opus-4-6', small: 'anthropic/claude-haiku-4-5' };

/**
 * The model of that size at the provider a chat already goes to, or undefined where
 * Maestro does not know it. Reading must never send a chat to another vendor unless
 * the owner explicitly chose `custom`.
 */
function modelOf(
	size: 'strong' | 'small',
	provider: MemoryCliProvider,
	own: string
): string | undefined {
	if (provider === 'omp') return own.startsWith('anthropic/') ? OMP_CLAUDE[size] : undefined;
	return resolveTierModel(provider, size === 'strong' ? 'high' : 'low');
}

/** Resolve the active reader choice from settings and Pianola's manager agent. */
export function resolveReaderChoice(
	setting: unknown,
	manager: { toolType?: string; customModel?: string; customPath?: string } | undefined
): PianolaReaderChoice | null {
	const chosen = readReaderSetting(setting);
	if (chosen.mode === 'local') {
		return {
			mode: 'local',
			model: chosen.model,
			endpoint: chosen.endpoint ?? DEFAULT_LOCAL_ENDPOINT,
		};
	}
	if (chosen.mode === 'custom') {
		return {
			mode: 'cli',
			provider: chosen.provider,
			model: chosen.model,
			...(manager?.toolType === chosen.provider && manager.customPath
				? { path: manager.customPath }
				: {}),
		};
	}
	if (!isMemoryCliProvider(manager?.toolType)) return null;
	const own = manager.customModel ?? '';
	if (chosen.mode === 'tiered') {
		const strongModel = modelOf('strong', manager.toolType, own);
		const fastModel = modelOf('small', manager.toolType, own);
		const primary = strongModel ?? own;
		const hasTieredFast = Boolean(fastModel && fastModel !== primary);
		return {
			mode: 'cli',
			provider: manager.toolType,
			model: primary,
			...(hasTieredFast ? { fastModel } : {}),
			// Never silently downgrade an escalated tiered read back to a weaker model if the strong model fails.
			...(!hasTieredFast && strongModel && strongModel !== own ? { fallback: own } : {}),
			...(manager.customPath ? { path: manager.customPath } : {}),
		};
	}
	const picked = modelOf(chosen.mode, manager.toolType, own);
	return {
		mode: 'cli',
		provider: manager.toolType,
		model: picked ?? own,
		...(picked && picked !== own ? { fallback: own } : {}),
		...(manager.customPath ? { path: manager.customPath } : {}),
	};
}

/** Human-readable label for a resolved reader choice. */
export function formatReaderName(choice: PianolaReaderChoice | null): string | null {
	if (!choice) return null;
	if (choice.mode === 'local') {
		const isDefault = choice.endpoint === DEFAULT_LOCAL_ENDPOINT;
		if (isDefault) return `${choice.model} on this device`;
		try {
			const parsed = new URL(choice.endpoint);
			return `${choice.model} on this device (${parsed.host})`;
		} catch {
			return `${choice.model} on this device`;
		}
	}
	if (choice.fastModel) {
		return `${getAgentDisplayName(choice.provider)} (tiered: ${choice.fastModel} / ${choice.model || 'default'})`;
	}
	return `${getAgentDisplayName(choice.provider)}${choice.model ? ` (${choice.model})` : ''}`;
}

/**
 * Decide whether a fast-model reading in `tiered` mode is safe to accept directly or
 * must escalate to the strong model. Escalates on any risk, escalation to human,
 * harm, repeat risk, look-up, or unchecked code edits marked done.
 */
export function shouldEscalateTieredReading(
	reading: {
		outcome: 'send' | 'done' | 'person';
		kind: string;
		harm: string;
		repeats: boolean;
		parts: readonly { effect: string; undo: boolean }[];
	} | null,
	context: { proven: boolean; editedCode: boolean }
): boolean {
	if (!reading) return true;
	if (reading.outcome === 'person') return true;
	if (reading.harm.trim().length > 0) return true;
	if (reading.repeats) return true;
	if (reading.outcome === 'done' && context.editedCode && !context.proven) return true;
	if (reading.outcome === 'send' && reading.kind === 'look') return true;
	if (reading.parts.some((part) => part.effect !== 'none' || !part.undo)) return true;
	return false;
}

/** Whether `url` targets an OpenAI-compatible chat completions endpoint rather than Ollama `/api/chat`. */
function isOpenAiCompatEndpoint(url: URL): boolean {
	const pathname = url.pathname.replace(/\/+$/, '');
	return pathname.endsWith('/v1') || pathname.endsWith('/chat/completions');
}

export interface LocalModelPromptInput {
	system: string;
	user: string;
	schema: Record<string, unknown>;
	output: number;
}

/**
 * Call a loopback Ollama (`/api/chat`) or OpenAI-compatible (`/v1/chat/completions`) server.
 * Non-loopback endpoints are always refused.
 */
export async function askLocalEndpoint(
	endpoint: string,
	model: string,
	input: LocalModelPromptInput,
	timeoutMs: number
): Promise<{ content: string; cost: number }> {
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		throw new Error('A local model has to run on this device');
	}
	if (
		(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
		!LOOPBACK_HOSTS.has(parsed.hostname)
	) {
		throw new Error('A local model has to run on this device');
	}

	if (isOpenAiCompatEndpoint(parsed)) {
		const pathname = parsed.pathname.replace(/\/+$/, '');
		const url = new URL(parsed.href);
		if (!pathname.endsWith('/chat/completions')) {
			url.pathname = `${pathname}/chat/completions`;
		}
		if (!LOOPBACK_HOSTS.has(url.hostname)) {
			throw new Error('A local model has to run on this device');
		}
		const response = await fetch(url, {
			method: 'POST',
			redirect: 'error',
			headers: { 'content-type': 'application/json' },
			signal: AbortSignal.timeout(timeoutMs),
			body: JSON.stringify({
				model,
				temperature: 0,
				max_tokens: input.output,
				response_format: { type: 'json_object' },
				messages: [
					{ role: 'system', content: input.system },
					{ role: 'user', content: input.user },
				],
			}),
		});
		if (!response.ok) throw new Error(`The local model answered ${response.status}`);
		const body: unknown = await response.json();
		const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : [];
		const first = choices[0];
		const message = isRecord(first) ? first.message : undefined;
		if (!isRecord(message) || typeof message.content !== 'string')
			throw new Error('The local model gave no answer');
		return { content: message.content, cost: 0 };
	}

	const url = new URL('/api/chat', parsed.origin);
	if (!LOOPBACK_HOSTS.has(url.hostname)) {
		throw new Error('A local model has to run on this device');
	}
	const response = await fetch(url, {
		method: 'POST',
		redirect: 'error',
		headers: { 'content-type': 'application/json' },
		signal: AbortSignal.timeout(timeoutMs),
		body: JSON.stringify({
			model,
			stream: false,
			format: input.schema,
			options: { temperature: 0, num_predict: input.output },
			messages: [
				{ role: 'system', content: input.system },
				{ role: 'user', content: input.user },
			],
		}),
	});
	if (!response.ok) throw new Error(`The local model answered ${response.status}`);
	const body: unknown = await response.json();
	const message = isRecord(body) ? body.message : undefined;
	if (!isRecord(message) || typeof message.content !== 'string')
		throw new Error('The local model gave no answer');
	return { content: message.content, cost: 0 };
}
