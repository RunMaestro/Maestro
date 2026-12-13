// Movement command - compose the agent-driven "living view" in the Maestro desktop
// app. The movement is a roomy main-window surface where the agent free-places
// items (add/update/move/remove/clear), each rendering a BlockView spec (the
// same JSON block vocabulary as `view --type view`). Rides the same bridge as
// notify/view.

import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import {
	CONCERTO_CREATION_PHASES,
	CONCERTO_PROGRESS_MAX_STEPS,
	CONCERTO_PROGRESS_NOTE_VALUES,
	MOVEMENT_OPS,
	MOVEMENT_VIEW_TYPES,
	type ConcertoCreationPhase,
	type ConcertoProgressNote,
	type ConcertoProgressNoteValue,
	type MovementOp,
	type MovementPayload,
	type MovementStateSnapshot,
	type MovementViewType,
} from '../../shared/movement-types';
import type {
	ConcertoDesignerAction,
	ConcertoDesignerActionResult,
	MovementDesignerInspection,
} from '../../shared/concerto-html';
import { exitIfMaestroNotRunning, failPlain, runDesktopCommand } from '../services/session-command';
import { resolveInlineOrFileBody } from '../utils/parse';
import { ExitCode, exitWith } from '../exit-codes';
import { parseBase64DataUrl } from '../../shared/dataUrl';
import { errorText } from '../../shared/serializeError';

interface MovementAddOptions {
	type?: string;
	x?: string;
	y?: string;
	width?: string;
	height?: string;
	title?: string;
	body?: string;
	bodyFile?: string;
	htmlFile?: string;
	json?: boolean;
}

interface MovementBeginOptions {
	x?: string;
	y?: string;
	width?: string;
	height?: string;
	title?: string;
	json?: boolean;
}

interface MovementMoveOptions {
	x?: string;
	y?: string;
	json?: boolean;
}

interface MovementRemoveOptions {
	json?: boolean;
}

interface MovementProgressOptions {
	title?: string;
	phase?: string;
	step?: string;
	steps?: string;
	notes?: string;
	json?: boolean;
}

interface MovementInspectOptions {
	output?: string;
	json?: boolean;
}

interface MovementInteractOptions {
	click?: string;
	type?: string;
	value?: string;
	json?: boolean;
}

/** Resolve and validate a Movement's native-view or HTML document mode. */
function resolveViewType(
	options: MovementAddOptions,
	defaultToView: boolean
): MovementViewType | undefined {
	if (options.htmlFile && options.type && options.type !== 'html') {
		failPlain('--html-file requires --type html (or omit --type)');
	}
	const raw = options.type ?? (options.htmlFile ? 'html' : defaultToView ? 'view' : undefined);
	if (raw === undefined) return undefined;
	if (!MOVEMENT_VIEW_TYPES.includes(raw as MovementViewType)) {
		failPlain(`--type must be one of: ${MOVEMENT_VIEW_TYPES.join(', ')}`);
	}
	return raw as MovementViewType;
}

/** Resolve inline/file content, with --html-file as an ergonomic HTML alias. */
function resolveMovementBody(options: MovementAddOptions): string | undefined {
	if (options.bodyFile && options.htmlFile) {
		failPlain('use only one of --body-file or --html-file');
	}
	try {
		return resolveInlineOrFileBody(options.body, options.htmlFile ?? options.bodyFile);
	} catch (error) {
		return failPlain(errorText(error));
	}
}

/** Parse an optional numeric flag, honoring the command's output mode on failure. */
function parseNum(
	name: string,
	raw: string | undefined,
	json: boolean | undefined
): number | undefined {
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (!Number.isFinite(n)) {
		failPlain(`--${name} must be a number`, json);
	}
	return n;
}

