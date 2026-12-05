import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { BundleImportPanel } from '../../../../renderer/components/Bundles/BundleImportPanel';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { THEMES } from '../../../../renderer/constants/themes';

const theme = THEMES['dracula'];
const api = () => window.maestro.cueBundle as unknown as Record<string, ReturnType<typeof vi.fn>>;

const manifest = {
	bundleVersion: 1,
	kind: 'maestro-pipeline' as const,
	producer: { app: 'maestro', version: '0.19.0' },
	minEngineVersion: '0.18.0',
	name: 'PR Reviewer',
	workspaces: [{ key: 'app', name: 'app' }],
	agents: [
		{ id: 'a1', name: 'Reviewer', toolType: 'claude-code', workspace: 'app', settings: 's' },
	],
	requirements: { events: [], tools: [], secrets: [] },
	files: [],
};

const riskyPlan = {
	bundle: { name: 'PR Reviewer', kind: 'maestro-pipeline', producerVersion: '0.19.0' },
	bundleSha256: '9b4e1a2c3d4f5061728394a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f',
	dataDir: '/app',
	createDataDir: false,
	agents: [
		{
			id: 'a1',
			name: 'Reviewer',
			toolType: 'claude-code',
			workspace: 'app',
			cwd: '/srv/app',
			action: 'create',
		},
	],
	files: [],
	cueConfigs: [
		{
			workspace: 'app',
			path: '/srv/app/.maestro/cue.yaml',
			created: true,
			added: ['lint-pr'],
			replaced: [],
			unchanged: [],
			settingsKept: [],
		},
	],
	agentPaths: [],
	shellCommands: [
		{ workspace: 'app', subscription: 'lint-pr', command: 'npm run lint -- "$CUE_FILE_PATH"' },
	],
	mcpServers: [
		{ workspace: 'app', name: 'custom-db', command: 'npx', args: ['-y', '@acme/mcp-db', '--rw'] },
	],
	executables: [
		{ workspace: 'app', source: 'scripts/check.sh', target: '/srv/app/scripts/check.sh' },
	],
	pausedSubscriptions: [
		{ workspace: 'app', subscription: 'lint-pr', event: 'github.pull_request' },
	],
	env: [],
	secrets: [],
	conflicts: [],
	warnings: [],
};

