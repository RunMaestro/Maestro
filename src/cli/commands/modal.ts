// Modal commands - an agent puts a report or a form on the user's screen and
// gets the answer back. Every verb rides the one `agent_modal_command` message
// to the main-process controller in src/main/agent-modals/.
//
// The answer has two ways home. `--wait` keeps this process asking until the
// user answers, and prints it. Without it (or when this process is gone by
// then) Maestro sends the answer to the caller's tab as a message.
//
// There is no verb that answers a modal: only the user may do that.

import { ExitCode, exitWith } from '../exit-codes';
import { isQuiet } from '../output/verbosity';
import { savePngDataUrl } from '../services/save-png';
import {
	failPlain,
	resolveOptionalAgentOrFail,
	runDesktopCommand,
} from '../services/session-command';
import { parseCliSeconds, resolveCliPath, resolveInlineOrFileBody } from '../utils/parse';
import { readCallerIdentity, readCallerAutoRunId } from '../../shared/agentDelegation';
import {
	AGENT_MODAL_COMMAND,
	AGENT_MODAL_COMMAND_RESULT,
	AGENT_MODAL_WAIT_SLICE_MS,
	describeAgentModal,
	parseAgentModalCommand,
	type AgentModalAction,
	type AgentModalCommandResult,
	type AgentModalRecord,
} from '../../shared/agentModal';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { errorText } from '../../shared/serializeError';
import { generateUUID } from '../../shared/uuid';

/** Room for the desktop to answer a held `wait` after its slice ends. */
const WAIT_REPLY_MARGIN_MS = 10_000;

interface JsonOption {
	json?: boolean;
}

interface WaitOptions extends JsonOption {
	wait?: boolean;
	timeout?: string;
}

interface ModalContentOptions extends JsonOption {
	title?: string;
	body?: string;
	bodyFile?: string;
	markdown?: string;
	markdownFile?: string;
	htmlFile?: string;
	data?: string;
	dataFile?: string;
	size?: string;
	action?: string[];
}

export interface ModalOpenOptions extends ModalContentOptions, WaitOptions {
	agent?: string;
	background?: boolean;
	focus?: boolean;
}

export interface ModalReopenOptions extends JsonOption {
	background?: boolean;
	focus?: boolean;
}

export interface ModalListOptions extends JsonOption {
	recent?: boolean;
}

export type ModalUpdateOptions = ModalContentOptions;
export type ModalResultOptions = WaitOptions;

export interface ModalInspectOptions extends JsonOption {
	output: string;
}

function invalid(message: string, json?: boolean): never {
	if (json) console.log(JSON.stringify({ success: false, error: message }));
	else console.error(`Error: ${message}`);
	return exitWith(ExitCode.InvalidUsage);
}

function send(
	payload: Record<string, unknown>,
	options: JsonOption,
	timeoutMs?: number
): Promise<AgentModalCommandResult> {
	return runDesktopCommand<AgentModalCommandResult>({
		payload: { type: AGENT_MODAL_COMMAND, ...payload },
		responseType: AGENT_MODAL_COMMAND_RESULT,
		json: options.json,
		timeoutMs,
	});
}

function requireModal(result: AgentModalCommandResult, json?: boolean): AgentModalRecord {
	return result.modal ?? failPlain('Maestro answered without the modal', json);
}

function readFileArg(file: string | undefined, flag: string): string | undefined {
	return file === undefined
		? undefined
		: resolveInlineOrFileBody(undefined, resolveCliPath(file), flag);
}

function parseJsonArg(text: string, what: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`${what} is not valid JSON: ${errorText(error)}`);
	}
}

/** `id:Label` or `id:Label:tone`. A label may hold a colon of its own. */
function parseAction(raw: string): Omit<AgentModalAction, 'tone'> & { tone?: string } {
	const match = /^([^:]+):(.+?)(?::(primary|neutral|danger))?$/.exec(raw.trim());
	if (!match) throw new Error(`--action expects id:Label or id:Label:tone, got "${raw}"`);
	return { id: match[1], label: match[2], tone: match[3] };
}

