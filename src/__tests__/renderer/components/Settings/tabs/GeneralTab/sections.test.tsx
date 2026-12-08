import { useSettingsStore } from '../../../../../../renderer/stores/settingsStore';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
	AutoResumeSection,
	BrowserSection,
	ConsultationBudgetSection,
	CrossAgentMentionsSection,
	HistorySection,
	InputBehaviorSection,
	MaestroCliSection,
	PowerSection,
	RenderingSection,
	StorageLocationSection,
	TabBehaviorSection,
	DiscoverySection,
	UpdatesSection,
} from '../../../../../../renderer/components/Settings/tabs/GeneralTab/components';
import { DEFAULT_BROWSER_HOME_URL } from '../../../../../../renderer/components/Settings/tabs/GeneralTab/utils';
import type {
	ForcedParallelWarningState,
	SyncStorageState,
} from '../../../../../../renderer/components/Settings/tabs/GeneralTab/types';
import type { MaestroCliStatus } from '../../../../../../shared/maestro-cli';
import {
	harnessRulesInactiveText,
	type HarnessRulesStatus,
} from '../../../../../../shared/harness-rules/status';
import { harnessRulesStatusLine } from '../../../../../../renderer/components/Settings/tabs/GeneralTab/components/UpdatesSection';
import { mockTheme } from '../../../../../helpers/mockTheme';
import { selectModalData, useModalStore } from '../../../../../../renderer/stores/modalStore';

