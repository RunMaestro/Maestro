/**
 * Tests for SidebarOpenerButton: a phone user who lands on any top row must
 * have a way back to the Left Bar, and a desktop user must not see a second one.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SidebarOpenerButton } from '../../../../renderer/components/ui/SidebarOpenerButton';
import { usePhoneLayout } from '../../../../renderer/hooks/ui/useViewportBreakpoint';
import { useUIStore } from '../../../../renderer/stores/uiStore';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/hooks/ui/useViewportBreakpoint')>()),
	usePhoneLayout: vi.fn(() => false),
}));

const opener = () => screen.queryByLabelText('Show agents sidebar');

describe('SidebarOpenerButton', () => {
	beforeEach(() => {
		vi.mocked(usePhoneLayout).mockReturnValue(false);
	});

	it.each([
		{ phone: false, hidden: false, open: true, shown: false },
		{ phone: false, hidden: false, open: false, shown: false },
		{ phone: false, hidden: true, open: false, shown: true },
		{ phone: true, hidden: false, open: true, shown: false },
		{ phone: true, hidden: false, open: false, shown: true },
	])('phone=$phone hidden=$hidden open=$open -> shown=$shown', ({ phone, hidden, open, shown }) => {
		vi.mocked(usePhoneLayout).mockReturnValue(phone);
		useUIStore.setState({ leftSidebarHidden: hidden, leftSidebarOpen: open });
		render(<SidebarOpenerButton theme={mockTheme} />);
		expect(opener() !== null).toBe(shown);
	});

	it('shows and opens the Left Bar, then takes itself away', () => {
		useUIStore.setState({ leftSidebarHidden: true, leftSidebarOpen: false });
		render(<SidebarOpenerButton theme={mockTheme} />);
		fireEvent.click(opener()!);

		expect(useUIStore.getState().leftSidebarHidden).toBe(false);
		expect(useUIStore.getState().leftSidebarOpen).toBe(true);
		expect(opener()).toBeNull();
	});
});
