import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SubagentDetailView } from '../../../renderer/components/SubagentsPanel/SubagentDetailView';
import type { SubagentDetail, SubagentRecord } from '../../../shared/subagents/types';
import { createModeSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { mockTheme } from '../../helpers/mockTheme';

const readSubagent = vi.mocked(window.maestro.agentSessions.readSubagent);
const readFile = vi.mocked(window.maestro.fs.readFile);

const record: SubagentRecord = {
	toolCallId: 'a',
	agentId: 'agent-a',
	background: false,
	ended: 'completed',
};
const link = (name: string) => `[${name}](file:///repo/${name}.md)`;
const detail: SubagentDetail = {
	record,
	prompt: link('prompt'),
	steps: [{ kind: 'text', id: 'text-0', text: link('step') }],
	answer: `${link('answer')} ![plot](file:///repo/plot.png)`,
};

describe('SubagentDetailView', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		readSubagent.mockResolvedValue(detail);
		readFile.mockResolvedValue('data:image/png;base64,AAAA');
	});

	it("opens the links of every text in Maestro, and reads images from the agent's machine", async () => {
		const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'prov-1' });
		const session = createModeSession('ssh', {
			toolType: 'claude-code',
			cwd: '/repo',
			projectRoot: '/repo',
			fullPath: '/repo',
			aiTabs: [tab],
		});
		const onFileClick = vi.fn();
		const moment = { at: 1, duringTurn: false };
		render(
			<SubagentDetailView
				theme={mockTheme}
				session={session}
				tab={tab}
				node={{
					id: 'a',
					name: 'job a',
					status: 'completed',
					background: false,
					depth: 0,
					steps: [],
					children: [],
				}}
				read={{
					providerSessionId: 'prov-1',
					records: [record],
					recordsRead: moment,
					lastRead: moment,
					error: null,
				}}
				onFileClick={onFileClick}
			/>
		);
		await act(async () => {});

		for (const name of ['prompt', 'step', 'answer']) {
			fireEvent.click(await screen.findByText(name));
			expect(onFileClick.mock.lastCall?.[0], name).toContain(`${name}.md`);
		}
		expect(readFile).toHaveBeenCalledWith('/repo/plot.png', 'r1');
	});
});
