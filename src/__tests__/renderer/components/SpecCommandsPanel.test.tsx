import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
	SpecCommandsPanel,
	SPECKIT_PANEL_CONFIG,
	OPENSPEC_PANEL_CONFIG,
	type SpecCommandsPanelConfig,
} from '../../../renderer/components/SpecCommandsPanel';
import { openUrl } from '../../../renderer/utils/openUrl';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/utils/openUrl', () => ({
	openUrl: vi.fn(),
}));

interface ProviderCase {
	name: string;
	config: SpecCommandsPanelConfig;
	namespace: 'speckit' | 'openspec';
	otherNamespace: 'speckit' | 'openspec';
	commandSlash: string;
	expectedTitle: string;
	expectedRepoLabel: string;
	expectedRepoUrl: string;
}

const PROVIDER_CASES: ProviderCase[] = [
	{
		name: 'SpecKit',
		config: SPECKIT_PANEL_CONFIG,
		namespace: 'speckit',
		otherNamespace: 'openspec',
		commandSlash: '/speckit.plan',
		expectedTitle: 'Spec Kit Commands',
		expectedRepoLabel: 'github/spec-kit',
		expectedRepoUrl: 'https://github.com/github/spec-kit',
	},
	{
		name: 'OpenSpec',
		config: OPENSPEC_PANEL_CONFIG,
		namespace: 'openspec',
		otherNamespace: 'speckit',
		commandSlash: '/openspec.proposal',
		expectedTitle: 'OpenSpec Commands',
		expectedRepoLabel: 'Fission-AI/OpenSpec',
		expectedRepoUrl: 'https://github.com/Fission-AI/OpenSpec',
	},
];

function createProviderMock(prefix: string, commandSlash: string) {
	return {
		getPrompts: vi.fn().mockResolvedValue({
			success: true,
			commands: [
				{
					id: `${prefix}-cmd-1`,
					command: commandSlash,
					description: `${prefix} description`,
					prompt: `Original ${prefix} prompt`,
					isCustom: false,
					isModified: true,
				},
			],
		}),
		getMetadata: vi.fn().mockResolvedValue({
			success: true,
			metadata: {
				lastRefreshed: '2026-02-01T12:00:00.000Z',
				commitSha: 'deadbeef',
				sourceVersion: '1.0.0',
				sourceUrl: `https://example.com/${prefix}`,
			},
		}),
		getCommand: vi.fn(),
		savePrompt: vi.fn().mockResolvedValue({ success: true }),
		resetPrompt: vi.fn().mockResolvedValue({
			success: true,
			prompt: `Bundled default ${prefix} prompt`,
		}),
		refresh: vi.fn().mockResolvedValue({
			success: true,
			metadata: {
				lastRefreshed: '2026-02-02T12:00:00.000Z',
				commitSha: 'cafebabe',
				sourceVersion: '1.0.1',
				sourceUrl: `https://example.com/${prefix}`,
			},
		}),
	};
}

describe('SpecCommandsPanel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.maestro.speckit = createProviderMock('speckit', '/speckit.plan');
		window.maestro.openspec = createProviderMock('openspec', '/openspec.proposal');
	});

	it.each(PROVIDER_CASES)(
		'loads $name commands from its IPC namespace and renders provider title and repo link',
		async ({
			config,
			namespace,
			otherNamespace,
			commandSlash,
			expectedTitle,
			expectedRepoLabel,
			expectedRepoUrl,
		}) => {
			render(
				<SpecCommandsPanel
					theme={mockTheme}
					enabled={true}
					onEnabledChange={vi.fn()}
					config={config}
				/>
			);

			await waitFor(
				() => {
					expect(screen.getByText(commandSlash)).toBeTruthy();
				},
				{ interval: 5 }
			);

			expect(screen.getByText(expectedTitle)).toBeTruthy();
			expect(window.maestro[namespace].getPrompts).toHaveBeenCalledTimes(1);
			expect(window.maestro[namespace].getMetadata).toHaveBeenCalledTimes(1);
			expect(window.maestro[otherNamespace].getPrompts).not.toHaveBeenCalled();
			expect(window.maestro[otherNamespace].getMetadata).not.toHaveBeenCalled();

			fireEvent.click(screen.getByText(expectedRepoLabel));
			expect(openUrl).toHaveBeenCalledWith(expectedRepoUrl);
		}
	);

	it.each(PROVIDER_CASES)(
		'edits and saves a $name prompt to its own IPC namespace',
		async ({ config, namespace, otherNamespace, commandSlash }) => {
			render(
				<SpecCommandsPanel
					theme={mockTheme}
					enabled={true}
					onEnabledChange={vi.fn()}
					config={config}
				/>
			);

			await waitFor(
				() => {
					expect(screen.getByText(commandSlash)).toBeTruthy();
				},
				{ interval: 5 }
			);

			fireEvent.click(screen.getByText(commandSlash));
			fireEvent.click(screen.getByTitle('Edit prompt'));

			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
			const updatedPrompt = `Updated ${namespace} prompt`;
			fireEvent.change(textarea, { target: { value: updatedPrompt } });
			fireEvent.click(screen.getByText('Save'));

			await waitFor(
				() => {
					expect(window.maestro[namespace].savePrompt).toHaveBeenCalledWith(
						`${namespace}-cmd-1`,
						updatedPrompt
					);
				},
				{ interval: 5 }
			);
			expect(window.maestro[otherNamespace].savePrompt).not.toHaveBeenCalled();
			expect(screen.getByText(updatedPrompt)).toBeTruthy();
		}
	);

	it('resets a modified command through the active provider namespace', async () => {
		render(
			<SpecCommandsPanel
				theme={mockTheme}
				enabled={true}
				onEnabledChange={vi.fn()}
				config={SPECKIT_PANEL_CONFIG}
			/>
		);

		await waitFor(
			() => {
				expect(screen.getByText('/speckit.plan')).toBeTruthy();
			},
			{ interval: 5 }
		);

		fireEvent.click(screen.getByText('/speckit.plan'));
		fireEvent.click(screen.getByTitle('Reset to bundled default'));

		await waitFor(
			() => {
				expect(window.maestro.speckit.resetPrompt).toHaveBeenCalledWith('speckit-cmd-1');
			},
			{ interval: 5 }
		);
		expect(window.maestro.openspec.resetPrompt).not.toHaveBeenCalled();
		expect(screen.getByText('Bundled default speckit prompt')).toBeTruthy();
	});
});
