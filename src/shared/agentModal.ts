/**
 * Agent modals: a report or a form an agent builds and `maestro-cli modal`
 * puts on the user's screen, and the answer that goes back.
 *
 * The main process owns every modal (src/main/agent-modals/controller.ts) and
 * broadcasts the open ones on `AGENT_MODALS_CHANGED_CHANNEL`. The renderer
 * draws each inside one frame that Maestro owns, with a banner that says an
 * agent made it, so no agent content can pass for a Maestro dialog.
 *
 * The body is one of two things:
 * - `blocks`: a BlockView spec (src/shared/blockSpec.ts), drawn by Maestro.
 * - `html`: a page in Concerto's sandboxed frame, with a style kit and a small
 *   `maestro` script API added (src/main/agent-modals/html-kit.ts).
 */

import { collectFields, lintBlockSpec, toBlocks, type BlockSpec } from './blockSpec';

/** Main to renderer push: every open modal, after each change. */
export const AGENT_MODALS_CHANGED_CHANNEL = 'agentModals:changed';

/** Main to renderer request: where one modal is drawn, for `modal inspect`. */
export const AGENT_MODAL_SNAPSHOT_CHANNEL = 'remote:getAgentModalSnapshot';

/** WebSocket message type for `maestro-cli modal`, and its reply. */
export const AGENT_MODAL_COMMAND = 'agent_modal_command';
export const AGENT_MODAL_COMMAND_RESULT = 'agent_modal_command_result';

/** postMessage channel between an HTML modal's page and its host. */
export const AGENT_MODAL_FRAME_CHANNEL = 'maestro-agent-modal-v1';

export const AGENT_MODAL_SIZES = ['sm', 'md', 'lg', 'xl', 'full'] as const;
export type AgentModalSize = (typeof AGENT_MODAL_SIZES)[number];

export const AGENT_MODAL_TONES = ['primary', 'neutral', 'danger'] as const;
export type AgentModalTone = (typeof AGENT_MODAL_TONES)[number];

/** A footer button. Pressing it answers the modal with `id` as the action. */
export interface AgentModalAction {
	id: string;
	label: string;
	tone: AgentModalTone;
}

/**
 * - `open`: on screen, waiting its turn, or set aside.
 * - `submitted`: the user answered, or finished reading.
 * - `dismissed`: the user closed it without an answer.
 * - `closed`: the agent took it down.
 */
export type AgentModalStatus = 'open' | 'submitted' | 'dismissed' | 'closed';

export interface AgentModalRecord {
	id: string;
	title: string;
	mode: 'blocks' | 'html';
	/** The spec, in `blocks` mode. */
	blocks?: BlockSpec;
	/** The page's document revision, in `html` mode. A new one reloads the frame. */
	htmlRevision?: number;
	/** What `maestro.data` holds in an HTML page. */
	data?: unknown;
	size: AgentModalSize;
	actions: AgentModalAction[];
	/** The agent that opened it. Absent when no agent could be named. */
	agentId?: string;
	/** Its name, looked up by Maestro. Never taken from the caller. */
	agentName?: string;
	/** The AI tab the answer goes back to. */
	tabId?: string;
	/** Announce it and wait for the user to open it, instead of coming up. */
	background: boolean;
	createdAt: number;
	updatedAt: number;
	status: AgentModalStatus;
	/** The button that was pressed. */
	action?: string;
	values?: Record<string, unknown>;
	settledAt?: number;
	/** What the user answered before they reopened it. The form starts from this. */
	previousValues?: Record<string, unknown>;
}

/** An ended modal in the list of recent ones, without its content. */
export interface AgentModalSummary extends Pick<
	AgentModalRecord,
	'id' | 'title' | 'agentId' | 'agentName' | 'status' | 'action' | 'createdAt' | 'settledAt'
> {
	/** It asked something, so its end was an answer. Otherwise it was a report. */
	asks: boolean;
}

/** What the user did, sent from the renderer. */
export type AgentModalResponse =
	| { kind: 'submit'; action?: string; values?: Record<string, unknown> }
	| { kind: 'dismiss' };

export interface AgentModalRespondResult {
	success: boolean;
	error?: string;
	/** Set when no CLI is waiting: the renderer sends this to the agent's tab. */
	deliver?: { agentId: string; tabId: string; message: string };
}

/** Where the renderer drew a modal, and what its page logged. */
export interface AgentModalSnapshot {
	rect: { x: number; y: number; width: number; height: number };
	viewport: { width: number; height: number };
	logs: Array<{ level: string; message: string; timestamp: number; line?: number }>;
}

export interface AgentModalInspection {
	image: { width: number; height: number; scaleFactor: number };
	imageDataUrl: string;
	viewport: { width: number; height: number };
	logs: AgentModalSnapshot['logs'];
}

