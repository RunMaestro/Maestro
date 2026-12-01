import type { CodexMemorySourceRef } from './codexMemory';
import type { CustomAICommand } from './customAICommands';

export type MemoryCommandSourceRef =
	| CodexMemorySourceRef
	| {
			sourceAgentId: string;
			provider: string;
			location: { kind: 'local' };
			kind: 'claude-project' | 'translated-knowledge';
			/** Host-derived identity of the selected account/project and contained entry. */
			binding: string;
			relativePath: string;
	  };

/** Transient host UI input. Main-process authorization is still required before generation. */
export interface MemoryCommandSnapshot {
	sourceRef: MemoryCommandSourceRef;
	textSnapshot: string;
	dirty: boolean;
	selection?: { start: number; end: number };
}

export interface MemoryCommandSelection extends MemoryCommandSnapshot {
	requestId: string;
	status: 'selected';
	generator: { agentId: string; provider: 'codex'; model: string; effort: string };
}

export const MEMORY_COMMAND_MAX_BYTES = 128 * 1024;
// One budget for the entire CLI host preflight. Leave room for the reply on
// the existing command transport before attempting a separate status lookup.
export const MEMORY_COMMAND_CLI_PREFLIGHT_MS = 8_000;
export const MEMORY_COMMAND_CLI_REPLY_MS = MEMORY_COMMAND_CLI_PREFLIGHT_MS + 2_000;
export const MEMORY_COMMAND_CLI_STATUS_MS = 1_000;

export interface MemoryCommandDraft {
	command: string;
	description: string;
	prompt: string;
}

/** Transient handoff to the existing global create form. */
export interface MemoryCommandPreview {
	requestId: string;
	draft: MemoryCommandDraft;
}

/** Host-issued editor identity delegates one CLI request to the native command form. */
export interface MemoryCommandEditorPreview extends MemoryCommandPreview {
	viewerId: string;
	background: boolean;
}

export const MEMORY_COMMAND_DIAGNOSTICS = {
	MemoryCommandChooseCodex: 'Choose a local Codex agent for memory drafting.',
	MemoryCommandLocalOnly: 'SSH and Federation agents cannot generate memory drafts.',
	MemoryCommandSeparateApiRequired:
		'The Codex login cannot generate isolated drafts. Create the separate OpenAI API entry in the OS credential store (service maestro.memory-draft.openai, account is the selected agent ID), or create the command directly.',
	MemoryCommandCredentialStore:
		'Unlock or enable the OS credential store for the separate memory draft route.',
	MemoryCommandCredentialFormat:
		'Repair the draft credential entry. It must contain a JSON object with endpoint, apiKey and model.',
	MemoryCommandPreflightDenied:
		'The selected source, generator settings or permissions changed. Select the source again.',
	MemoryCommandEndpointRequired:
		'Set the draft credential entry endpoint to https://api.openai.com/v1/responses.',
	MemoryCommandApiKeyRequired:
		'Set a dedicated OpenAI platform API key in the draft credential entry.',
	MemoryCommandSeparateApiKeyRequired:
		'Use a separate draft API key. The configured Codex or provider key stays on its original route.',
	MemoryCommandModelRequired: 'Set an OpenAI model ID in the draft credential entry.',
	MemoryCommandDeadline: 'Memory drafting timed out. Retry with a fresh selection.',
	MemoryCommandSaveUnknown: 'Maestro could not confirm whether the command was saved.',
	MemoryCommandInvalidName: 'Use one command name without spaces, such as /release-checklist.',
	MemoryCommandReservedName: 'Maestro reserves this command name. Choose another name.',
	MemoryCommandGeneratorChanged:
		'The draft route changed. Review the generator settings and select the source again.',
	MemoryCommandRiskDenied:
		'The unattended dispatch policy refused the draft input. Choose a different excerpt or create the command directly.',
	MemoryCommandInputTooLarge: 'The composed draft input is too large. Select a shorter excerpt.',
	MemoryCommandOutputTooLarge: 'The provider response exceeded the draft output limit.',
	MemoryCommandApiAuthorization:
		'OpenAI refused the draft API credential or model access. Check the dedicated key and its project permissions.',
	MemoryCommandApiLimit:
		'OpenAI rate-limited the draft request. Check the dedicated API project limits.',
	MemoryCommandApiRejected: 'OpenAI rejected the draft request. Check the configured draft model.',
	MemoryCommandApiOutput: 'OpenAI returned no usable text draft.',
	MemoryCommandApiTransport: 'The draft request could not reach the selected OpenAI endpoint.',
} as const;

