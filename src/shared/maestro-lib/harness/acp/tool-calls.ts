/**
 * ACP tool calls as the tool cards of the transcript.
 *
 * An agent sends a call once, then only the fields that change. A card needs the whole
 * call, so this keeps each call of a turn and gives back its full state.
 */

import type { ToolCall, ToolCallContent, ToolCallUpdate, ToolKind } from '@agentclientprotocol/sdk';
import { createTwoFilesPatch } from 'diff';
import { nonEmptyString, isRecord } from '../../../typeGuards';
import { acpContentText } from './content';

/** A longer diff is shown as a whole-file change instead. */
const DIFF_TIMEOUT_MS = 50;

/** The tool names the cards already know. An agent that names its tool keeps that name. */
const TOOL_NAMES: Partial<Record<ToolKind, string>> = {
	read: 'Read',
	edit: 'Edit',
	delete: 'Delete',
	move: 'Move',
	search: 'Search',
	execute: 'Bash',
	think: 'Think',
	fetch: 'Fetch',
};
/** The kinds whose location is the file they work on, not something they found. */
const FILE_KINDS: ReadonlySet<ToolKind> = new Set(['read', 'edit', 'delete', 'move']);

type ToolCallFields = Partial<Omit<ToolCall, 'toolCallId' | '_meta'>>;

interface TrackedCall {
	fields: ToolCallFields;
	/** Fixed when the call begins, as the name of a card is. */
	toolName: string;
	patch?: string;
	text?: string;
	told?: string;
}

export interface AcpToolState {
	status: 'running' | 'completed' | 'failed';
	input: Record<string, unknown>;
	output?: unknown;
	locations?: Array<{ path: string; line?: number }>;
}

export class AcpToolCalls {
	private readonly calls = new Map<string, TrackedCall>();

	/** The call after this update, or undefined when the update changed nothing on its card. */
	apply(update: ToolCall | ToolCallUpdate): { toolName: string; state: AcpToolState } | undefined {
		const fields = reportedFields(update);
		let call = this.calls.get(update.toolCallId);
		if (!call) {
			call = { fields: {}, toolName: toolNameOf(fields) };
			this.calls.set(update.toolCallId, call);
		}
		// A call that ended stays ended: a late progress report does not open it again.
		if (hasEnded(call.fields) && !hasEnded(fields)) delete fields.status;
		call.fields = { ...call.fields, ...fields };
		if (fields.content) {
			call.patch = patchOf(fields.content);
			call.text = textOf(fields.content);
		}
		const state = stateOf(call);
		const told = JSON.stringify(state);
		if (told === call.told) return undefined;
		call.told = told;
		return { toolName: call.toolName, state };
	}
}

/** Left out and null both mean that a field did not change. */
function reportedFields(update: ToolCall | ToolCallUpdate): ToolCallFields {
	const { title, name, kind, status, content, locations, rawInput, rawOutput } = update;
	const fields = { title, name, kind, status, content, locations, rawInput, rawOutput };
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));
}

function hasEnded({ status }: ToolCallFields): boolean {
	return status === 'completed' || status === 'failed';
}

function toolNameOf({ name, kind, title }: ToolCallFields): string {
	return nonEmptyString(name) ?? (kind && TOOL_NAMES[kind]) ?? nonEmptyString(title) ?? 'tool';
}

function stateOf({ fields, toolName, patch, text }: TrackedCall): AcpToolState {
	const { status, locations, rawOutput } = fields;
	const output = text || rawOutput;
	return {
		status: status === 'completed' || status === 'failed' ? status : 'running',
		input: inputOf(fields, toolName, patch),
		...(output !== undefined ? { output } : {}),
		...(locations?.length
			? {
					locations: locations.map(({ path, line }) => ({
						path,
						...(typeof line === 'number' ? { line } : {}),
					})),
				}
			: {}),
	};
}

/** The tool's own arguments, plus what the cards read that only the protocol fields carry. */
function inputOf(
	{ rawInput, title, kind, locations, content }: ToolCallFields,
	toolName: string,
	patch: string | undefined
): Record<string, unknown> {
	const input: Record<string, unknown> = isRecord(rawInput)
		? { ...rawInput }
		: rawInput === undefined
			? {}
			: { input: rawInput };
	const has = (...keys: string[]) => keys.some((key) => input[key] != null);

	const command = kind === 'execute' ? /^`([^`]+)`$/.exec(title?.trim() ?? '')?.[1] : undefined;
	if (command && !has('command', 'cmd')) input.command = command;
	const isNews = title && title !== toolName && title !== input.command && !command;
	if (isNews && !has('description')) input.description = title;

	const changed = content?.find((item) => item.type === 'diff');
	const path = changed?.path ?? (kind && FILE_KINDS.has(kind) ? locations?.[0]?.path : undefined);
	if (path && !has('path', 'file_path', 'filePath', 'file')) input.path = path;
	if (patch && !has('patch', 'old_string', 'oldText')) input.patch = patch;
	return input;
}

function textOf(content: ToolCallContent[]): string {
	return content.map(outputText).filter(Boolean).join('\n\n');
}

function outputText(item: ToolCallContent): string {
	switch (item.type) {
		case 'content':
			return acpContentText(item.content);
		case 'diff':
			// Shown as the call's patch.
			return '';
		case 'terminal':
			// Maestro offers no terminal, so an agent that names one runs it itself.
			return `Terminal: ${item.terminalId}`;
		default:
			return unknownContent(item);
	}
}

function unknownContent(item: never): string {
	return `Content: ${String((item as { type?: unknown }).type)}`;
}

/** Every file the call changed, as one unified diff. */
function patchOf(content: ToolCallContent[]): string | undefined {
	const patches = content.flatMap((item) =>
		item.type === 'diff' ? [filePatch(item.path, item.oldText ?? undefined, item.newText)] : []
	);
	return patches.length > 0 ? patches.join('\n') : undefined;
}

function filePatch(path: string, before: string | undefined, after: string): string {
	const from = before === undefined ? '/dev/null' : path;
	const patch = createTwoFilesPatch(from, path, before ?? '', after, undefined, undefined, {
		context: 3,
		timeout: DIFF_TIMEOUT_MS,
	});
	// The library puts an `Index:` header first, which the cards do not read.
	if (patch) return patch.slice(patch.indexOf(`--- ${from}`));
	const lines = (text: string, sign: string) =>
		text === ''
			? []
			: text
					.replace(/\n$/, '')
					.split('\n')
					.map((line) => sign + line);
	const removed = lines(before ?? '', '-');
	const added = lines(after, '+');
	return [
		`--- ${from}`,
		`+++ ${path}`,
		`@@ -${removed.length ? 1 : 0},${removed.length} +${added.length ? 1 : 0},${added.length} @@`,
		...removed,
		...added,
		'',
	].join('\n');
}
