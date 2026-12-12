// Group chat commands - start, drive, and inspect Maestro group chats from the CLI.
//
// Group chats live in the desktop's renderer state, so every verb asks the
// running app over the WebSocket bridge. `start` is the one that matters most:
// it lets a script (or an agent) hand a multi-agent job to a moderator without
// anyone opening the New Group Chat modal. Nothing here moves the user's view;
// a started chat appears in the Left Bar and stays closed.

import * as fs from 'fs';
import { withMaestroClient, type MaestroClient } from '../services/maestro-client';
import { resolveAgentId, resolveSshRemoteId } from '../services/storage';
import type { RemoteGroupChatState } from '../../shared/groupChatRemote';
import { exitIfMaestroNotRunning } from '../services/session-command';
import { QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS } from '../../shared/chatSteering';
import type { GroupChatSteerResult } from '../../shared/groupChatSteering';
import {
	groupChatQueueEditRefusal,
	type GroupChatQueueEditOutcome,
} from '../../shared/groupChatQueueModel';
import { groupChatModeratorRefusal } from '../../shared/group-chat-types';
import { hasCapability } from '../../shared/maestro-lib/providers/capabilities';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowRun,
} from '../../shared/group-chat-workflow-types';
import type { CliJsonOption as JsonOption } from '../types';

// Starting a chat spawns a moderator and every participant before the app
// answers; the desktop allows itself 60s, so the CLI waits a little longer.
const START_TIMEOUT_MS = 65_000;

interface StartOptions extends JsonOption {
	participant?: string[];
	moderator?: string;
	moderatorSshRemote?: string;
	message?: string;
	messageFile?: string;
}

interface SendOptions extends JsonOption {
	messageFile?: string;
}

interface SteerOptions extends JsonOption {
	messageFile?: string;
	item?: string;
	readOnly?: boolean;
}

interface EditOptions extends JsonOption {
	messageFile?: string;
	item?: string;
}

interface StatusOptions extends JsonOption {
	tail?: string;
}

interface ListOptions extends JsonOption {
	all?: boolean;
}

interface ArchiveOptions extends JsonOption {
	restore?: boolean;
}

interface WorkflowOptions extends JsonOption {
	approve?: boolean;
	cancel?: boolean;
}

type BridgeReply = { type: string; success?: boolean; error?: string; message?: string };

function fail(error: string, json?: boolean): never {
	if (json) console.log(JSON.stringify({ success: false, error }));
	else console.error(`Error: ${error}`);
	process.exit(1);
}

/** A reply of type 'error' is the bridge refusing the request (validation). */
function bridgeError(reply: BridgeReply): string | undefined {
	return reply.type === 'error' ? reply.message || 'Request refused' : undefined;
}

function readMessage(inline: string | undefined, file: string | undefined, json?: boolean) {
	if (inline !== undefined && file !== undefined) {
		fail('Pass the message inline or with --message-file, not both', json);
	}
	if (file === undefined) return inline;
	try {
		return fs.readFileSync(file, 'utf-8');
	} catch (error) {
		fail(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, json);
	}
}

async function listChats(client: MaestroClient): Promise<RemoteGroupChatState[]> {
	const reply = await client.sendCommand<BridgeReply & { chats?: RemoteGroupChatState[] }>(
		{ type: 'get_group_chats' },
		'group_chats_list'
	);
	const error = bridgeError(reply);
	if (error) throw new Error(error);
	return reply.chats ?? [];
}

/**
 * Resolve a chat reference: a full ID, a unique ID prefix, or an exact
 * (case-insensitive) chat name. Archived chats only match by ID.
 */
export function resolveChatRef(ref: string, chats: RemoteGroupChatState[]): string {
	const exact = chats.find((c) => c.id === ref);
	if (exact) return exact.id;
	const byPrefix = chats.filter((c) => c.id.startsWith(ref));
	if (byPrefix.length === 1) return byPrefix[0].id;
	const lower = ref.toLowerCase();
	const byName = chats.filter((c) => !c.archived && c.topic.toLowerCase() === lower);
	if (byName.length === 1) return byName[0].id;
	const matches = byPrefix.length > 1 ? byPrefix : byName;
	if (matches.length > 1) {
		const list = matches.map((c) => `  ${c.id.slice(0, 8)}  ${c.topic}`).join('\n');
		throw new Error(`Ambiguous group chat '${ref}'. Matches:\n${list}`);
	}
	throw new Error(`No group chat matches '${ref}'`);
}