/** The fields of a modal an agent can set. `update` sends only the changed ones. */
export interface AgentModalContent {
	title?: string;
	blocks?: BlockSpec;
	html?: string;
	data?: unknown;
	size?: AgentModalSize;
	actions?: AgentModalAction[];
}

export type AgentModalCommandRequest =
	| {
			action: 'open';
			id: string;
			content: AgentModalContent & { title: string };
			agentId?: string;
			tabId?: string;
			background: boolean;
	  }
	| { action: 'update'; id: string; content: AgentModalContent }
	| { action: 'close' | 'result' | 'inspect'; id: string }
	| { action: 'reopen'; id: string; background: boolean }
	| { action: 'wait'; id: string; waitMs: number }
	| { action: 'list'; recent: boolean };

export interface AgentModalCommandResult {
	success: boolean;
	error?: string;
	modal?: AgentModalRecord;
	modals?: AgentModalRecord[];
	/** The ended ones, newest first. Set when `list` asked for them. */
	recent?: AgentModalSummary[];
	inspection?: AgentModalInspection;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_TITLE_CHARS = 120;
const MAX_ACTIONS = 5;
/** Longest one `wait` request is held. The CLI asks again until its own deadline. */
export const AGENT_MODAL_WAIT_SLICE_MS = 20_000;
/** Bound on a page's data and on an answer. */
export const MAX_AGENT_MODAL_JSON_CHARS = 512_000;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const bad = (error: string): { ok: false; error: string } => ({ ok: false, error });

function optionalString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseActions(raw: unknown): Parsed<AgentModalAction[]> {
	if (!Array.isArray(raw)) return bad('actions must be an array');
	if (raw.length > MAX_ACTIONS) return bad(`A modal takes at most ${MAX_ACTIONS} buttons`);
	const actions: AgentModalAction[] = [];
	for (const entry of raw as Array<Partial<AgentModalAction> | null>) {
		const id = optionalString(entry?.id);
		const label = optionalString(entry?.label);
		if (!id || !label) return bad('Each button needs an id and a label');
		if (actions.some((action) => action.id === id))
			return bad(`The button id "${id}" is used twice`);
		// The first button is the answer the agent expects, unless it says otherwise.
		const tone = entry?.tone ?? (actions.length === 0 ? 'primary' : 'neutral');
		if (!AGENT_MODAL_TONES.includes(tone)) {
			return bad(`Unknown button tone "${String(tone)}" (use ${AGENT_MODAL_TONES.join(', ')})`);
		}
		actions.push({ id, label, tone });
	}
	return { ok: true, value: actions };
}

function parseContent(raw: Record<string, unknown>): Parsed<AgentModalContent> {
	const content: AgentModalContent = {};
	if (raw.title !== undefined) {
		const title = optionalString(raw.title);
		if (!title) return bad('The title cannot be empty');
		content.title = title.slice(0, MAX_TITLE_CHARS);
	}
	if (raw.blocks !== undefined && raw.html !== undefined) {
		return bad('A modal is either blocks or HTML, not both');
	}
	if (raw.blocks !== undefined) {
		const problems = lintBlockSpec(raw.blocks);
		if (problems.length > 0) return bad(`Invalid block spec:\n  ${problems.join('\n  ')}`);
		content.blocks = raw.blocks as BlockSpec;
	}
	if (raw.html !== undefined) {
		if (typeof raw.html !== 'string' || !raw.html.trim()) return bad('The HTML is empty');
		content.html = raw.html;
	}
	if (raw.data !== undefined) {
		if (JSON.stringify(raw.data).length > MAX_AGENT_MODAL_JSON_CHARS) {
			return bad(`The data is over ${MAX_AGENT_MODAL_JSON_CHARS} characters`);
		}
		content.data = raw.data;
	}
	if (raw.size !== undefined) {
		if (!(AGENT_MODAL_SIZES as readonly unknown[]).includes(raw.size)) {
			return bad(`Unknown size "${String(raw.size)}" (use ${AGENT_MODAL_SIZES.join(', ')})`);
		}
		content.size = raw.size as AgentModalSize;
	}
	if (raw.actions !== undefined) {
		const actions = parseActions(raw.actions);
		if (!actions.ok) return actions;
		content.actions = actions.value;
	}
	return { ok: true, value: content };
}

/** Validate a raw `agent_modal_command` message. */
export function parseAgentModalCommand(
	raw: Record<string, unknown>
): Parsed<AgentModalCommandRequest> {
	const { action } = raw;
	if (action === 'list') return { ok: true, value: { action, recent: raw.recent === true } };
	const id = optionalString(raw.id);
	if (!id || !ID_PATTERN.test(id)) {
		return bad('A modal id is 1 to 64 letters, digits, dots, dashes or underscores');
	}
	switch (action) {
		case 'open': {
			const content = parseContent(raw);
			if (!content.ok) return content;
			const { title, blocks, html } = content.value;
			if (!title) return bad('A modal needs a title');
			if (blocks === undefined && html === undefined) return bad('A modal needs a body');
			return {
				ok: true,
				value: {
					action,
					id,
					content: { ...content.value, title },
					agentId: optionalString(raw.agentId),
					tabId: optionalString(raw.tabId),
					background: raw.background === true,
				},
			};
		}
		case 'update': {
			const content = parseContent(raw);
			if (!content.ok) return content;
			if (Object.keys(content.value).length === 0) return bad('Nothing to update');
			return { ok: true, value: { action, id, content: content.value } };
		}
		case 'wait': {
			const waitMs = typeof raw.waitMs === 'number' && raw.waitMs > 0 ? raw.waitMs : 0;
			return {
				ok: true,
				value: { action, id, waitMs: Math.min(waitMs, AGENT_MODAL_WAIT_SLICE_MS) },
			};
		}
		case 'reopen':
			return { ok: true, value: { action, id, background: raw.background === true } };
		case 'close':
		case 'result':
		case 'inspect':
			return { ok: true, value: { action, id } };
		default:
			return bad(`Unknown modal action: ${String(action)}`);
	}
}

/** Validate what a renderer (a browser client included) sends as the user's answer. */
export function parseAgentModalResponse(raw: unknown): AgentModalResponse | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const { kind, action, values } = raw as Record<string, unknown>;
	if (kind === 'dismiss') return { kind };
	if (kind !== 'submit') return null;
	if (values !== undefined) {
		if (typeof values !== 'object' || values === null || Array.isArray(values)) return null;
		if (JSON.stringify(values).length > MAX_AGENT_MODAL_JSON_CHARS) return null;
	}
	return {
		kind,
		action: optionalString(action),
		values: values as Record<string, unknown> | undefined,
	};
}