vi.mock('../../../../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));
import { notifyToast } from '../../../../../../renderer/stores/notificationStore';

const cliStatus: MaestroCliStatus = {
	expectedVersion: '0.18.2',
	installed: true,
	inPath: false,
	inShellPath: true,
	commandPath: '/Users/test/.local/bin/maestro-cli',
	installedVersion: '0.18.1',
	versionMatch: false,
	needsInstallOrUpdate: true,
	installDir: '/Users/test/.local/bin',
	bundledCliPath: '/Applications/Maestro.app/Contents/Resources/maestro-cli',
};

function forcedParallelState(overrides: Partial<ForcedParallelWarningState> = {}) {
	return {
		showWarning: false,
		handleToggle: vi.fn(),
		handleConfirm: vi.fn(),
		handleCancel: vi.fn(),
		...overrides,
	};
}

function syncStorageState(overrides: Partial<SyncStorageState> = {}): SyncStorageState {
	return {
		defaultStoragePath: '/default/path',
		customSyncPath: undefined,
		syncRestartRequired: false,
		syncMigrating: false,
		syncError: null,
		syncMigratedCount: null,
		chooseSyncFolder: vi.fn(),
		resetToDefault: vi.fn(),
		openStorageFolder: vi.fn(),
		...overrides,
	};
}

describe('GeneralTab section components', () => {
	it.each([true, false])(
		'toggles discovery from rows, keys, and switch when enabled=%s',
		(enabled) => {
			const setEnabled = vi.fn();
			render(
				<DiscoverySection
					theme={mockTheme}
					didYouKnowEnabled={enabled}
					setDidYouKnowEnabled={setEnabled}
					didYouKnowSeenTipIds={[]}
					setDidYouKnowSeenTipIds={vi.fn()}
				/>
			);
			const toggle = screen.getByRole('switch', { name: "Show 'Did You Know?' on launch" });
			const row = toggle.closest('[role="button"]')!;
			expect(toggle).toHaveAttribute('aria-checked', String(enabled));
			fireEvent.click(row);
			fireEvent.keyDown(row, { key: 'Enter' });
			fireEvent.keyDown(row, { key: ' ' });
			fireEvent.click(toggle);
			fireEvent.keyDown(row, { key: 'Escape' });
			expect(setEnabled).toHaveBeenCalledTimes(4);
			for (const call of setEnabled.mock.calls) expect(call).toEqual([!enabled]);
		}
	);

	it('clears seen tips before confirming and disables reset once the list is empty', () => {
		vi.mocked(notifyToast).mockClear();
		const setSeen = vi.fn();
		const setEnabled = vi.fn();
		const { rerender } = render(
			<DiscoverySection
				theme={mockTheme}
				didYouKnowEnabled={false}
				setDidYouKnowEnabled={setEnabled}
				didYouKnowSeenTipIds={['maestro-cue']}
				setDidYouKnowSeenTipIds={setSeen}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'Show all tips again' }));
		expect(setSeen).toHaveBeenCalledExactlyOnceWith([]);
		expect(notifyToast).toHaveBeenCalledExactlyOnceWith({
			color: 'green',
			title: 'Tip rotation reset',
			message: 'All Did You Know? tips are ready to show again.',
		});
		expect(setSeen.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(notifyToast).mock.invocationCallOrder[0]
		);
		expect(setEnabled).not.toHaveBeenCalled();
		rerender(
			<DiscoverySection
				theme={mockTheme}
				didYouKnowEnabled={false}
				setDidYouKnowEnabled={setEnabled}
				didYouKnowSeenTipIds={[]}
				setDidYouKnowSeenTipIds={setSeen}
			/>
		);
		const reset = screen.getByRole('button', { name: 'Show all tips again' });
		expect(reset).toBeDisabled();
		fireEvent.click(reset);
		expect(setSeen).toHaveBeenCalledTimes(1);
		expect(notifyToast).toHaveBeenCalledTimes(1);
	});

	it('wires input behavior toggles and forced parallel switch', () => {
		const setEnterToSendAI = vi.fn();
		const setEnterToSendAIExpanded = vi.fn();
		const warning = forcedParallelState();

		render(
			<InputBehaviorSection
				theme={mockTheme}
				enterToSendAI={true}
				setEnterToSendAI={setEnterToSendAI}
				enterToSendAIExpanded={false}
				setEnterToSendAIExpanded={setEnterToSendAIExpanded}
				forcedParallelExecution={false}
				forcedParallelAlways={false}
				setForcedParallelAlways={vi.fn()}
				shortcuts={{ forcedParallelSend: { keys: ['Meta', 'Shift', 'Enter'] } } as any}
				forcedParallelWarning={warning}
			/>
		);

		fireEvent.click(
			screen.getByText('AI Interaction Mode').parentElement!.querySelector('button')!
		);
		expect(setEnterToSendAI).toHaveBeenCalledWith(false);

		fireEvent.click(
			screen.getByText('Expanded AI Interaction Mode').parentElement!.querySelector('button')!
		);
		expect(setEnterToSendAIExpanded).toHaveBeenCalledWith(true);

		fireEvent.click(screen.getByRole('switch', { name: 'Forced Parallel Execution' }));
		expect(warning.handleToggle).toHaveBeenCalled();
		expect(screen.getAllByText('Ctrl+Shift+Enter')).toHaveLength(2);
		// Send-trigger segmented control is hidden while the feature is off.
		expect(screen.queryByText('Send trigger')).not.toBeInTheDocument();
	});

	it('uses the platform-aware default forced parallel shortcut fallback', () => {
		render(
			<InputBehaviorSection
				theme={mockTheme}
				enterToSendAI={true}
				setEnterToSendAI={vi.fn()}
				enterToSendAIExpanded={false}
				setEnterToSendAIExpanded={vi.fn()}
				forcedParallelExecution={false}
				forcedParallelAlways={false}
				setForcedParallelAlways={vi.fn()}
				shortcuts={undefined as any}
				forcedParallelWarning={forcedParallelState()}
			/>
		);

		expect(screen.getAllByText('Ctrl+Shift+Enter')).toHaveLength(2);
	});

	it('reveals the Modifier/Always segmented control and wires it when forced parallel is on', () => {
		const setForcedParallelAlways = vi.fn();
		const { rerender } = render(
			<InputBehaviorSection
				theme={mockTheme}
				enterToSendAI={true}
				setEnterToSendAI={vi.fn()}
				enterToSendAIExpanded={false}
				setEnterToSendAIExpanded={vi.fn()}
				forcedParallelExecution={true}
				forcedParallelAlways={false}
				setForcedParallelAlways={setForcedParallelAlways}
				shortcuts={{ forcedParallelSend: { keys: ['Meta', 'Shift', 'Enter'] } } as any}
				forcedParallelWarning={forcedParallelState()}
			/>
		);

		expect(screen.getByText('Send trigger')).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Always' }));
		expect(setForcedParallelAlways).toHaveBeenCalledWith(true);

		// In Always mode the modifier chip is ghosted (line-through) and the
		// warning copy switches to the no-modifier wording.
		rerender(
			<InputBehaviorSection
				theme={mockTheme}
				enterToSendAI={true}
				setEnterToSendAI={vi.fn()}
				enterToSendAIExpanded={false}
				setEnterToSendAIExpanded={vi.fn()}
				forcedParallelExecution={true}
				forcedParallelAlways={true}
				setForcedParallelAlways={setForcedParallelAlways}
				shortcuts={{ forcedParallelSend: { keys: ['Meta', 'Shift', 'Enter'] } } as any}
				forcedParallelWarning={forcedParallelState()}
			/>
		);

		expect(screen.getByText('Every message force-sends')).toBeInTheDocument();
		expect(
			screen.getByText('Every send force-sends past a busy agent. No modifier required.')
		).toBeInTheDocument();
	});

	it('withholds Relay archive controls until the plugins feature is enabled', () => {
		const original = useSettingsStore.getState().encoreFeatures;
		try {
			useSettingsStore.setState({ encoreFeatures: { ...original, plugins: false } });
			const props = {
				theme: mockTheme,
				defaultSaveToHistory: false,
				setDefaultSaveToHistory: vi.fn(),
				synopsisDebounceSeconds: 30,
				setSynopsisDebounceSeconds: vi.fn(),
				groupCueEntries: false,
				setGroupCueEntries: vi.fn(),
			};
			const view = render(<HistorySection {...props} />);
			expect(screen.queryByText('Relay conversation archive')).not.toBeInTheDocument();
			act(() => useSettingsStore.setState({ encoreFeatures: { ...original, plugins: true } }));
			view.rerender(<HistorySection {...props} />);
			expect(screen.getByText('Relay conversation archive')).toBeInTheDocument();
		} finally {
			act(() => useSettingsStore.setState({ encoreFeatures: original }));
		}
	});
	it('shows and changes history synopsis debounce only when history is enabled', () => {
		const setDefaultSaveToHistory = vi.fn();
		const setSynopsisDebounceSeconds = vi.fn();
		const { rerender } = render(
			<HistorySection
				groupCueEntries={false}
				setGroupCueEntries={vi.fn()}
				theme={mockTheme}
				defaultSaveToHistory={false}
				setDefaultSaveToHistory={setDefaultSaveToHistory}
				synopsisDebounceSeconds={30}
				setSynopsisDebounceSeconds={setSynopsisDebounceSeconds}
			/>
		);

		expect(screen.queryByText('Synopsis Debounce')).not.toBeInTheDocument();
		fireEvent.click(
			screen.getByRole('switch', { name: 'Enable "History" by default for new tabs' })
		);
		expect(setDefaultSaveToHistory).toHaveBeenCalledWith(true);

		rerender(
			<HistorySection
				groupCueEntries={false}
				setGroupCueEntries={vi.fn()}
				theme={mockTheme}
				defaultSaveToHistory={true}
				setDefaultSaveToHistory={setDefaultSaveToHistory}
				synopsisDebounceSeconds={30}
				setSynopsisDebounceSeconds={setSynopsisDebounceSeconds}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: '1 min' }));
		expect(setSynopsisDebounceSeconds).toHaveBeenCalledWith(60);
	});

	it('wires auto-resume toggle and numeric interval controls', () => {
		const setAutoResumeOnLimit = vi.fn();
		const setAutoResumeCheckIntervalHours = vi.fn();
		const setAutoResumeGiveUpDays = vi.fn();
		const { rerender } = render(
			<AutoResumeSection
				theme={mockTheme}
				autoResumeOnLimit={false}
				setAutoResumeOnLimit={setAutoResumeOnLimit}
				autoResumeCheckIntervalHours={2}
				setAutoResumeCheckIntervalHours={setAutoResumeCheckIntervalHours}
				autoResumeGiveUpDays={7}
				setAutoResumeGiveUpDays={setAutoResumeGiveUpDays}
			/>
		);

		expect(screen.queryByText('Check for availability every (hours)')).not.toBeInTheDocument();

		fireEvent.click(
			screen.getByRole('switch', {
				name: 'Resume paused sessions when token/API credits are available',
			})
		);
		expect(setAutoResumeOnLimit).toHaveBeenCalledWith(true);

		rerender(
			<AutoResumeSection
				theme={mockTheme}
				autoResumeOnLimit={true}
				setAutoResumeOnLimit={setAutoResumeOnLimit}
				autoResumeCheckIntervalHours={2}
				setAutoResumeCheckIntervalHours={setAutoResumeCheckIntervalHours}
				autoResumeGiveUpDays={7}
				setAutoResumeGiveUpDays={setAutoResumeGiveUpDays}
			/>
		);

		const inputs = screen.getAllByRole('spinbutton');
		fireEvent.change(inputs[0], { target: { value: '0' } });
		fireEvent.change(inputs[1], { target: { value: '14' } });

		expect(setAutoResumeCheckIntervalHours).toHaveBeenCalledWith(1);
		expect(setAutoResumeGiveUpDays).toHaveBeenCalledWith(14);
	});

	it('wires tab naming and placement controls', () => {
		const setAutomaticTabNamingEnabled = vi.fn();
		const setShortenLongTabNames = vi.fn();
		const setNewTabPlacement = vi.fn();
		const setNewBrowserTabPlacement = vi.fn();
		const setNewTerminalPlacement = vi.fn();
		const setOpenedFilePlacement = vi.fn();

		render(
			<TabBehaviorSection
				theme={mockTheme}
				automaticTabNamingEnabled={true}
				setAutomaticTabNamingEnabled={setAutomaticTabNamingEnabled}
				shortenLongTabNames={false}
				setShortenLongTabNames={setShortenLongTabNames}
				newTabPlacement="end"
				setNewTabPlacement={setNewTabPlacement}
				newBrowserTabPlacement="end"
				setNewBrowserTabPlacement={setNewBrowserTabPlacement}
				newTerminalPlacement="end"
				setNewTerminalPlacement={setNewTerminalPlacement}
				openedFilePlacement="end"
				setOpenedFilePlacement={setOpenedFilePlacement}
			/>
		);

		fireEvent.click(
			screen.getByRole('switch', { name: 'Automatically name tabs based on first message' })
		);
		expect(setAutomaticTabNamingEnabled).toHaveBeenCalledWith(false);

		fireEvent.click(screen.getByRole('switch', { name: 'Shorten long tab names' }));
		expect(setShortenLongTabNames).toHaveBeenCalledWith(true);

		const terminalSection = screen.getByText('New terminal placement').parentElement!;
		fireEvent.click(within(terminalSection).getByRole('button', { name: 'After current tab' }));
		expect(setNewTerminalPlacement).toHaveBeenCalledWith('after-current');

		const fileSection = screen.getByText('Opened file placement').parentElement!;
		fireEvent.click(within(fileSection).getByRole('button', { name: 'After current tab' }));
		expect(setOpenedFilePlacement).toHaveBeenCalledWith('after-current');
	});

	it('points the tab naming switch at the Models > System Two inner tab', () => {
		const setAutomaticTabNamingEnabled = vi.fn();
		useModalStore.getState().closeModal('settings');

		render(
			<TabBehaviorSection
				theme={mockTheme}
				automaticTabNamingEnabled={true}
				setAutomaticTabNamingEnabled={setAutomaticTabNamingEnabled}
				newTabPlacement="end"
				setNewTabPlacement={vi.fn()}
				newBrowserTabPlacement="end"
				setNewBrowserTabPlacement={vi.fn()}
				newTerminalPlacement="end"
				setNewTerminalPlacement={vi.fn()}
				openedFilePlacement="end"
				setOpenedFilePlacement={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Models > System Two' }));

		// The link opens the inner tab; it does not flip the switch beside it.
		expect(setAutomaticTabNamingEnabled).not.toHaveBeenCalled();
		expect(selectModalData('settings')(useModalStore.getState())).toMatchObject({
			tab: 'models',
			subTab: 'system-two',
		});
	});

	it('wires power, rendering, and update switches', () => {
		const setPreventSleepEnabled = vi.fn();
		const setDisableGpuAcceleration = vi.fn();
		const setDisableConfetti = vi.fn();
		const setCheckForUpdatesOnStartup = vi.fn();
		const setEnableBetaUpdates = vi.fn();
		const setHarnessRuleUpdates = vi.fn();

		render(
			<>
				<PowerSection
					preventDisplaySleepEnabled={false}
					setPreventDisplaySleepEnabled={vi.fn()}
					theme={mockTheme}
					preventSleepEnabled={false}
					setPreventSleepEnabled={setPreventSleepEnabled}
				/>
				<RenderingSection
					theme={mockTheme}
					disableGpuAcceleration={false}
					setDisableGpuAcceleration={setDisableGpuAcceleration}
					disableConfetti={false}
					setDisableConfetti={setDisableConfetti}
				/>
				<UpdatesSection
					theme={mockTheme}
					checkForUpdatesOnStartup={true}
					setCheckForUpdatesOnStartup={setCheckForUpdatesOnStartup}
					enableBetaUpdates={false}
					setEnableBetaUpdates={setEnableBetaUpdates}
					harnessRuleUpdates={true}
					setHarnessRuleUpdates={setHarnessRuleUpdates}
				/>
			</>
		);

		fireEvent.click(screen.getByRole('switch', { name: 'Prevent sleep while working' }));
		fireEvent.click(screen.getByRole('switch', { name: 'Disable GPU acceleration' }));
		fireEvent.click(screen.getByRole('switch', { name: 'Disable confetti animations' }));
		fireEvent.click(screen.getByRole('switch', { name: 'Check for updates automatically' }));
		fireEvent.click(
			screen.getByRole('switch', { name: 'Include beta and release candidate updates' })
		);

		expect(setPreventSleepEnabled).toHaveBeenCalledWith(true);
		expect(setDisableGpuAcceleration).toHaveBeenCalledWith(true);
		expect(setDisableConfetti).toHaveBeenCalledWith(true);
		expect(setCheckForUpdatesOnStartup).toHaveBeenCalledWith(false);
		expect(setEnableBetaUpdates).toHaveBeenCalledWith(true);
		fireEvent.click(screen.getByRole('switch', { name: 'Claude dialog fixes' }));
		expect(setHarnessRuleUpdates).toHaveBeenCalledWith(false);
	});

	it('words the Claude dialog fixes state for each harness rules status', () => {
		const base: HarnessRulesStatus = {
			setting: true,
			effective: { active: true },
			pack: null,
		} as HarnessRulesStatus;
		expect(harnessRulesStatusLine(base)).toBe('Using the built-in rules.');
		expect(
			harnessRulesStatusLine({
				...base,
				pack: {
					serial: 7,
					issuedAt: '2026-12-01T00:00:00.000Z',
					expiresAt: '2027-03-01T12:00:00.000Z',
					keyId: 'k1',
				},
			})
		).toBe('Using fix pack #7, valid until Mar 1, 2027.');
		expect(
			harnessRulesStatusLine({
				...base,
				setting: false,
				effective: { active: false, reason: 'disabled' },
			})
		).toBe(harnessRulesInactiveText('disabled'));
		expect(
			harnessRulesStatusLine({
				...base,
				effective: { active: false, reason: 'no-tui-agents' },
			})
		).toBe(harnessRulesInactiveText('no-tui-agents'));
	});

	it('shows the harness rules status under the Claude dialog fixes toggle and refetches on change', async () => {
		const status = vi
			.fn()
			.mockResolvedValueOnce({ setting: true, effective: { active: true }, pack: null })
			.mockResolvedValueOnce({
				setting: false,
				effective: { active: false, reason: 'disabled' },
				pack: null,
			});
		const maestro = window.maestro as unknown as Record<string, unknown>;
		const previous = maestro.harnessRules;
		maestro.harnessRules = { status };
		try {
			const props = {
				theme: mockTheme,
				checkForUpdatesOnStartup: true,
				setCheckForUpdatesOnStartup: vi.fn(),
				enableBetaUpdates: false,
				setEnableBetaUpdates: vi.fn(),
				setHarnessRuleUpdates: vi.fn(),
			};
			const { rerender } = render(<UpdatesSection {...props} harnessRuleUpdates={true} />);
			expect(await screen.findByText('Using the built-in rules.')).toBeInTheDocument();

			rerender(<UpdatesSection {...props} harnessRuleUpdates={false} />);
			expect(await screen.findByText(harnessRulesInactiveText('disabled'))).toBeInTheDocument();
			expect(status).toHaveBeenCalledTimes(2);
		} finally {
			maestro.harnessRules = previous;
		}
	});

	it('shows no harness rules status when the status call fails', async () => {
		const status = vi.fn().mockRejectedValue(new Error('no handler'));
		const maestro = window.maestro as unknown as Record<string, unknown>;
		const previous = maestro.harnessRules;
		maestro.harnessRules = { status };
		try {
			render(
				<UpdatesSection
					theme={mockTheme}
					checkForUpdatesOnStartup={true}
					setCheckForUpdatesOnStartup={vi.fn()}
					enableBetaUpdates={false}
					setEnableBetaUpdates={vi.fn()}
					harnessRuleUpdates={true}
					setHarnessRuleUpdates={vi.fn()}
				/>
			);
			await act(async () => {
				await Promise.resolve();
			});
			expect(status).toHaveBeenCalledTimes(1);
			expect(screen.queryByText(/^(Using |Off)/)).toBeNull();
			expect(screen.getByRole('switch', { name: 'Claude dialog fixes' })).toBeInTheDocument();
		} finally {
			maestro.harnessRules = previous;
		}
	});

	it('wires browser toggles, home URL reset, keep-alive mode, and limit clamp', () => {
		const setUseSystemBrowser = vi.fn();
		const setBrowserHomeUrl = vi.fn();
		const setHtmlDoubleClickOpensInBrowser = vi.fn();
		const setBrowserTabKeepAlive = vi.fn();
		const setBrowserTabKeepAliveLimit = vi.fn();
		const setDesignModeCollapsePanels = vi.fn();

		render(
			<BrowserSection
				theme={mockTheme}
				useSystemBrowser={true}
				setUseSystemBrowser={setUseSystemBrowser}
				browserHomeUrl="https://example.com"
				setBrowserHomeUrl={setBrowserHomeUrl}
				htmlDoubleClickOpensInBrowser={true}
				setHtmlDoubleClickOpensInBrowser={setHtmlDoubleClickOpensInBrowser}
				browserTabKeepAlive="recent"
				setBrowserTabKeepAlive={setBrowserTabKeepAlive}
				browserTabKeepAliveLimit={10}
				setBrowserTabKeepAliveLimit={setBrowserTabKeepAliveLimit}
				designModeCollapsePanels={true}
				setDesignModeCollapsePanels={setDesignModeCollapsePanels}
			/>
		);

		fireEvent.click(screen.getByRole('switch', { name: 'Use system browser for links' }));
		expect(setUseSystemBrowser).toHaveBeenCalledWith(false);

		fireEvent.click(
			screen.getByRole('switch', { name: 'Open HTML files in Maestro Browser on double-click' })
		);
		expect(setHtmlDoubleClickOpensInBrowser).toHaveBeenCalledWith(false);

		fireEvent.click(screen.getByRole('switch', { name: 'Collapse side bars in Design Mode' }));
		expect(setDesignModeCollapsePanels).toHaveBeenCalledWith(false);

		fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
		expect(setBrowserHomeUrl).toHaveBeenCalledWith(DEFAULT_BROWSER_HOME_URL);

		fireEvent.click(screen.getByRole('button', { name: 'Keep all alive' }));
		expect(setBrowserTabKeepAlive).toHaveBeenCalledWith('all');

		fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } });
		expect(setBrowserTabKeepAliveLimit).toHaveBeenCalledWith(1);

		setBrowserTabKeepAliveLimit.mockClear();
		fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '150' } });
		expect(setBrowserTabKeepAliveLimit).toHaveBeenCalledWith(100);
	});

	it('hides browser keep-alive limit unless recent mode is selected', () => {
		render(
			<BrowserSection
				theme={mockTheme}
				useSystemBrowser={false}
				setUseSystemBrowser={vi.fn()}
				browserHomeUrl={DEFAULT_BROWSER_HOME_URL}
				setBrowserHomeUrl={vi.fn()}
				htmlDoubleClickOpensInBrowser={false}
				setHtmlDoubleClickOpensInBrowser={vi.fn()}
				browserTabKeepAlive="off"
				setBrowserTabKeepAlive={vi.fn()}
				browserTabKeepAliveLimit={10}
				setBrowserTabKeepAliveLimit={vi.fn()}
				designModeCollapsePanels={false}
				setDesignModeCollapsePanels={vi.fn()}
			/>
		);

		expect(screen.queryByText('Keep this many recent tabs alive')).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
		expect(
			screen.getByRole('switch', { name: 'Collapse side bars in Design Mode' })
		).toHaveAttribute('aria-checked', 'false');
	});

	it('renders Maestro CLI status and wires actions', () => {
		const checkStatus = vi.fn();
		const installOrUpdate = vi.fn();

		render(
			<MaestroCliSection
				theme={mockTheme}
				appVersion="0.18.2"
				maestroCli={{
					status: cliStatus,
					statusError: null,
					checking: false,
					installing: false,
					installMessage: null,
					checkStatus,
					installOrUpdate,
				}}
			/>
		);

		expect(screen.getByText('Detected (shell PATH)')).toBeInTheDocument();
		expect(screen.getByText('0.18.1')).toBeInTheDocument();
		expect(
			screen.getByText('Mismatch or missing CLI detected. Install/update to sync versions.')
		).toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
		fireEvent.click(screen.getByRole('button', { name: 'Install / Update CLI' }));

		expect(checkStatus).toHaveBeenCalled();
		expect(installOrUpdate).toHaveBeenCalled();
	});

	it('renders Maestro CLI loading, install, and error status messages', () => {
		render(
			<MaestroCliSection
				theme={mockTheme}
				appVersion="0.18.2"
				maestroCli={{
					status: null,
					statusError: 'Failed to check Maestro CLI status',
					checking: true,
					installing: true,
					installMessage: { text: 'CLI is installed and matches this Maestro version.', ok: true },
					checkStatus: vi.fn(),
					installOrUpdate: vi.fn(),
				}}
			/>
		);

		expect(screen.getByText('Checking Maestro CLI status...')).toBeInTheDocument();
		expect(screen.getByRole('alert')).toHaveTextContent('Failed to check Maestro CLI status');
		expect(
			screen.getByText('CLI is installed and matches this Maestro version.')
		).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Installing...' })).toBeDisabled();
	});

	it('renders storage state and wires action buttons', () => {
		const chooseSyncFolder = vi.fn();
		const resetToDefault = vi.fn();
		const openStorageFolder = vi.fn();

		render(
			<StorageLocationSection
				theme={mockTheme}
				syncStorage={syncStorageState({
					customSyncPath: '/sync/path',
					syncRestartRequired: true,
					syncMigratedCount: 2,
					chooseSyncFolder,
					resetToDefault,
					openStorageFolder,
				})}
			/>
		);

		expect(screen.getByText('/default/path')).toBeInTheDocument();
		expect(screen.getByText('/sync/path')).toBeInTheDocument();
		expect(screen.getByText('Migrated 2 settings files')).toBeInTheDocument();
		expect(screen.getByText('Restart Maestro for changes to take effect')).toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: /Change Folder/ }));
		fireEvent.click(screen.getByRole('button', { name: 'Use Default' }));
		fireEvent.click(screen.getByRole('button', { name: 'Open in Finder' }));

		expect(chooseSyncFolder).toHaveBeenCalled();
		expect(resetToDefault).toHaveBeenCalled();
		expect(openStorageFolder).toHaveBeenCalled();
	});

	it('renders storage errors instead of restart success', () => {
		render(
			<StorageLocationSection
				theme={mockTheme}
				syncStorage={syncStorageState({
					syncError: 'Permission denied',
					syncRestartRequired: true,
				})}
			/>
		);

		expect(screen.getByText('Permission denied')).toBeInTheDocument();
		expect(
			screen.queryByText('Restart Maestro for changes to take effect')
		).not.toBeInTheDocument();
	});

	describe('ConsultationBudgetSection', () => {
		function renderBudget(value: number) {
			const setMaxConsultationsPerTurn = vi.fn();
			const view = render(
				<ConsultationBudgetSection
					theme={mockTheme}
					maxConsultationsPerTurn={value}
					setMaxConsultationsPerTurn={setMaxConsultationsPerTurn}
				/>
			);
			const input = screen.getByLabelText(
				'Peer consults and delegations per message'
			) as HTMLInputElement;
			return { ...view, input, setMaxConsultationsPerTurn };
		}

		it('shows the stored budget and explains that the whole chain counts', () => {
			const { input } = renderBudget(25);

			expect(input.value).toBe('25');
			expect(screen.getByText(/Counts the whole chain/)).toBeInTheDocument();
			expect(screen.getByText(/Set it to 0 to stop agents/)).toBeInTheDocument();
		});

		it('reads as the current state when the budget is 0', () => {
			renderBudget(0);

			expect(screen.getByText(/At 0, agents cannot consult or delegate/)).toBeInTheDocument();
		});

		it('commits a typed whole number, including 0', () => {
			const { input, setMaxConsultationsPerTurn } = renderBudget(25);

			fireEvent.change(input, { target: { value: '40' } });
			expect(setMaxConsultationsPerTurn).toHaveBeenLastCalledWith(40);

			fireEvent.change(input, { target: { value: '0' } });
			expect(setMaxConsultationsPerTurn).toHaveBeenLastCalledWith(0);
		});

		it('never commits an emptied field, and restores the stored value on blur', () => {
			const { input, setMaxConsultationsPerTurn } = renderBudget(25);

			// Clearing the field to type a new number must not switch the feature off.
			fireEvent.change(input, { target: { value: '' } });
			expect(setMaxConsultationsPerTurn).not.toHaveBeenCalled();
			expect(input.value).toBe('');

			fireEvent.blur(input);
			expect(input.value).toBe('25');
		});

		it('follows a value changed elsewhere (the store clamps what was typed)', () => {
			const { input, rerender } = renderBudget(25);

			rerender(
				<ConsultationBudgetSection
					theme={mockTheme}
					maxConsultationsPerTurn={500}
					setMaxConsultationsPerTurn={vi.fn()}
				/>
			);

			expect(input.value).toBe('500');
		});
	});
});

