/**
 * Behavioral regression tests for rc UI/UX polish fixes:
 * - MainPanel and RightPanel modals portal to document.body above isolation boundaries
 * - BuildToolsWarningDialog participates in the Escape layer stack and offers Cancel while checking
 * - AutoRunSetupModal blocks committing unvalidated or invalid folders on click and Enter
 * - GhostIconButton falls back to title for aria-label
 * - TabChipShell group chips support keyboard focus and Enter/Space activation
 * - NewAgentChoiceModal focuses Manual Setup and explains disabled Guided Setup
 * - HistoryDetailModal nested delete confirmation uses alertdialog semantics
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useModalLayer } from '../../../renderer/hooks/ui/useModalLayer';
import { MODAL_PRIORITIES } from '../../../renderer/constants/modalPriorities';
import { mockTheme } from '../../helpers/mockTheme';
import { GhostIconButton } from '../../../renderer/components/ui/GhostIconButton';
import { BuildToolsWarningDialog } from '../../../renderer/components/SymphonyModal/components/BuildToolsWarningDialog';
import { AutoRunSetupModal } from '../../../renderer/components/AutoRun/AutoRunSetupModal';
import { NewAgentChoiceModal } from '../../../renderer/components/NewAgentChoiceModal';
import { TabChipShell } from '../../../renderer/components/TabBar/TabChipShell';
import { DeleteFileModal } from '../../../renderer/components/FileExplorerPanel/components/DeleteFileModal';
import { NewFileModal } from '../../../renderer/components/FileExplorerPanel/components/NewFileModal';
import { RenameFileModal } from '../../../renderer/components/FileExplorerPanel/components/RenameFileModal';
import { MultiDeleteModal } from '../../../renderer/components/FileExplorerPanel/components/MultiDeleteModal';
import { MoveConflictModal } from '../../../renderer/components/FileExplorerPanel/components/MoveConflictModal';
import { HistoryHelpModal } from '../../../renderer/components/HistoryHelpModal';
import { AutoRunnerHelpModal } from '../../../renderer/components/AutoRun/AutoRunnerHelpModal';
import { ResetTasksConfirmModal } from '../../../renderer/components/ResetTasksConfirmModal';
import { ImageSaveModal } from '../../../renderer/components/FilePreview/ImageSaveModal';
import { WizardModePrompt } from '../../../renderer/components/InlineWizard/WizardModePrompt';
import { WizardExitConfirmModal } from '../../../renderer/components/Wizard/shared/WizardExitConfirmModal';
import { HistoryDetailModal } from '../../../renderer/components/HistoryDetailModal';
import { ModelEffortModal } from '../../../renderer/components/ModelEffortModal';
import { handleTablistKeyDown } from '../../../renderer/utils/tablistKeys';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers';

function SymphonyBackdropStub({ onClose }: { onClose: () => void }) {
	const ref = React.useRef<HTMLDivElement>(null);
	useModalLayer(MODAL_PRIORITIES.SYMPHONY, 'Symphony', onClose, { containerRef: ref });
	return <div ref={ref} data-testid="symphony-stub" />;
}

describe('Design review UI/UX fixes', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('MainPanel and RightPanel modal portals', () => {
		const sampleNode = { name: 'notes.md', type: 'file' as const, fullPath: '/repo/notes.md' };

		it.each([
			[
				'DeleteFileModal',
				() => (
					<DeleteFileModal
						theme={mockTheme}
						node={sampleNode}
						isDeleting={false}
						onClose={vi.fn()}
						onDelete={vi.fn()}
					/>
				),
			],
			[
				'NewFileModal',
				() => (
					<NewFileModal
						theme={mockTheme}
						kind="file"
						parentFolderLabel="root"
						value="a.md"
						setValue={vi.fn()}
						error={null}
						isCreating={false}
						onClose={vi.fn()}
						onCreate={vi.fn()}
					/>
				),
			],
			[
				'RenameFileModal',
				() => (
					<RenameFileModal
						theme={mockTheme}
						node={sampleNode}
						value="b.md"
						setValue={vi.fn()}
						error={null}
						onClose={vi.fn()}
						onRename={vi.fn()}
					/>
				),
			],
			[
				'MultiDeleteModal',
				() => (
					<MultiDeleteModal
						theme={mockTheme}
						modal={{ nodes: [{ name: 'a.md', path: 'a.md', type: 'file' }] }}
						isDeleting={false}
						onClose={vi.fn()}
						onDelete={vi.fn()}
					/>
				),
			],
			[
				'MoveConflictModal',
				() => (
					<MoveConflictModal
						theme={mockTheme}
						destFolderLabel="docs"
						conflicts={[
							{
								sourceRelativePath: 'a.md',
								destRelativePath: 'docs/a.md',
								sourceName: 'a.md',
								autoRenameName: 'a (1).md',
								type: 'file',
							},
						]}
						nonConflictingCount={0}
						isMoving={false}
						onCancel={vi.fn()}
						onOverwriteAll={vi.fn()}
						onAutoRenameAll={vi.fn()}
						onSkipConflicts={vi.fn()}
					/>
				),
			],
			['HistoryHelpModal', () => <HistoryHelpModal theme={mockTheme} onClose={vi.fn()} />],
			['AutoRunnerHelpModal', () => <AutoRunnerHelpModal theme={mockTheme} onClose={vi.fn()} />],
			[
				'ResetTasksConfirmModal',
				() => (
					<ResetTasksConfirmModal
						theme={mockTheme}
						documentName="plan.md"
						completedTaskCount={2}
						onConfirm={vi.fn()}
						onClose={vi.fn()}
					/>
				),
			],
			[
				'ImageSaveModal',
				() => (
					<ImageSaveModal
						theme={mockTheme}
						fileName="shot.png"
						canOverwrite
						fallbackFileName="shot-edited.png"
						originalExtension="png"
						onOverwrite={vi.fn()}
						onSaveAs={vi.fn()}
						onCancel={vi.fn()}
						isSaving={false}
					/>
				),
			],
			[
				'WizardModePrompt',
				() => (
					<WizardModePrompt
						theme={mockTheme}
						isOpen
						onSelectMode={vi.fn()}
						onSetGoal={vi.fn()}
						onClose={vi.fn()}
					/>
				),
			],
			[
				'inline WizardExitConfirmModal',
				() => (
					<WizardExitConfirmModal
						variant="inline"
						theme={mockTheme}
						isOpen
						onConfirm={vi.fn()}
						onCancel={vi.fn()}
					/>
				),
			],
		])('portals %s to document.body outside an isolated host container', (_name, renderModal) => {
			const { container } = render(
				<LayerStackProvider>
					<div data-testid="isolated-host" style={{ isolation: 'isolate' }}>
						{renderModal()}
					</div>
				</LayerStackProvider>
			);

			const host = container.querySelector('[data-testid="isolated-host"]') as HTMLElement;
			const dialog = screen.getByRole('dialog');
			expect(host.contains(dialog)).toBe(false);
			expect(dialog.parentElement).toBe(document.body);
		});
	});

	describe('Escape ladder and visible close controls', () => {
		it('closes BuildToolsWarningDialog on Escape before SymphonyModal underneath', () => {
			const onSymphonyClose = vi.fn();
			const onWarningClose = vi.fn();

			render(
				<LayerStackProvider>
					<SymphonyBackdropStub onClose={onSymphonyClose} />
					<BuildToolsWarningDialog
						theme={mockTheme}
						isOpen
						isChecking
						ghCliStatus={null}
						onConfirm={vi.fn()}
						onClose={onWarningClose}
					/>
				</LayerStackProvider>
			);

			// Visible Cancel button exists even while prerequisites are checking
			const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
			expect(cancelBtn).toBeInTheDocument();

			fireEvent.keyDown(window, { key: 'Escape' });
			expect(onWarningClose).toHaveBeenCalledTimes(1);
			expect(onSymphonyClose).not.toHaveBeenCalled();
		});

		it('gives ModelEffortModal a visible close button', () => {
			const session = createMockSession({ id: 's1', name: 'Agent' });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const onClose = vi.fn();

			render(
				<LayerStackProvider>
					<ModelEffortModal theme={mockTheme} tab={session.aiTabs[0]} onClose={onClose} />
				</LayerStackProvider>
			);

			const closeBtn = screen.getByRole('button', { name: 'Close (Esc)' });
			fireEvent.click(closeBtn);
			expect(onClose).toHaveBeenCalledTimes(1);
		});

		it('leaves Enter on the ModelEffortModal close button to the button', () => {
			const session = createMockSession({ id: 's1', name: 'Agent' });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const onClose = vi.fn();
			render(
				<LayerStackProvider>
					<ModelEffortModal theme={mockTheme} tab={session.aiTabs[0]} onClose={onClose} />
				</LayerStackProvider>
			);

			// Not prevented, so the browser presses the button; and nothing was applied,
			// which closes the modal by itself.
			const closeBtn = screen.getByRole('button', { name: 'Close (Esc)' });
			expect(fireEvent.keyDown(closeBtn, { key: 'Enter' })).toBe(true);
			expect(onClose).not.toHaveBeenCalled();
		});

		it('uses alertdialog semantics and closes only the nested delete dialog on Escape in HistoryDetailModal', () => {
			const onClose = vi.fn();
			render(
				<LayerStackProvider>
					<HistoryDetailModal
						theme={mockTheme}
						entry={{
							id: 'h1',
							type: 'USER',
							timestamp: Date.now(),
							summary: 'Shipped fix',
							fullResponse: 'Details',
						}}
						onClose={onClose}
						onDelete={vi.fn()}
					/>
				</LayerStackProvider>
			);

			fireEvent.click(screen.getByTitle('Delete this history entry'));

			const alertDialog = screen.getByRole('alertdialog');
			expect(alertDialog).toHaveAttribute('aria-modal', 'true');
			expect(within(alertDialog).getByRole('button', { name: 'Close' })).toBeInTheDocument();

			fireEvent.keyDown(window, { key: 'Escape' });
			expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
			expect(onClose).not.toHaveBeenCalled();
		});
	});

	describe('AutoRunSetupModal folder validation', () => {
		it('blocks committing invalid folders and allows valid ones after validation completes', async () => {
			vi.useFakeTimers();
			vi.mocked(window.maestro.fs.homeDir).mockResolvedValue('/Users/test');
			vi.mocked(window.maestro.autorun.listDocs).mockImplementation(async (folderPath: string) => {
				if (folderPath === '/valid/docs') {
					return { success: true, files: ['task-1.md'] };
				}
				return { success: false, error: 'ENOENT' };
			});

			const onFolderSelected = vi.fn();
			const onClose = vi.fn();

			render(
				<LayerStackProvider>
					<AutoRunSetupModal
						theme={mockTheme}
						onClose={onClose}
						onFolderSelected={onFolderSelected}
					/>
				</LayerStackProvider>
			);

			const input = screen.getByPlaceholderText('Select Auto Run folder');
			const continueBtn = screen.getByRole('button', { name: 'Continue' });

			// Invalid folder: button stays disabled and Enter is ignored
			fireEvent.change(input, { target: { value: '/does/not/exist' } });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(350);
			});

			expect(continueBtn).toBeDisabled();
			fireEvent.keyDown(input, { key: 'Enter' });
			expect(onFolderSelected).not.toHaveBeenCalled();

			// Valid folder: button enables after validation
			fireEvent.change(input, { target: { value: '/valid/docs' } });
			expect(continueBtn).toBeDisabled();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(350);
			});

			expect(continueBtn).not.toBeDisabled();

			// Switching immediately to an invalid path disables Continue before debounce finishes
			fireEvent.change(input, { target: { value: '/bad/again' } });
			expect(continueBtn).toBeDisabled();
			fireEvent.keyDown(input, { key: 'Enter' });
			expect(onFolderSelected).not.toHaveBeenCalled();

			// Back to valid folder: Enter commits
			fireEvent.change(input, { target: { value: '/valid/docs' } });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(350);
			});

			// Enter on a button presses that button; it does not commit the folder
			const browseBtn = screen.getByRole('button', { name: /Browse/ });
			expect(fireEvent.keyDown(browseBtn, { key: 'Enter' })).toBe(true);
			expect(onFolderSelected).not.toHaveBeenCalled();

			fireEvent.keyDown(input, { key: 'Enter' });
			expect(onFolderSelected).toHaveBeenCalledWith('/valid/docs');
			expect(onClose).toHaveBeenCalledTimes(1);
		});
	});

	it('moves focus to Continue once a folder picked with Browse has been validated', async () => {
		vi.useFakeTimers();
		vi.mocked(window.maestro.fs.homeDir).mockResolvedValue('/Users/test');
		vi.mocked(window.maestro.autorun.listDocs).mockResolvedValue({
			success: true,
			files: ['a.md'],
		});
		vi.mocked(window.maestro.dialog.selectFolder).mockResolvedValue('/picked/docs');
		render(
			<LayerStackProvider>
				<AutoRunSetupModal theme={mockTheme} onClose={vi.fn()} onFolderSelected={vi.fn()} />
			</LayerStackProvider>
		);
		const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(350)));
		const input = screen.getByPlaceholderText('Select Auto Run folder');

		fireEvent.click(screen.getByRole('button', { name: 'Browse folders' }));
		await settle();
		expect(input).toHaveValue('/picked/docs');
		await settle();
		expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus();

		// A folder that validates while the picker is open again leaves the focus alone
		const browse = screen.getByRole('button', { name: 'Browse folders' });
		vi.mocked(window.maestro.dialog.selectFolder).mockResolvedValueOnce('/second/docs');
		fireEvent.click(browse);
		await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
		expect(input).toHaveValue('/second/docs');
		let cancelPicker: (folder: null) => void = () => {};
		vi.mocked(window.maestro.dialog.selectFolder).mockReturnValueOnce(
			new Promise((resolve) => (cancelPicker = resolve))
		);
		browse.focus();
		fireEvent.click(browse);
		await settle();
		await settle();
		expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
		expect(browse).toHaveFocus();
		// Canceling the picker lets the folder picked before it have the focus after all
		cancelPicker(null);
		await settle();
		expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus();

		// Typing keeps the caret where the user types
		input.focus();
		fireEvent.change(input, { target: { value: '/typed/docs' } });
		await settle();
		expect(input).toHaveFocus();
	});

	it('validates a folder again when Browse returns the same path', async () => {
		vi.useFakeTimers();
		vi.mocked(window.maestro.fs.homeDir).mockResolvedValue('/Users/test');
		vi.mocked(window.maestro.autorun.listDocs).mockResolvedValue({ success: false });
		// The picker created the missing folder, then returned it.
		vi.mocked(window.maestro.dialog.selectFolder).mockResolvedValueOnce('/new/docs');
		render(
			<LayerStackProvider>
				<AutoRunSetupModal
					theme={mockTheme}
					onClose={vi.fn()}
					onFolderSelected={vi.fn()}
					currentFolder="/new/docs"
				/>
			</LayerStackProvider>
		);
		const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(350)));
		await settle();
		await settle();
		expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

		vi.mocked(window.maestro.autorun.listDocs).mockResolvedValue({ success: true, files: [] });
		fireEvent.click(screen.getByRole('button', { name: 'Browse folders' }));
		await settle();
		await settle();
		expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus();
	});

	describe('Keyboard and ARIA semantics', () => {
		it.each([
			['horizontal', 'ArrowRight', 'ArrowLeft', 'ArrowDown'],
			['vertical', 'ArrowDown', 'ArrowUp', 'ArrowRight'],
		] as const)('moves a %s tablist with its own arrow keys', (orientation, next, prev, other) => {
			const onSelect = vi.fn();
			render(
				<div role="tablist" aria-orientation={orientation} onKeyDown={handleTablistKeyDown}>
					{['a', 'b', 'plugin'].map((id) => (
						<button key={id} type="button" role="tab" onClick={() => onSelect(id)}>
							{id}
						</button>
					))}
				</div>
			);
			const press = (key: string, init = {}) =>
				fireEvent.keyDown(document.activeElement!, { key, ...init });
			screen.getByRole('tab', { name: 'a' }).focus();

			press(prev);
			expect(screen.getByRole('tab', { name: 'plugin' })).toHaveFocus();
			press(next);
			press(next);
			press('End');
			press('Home');
			expect(onSelect.mock.calls.flat()).toEqual(['plugin', 'a', 'b', 'plugin', 'a']);

			// The other axis and a modified arrow belong to someone else
			expect(press(other)).toBe(true);
			expect(press(next, { metaKey: true })).toBe(true);
			expect(onSelect).toHaveBeenCalledTimes(5);
		});

		it('falls back to title for aria-label on GhostIconButton when ariaLabel is omitted', () => {
			render(
				<>
					<GhostIconButton title="Refresh list">R</GhostIconButton>
					<GhostIconButton title="Refresh list" ariaLabel="Reload repositories">
						R
					</GhostIconButton>
				</>
			);

			expect(screen.getByRole('button', { name: 'Refresh list' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Reload repositories' })).toBeInTheDocument();
		});

		it('makes group TabChipShell chips keyboard-focusable and activatable without hijacking nested inputs', () => {
			const onSelect = vi.fn();
			render(
				<div role="tablist">
					<TabChipShell
						tabId="grp-1"
						isActive={false}
						theme={mockTheme}
						appearance="group"
						onSelect={onSelect}
					>
						<input aria-label="Rename group" />
					</TabChipShell>
				</div>
			);

			const tab = screen.getByRole('tab');
			expect(tab).toHaveAttribute('tabindex', '0');
			expect(tab).toHaveAttribute('aria-selected', 'false');

			// Space inside nested input must not trigger tab selection
			const input = screen.getByLabelText('Rename group');
			fireEvent.keyDown(input, { key: ' ' });
			expect(onSelect).not.toHaveBeenCalled();

			// Enter directly on the tab selects it
			fireEvent.keyDown(tab, { key: 'Enter' });
			expect(onSelect).toHaveBeenCalledWith('grp-1');
		});

		it('focuses Manual Setup and explains why Guided Setup is disabled in NewAgentChoiceModal', async () => {
			render(
				<LayerStackProvider>
					<NewAgentChoiceModal
						theme={mockTheme}
						onClose={vi.fn()}
						onManualSetup={vi.fn()}
						onWizardSetup={vi.fn()}
						wizardAvailable={false}
					/>
				</LayerStackProvider>
			);

			const manualTile = screen.getByTestId('manual-setup-tile');
			const wizardTile = screen.getByTestId('wizard-setup-tile');
			await waitFor(() => expect(document.activeElement).toBe(manualTile));
			expect(wizardTile).toBeDisabled();
			expect(wizardTile).toHaveAttribute(
				'title',
				'Install a supported AI provider to use Guided Setup.'
			);
			expect(wizardTile).toHaveTextContent('Install a supported AI provider to use Guided Setup.');
		});
	});
});
