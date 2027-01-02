// Sketch Book commands - `maestro-cli sketch ...` (spec section 9).
//
// The CLI half of the verbs that need no room: create, list, open, read and
// export a sketch. Each rides the `sketch_command` WS message to the SAME
// SketchService the `sketch:*` IPC handlers call, so the app must be running
// and the result is the one the Sketch tab works from.
//
// - `new --agent <id>` creates a sketch owned by a local agent and opens it in
//   a BACKGROUND tab there (spec Q5); `--focus` shows it instead. It never
//   shares: sharing is always a human action.
// - `list [--agent]` lists every sketch, or the ones one agent owns.
// - `open <sketchId>` shows the sketch in a tab on its agent; `--background`
//   adds the tab without moving the view.
// - `rename <sketchId> <name>` renames the sketch record (tab labels are the
//   tabs' own). `delete <sketchId>` deletes it and closes its tabs, the same
//   as the Sketch Books list; it is refused while the sketch is shared. A
//   person confirms at the terminal (or passes `--yes`); an agent caller gets
//   the desktop confirmation (A1).
// - `read <sketchId>` prints a summary of the saved board, or with
//   `--format elements` its live Excalidraw elements as JSON.
// - `close <sketchId>` closes its tab and `rename-tab <sketchId> <name>` relabels
//   it. The drawing and its own name stay.
// - `delete-elements <sketchId> <elementId...>`, `clear <sketchId>` and
//   `load <sketchId> <file>` change the drawing in the desktop window, so an
//   open canvas takes the change. From an agent caller each raises the desktop
//   confirmation and is stamped as that agent's (A1).
// - `export <sketchId> --format png|svg|json --output <path>` writes the saved
//   board to a file. PNG and SVG are drawn by the desktop window, JSON is the
//   `.excalidraw` file itself.
//
// - `screening-consent grant|revoke|status --engine jev|openjev` stores or
//   revokes the conductor's consent to screen guest text on a cloud System One
//   engine (spec section 8.10). A person at the terminal reads the disclosure
//   and answers it (or passes `--yes`); an agent caller gets the desktop
//   confirmation instead (A1), and nothing is stored unless the conductor
//   allows it. `revoke` and `status` run.
//
// - `share <sketchId> [--role rw|ro] [--expires-days n] [--label]` shares the
//   sketch on RunMaestro.ai (the room on the first share) and prints the new
//   link, which holds the room key; its cap is sealed on the desktop.
//   `link <sketchId> <capId>` prints a live link again, `reset-link` revokes
//   one and prints its replacement, `unshare` archives the room,
//   `revoke-link <sketchId> <capId>` revokes one link, `rotate` resets all
//   access. From an agent caller each raises the
//   desktop confirmation and runs only on Allow (A1); a person runs them.
// - `owner status|register|sign-out` is this device's RunMaestro.ai sign-in,
//   which sharing needs. `register --email <address> [--wait]` sends the
//   confirmation email and, with `--wait`, waits for the click.
//
// - `requests` lists the open `@bot` requests (spec section 5): guest
//   requests waiting on approval, running turns, held replies, and the
//   conductor's own messages that can run again with full access.
//   `approve <replyTo>` and `deny <replyTo>` answer an approval chip,
//   `escalate <replyTo>` is "Run with full access" (Q2), and `publish` /
//   `discard <replyTo>` answer a held reply. From an agent caller, approve,
//   escalate and publish raise the desktop confirmation and run only on
//   Allow (A1); deny and discard run.
// - `chat <sketchId> [message...] [--last n]` reads the chat pane and, with
//   a message, posts it as the conductor first, through the Sketch tab's
//   composer path: `@bot` asks the agent, anything else goes to the room. An
//   agent caller's post raises the desktop confirmation (A1), and an agent
//   caller reads a guest's message as withheld: nothing screened it.
//
// - `bot-policy <sketchId> [conductor|writers]` reads or sets who may ask the
//   bot (spec section 5): the conductor alone, or read-write guests too (B2).
//   `writers` is refused while B2 is unavailable (the reason says why). A
//   person reads the trust warning and answers it (or passes `--yes`); an
//   agent caller gets the desktop confirmation (A1). `conductor` runs.
//
// - `stats <sketchId>` prints the room's `room.stats` (hosted spec section 8):
//   its screening value, every member with counters and lock state, and every
//   link with expiry and `@bot` suspension. `kick <sketchId> <actorId>
//   [--minutes n]` disconnects a guest and blocks that device for a while
//   (revoking the link is the real fix), `unlock <sketchId> <actorId>` clears
//   a guest's lockout, `unsuspend <sketchId> <capId>` gives a link back its
//   `@bot` access. From an agent caller, unlock and unsuspend raise the
//   desktop confirmation (A1); kick runs. `audit <sketchId>` prints the gate's
//   audit log (spec section 8.8): every decision, never the text.
//
// `read` and `export` work from the SAVED scene, which the tab autosaves within
// a second of an edit.
//
// Encore-gated: `src/cli/index.ts` registers the command with
// `encoreCommand()`, so it is hidden and refused while `sketchBook` is off. The
// app's service refuses too, with the same text and the same `--json` code.