/** The content flags as wire fields. Throws a sentence for a bad one. */
function readContent(options: ModalContentOptions): Record<string, unknown> {
	const body = options.body ?? readFileArg(options.bodyFile, '--body-file');
	const markdown = options.markdown ?? readFileArg(options.markdownFile, '--markdown-file');
	const html = readFileArg(options.htmlFile, '--html-file');
	if ([body, markdown, html].filter((given) => given !== undefined).length > 1) {
		throw new Error('Give one kind of content: --body, --markdown, or --html-file');
	}
	const data = options.data ?? readFileArg(options.dataFile, '--data-file');
	return {
		...(options.title !== undefined ? { title: options.title } : {}),
		...(body !== undefined ? { blocks: parseJsonArg(body, 'The block spec') } : {}),
		...(markdown !== undefined ? { blocks: [{ kind: 'text', content: markdown }] } : {}),
		...(html !== undefined ? { html } : {}),
		...(data !== undefined ? { data: parseJsonArg(data, '--data') } : {}),
		...(options.size !== undefined ? { size: options.size } : {}),
		...(options.action?.length ? { actions: options.action.map(parseAction) } : {}),
	};
}

/** Build a request and check it here, so a bad spec fails before it is sent. */
function buildRequest(
	build: () => Record<string, unknown>,
	json: boolean | undefined
): Record<string, unknown> {
	let request: Record<string, unknown>;
	try {
		request = build();
	} catch (error) {
		return invalid(errorText(error), json);
	}
	const parsed = parseAgentModalCommand(request);
	return parsed.ok ? request : invalid(parsed.error, json);
}

function report(modal: AgentModalRecord, json: boolean | undefined, line: string): void {
	if (json) console.log(JSON.stringify({ success: true, modal }, null, 2));
	else if (!isQuiet()) console.log(line);
}

/** Print how a modal ended, and exit 1 when that was not with an answer. */
function reportOutcome(modal: AgentModalRecord, json?: boolean): void {
	const { id, status, action, values } = modal;
	if (json) {
		console.log(JSON.stringify({ success: true, id, status, action, values }, null, 2));
	} else {
		console.log(describeAgentModal(modal));
		if (values && Object.keys(values).length > 0) console.log(JSON.stringify(values, null, 2));
	}
	if (status === 'dismissed' || status === 'closed') exitWith(ExitCode.GeneralError);
}

function readDeadline(options: WaitOptions): number {
	if (options.timeout === undefined) return Number.POSITIVE_INFINITY;
	try {
		return Date.now() + parseCliSeconds(options.timeout, '--timeout') * 1000;
	} catch (error) {
		return invalid(errorText(error), options.json);
	}
}

/** Refuse a wait that could hold an unattended run forever. */
function checkWait(options: WaitOptions): void {
	if (options.timeout !== undefined && !options.wait) {
		invalid('--timeout needs --wait', options.json);
	}
	if (options.wait && options.timeout === undefined && readCallerAutoRunId(process.env)) {
		invalid(
			'An Auto Run may have nobody at the screen. Give --wait a --timeout, or do not wait.',
			options.json
		);
	}
}

async function waitForAnswer(id: string, deadline: number, json?: boolean): Promise<void> {
	for (;;) {
		const waitMs = Math.min(AGENT_MODAL_WAIT_SLICE_MS, Math.max(0, deadline - Date.now()));
		const modal = requireModal(
			await send({ action: 'wait', id, waitMs }, { json }, waitMs + WAIT_REPLY_MARGIN_MS),
			json
		);
		if (modal.status !== 'open') return reportOutcome(modal, json);
		if (Date.now() >= deadline) {
			const next = modal.tabId
				? 'The answer will arrive as a message in your tab.'
				: `Read it later with: maestro-cli modal result ${id}`;
			const error = `No answer yet. The modal is still open. ${next}`;
			if (json) console.log(JSON.stringify({ success: false, error, id, status: 'open' }));
			else console.error(error);
			return exitWith(ExitCode.Timeout);
		}
	}
}

