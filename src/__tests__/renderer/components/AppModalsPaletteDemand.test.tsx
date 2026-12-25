/**
 * AppModals feeds its modals no agents while none is open, so the app does not
 * re-render them on every streamed chunk. The headless palette that answers
 * `maestro-cli nav commands` is a reader too: fed no agent, it listed none of
 * the agent, tab and git commands Cmd+K shows.
 */

import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
vi.mock('../../../renderer/components/AppModals/AppUtilityModals', () => ({
	AppUtilityModals: (props: Record<string, unknown>) => {
		seen.props = props;
		return null;
	},
}));
vi.mock('../../../renderer/components/AppModals/AppInfoModals', () => ({
	AppInfoModals: () => null,
}));
vi.mock('../../../renderer/components/AppModals/AppConfirmModals', () => ({
	AppConfirmModals: () => null,
}));
vi.mock('../../../renderer/components/AppModals/AppSessionModals', () => ({
	AppSessionModals: () => null,
}));
vi.mock('../../../renderer/components/AppModals/AppGroupModals', () => ({
	AppGroupModals: () => null,
}));
vi.mock('../../../renderer/components/AppModals/AppWorktreeModals', () => ({
	AppWorktreeModals: () => null,
}));
vi.mock('../../../renderer/components/AppModals/AppGroupChatModals', () => ({
	AppGroupChatModals: () => null,
}));
vi.mock('../../../renderer/components/AppModals/AppAgentModals', () => ({
	AppAgentModals: () => null,
}));

import { AppModals, type AppModalsProps } from '../../../renderer/components/AppModals/AppModals';
import {
	requestPaletteCommands,
	resetPaletteCommandRegistry,
} from '../../../renderer/services/paletteCommandRegistry';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { resetAllStores } from '../../helpers/resetStores';

beforeEach(() => {
	resetAllStores();
	useSessionStore.setState({
		sessions: [createMockSession({ id: 'a-1', name: 'Backend' })],
		activeSessionId: 'a-1',
	});
});

afterEach(() => resetPaletteCommandRegistry());

it('feeds the agents to the headless palette with no modal open, and only while it is wanted', () => {
	render(<AppModals {...({} as AppModalsProps)} />);
	expect(seen.props).toMatchObject({ sessions: [], activeSessionId: '' });

	act(() => void requestPaletteCommands(1));
	expect(seen.props).toMatchObject({
		sessions: [{ id: 'a-1' }],
		activeSessionId: 'a-1',
		activeSession: { id: 'a-1' },
	});

	act(() => resetPaletteCommandRegistry());
	expect(seen.props).toMatchObject({ sessions: [], activeSessionId: '' });
});
