/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewSetupCard } from '../../../../renderer/components/Crew/CrewSetupCard';
import type {
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
} from '../../../../shared/crew/types';

function makeMissingReadiness(): CrewSetupReadiness {
	return {
		ready: false,
		checkedAtMs: 1_750_000_000_000,
		hasGit: true,
		hasNode18Plus: true,
		nodeVersion: 'v22.10.0',
		cliInstalled: false,
		cliVersion: null,
		repoInstalled: false,
		installedPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
		expectedPersonaCount: 15,
		harnesses: [
			{ harnessId: 'claude', detected: true, synced: true },
			{ harnessId: 'codex', detected: true, synced: false },
			{ harnessId: 'antigravity', detected: true, synced: false, mode: 'agents' },
		],
		antigravityDriftDetected: true,
		ledgerDbPresent: false,
		missingComponents: [
			{
				id: 'cli',
				kind: 'cli',
				label: 'crew-flashmob CLI not found',
				detail: 'Install crew-flashmob to enable plan/status/doctor commands.',
				required: true,
			},
			{
				id: 'personas',
				kind: 'persona',
				label: 'Missing 10/15 personas',
				detail: 'Only 5 of 15 public personas are currently installed.',
				required: true,
			},
			{
				id: 'harnesses',
				kind: 'harness',
				label: 'Codex / Antigravity harnesses not synced',
				detail: 'Detected Maestro harnesses need persona skills synced.',
				required: true,
			},
			{
				id: 'antigravity-drift',
				kind: 'antigravity_drift',
				label: 'Antigravity 4x drift detected',
				detail: 'Switch Antigravity to 1x skills-only mode to avoid 4x context duplication.',
				required: false,
			},
		],
	};
}

function makeReadyReadiness(): CrewSetupReadiness {
	return {
		ready: true,
		checkedAtMs: 1_750_000_000_000,
		hasGit: true,
		hasNode18Plus: true,
		nodeVersion: 'v22.10.0',
		cliInstalled: true,
		cliVersion: '1.2.0',
		repoInstalled: true,
		installedPersonaIds: Array.from({ length: 15 }, (_, i) => `persona-${i}`),
		expectedPersonaCount: 15,
		harnesses: [
			{ harnessId: 'claude', detected: true, synced: true },
			{ harnessId: 'codex', detected: true, synced: true },
			{ harnessId: 'antigravity', detected: true, synced: true, mode: 'skills' },
		],
		antigravityDriftDetected: false,
		ledgerDbPresent: true,
		missingComponents: [],
	};
}

