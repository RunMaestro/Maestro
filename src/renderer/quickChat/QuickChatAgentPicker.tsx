/**
 * QuickChatAgentPicker - choose the agent a Quick Chat talks to. A
 * QuickChatPicker over the agents, in the Left Bar's order the engine sends;
 * an agent's group and provider match too, so "codex" or a group name narrows
 * the list even when no agent is named after it.
 */

import { useMemo } from 'react';
import type { QuickChatAgentOption } from '../../shared/quickChat';
import { QuickChatPicker, type QuickChatPickerItem } from './QuickChatPicker';
import type { Theme } from '../types';

interface QuickChatAgentPickerProps {
	theme: Theme;
	agents: QuickChatAgentOption[];
	/** The agent the chat is on now, highlighted and selected first. */
	currentAgentId: string | null;
	onPick: (agentId: string) => void;
	/** Close without picking. */
	onClose: () => void;
}

function agentItem(agent: QuickChatAgentOption): QuickChatPickerItem {
	return {
		id: agent.id,
		name: agent.name,
		detail: [agent.groupName, agent.provider].filter(Boolean).join(' - ') || undefined,
		extras: [agent.groupName, agent.provider],
	};
}

export function QuickChatAgentPicker({
	theme,
	agents,
	currentAgentId,
	onPick,
	onClose,
}: QuickChatAgentPickerProps) {
	const items = useMemo(() => agents.map(agentItem), [agents]);
	return (
		<QuickChatPicker
			theme={theme}
			items={items}
			currentId={currentAgentId}
			onPick={onPick}
			onClose={onClose}
			placeholder="Switch agent..."
			listLabel="Agents"
			emptyText="No agents to chat with"
			noMatchText={(query) => `No agent matches "${query}"`}
			testIdPrefix="quick-chat-agent"
		/>
	);
}