export type MemoryCommandDiagnostic = keyof typeof MEMORY_COMMAND_DIAGNOSTICS;

export function isMemoryCommandDiagnostic(value: unknown): value is MemoryCommandDiagnostic {
	return (
		typeof value === 'string' &&
		Object.prototype.hasOwnProperty.call(MEMORY_COMMAND_DIAGNOSTICS, value)
	);
}

export interface MemoryCommandAvailability {
	status: 'available' | 'plugin-unavailable' | 'permission-denied' | 'generator-unavailable';
	diagnostic?: MemoryCommandDiagnostic;
	route?: { endpoint: string; model: string; receipt: string };
}

export interface MemoryCommandDraftStatus {
	requestId: string;
	diagnostic?: MemoryCommandDiagnostic;
	status:
		| 'selected'
		| 'generating'
		| 'ready'
		| 'preview'
		| 'saving'
		| 'saved'
		| 'cancelled'
		| 'error';
}

export type MemoryCommandSaveResult =
	| { requestId: string; status: 'saved'; commands: CustomAICommand[] }
	| {
			requestId: string;
			status: 'invalid-name';
			diagnostic: 'MemoryCommandInvalidName' | 'MemoryCommandReservedName';
	  }
	| { requestId: string; status: 'retry' | 'collision' };

export interface SelectedMemoryCommandSnapshot {
	/** The host-authorized generator. Source metadata and text stay in the host. */
	generatorAgentId: string;
}

/** Closed JSON objects at the memory-command boundary, not a general schema library. */
function fields(
	value: unknown,
	required: string[],
	optional: string[] = []
): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
		Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
	);
}

function boundedString(value: unknown, max = 4096): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isMemoryCommandSourceRef(ref: unknown): ref is MemoryCommandSourceRef {
	const common = ['sourceAgentId', 'provider', 'location', 'relativePath'];
	if (fields(ref, [...common, 'codexHome', 'memoryRoot'])) {
		if (ref.provider !== 'codex' || !boundedString(ref.codexHome) || !boundedString(ref.memoryRoot))
			return false;
	} else if (
		!fields(ref, [...common, 'kind', 'binding']) ||
		!(
			ref.kind === 'translated-knowledge' ||
			(ref.kind === 'claude-project' && ref.provider === 'claude-code')
		) ||
		typeof ref.binding !== 'string' ||
		!/^[0-9a-f]{64}$/.test(ref.binding)
	) {
		return false;
	}
	return (
		boundedString(ref.sourceAgentId) &&
		boundedString(ref.provider) &&
		boundedString(ref.relativePath) &&
		fields(ref.location, ['kind']) &&
		ref.location.kind === 'local'
	);
}

export interface MemoryCommandFileSelection {
	sourceAgentId: string;
	relativePath: string;
	generatorAgentId: string;
	textSnapshot?: string;
	selection?: MemoryCommandSnapshot['selection'];
}

export function isMemoryCommandFileSelection(value: unknown): value is MemoryCommandFileSelection {
	return (
		fields(
			value,
			['sourceAgentId', 'relativePath', 'generatorAgentId'],
			['textSnapshot', 'selection']
		) &&
		boundedString(value.sourceAgentId) &&
		boundedString(value.relativePath) &&
		boundedString(value.generatorAgentId) &&
		(value.textSnapshot === undefined ||
			(typeof value.textSnapshot === 'string' &&
				value.textSnapshot.length <= MEMORY_COMMAND_MAX_BYTES &&
				new TextEncoder().encode(value.textSnapshot).byteLength <= MEMORY_COMMAND_MAX_BYTES))
	);
}