/** `maestro-cli modal open [id]` */
export async function modalOpen(id: string | undefined, options: ModalOpenOptions): Promise<void> {
	const { json } = options;
	checkWait(options);
	const deadline = readDeadline(options);
	const caller = readCallerIdentity(process.env);
	const asked = resolveOptionalAgentOrFail(options.agent, json);
	if (caller && asked && asked !== caller.agentId) {
		invalid('An agent opens a modal as itself. Leave out --agent.', json);
	}
	const request = buildRequest(
		() => ({
			action: 'open',
			id: id ?? `modal-${generateUUID().slice(0, 8)}`,
			...readContent(options),
			agentId: caller?.agentId ?? asked,
			tabId: caller?.tabId,
			background: resolveBackgroundFlag(options, 'modal-open'),
		}),
		json
	);
	const modal = requireModal(await send(request, options), json);
	if (options.wait) {
		// On stderr, so stdout holds the answer alone.
		if (!json && !isQuiet()) console.error(`Opened "${modal.title}" (${modal.id}). Waiting...`);
		return waitForAnswer(modal.id, deadline, json);
	}
	const next = modal.tabId
		? 'The answer will arrive as a message in your tab.'
		: `Read the answer with: maestro-cli modal result ${modal.id} --wait`;
	report(modal, json, `Opened "${modal.title}" (${modal.id}). ${next}`);
}

/** `maestro-cli modal update <id>` */
export async function modalUpdate(id: string, options: ModalUpdateOptions): Promise<void> {
	const request = buildRequest(
		() => ({ action: 'update', id, ...readContent(options) }),
		options.json
	);
	const modal = requireModal(await send(request, options), options.json);
	report(modal, options.json, `Updated "${modal.title}" (${id})`);
}

/** `maestro-cli modal close <id>` */
export async function modalClose(id: string, options: JsonOption): Promise<void> {
	const modal = requireModal(await send({ action: 'close', id }, options), options.json);
	report(modal, options.json, `Closed "${modal.title}" (${id})`);
}

/** `maestro-cli modal reopen <id>` */
export async function modalReopen(id: string, options: ModalReopenOptions): Promise<void> {
	const background = resolveBackgroundFlag(options, 'modal-open');
	const modal = requireModal(
		await send({ action: 'reopen', id, background }, options),
		options.json
	);
	report(modal, options.json, `Reopened "${modal.title}" (${id})`);
}

/** `maestro-cli modal list` */
export async function modalList(options: ModalListOptions): Promise<void> {
	const { modals = [], recent } = await send(
		{ action: 'list', recent: options.recent === true },
		options
	);
	if (options.json) {
		console.log(JSON.stringify({ success: true, modals, recent }, null, 2));
		return;
	}
	if (modals.length === 0) console.log('No agent modals are open');
	for (const modal of [...modals, ...(recent ?? [])]) console.log(describeAgentModal(modal));
}

/** `maestro-cli modal result <id>` */
export async function modalResult(id: string, options: ModalResultOptions): Promise<void> {
	checkWait(options);
	if (options.wait) return waitForAnswer(id, readDeadline(options), options.json);
	reportOutcome(
		requireModal(await send({ action: 'result', id }, options), options.json),
		options.json
	);
}

/** `maestro-cli modal inspect <id> --output <png>` */
export async function modalInspect(id: string, options: ModalInspectOptions): Promise<void> {
	const { inspection } = await send({ action: 'inspect', id }, options);
	if (!inspection) return failPlain('Maestro answered without a picture', options.json);
	let output: string;
	try {
		output = savePngDataUrl(inspection.imageDataUrl, options.output);
	} catch (error) {
		return failPlain(errorText(error), options.json);
	}
	const { viewport, image, logs } = inspection;
	if (options.json) {
		console.log(JSON.stringify({ success: true, id, output, viewport, image, logs }, null, 2));
		return;
	}
	console.log(`Saved ${output} (${image.width}x${image.height} px)`);
	for (const { level, message, line } of logs) {
		console.log(`  [${level}]${line ? `:${line}` : ''} ${message}`);
	}
}
