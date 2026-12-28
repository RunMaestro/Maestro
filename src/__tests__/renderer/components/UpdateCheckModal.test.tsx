/**
 * @file UpdateCheckModal.test.tsx
 * @description Tests for the UpdateCheckModal component
 *
 * UpdateCheckModal displays:
 * - Loading state while checking for updates
 * - Error state if check fails
 * - Update available state with release notes
 * - Up to date state when on latest version
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

// Add updates mock to window.maestro if not present
if (!(window.maestro as any).updates) {
	(window.maestro as any).updates = {
		check: vi.fn(),
		download: vi.fn(),
		listRollbackTargets: vi.fn(),
		rollback: vi.fn(),
		install: vi.fn(),
		getStatus: vi.fn(),
		onStatus: vi.fn(() => vi.fn()), // Returns an unsubscribe function
	};
}

// Mock __APP_VERSION__ global
(globalThis as any).__APP_VERSION__ = '1.0.0';

// Mock react-markdown
vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="react-markdown">{children}</div>
	),
}));

// Mock LayerStackContext
const mockRegisterLayer = vi.fn(() => 'layer-123');
const mockUnregisterLayer = vi.fn();
const mockUpdateLayerHandler = vi.fn();

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: mockRegisterLayer,
		unregisterLayer: mockUnregisterLayer,
		updateLayerHandler: mockUpdateLayerHandler,
	}),
}));

// Import component after mocks
import { UpdateCheckModal } from '../../../renderer/components/UpdateCheckModal';

import { createMockTheme } from '../../helpers/mockTheme';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import {
	resetAutoRunRestartTrackingForTests,
	trackAutoRunLaunch,
} from '../../../renderer/services/autoRunRestartResume';

// Helper to create mock theme

// Helper to create mock release
const createMockRelease = (
	overrides: Partial<{
		tag_name: string;
		name: string;
		body: string;
		html_url: string;
		published_at: string;
	}> = {}
) => ({
	tag_name: 'v1.1.0',
	name: 'Version 1.1.0',
	body: '## New Features\n- Added feature X\n- Fixed bug Y',
	html_url: 'https://github.com/RunMaestro/Maestro/releases/tag/v1.1.0',
	published_at: '2024-01-15T12:00:00Z',
	...overrides,
});

// Helper to create mock update result
const createMockUpdateResult = (
	overrides: Partial<{
		currentVersion: string;
		latestVersion: string;
		updateAvailable: boolean;
		assetsReady: boolean;
		versionsBehind: number;
		releases: any[];
		releasesUrl: string;
		error?: string;
	}> = {}
) => ({
	currentVersion: '1.0.0',
	latestVersion: '1.1.0',
	updateAvailable: true,
	assetsReady: true,
	versionsBehind: 1,
	releases: [createMockRelease()],
	releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
	...overrides,
});

describe('UpdateCheckModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();

		// Default mock: update available
		(window.maestro as any).updates.check = vi.fn().mockResolvedValue(createMockUpdateResult());
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	// =============================================================================
	// LOADING STATE
	// =============================================================================

	describe('loading state', () => {
		it('shows loading message initially', async () => {
			// Make check take some time
			(window.maestro as any).updates.check.mockImplementation(
				() => new Promise((resolve) => setTimeout(() => resolve(createMockUpdateResult()), 100))
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			expect(screen.getByText('Checking for updates...')).toBeInTheDocument();
		});

		it('shows spinning loader during check', async () => {
			(window.maestro as any).updates.check.mockImplementation(
				() => new Promise((resolve) => setTimeout(() => resolve(createMockUpdateResult()), 100))
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			// The Loader2 icon has animate-spin class
			const loadingIndicator = screen.getByText('Checking for updates...').previousElementSibling;
			expect(loadingIndicator).toHaveClass('animate-spin');
		});
	});

	// =============================================================================
	// UPDATE AVAILABLE STATE
	// =============================================================================

	describe('update available state', () => {
		it('shows update available banner', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Update Available!')).toBeInTheDocument();
			});
		});

		it('shows versions behind count', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({ versionsBehind: 3 })
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('3 versions')).toBeInTheDocument();
			});
		});

		it('shows singular version when 1 behind', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({ versionsBehind: 1 })
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('1 version')).toBeInTheDocument();
			});
		});

		it('shows current and latest version', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText(/Current: v1\.0\.0/)).toBeInTheDocument();
				expect(screen.getByText(/Latest: v1\.1\.0/)).toBeInTheDocument();
			});
		});

		it('shows release notes section', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Release Notes')).toBeInTheDocument();
			});
		});

		it('shows download button', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});
		});

		it('starts download when download button clicked', async () => {
			(window.maestro.updates.download as any).mockResolvedValue({ success: true });

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			expect(window.maestro.updates.download).toHaveBeenCalled();
		});

		it('shows fallback link to GitHub', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Or download manually from GitHub')).toBeInTheDocument();
			});
		});
	});

	// =============================================================================
	// RELEASE NOTES
	// =============================================================================

	describe('release notes', () => {
		it('shows release tag name', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.1.0')).toBeInTheDocument();
			});
		});

		it('shows release date', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Jan 15, 2024')).toBeInTheDocument();
			});
		});

		it('auto-expands single release', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				// When 1 version behind, release is auto-expanded
				expect(screen.getByTestId('react-markdown')).toBeInTheDocument();
			});
		});

		it('toggles release expansion on click', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					versionsBehind: 2,
					releases: [
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.5' }),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.1.0')).toBeInTheDocument();
			});

			// Initially collapsed (more than 1 version)
			expect(screen.queryByTestId('react-markdown')).not.toBeInTheDocument();

			// Click to expand
			fireEvent.click(screen.getByText('v1.1.0'));

			await waitFor(() => {
				expect(screen.getByTestId('react-markdown')).toBeInTheDocument();
			});

			// Click again to collapse
			fireEvent.click(screen.getByText('v1.1.0'));

			await waitFor(() => {
				expect(screen.queryByTestId('react-markdown')).not.toBeInTheDocument();
			});
		});

		it('shows release name if different from tag', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					releases: [
						createMockRelease({
							tag_name: 'v1.1.0',
							name: 'Cool Feature Release',
						}),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('- Cool Feature Release')).toBeInTheDocument();
			});
		});

		it('does not show release name if same as tag', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					releases: [
						createMockRelease({
							tag_name: 'v1.1.0',
							name: 'v1.1.0',
						}),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.1.0')).toBeInTheDocument();
			});

			// Should not show duplicate
			expect(screen.queryByText('- v1.1.0')).not.toBeInTheDocument();
		});

		it('strips version prefix from release name with pipe separator', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					releases: [
						createMockRelease({
							tag_name: 'v1.1.0',
							name: 'v1.1.0 | Doc Graphs, SSH Agents',
						}),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.1.0')).toBeInTheDocument();
				// Should show just the description, not the version again
				expect(screen.getByText('- Doc Graphs, SSH Agents')).toBeInTheDocument();
			});

			// Should not show the full original name with duplicate version
			expect(screen.queryByText('- v1.1.0 | Doc Graphs, SSH Agents')).not.toBeInTheDocument();
		});

		it('strips version prefix from release name with dash separator', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					releases: [
						createMockRelease({
							tag_name: 'v1.1.0',
							name: 'v1.1.0 - Major Update',
						}),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.1.0')).toBeInTheDocument();
				expect(screen.getByText('- Major Update')).toBeInTheDocument();
			});
		});

		it('keeps release name when it does not start with version', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					releases: [
						createMockRelease({
							tag_name: 'v1.1.0',
							name: 'Big Feature Release',
						}),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.1.0')).toBeInTheDocument();
				expect(screen.getByText('- Big Feature Release')).toBeInTheDocument();
			});
		});

		it('shows fallback text when no release body', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					releases: [createMockRelease({ body: '' })],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('No release notes available.')).toBeInTheDocument();
			});
		});
	});

	// =============================================================================
	// UP TO DATE STATE
	// =============================================================================

	describe('up to date state', () => {
		it('shows up to date message', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					updateAvailable: false,
					versionsBehind: 0,
					latestVersion: '1.0.0',
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText("You're up to date!")).toBeInTheDocument();
			});
		});

		it('shows current version', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					currentVersion: '1.2.3',
					updateAvailable: false,
					versionsBehind: 0,
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Maestro v1.2.3')).toBeInTheDocument();
			});
		});

		it('shows view all releases link', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					updateAvailable: false,
					versionsBehind: 0,
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('View all releases')).toBeInTheDocument();
			});
		});

		it('opens releases URL when view all releases clicked', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					updateAvailable: false,
					versionsBehind: 0,
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('View all releases')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('View all releases'));

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith(
				'https://github.com/RunMaestro/Maestro/releases'
			);
		});
	});

	// =============================================================================
	// ERROR STATE
	// =============================================================================

	describe('error state', () => {
		it('shows error message', async () => {
			(window.maestro as any).updates.check.mockRejectedValue(new Error('Network error'));

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Network error')).toBeInTheDocument();
			});
		});

		it('shows manual check link on error', async () => {
			(window.maestro as any).updates.check.mockRejectedValue(new Error('Failed'));

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Check releases manually')).toBeInTheDocument();
			});
		});

		it('opens releases URL when manual check clicked', async () => {
			(window.maestro as any).updates.check.mockRejectedValue(new Error('Failed'));

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Check releases manually')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Check releases manually'));

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith(
				'https://github.com/RunMaestro/Maestro/releases'
			);
		});

		it('handles non-Error exceptions', async () => {
			(window.maestro as any).updates.check.mockRejectedValue('String error');

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Failed to check for updates')).toBeInTheDocument();
			});
		});
	});

	// =============================================================================
	// REFRESH BUTTON
	// =============================================================================

	describe('refresh button', () => {
		it('re-checks for updates when clicked', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Update Available!')).toBeInTheDocument();
			});

			// Click refresh
			const refreshButton = screen.getByTitle('Refresh');
			fireEvent.click(refreshButton);

			// Should call check again
			expect((window.maestro as any).updates.check).toHaveBeenCalledTimes(2);
		});

		it('is disabled while loading', async () => {
			(window.maestro as any).updates.check.mockImplementation(
				() => new Promise((resolve) => setTimeout(() => resolve(createMockUpdateResult()), 100))
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			const refreshButton = screen.getByTitle('Refresh');
			expect(refreshButton).toBeDisabled();
		});

		it('shows spinning icon while refreshing', async () => {
			let resolveCheck: (value: any) => void;
			(window.maestro as any).updates.check.mockImplementation(
				() =>
					new Promise((resolve) => {
						resolveCheck = resolve;
					})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			// Initially loading, refresh icon should spin
			const refreshButton = screen.getByTitle('Refresh');
			const refreshIcon = refreshButton.querySelector('svg');
			expect(refreshIcon).toHaveClass('animate-spin');

			// Resolve the check
			resolveCheck!(createMockUpdateResult());

			await waitFor(() => {
				expect(screen.getByText('Update Available!')).toBeInTheDocument();
			});

			// Icon should stop spinning
			expect(refreshIcon).not.toHaveClass('animate-spin');
		});
	});

	// =============================================================================
	// CLOSE BUTTON
	// =============================================================================

	describe('close button', () => {
		it('calls onClose when clicked', async () => {
			const onClose = vi.fn();

			render(<UpdateCheckModal theme={createMockTheme()} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Update Available!')).toBeInTheDocument();
			});

			// Find close button (X icon button)
			const closeIcon = screen.getAllByTestId('x-icon')[0];
			const closeButton = closeIcon.closest('button');
			expect(closeButton).toBeTruthy();
			fireEvent.click(closeButton!);

			expect(onClose).toHaveBeenCalled();
		});
	});

	// =============================================================================
	// LAYER STACK INTEGRATION
	// =============================================================================

	describe('layer stack integration', () => {
		it('registers layer on mount', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			expect(mockRegisterLayer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'overlay',
					blocksLowerLayers: false,
					capturesFocus: false,
					focusTrap: 'none',
					allowClickOutside: true,
					ariaLabel: 'Check for Updates or Rollback',
				})
			);
		});

		it('unregisters layer on unmount', async () => {
			const { unmount } = render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			unmount();

			expect(mockUnregisterLayer).toHaveBeenCalledWith('layer-123');
		});

		it('calls onClose on escape via layer', async () => {
			const onClose = vi.fn();

			render(<UpdateCheckModal theme={createMockTheme()} onClose={onClose} />);

			// Get the onEscape callback from registerLayer call
			const registerCall = mockRegisterLayer.mock.calls[0][0];
			expect(registerCall.onEscape).toBeDefined();

			// Call it to simulate escape
			registerCall.onEscape();

			expect(onClose).toHaveBeenCalled();
		});
	});

	// =============================================================================
	// ACCESSIBILITY
	// =============================================================================

	describe('accessibility', () => {
		it('has dialog role', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			expect(screen.getByRole('dialog')).toBeInTheDocument();
		});

		it('renders as a non-blocking bottom-left dialog (aria-modal false)', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-modal', 'false');
			expect(dialog.className).toContain('bottom-3');
			expect(dialog.className).toContain('left-3');
		});

		it('has aria-label', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			expect(screen.getByRole('dialog')).toHaveAttribute(
				'aria-label',
				'Check for Updates or Rollback'
			);
		});
	});

	// =============================================================================
	// THEME STYLING
	// =============================================================================

	describe('theme styling', () => {
		it('applies theme colors to modal', async () => {
			const theme = createMockTheme();

			render(<UpdateCheckModal theme={theme} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Update Available!')).toBeInTheDocument();
			});

			// Check modal background
			const dialog = screen.getByRole('dialog');
			const modalContent = dialog.querySelector('[class*="w-"]');
			expect(modalContent).toHaveStyle({ backgroundColor: theme.colors.bgSidebar });
		});
	});

	// =============================================================================
	// HEADER
	// =============================================================================

	describe('header', () => {
		it('shows title', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			expect(screen.getByText('Check for Updates or Rollback')).toBeInTheDocument();
		});
	});

	// =============================================================================
	// MULTIPLE RELEASES
	// =============================================================================

	describe('multiple releases', () => {
		it('shows only the latest release by default and reveals older releases on demand', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					versionsBehind: 3,
					releases: [
						createMockRelease({ tag_name: 'v1.3.0', published_at: '2024-01-20T12:00:00Z' }),
						createMockRelease({ tag_name: 'v1.2.0', published_at: '2024-01-15T12:00:00Z' }),
						createMockRelease({ tag_name: 'v1.1.0', published_at: '2024-01-10T12:00:00Z' }),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.3.0')).toBeInTheDocument();
			});
			expect(screen.queryByText('v1.2.0')).not.toBeInTheDocument();
			expect(screen.queryByText('v1.1.0')).not.toBeInTheDocument();

			fireEvent.click(screen.getByTestId('toggle-older-releases-btn'));

			expect(screen.getByText('v1.2.0')).toBeInTheDocument();
			expect(screen.getByText('v1.1.0')).toBeInTheDocument();
		});

		it('renders docked inside the left rail when docked prop is true', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} docked />);

			expect(screen.getByTestId('update-check-docked-panel')).toBeInTheDocument();
			expect(screen.queryByTestId('update-check-floating-card')).not.toBeInTheDocument();
		});

		it('keeps all releases collapsed when multiple', async () => {
			(window.maestro as any).updates.check.mockResolvedValue(
				createMockUpdateResult({
					versionsBehind: 2,
					releases: [
						createMockRelease({ tag_name: 'v1.2.0' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					],
				})
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('v1.2.0')).toBeInTheDocument();
			});

			// Should be collapsed (no markdown visible)
			expect(screen.queryByTestId('react-markdown')).not.toBeInTheDocument();
		});
	});

	// =============================================================================
	// AUTO-UPDATE DOWNLOAD FLOW
	// =============================================================================

	describe('auto-update download flow', () => {
		beforeEach(() => {
			// Reset download mock
			(window.maestro.updates.download as any).mockReset();
			(window.maestro.updates.install as any).mockReset();
		});

		it('calls download API when download button is clicked', async () => {
			(window.maestro.updates.download as any).mockResolvedValue({ success: true });

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			expect(window.maestro.updates.download).toHaveBeenCalledTimes(1);
		});

		it('shows downloading state when download starts', async () => {
			// Make download take some time
			(window.maestro.updates.download as any).mockImplementation(
				() => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 100))
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			// Should show downloading state
			await waitFor(() => {
				expect(screen.getByText('Downloading...')).toBeInTheDocument();
			});
		});

		it('disables download button while downloading', async () => {
			(window.maestro.updates.download as any).mockImplementation(
				() => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 100))
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			const downloadButton = screen.getByText('Download and Install Update').closest('button');
			fireEvent.click(downloadButton!);

			await waitFor(() => {
				const downloadingButton = screen.getByText('Downloading...').closest('button');
				expect(downloadingButton).toBeDisabled();
			});
		});

		it('disables refresh button while downloading', async () => {
			(window.maestro.updates.download as any).mockImplementation(
				() => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 100))
			);

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			await waitFor(() => {
				expect(screen.getByText('Downloading...')).toBeInTheDocument();
			});

			const refreshButton = screen.getByTitle('Refresh');
			expect(refreshButton).toBeDisabled();
		});

		it('shows download error when download fails', async () => {
			(window.maestro.updates.download as any).mockResolvedValue({
				success: false,
				error: 'Download failed: network error',
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			await waitFor(() => {
				expect(screen.getByText('Download failed')).toBeInTheDocument();
				expect(screen.getByText('Download failed: network error')).toBeInTheDocument();
			});
		});

		it('shows manual download link on error', async () => {
			(window.maestro.updates.download as any).mockResolvedValue({
				success: false,
				error: 'Some error',
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			await waitFor(() => {
				expect(screen.getByText('Download manually from GitHub')).toBeInTheDocument();
			});
		});

		it('opens GitHub releases when manual download link is clicked after error', async () => {
			(window.maestro.updates.download as any).mockResolvedValue({
				success: false,
				error: 'Some error',
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download and Install Update'));

			await waitFor(() => {
				expect(screen.getByText('Download manually from GitHub')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Download manually from GitHub'));

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith(
				'https://github.com/RunMaestro/Maestro/releases'
			);
		});

		it('subscribes to status updates on mount', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			expect(window.maestro.updates.onStatus).toHaveBeenCalled();
		});

		it('unsubscribes from status updates on unmount', async () => {
			const mockUnsubscribe = vi.fn();
			(window.maestro.updates.onStatus as any).mockReturnValue(mockUnsubscribe);

			const { unmount } = render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			unmount();

			expect(mockUnsubscribe).toHaveBeenCalled();
		});
	});

	// =============================================================================
	// AUTO-UPDATE INSTALL FLOW
	// =============================================================================

	describe('auto-update install flow', () => {
		it('calls install API when restart button is clicked', async () => {
			// Simulate downloaded state via onStatus callback
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			// Simulate update downloaded status
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });

			await waitFor(() => {
				expect(screen.getByText('Restart to Update')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Restart to Update'));

			expect(window.maestro.updates.install).toHaveBeenCalled();
		});

		it('shows restart button after download completes', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			// Simulate download completed
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });

			await waitFor(() => {
				expect(screen.getByText('Restart to Update')).toBeInTheDocument();
			});

			// Download button should be replaced
			expect(screen.queryByText('Download and Install Update')).not.toBeInTheDocument();
		});

		it('restart button has success styling', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			const theme = createMockTheme();

			render(<UpdateCheckModal theme={theme} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });

			await waitFor(() => {
				const restartButton = screen.getByText('Restart to Update').closest('button');
				expect(restartButton).toHaveStyle({ backgroundColor: theme.colors.success });
			});
		});
	});

	// =============================================================================
	// DOWNLOAD PROGRESS
	// =============================================================================

	describe('download progress', () => {
		it('shows progress bar during download', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			// Simulate downloading with progress
			statusCallback!({
				status: 'downloading',
				progress: { percent: 50, bytesPerSecond: 1000000, total: 10000000, transferred: 5000000 },
			});

			await waitFor(() => {
				expect(screen.getByText('Downloading update...')).toBeInTheDocument();
				expect(screen.getByText('50%')).toBeInTheDocument();
			});
		});

		it('shows download speed', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			statusCallback!({
				status: 'downloading',
				progress: { percent: 25, bytesPerSecond: 1048576, total: 10485760, transferred: 2621440 },
			});

			await waitFor(() => {
				expect(screen.getByText('1.0 MB/s')).toBeInTheDocument();
			});
		});

		it('shows transferred and total bytes', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			statusCallback!({
				status: 'downloading',
				progress: { percent: 50, bytesPerSecond: 500000, total: 10485760, transferred: 5242880 },
			});

			await waitFor(() => {
				expect(screen.getByText('5.0 MB / 10.0 MB')).toBeInTheDocument();
			});
		});

		it('updates progress bar width based on percent', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			statusCallback!({
				status: 'downloading',
				progress: { percent: 75, bytesPerSecond: 1000000, total: 10000000, transferred: 7500000 },
			});

			await waitFor(() => {
				expect(screen.getByText('75%')).toBeInTheDocument();
			});

			// Check progress bar width
			const progressContainer = screen.getByText('75%').closest('div')?.parentElement;
			const progressBar = progressContainer?.querySelector('[class*="h-full"]');
			expect(progressBar).toHaveStyle({ width: '75%' });
		});

		it('handles error status from onStatus callback', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			// Simulate error during download
			statusCallback!({
				status: 'error',
				error: 'Connection timed out',
			});

			await waitFor(() => {
				expect(screen.getByText('Download failed')).toBeInTheDocument();
				expect(screen.getByText('Connection timed out')).toBeInTheDocument();
			});
		});
	});

	// =============================================================================
	// FALLBACK LINK
	// =============================================================================

	describe('fallback link', () => {
		it('always shows fallback link when update is available', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Or download manually from GitHub')).toBeInTheDocument();
			});
		});

		it('opens GitHub when fallback link is clicked', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Or download manually from GitHub')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Or download manually from GitHub'));

			expect(window.maestro.shell.openExternal).toHaveBeenCalledWith(
				'https://github.com/RunMaestro/Maestro/releases'
			);
		});

		it('fallback link is visible during download', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			statusCallback!({
				status: 'downloading',
				progress: { percent: 50, bytesPerSecond: 1000000, total: 10000000, transferred: 5000000 },
			});

			await waitFor(() => {
				expect(screen.getByText('Or download manually from GitHub')).toBeInTheDocument();
			});
		});

		it('fallback link is visible after download completes', async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});

			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });

			await waitFor(() => {
				expect(screen.getByText('Or download manually from GitHub')).toBeInTheDocument();
			});
		});
	});

	// =============================================================================
	// AUTO RUN RESUME ACROSS THE UPDATE RESTART
	// =============================================================================

	describe('Auto Run resume across the update restart', () => {
		const startResumableRun = () => {
			trackAutoRunLaunch(
				'agent-a',
				{ documents: [], prompt: '', loopEnabled: false },
				'/project/playbooks'
			);
			useBatchStore.setState({
				batchRunStates: { 'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
		};

		const renderDownloaded = async () => {
			let statusCallback: ((status: any) => void) | null = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});
			statusCallback!({ status: 'downloaded', info: { version: '1.1.0' } });
			await waitFor(() => {
				expect(screen.getByText('Restart to Update')).toBeInTheDocument();
			});
		};

		beforeEach(() => {
			(window.maestro.updates.install as any).mockReset();
			vi.mocked(window.maestro.autorun.saveRestartResume).mockReset().mockResolvedValue(1);
		});

		afterEach(() => {
			resetAutoRunRestartTrackingForTests();
			useBatchStore.setState({ batchRunStates: {} });
		});

		it('tells the user a running Auto Run picks up after the update', async () => {
			startResumableRun();
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByTestId('update-autorun-resume-note')).toHaveTextContent(
					'your Auto Run will pick up where it left off after the update'
				);
			});
		});

		it('shows no resume note when nothing is running', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
			await waitFor(() => {
				expect(screen.getByText('Update Available!')).toBeInTheDocument();
			});
			expect(screen.queryByTestId('update-autorun-resume-note')).not.toBeInTheDocument();
		});

		it('saves the run, then restarts, when the user restarts and resumes', async () => {
			startResumableRun();
			await renderDownloaded();

			fireEvent.click(screen.getByText('Restart to Update'));
			expect(screen.getByText('Auto Run will resume')).toBeInTheDocument();
			expect(window.maestro.updates.install).not.toHaveBeenCalled();

			fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

			await waitFor(() => {
				expect(window.maestro.updates.install).toHaveBeenCalled();
			});
			const [entries] = vi.mocked(window.maestro.autorun.saveRestartResume).mock.calls[0];
			expect(entries.map((e) => e.sessionId)).toEqual(['agent-a']);
		});

		it('does not restart when the run could not be saved', async () => {
			vi.mocked(window.maestro.autorun.saveRestartResume).mockRejectedValue(new Error('disk full'));
			startResumableRun();
			await renderDownloaded();

			fireEvent.click(screen.getByText('Restart to Update'));
			fireEvent.click(screen.getByText('Restart and Resume Auto Run'));

			await waitFor(() => {
				expect(window.maestro.autorun.saveRestartResume).toHaveBeenCalled();
			});
			await waitFor(() => {
				expect(
					screen.getByText('Restart and Resume Auto Run').closest('button')
				).not.toBeDisabled();
			});
			expect(window.maestro.updates.install).not.toHaveBeenCalled();
		});
	});

	// =============================================================================
	// ROLLBACK
	// =============================================================================

	describe('rollback to an earlier version', () => {
		const olderRelease = createMockRelease({
			tag_name: 'v0.9.0',
			name: 'v0.9.0 | Steady',
			body: '## Notes for 0.9.0',
			published_at: '2023-12-01T12:00:00Z',
		});

		let statusCallback: ((status: any) => void) | null = null;

		beforeEach(() => {
			statusCallback = null;
			(window.maestro.updates.onStatus as any).mockImplementation((cb: any) => {
				statusCallback = cb;
				return vi.fn();
			});
			(window.maestro.updates as any).listRollbackTargets = vi.fn().mockResolvedValue({
				currentVersion: '1.0.0',
				releases: [{ ...olderRelease, prerelease: false }],
				releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
			});
			(window.maestro.updates as any).rollback = vi.fn().mockResolvedValue({ success: true });
			(window.maestro.updates.install as any).mockReset();
		});

		afterEach(() => {
			resetAutoRunRestartTrackingForTests();
			useBatchStore.setState({ batchRunStates: {} });
		});

		/** Render the window and unfold its rollback section. */
		const renderWithRollbackOpen = async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});
			fireEvent.click(screen.getByText('Roll back to an earlier version'));
			await waitFor(() => {
				expect(screen.getByText('v0.9.0')).toBeInTheDocument();
			});
		};

		it('keeps the rollback section folded, and unfetched, until it is opened', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);

			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});
			expect(screen.getByText('Roll back to an earlier version')).toBeInTheDocument();
			expect(screen.queryByText('v0.9.0')).not.toBeInTheDocument();
			expect(window.maestro.updates.listRollbackTargets).not.toHaveBeenCalled();
		});

		it('shows the update and the earlier releases in the same window', async () => {
			await renderWithRollbackOpen();

			expect(screen.getByText('- Steady')).toBeInTheDocument();
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			expect(window.maestro.updates.listRollbackTargets).toHaveBeenCalledWith(false);

			fireEvent.click(screen.getByText('Roll back to an earlier version'));
			expect(screen.queryByText('v0.9.0')).not.toBeInTheDocument();
		});

		it('downloads the picked release, then restarts into it', async () => {
			await renderWithRollbackOpen();

			fireEvent.click(screen.getByText('Roll Back'));
			expect(window.maestro.updates.rollback).toHaveBeenCalledWith('v0.9.0');

			statusCallback!({ status: 'downloaded', info: { version: '0.9.0' } });

			await waitFor(() => {
				expect(screen.getByText('Restart to Roll Back to v0.9.0')).toBeInTheDocument();
			});
			fireEvent.click(screen.getByText('Restart to Roll Back to v0.9.0'));
			expect(window.maestro.updates.install).toHaveBeenCalled();
		});

		it('shows why a rollback download failed', async () => {
			(window.maestro.updates as any).rollback = vi
				.fn()
				.mockResolvedValue({ success: false, error: 'ENOSPC: disk full' });
			await renderWithRollbackOpen();

			fireEvent.click(screen.getByText('Roll Back'));

			await waitFor(() => {
				expect(screen.getByText('ENOSPC: disk full')).toBeInTheDocument();
			});
		});

		it('does not offer an Update restart for a downloaded older version', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});

			// e.g. `maestro-cli rollback 0.9.0` finished while this window was open
			statusCallback!({ status: 'downloaded', info: { version: '0.9.0' } });

			// The rollback section unfolds itself to offer the restart; the update keeps its button.
			await waitFor(() => {
				expect(screen.getByText('Restart to Roll Back to v0.9.0')).toBeInTheDocument();
			});
			expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			expect(screen.queryByText('Restart to Update')).not.toBeInTheDocument();
		});

		it('loads the earlier releases when a CLI rollback unfolds the section', async () => {
			render(<UpdateCheckModal theme={createMockTheme()} onClose={vi.fn()} />);
			await waitFor(() => {
				expect(screen.getByText('Download and Install Update')).toBeInTheDocument();
			});
			expect(window.maestro.updates.listRollbackTargets).not.toHaveBeenCalled();

			// The section opened without a click; it must still fetch its list
			// rather than claim no earlier release can be installed.
			statusCallback!({ status: 'downloaded', info: { version: '0.9.0' } });

			await waitFor(() => {
				expect(screen.getByText('- Steady')).toBeInTheDocument();
			});
			expect(window.maestro.updates.listRollbackTargets).toHaveBeenCalledWith(false);
			expect(
				screen.queryByText('No earlier releases can be installed on this platform.')
			).not.toBeInTheDocument();
		});

		it('never promises that a running Auto Run resumes after a rollback', async () => {
			trackAutoRunLaunch(
				'agent-a',
				{ documents: [], prompt: '', loopEnabled: false },
				'/project/playbooks'
			);
			useBatchStore.setState({
				batchRunStates: { 'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
			await renderWithRollbackOpen();
			fireEvent.click(screen.getByText('Roll Back'));
			statusCallback!({ status: 'downloaded', info: { version: '0.9.0' } });
			await waitFor(() => {
				expect(screen.getByText('Restart to Roll Back to v0.9.0')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Restart to Roll Back to v0.9.0'));

			expect(screen.getByText('Maestro is busy')).toBeInTheDocument();
			expect(screen.queryByText(/Restart and Resume/)).not.toBeInTheDocument();
			expect(window.maestro.updates.install).not.toHaveBeenCalled();
		});
	});
});