/** The renderer and main validate the same text and UTF-16 offsets before copying or slicing. */
export function validateMemoryCommandSnapshot(snapshot: MemoryCommandSnapshot): void {
	if (
		!fields(snapshot, ['sourceRef', 'textSnapshot', 'dirty'], ['selection']) ||
		!isMemoryCommandSourceRef(snapshot.sourceRef) ||
		typeof snapshot.dirty !== 'boolean' ||
		typeof snapshot.textSnapshot !== 'string'
	) {
		throw new Error('Invalid memory snapshot');
	}
	if (
		snapshot.textSnapshot.length > MEMORY_COMMAND_MAX_BYTES ||
		new TextEncoder().encode(snapshot.textSnapshot).byteLength > MEMORY_COMMAND_MAX_BYTES
	) {
		throw new Error('Memory snapshot exceeds 128 KiB');
	}
	const selection = snapshot.selection;
	if (selection !== undefined) {
		if (!fields(selection, ['start', 'end'])) throw new Error('Invalid memory snapshot selection');
		const { start, end } = selection;
		const text = snapshot.textSnapshot;
		const splitsSurrogate = (offset: number) =>
			offset > 0 &&
			offset < text.length &&
			/[\uD800-\uDBFF]/.test(text[offset - 1]) &&
			/[\uDC00-\uDFFF]/.test(text[offset]);
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < 0 ||
			end < start ||
			end > text.length ||
			splitsSurrogate(start) ||
			splitsSurrogate(end)
		) {
			throw new Error('Invalid memory snapshot selection');
		}
	}
}

/** Validate the renderer's provisional selection; its ID and execution hints confer no authority. */
export function validateMemoryCommandSelection(
	value: unknown
): asserts value is MemoryCommandSelection {
	if (
		!fields(
			value,
			['sourceRef', 'textSnapshot', 'dirty', 'requestId', 'status', 'generator'],
			['selection']
		) ||
		!boundedString(value.requestId) ||
		value.status !== 'selected' ||
		!fields(value.generator, ['agentId', 'provider', 'model', 'effort']) ||
		!boundedString(value.generator.agentId) ||
		value.generator.provider !== 'codex' ||
		typeof value.generator.model !== 'string' ||
		value.generator.model.length > 4096 ||
		typeof value.generator.effort !== 'string' ||
		value.generator.effort.length > 4096
	) {
		throw new Error('Invalid memory command selection');
	}
	validateMemoryCommandSnapshot({
		sourceRef: value.sourceRef,
		textSnapshot: value.textSnapshot,
		dirty: value.dirty,
		selection: value.selection,
	} as MemoryCommandSnapshot);
}

/** Keep the existing command spelling; the global editor adds its existing leading slash on save. */
export function isMemoryCommandDraft(value: unknown): value is MemoryCommandDraft {
	return (
		fields(value, ['command', 'description', 'prompt']) &&
		boundedString(value.command, 256) &&
		boundedString(value.description) &&
		boundedString(value.prompt, MEMORY_COMMAND_MAX_BYTES) &&
		new TextEncoder().encode(value.prompt).byteLength <= MEMORY_COMMAND_MAX_BYTES
	);
}

/** Parse the provider envelope only after bounding the entire response, including whitespace. */
export function parseMemoryCommandDraftResponse(response: unknown): MemoryCommandDraft {
	if (
		typeof response !== 'string' ||
		response.length > MEMORY_COMMAND_MAX_BYTES ||
		new TextEncoder().encode(response).byteLength > MEMORY_COMMAND_MAX_BYTES
	)
		throw new Error('MemoryCommandApiOutput');
	try {
		const parsed: unknown = JSON.parse(response);
		if (!fields(parsed, ['draft']) || !isMemoryCommandDraft(parsed.draft))
			throw new Error('MemoryCommandInvalid');
		return { ...parsed.draft };
	} catch {
		throw new Error('MemoryCommandApiOutput');
	}
}

/** Local CLI secret authenticates the host; viewerId separates concurrent CLI workflows. */
export type MemoryCommandCliRequest =
	| { action: 'availability'; viewerId: string; generatorId: unknown }
	| {
			action: 'select';
			viewerId: string;
			selection: unknown;
			source?: unknown;
			routeReceipt?: unknown;
	  }
	| {
			action: 'generate' | 'cancel' | 'preview';
			viewerId: string;
			draftRequestId: string;
			background?: boolean;
			editor?: boolean;
	  }
	| { action: 'status'; viewerId: string; draftRequestId: string; receiptOnly?: boolean }
	| { action: 'save'; viewerId: string; draftRequestId: string; draft: unknown };
