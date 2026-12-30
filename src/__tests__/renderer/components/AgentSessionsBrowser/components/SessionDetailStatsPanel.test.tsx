/**
 * The token figures of the session detail panel.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SessionDetailStatsPanel } from '../../../../../renderer/components/AgentSessionsBrowser/components/SessionDetailStatsPanel';
import type { AgentSession } from '../../../../../renderer/hooks/agent/useSessionViewer';
import { mockTheme } from '../../../../helpers/mockTheme';

const viewingSession: AgentSession = {
	sessionId: 'session-1',
	projectPath: '/project',
	timestamp: '2026-12-30T10:00:00.000Z',
	modifiedAt: '2026-12-30T10:10:00.000Z',
	firstMessage: 'hi',
	messageCount: 2,
	sizeBytes: 100,
	inputTokens: 700,
	outputTokens: 50,
	cacheReadTokens: 0,
	cacheCreationTokens: 200,
	durationSeconds: 60,
};

describe('SessionDetailStatsPanel', () => {
	it.each([
		['codex', '950'],
		['claude-code', '750'],
	])('totals a %s session as that agent reports its input', (agentId, total) => {
		render(
			<SessionDetailStatsPanel
				viewingSession={viewingSession}
				agentId={agentId}
				theme={mockTheme}
			/>
		);

		expect(screen.getByText(total)).toBeInTheDocument();
		expect(screen.getByText('700')).toBeInTheDocument();
	});
});
