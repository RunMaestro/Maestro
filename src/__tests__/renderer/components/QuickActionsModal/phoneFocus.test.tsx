import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QuickActionsModal } from '../../../../renderer/components/QuickActionsModal/QuickActionsModal';
import { createMockSession } from '../../../helpers';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (original) => ({
	...(await original<object>()),
	usePhoneLayout: () => true,
	isPhoneLayout: () => true,
}));
vi.mock('../../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: () => undefined }),
	useGitDetail: () => ({ getFileDetails: () => undefined, refreshGitStatus: vi.fn() }),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));
vi.mock('../../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

describe('the command palette on a phone', () => {
	beforeEach(() => {
		(document.activeElement as HTMLElement | null)?.blur();
	});

	it.each(['main', 'agents'] as const)(
		'opens in %s mode with its search field focused',
		async (mode) => {
			const active = createMockSession({ id: 'open' });
			const props = {
				theme: mockTheme,
				sessions: [active],
				activeSessionId: 'open',
				groups: [],
				shortcuts: {},
				initialMode: mode,
				setQuickActionOpen: vi.fn(),
			};
			render(<QuickActionsModal {...(props as never)} />);
			expect(document.activeElement).toBe(screen.getByRole('textbox'));
			// Modal's own mount focus lands a frame later. It must not take the caret
			// for the dialog, which would drop the keyboard the tap just raised.
			await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
			expect(document.activeElement).toBe(screen.getByRole('textbox'));
		}
	);
});
