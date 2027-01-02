import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StudioSessionMenu } from '../../../../renderer/components/SessionList/StudioSessionMenu';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';
import type { AgentError, Session } from '../../../../renderer/types';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

const layout = vi.hoisted(() => ({ phone: false }));
vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (original) => ({
	...(await original<object>()),
	usePhoneLayout: () => layout.phone,
}));
vi.mock('../../../../renderer/hooks/git/useGitAgentActions', () => ({
	useGitAgentActions: () => ({ isGitRepo: false, changes: {}, ahead: 0, behind: 0 }),
}));

const renderMenu = (session: Partial<Session> = {}) => {
	const handlers = { onToggleBookmark: vi.fn(), onDismiss: vi.fn(), onMoveToGroup: vi.fn() };
	render(
		<StudioSessionMenu
			x={10}
			y={10}
			theme={mockTheme}
			session={createMockSession({
				id: 't',
				name: 'Fix it',
				sessionKind: 'conversation',
				...session,
			})}
			groups={[{ id: 'g', name: 'Core', emoji: '', collapsed: false }]}
			hasWorktreeChildren={false}
			focusOnOpen
			onRename={vi.fn()}
			onEdit={vi.fn()}
			onDuplicate={vi.fn()}
			onDelete={vi.fn()}
			onActivate={vi.fn()}
			{...handlers}
		/>
	);
	return handlers;
};

describe('StudioSessionMenu', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
	});
	afterEach(() => {
		layout.phone = false;
	});

	it('opens a second level with Right, walks it, and steps back with Left or Escape', async () => {
		const { onDismiss, onMoveToGroup } = renderMenu();
		const parent = screen.getByRole('menuitem', { name: 'Move to Group' });
		parent.focus();

		fireEvent.keyDown(parent, { key: 'ArrowRight' });
		// "No Group" is where the thread already is, so the first real choice takes focus.
		const core = await screen.findByRole('menuitem', { name: 'Core' });
		await waitFor(() => expect(core).toHaveFocus());

		fireEvent.keyDown(core, { key: 'Escape' });
		expect(screen.queryByRole('menuitem', { name: 'Core' })).not.toBeInTheDocument();
		expect(parent).toHaveFocus();
		expect(onDismiss).not.toHaveBeenCalled();

		fireEvent.keyDown(parent, { key: 'ArrowRight' });
		fireEvent.click(await screen.findByRole('menuitem', { name: 'Core' }));
		expect(onMoveToGroup).toHaveBeenCalledWith('g');
		expect(onDismiss).toHaveBeenCalledOnce();
	});

	it('offers Clear Error only while the thread has an error', () => {
		renderMenu();
		expect(screen.queryByRole('menuitem', { name: 'Clear Error' })).not.toBeInTheDocument();

		renderMenu({ agentError: { type: 'agent_crashed', message: 'crash' } as AgentError });
		expect(screen.getByRole('menuitem', { name: 'Clear Error' })).toBeInTheDocument();
	});

	it('ignores the click that ends the long-press which opened it on a phone', () => {
		layout.phone = true;
		const { onToggleBookmark } = renderMenu();
		const pin = screen.getByRole('menuitem', { name: 'Pin Thread' });

		fireEvent.click(pin, { detail: 1 });
		expect(onToggleBookmark).not.toHaveBeenCalled();

		fireEvent.pointerDown(pin);
		fireEvent.click(pin, { detail: 1 });
		expect(onToggleBookmark).toHaveBeenCalledOnce();
	});
});
