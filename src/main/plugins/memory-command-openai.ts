import { createHash } from 'node:crypto';
import { fetchWithTimeout, isFetchTimeoutError } from '../utils/fetchWithTimeout';
import { canonicalJson } from '../../shared/canonicalJson';
import { createAsyncKeyringEntry } from '../utils/keyring';
import type { SessionInfo } from '../../shared/types';
import type { HeadlessAgentReply } from './plugin-manager-singleton';
import type { MemoryCommandDiagnostic } from '../../shared/memoryCommandDraft';
import { MEMORY_COMMAND_MAX_BYTES } from '../../shared/memoryCommandDraft';

const ENDPOINT = 'https://api.openai.com/v1/responses';
const MAX_RESPONSE_BYTES = 512 * 1024;

type MemoryDraftGenerator =
	| { diagnostic: MemoryCommandDiagnostic }
	| { endpoint: typeof ENDPOINT; apiKey: string; model: string };

async function readMemoryDraftRoute(agentId: string, signal?: AbortSignal): Promise<unknown> {
	try {
		const entry = createAsyncKeyringEntry('maestro.memory-draft.openai', agentId);
		if (!entry) return null;
		const raw = await entry.getPassword(signal);
		if (!raw) return undefined;
		if (raw.length > 8192) return false;
		try {
			return JSON.parse(raw) ?? false;
		} catch {
			return false;
		}
	} catch {
		return null;
	}
}

function draftAgentPolicy(
	agent: SessionInfo | undefined,
	config?: Record<string, unknown>
): { diagnostic: MemoryCommandDiagnostic } | { agentId: string; ordinaryKeys: (string | null)[] } {
	if (agent?.toolType !== 'codex') return { diagnostic: 'MemoryCommandChooseCodex' };
	if (
		agent.sessionSshRemoteConfig?.enabled ||
		('sshRemoteId' in agent && agent.sshRemoteId) ||
		agent.liftedTo ||
		agent.leftOnHost ||
		('runOn' in agent && agent.runOn) ||
		config?.runOn
	)
		return { diagnostic: 'MemoryCommandLocalOnly' };
	const providerEnv = config?.customEnvVars as Record<string, unknown> | undefined;
	return {
		agentId: agent.id,
		ordinaryKeys: [
			agent.customEnvVars?.CODEX_API_KEY,
			agent.customEnvVars?.OPENAI_API_KEY,
			providerEnv?.CODEX_API_KEY,
			providerEnv?.OPENAI_API_KEY,
		].map((value) => (typeof value === 'string' ? value : null)),
	};
}

/** Local admission inputs only. The keyring and its route have their own async check. */
export function memoryDraftGeneratorIdentity(
	agent: SessionInfo | undefined,
	config?: Record<string, unknown>
): string {
	const policy = draftAgentPolicy(agent, config);
	if ('diagnostic' in policy) throw new Error(policy.diagnostic);
	return createHash('sha256').update(canonicalJson(policy)).digest('hex');
}

/** The draft route is a separate, per-agent opt-in. Ordinary Codex auth and routing are never read. */
export async function memoryDraftGenerator(
	agent: SessionInfo | undefined,
	config?: Record<string, unknown>,
	readRoute: (agentId: string, signal?: AbortSignal) => unknown = readMemoryDraftRoute,
	signal?: AbortSignal
): Promise<MemoryDraftGenerator> {
	const policy = draftAgentPolicy(agent, config);
	if ('diagnostic' in policy) return policy;
	const value = await readRoute(policy.agentId, signal);
	if (value === null) return { diagnostic: 'MemoryCommandCredentialStore' };
	if (value === undefined) return { diagnostic: 'MemoryCommandSeparateApiRequired' };
	if (typeof value !== 'object' || Array.isArray(value))
		return { diagnostic: 'MemoryCommandCredentialFormat' };
	const { endpoint, apiKey, model } = value as Record<string, unknown>;
	if (Object.keys(value).some((key) => !['endpoint', 'apiKey', 'model'].includes(key)))
		return { diagnostic: 'MemoryCommandCredentialFormat' };
	if (endpoint !== ENDPOINT) return { diagnostic: 'MemoryCommandEndpointRequired' };
	if (typeof apiKey !== 'string' || !/^sk-[A-Za-z0-9_-]{3,4093}$/.test(apiKey))
		return { diagnostic: 'MemoryCommandApiKeyRequired' };
	if (policy.ordinaryKeys.includes(apiKey))
		return { diagnostic: 'MemoryCommandSeparateApiKeyRequired' };
	if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model))
		return { diagnostic: 'MemoryCommandModelRequired' };
	return { endpoint, apiKey, model };
}