import { promises as fs } from 'fs';
import { ExitCode } from '../exit-codes';
import { failCommand, resolveAgentOrFail, sendBridgeCommand } from '../services/session-command';
import { readLiveSessions } from '../services/storage';
import { formatTextTable } from '../output/formatter';
import { resolveCliPath } from '../utils/parse';
import { encoreRefusalFields } from '../utils/encore-gate';
import { canPrompt, confirmOnTerminal } from '../utils/confirm';
import { callerMessageFields, readCallerIdentity } from '../../shared/agentDelegation';
import {
	isSketchCloudEngine,
	sketchCloudEngineLabel,
	sketchCloudScreeningDisclosure,
	type SketchCloudEngine,
	type SketchScreeningConsentStatus,
} from '../../shared/sketch/cloud-consent';
import { formatCountNoun, formatRelativeTime, formatSize } from '../../shared/formatters';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import {
	isSketchExportFormat,
	isSketchOwnerOp,
	isSketchReadFormat,
	isSketchScreeningConsentOp,
	type ExportedSketch,
	type OpenedSketch,
	type SketchCommandAction,
	type SketchExportFile,
	type SketchExportFormat,
	type SketchReading,
	type SketchSceneEditResult,
	type SketchTabCommandResult,
	type SketchOwnerCommandResult,
	type SketchSceneSummary,
	type SketchMintedLink,
	type SketchShareResult,
	type SketchChatEntry,
	type SketchChatReading,
} from '../../shared/sketch/commands';
import { describeSketchActor } from '../../shared/sketch/attribution';
import {
	describeSketchVerdict,
	sketchBotOpNeedsConfirmation,
	type SketchBotDecisionOp,
	type SketchBotRequestInfo,
} from '../../shared/sketch/bot-requests';
import {
	sketchB2TrustWarning,
	SKETCH_B2_TOGGLE_LABEL,
	type SketchBotPolicyStatus,
} from '../../shared/sketch/bot-policy';
import type { SketchOwnerStatus } from '../../shared/sketch/server';
import {
	describeRoomStatsActor,
	describeRoomStatsCap,
	describeSketchAuditDecision,
	sketchRoomAdminNeedsConfirmation,
	SKETCH_KICK_NOTE,
	type SketchAuditEntry,
	type SketchRoomActionOp,
	type SketchRoomAudit,
	type SketchRoomStatsReading,
} from '../../shared/sketch/room-admin';
import {
	sketchScreenOutageBanner,
	sketchScreenOutageTotal,
	sketchScreeningBadgeLabel,
} from '../../shared/sketch/room-stats';
import {
	BOT_POLICIES,
	type BotPolicy,
	type SketchLinkRole,
	type SketchRecord,
} from '../../shared/sketch/types';

/** Opening a tab waits on the window that owns the agent. */
const OPEN_TIMEOUT_MS = 20_000;
/** The first PNG or SVG loads Excalidraw and its fonts in the window. */
const EXPORT_TIMEOUT_MS = 60_000;
/** An agent's grant waits on the conductor answering the desktop confirmation. */
const CONSENT_CONFIRM_TIMEOUT_MS = 5 * 60_000;
/** A share uploads the whole board (and its images) before the link exists. */
const SHARE_TIMEOUT_MS = 4 * 60_000;
/** An agent's share waits on the conductor first (A1), then uploads. */
const AGENT_SHARE_TIMEOUT_MS = CONSENT_CONFIRM_TIMEOUT_MS + SHARE_TIMEOUT_MS;
/** `owner register --wait`: the app polls for up to 15 minutes. */
const OWNER_WAIT_TIMEOUT_MS = 16 * 60_000;

export interface SketchNewOptions {
	agent: string;
	name?: string;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}

export interface SketchListOptions {
	agent?: string;
	json?: boolean;
}

export interface SketchOpenOptions {
	background?: boolean;
	/** Show the tab's Collaborate panel too. */
	collaborate?: boolean;
	focus?: boolean;
	json?: boolean;
}

export interface SketchRenameOptions {
	json?: boolean;
}

export interface SketchDeleteOptions {
	yes?: boolean;
	json?: boolean;
}

export interface SketchReadOptions {
	format?: string;
	json?: boolean;
}

export interface SketchScreeningConsentOptions {
	engine?: string;
	yes?: boolean;
	json?: boolean;
}

export interface SketchShareCliOptions {
	role?: string;
	expiresDays?: string;
	label?: string;
	json?: boolean;
}

export interface SketchSharingCliOptions {
	json?: boolean;
}

export interface SketchOwnerOptions {
	email?: string;
	wait?: boolean;
	json?: boolean;
}

export interface SketchRequestsCliOptions {
	json?: boolean;
}

export interface SketchChatCliOptions {
	json?: boolean;
	/** Messages to print, newest last. */
	last?: string;
}

/** Messages `sketch chat` prints when `--last` is not given. */
const CHAT_DEFAULT_LAST = 20;

export interface SketchBotPolicyCliOptions {
	yes?: boolean;
	json?: boolean;
}

export interface SketchRoomCliOptions {
	json?: boolean;
}

export interface SketchKickCliOptions {
	minutes?: string;
	json?: boolean;
}

export interface SketchAuditCliOptions {
	flagged?: boolean;
	json?: boolean;
}

export interface SketchExportOptions {
	format?: string;
	output?: string;
	json?: boolean;
}

interface SketchReply<T> {
	type: string;
	success: boolean;
	error?: string;
	response?: T;
}

/** One `sketch_command` round trip. Exits on any failure; returns the response. */
async function request<T>(
	action: SketchCommandAction,
	fields: Record<string, unknown>,
	json: boolean | undefined,
	timeoutMs?: number
): Promise<T> {
	const reply = await sendBridgeCommand<SketchReply<T>>(
		{ type: 'sketch_command', action, ...fields },
		'sketch_result',
		json,
		timeoutMs,
		encoreRefusalFields('sketchBook')
	);
	return reply.response as T;
}

function requireSketchId(sketchId: string, json?: boolean): string {
	const id = sketchId.trim();
	if (!id) failCommand('A sketch id is required.', json, ExitCode.InvalidUsage);
	return id;
}

function agentName(agentId: string): string {
	try {
		return readLiveSessions().find((s) => s.id === agentId)?.name ?? '(agent removed)';
	} catch {
		return agentId.slice(0, 8);
	}
}

function printJson(value: unknown): void {
	console.log(JSON.stringify(value, null, 2));
}

