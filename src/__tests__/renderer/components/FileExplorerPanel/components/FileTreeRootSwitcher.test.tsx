/**
 * Regression: collapsing the Right Bar keeps the Files panel mounted at zero
 * width, so the switcher's portaled directory menu floated on with nothing
 * under it. The menu must close when the Right Bar collapses and stay closed
 * when it reopens.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { useUIStore } from '../../../../../renderer/stores/uiStore';
import { FileTreeRootSwitcher } from '../../../../../renderer/components/FileExplorerPanel/components/FileTreeRootSwitcher';
import { createMockSession } from '../../../../helpers/mockSession';
import { mockTheme } from '../../../../helpers/mockTheme';

vi.mock('../../../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn().mockReturnValue('mock-layer-id'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

const agent = () =>
	createMockSession({
		cwd: '/work/app',
		projectRoot: '/work/app',
		additionalDirectories: [{ path: '/work/shared', read: true, write: true }],
	});

describe('FileTreeRootSwitcher', () => {
	beforeEach(() => {
		useUIStore.setState({ rightPanelOpen: true });
	});

	it('closes the menu when the Right Bar collapses, and keeps it closed on reopen', () => {
		render(<FileTreeRootSwitcher session={agent()} theme={mockTheme} onSelectRoot={vi.fn()} />);
		fireEvent.click(screen.getByTestId('file-tree-root-trigger'));
		expect(screen.getByTestId('file-tree-root-menu')).toBeInTheDocument();

		act(() => useUIStore.getState().setRightPanelOpen(false));
		expect(screen.queryByTestId('file-tree-root-menu')).not.toBeInTheDocument();
		expect(screen.getByTestId('file-tree-root-trigger')).toHaveAttribute('aria-expanded', 'false');

		act(() => useUIStore.getState().setRightPanelOpen(true));
		expect(screen.queryByTestId('file-tree-root-menu')).not.toBeInTheDocument();
	});
});