/** Parse comma-separated musical substeps such as `sixteenth+dotted,eighth+triad`. */
function parseProgressNotes(
	raw: string | undefined,
	json: boolean | undefined
): ConcertoProgressNote[] | undefined {
	if (raw === undefined) return undefined;
	const tokens = raw.split(',').map((token) => token.trim().toLowerCase());
	if (tokens.some((token) => !token) || tokens.length > CONCERTO_PROGRESS_MAX_STEPS) {
		failPlain(
			`--notes must contain 1 through ${CONCERTO_PROGRESS_MAX_STEPS} comma-separated notes`,
			json
		);
	}
	return tokens.map((token, index) => {
		const [rawValue, ...rawModifiers] = token.split('+');
		if (!CONCERTO_PROGRESS_NOTE_VALUES.includes(rawValue as ConcertoProgressNoteValue)) {
			failPlain(`--notes entry ${index + 1} must start with quarter, eighth, or sixteenth`, json);
		}
		const modifiers = new Set(rawModifiers);
		const unknownModifier = rawModifiers.find(
			(modifier) => !['dotted', 'triad', 'tie'].includes(modifier)
		);
		if (unknownModifier || modifiers.size !== rawModifiers.length) {
			failPlain(`--notes entry ${index + 1} has an invalid or duplicate modifier`, json);
		}
		if (modifiers.has('tie') && index === tokens.length - 1) {
			failPlain('--notes cannot tie the final note forward', json);
		}
		return {
			value: rawValue as ConcertoProgressNoteValue,
			...(modifiers.has('dotted') && { dotted: true }),
			...(modifiers.has('triad') && { triad: true }),
			...(modifiers.has('tie') && { tie: true }),
		};
	});
}

/** Send one movement op over the bridge and report the result. */
async function sendMovement(
	payload: MovementPayload,
	json: boolean | undefined,
	successMessage: string
): Promise<void> {
	if (!MOVEMENT_OPS.includes(payload.op)) {
		return failPlain(`op must be one of: ${MOVEMENT_OPS.join(', ')}`);
	}
	await runDesktopCommand({
		payload: { type: 'movement', ...payload },
		responseType: 'movement_result',
		json,
		fallbackError: 'Failed to update movement',
		onSuccess: () => {
			if (json) console.log(JSON.stringify({ success: true, id: payload.id, op: payload.op }));
			else console.log(successMessage);
		},
	});
}

type MovementIdOperation = MovementOp | 'inspect' | 'interact';

function requireId(id: string, op: MovementIdOperation, json?: boolean): void {
	if (!id.trim()) {
		failPlain(`id cannot be empty for movement ${op}`, json);
	}
	if (id !== id.trim()) {
		failPlain('Movement item id must not contain surrounding whitespace', json);
	}
}

export async function movementAdd(id: string, options: MovementAddOptions): Promise<void> {
	requireId(id, 'add', options.json);
	const viewType = resolveViewType(options, true);
	const body = resolveMovementBody(options);
	if (!body) {
		return failPlain(
			viewType === 'html'
				? '--body, --body-file, or --html-file (an HTML document) is required'
				: '--body or --body-file (a JSON block spec) is required'
		);
	}
	await sendMovement(
		{
			op: 'add',
			id,
			viewType,
			x: parseNum('x', options.x, options.json),
			y: parseNum('y', options.y, options.json),
			width: parseNum('width', options.width, options.json),
			height: parseNum('height', options.height, options.json),
			title: options.title,
			body,
		},
		options.json,
		`Movement item '${id}' added`
	);
}

/** Immediately reserve a host-rendered Concerto frame before authored HTML exists. */
export async function movementBegin(id: string, options: MovementBeginOptions): Promise<void> {
	requireId(id, 'begin', options.json);
	const title = options.title?.trim();
	if (!title) return failPlain('movement begin requires --title <text>', options.json);
	await sendMovement(
		{
			op: 'begin',
			id,
			viewType: 'html',
			x: parseNum('x', options.x, options.json),
			y: parseNum('y', options.y, options.json),
			width: parseNum('width', options.width, options.json),
			height: parseNum('height', options.height, options.json),
			title,
		},
		options.json,
		`Concerto '${title}' started`
	);
}

