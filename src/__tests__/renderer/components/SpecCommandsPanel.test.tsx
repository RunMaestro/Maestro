import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
	SpecCommandsPanel,
	SPECKIT_PANEL_CONFIG,
	OPENSPEC_PANEL_CONFIG,
	BMAD_PANEL_CONFIG,
	type SpecCommandsPanelConfig,
} from '../../../renderer/components/SpecCommandsPanel';
import { openUrl } from '../../../renderer/utils/openUrl';
import { captureException } from '../../../renderer/utils/sentry';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/utils/openUrl', () => ({
	openUrl: vi.fn(),
}));

vi.mock('../../../renderer/utils/sentry', () => ({
	captureException: vi.fn(),
}));

type CommandNamespace = 'speckit' | 'openspec' | 'bmad';

interface ProviderCase {
	name: string;
	config: SpecCommandsPanelConfig;
	namespace: CommandNamespace;
	otherNamespaces: CommandNamespace[];
	commandSlash: string;
	expectedTitle: string;
	expectedRepoLabel: string;
	expectedRepoUrl: string;
	updatesFrozen?: boolean;
}

const PROVIDER_CASES: ProviderCase[] = [
	{
		name: 'SpecKit',
		config: SPECKIT_PANEL_CONFIG,
		namespace: 'speckit',
		otherNamespaces: ['openspec', 'bmad'],
		commandSlash: '/speckit.plan',
		expectedTitle: 'Spec Kit Commands',
		expectedRepoLabel: 'github/spec-kit',
		expectedRepoUrl: 'https://github.com/github/spec-kit',
	},
	{
		name: 'OpenSpec',
		config: OPENSPEC_PANEL_CONFIG,
		namespace: 'openspec',
		otherNamespaces: ['speckit', 'bmad'],
		commandSlash: '/openspec.proposal',
		expectedTitle: 'OpenSpec Commands',
		expectedRepoLabel: 'Fission-AI/OpenSpec',
		expectedRepoUrl: 'https://github.com/Fission-AI/OpenSpec',
	},
	{
		name: 'BMAD',
		config: BMAD_PANEL_CONFIG,
		namespace: 'bmad',
		otherNamespaces: ['speckit', 'openspec'],
		commandSlash: '/bmad-bmm-create-prd',
		expectedTitle: 'BMAD Commands',
		expectedRepoLabel: 'bmad-code-org/BMAD-METHOD',
		expectedRepoUrl: 'https://github.com/bmad-code-org/BMAD-METHOD',
		updatesFrozen: true,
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
		window.maestro.bmad = createProviderMock('bmad', '/bmad-bmm-create-prd');
	});

	it.each(PROVIDER_CASES)(
		'loads $name commands from its IPC namespace and renders provider title and repo link',
		async ({
			config,
			namespace,
			otherNamespaces,
			commandSlash,
			expectedTitle,
			expectedRepoLabel,
			expectedRepoUrl,
			updatesFrozen,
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
			for (const otherNamespace of otherNamespaces) {
				expect(window.maestro[otherNamespace].getPrompts).not.toHaveBeenCalled();
				expect(window.maestro[otherNamespace].getMetadata).not.toHaveBeenCalled();
			}

			if (updatesFrozen) {
				expect(screen.getByText('Frozen')).toBeTruthy();
				expect(screen.getByTitle('BMAD updates are intentionally disabled')).toBeTruthy();
				expect(screen.queryByText('Check for Updates')).toBeNull();
			} else {
				expect(screen.getByText('Check for Updates')).toBeTruthy();
				expect(screen.queryByText('Frozen')).toBeNull();
			}

			fireEvent.click(screen.getByText(expectedRepoLabel));
			expect(openUrl).toHaveBeenCalledWith(expectedRepoUrl);
		}
	);

	it.each(PROVIDER_CASES)(
		'edits and saves a $name prompt to its own IPC namespace',
		async ({ config, namespace, otherNamespaces, commandSlash }) => {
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
					expect(screen.queryByRole('textbox')).toBeNull();
				},
				{ interval: 5 }
			);
			for (const otherNamespace of otherNamespaces) {
				expect(window.maestro[otherNamespace].savePrompt).not.toHaveBeenCalled();
			}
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

	it('reports unexpected load failures to Sentry', async () => {
		const loadError = new Error('Unexpected IPC failure');
		window.maestro.bmad.getPrompts = vi.fn().mockRejectedValue(loadError);

		render(
			<SpecCommandsPanel
				theme={mockTheme}
				enabled={true}
				onEnabledChange={vi.fn()}
				config={BMAD_PANEL_CONFIG}
			/>
		);

		await waitFor(
			() => {
				expect(captureException).toHaveBeenCalledWith(loadError, {
					extra: { context: 'BMAD commands panel: load' },
				});
			},
			{ interval: 5 }
		);
	});

	it('does not report refresh failures to Sentry', async () => {
		window.maestro.speckit.refresh = vi.fn().mockRejectedValue(new Error('GitHub unreachable'));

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

		fireEvent.click(screen.getByText('Check for Updates'));

		await waitFor(
			() => {
				expect(window.maestro.speckit.refresh).toHaveBeenCalledTimes(1);
			},
			{ interval: 5 }
		);
		expect(captureException).not.toHaveBeenCalled();
	});

	it('scopes Cmd/Ctrl+S to the panel whose editor has focus', async () => {
		render(
			<div>
				<SpecCommandsPanel
					theme={mockTheme}
					enabled={true}
					onEnabledChange={vi.fn()}
					config={SPECKIT_PANEL_CONFIG}
				/>
				<SpecCommandsPanel
					theme={mockTheme}
					enabled={true}
					onEnabledChange={vi.fn()}
					config={BMAD_PANEL_CONFIG}
				/>
				<button type="button">Outside control</button>
			</div>
		);

		await waitFor(
			() => {
				expect(screen.getByText('/speckit.plan')).toBeTruthy();
				expect(screen.getByText('/bmad-bmm-create-prd')).toBeTruthy();
			},
			{ interval: 5 }
		);

		fireEvent.click(screen.getByText('/speckit.plan'));
		fireEvent.click(screen.getByText('/bmad-bmm-create-prd'));

		const editButtons = screen.getAllByTitle('Edit prompt');
		fireEvent.click(editButtons[0]);
		fireEvent.click(editButtons[1]);

		const textareas = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
		fireEvent.change(textareas[0], { target: { value: 'Unsaved speckit draft' } });
		fireEvent.change(textareas[1], { target: { value: 'Focused bmad draft' } });

		// Focus outside both panels: neither panel should save
		const outsideButton = screen.getByText('Outside control');
		outsideButton.focus();
		fireEvent.keyDown(outsideButton, { key: 's', metaKey: true });
		expect(window.maestro.speckit.savePrompt).not.toHaveBeenCalled();
		expect(window.maestro.bmad.savePrompt).not.toHaveBeenCalled();

		// Focus BMAD editor: only BMAD should save, SpecKit draft remains open
		textareas[1].focus();
		fireEvent.keyDown(textareas[1], { key: 's', metaKey: true });

		await waitFor(
			() => {
				expect(window.maestro.bmad.savePrompt).toHaveBeenCalledWith(
					'bmad-cmd-1',
					'Focused bmad draft'
				);
			},
			{ interval: 5 }
		);
		expect(window.maestro.speckit.savePrompt).not.toHaveBeenCalled();
		expect(screen.getAllByRole('textbox')).toHaveLength(1);
		expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
			'Unsaved speckit draft'
		);
	});

	it('keeps newer draft text open if edited while a save is pending', async () => {
		let resolveSave!: (value: { success: boolean }) => void;
		window.maestro.bmad.savePrompt = vi.fn().mockImplementation(
			() =>
				new Promise<{ success: boolean }>((resolve) => {
					resolveSave = resolve;
				})
		);

		render(
			<SpecCommandsPanel
				theme={mockTheme}
				enabled={true}
				onEnabledChange={vi.fn()}
				config={BMAD_PANEL_CONFIG}
			/>
		);

		await waitFor(
			() => {
				expect(screen.getByText('/bmad-bmm-create-prd')).toBeTruthy();
			},
			{ interval: 5 }
		);

		fireEvent.click(screen.getByText('/bmad-bmm-create-prd'));
		fireEvent.click(screen.getByTitle('Edit prompt'));

		const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
		fireEvent.change(textarea, { target: { value: 'Submitted snapshot' } });
		fireEvent.click(screen.getByText('Save'));

		// Edit again while savePrompt is still pending
		fireEvent.change(textarea, { target: { value: 'Newer unsaved text' } });

		await act(async () => {
			resolveSave({ success: true });
		});

		expect(window.maestro.bmad.savePrompt).toHaveBeenCalledWith('bmad-cmd-1', 'Submitted snapshot');
		const openTextarea = screen.getByRole('textbox') as HTMLTextAreaElement;
		expect(openTextarea.value).toBe('Newer unsaved text');

		// Closing edit mode reveals the saved snapshot in the command list, not the newer unsaved draft
		fireEvent.click(screen.getByText('Cancel'));
		expect(screen.getByText('Submitted snapshot')).toBeTruthy();
		expect(screen.queryByText('Newer unsaved text')).toBeNull();
	});
});
