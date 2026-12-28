/**
 * The delegation summary speaks for the agent, so its row sits on the agent's
 * side of the chat for either value of the message alignment setting.
 */

import React, { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => <div>{children}</div>,
}));
vi.mock('remark-gfm', () => ({ default: () => {} }));
vi.mock('react-syntax-highlighter', () => ({
	Prism: ({ children }: { children: string }) => <pre>{children}</pre>,
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('dompurify', () => ({ default: { sanitize: (html: string) => html } }));

import { TerminalOutput } from '../../../../renderer/components/TerminalOutput';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';
import type { LogEntry } from '../../../../renderer/types';

const logs: LogEntry[] = [
	{ id: 'user', timestamp: 1, source: 'user', text: 'Ship it' },
	{ id: 'agent', timestamp: 2, source: 'stdout', text: 'Handed off' },
	{
		id: 'summary',
		timestamp: 3,
		source: 'system',
		text: 'Both agents finished',
		delegationSummary: {
			agents: [
				{ sessionId: 'peer', name: 'Peer', toolType: 'codex', handoffs: 2, status: 'completed' },
			],
			durationMs: 60_000,
			summary: 'Both agents finished',
		},
	},
];

function renderChat(userMessageAlignment: 'left' | 'right') {
	const tab = createMockAITab({ logs });
	const session = createMockSession({ inputMode: 'ai', aiTabs: [tab], activeTabId: tab.id });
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
				inputRef={createRef<HTMLTextAreaElement>()}
				logsEndRef={createRef<HTMLDivElement>()}
				maxOutputLines={500}
				markdownEditMode={false}
				setMarkdownEditMode={vi.fn()}
				userMessageAlignment={userMessageAlignment}
			/>
		</LayerStackProvider>
	);
	const row = (id: string) => {
		const element = container.querySelector<HTMLElement>(`[data-log-id="${id}"]`);
		if (!element) throw new Error(`No transcript row for ${id}`);
		return element;
	};
	return { row, isMirrored: (id: string) => row(id).classList.contains('sm:flex-row-reverse') };
}

describe('delegation summary side', () => {
	it.each([
		{ alignment: 'right' as const, agentMirrored: true, gutter: 'text-right' },
		{ alignment: 'left' as const, agentMirrored: false, gutter: 'text-left' },
	])(
		'sits with the agent when user messages are on the $alignment',
		({ alignment, agentMirrored, gutter }) => {
			const { row, isMirrored } = renderChat(alignment);

			expect(
				row('summary').querySelector('[data-testid="delegation-summary-card"]')
			).not.toBeNull();
			expect(isMirrored('agent')).toBe(agentMirrored);
			expect(isMirrored('user')).toBe(!agentMirrored);
			expect(isMirrored('summary')).toBe(agentMirrored);
			expect(row('summary').firstElementChild).toHaveClass(gutter);
		}
	);
});