/** Whether the user can enter something: a field, or anything at all on an HTML page. */
export function agentModalTakesInput(modal: Pick<AgentModalRecord, 'mode' | 'blocks'>): boolean {
	return modal.mode === 'html' || collectFields(toBlocks(modal.blocks)).length > 0;
}

/**
 * Whether the modal asks the user something. A blocks modal with no field and
 * no button of its own is a report: closing it is reading it, and nothing is
 * sent back. An HTML page can always submit, so it always may ask.
 */
export function agentModalAsks(
	modal: Pick<AgentModalRecord, 'mode' | 'blocks' | 'actions'>
): boolean {
	return modal.actions.length > 0 || agentModalTakesInput(modal);
}

/** The buttons in the footer: the agent's own, or the ones its content implies. */
export function agentModalFooter(
	modal: Pick<AgentModalRecord, 'mode' | 'blocks' | 'actions'>
): AgentModalAction[] {
	if (modal.actions.length > 0) return modal.actions;
	// A page draws its own controls, so it gets a footer only when it asks for one.
	if (modal.mode === 'html') return [];
	return agentModalAsks(modal)
		? [{ id: 'submit', label: 'Submit', tone: 'primary' }]
		: [{ id: 'done', label: 'Done', tone: 'primary' }];
}

/**
 * The answer as a message to the agent, for when no CLI was left waiting for it.
 * `changed` is for a modal the user had answered before and then reopened.
 */
export function formatAgentModalAnswer(modal: AgentModalRecord, changed = false): string {
	const lines = [
		`I ${changed ? 'changed my answer to' : 'answered'} your modal "${modal.title}" (id \`${modal.id}\`)${
			modal.action ? ` with \`${modal.action}\`` : ''
		}.`,
	];
	if (modal.values && Object.keys(modal.values).length > 0) {
		// Indented, not fenced: an answer that holds a fence cannot break out of it.
		const json = JSON.stringify(modal.values, null, 2);
		lines.push('', ...json.split('\n').map((line) => `    ${line}`));
	}
	return lines.join('\n');
}

/** What the notice for a waiting modal says. A title that ends its own sentence gets no second period. */
export function agentModalNoticeText(title: string): string {
	return `${title}${/[.!?]$/.test(title) ? '' : '.'} Click to open it.`;
}

/** One line a person reads in the CLI. */
export function describeAgentModal(
	modal: Pick<AgentModalRecord, 'id' | 'title' | 'agentName' | 'status' | 'action'>
): string {
	const by = modal.agentName ? ` by ${modal.agentName}` : '';
	const action = modal.action ? ` (${modal.action})` : '';
	return `${modal.id}  ${modal.status}${action}  "${modal.title}"${by}`;
}