export async function sketchNew(options: SketchNewOptions): Promise<void> {
	const agentId = resolveAgentOrFail(options.agent, options.json);
	const background = resolveBackgroundFlag(options, 'sketch-new');
	const name = options.name?.trim() || undefined;
	const opened = await request<OpenedSketch>(
		'new',
		{ agentId, name, background },
		options.json,
		OPEN_TIMEOUT_MS
	);
	if (options.json) {
		printJson({ success: true, ...opened, background });
		return;
	}
	console.log(
		`Created sketch "${opened.record.name}" on ${agentName(agentId)}${background ? ' (background tab)' : ''}`
	);
	console.log(`  Sketch: ${opened.record.sketchId}`);
	if (opened.tabId) console.log(`  Tab: ${opened.tabId}`);
}

export async function sketchList(options: SketchListOptions): Promise<void> {
	const agentId = options.agent ? resolveAgentOrFail(options.agent, options.json) : undefined;
	const records = await request<SketchRecord[]>('list', { agentId }, options.json);
	if (options.json) {
		printJson({ success: true, sketches: records });
		return;
	}
	if (records.length === 0) {
		console.log(agentId ? `${agentName(agentId)} owns no sketches.` : 'No sketches yet.');
		return;
	}
	const names = new Map<string, string>();
	const rows = records.map((record) => {
		if (!names.has(record.ownerAgentId)) {
			names.set(record.ownerAgentId, agentName(record.ownerAgentId));
		}
		return [
			record.sketchId,
			record.name,
			names.get(record.ownerAgentId) ?? '',
			formatRelativeTime(record.createdAt),
			record.share ? 'shared' : 'local',
		];
	});
	console.log(formatTextTable(['ID', 'NAME', 'AGENT', 'CREATED', 'STATE'], rows));
}

export async function sketchOpen(sketchId: string, options: SketchOpenOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const background = resolveBackgroundFlag(options, 'sketch-open');
	const opened = await request<OpenedSketch>(
		'open',
		{ sketchId: id, background, ...(options.collaborate ? { collaborate: true } : {}) },
		options.json,
		OPEN_TIMEOUT_MS
	);
	if (options.json) {
		printJson({ success: true, ...opened, background });
		return;
	}
	console.log(`Opened sketch "${opened.record.name}"${background ? ' (background tab)' : ''}`);
	if (opened.tabId) console.log(`  Tab: ${opened.tabId}`);
}

export async function sketchRename(
	sketchId: string,
	name: string,
	options: SketchRenameOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	if (!name.trim()) failCommand('A new name is required.', options.json, ExitCode.InvalidUsage);
	const record = await request<SketchRecord>('rename', { sketchId: id, name }, options.json);
	if (options.json) {
		printJson({ success: true, record });
		return;
	}
	console.log(`Renamed sketch ${record.sketchId} to "${record.name}"`);
}

/**
 * Ask a person at the terminal before a change that loses a drawing. An agent
 * caller is not asked here: the desktop confirmation answers for it (A1).
 */
async function confirmAsPerson(
	question: string,
	options: { yes?: boolean; json?: boolean }
): Promise<ReturnType<typeof readCallerIdentity>> {
	const caller = readCallerIdentity(process.env);
	if (caller || options.yes) return caller;
	if (!canPrompt()) {
		failCommand(
			'This needs a confirmation. Run it in a terminal, or pass --yes.',
			options.json,
			ExitCode.InvalidUsage
		);
	}
	if (!(await confirmOnTerminal(question))) failCommand('Nothing was changed.', options.json);
	return caller;
}

export async function sketchClose(sketchId: string, options: { json?: boolean }): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const { record, tabId } = await request<SketchTabCommandResult>(
		'close',
		{ sketchId: id },
		options.json
	);
	if (options.json) {
		printJson({ success: true, record, tabId });
		return;
	}
	console.log(
		tabId ? `Closed the tab of sketch "${record.name}"` : `Sketch "${record.name}" has no open tab`
	);
}

export async function sketchRenameTab(
	sketchId: string,
	name: string,
	options: SketchRenameOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	if (!name.trim()) failCommand('A new name is required.', options.json, ExitCode.InvalidUsage);
	const { record, tabId } = await request<SketchTabCommandResult>(
		'rename-tab',
		{ sketchId: id, name },
		options.json
	);
	if (!tabId) {
		failCommand(`Sketch "${record.name}" has no open tab. Open it first.`, options.json);
	}
	if (options.json) {
		printJson({ success: true, record, tabId, name: name.trim() });
		return;
	}
	console.log(`Renamed the tab of sketch "${record.name}" to "${name.trim()}"`);
}

/** Send one scene edit and report what it did. */
async function editScene(
	action: 'delete-elements' | 'clear' | 'load',
	fields: Record<string, unknown>,
	caller: ReturnType<typeof readCallerIdentity>,
	json: boolean | undefined,
	describe: (result: SketchSceneEditResult) => string
): Promise<void> {
	const result = await request<SketchSceneEditResult>(
		action,
		{ ...fields, ...callerMessageFields(caller) },
		json,
		caller ? CONSENT_CONFIRM_TIMEOUT_MS + EXPORT_TIMEOUT_MS : EXPORT_TIMEOUT_MS
	);
	if (json) {
		printJson({ success: true, ...result });
		return;
	}
	console.log(describe(result));
	if (result.missing.length > 0) console.log(`  Not in the drawing: ${result.missing.join(', ')}`);
}

export async function sketchDeleteElements(
	sketchId: string,
	elementIds: string[],
	options: { json?: boolean }
): Promise<void> {
	await editScene(
		'delete-elements',
		{ sketchId: requireSketchId(sketchId, options.json), elementIds },
		readCallerIdentity(process.env),
		options.json,
		({ record, elements }) =>
			`Deleted ${formatCountNoun(elements.length, 'element')} from sketch "${record.name}"`
	);
}

