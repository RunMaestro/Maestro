/**
 * What the voice session is bound to, in the words and colour the HUD shows.
 *
 * This is the single most important line in the widget. Everything else on
 * screen is feedback about a turn that already happened; this says where the
 * NEXT sentence is going to land. Speaking a refactor instruction into the wrong
 * repository is the failure mode the whole HUD exists to prevent, so the scope
 * gets the agent's own colour, its name, and the tab the last dispatch actually
 * used - not a generic "connected" pill.
 *
 * The tab comes from `lastDispatch` rather than from the scope, because the
 * scope only names an agent. Which TAB a prompt landed in is decided per turn by
 * the router, and it is the part a user is most likely to have lost track of.
 */

import { useEffect, useMemo, useState } from 'react';
import type { Theme } from '../../types';
import { readableTextOn } from '../../../shared/colorContrast';
import {
	documentScopeName,
	isDocumentScope,
	voiceScopeAgentId,
} from '../../../shared/acappella/document-scope';
import {
	QUICK_CHAT_VOICE_LABEL,
	isQuickChatScope,
} from '../../../shared/acappella/quick-chat-scope';
import { voiceScopeMode, voiceScopeTabId } from '../../../shared/acappella/voice-mode';
import { voiceWorkingAgent } from '../../../shared/acappella/hud-state';
import type { DispatchEvent, RosterAgent } from '../../../shared/acappella/protocol';
import { generateParticipantColor } from '../../utils/participantColors';
import { useVoiceSessionStore } from '../../stores/voiceSessionStore';

export interface VoiceScopeDisplay {
	/** "Conductor", or the agent's name. Never empty. */
	label: string;
	/** The tab the last dispatch used, or null when nothing has been dispatched. */
	tabLabel: string | null;
	/** The agent's colour, already contrast-corrected for the HUD background. */
	color: string;
	/** The bound agent, or null for the conductor. */
	agentSessionId: string | null;
	/** The tab the last dispatch used, so the HUD can offer to jump to it. */
	tabId: string | null;
}

/**
 * The conductor's colour index.
 *
 * Zero is the group-chat moderator's reserved blue, which is the same idea
 * wearing a different hat: the one participant that coordinates the others. Two
 * features using one palette slot for the same role is consistency, not a
 * collision.
 */
const CONDUCTOR_COLOR_INDEX = 0;

/**
 * One agent's colour, or the conductor's for null, readable on the HUD.
 *
 * The colour index is the agent's position in the roster, which is the only
 * stable per-agent ordinal this side of IPC. `+ 1` keeps every agent off the
 * conductor's reserved slot. The colour comes from a palette, so a theme whose
 * background lands near one of the hues would otherwise paint a name invisibly.
 */
function voiceAgentColor(agentSessionId: string | null, roster: RosterAgent[], theme: Theme) {
	const index = agentSessionId
		? roster.findIndex((agent) => agent.sessionId === agentSessionId) + 1
		: CONDUCTOR_COLOR_INDEX;
	return readableTextOn(generateParticipantColor(index, theme), [
		theme.colors.bgSidebar,
		theme.colors.bgMain,
	]);
}

