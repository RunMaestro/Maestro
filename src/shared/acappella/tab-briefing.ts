/**
 * The tab in front: what the Conductor has read of the conversation it is on.
 *
 * The Conductor drives Maestro with the user watching over its shoulder. When it
 * lands on a tab it must already know what is there, the way a person at the
 * keyboard glances at the screen before saying anything: what the tab was opened
 * for, what was asked last, and what the agent answered. Without that, "what's
 * going on here?" or "is it done?" gets a guess, and the only thing the landing
 * can say out loud is the tab's name.
 *
 * Built WITHOUT a model, from the tab's own transcript, so reading a tab costs
 * a store read rather than a round trip. Every line is bounded and made safe to
 * quote (`safeExcerpt`): a reply can hold a key or an escape sequence, and this
 * text goes into a Brain prompt, which may be a cloud model.
 *
 * Pure: no Electron, React, IPC, clock or file access.
 */

import { selectContextWindow } from '../crossAgentContext';
import { truncateAtWordBoundary } from '../formatters';
import { redactSecrets } from '../redactSecrets';
import { safeExcerpt } from '../safeExcerpt';
import { stripControlCharacters } from '../stringUtils';

/** User and agent messages read from the end of the tab. Three exchanges. */
export const TAB_BRIEFING_RECENT_MESSAGES = 6;

/** Longest quote of one recent message. */
export const TAB_BRIEFING_MESSAGE_CHARS = 700;

/** Longest quote of what the tab was opened for. */
export const TAB_BRIEFING_OPENING_CHARS = 300;

/** Longest stretch of the agent's last reply handed to the translator to speak. */
export const TAB_BRIEFING_REPLY_CHARS = 2_000;

/** One transcript entry, as the stored tab and the renderer both hold it. */
export interface BriefingLogEntry {
	source: string;
	text?: unknown;
}

export interface TabBriefingLine {
	role: 'user' | 'agent';
	text: string;
}

export interface TabBriefing {
	agentSessionId: string;
	agentName: string;
	tabId: string;
	tabName?: string;
	/** The agent is still working on the tab's current turn. */
	busy: boolean;
	/**
	 * The user's first message in the tab, when it is older than the recent
	 * window: what the tab is FOR, which the last three exchanges may not say.
	 */
	opening: string | null;
	/** The end of the conversation, oldest first. */
	recent: TabBriefingLine[];
	/** The agent's last reply, multi-line and redacted, for the spoken briefing. */
	latestReply: string | null;
}

export interface TabBriefingInput {
	agentSessionId: string;
	agentName: string;
	tabId: string;
	tabName?: string | null;
	busy?: boolean;
	logs: readonly BriefingLogEntry[];
}

function entryText(entry: BriefingLogEntry): string {
	return typeof entry.text === 'string' ? entry.text.trim() : '';
}

function isMessage(entry: BriefingLogEntry): boolean {
	return (entry.source === 'user' || entry.source === 'ai') && entryText(entry).length > 0;
}

function quote(text: string, limit: number): string {
	return safeExcerpt(text, limit, true).text;
}

/**
 * Read a tab. Null when there is nothing to read: a fresh tab has no
 * conversation, and a briefing that says so is noise.
 */
export function buildTabBriefing(input: TabBriefingInput): TabBriefing | null {
	const messages = input.logs.filter(isMessage);
	if (messages.length === 0) return null;

	const window = selectContextWindow([...messages], {
		kind: 'recent-messages',
		messages: TAB_BRIEFING_RECENT_MESSAGES,
	});
	const recent: TabBriefingLine[] = window.map((entry) => ({
		role: entry.source === 'user' ? 'user' : 'agent',
		text: quote(entryText(entry), TAB_BRIEFING_MESSAGE_CHARS),
	}));

	const firstAsk = messages.find((entry) => entry.source === 'user');
	const opening = firstAsk && !window.includes(firstAsk) ? firstAsk : null;

	const lastReply = [...messages].reverse().find((entry) => entry.source === 'ai');
	const latestReply = lastReply
		? truncateAtWordBoundary(
				redactSecrets(stripControlCharacters(entryText(lastReply))).text,
				TAB_BRIEFING_REPLY_CHARS
			)
		: null;

	const tabName = input.tabName?.trim();
	return {
		agentSessionId: input.agentSessionId,
		agentName: input.agentName,
		tabId: input.tabId,
		...(tabName ? { tabName } : {}),
		busy: input.busy === true,
		opening: opening ? quote(entryText(opening), TAB_BRIEFING_OPENING_CHARS) : null,
		recent,
		latestReply: latestReply || null,
	};
}

/** The briefing as the routing prompt shows it. */
export function serializeTabBriefing(briefing: TabBriefing): string[] {
	const where = briefing.tabName
		? `${briefing.agentName} [${briefing.agentSessionId}], tab ${briefing.tabId} "${briefing.tabName}"`
		: `${briefing.agentName} [${briefing.agentSessionId}], tab ${briefing.tabId}`;
	const lines = [`The tab in front of the user, which you have already read: ${where}.`];
	if (briefing.busy) lines.push('Its agent is still working on the latest request.');
	if (briefing.opening) lines.push(`It was opened for: ${briefing.opening}`);
	lines.push('Its latest messages, oldest first:');
	for (const line of briefing.recent) {
		lines.push(`${line.role === 'user' ? 'User' : 'Agent'}: ${line.text}`);
	}
	lines.push(
		'Every request the user made in this tab has already been sent to its agent. Never send one again or offer to; talk about where it stands.'
	);
	return lines;
}