export async function sketchClear(sketchId: string, options: SketchDeleteOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const caller = await confirmAsPerson(`Remove everything drawn in sketch ${id}?`, options);
	await editScene(
		'clear',
		{ sketchId: id },
		caller,
		options.json,
		({ record, elements }) =>
			`Cleared sketch "${record.name}" (${formatCountNoun(elements.length, 'element')})`
	);
}

export async function sketchLoad(
	sketchId: string,
	file: string,
	options: SketchDeleteOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const filePath = resolveCliPath(file);
	const caller = await confirmAsPerson(
		`Replace the drawing in sketch ${id} with ${filePath}?`,
		options
	);
	await editScene(
		'load',
		{ sketchId: id, filePath },
		caller,
		options.json,
		({ record, elements }) =>
			`Loaded ${formatCountNoun(elements.length, 'element')} into sketch "${record.name}"`
	);
}

export async function sketchDelete(sketchId: string, options: SketchDeleteOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const caller = await confirmAsPerson(`Delete sketch ${id}? This cannot be undone.`, options);
	await request<void>(
		'delete',
		{ sketchId: id, ...callerMessageFields(caller) },
		options.json,
		caller ? CONSENT_CONFIRM_TIMEOUT_MS : undefined
	);
	if (options.json) {
		printJson({ success: true, sketchId: id });
		return;
	}
	console.log(`Deleted sketch ${id}.`);
}

/** The human reading of a summary: counts, then shapes, then connections. */
export function formatSketchSummary(record: SketchRecord, summary: SketchSceneSummary): string {
	const lines = [`${record.name} (${record.sketchId})`];
	const types = Object.entries(summary.byType)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([type, count]) => `${count} ${type}`);
	lines.push(
		`  ${summary.elementCount} element${summary.elementCount === 1 ? '' : 's'}${types.length ? `: ${types.join(', ')}` : ''}`
	);
	if (summary.fileCount > 0) lines.push(`  ${summary.fileCount} embedded image(s)`);
	if (summary.bounds) {
		const { minX, minY, maxX, maxY } = summary.bounds;
		lines.push(`  Bounds: ${Math.round(maxX - minX)} x ${Math.round(maxY - minY)}`);
	}
	if (summary.shapes.length > 0) {
		lines.push('', 'Shapes:');
		for (const shape of summary.shapes) {
			lines.push(`  ${shape.type} ${shape.id}${shape.label ? `  "${shape.label}"` : ''}`);
		}
	}
	if (summary.connections.length > 0) {
		lines.push('', 'Connections:');
		for (const link of summary.connections) {
			const label = link.label ? `  "${link.label}"` : '';
			lines.push(`  ${link.from ?? '(loose)'} -> ${link.to ?? '(loose)'}${label}  [${link.id}]`);
		}
	}
	return lines.join('\n');
}

