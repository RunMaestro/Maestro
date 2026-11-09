/**
 * SidebarNavSync publishes the Left Bar's nav projections. Studio draws the
 * bookmark rows in its Pinned group whatever the Classic Bookmarks collapse
 * flag says, so those rows must stay jump targets (Opt+Cmd+NUMBER) there.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { SidebarNavSync } from '../../../renderer/hooks/session/SidebarNavSync';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useSidebarNavStore } from '../../../renderer/stores/sidebarNavStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { createMockSession, resetStores } from '../../helpers';

const jumpTargetIds = () => useSidebarNavStore.getState().visibleSessions.map((s) => s.id);

describe('SidebarNavSync', () => {
	beforeEach(() => {
		resetStores(useSessionStore, useSettingsStore, useSidebarNavStore, useUIStore);
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'a', name: 'Alpha', bookmarked: true })],
			groups: [],
		});
		useUIStore.setState({ bookmarksCollapsed: true });
	});

	it('drops collapsed bookmark rows from the jump targets in Classic', () => {
		render(<SidebarNavSync />);

		expect(jumpTargetIds()).toEqual(['a']);
	});

	it('keeps the bookmark row a jump target in Studio, where the Pinned group never collapses', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: true },
		});

		render(<SidebarNavSync />);

		// The bookmark row in the Pinned group, then the same agent's own row.
		expect(jumpTargetIds()).toEqual(['a', 'a']);
		expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
	});
});