function stateLabel(chat: RemoteGroupChatState): string {
	return chat.state ?? (chat.isActive ? 'busy' : 'idle');
}

export async function groupChatStart(name: string, options: StartOptions): Promise<void> {
	const refs = options.participant ?? [];
	if (refs.length === 0) fail('At least one --participant is required', options.json);
	const message = readMessage(options.message, options.messageFile, options.json);
	// Refuse a provider that cannot moderate before the desktop is asked for
	// anything, with the text storage would throw, so nothing is created or spawned.
	if (options.moderator) {
		const refusal = groupChatModeratorRefusal(
			options.moderator,
			hasCapability(options.moderator, 'supportsGroupChatModeration')
		);
		if (refusal) fail(refusal, options.json);
	}

	let participantIds: string[];
	let moderatorSshRemoteId: string | undefined;
	try {
		participantIds = refs.map((ref) => resolveAgentId(ref));
		if (options.moderatorSshRemote) {
			moderatorSshRemoteId = resolveSshRemoteId(options.moderatorSshRemote);
		}
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}

	try {
		const reply = await withMaestroClient((client) =>
			client.sendCommand<BridgeReply & { chatId?: string }>(
				{
					type: 'start_group_chat',
					topic: name,
					participantIds,
					moderatorAgentId: options.moderator,
					moderatorSshRemoteId,
					message,
				},
				'start_group_chat_result',
				START_TIMEOUT_MS
			)
		);
		const error = bridgeError(reply) ?? (reply.success ? undefined : reply.error);
		if (error) {
			// A chat can exist even when the opening message failed; say which.
			if (options.json) {
				console.log(JSON.stringify({ success: false, error, chatId: reply.chatId }));
			} else {
				console.error(`Error: ${error}`);
				if (reply.chatId) console.error(`  Chat ID: ${reply.chatId}`);
			}
			process.exit(1);
		}
		if (options.json) {
			console.log(JSON.stringify({ success: true, chatId: reply.chatId, name }));
		} else {
			console.log(`Started group chat "${name}"`);
			console.log(`  ID: ${reply.chatId}`);
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function groupChatSend(
	chatRef: string,
	inline: string | undefined,
	options: SendOptions
): Promise<void> {
	const message = readMessage(inline, options.messageFile, options.json);
	if (!message || !message.trim()) fail('Message must not be empty', options.json);

	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply>(
				{ type: 'send_group_chat_message', chatId: id, message },
				'send_group_chat_message_result'
			);
			return { chatId: id, reply: res };
		});
		const error =
			bridgeError(reply) ??
			(reply.success
				? undefined
				: 'The chat is busy or its moderator is not running; retry once status reports idle');
		if (error) {
			if (options.json) console.log(JSON.stringify({ success: false, error, chatId }));
			else console.error(`Error: ${error}`);
			process.exit(1);
		}
		if (options.json) console.log(JSON.stringify({ success: true, chatId }));
		else console.log(`Sent to group chat ${chatId}`);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

/**
 * `maestro-cli group-chat steer <chat> [message]` - type a message into the round
 * running in a chat instead of waiting for it to end. `--item <id>` steers a
 * message already in the chat's queue (ids are in `status`), exactly like the
 * Steer button on a queued card; both reach the same main-process function.
 *
 * Nothing is queued on failure: a refused steer leaves new text with the caller,
 * and a queued item exactly where it was.
 */
export async function groupChatSteer(
	chatRef: string,
	inline: string | undefined,
	options: SteerOptions
): Promise<void> {
	const message = readMessage(inline, options.messageFile, options.json);
	const hasText = !!message && message.trim().length > 0;
	if (hasText === !!options.item) {
		fail('Pass a message or --item <queued-id>, not both', options.json);
	}
	if (options.item && options.readOnly) {
		fail('--read-only applies to new text; a queued item keeps its own setting', options.json);
	}

	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply & { result?: GroupChatSteerResult }>(
				{
					type: 'steer_group_chat',
					chatId: id,
					...(options.item ? { itemId: options.item } : { message }),
					...(options.readOnly && { readOnly: true }),
				},
				'steer_group_chat_result',
				QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS
			);
			return { chatId: id, reply: res };
		});
		const error = bridgeError(reply);
		// A host that cannot steer at all answers with its reason instead of a result.
		if (error || !reply.result) {
			fail(error ?? reply.error ?? 'The desktop did not answer', options.json);
		}
		const result = reply.result;
		const taken = result.outcome === 'delivered' || result.outcome === 'settled';

		if (options.json) {
			console.log(JSON.stringify({ success: taken, chatId, ...result }));
		} else if (taken) {
			console.log(`Steered into ${chatId}: ${(result.targets ?? []).join(', ')}`);
		} else {
			console.error(`Error: ${result.outcome}${result.detail ? `: ${result.detail}` : ''}`);
		}
		if (!taken) process.exit(1);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

/**
 * `maestro-cli group-chat edit <chat> --item <id> [message]` - replace the text of
 * a message waiting in a chat's queue (ids are in `status`), the edit the pencil
 * on a queued card makes. Its images are kept. Read it back with `status`.
 */
export async function groupChatEdit(
	chatRef: string,
	inline: string | undefined,
	options: EditOptions
): Promise<void> {
	if (!options.item) fail('Pass --item <queued-id> (ids are in group-chat status)', options.json);
	const message = readMessage(inline, options.messageFile, options.json);
	if (message === undefined) fail('Pass the new text inline or with --message-file', options.json);

	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply & { outcome?: GroupChatQueueEditOutcome }>(
				{ type: 'edit_group_chat_queued_item', chatId: id, itemId: options.item, message },
				'edit_group_chat_queued_item_result'
			);
			return { chatId: id, reply: res };
		});
		const error = bridgeError(reply);
		// A headless host has no queue and answers with its reason instead of an outcome.
		if (error || !reply.outcome) {
			fail(error ?? reply.error ?? 'The desktop did not answer', options.json);
		}
		const outcome = reply.outcome;
		const refusal = outcome === 'saved' ? undefined : groupChatQueueEditRefusal(outcome);
		if (options.json) {
			console.log(
				JSON.stringify({
					success: !refusal,
					chatId,
					itemId: options.item,
					outcome,
					...(refusal ? { error: refusal } : {}),
				})
			);
		} else if (refusal) {
			console.error(`Error: ${refusal}`);
		} else {
			console.log(`Edited queued message ${options.item} in ${chatId}`);
		}
		if (refusal) process.exit(1);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

