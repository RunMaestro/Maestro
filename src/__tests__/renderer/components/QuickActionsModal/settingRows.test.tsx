import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QuickActionsModal } from '../../../../renderer/components/QuickActionsModal/QuickActionsModal';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { createMockSession, resetStore } from '../../../helpers';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: () => undefined }),
	useGitDetail: () => ({ getFileDetails: () => undefined, refreshGitStatus: vi.fn() }),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));
vi.mock('../../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

function openPalette(initialMode: 'main' | 'agents' = 'main') {
	const active = createMockSession({ id: 'open', name: 'Sleep Lab' });
	const setQuickActionOpen = vi.fn();
	const props = {
		theme: mockTheme,
		sessions: [active],
		activeSessionId: 'open',
		groups: [],
		shortcuts: {},
		initialMode,
		setQuickActionOpen,
	};
	render(<QuickActionsModal {...(props as never)} />);
	const input = screen.getByRole('textbox');
	return {
		input,
		setQuickActionOpen,
		type: (value: string) => fireEvent.change(input, { target: { value } }),
	};
}

const rowTexts = () => screen.getAllByRole('button').map((row) => row.textContent ?? '');
const settingRows = () => rowTexts().filter((text) => text.includes('Settings > '));

describe('settings in the command palette', () => {
	beforeEach(() => resetStore(useModalStore));

	it('finds the sleep setting for "prevent sleeping" and Enter opens it', () => {
		const { input, type, setQuickActionOpen } = openPalette();
		type('prevent sleeping');
		expect(settingRows()[0]).toContain('Prevent Sleep While Working');

		fireEvent.keyDown(input, { key: 'Enter' });
		expect(useModalStore.getState().getData('settings')).toEqual({
			tab: 'general',
			settingId: 'general-power',
		});
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);
	});

	it('shows no settings before a query, or in the agent switcher', () => {
		const { type } = openPalette();
		expect(settingRows()).toEqual([]);
		type('sleep');
		expect(settingRows().length).toBeGreaterThan(0);
	});

	it('leaves the agent switcher to agents', () => {
		const { type } = openPalette('agents');
		type('sleep');
		expect(settingRows()).toEqual([]);
	});

	it('keeps settings under every command and agent that matched', () => {
		const { type } = openPalette();
		type('sleep');
		const rows = rowTexts();
		const firstSetting = rows.findIndex((text) => text.includes('Settings > '));
		const lastSetting = rows.findLastIndex((text) => text.includes('Settings > '));
		const agent = rows.findIndex((text) => text.includes('Sleep Lab'));
		const searchRow = rows.findIndex((text) => text.includes('Search for "sleep"'));
		expect(agent).toBeGreaterThanOrEqual(0);
		expect(agent).toBeLessThan(firstSetting);
		// One unbroken block, then the search row.
		expect(lastSetting - firstSetting + 1).toBe(settingRows().length);
		expect(searchRow).toBe(lastSetting + 1);
	});
});