export function useVoiceScope(theme: Theme): VoiceScopeDisplay {
	// A sentence keeps the tab it was started on, so while one is on screen the
	// header names THAT tab, even when the user has moved to another.
	const scope = useVoiceSessionStore((s) => s.partialScope ?? s.scope);
	const roster = useVoiceSessionStore((s) => s.roster);
	const lastDispatch = useVoiceSessionStore((s) => s.lastDispatch);

	return useMemo(() => {
		const agentSessionId = voiceScopeAgentId(scope);
		const agent = agentSessionId
			? (roster.find((entry) => entry.sessionId === agentSessionId) ?? null)
			: null;
		const color = voiceAgentColor(agentSessionId, roster, theme);

		// The dispatch tab only describes this scope when it went to this agent. A
		// conductor session dispatches all over the fleet, so its last tab is not
		// "the tab you are talking to" and showing it would claim a binding that
		// does not exist.
		const dispatchMatches =
			!!lastDispatch && (!agentSessionId || lastDispatch.agentSessionId === agentSessionId);

		// A document conversation is named after the DOCUMENT, not the agent. The
		// scope line answers "where is the next sentence going", and in a document
		// session what the user needs confirmed is which file they are talking
		// about - the agent is an implementation detail of that binding, and it is
		// still on the row below as the tab the dispatch landed in.
		const label =
			scope?.kind === 'group-chat'
				? scope.name || 'Group Chat'
				: isDocumentScope(scope)
					? documentScopeName(scope)
					: isQuickChatScope(scope)
						? QUICK_CHAT_VOICE_LABEL
						: agentSessionId
							? (agent?.name ?? 'Agent')
							: 'Conductor';

		// Tab mode names its tab from the binding itself, before anything has been
		// sent: the header is the promise of where the next sentence lands.
		const pinnedTabId = voiceScopeTabId(scope);
		if (pinnedTabId) {
			const pinned = agent?.tabs.find((tab) => tab.id === pinnedTabId);
			return {
				label,
				tabLabel: pinned?.name ?? (dispatchMatches ? lastDispatch.tabName : undefined) ?? 'Tab',
				color,
				agentSessionId,
				tabId: pinnedTabId,
			};
		}

		return {
			label,
			tabLabel: dispatchMatches ? (lastDispatch.tabName ?? null) : null,
			color,
			agentSessionId,
			tabId: dispatchMatches ? lastDispatch.tabId : null,
		};
	}, [lastDispatch, roster, scope, theme]);
}

/** Long enough to read a tab's name, short enough to be gone before the next line. */
const SENT_NOTICE_MS = 2_000;

/**
 * "✓ Sent to Auth", for a moment after a line reaches its tab in Tab mode. The user
 * is on another tab by then, and nothing is said out loud. Null the rest of the time.
 */
export function useVoiceSentNotice(): string | null {
	const sent = useVoiceSessionStore((s) =>
		voiceScopeMode(s.scope) === 'tab' && s.lastDispatch?.promptSent ? s.lastDispatch : null
	);
	const [shown, setShown] = useState<DispatchEvent | null>(null);
	useEffect(() => {
		const remainingMs = sent ? sent.ts + SENT_NOTICE_MS - Date.now() : 0;
		setShown(remainingMs > 0 ? sent : null);
		if (remainingMs <= 0) return;
		const timer = setTimeout(() => setShown(null), remainingMs);
		return () => clearTimeout(timer);
	}, [sent]);
	return shown ? `✓ Sent to ${shown.tabName ?? shown.agentName}` : null;
}

/** The tabs whose lines wait for them to be free, by name, each once. */
export function useVoicePendingTabs(): string[] {
	const pending = useVoiceSessionStore((s) => s.sendState.pending);
	const roster = useVoiceSessionStore((s) => s.roster);
	return useMemo(() => {
		const names = pending.map((item) => {
			const agent = roster.find((entry) => entry.sessionId === item.agentSessionId);
			return agent?.tabs.find((tab) => tab.id === item.tabId)?.name ?? agent?.name;
		});
		return [...new Set(names.filter((name): name is string => !!name))];
	}, [pending, roster]);
}

export interface VoiceWorkingDisplay {
	/** The name of the agent that has the request. */
	label: string;
	color: string;
}

/**
 * The agent thinking about the last request, when it is NOT what the session is
 * bound to: the user switched to another agent, or the Conductor sent it. Null
 * when the scope line already names it, so no surface says one name twice.
 */
export function useVoiceWorkingElsewhere(
	theme: Theme,
	boundAgentSessionId: string | null
): VoiceWorkingDisplay | null {
	const working = useVoiceSessionStore(voiceWorkingAgent);
	const roster = useVoiceSessionStore((s) => s.roster);
	return useMemo(() => {
		if (!working || working.agentSessionId === boundAgentSessionId) return null;
		return {
			label: working.agentName,
			color: voiceAgentColor(working.agentSessionId, roster, theme),
		};
	}, [boundAgentSessionId, roster, theme, working]);
}