export async function movementUpdate(id: string, options: MovementAddOptions): Promise<void> {
	requireId(id, 'update', options.json);
	const viewType = resolveViewType(options, false);
	await sendMovement(
		{
			op: 'update',
			id,
			viewType,
			x: parseNum('x', options.x, options.json),
			y: parseNum('y', options.y, options.json),
			width: parseNum('width', options.width, options.json),
			height: parseNum('height', options.height, options.json),
			title: options.title,
			body: resolveMovementBody(options),
		},
		options.json,
		`Movement item '${id}' updated`
	);
}

export async function movementMove(id: string, options: MovementMoveOptions): Promise<void> {
	requireId(id, 'move', options.json);
	const x = parseNum('x', options.x, options.json);
	const y = parseNum('y', options.y, options.json);
	if (x === undefined || y === undefined) {
		return failPlain('movement move requires --x and --y');
	}
	await sendMovement({ op: 'move', id, x, y }, options.json, `Movement item '${id}' moved`);
}

export async function movementRemove(id: string, options: MovementRemoveOptions): Promise<void> {
	requireId(id, 'remove', options.json);
	await sendMovement({ op: 'remove', id }, options.json, `Movement item '${id}' removed`);
}

export async function movementClear(options: MovementRemoveOptions): Promise<void> {
	await sendMovement({ op: 'clear' }, options.json, 'Movement cleared');
}

/** Report one Concerto subagent's current design phase without mutating its window. */
export async function movementProgress(
	id: string,
	options: MovementProgressOptions
): Promise<void> {
	requireId(id, 'progress', options.json);
	const title = options.title?.trim();
	if (!title) return failPlain('movement progress requires --title <text>', options.json);
	if (!CONCERTO_CREATION_PHASES.includes(options.phase as ConcertoCreationPhase)) {
		return failPlain(
			`--phase must be one of: ${CONCERTO_CREATION_PHASES.join(', ')}`,
			options.json
		);
	}
	const phase = options.phase as ConcertoCreationPhase;
	const notes = parseProgressNotes(options.notes, options.json);
	const steps = parseNum('steps', options.steps, options.json) ?? notes?.length ?? 1;
	const step = parseNum('step', options.step, options.json) ?? 1;
	if (!Number.isInteger(steps) || steps < 1 || steps > CONCERTO_PROGRESS_MAX_STEPS) {
		return failPlain(
			`--steps must be an integer from 1 through ${CONCERTO_PROGRESS_MAX_STEPS}`,
			options.json
		);
	}
	if (!Number.isInteger(step) || step < 1 || step > steps) {
		return failPlain(`--step must be an integer from 1 through --steps (${steps})`, options.json);
	}
	if (notes && notes.length !== steps) {
		return failPlain(`--notes must contain exactly --steps (${steps}) entries`, options.json);
	}
	await sendMovement(
		{ op: 'progress', id, title, phase, step, steps, ...(notes && { notes }) },
		options.json,
		`Concerto '${title}' is ${phase}, step ${step} of ${steps}`
	);
}

/** Read the current movement layout (items + size) so you can place around it. */
export async function movementState(options: { json?: boolean }): Promise<void> {
	await runDesktopCommand<{
		success: boolean;
		snapshot?: MovementStateSnapshot | null;
		error?: string;
	}>({
		payload: { type: 'get_movement_state' },
		responseType: 'movement_state_result',
		json: options.json,
		fallbackError: 'Failed to read movement state',
		onSuccess: (result) => {
			const snapshot = result.snapshot ?? { items: [], width: 0, height: 0, hidden: false };
			if (options.json) {
				console.log(JSON.stringify(snapshot));
				return;
			}
			console.log(
				`Movement ${snapshot.width}x${snapshot.height}, ${snapshot.items.length} active item(s)${snapshot.hidden ? ', layer hidden' : ''}:`
			);
			for (const it of snapshot.items) {
				const title = it.title ? `  "${it.title}"` : '';
				console.log(`  ${it.id}  (${it.x},${it.y}) ${it.width}x${it.height} z${it.z}${title}`);
			}
		},
	});
}