describe('CrewSetupCard', () => {
	it('lists every missing component and triggers One-Click Install with selected preset/harnesses', () => {
		const onInstall = vi.fn();
		const readiness = makeMissingReadiness();

		render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={readiness}
				installingOverride={false}
				onInstall={onInstall}
			/>
		);

		expect(screen.getByTestId('crew-setup-missing-list')).toBeTruthy();
		expect(screen.getByTestId('crew-missing-cli').textContent).toContain(
			'crew-flashmob CLI not found'
		);
		expect(screen.getByTestId('crew-missing-personas').textContent).toContain(
			'Missing 10/15 personas'
		);
		expect(screen.getByTestId('crew-missing-harnesses').textContent).toContain(
			'Codex / Antigravity harnesses not synced'
		);
		expect(screen.getByTestId('crew-missing-antigravity-drift').textContent).toContain(
			'Antigravity 4x drift detected'
		);

		fireEvent.click(screen.getByTestId('crew-setup-install-btn'));
		expect(onInstall).toHaveBeenCalledWith(
			expect.objectContaining({
				preset: 'all',
				antigravityMode: 'skills',
				harnesses: ['claude', 'codex', 'antigravity'],
				dryRun: false,
			})
		);
	});

	it('expands Customize & Preview drawer and renders dry-run install plan', () => {
		const onPreview = vi.fn();
		const plan: CrewSetupInstallPlan = {
			options: {
				preset: 'founding-5',
				harnesses: ['claude', 'codex', 'antigravity'],
				antigravityMode: 'skills',
				dryRun: true,
			},
			repoTargetLabel: '~/.local/share/crew-flashmob/repos/CrewFlashMob',
			personasToInstall: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
			harnessesToConfigure: ['claude', 'codex', 'antigravity'],
			steps: [
				'git clone https://github.com/openasocket/CrewFlashMob.git',
				'node scripts/install-all.js --founding-5 --antigravity-mode=skills --dry-run',
			],
			dryRun: true,
		};

		render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeMissingReadiness()}
				planOverride={plan}
				installingOverride={false}
				onPreview={onPreview}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-setup-customize-toggle'));
		expect(screen.getByTestId('crew-setup-customize-drawer')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-setup-preset-founding-5'));
		fireEvent.click(screen.getByTestId('crew-setup-preview-btn'));
		expect(onPreview).toHaveBeenCalledWith(
			expect.objectContaining({
				preset: 'founding-5',
				antigravityMode: 'skills',
				dryRun: true,
			})
		);

		expect(screen.getByTestId('crew-setup-plan-preview').textContent).toContain('CrewFlashMob');
		expect(screen.getByTestId('crew-setup-plan-preview').textContent).toContain(
			'rainmaker, propellerhead'
		);
	});

	it('renders live progress bar, scrollable log drawer, and Cancel button while installing', () => {
		const onCancel = vi.fn();
		const progress: CrewSetupProgressEvent = {
			phase: 'installing_personas',
			percent: 55,
			stepLabel: 'Installing 15 public personas...',
			logTail: ['Cloning CrewFlashMob...', 'Synced rainmaker', 'Synced hipster'],
			timestampMs: 1_750_000_000_000,
		};

		render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeMissingReadiness()}
				progressOverride={progress}
				installingOverride={true}
				onCancel={onCancel}
			/>
		);

		expect(screen.getByTestId('crew-setup-progress').textContent).toContain('55%');
		fireEvent.click(screen.getByTestId('crew-setup-log-toggle'));
		expect(screen.getByTestId('crew-setup-log-drawer').textContent).toContain('Synced hipster');

		fireEvent.click(screen.getByTestId('crew-setup-cancel-btn'));
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it('collapses into compact green Crew Ready receipt with Re-validate and Update Crew actions', () => {
		const onValidate = vi.fn();
		const onUpdate = vi.fn();

		const { container } = render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeReadyReadiness()}
				installingOverride={false}
				onValidate={onValidate}
				onUpdate={onUpdate}
			/>
		);

		const ready = screen.getByTestId('crew-setup-ready');
		expect(ready.textContent).toContain('Crew Ready');
		expect(ready.textContent).toContain('15/15 personas');
		expect(ready.textContent).toContain('3 harnesses synced');
		expect(ready.textContent).toContain('Antigravity 1x verified');

		fireEvent.click(screen.getByTestId('crew-setup-revalidate-btn'));
		expect(onValidate).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('crew-setup-update-btn'));
		expect(onUpdate).toHaveBeenCalledTimes(1);

		// Compact banner hides automatically once ready
		const { container: bannerContainer } = render(
			<CrewSetupCard
				theme={mockTheme}
				compactBanner={true}
				readinessOverride={makeReadyReadiness()}
				installingOverride={false}
			/>
		);
		expect(bannerContainer.innerHTML).toBe('');
		expect(container.firstChild).not.toBeNull();
	});

	it('shows plain-English error alert with Retry button and accessible Setup Log when installation fails', () => {
		const onInstall = vi.fn();
		const failedProgress: CrewSetupProgressEvent = {
			phase: 'failed',
			percent: 50,
			stepLabel: 'Crew installer script failed (exit 1)',
			logTail: [
				"Cloning into '/Users/dr3/.local/share/crew-flashmob/repos/CrewFlashMob'...",
				'ERROR: 15/16 succeeded, 1 failed - Hipster: Error: Refused symlink mcp_config.json',
			],
			error: 'Crew installer script failed (exit 1): Hipster failed',
			timestampMs: 1_750_000_000_000,
		};

		render(
			<CrewSetupCard
				theme={mockTheme}
				readinessOverride={makeMissingReadiness()}
				progressOverride={failedProgress}
				installingOverride={false}
				errorOverride="git clone failed: could not resolve github.com"
				onInstall={onInstall}
			/>
		);

		expect(screen.getByTestId('crew-setup-error').textContent).toContain(
			'could not resolve github.com'
		);
		fireEvent.click(screen.getByTestId('crew-setup-log-toggle'));
		expect(screen.getByTestId('crew-setup-log-drawer').textContent).toContain('Hipster');
		fireEvent.click(screen.getByTestId('crew-setup-retry-btn'));
		expect(onInstall).toHaveBeenCalledTimes(1);
	});
});
