import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import { WorktreeConfigModal } from '../../../renderer/components/WorktreeConfigModal';
import { LayerStackProvider, useLayerSnapshot } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';
import { createMockSession } from '../../helpers/mockSession';

describe('WorktreeConfigModal', () => {
	let opener: HTMLButtonElement;

	beforeEach(() => {
		vi.useFakeTimers();
		opener = document.createElement('button');
		opener.textContent = 'Open Worktree Config';
		document.body.appendChild(opener);
	});

	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		opener.remove();
	});

	it('restores focus to the element that had it before opening when closed', async () => {
		opener.focus();
		expect(document.activeElement).toBe(opener);

		const session = createMockSession({ cwd: '/tmp/project/repo' });
		const onClose = vi.fn();

		const baseProps = {
			onClose,
			theme: mockTheme,
			session,
			onSaveConfig: vi.fn(),
			onCreateWorktree: vi.fn(),
			onDisableConfig: vi.fn(),
		};

		const { rerender } = render(
			<LayerStackProvider>
				<WorktreeConfigModal {...baseProps} isOpen={false} />
			</LayerStackProvider>
		);

		// Flush initial mount effects before opening
		await act(async () => {});
		expect(document.activeElement).toBe(opener);

		// Open the modal; useModalLayer snapshots opener in useLayoutEffect
		await act(async () => {
			rerender(
				<LayerStackProvider>
					<WorktreeConfigModal {...baseProps} isOpen={true} />
				</LayerStackProvider>
			);
		});

		// Move focus inside the modal so it would be stranded on document.body on close
		const closeButton = screen.getByRole('button', { name: 'Close modal' });
		closeButton.focus();
		expect(document.activeElement).toBe(closeButton);

		// Close the modal and let the deferred focus restore run
		await act(async () => {
			rerender(
				<LayerStackProvider>
					<WorktreeConfigModal {...baseProps} isOpen={false} />
				</LayerStackProvider>
			);
		});
		act(() => {
			vi.runAllTimers();
		});

		expect(document.activeElement).toBe(opener);
	});

	it('registers with the Worktree Configuration ariaLabel and closes on Escape', async () => {
		opener.focus();
		const session = createMockSession({ cwd: '/tmp/project/repo' });
		const onClose = vi.fn();
		let topAriaLabel: string | undefined;

		function LayerProbe() {
			const layers = useLayerSnapshot();
			topAriaLabel = layers[layers.length - 1]?.ariaLabel;
			return null;
		}

		render(
			<LayerStackProvider>
				<LayerProbe />
				<WorktreeConfigModal
					isOpen={true}
					onClose={onClose}
					theme={mockTheme}
					session={session}
					onSaveConfig={vi.fn()}
					onCreateWorktree={vi.fn()}
					onDisableConfig={vi.fn()}
				/>
			</LayerStackProvider>
		);

		await act(async () => {});
		expect(topAriaLabel).toBe('Worktree Configuration');

		await act(async () => {
			window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		});

		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