/** Capture the live mockup exactly as rendered and save it as a PNG. */
export async function movementInspect(id: string, options: MovementInspectOptions): Promise<void> {
	requireId(id, 'inspect', options.json);
	if (!options.output) {
		return failPlain('movement inspect requires --output <png>', options.json);
	}
	const result = await runDesktopCommand<{
		success: boolean;
		inspection?: MovementDesignerInspection | null;
		error?: string;
	}>({
		payload: { type: 'get_movement_designer_inspection', id },
		responseType: 'movement_designer_inspection_result',
		json: options.json,
		fallbackError: `Could not inspect HTML Movement '${id}'`,
	});
	if (!result?.inspection) {
		return failPlain(result?.error || `Could not inspect HTML Movement '${id}'`, options.json);
	}
	const parsed = parseBase64DataUrl(result.inspection.imageDataUrl);
	if (!parsed || parsed.mediaType !== 'image/png') {
		return failPlain('Maestro returned an invalid designer screenshot', options.json);
	}
	const screenshot = Buffer.from(parsed.base64, 'base64');
	const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	if (
		screenshot.length < pngSignature.length ||
		!screenshot.subarray(0, pngSignature.length).equals(pngSignature)
	) {
		return failPlain('Maestro returned an invalid designer screenshot', options.json);
	}
	const output = path.resolve(options.output);
	try {
		mkdirSync(path.dirname(output), { recursive: true });
		writeFileSync(output, screenshot);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failPlain(errorText(error), options.json);
	}
	const report = {
		id,
		output,
		ready: result.inspection.ready,
		viewport: result.inspection.viewport,
		image: result.inspection.image,
		logs: result.inspection.logs,
	};
	if (options.json) {
		console.log(JSON.stringify(report));
		return;
	}
	console.log(
		`Saved HTML Movement '${id}' preview to ${output} (${report.viewport.width}x${report.viewport.height} CSS px, ${report.image.width}x${report.image.height} image px at ${report.image.scaleFactor}x)`
	);
	if (report.logs.length === 0) {
		console.log('Runtime diagnostics: clean');
		return;
	}
	console.log(`Runtime diagnostics (${report.logs.length}):`);
	for (const entry of report.logs) {
		const location = entry.line ? `:${entry.line}${entry.column ? `:${entry.column}` : ''}` : '';
		console.log(`  [${entry.level}]${location} ${entry.message}`);
	}
}

/** Click or enter text inside a live sandboxed HTML Movement by CSS selector. */
export async function movementInteract(
	id: string,
	options: MovementInteractOptions
): Promise<void> {
	requireId(id, 'interact', options.json);
	const selected = [options.click !== undefined, options.type !== undefined].filter(Boolean).length;
	if (selected !== 1) {
		return failPlain('movement interact requires exactly one of --click or --type', options.json);
	}
	if (options.type !== undefined && options.value === undefined) {
		return failPlain('--type requires --value', options.json);
	}
	const action: ConcertoDesignerAction =
		options.click !== undefined
			? { kind: 'click', selector: options.click }
			: { kind: 'type', selector: options.type ?? '', value: options.value ?? '' };
	await runDesktopCommand<{
		success: boolean;
		result?: ConcertoDesignerActionResult;
		error?: string;
	}>({
		payload: { type: 'interact_movement_designer', id, action },
		responseType: 'movement_designer_interaction_result',
		json: options.json,
		checkSuccess: false,
		onSuccess: (response) => {
			const result = response.result;
			if (!response.success || !result?.ok) {
				const error = result?.message || response.error || 'Designer interaction failed';
				if (options.json) console.log(JSON.stringify({ success: false, error, result }));
				else console.error(`Error: ${error}`);
				exitWith(ExitCode.GeneralError);
			}
			if (options.json) console.log(JSON.stringify({ success: true, result }));
			else console.log(`${result.message}: ${result.selector}`);
		},
	});
}
