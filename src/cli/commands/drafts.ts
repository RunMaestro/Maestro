// Draft commands - list, edit, send and delete the unsent drafts in AI tab
// composers across every agent, mirroring the Draft Messages review (Cmd+K ->
// "Send All Draft Messages"). Every verb rides the one `draft_command` message;
// the desktop renderer owns the drafts, so these fail with the usual "not
// running" error when the app is down.
//
// The review asks before it sends or deletes. Here the confirmation is the
// arguments: a write names its tabs, or says `--all`. No arguments is an error,
// never "everything".

import {
	sendSimpleCommand,
	failCommand,
	resolveAgentOrFail,
	type SimpleResult,
} from '../services/session-command';
import { formatSuccess } from '../output/formatter';
import { isQuiet } from '../output/verbosity';
import { truncateAtWordBoundary } from '../../shared/formatters';
import type {
	DraftCommandAction,
	DraftCommandRequest,
	DraftMessageSummary,
} from '../../shared/draftCommands';

export interface DraftsOptions {
	agent?: string;
	all?: boolean;
	json?: boolean;
}

interface DraftsResponse extends SimpleResult {
	drafts?: DraftMessageSummary[];
	missing?: string[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Send one draft verb and hand back the desktop's answer. */
async function sendDrafts(request: DraftCommandRequest, json?: boolean): Promise<DraftsResponse> {
	try {
		const result = (await sendSimpleCommand(
			{ type: 'draft_command', ...request },
			'draft_command_result'
		)) as DraftsResponse;
		if (!result.success) failCommand(result.error || 'Draft command failed', json);
		return result;
	} catch (error) {
		return failCommand(error instanceof Error ? error.message : String(error), json);
	}
}

/** Every listed draft, optionally scoped to one agent. */
async function listDrafts(
	sessionId: string | undefined,
	json?: boolean
): Promise<DraftMessageSummary[]> {
	const result = await sendDrafts({ action: 'list', ...(sessionId ? { sessionId } : {}) }, json);
	return result.drafts ?? [];
}

/** Find a draft by exact tab id or unique prefix. */
function resolveDraft(
	drafts: readonly DraftMessageSummary[],
	tabId: string,
	json?: boolean
): DraftMessageSummary {
	const exact = drafts.find((d) => d.tabId === tabId);
	if (exact) return exact;
	const matches = drafts.filter((d) => d.tabId.startsWith(tabId));
	if (matches.length === 1) return matches[0];
	if (matches.length > 1) {
		return failCommand(`Ambiguous tab id '${tabId}' (${matches.length} drafts match)`, json);
	}
	return failCommand(
		`No draft in tab ${tabId}. Run \`maestro-cli drafts list\` to see them.`,
		json
	);
}

/** One row of `drafts list`, for a human. */
function describeDraft(d: DraftMessageSummary): string {
	const extras = [
		d.imageCount > 0 ? plural(d.imageCount, 'image') : '',
		d.designPickCount > 0 ? plural(d.designPickCount, 'Design Mode pick') : '',
		d.waits ? 'agent busy, will queue' : 'agent idle',
	].filter(Boolean);
	const preview = d.text.trim()
		? `"${truncateAtWordBoundary(d.text.replace(/\s+/g, ' ').trim(), 80)}"`
		: '(no text, attachments only)';
	return [
		`  ${d.tabId}  ${d.agentName} > ${d.tabName}`,
		`    ${preview}`,
		`    ${extras.join(' · ')}`,
	].join('\n');
}

/** `maestro-cli drafts list` - every unsent draft, in agent then tab order. */
export async function draftsList(options: DraftsOptions): Promise<void> {
	const sessionId = options.agent ? resolveAgentOrFail(options.agent, options.json) : undefined;
	const drafts = await listDrafts(sessionId, options.json);

	if (options.json) {
		console.log(JSON.stringify({ success: true, drafts, count: drafts.length }, null, 2));
		return;
	}
	if (drafts.length === 0) {
		console.log('No draft messages.');
		return;
	}
	console.log(`${plural(drafts.length, 'draft message')}:`);
	for (const d of drafts) console.log(describeDraft(d));
}

/** `maestro-cli drafts edit <tab-id> <text>` - replace a draft's text. */
export async function draftsEdit(
	tabId: string,
	text: string,
	options: DraftsOptions
): Promise<void> {
	const sessionId = options.agent ? resolveAgentOrFail(options.agent, options.json) : undefined;
	const target = resolveDraft(await listDrafts(sessionId, options.json), tabId, options.json);
	const result = await sendDrafts(
		{ action: 'edit', sessionId: target.agentId, tabIds: [target.tabId], text },
		options.json
	);
	const draft = result.drafts?.[0] ?? null;

	if (options.json) {
		console.log(JSON.stringify({ success: true, draft }, null, 2));
		return;
	}
	if (!isQuiet())
		console.log(formatSuccess(`Updated the draft in ${target.agentName} > ${target.tabName}`));
}

/**
 * Shared driver for `send` and `delete`: resolve the named tabs (or every
 * draft for `--all`) against the current list, then send one request per agent
 * so each is answered by the window that holds that agent.
 */
async function draftsBulk(
	action: Extract<DraftCommandAction, 'send' | 'delete'>,
	tabIds: string[],
	options: DraftsOptions
): Promise<void> {
	if (options.all && tabIds.length > 0) {
		return failCommand('Pass tab ids or --all, not both.', options.json);
	}
	if (!options.all && tabIds.length === 0) {
		return failCommand(
			`Name the drafts to ${action} by tab id, or pass --all. See \`maestro-cli drafts list\`.`,
			options.json
		);
	}

	const sessionId = options.agent ? resolveAgentOrFail(options.agent, options.json) : undefined;
	const listed = await listDrafts(sessionId, options.json);
	const targets = options.all ? listed : tabIds.map((id) => resolveDraft(listed, id, options.json));

	const byAgent = new Map<string, string[]>();
	for (const draft of targets) {
		const ids = byAgent.get(draft.agentId) ?? [];
		if (!ids.includes(draft.tabId)) ids.push(draft.tabId);
		byAgent.set(draft.agentId, ids);
	}

	const done: DraftMessageSummary[] = [];
	const missing: string[] = [];
	for (const [agentId, ids] of byAgent) {
		const result = await sendDrafts({ action, sessionId: agentId, tabIds: ids }, options.json);
		done.push(...(result.drafts ?? []));
		missing.push(...(result.missing ?? []));
	}

	if (options.json) {
		console.log(
			JSON.stringify(
				{ success: true, drafts: done, count: done.length, ...(missing.length ? { missing } : {}) },
				null,
				2
			)
		);
		return;
	}
	if (isQuiet()) return;
	const verb = action === 'send' ? 'Sent' : 'Deleted';
	if (done.length === 0) {
		console.log(action === 'send' ? 'No drafts to send.' : 'No drafts to delete.');
	} else {
		console.log(formatSuccess(`${verb} ${plural(done.length, 'draft')}`));
		for (const d of done) console.log(`  ${d.tabId}  ${d.agentName} > ${d.tabName}`);
	}
	if (missing.length > 0) {
		console.log(`No draft left in: ${missing.join(', ')} (sent or cleared meanwhile)`);
	}
}

/** `maestro-cli drafts send <tab-ids...> | --all` - queue drafts as their composers would. */
export async function draftsSend(tabIds: string[], options: DraftsOptions): Promise<void> {
	await draftsBulk('send', tabIds, options);
}

/** `maestro-cli drafts delete <tab-ids...> | --all` - discard drafts and their attachments. */
export async function draftsDelete(tabIds: string[], options: DraftsOptions): Promise<void> {
	await draftsBulk('delete', tabIds, options);
}
