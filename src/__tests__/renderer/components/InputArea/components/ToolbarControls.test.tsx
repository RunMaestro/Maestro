import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolbarControls } from '../../../../../renderer/components/InputArea/components/ToolbarControls';
import { usePhoneLayout } from '../../../../../renderer/hooks/ui/useViewportBreakpoint';
import { createInputAreaSession, inputAreaTheme } from '../_fixtures';
import { restorePointer, setCoarsePointer } from '../../../../helpers/mockPointer';

const mockUpdateSessionWith = vi.fn();
vi.mock('../../../../../renderer/stores/sessionStore', () => ({
	updateSessionWith: (...args: unknown[]) => mockUpdateSessionWith(...args),
}));

vi.mock('../../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../../../renderer/hooks/ui/useViewportBreakpoint')
	>()),
	usePhoneLayout: vi.fn(() => false),
}));
const mockedUsePhoneLayout = vi.mocked(usePhoneLayout);

describe('ToolbarControls', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		restorePointer();
		mockUpdateSessionWith.mockClear();
		mockedUsePhoneLayout.mockReturnValue(false);
	});

	function renderToolbar(overrides = {}) {
		return render(
			<ToolbarControls
				session={createInputAreaSession()}
				theme={inputAreaTheme}
				isTerminalMode={false}
				isReadOnlyMode={false}
				canAttachImages
				hasReadOnlyCapability
				hasStandardCapability
				enterToSend
				setEnterToSend={vi.fn()}
				setStagedImages={vi.fn()}
				onOpenPromptComposer={vi.fn()}
				shortcuts={{ openPromptComposer: { keys: ['Meta', 'p'], description: '' } as any }}
				showFlashNotification={vi.fn()}
				tabSaveToHistory={false}
				onToggleTabSaveToHistory={vi.fn()}
				tabShowThinking="off"
				onToggleTabShowThinking={vi.fn()}
				supportsThinking
				availableModels={[]}
				availableEfforts={[]}
				modelMenuOpen={false}
				setModelMenuOpen={vi.fn()}
				modelMenuRef={{ current: null }}
				effortMenuOpen={false}
				setEffortMenuOpen={vi.fn()}
				effortMenuRef={{ current: null }}
				{...overrides}
			/>
		);
	}

	it('renders terminal cwd in terminal mode', () => {
		renderToolbar({
			session: createInputAreaSession({
				inputMode: 'terminal',
				shellCwd: '/Users/test/project/src',
			}),
			isTerminalMode: true,
		});

		expect(screen.getByText('~/project/src')).toBeInTheDocument();
	});

	it('keeps the AI controls from shrinking so the toggles cannot paint over them', () => {
		// As `flex-1 min-w-0` this group collapsed in a ~490px main panel and the
		// model and effort pills painted under History and Full Access.
		renderToolbar();
		const group = screen.getByTestId('toolbar-primary-group');
		expect(group).toHaveClass('shrink-0');
		expect(group).not.toHaveClass('min-w-0');
		expect(group.parentElement).toHaveClass('flex-wrap');
		// The toggle group takes what is left and clips, holding at least the
		// icon row: three pills at 1.75rem plus two 0.25rem gaps.
		const toggles = screen.getByTestId('toolbar-toggle-group');
		expect(toggles).toHaveClass('min-w-0', 'flex-1', 'overflow-hidden');
		expect(toggles).toHaveStyle({ minWidth: '5.75rem' });
	});

	it('shows the toggle labels when the toggle group has room', () => {
		renderToolbar({ tabSaveToHistory: true, tabShowThinking: 'on' });
		expect(screen.getByText('History')).toBeInTheDocument();
		expect(screen.getByText('Full Access')).toBeInTheDocument();
		expect(screen.getByText('Thinking')).toBeInTheDocument();
	});

	it('drops the toggle labels to icons when the toggle group overflows', () => {
		// jsdom has no layout: make the toggle group want more than it has.
		vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
			return (this as HTMLElement).dataset?.testid === 'toolbar-toggle-group' ? 400 : 0;
		});
		vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
			return (this as HTMLElement).dataset?.testid === 'toolbar-toggle-group' ? 120 : 0;
		});
		const onToggleTabSaveToHistory = vi.fn();
		renderToolbar({ tabSaveToHistory: true, tabShowThinking: 'sticky', onToggleTabSaveToHistory });

		expect(screen.queryByText('History')).not.toBeInTheDocument();
		expect(screen.queryByText('Full Access')).not.toBeInTheDocument();
		expect(screen.queryByText('Thinking')).not.toBeInTheDocument();

		// Icon-only pills stay square, named, and clickable.
		const history = screen.getByRole('button', { name: 'Save to History: on' });
		expect(history).toHaveClass('w-7');
		expect(history).not.toHaveClass('px-2');
		expect(screen.getByRole('button', { name: 'Full Access' })).toHaveClass('w-7');
		expect(screen.getByRole('button', { name: 'Thinking: sticky' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		fireEvent.click(history);
		expect(onToggleTabSaveToHistory).toHaveBeenCalled();

		// The Enter toggle has no icon-only form and sits outside the clipping group.
		const enter = screen.getByTitle(/Enter/);
		expect(screen.getByTestId('toolbar-toggle-group')).not.toContainElement(enter);
	});

	it('lets the terminal path keep shrinking so it can truncate', () => {
		renderToolbar({
			session: createInputAreaSession({ inputMode: 'terminal', shellCwd: '/Users/test/project' }),
			isTerminalMode: true,
		});
		expect(screen.getByTestId('toolbar-primary-group')).toHaveClass('min-w-0', 'flex-1');
	});

	it('opens prompt composer and triggers file input lookup', () => {
		const onOpenPromptComposer = vi.fn();
		const click = vi.fn();
		vi.spyOn(document, 'getElementById').mockReturnValue({ click } as any);
		renderToolbar({ onOpenPromptComposer });

		fireEvent.click(screen.getByTitle(/Open Prompt Composer/));
		fireEvent.click(screen.getByTitle('Attach Image'));

		expect(onOpenPromptComposer).toHaveBeenCalled();
		expect(document.getElementById).toHaveBeenCalledWith('image-file-input');
		expect(click).toHaveBeenCalled();
	});

	it('toggles history, permission mode, thinking, and enter-to-send controls', () => {
		const onToggleTabSaveToHistory = vi.fn();
		const onToggleTabShowThinking = vi.fn();
		const setEnterToSend = vi.fn();
		const session = createInputAreaSession();
		renderToolbar({
			session,
			onToggleTabSaveToHistory,
			onToggleTabShowThinking,
			setEnterToSend,
		});

		fireEvent.click(screen.getByTitle(/Save to History/));
		// Permission mode starts at 'full'; clicking cycles it to 'standard'.
		fireEvent.click(screen.getByTitle(/^Full Access/));
		fireEvent.click(screen.getByTitle(/Show Thinking/));
		fireEvent.click(screen.getByTitle(/Switch to/));

		expect(onToggleTabSaveToHistory).toHaveBeenCalled();
		expect(onToggleTabShowThinking).toHaveBeenCalled();
		expect(setEnterToSend).toHaveBeenCalledWith(false);

		expect(mockUpdateSessionWith).toHaveBeenCalledWith(session.id, expect.any(Function));
		const updater = mockUpdateSessionWith.mock.calls[0][1];
		const updatedSession = updater(session);
		const updatedTab = updatedSession.aiTabs.find((t: { id: string }) => t.id === 'tab-1');
		expect(updatedTab.permissionMode).toBe('standard');
		expect(updatedTab.readOnlyMode).toBe(false);
	});

	it('hides AI-only controls in terminal mode', () => {
		renderToolbar({
			session: createInputAreaSession({ inputMode: 'terminal' }),
			isTerminalMode: true,
		});

		expect(screen.queryByTitle(/Open Prompt Composer/)).not.toBeInTheDocument();
		expect(screen.queryByTitle('Attach Image')).not.toBeInTheDocument();
		expect(screen.queryByTitle(/Save to History/)).not.toBeInTheDocument();
	});

	describe('phone layout', () => {
		function renderPhoneToolbar(overrides = {}) {
			mockedUsePhoneLayout.mockReturnValue(true);
			return renderToolbar({
				processInput: vi.fn(),
				availableModels: ['gpt-5', 'gpt-5-mini'],
				availableEfforts: ['', 'low', 'high'],
				onModelChange: vi.fn(),
				onEffortChange: vi.fn(),
				...overrides,
			});
		}

		it('keeps image, send, and the options button on one row', () => {
			renderPhoneToolbar();

			expect(screen.getByTitle('Attach Image')).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument();
			expect(screen.getByTestId('composer-options-button')).toBeInTheDocument();
		});

		it('drops the prompt composer and every inline toggle pill', () => {
			// They live in the options sheet now; a 390px row cannot hold them and
			// the pencil opens a surface that does not belong on a phone composer.
			renderPhoneToolbar();

			expect(screen.queryByTitle(/Open Prompt Composer/)).not.toBeInTheDocument();
			expect(screen.queryByTitle(/Save to History/)).not.toBeInTheDocument();
			expect(screen.queryByTitle(/^Full Access/)).not.toBeInTheDocument();
			expect(screen.queryByTitle(/Show Thinking/)).not.toBeInTheDocument();
			expect(screen.queryByTitle(/Switch to/)).not.toBeInTheDocument();
			expect(screen.queryByTitle('Change model')).not.toBeInTheDocument();
			expect(screen.queryByTitle('Change effort level')).not.toBeInTheDocument();
		});

		it('sends from the toolbar row', () => {
			const processInput = vi.fn();
			renderPhoneToolbar({ processInput });

			fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
			expect(processInput).toHaveBeenCalled();
		});

		it('opens the options sheet from the ... button', () => {
			renderPhoneToolbar();
			expect(screen.queryByTestId('composer-options-sheet')).not.toBeInTheDocument();

			fireEvent.click(screen.getByTestId('composer-options-button'));
			expect(screen.getByTestId('composer-options-sheet')).toBeInTheDocument();
			expect(screen.getByTestId('composer-options-model')).toBeInTheDocument();
		});

		it('writes a permission mode picked in the sheet, not the next one in the cycle', () => {
			const session = createInputAreaSession();
			renderPhoneToolbar({ session });

			fireEvent.click(screen.getByTestId('composer-options-button'));
			fireEvent.click(screen.getByTestId('composer-options-access'));
			// Starts at 'full'; the cycle's next step is 'standard', so picking
			// 'readonly' proves the sheet names a mode rather than stepping.
			fireEvent.click(screen.getByRole('button', { name: /Read Only|Plan/ }));

			const updater = mockUpdateSessionWith.mock.calls.at(-1)![1];
			const updatedTab = updater(session).aiTabs.find((t: { id: string }) => t.id === 'tab-1');
			expect(updatedTab.permissionMode).toBe('readonly');
			expect(updatedTab.readOnlyMode).toBe(true);
		});

		it('writes a thinking mode picked in the sheet', () => {
			const session = createInputAreaSession();
			renderPhoneToolbar({ session });

			fireEvent.click(screen.getByTestId('composer-options-button'));
			fireEvent.click(screen.getByTestId('composer-options-thinking'));
			fireEvent.click(screen.getByRole('button', { name: 'Sticky' }));

			const updater = mockUpdateSessionWith.mock.calls.at(-1)![1];
			const updatedTab = updater(session).aiTabs.find((t: { id: string }) => t.id === 'tab-1');
			expect(updatedTab.showThinking).toBe('sticky');
		});

		it('renders exactly one image file input', () => {
			// The attach button reaches it by element id, so a second copy would
			// make the click resolve to whichever mounted first.
			const { container } = renderPhoneToolbar();
			expect(container.querySelectorAll('#image-file-input')).toHaveLength(1);
		});
	});

	describe('voice input mic button', () => {
		it('shows the mic on coarse pointers when speech is supported and toggles it', () => {
			setCoarsePointer(true);
			const onToggleVoiceInput = vi.fn();
			renderToolbar({ voiceSupported: true, onToggleVoiceInput });

			const mic = screen.getByRole('button', { name: 'Start voice input' });
			expect(mic).toBeInTheDocument();
			expect(mic).toHaveAttribute('aria-pressed', 'false');

			fireEvent.click(mic);
			expect(onToggleVoiceInput).toHaveBeenCalled();
		});

		it('reflects the listening state via aria-pressed and title', () => {
			setCoarsePointer(true);
			renderToolbar({ voiceSupported: true, onToggleVoiceInput: vi.fn(), isVoiceListening: true });

			const mic = screen.getByRole('button', { name: 'Stop voice input' });
			expect(mic).toHaveAttribute('aria-pressed', 'true');
		});

		it('hides the mic on fine (mouse) pointers even when supported', () => {
			setCoarsePointer(false);
			renderToolbar({ voiceSupported: true, onToggleVoiceInput: vi.fn() });

			expect(screen.queryByRole('button', { name: /voice input/ })).not.toBeInTheDocument();
		});

		it('hides the mic when speech recognition is unsupported', () => {
			setCoarsePointer(true);
			renderToolbar({ voiceSupported: false, onToggleVoiceInput: vi.fn() });

			expect(screen.queryByRole('button', { name: /voice input/ })).not.toBeInTheDocument();
		});

		it('hides the mic in terminal mode', () => {
			setCoarsePointer(true);
			renderToolbar({
				session: createInputAreaSession({ inputMode: 'terminal' }),
				isTerminalMode: true,
				voiceSupported: true,
				onToggleVoiceInput: vi.fn(),
			});

			expect(screen.queryByRole('button', { name: /voice input/ })).not.toBeInTheDocument();
		});
	});
});