export function memoryDraftRouteBinding(
	config: Exclude<MemoryDraftGenerator, { diagnostic: MemoryCommandDiagnostic }>
): string {
	return createHash('sha256')
		.update(canonicalJson([config.endpoint, config.model, config.apiKey]))
		.digest('hex');
}

export function memoryDraftFailure(error: MemoryCommandDiagnostic): HeadlessAgentReply {
	return { success: false, response: null, sessionId: null, error };
}

/** Fixed host-only Responses request. The provider has no tool dispatcher, CLI, or native account. */
export async function runMemoryDraftOpenAI(
	config: Exclude<MemoryDraftGenerator, { diagnostic: MemoryCommandDiagnostic }>,
	prompt: string,
	signal: AbortSignal
): Promise<HeadlessAgentReply> {
	if (config.endpoint !== ENDPOINT) return memoryDraftFailure('MemoryCommandEndpointRequired');
	if (Buffer.byteLength(prompt) > MEMORY_COMMAND_MAX_BYTES * 2)
		return memoryDraftFailure('MemoryCommandInputTooLarge');
	if (signal.aborted) return memoryDraftFailure('MemoryCommandDeadline');
	const body = JSON.stringify({
		model: config.model,
		input: prompt,
		store: false,
		tools: [],
		tool_choice: 'none',
		max_output_tokens: 4096,
	});
	if (Buffer.byteLength(body) > MEMORY_COMMAND_MAX_BYTES * 2 + 2048)
		return memoryDraftFailure('MemoryCommandInputTooLarge');

	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let parsingOutput = false;
	try {
		const response = await fetchWithTimeout(config.endpoint, {
			method: 'POST',
			redirect: 'error',
			credentials: 'omit',
			headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
			body,
			signal,
		});
		reader = response.body?.getReader();
		signal.throwIfAborted();
		if (!response.ok)
			return memoryDraftFailure(
				response.status === 401 || response.status === 403
					? 'MemoryCommandApiAuthorization'
					: response.status === 429
						? 'MemoryCommandApiLimit'
						: 'MemoryCommandApiRejected'
			);
		if (!reader) return memoryDraftFailure('MemoryCommandApiOutput');
		if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES)
			return memoryDraftFailure('MemoryCommandOutputTooLarge');
		const decoder = new TextDecoder();
		let bytes = 0;
		let output = '';
		for (;;) {
			const part = await reader.read();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) return memoryDraftFailure('MemoryCommandOutputTooLarge');
			output += decoder.decode(part.value, { stream: true });
		}
		signal.throwIfAborted();
		parsingOutput = true;
		const parsed = JSON.parse(output + decoder.decode());
		if (parsed?.status !== 'completed' || !Array.isArray(parsed.output))
			return memoryDraftFailure('MemoryCommandApiOutput');
		const messages = parsed.output.filter((item: { type?: string }) => item?.type === 'message');
		if (
			messages.length !== 1 ||
			parsed.output.some(
				(item: { type?: string }) => !['message', 'reasoning'].includes(item?.type ?? '')
			) ||
			messages[0].role !== 'assistant' ||
			!Array.isArray(messages[0].content) ||
			messages[0].content.length !== 1 ||
			messages[0].content[0]?.type !== 'output_text' ||
			typeof messages[0].content[0].text !== 'string'
		)
			return memoryDraftFailure('MemoryCommandApiOutput');
		return { success: true, response: messages[0].content[0].text, sessionId: null };
	} catch (error) {
		return memoryDraftFailure(
			signal.aborted || isFetchTimeoutError(error)
				? 'MemoryCommandDeadline'
				: parsingOutput
					? 'MemoryCommandApiOutput'
					: 'MemoryCommandApiTransport'
		);
	} finally {
		void reader?.cancel().catch(() => {});
	}
}