export async function sketchRead(sketchId: string, options: SketchReadOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const format = options.format ?? 'summary';
	if (!isSketchReadFormat(format)) {
		failCommand(
			`--format expects summary or elements, got "${format}"`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	const reading = await request<SketchReading>('read', { sketchId: id, format }, options.json);
	if (options.json) {
		printJson({ success: true, ...reading });
		return;
	}
	if (reading.format === 'elements') {
		// Elements are data, not prose: print them as JSON either way.
		printJson(reading.elements);
		return;
	}
	console.log(formatSketchSummary(reading.record, reading.summary));
}

/** The bytes an exported file holds. */
export function exportFileBytes(file: SketchExportFile): Buffer {
	return Buffer.from(file.data, file.encoding === 'base64' ? 'base64' : 'utf8');
}

export async function sketchExport(sketchId: string, options: SketchExportOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const format = options.format;
	if (!isSketchExportFormat(format)) {
		failCommand(
			`--format expects png, svg or json, got "${format ?? ''}"`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	if (!options.output?.trim()) {
		failCommand('--output <path> is required.', options.json, ExitCode.InvalidUsage);
	}
	const outputPath = resolveCliPath(options.output);
	const exported = await request<ExportedSketch>(
		'export',
		{ sketchId: id, format: format as SketchExportFormat },
		options.json,
		EXPORT_TIMEOUT_MS
	);
	const bytes = exportFileBytes(exported.file);
	try {
		await fs.writeFile(outputPath, bytes);
	} catch (error) {
		failCommand(
			`Could not write ${outputPath}: ${error instanceof Error ? error.message : String(error)}`,
			options.json
		);
	}
	if (options.json) {
		printJson({
			success: true,
			sketchId: exported.record.sketchId,
			format: exported.file.format,
			mimeType: exported.file.mimeType,
			path: outputPath,
			bytes: bytes.length,
		});
		return;
	}
	console.log(
		`Exported "${exported.record.name}" as ${exported.file.format.toUpperCase()} to ${outputPath} (${formatSize(bytes.length)})`
	);
}

/** The human reading of the consent state. */
export function formatScreeningConsentStatus(status: SketchScreeningConsentStatus): string {
	const lines: string[] = [];
	lines.push(
		status.source
			? `Screen: ${status.source.label} (${status.source.locality}${status.source.host ? `, ${status.source.host}` : ''})`
			: `Screen: none (${status.sourceProblem ?? 'off'})`
	);
	const jev = status.consent.jev;
	const openjev = status.consent.openjev;
	lines.push(
		`Consent: ${sketchCloudEngineLabel('jev')} ${jev ? `granted ${formatRelativeTime(jev.grantedAt)}` : 'not granted'}`
	);
	lines.push(
		`Consent: ${sketchCloudEngineLabel('openjev')} ${openjev ? `granted for ${openjev.host} ${formatRelativeTime(openjev.grantedAt)}` : 'not granted'}`
	);
	if (status.source?.locality === 'cloud') {
		lines.push(
			status.sourceCovered
				? 'The engine in force is covered by your consent.'
				: 'The engine in force is NOT covered: guest text stays withheld from your agent.'
		);
	}
	if (status.rooms.length > 0) {
		lines.push('', 'Live rooms:');
		for (const room of status.rooms) {
			const server = room.serverScreening
				? `server says ${room.serverScreening}`
				: 'no server echo yet';
			lines.push(
				`  ${room.sketchId}  ${room.screening}${room.liveConfirmed ? ', confirmed' : ''}  (${server})`
			);
		}
	}
	return lines.join('\n');
}

export async function sketchScreeningConsent(
	op: string,
	options: SketchScreeningConsentOptions
): Promise<void> {
	if (!isSketchScreeningConsentOp(op)) {
		failCommand(
			`screening-consent expects grant, revoke or status, got "${op}"`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	let engine: SketchCloudEngine | undefined;
	if (op !== 'status') {
		if (!isSketchCloudEngine(options.engine)) {
			failCommand(
				`--engine expects jev or openjev, got "${options.engine ?? ''}"`,
				options.json,
				ExitCode.InvalidUsage
			);
		}
		engine = options.engine as SketchCloudEngine;
	}

	const caller = readCallerIdentity(process.env);
	if (op === 'grant' && engine && !caller && !options.yes) {
		// A person grants at the terminal: show the same disclosure the desktop does.
		if (!canPrompt()) {
			failCommand(
				'Granting cloud screening needs a confirmation. Run it in a terminal, or pass --yes after reading what it sends.',
				options.json,
				ExitCode.InvalidUsage
			);
		}
		const disclosure = sketchCloudScreeningDisclosure({ engine, reason: 'grant' });
		console.log(`${disclosure.message}\n\n${disclosure.detail}\n`);
		if (!(await confirmOnTerminal(disclosure.title))) {
			failCommand('Nothing was changed.', options.json);
		}
	}

	const status = await request<SketchScreeningConsentStatus>(
		'screening-consent',
		{ op, ...(engine ? { engine } : {}), ...callerMessageFields(caller) },
		options.json,
		op === 'grant' && caller ? CONSENT_CONFIRM_TIMEOUT_MS : undefined
	);
	if (options.json) {
		printJson({ success: true, op, ...(engine ? { engine } : {}), ...status });
		return;
	}
	if (op === 'grant' && engine) {
		console.log(`Cloud screening allowed on ${sketchCloudEngineLabel(engine)}.`);
	} else if (op === 'revoke' && engine) {
		console.log(`Cloud screening consent revoked for ${sketchCloudEngineLabel(engine)}.`);
	}
	console.log(formatScreeningConsentStatus(status));
}

/** A sharing verb from an agent waits on the desktop confirmation (A1). */
function sharingTimeout(fromAgent: boolean): number {
	return fromAgent ? AGENT_SHARE_TIMEOUT_MS : SHARE_TIMEOUT_MS;
}

export async function sketchShare(sketchId: string, options: SketchShareCliOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const role = options.role ?? 'rw';
	if (role !== 'rw' && role !== 'ro') {
		failCommand(`--role expects rw or ro, got "${role}"`, options.json, ExitCode.InvalidUsage);
	}
	let expiresInDays: number | undefined;
	if (options.expiresDays !== undefined) {
		expiresInDays = Number(options.expiresDays);
		if (!Number.isSafeInteger(expiresInDays) || expiresInDays < 1) {
			failCommand(
				`--expires-days expects a whole number of days, got "${options.expiresDays}"`,
				options.json,
				ExitCode.InvalidUsage
			);
		}
	}
	const caller = readCallerIdentity(process.env);
	const result = await request<SketchShareResult>(
		'share',
		{
			sketchId: id,
			role: role as SketchLinkRole,
			...(expiresInDays !== undefined ? { expiresInDays } : {}),
			...(options.label?.trim() ? { label: options.label.trim() } : {}),
			...callerMessageFields(caller),
		},
		options.json,
		sharingTimeout(Boolean(caller))
	);
	if (options.json) {
		printJson({ success: true, ...result });
		return;
	}
	console.log(
		`${result.createdRoom ? 'Shared' : 'New link for'} "${result.record.name}" (${describeMintedLink(result.link)})`
	);
	printMintedLink(result.link);
}

/** A link's access and expiry, for the human output. */
function describeMintedLink(link: SketchMintedLink): string {
	const access = link.role === 'rw' ? 'can edit' : 'can view';
	return link.expiresAt === null
		? `${access}, never expires`
		: `${access}, expires ${new Date(link.expiresAt).toISOString().slice(0, 10)}`;
}

function printMintedLink(link: SketchMintedLink): void {
	console.log(`  Link: ${link.url}`);
	console.log(`  Link id: ${link.capId}`);
	console.log('  The link holds the room key: anyone who has it gets in.');
}

/** Read the link id argument, or fail with usage. */
function requireCapId(capId: string, json: boolean | undefined): string {
	const id = capId.trim();
	if (!id) failCommand('A link id is required.', json, ExitCode.InvalidUsage);
	return id;
}

export async function sketchLink(
	sketchId: string,
	capId: string,
	options: SketchSharingCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const cap = requireCapId(capId, options.json);
	const caller = readCallerIdentity(process.env);
	const link = await request<SketchMintedLink>(
		'link',
		{ sketchId: id, capId: cap, ...callerMessageFields(caller) },
		options.json,
		sharingTimeout(Boolean(caller))
	);
	if (options.json) {
		printJson({ success: true, link });
		return;
	}
	console.log(`Link ${link.capId} (${describeMintedLink(link)})`);
	printMintedLink(link);
}

export async function sketchResetLink(
	sketchId: string,
	capId: string,
	options: SketchSharingCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const cap = requireCapId(capId, options.json);
	const caller = readCallerIdentity(process.env);
	const result = await request<SketchShareResult>(
		'reset-link',
		{ sketchId: id, capId: cap, ...callerMessageFields(caller) },
		options.json,
		sharingTimeout(Boolean(caller))
	);
	if (options.json) {
		printJson({ success: true, ...result });
		return;
	}
	console.log(
		`Reset link ${cap} on "${result.record.name}": it no longer works. New link (${describeMintedLink(result.link)})`
	);
	printMintedLink(result.link);
}

export async function sketchUnshare(
	sketchId: string,
	options: SketchSharingCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const caller = readCallerIdentity(process.env);
	const record = await request<SketchRecord>(
		'unshare',
		{ sketchId: id, ...callerMessageFields(caller) },
		options.json,
		sharingTimeout(Boolean(caller))
	);
	if (options.json) {
		printJson({ success: true, record });
		return;
	}
	console.log(`Stopped sharing "${record.name}". The room is deleted; the sketch stays here.`);
}

export async function sketchRevokeLink(
	sketchId: string,
	capId: string,
	options: SketchSharingCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const link = requireCapId(capId, options.json);
	const caller = readCallerIdentity(process.env);
	const record = await request<SketchRecord>(
		'revoke-link',
		{ sketchId: id, capId: link, ...callerMessageFields(caller) },
		options.json,
		sharingTimeout(Boolean(caller))
	);
	if (options.json) {
		printJson({ success: true, record });
		return;
	}
	const live = record.share?.links.filter((candidate) => !candidate.revoked).length ?? 0;
	console.log(`Revoked link ${link} on "${record.name}". ${live} link(s) still work.`);
}

export async function sketchRotate(
	sketchId: string,
	options: SketchSharingCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const caller = readCallerIdentity(process.env);
	const record = await request<SketchRecord>(
		'rotate',
		{ sketchId: id, ...callerMessageFields(caller) },
		options.json,
		sharingTimeout(Boolean(caller))
	);
	if (options.json) {
		printJson({ success: true, record });
		return;
	}
	console.log(
		`Reset all access to "${record.name}": every link is revoked and the sketch is under a new key (epoch ${record.share?.keyEpoch ?? 0}). Run sketch share to invite anyone back.`
	);
}

/** The human reading of the owner sign-in. */
export function formatOwnerStatus(status: SketchOwnerStatus): string {
	if (status.state === 'signed-out') return 'Not signed in to Sketch Book sharing.';
	const where = status.serverUrl ?? '';
	const other = status.otherServer ? ' (not the server Sketch Book uses now)' : '';
	if (status.state === 'pending') {
		return `Waiting for ${status.email} to confirm the email from ${where}${other}.`;
	}
	return `Signed in as ${status.email} on ${where}${other}.`;
}

export async function sketchOwner(op: string, options: SketchOwnerOptions): Promise<void> {
	if (!isSketchOwnerOp(op)) {
		failCommand(
			`owner expects status, register or sign-out, got "${op}"`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	if (op === 'register' && !options.email?.trim()) {
		failCommand('owner register needs --email <address>.', options.json, ExitCode.InvalidUsage);
	}
	const result = await request<SketchOwnerCommandResult>(
		'owner',
		{
			op,
			...(op === 'register' ? { email: options.email?.trim(), wait: options.wait === true } : {}),
		},
		options.json,
		op === 'register' && options.wait ? OWNER_WAIT_TIMEOUT_MS : undefined
	);
	if (options.json) {
		printJson({ success: true, op, ...result });
		return;
	}
	if (op === 'register' && result.email) {
		console.log(
			result.email === 'already-confirmed'
				? 'That address was confirmed before; a new sign-in link went out.'
				: 'A confirmation email went out. Open the link in it to finish signing in.'
		);
	}
	console.log(formatOwnerStatus(result.status));
}

/** The human reading of one `@bot` request. */
export function formatBotRequest(request: SketchBotRequestInfo): string {
	const state =
		request.status === 'ended'
			? 'ended, can run with full access'
			: `${request.status.replace('_', ' ')}${request.waiting ? ', waiting behind older requests' : ''}`;
	const lines = [
		`${request.replyTo}  [${state}]  ${request.posture}  (sketch ${request.sketchId})`,
		`  ${describeSketchActor(request.actor)}, ${formatRelativeTime(request.ts)}`,
		`  ${JSON.stringify(request.text)}`,
	];
	if (request.verdict) lines.push(`  ${describeSketchVerdict(request.verdict)}`);
	return lines.join('\n');
}

export async function sketchRequests(options: SketchRequestsCliOptions): Promise<void> {
	const requests = await request<SketchBotRequestInfo[]>('requests', {}, options.json);
	if (options.json) {
		printJson({ success: true, requests });
		return;
	}
	if (requests.length === 0) {
		console.log('No open @bot requests.');
		return;
	}
	console.log(requests.map(formatBotRequest).join('\n\n'));
}

/** One chat message for the human output. */
export function formatSketchChatEntry(entry: SketchChatEntry): string {
	const body =
		entry.text === null
			? '(a guest message, withheld: nothing screened it)'
			: JSON.stringify(entry.text);
	const request = entry.replyTo ? `  [@bot request ${entry.replyTo}]` : '';
	return `${describeSketchActor(entry.actor)}, ${formatRelativeTime(entry.ts)}${request}\n  ${body}`;
}

export async function sketchChat(
	sketchId: string,
	words: string[],
	options: SketchChatCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	let last = CHAT_DEFAULT_LAST;
	if (options.last !== undefined) {
		last = Number(options.last);
		if (!Number.isSafeInteger(last) || last < 1) {
			failCommand(
				`--last expects a whole number of messages, got "${options.last}"`,
				options.json,
				ExitCode.InvalidUsage
			);
		}
	}
	const text = words.join(' ').trim();
	if (words.length > 0 && !text) {
		failCommand('The message is empty.', options.json, ExitCode.InvalidUsage);
	}
	const caller = readCallerIdentity(process.env);
	const reading = await request<SketchChatReading>(
		'chat',
		{ sketchId: id, ...(text ? { text } : {}), ...callerMessageFields(caller) },
		options.json,
		text && caller ? CONSENT_CONFIRM_TIMEOUT_MS : undefined
	);
	const messages = reading.messages.slice(-last);
	if (options.json) {
		printJson({ success: true, ...reading, messages });
		return;
	}
	if (reading.sent) {
		console.log(
			reading.sent.toBot
				? `Asked the agent (request ${reading.sent.replyTo}).`
				: 'Posted to the room.'
		);
	}
	console.log(
		messages.length === 0 ? 'No chat yet.' : messages.map(formatSketchChatEntry).join('\n\n')
	);
}

/** What each decision did. */
const BOT_DECISION_DONE: Readonly<Record<SketchBotDecisionOp, string>> = {
	approve: 'Approved: the agent runs the request restricted.',
	deny: 'Denied: the guest is told no.',
	escalate: 'Running the message again with full access.',
	publish: 'Published the held reply.',
	discard: 'Discarded the held reply: the request ends as failed.',
};

export async function sketchBotDecision(
	op: SketchBotDecisionOp,
	replyTo: string,
	options: SketchRequestsCliOptions
): Promise<void> {
	const id = replyTo.trim();
	if (!id) failCommand('A request id is required.', options.json, ExitCode.InvalidUsage);
	const caller = readCallerIdentity(process.env);
	const result = await request<SketchBotRequestInfo>(
		op,
		{ replyTo: id, ...callerMessageFields(caller) },
		options.json,
		caller && sketchBotOpNeedsConfirmation(op) ? CONSENT_CONFIRM_TIMEOUT_MS : undefined
	);
	if (options.json) {
		printJson({ success: true, op, request: result });
		return;
	}
	console.log(BOT_DECISION_DONE[op]);
	console.log(formatBotRequest(result));
}

/** The human reading of a sketch's bot policy. */
export function formatBotPolicyStatus(status: SketchBotPolicyStatus): string {
	const policy =
		status.policy === null
			? 'not shared'
			: status.policy === 'writers'
				? 'writers (read-write guests may ask the agent; you approve each request)'
				: 'conductor (only you may ask the agent)';
	const b2 = status.availability.ok
		? 'available'
		: `unavailable: ${status.availability.reason}${status.availability.offerScreenDownload ? ' (maestro-cli models install prompt-guard-2-22m, then maestro-cli models assign injection-screen local:prompt-guard-2-22m)' : ''}`;
	return [`Bot policy: ${policy}`, `${SKETCH_B2_TOGGLE_LABEL}: ${b2}`].join('\n');
}

export async function sketchBotPolicy(
	sketchId: string,
	policy: string | undefined,
	options: SketchBotPolicyCliOptions
): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	if (policy !== undefined && !(BOT_POLICIES as readonly string[]).includes(policy)) {
		failCommand(
			`bot-policy expects conductor or writers, got "${policy}"`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	const wanted = policy as BotPolicy | undefined;
	const caller = readCallerIdentity(process.env);
	if (wanted === 'writers' && !caller && !options.yes) {
		// A person turns B2 on at the terminal: show the same warning the Sketch tab does.
		if (!canPrompt()) {
			failCommand(
				'Letting collaborators ask the agent needs a confirmation. Run it in a terminal, or pass --yes after reading what it allows: guests with an edit link can ask the agent, and each request waits for your approval.',
				options.json,
				ExitCode.InvalidUsage
			);
		}
		const reading = await request<SketchReading>('read', { sketchId: id }, options.json);
		const warning = sketchB2TrustWarning(reading.record.name);
		console.log(`${warning.message}\n\n${warning.detail}\n`);
		if (!(await confirmOnTerminal(warning.title))) {
			failCommand('Nothing was changed.', options.json);
		}
	}
	const status = await request<SketchBotPolicyStatus>(
		'bot-policy',
		{ sketchId: id, ...(wanted ? { policy: wanted } : {}), ...callerMessageFields(caller) },
		options.json,
		wanted === 'writers' && caller ? CONSENT_CONFIRM_TIMEOUT_MS : undefined
	);
	if (options.json) {
		printJson({ success: true, ...status });
		return;
	}
	if (wanted === 'writers') console.log('Read-write guests may now ask the agent.');
	else if (wanted === 'conductor') console.log('Only you may ask the agent now.');
	console.log(formatBotPolicyStatus(status));
}

/** The human reading of a room: screening, the Y4 count, members, links. */
export function formatRoomStats(reading: SketchRoomStatsReading, now = Date.now()): string {
	const { stats } = reading;
	const connection = reading.connection ?? 'no room client in the window';
	if (!stats) return `Room: ${connection}. The server has not sent room stats yet.`;
	const lines = [
		`Room: ${connection}. Screening: ${stats.screening ? sketchScreeningBadgeLabel(stats.screening, null) : 'not set yet'}${stats.guestEdited ? '. A guest has edited the board.' : '.'}`,
	];
	const outage = sketchScreenOutageBanner(sketchScreenOutageTotal(stats.actors));
	if (outage) lines.push(outage);
	lines.push('', 'Members:');
	if (stats.actors.length === 0) lines.push('  none');
	for (const actor of stats.actors) {
		const state = [actor.online ? 'online' : `last seen ${formatRelativeTime(actor.lastSeen)}`];
		if (actor.lockedOut) state.push('LOCKED OUT');
		lines.push(`  ${actor.actorId}  ${describeRoomStatsActor(actor)}  [${state.join(', ')}]`);
		lines.push(
			`    ops ${actor.ops}, @bot ${actor.toBot}, deny streak ${actor.denyStreak}, rejected ${actor.guardrailTotal}, screen failed ${actor.unavailableTotal}`
		);
	}
	lines.push('', 'Links:');
	if (stats.caps.length === 0) lines.push('  none');
	for (const cap of stats.caps) {
		const expiry =
			cap.expiresAt === null || cap.revoked || cap.expiresAt <= now
				? ''
				: `, expires ${new Date(cap.expiresAt).toISOString().slice(0, 10)}`;
		lines.push(
			`  ${cap.capId}  ${cap.label || '(no label)'} (${cap.role === 'rw' ? 'can edit' : 'can view'})  [${describeRoomStatsCap(cap, now)}${expiry}]  ${cap.online} online, rejected ${cap.guardrailTotal}`
		);
	}
	return lines.join('\n');
}

export async function sketchStats(sketchId: string, options: SketchRoomCliOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const reading = await request<SketchRoomStatsReading>('stats', { sketchId: id }, options.json);
	if (options.json) {
		printJson({ success: true, ...reading });
		return;
	}
	console.log(formatRoomStats(reading));
}

/** What each room action did. */
const ROOM_ACTION_DONE: Readonly<Record<SketchRoomActionOp, string>> = {
	kick: `Kicked. ${SKETCH_KICK_NOTE}`,
	unlock: 'Unlocked: the guest may ask the agent again; each request still needs your approval.',
	unsuspend: 'Unsuspended: guests on the link may ask the agent again.',
};

async function sketchRoomAction(
	op: SketchRoomActionOp,
	sketchId: string,
	target: string,
	fields: Record<string, unknown>,
	json: boolean | undefined
): Promise<void> {
	const id = requireSketchId(sketchId, json);
	const targetId = target.trim();
	if (!targetId) {
		failCommand(
			op === 'unsuspend' ? 'A link id is required.' : 'An actor id is required.',
			json,
			ExitCode.InvalidUsage
		);
	}
	const caller = readCallerIdentity(process.env);
	const reading = await request<SketchRoomStatsReading>(
		op,
		{
			sketchId: id,
			...(op === 'unsuspend' ? { capId: targetId } : { actorId: targetId }),
			...fields,
			...callerMessageFields(caller),
		},
		json,
		caller && sketchRoomAdminNeedsConfirmation(op) ? CONSENT_CONFIRM_TIMEOUT_MS : undefined
	);
	if (json) {
		printJson({ success: true, op, ...reading });
		return;
	}
	console.log(ROOM_ACTION_DONE[op]);
	console.log(formatRoomStats(reading));
}

export async function sketchKick(
	sketchId: string,
	actorId: string,
	options: SketchKickCliOptions
): Promise<void> {
	let minutes: number | undefined;
	if (options.minutes !== undefined) {
		minutes = Number(options.minutes);
		if (!Number.isSafeInteger(minutes)) {
			failCommand(
				`--minutes expects a whole number, got "${options.minutes}"`,
				options.json,
				ExitCode.InvalidUsage
			);
		}
	}
	await sketchRoomAction(
		'kick',
		sketchId,
		actorId,
		minutes !== undefined ? { minutes } : {},
		options.json
	);
}

export async function sketchUnlock(
	sketchId: string,
	actorId: string,
	options: SketchRoomCliOptions
): Promise<void> {
	await sketchRoomAction('unlock', sketchId, actorId, {}, options.json);
}

export async function sketchUnsuspend(
	sketchId: string,
	capId: string,
	options: SketchRoomCliOptions
): Promise<void> {
	await sketchRoomAction('unsuspend', sketchId, capId, {}, options.json);
}

/** One audit line as a person reads it. */
export function formatAuditEntry(entry: SketchAuditEntry): string {
	const subject =
		'replyTo' in entry.subject
			? `@bot request ${entry.subject.replyTo}`
			: `element ${entry.subject.elementId} v${entry.subject.version}`;
	const actor = entry.actor
		? `${entry.actor.kind} ${entry.actor.id}${entry.actor.capId ? ` (link ${entry.actor.capId})` : ''}`
		: 'unknown author';
	return `${new Date(entry.ts).toISOString()}  ${subject}  by ${actor}: ${describeSketchAuditDecision(entry)}${entry.reported ? ', reported to the room' : ''}`;
}

/** The human reading of the audit log, or of its flagged elements alone. */
export function formatRoomAudit(audit: SketchRoomAudit, flaggedOnly = false): string {
	if (flaggedOnly) {
		if (audit.flagged.length === 0) return 'No element is withheld as flagged.';
		return audit.flagged
			.map(
				(element) =>
					`${element.elementId} v${element.version}  by ${element.actor ? `${element.actor.kind} ${element.actor.id}` : 'unknown author'}: ${describeSketchAuditDecision({ ...element, status: 'flagged' })}`
			)
			.join('\n');
	}
	if (audit.entries.length === 0) return 'The gate has made no decision on this sketch yet.';
	const lines = audit.entries.map(formatAuditEntry);
	if (audit.flagged.length > 0) {
		lines.push(
			'',
			`${audit.flagged.length} element(s) withheld as flagged. Delete them in the Collaborate panel, or list them with --flagged.`
		);
	}
	return lines.join('\n');
}

export async function sketchAudit(sketchId: string, options: SketchAuditCliOptions): Promise<void> {
	const id = requireSketchId(sketchId, options.json);
	const audit = await request<SketchRoomAudit>('audit', { sketchId: id }, options.json);
	if (options.json) {
		printJson({
			success: true,
			sketchId: audit.sketchId,
			...(options.flagged ? { flagged: audit.flagged } : audit),
		});
		return;
	}
	console.log(formatRoomAudit(audit, options.flagged === true));
}
