import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AutoDriveFilterView } from '../../../../renderer/components/AgentSettings/AutoDriveFilterView';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { PR_FILTER, PR_INSTRUCTIONS } from '../../../helpers/autoDriveFilterFixture';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';

const api = vi.mocked(window.maestro.autoDrive);
const agent = createMockSession({
	id: 'agent-1',
	autoDrive: { enabled: true, instructions: PR_INSTRUCTIONS },
	aiTabs: [createMockAITab({ id: 'tab-1' })],
});
const show = (instructions = PR_INSTRUCTIONS) =>
	render(<AutoDriveFilterView theme={mockTheme} agent={agent} instructions={instructions} />);

beforeEach(() => {
	useSessionStore.setState({ sessions: [agent] });
	api.getFilter.mockReset().mockResolvedValue({ writing: false, filter: PR_FILTER, createdAt: 1 });
	api.writeFilter.mockClear();
	api.onFilterChanged.mockReset().mockReturnValue(() => {});
});

describe('AutoDriveFilterView', () => {
	it('shows the patterns, and the replies they were tested on when asked', async () => {
		show();
		expect(await screen.findByText(PR_FILTER.patterns[0].regex)).toBeTruthy();
		expect(screen.queryByText(PR_FILTER.skip[0])).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Test replies' }));
		expect(screen.getByText(PR_FILTER.skip[0])).toBeTruthy();
	});

	it('writes it again on Regenerate, and follows the writing', async () => {
		show();
		fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
		await waitFor(() =>
			expect(api.writeFilter).toHaveBeenCalledWith(expect.objectContaining({ replace: true }))
		);
		api.getFilter.mockResolvedValue({ writing: true, filter: PR_FILTER, createdAt: 1 });
		api.onFilterChanged.mock.calls[0][0]();
		expect(await screen.findByText(/is writing a filter/)).toBeTruthy();
	});

	it('shows no filter for a text that is not saved', () => {
		show('Something else');
		expect(screen.getByText(/Save to have the agent write/)).toBeTruthy();
		expect(api.getFilter).not.toHaveBeenCalled();
	});
});