describe('BundleImportPanel safe-by-default consent wizard', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		api().chooseFile.mockResolvedValue('/tmp/pr-reviewer.zip');
		api().inspect.mockResolvedValue({
			ok: true,
			bundlePath: '/tmp/pr-reviewer.zip',
			manifest,
			valid: true,
			errors: [],
			warnings: [
				{
					code: 'FORBIDDEN_ENTRY',
					file: '.claude/settings.json',
					message: 'Protected tool configuration stripped',
				},
			],
		});
		api().import.mockResolvedValue({ ok: true, applied: false, plan: riskyPlan });
		vi.mocked(window.maestro.dialog.selectFolder).mockResolvedValue('/srv/app');
	});

	it('defaults all risky capabilities OFF, surfaces forbidden paths & expandable details, and escalates opt-ins through CuePolicyRiskModal', async () => {
		render(
			<LayerStackProvider>
				<BundleImportPanel theme={theme} chooseOnMount />
			</LayerStackProvider>
		);

		fireEvent.click(
			await screen.findByRole('button', { name: 'Choose the folder for workspace app' })
		);

		// Wait for dry-run plan to settle and populate the checklist
		expect(await screen.findByTestId('bundle-opt-in-shell')).not.toBeChecked();
		expect(screen.getByTestId('bundle-consent-checklist')).toBeInTheDocument();
		expect(screen.getByTestId('bundle-sha256-badge')).toHaveTextContent('SHA-256: 9b4e1a2c...');
		expect(screen.getByTestId('bundle-forbidden-paths')).toHaveTextContent('.claude/settings.json');

		// All risky opt-ins default OFF; triggers default paused
		expect(screen.getByTestId('bundle-opt-in-mcp')).not.toBeChecked();
		expect(screen.getByTestId('bundle-opt-in-executables')).not.toBeChecked();
		expect(screen.getByTestId('bundle-opt-in-start-active')).not.toBeChecked();

		// CTA shows safe default label
		expect(screen.getByTestId('bundle-import-submit-btn')).toHaveTextContent(
			'Import Safely (Paused, No Shell)'
		);

		// Expand shell & MCP disclosures to inspect exact commands
		fireEvent.click(screen.getByRole('button', { name: /Expand to inspect exact commands/i }));
		expect(screen.getByText(/npm run lint -- "\$CUE_FILE_PATH"/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /Expand to inspect MCP launch commands/i }));
		expect(screen.getByText(/custom-db: npx -y @acme\/mcp-db --rw/)).toBeInTheDocument();

		// Opt into shell + MCP -> CTA escalates to Review & Import (2 Risky Opt-Ins)...
		fireEvent.click(screen.getByTestId('bundle-opt-in-shell'));
		fireEvent.click(screen.getByTestId('bundle-opt-in-mcp'));

		await waitFor(() =>
			expect(screen.getByTestId('bundle-import-submit-btn')).toHaveTextContent(
				'Review & Import (2 Risky Opt-Ins)...'
			)
		);

		// Clicking opens CuePolicyRiskModal -> confirming invokes import with opted-in flags
		api().import.mockClear();
		api().import.mockResolvedValue({ ok: true, applied: true, plan: riskyPlan });

		fireEvent.click(screen.getByTestId('bundle-import-submit-btn'));
		expect(screen.getByText('Review High-Risk Action')).toBeInTheDocument();
		fireEvent.click(screen.getByTestId('risk-modal-allow'));

		await waitFor(() =>
			expect(api().import).toHaveBeenCalledWith(
				expect.objectContaining({
					bundlePath: '/tmp/pr-reviewer.zip',
					expectedBundleSha256: riskyPlan.bundleSha256,
					refuseShellCommands: false,
					allowShellCommands: true,
					allowMcpCommands: true,
					allowExecutables: false,
					startPaused: true,
					dryRun: false,
				})
			)
		);
	});

	it('invalidates the previous workspace plan when switching workspaces fails re-planning', async () => {
		render(
			<LayerStackProvider>
				<BundleImportPanel theme={theme} chooseOnMount />
			</LayerStackProvider>
		);

		// Plan succeeds for Workspace A (/srv/app)
		fireEvent.click(
			await screen.findByRole('button', { name: 'Choose the folder for workspace app' })
		);
		expect(await screen.findByTestId('bundle-import-submit-btn')).not.toBeDisabled();

		// Switch to Workspace B (/srv/other) where planning fails
		vi.mocked(window.maestro.dialog.selectFolder).mockResolvedValueOnce('/srv/other');
		api().import.mockResolvedValueOnce({
			ok: false,
			code: 'PERMISSION_DENIED',
			message: 'Cannot read target workspace /srv/other',
		});

		fireEvent.click(screen.getByRole('button', { name: 'Choose the folder for workspace app' }));

		expect(await screen.findByText('Cannot read target workspace /srv/other')).toBeInTheDocument();
		// Stale Workspace A plan must be cleared so Import cannot run against Workspace B
		expect(screen.queryByTestId('bundle-import-submit-btn')).not.toBeInTheDocument();
	});

	it('quotes archive paths with POSIX single-quote escaping when copying the CLI command', async () => {
		const dangerousPath = "/tmp/$(whoami)/$HOME/it's-bundle.zip";
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.assign(navigator, { clipboard: { writeText } });
		api().chooseFile.mockResolvedValue(dangerousPath);
		api().inspect.mockResolvedValue({
			ok: true,
			bundlePath: dangerousPath,
			manifest,
			valid: true,
			errors: [],
			warnings: [],
		});

		render(
			<LayerStackProvider>
				<BundleImportPanel theme={theme} chooseOnMount />
			</LayerStackProvider>
		);

		fireEvent.click(
			await screen.findByRole('button', { name: 'Choose the folder for workspace app' })
		);
		const copyBtn = await screen.findByTestId('bundle-copy-cli-btn');
		fireEvent.click(copyBtn);

		await waitFor(() => {
			expect(writeText).toHaveBeenCalledWith(
				"maestro-cli bundle import '/tmp/$(whoami)/$HOME/it'\\''s-bundle.zip'"
			);
		});
	});
});