describe('CrossAgentMentionsSection', () => {
	function renderSection(handoffsWritable: boolean) {
		const setCrossAgentHandoffsWritable = vi.fn();
		const setCrossAgentMentionsWritable = vi.fn();
		render(
			<CrossAgentMentionsSection
				theme={mockTheme}
				crossAgentMentionsWritable={false}
				setCrossAgentMentionsWritable={setCrossAgentMentionsWritable}
				crossAgentHandoffsWritable={handoffsWritable}
				setCrossAgentHandoffsWritable={setCrossAgentHandoffsWritable}
			/>
		);
		return { setCrossAgentHandoffsWritable, setCrossAgentMentionsWritable };
	}

	it('gives hand-offs their own switch, separate from consults', () => {
		const { setCrossAgentHandoffsWritable, setCrossAgentMentionsWritable } = renderSection(true);

		expect(screen.getByText('Hand-offs')).toBeInTheDocument();
		// The second Read-Only button belongs to the Hand-offs group.
		fireEvent.click(screen.getAllByRole('button', { name: 'Read-Only' })[1]);

		expect(setCrossAgentHandoffsWritable).toHaveBeenCalledWith(false);
		expect(setCrossAgentMentionsWritable).not.toHaveBeenCalled();
	});

	it('warns that a writable hand-off acts on forwarded text unattended', () => {
		renderSection(true);
		expect(screen.getByText(/can include text from the web/)).toBeInTheDocument();
	});

	it('drops the warning when hand-offs are read-only', () => {
		renderSection(false);
		expect(screen.queryByText(/can include text from the web/)).not.toBeInTheDocument();
	});
});
