// @vitest-environment jsdom
/**
 * Delegation cards belong to the agent, so their rows run the way agent replies
 * do. A dispatch callback is the trap: it is stored as a user message.
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';

import { TerminalOutput } from '../../../../renderer/components/TerminalOutput';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { renderCallbackPrompt } from '../../../../main/dispatch-callbacks/dispatch-callback-prompt';
import type { LogEntry } from '../../../../renderer/types';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';

const callbackText = renderCallbackPrompt({
	fire: {
		entry: {
			callbackId: 'cb_1',
			targetAgentId: 'agent-target',
			targetTabId: 'tab-target',
			targetName: 'Reviewer',
			callerAgentId: 'agent-caller',
			processSessionId: 'agent-target-ai-tab-target',
			createdAt: 0,
			expiresAt: 1000,
			state: 'fired',
			timeoutMs: 1000,
			prompt: 'review the branch',
		},
		status: 'completed',
		exitCode: 0,
		durationMs: 1000,
	},
	output: 'all green',
});

const logs: LogEntry[] = [
	{ id: 'ask', timestamp: 1_700_000_000_000, source: 'user', text: 'Get this reviewed.' },
	{ id: 'reply', timestamp: 1_700_000_001_000, source: 'ai', text: 'Handing it over.' },
	{
		id: 'pill',
		timestamp: 1_700_000_002_000,
		source: 'system',
		text: 'Delegated to Reviewer',
		delegation: {
			kind: 'dispatch',
			toSessionId: 'agent-target',
			toAgentName: 'Reviewer',
			toToolType: 'claude-code',
			subject: 'review the branch',
		},
	},
	{ id: 'callback', timestamp: 1_700_000_003_000, source: 'user', text: callbackText },
];

function renderTranscript(userMessageAlignment: 'left' | 'right') {
	const tab = createMockAITab({ id: 'tab-caller', logs });
	const session = createMockSession({
		id: 'agent-caller',
		inputMode: 'ai',
		aiTabs: [tab],
		activeTabId: tab.id,
	});
	const { container } = render(
		<LayerStackProvider>
			<TerminalOutput
				session={session}
				theme={mockTheme}
				fontFamily="monospace"
				activeFocus="main"
				outputSearchOpen={false}
				outputSearchQuery=""
				outputSearchRegex={false}
				setOutputSearchOpen={vi.fn()}
				setOutputSearchQuery={vi.fn()}
				setOutputSearchRegex={vi.fn()}
				setActiveFocus={vi.fn()}
				setLightboxImage={vi.fn()}
				inputRef={{ current: null }}
				logsEndRef={{ current: null }}
				maxOutputLines={500}
				markdownEditMode={false}
				setMarkdownEditMode={vi.fn()}
				userMessageAlignment={userMessageAlignment}
			/>
		</LayerStackProvider>
	);
	return (logId: string): boolean => {
		const row = container.querySelector(`[data-log-id="${logId}"]`);
		expect(row).not.toBeNull();
		return row!.classList.contains('sm:flex-row-reverse');
	};
}

describe('delegation card side', () => {
	it.each(['left', 'right'] as const)(
		'puts both cards on the agent side with user messages on the %s',
		(alignment) => {
			const isReversed = renderTranscript(alignment);
			const agentSide = isReversed('reply');
			expect(isReversed('ask')).toBe(!agentSide);
			expect(isReversed('pill')).toBe(agentSide);
			expect(isReversed('callback')).toBe(agentSide);
		}
	);
});
