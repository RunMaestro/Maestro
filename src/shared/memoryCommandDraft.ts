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

export interface MemoryCommandDraftStatus {
	requestId: string;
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
	| { requestId: string; status: 'retry' | 'collision' };

export interface SelectedMemoryCommandSnapshot {
	requestId: string;
	sourceRef: MemoryCommandSourceRef;
	text: string;
	dirty: boolean;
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
		throw new Error('MemoryCommandInvalid');
	try {
		const parsed: unknown = JSON.parse(response);
		if (!fields(parsed, ['draft']) || !isMemoryCommandDraft(parsed.draft))
			throw new Error('MemoryCommandInvalid');
		return { ...parsed.draft };
	} catch {
		throw new Error('MemoryCommandInvalid');
	}
}

/** Local CLI secret authenticates the host; viewerId separates concurrent CLI workflows. */
export type MemoryCommandCliRequest =
	| { action: 'select'; viewerId: string; selection: unknown; source?: unknown }
	| {
			action: 'generate' | 'status' | 'cancel' | 'preview';
			viewerId: string;
			draftRequestId: string;
			background?: boolean;
			editor?: boolean;
	  }
	| { action: 'save'; viewerId: string; draftRequestId: string; draft: unknown };