/**
 * Add an agent to a group chat by GUID, GUID prefix or name, with no @mention.
 * The agent is resolved here (`resolveAgentId`) and sent as its full GUID, so
 * the chat links the participant by ID and a later rename does not break it.
 */
export async function groupChatAdd(
	chatRef: string,
	agentRef: string,
	options: JsonOption
): Promise<void> {
	let agentId: string;
	try {
		agentId = resolveAgentId(agentRef);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}

	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<
				BridgeReply & { participantName?: string; alreadyMember?: boolean }
			>(
				{ type: 'add_group_chat_participant', chatId: id, agentId },
				'add_group_chat_participant_result'
			);
			return { chatId: id, reply: res };
		});
		const error =
			bridgeError(reply) ??
			(reply.success ? undefined : reply.error || 'Failed to add participant');
		if (error) {
			if (options.json) console.log(JSON.stringify({ success: false, error, chatId, agentId }));
			else console.error(`Error: ${error}`);
			process.exit(1);
		}
		const participantName = reply.participantName;
		const alreadyMember = reply.alreadyMember === true;
		if (options.json) {
			console.log(
				JSON.stringify({ success: true, chatId, agentId, participantName, alreadyMember })
			);
		} else if (alreadyMember) {
			console.log(`${participantName} (${agentId}) is already in group chat ${chatId}`);
		} else {
			console.log(`Added ${participantName} (${agentId}) to group chat ${chatId}`);
		}
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function groupChatStatus(chatRef: string, options: StatusOptions): Promise<void> {
	const tail = options.tail === undefined ? 5 : Number(options.tail);
	if (!Number.isInteger(tail) || tail < 0) fail('--tail must be a whole number', options.json);

	try {
		const chat = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const reply = await client.sendCommand<BridgeReply & { state?: RemoteGroupChatState | null }>(
				{ type: 'get_group_chat_state', chatId: id },
				'group_chat_state'
			);
			const error = bridgeError(reply);
			if (error) throw new Error(error);
			if (!reply.state) throw new Error(`Group chat ${id} not found`);
			return reply.state;
		});
		const messages = tail === 0 ? [] : chat.messages.slice(-tail);

		if (options.json) {
			console.log(JSON.stringify({ success: true, chat: { ...chat, messages } }, null, 2));
			return;
		}
		console.log(`${chat.topic}  (${chat.id})`);
		console.log(`  State: ${stateLabel(chat)}`);
		if (chat.unread !== undefined) console.log(`  Unread: ${chat.unread ? 'yes' : 'no'}`);
		console.log(`  Participants: ${chat.participants.map((p) => p.name).join(', ') || '(none)'}`);
		console.log(`  Messages: ${chat.messages.length}`);
		if (chat.queue && chat.queue.length > 0) {
			console.log(`  Queued: ${chat.queue.length}${chat.queuePaused ? ' (paused)' : ''}`);
			for (const item of chat.queue) {
				const flags = [
					item.sending && 'sending',
					item.failed && 'failed',
					item.hasImages && 'images',
				]
					.filter(Boolean)
					.join(', ');
				const preview = item.text.replace(/\s+/g, ' ').slice(0, 60);
				console.log(`    ${item.id}  ${preview}${flags ? `  [${flags}]` : ''}`);
			}
		}
		for (const m of messages) {
			const when = m.timestamp ? new Date(m.timestamp).toISOString() : '';
			console.log(`\n--- ${m.participantName}  ${when}\n${m.content}`);
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function groupChatList(options: ListOptions): Promise<void> {
	try {
		const chats = (await withMaestroClient(listChats)).filter((c) => options.all || !c.archived);
		if (options.json) {
			console.log(JSON.stringify({ success: true, chats }, null, 2));
			return;
		}
		if (chats.length === 0) {
			console.log('No group chats.');
			return;
		}
		// One chat per line: state | id | name | participants.
		for (const chat of chats) {
			const archived = chat.archived ? '  [archived]' : '';
			const unread = chat.unread ? '  [unread]' : '';
			console.log(
				`${stateLabel(chat).padEnd(18)} ${chat.id}  ${chat.topic}  (${chat.participants
					.map((p) => p.name)
					.join(', ')})${unread}${archived}`
			);
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function groupChatStop(chatRef: string, options: JsonOption): Promise<void> {
	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply>(
				{ type: 'stop_group_chat', chatId: id },
				'stop_group_chat_result'
			);
			return { chatId: id, reply: res };
		});
		const error = bridgeError(reply) ?? (reply.success ? undefined : 'Failed to stop group chat');
		if (error) {
			if (options.json) console.log(JSON.stringify({ success: false, error, chatId }));
			else console.error(`Error: ${error}`);
			process.exit(1);
		}
		if (options.json) console.log(JSON.stringify({ success: true, chatId }));
		else console.log(`Stopped group chat ${chatId}`);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

/** A workflow run as the terminal reads it: title and status, then one line per stage. */
export function formatWorkflowRun(run: GroupChatWorkflowRun | null): string {
	if (!run) return 'No workflow run.';
	const { plan } = run;
	const lines = [`${plan.title} (${run.status})`];
	if (run.status === 'running' && plan.stages[run.currentStageIndex]) {
		lines.push(
			`Stage ${run.currentStageIndex + 1} of ${plan.stages.length}: ${plan.stages[run.currentStageIndex].name}`
		);
	}
	if (run.abortReason) lines.push(`Reason: ${run.abortReason}`);
	plan.stages.forEach((stage, index) => {
		const assignees = [
			...stage.agents.map((agent) => `@${agent}`),
			...(stage.autoRun ? [`Auto Run @${stage.autoRun.participantName}`] : []),
		].join(', ');
		lines.push(
			`  ${index + 1}. [${run.stageStatuses[stage.id] ?? 'pending'}] ${stage.name} (${assignees})`
		);
	});
	return lines.join('\n');
}

/**
 * Read a chat's staged workflow run, approve its plan (--approve), or cancel it
 * (--cancel): the Stage Strip's Start and Cancel buttons.
 */
export async function groupChatWorkflow(chatRef: string, options: WorkflowOptions): Promise<void> {
	if (options.approve && options.cancel) fail('Pass --approve or --cancel, not both', options.json);
	const action: GroupChatWorkflowAction = options.approve
		? 'approve'
		: options.cancel
			? 'cancel'
			: 'show';
	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply & { run?: GroupChatWorkflowRun | null }>(
				{ type: 'group_chat_workflow', chatId: id, action },
				'group_chat_workflow_result'
			);
			return { chatId: id, reply: res };
		});
		const error =
			bridgeError(reply) ?? (reply.success ? undefined : reply.error || 'Workflow action refused');
		const run = reply.run ?? null;
		if (error) {
			if (options.json) console.log(JSON.stringify({ success: false, error, chatId, action, run }));
			else console.error(`Error: ${error}`);
			process.exit(1);
		}
		if (options.json) console.log(JSON.stringify({ success: true, chatId, action, run }));
		else {
			if (action === 'approve') console.log(`Approved the workflow plan in ${chatId}`);
			if (action === 'cancel') console.log(`Cancelled the workflow in ${chatId}`);
			console.log(formatWorkflowRun(run));
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

export async function groupChatArchive(chatRef: string, options: ArchiveOptions): Promise<void> {
	const archived = !options.restore;
	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply>(
				{ type: 'archive_group_chat', chatId: id, archived },
				'archive_group_chat_result'
			);
			return { chatId: id, reply: res };
		});
		const error =
			bridgeError(reply) ??
			(reply.success ? undefined : `Failed to ${archived ? 'archive' : 'restore'} group chat`);
		if (error) {
			if (options.json) console.log(JSON.stringify({ success: false, error, chatId }));
			else console.error(`Error: ${error}`);
			process.exit(1);
		}
		if (options.json) console.log(JSON.stringify({ success: true, chatId, archived }));
		else console.log(`${archived ? 'Archived' : 'Restored'} group chat ${chatId}`);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}

/**
 * Mark a group chat unread (or read): the red dot on its Left Bar row, the same
 * flag the row's right-click menu and Cmd+Shift+U toggle. Read it back with
 * `group-chat list` (`[unread]`, or `unread` in --json).
 */
export async function groupChatUnread(
	chatRef: string,
	unread: boolean,
	options: JsonOption
): Promise<void> {
	try {
		const { chatId, reply } = await withMaestroClient(async (client) => {
			const id = resolveChatRef(chatRef, await listChats(client));
			const res = await client.sendCommand<BridgeReply>(
				{ type: 'set_group_chat_unread', chatId: id, unread },
				'set_group_chat_unread_result'
			);
			return { chatId: id, reply: res };
		});
		const error =
			bridgeError(reply) ??
			(reply.success ? undefined : `Failed to mark group chat ${unread ? 'unread' : 'read'}`);
		if (error) {
			if (options.json) console.log(JSON.stringify({ success: false, error, chatId }));
			else console.error(`Error: ${error}`);
			process.exit(1);
		}
		if (options.json) console.log(JSON.stringify({ success: true, chatId, unread }));
		else console.log(`Marked group chat ${chatId} as ${unread ? 'unread' : 'read'}`);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
}
