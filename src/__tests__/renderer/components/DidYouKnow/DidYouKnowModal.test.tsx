import {
	act,
	cleanup,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DidYouKnowModal } from '../../../../renderer/components/DidYouKnow';
import { LayerStackProvider, useLayerStack } from '../../../../renderer/contexts/LayerStackContext';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import * as uiSurfaces from '../../../../shared/uiSurfaces';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { buildTipOrder, DID_YOU_KNOW_TIPS } from '../../../../shared/didYouKnow';
import { formatShortcutKeys } from '../../../../renderer/utils/shortcutFormatter';
import { resetStore } from '../../../helpers';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const order = buildTipOrder(42);

describe('DidYouKnowModal', () => {
	beforeEach(() => {
		resetStore(useSettingsStore);
		resetStore(useModalStore);
		resetStore(useSessionStore);
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'reading-session', browserTabs: [] })],
			activeSessionId: 'reading-session',
		});
		useSettingsStore.setState({ didYouKnowSeed: 42 });
		vi.clearAllMocks();
	});
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it.each([{ isComposing: true }, { keyCode: 229 }])(
		'does not open a surface while confirming IME text: %o',
		(composition) => {
			const onClose = vi.fn();
			render(
				<DidYouKnowModal theme={mockTheme} isOpen startTipId="maestro-cue" onClose={onClose} />,
				{ wrapper: LayerStackProvider }
			);
			fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ...composition });
			expect(onClose).not.toHaveBeenCalled();
			expect(useModalStore.getState().isOpen('cueModal')).toBe(false);
		}
	);

	it('takes focus from the composer, wraps Tab, and releases focus in reading mode', () => {
		const composer = document.createElement('textarea');
		document.body.append(composer);
		composer.focus();
		const { unmount } = render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		const dialog = screen.getByRole('dialog');
		expect(dialog).toHaveFocus();
		composer.focus();
		expect(dialog).toHaveFocus();
		fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
		const last = document.activeElement!;
		expect(dialog.contains(last)).toBe(true);
		expect(last).not.toBe(dialog);
		fireEvent.keyDown(last, { key: 'Tab' });
		const first = document.activeElement!;
		expect(first).not.toBe(last);
		fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
		expect(last).toHaveFocus();
		fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
		composer.focus();
		expect(composer).toHaveFocus();
		fireEvent.click(screen.getByRole('button', { name: 'Back to tips' }));
		expect(dialog).toHaveFocus();
		unmount();
		composer.remove();
	});

	it.each(['missing-agent', 'missing-folder', 'ready'] as const)(
		'checks Exchange prerequisites: %s',
		(state) => {
			useNotificationStore.setState({ toasts: [] });
			useSessionStore.setState({
				sessions:
					state === 'missing-agent'
						? []
						: [
								createMockSession({
									id: 'exchange',
									autoRunFolderPath: state === 'ready' ? '/playbooks' : undefined,
								}),
							],
				activeSessionId: 'exchange',
			});
			const onClose = vi.fn();
			render(
				<DidYouKnowModal
					theme={mockTheme}
					isOpen
					startTipId="playbook-exchange"
					onClose={onClose}
				/>,
				{ wrapper: LayerStackProvider }
			);
			fireEvent.click(screen.getByRole('button', { name: 'Open Playbook Marketplace' }));
			expect(useModalStore.getState().isOpen('marketplace')).toBe(state === 'ready');
			if (state === 'ready') expect(onClose).toHaveBeenCalledOnce();
			else {
				expect(onClose).not.toHaveBeenCalled();
				expect(useNotificationStore.getState().toasts.at(-1)?.message).toMatch(
					state === 'missing-agent' ? /Select or create an agent/ : /Configure an Auto Run folder/
				);
			}
		}
	);

	it('shows a newly requested tip while already open and leaves reading mode', () => {
		const props = { theme: mockTheme, isOpen: true, onClose: vi.fn() };
		const { rerender } = render(<DidYouKnowModal {...props} startTipId="maestro-cue" />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
		expect(screen.getByRole('button', { name: 'Back to tips' })).toBeInTheDocument();
		rerender(<DidYouKnowModal {...props} startTipId="auto-run" />);
		expect(screen.getByRole('heading', { name: 'Auto Run' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Back to tips' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Previous tip' })).toBeDisabled();
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		const heading = screen.getByRole('heading', { level: 2 }).textContent;
		rerender(<DidYouKnowModal {...props} startTipId="auto-run" />);
		expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(heading);
	});

	it('draws the gallery as the frame itself, with every control inside its aperture', () => {
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		const dialog = screen.getByRole('dialog');
		// No card behind the frame: the frame art is the only background.
		expect(dialog.style.backgroundColor).toBe('');
		expect(dialog).not.toHaveClass('rounded-xl', 'shadow-2xl');
		const frame = dialog.querySelector('.dyk-frame')!;
		expect(frame.parentElement).toBe(dialog);
		const pane = frame.querySelector('.overflow-hidden > .dyk-pane')!;
		expect(pane).not.toBeNull();
		expect(pane.querySelector('header')).toHaveTextContent('Did You Know?');
		expect(pane).toContainElement(screen.getByRole('heading', { level: 2, name: order[0].title }));
		expect(pane).toContainElement(screen.getByRole('button', { name: 'Next tip' }));
		expect(pane).toContainElement(screen.getByRole('button', { name: "Don't show this again" }));
		// The frame keeps its proportions, so it is sized to the window, not resized by hand.
		expect(screen.queryByTestId('modal-resize-handle-e')).toBeNull();
	});

	it('returns to an ordinary themed card while reading the docs', () => {
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
		const dialog = screen.getByRole('dialog');
		expect(dialog.querySelector('.dyk-frame')).toBeNull();
		expect(dialog).toHaveClass('rounded-xl');
		expect(dialog).toHaveStyle({ backgroundColor: mockTheme.colors.bgMain });
		fireEvent.click(screen.getByRole('button', { name: 'Back to tips' }));
		expect(dialog.querySelector('.dyk-frame')).not.toBeNull();
	});

	describe('Show me spotlight', () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		it.each(DID_YOU_KNOW_TIPS.filter((tip) => tip.spotlightSelector))(
			'keeps its artwork and gates Show me on the live target for $id',
			(tip) => {
				const { unmount } = render(
					<DidYouKnowModal theme={mockTheme} isOpen startTipId={tip.id} onClose={vi.fn()} />,
					{ wrapper: LayerStackProvider }
				);
				const aperture = document.querySelector('.overflow-hidden > .dyk-art');
				expect(aperture?.querySelector('img, .dyk-plate')).toBeInTheDocument();
				expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
				const target = document.createElement('div');
				// Current catalog targets are data-tour attributes; fail if a new shape needs a fixture.
				const attribute = tip.spotlightSelector!.match(/^\[data-tour="([^"]+)"\]$/);
				expect(attribute).not.toBeNull();
				target.dataset.tour = attribute![1];
				vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 200, 60));
				document.body.append(target);
				try {
					act(() => vi.advanceTimersByTime(150));
					fireEvent.click(screen.getByRole('button', { name: 'Show me' }));
					expect(document.querySelector('.dyk-spotlight[data-active="true"]')).toBeInTheDocument();
					expect(aperture?.querySelector('img, .dyk-plate')).toBeInTheDocument();
					target.remove();
					act(() => vi.advanceTimersByTime(150));
					expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
					expect(aperture?.querySelector('img, .dyk-plate')).toBeInTheDocument();
				} finally {
					target.remove();
					unmount();
				}
			}
		);

		it('offers Show me only for a live, visible target and rechecks on activation', () => {
			render(
				<DidYouKnowModal
					theme={mockTheme}
					isOpen
					startTipId="cross-agent-mentions"
					onClose={vi.fn()}
				/>,
				{ wrapper: LayerStackProvider }
			);
			expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
			const target = document.createElement('div');
			target.dataset.tour = 'input-area';
			document.body.append(target);
			const rect = vi
				.spyOn(target, 'getBoundingClientRect')
				.mockReturnValue(new DOMRect(100, 100, 0, 0));
			act(() => vi.advanceTimersByTime(150));
			expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
			rect.mockReturnValue(new DOMRect(-300, 100, 200, 60));
			act(() => vi.advanceTimersByTime(150));
			expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
			rect.mockReturnValue(new DOMRect(100, 100, 200, 60));
			target.style.visibility = 'hidden';
			act(() => vi.advanceTimersByTime(150));
			expect(screen.queryByRole('button', { name: 'Show me' })).toBeNull();
			target.style.visibility = '';
			act(() => vi.advanceTimersByTime(150));
			const button = screen.getByRole('button', { name: 'Show me' });
			target.remove();
			fireEvent.click(button);
			expect(document.querySelector('.dyk-spotlight[data-active="true"]')).toBeNull();
		});

		it('cuts a live hole, moves an overlapping card, times out and passes clicks and keys through', () => {
			const onTargetClick = vi.fn();
			const { unmount } = render(
				<>
					<button data-tour="input-area" onClick={onTargetClick}>
						Target
					</button>
					<DidYouKnowModal
						theme={mockTheme}
						isOpen
						startTipId="cross-agent-mentions"
						onClose={vi.fn()}
					/>
				</>,
				{ wrapper: LayerStackProvider }
			);
			const target = screen.getByText('Target');
			const rect = vi
				.spyOn(target, 'getBoundingClientRect')
				.mockReturnValue(new DOMRect(300, 300, 200, 60));
			const dialog = screen.getByRole('dialog');
			vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 200, 600, 400));
			act(() => vi.advanceTimersByTime(150));
			fireEvent.click(screen.getByRole('button', { name: 'Show me' }));
			const overlay = document.querySelector('.dyk-spotlight')!;
			expect(overlay).toHaveAttribute('data-active', 'true');
			expect(overlay.firstElementChild?.getAttribute('style')).toContain('polygon(');
			expect(dialog).toHaveAttribute('aria-modal', 'false');
			expect(dialog.style.transform).toBe('none');
			expect(dialog.style.top).toBe('376px');
			rect.mockReturnValue(new DOMRect(300, 310, 200, 60));
			act(() => vi.advanceTimersByTime(150));
			expect(document.querySelector('.dyk-spotlight-ring')).toHaveStyle({ top: '302px' });
			act(() => vi.advanceTimersByTime(2350));
			expect(overlay).toHaveAttribute('data-active', 'false');
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog.style.transform).toBe('');
			fireEvent.click(screen.getByRole('button', { name: 'Show me' }));
			fireEvent.click(target);
			expect(onTargetClick).toHaveBeenCalledOnce();
			expect(overlay).toHaveAttribute('data-active', 'false');
			fireEvent.click(screen.getByRole('button', { name: 'Show me' }));
			expect(fireEvent.keyDown(target, { key: 'a' })).toBe(true);
			expect(overlay).toHaveAttribute('data-active', 'false');
			fireEvent.click(screen.getByRole('button', { name: 'Show me' }));
			rect.mockReturnValue(new DOMRect());
			act(() => vi.advanceTimersByTime(150));
			expect(document.querySelector('.dyk-spotlight')).toBeNull();
			unmount();
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	it('docks a nonmodal compact controller and restores the gallery without closing docs', () => {
		const { result } = renderHook(() => useLayerStack(), {
			wrapper: ({ children }) => (
				<LayerStackProvider>
					<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />
					{children}
				</LayerStackProvider>
			),
		});
		const dialog = screen.getByRole('dialog');
		expect(result.current.getTopLayer()).toMatchObject({
			blocksLowerLayers: true,
			capturesFocus: true,
		});
		fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
		expect(dialog).toHaveAttribute('aria-modal', 'false');
		expect(dialog.parentElement).toHaveAttribute('data-reading', 'true');
		expect(result.current.layerCount).toBe(1);
		expect(result.current.getTopLayer()).toMatchObject({
			blocksLowerLayers: false,
			capturesFocus: false,
			focusTrap: 'none',
			blocksAppShortcuts: false,
		});
		expect(dialog.querySelector('img')).toBeNull();
		expect(screen.getByText(order[0].headline)).toBeInTheDocument();
		expect(screen.queryByText(order[0].summary)).toBeNull();
		expect(screen.queryByRole('button', { name: "Don't show this again" })).toBeNull();
		expect(screen.queryByRole('button', { name: /^(Open|Turn on) / })).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		expect(screen.getByText(`2 of ${order.length}`)).toBeInTheDocument();
		expect(useSessionStore.getState().sessions[0].browserTabs![0].title).toBe(order[1].title);
		fireEvent.click(screen.getByRole('button', { name: 'Previous tip' }));
		const tabs = useSessionStore.getState().sessions[0].browserTabs;
		fireEvent.click(screen.getByRole('button', { name: 'Back to tips' }));
		expect(dialog).toHaveAttribute('aria-modal', 'true');
		expect(dialog.parentElement).toHaveAttribute('data-reading', 'false');
		expect(dialog.querySelector('img')).not.toBeNull();
		expect(screen.getByText(order[0].summary)).toBeInTheDocument();
		expect(result.current.getTopLayer()).toMatchObject({
			blocksLowerLayers: true,
			capturesFocus: true,
		});
		expect(useSessionStore.getState().sessions[0].browserTabs).toBe(tabs);
	});

	it('keeps docked controls keyboard accessible without consuming page keys or native button activation', async () => {
		const onClose = vi.fn();
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		const readMore = screen.getByRole('button', { name: 'Read more' });
		expect(fireEvent.keyDown(readMore, { key: 'Enter' })).toBe(true);
		fireEvent.click(readMore);
		expect(fireEvent.keyDown(window, { key: 'ArrowRight' })).toBe(true);
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		const next = screen.getByRole('button', { name: 'Next tip' });
		next.focus();
		expect(next).toHaveFocus();
		fireEvent.keyDown(next, { key: 'ArrowRight' });
		expect(screen.getByRole('heading', { name: order[1].title })).toBeInTheDocument();
		expect(fireEvent.keyDown(next, { key: 'Enter' })).toBe(true);
		expect(fireEvent.keyDown(next, { key: ' ' })).toBe(true);
		fireEvent.keyDown(next, { key: 'ArrowLeft' });
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	});

	it('does not render, persist seen tips, or capture Escape while closed', () => {
		const onClose = vi.fn();
		render(<DidYouKnowModal theme={mockTheme} isOpen={false} onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual([]);
		expect(window.maestro.settings.set).not.toHaveBeenCalled();
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).not.toHaveBeenCalled();
	});

	it('portals the frame and placard with a stable disabled Back control', () => {
		const { container } = render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		expect(container).toBeEmptyDOMElement();
		const dialog = screen.getByRole('dialog', { name: 'Did You Know' });
		expect(dialog).toHaveAttribute('aria-modal', 'true');
		expect(dialog.parentElement).toHaveClass('select-none');
		expect(dialog.querySelector('img')).toHaveAttribute('aria-hidden', 'true');
		expect(screen.getByText(`1 of ${order.length}`)).toBeInTheDocument();
		const back = screen.getByRole('button', { name: 'Previous tip' });
		expect(back).toBeDisabled();
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		expect(screen.getByRole('heading', { name: order[1].title })).toBeInTheDocument();
		expect(back).toBeEnabled();
		fireEvent.click(back);
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		expect(back).toBeDisabled();
	});

	it('navigates with arrows while bounding Back to this session', () => {
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.keyDown(window, { key: 'ArrowLeft' });
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(screen.getByRole('heading', { name: order[1].title })).toBeInTheDocument();
		fireEvent.keyDown(window, { key: 'ArrowLeft' });
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(screen.getByRole('heading', { name: order[1].title })).toBeInTheDocument();
	});

	it('cross-fades only artwork and copy, with direction shared by clicks and keys', () => {
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		const dialog = screen.getByRole('dialog');
		const frame = dialog.querySelector('.dyk-frame')!;
		expect(dialog.querySelector('.dyk-enter')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		expect(dialog.querySelectorAll('.dyk-enter')).toHaveLength(2);
		expect(dialog.querySelectorAll('.dyk-exit')).toHaveLength(2);
		for (const entry of dialog.querySelectorAll('.dyk-enter, .dyk-exit')) {
			expect(entry).toHaveAttribute('data-direction', 'next');
		}
		expect(dialog.querySelector('.dyk-copy.dyk-exit')).toHaveAttribute('inert');
		expect(dialog.querySelector('.dyk-copy.dyk-exit')).toHaveAttribute('aria-hidden', 'true');
		fireEvent.keyDown(window, { key: 'ArrowLeft' });
		for (const entry of dialog.querySelectorAll('.dyk-enter, .dyk-exit')) {
			expect(entry).toHaveAttribute('data-direction', 'back');
		}
		expect(dialog.querySelector('.dyk-frame')).toBe(frame);
		expect(frame).not.toHaveClass('dyk-enter', 'dyk-exit');
		// Reversing again before the animation ends leaves only one outgoing pair.
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(dialog.querySelectorAll('.dyk-exit')).toHaveLength(2);
		expect(dialog.querySelector('.dyk-copy.dyk-enter')).toHaveAttribute('data-tip-id', order[1].id);
	});

	it('holds only the current placard, plus the outgoing one while it fades', () => {
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		const stack = screen.getByRole('dialog').querySelector('.dyk-copy-stack')!;
		// The frame fixes the height: no placard is reserved for tips not on screen.
		expect(stack.querySelectorAll('.dyk-copy')).toHaveLength(1);
		expect(stack.querySelector('.dyk-copy')).toHaveAttribute('data-tip-id', order[0].id);
		expect(stack.querySelector('.dyk-copy')).not.toHaveAttribute('aria-hidden');
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		const cards = stack.querySelectorAll('.dyk-copy');
		expect([...cards].map((card) => card.getAttribute('data-tip-id'))).toEqual([
			order[0].id,
			order[1].id,
		]);
		expect(cards[0]).toHaveAttribute('aria-hidden', 'true');
		expect(cards[0]).toHaveAttribute('inert');
		expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
		expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual([order[0].id, order[1].id]);
	});

	it('skips both transition layers when reduced motion is requested, including after opening', () => {
		const media = window.matchMedia('(prefers-reduced-motion: reduce)');
		const matchMedia = vi.spyOn(window, 'matchMedia');
		matchMedia.mockReturnValue({ ...media, matches: false });
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		matchMedia.mockReturnValue({ ...media, matches: true });
		fireEvent.keyDown(window, { key: 'ArrowLeft' });
		expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		expect(screen.getByRole('dialog').querySelector('.dyk-enter, .dyk-exit')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		expect(screen.getByRole('heading', { name: order[1].title })).toBeInTheDocument();
		expect(screen.getByRole('dialog').querySelector('.dyk-enter, .dyk-exit')).toBeNull();
	});

	it('uses Enter for the current primary action and leaves actionless tips alone', () => {
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		const onClose = vi.fn();
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		// The first pinned tip has no surface; the second is Cue.
		expect(screen.queryByRole('button', { name: /^(Open|Turn on) / })).toBeNull();
		expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(true);
		expect(openModal).not.toHaveBeenCalled();
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(false);
		expect(onClose).toHaveBeenCalledOnce();
		expect(openModal).toHaveBeenCalledExactlyOnceWith('cueModal');
	});

	// The card takes focus at launch, possibly mid-typing in the composer. A
	// stray Enter there must never switch an Encore Feature on.
	it('does not turn an Encore Feature on from a bare Enter', () => {
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		const onClose = vi.fn();
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: false },
		});
		render(
			<DidYouKnowModal theme={mockTheme} isOpen startTipId="maestro-cue" onClose={onClose} />,
			{
				wrapper: LayerStackProvider,
			}
		);
		expect(screen.getByRole('button', { name: 'Turn on Maestro Cue' })).toBeInTheDocument();
		expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(true);
		expect(useSettingsStore.getState().encoreFeatures.maestroCue).toBe(false);
		expect(onClose).not.toHaveBeenCalled();
		expect(openModal).not.toHaveBeenCalled();
	});

	it('yields arrows, Enter, and Escape to a higher layer, then resumes after removal', async () => {
		const onClose = vi.fn();
		const onEscape = vi.fn();
		const { result } = renderHook(() => useLayerStack(), {
			wrapper: ({ children }) => (
				<LayerStackProvider>
					<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />
					{children}
				</LayerStackProvider>
			),
		});
		let layerId: string;
		act(() => {
			layerId = result.current.registerLayer({
				type: 'modal',
				priority: MODAL_PRIORITIES.DID_YOU_KNOW + 1,
				onEscape,
				blocksLowerLayers: true,
				capturesFocus: true,
				focusTrap: 'none',
			});
		});
		for (const key of ['ArrowLeft', 'ArrowRight', 'Enter']) {
			expect(fireEvent.keyDown(window, { key })).toBe(true);
		}
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(onEscape).toHaveBeenCalledOnce());
		expect(onClose).not.toHaveBeenCalled();
		act(() => result.current.unregisterLayer(layerId));
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(screen.getByRole('heading', { name: order[1].title })).toBeInTheDocument();
	});

	it('ignores modified, composing, prevented, and text-entry keys and cleans up on close', () => {
		const onClose = vi.fn();
		const { rerender } = render(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		for (const options of [
			{ ctrlKey: true },
			{ metaKey: true },
			{ altKey: true },
			{ shiftKey: true },
			{ isComposing: true },
		]) {
			expect(fireEvent.keyDown(window, { key: 'ArrowRight', ...options })).toBe(true);
		}
		const prevented = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });
		prevented.preventDefault();
		fireEvent(window, prevented);
		const input = document.createElement('input');
		screen.getByRole('dialog').append(input);
		fireEvent.keyDown(input, { key: 'ArrowRight' });
		fireEvent.keyDown(input, { key: 'Enter' });
		expect(screen.getByRole('heading', { name: order[0].title })).toBeInTheDocument();
		expect(onClose).not.toHaveBeenCalled();
		rerender(<DidYouKnowModal theme={mockTheme} isOpen={false} onClose={onClose} />);
		expect(fireEvent.keyDown(window, { key: 'ArrowRight' })).toBe(true);
		expect(fireEvent.keyDown(window, { key: 'Enter' })).toBe(true);
		expect(onClose).not.toHaveBeenCalled();
	});

	it('starts a new session with startTipId after closing and reopening', () => {
		const onClose = vi.fn();
		const { rerender } = render(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		rerender(<DidYouKnowModal theme={mockTheme} isOpen={false} onClose={onClose} />);
		rerender(
			<DidYouKnowModal theme={mockTheme} isOpen startTipId={order[3].id} onClose={onClose} />
		);
		expect(screen.getByRole('heading', { name: order[3].title })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Previous tip' })).toBeDisabled();
	});

	it('closes through both the shared button and the layer Escape handler', async () => {
		const onClose = vi.fn();
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.click(screen.getByRole('button', { name: 'Close (Esc)' }));
		expect(onClose).toHaveBeenCalledTimes(1);
		fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
	});

	it('persists permanent dismissal through rotation and closes', () => {
		const onClose = vi.fn();
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.click(screen.getByRole('button', { name: "Don't show this again" }));
		expect(useSettingsStore.getState().didYouKnowEnabled).toBe(false);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it('passes live presentation settings to the copy and shows only applicable actions', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: false },
		});
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(screen.getByText('Encore')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Turn on Maestro Cue' })).toBeEnabled();
		expect(screen.getByRole('button', { name: 'Read more' })).toBeEnabled();
		const binding = { id: 'openCue', label: 'Cue', keys: ['Alt', 'j'] };
		act(() =>
			useSettingsStore.setState({
				shortcuts: { openCue: binding },
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
			})
		);
		expect(
			document.querySelector('[data-tip-id="maestro-cue"] [data-shortcut-keys]')
		).toHaveTextContent(formatShortcutKeys(binding.keys));
		expect(screen.queryByText('Encore')).toBeNull();
		expect(screen.getByRole('button', { name: 'Open Maestro Cue' })).toBeEnabled();
		fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		expect(screen.queryByRole('button', { name: 'Open Maestro Cue' })).toBeNull();
		const withoutDocsIndex = order.findIndex((tip) => !tip.docsSlug);
		expect(withoutDocsIndex).toBeGreaterThan(2);
		for (let index = 2; index < withoutDocsIndex; index++) {
			fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
		}
		expect(screen.queryByRole('button', { name: 'Read more' })).toBeNull();
	});

	it('enables the Encore flag without resetting others, then closes before opening', () => {
		const features = {
			...useSettingsStore.getState().encoreFeatures,
			maestroCue: false,
			directorNotes: true,
			symphony: true,
		};
		useSettingsStore.setState({ encoreFeatures: features });
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		const onClose = vi.fn(() => {
			expect(useSettingsStore.getState().encoreFeatures.maestroCue).toBe(true);
			expect(openModal).not.toHaveBeenCalled();
		});
		render(
			<DidYouKnowModal theme={mockTheme} isOpen startTipId="maestro-cue" onClose={onClose} />,
			{
				wrapper: LayerStackProvider,
			}
		);
		fireEvent.click(screen.getByRole('button', { name: 'Turn on Maestro Cue' }));
		expect(useSettingsStore.getState().encoreFeatures).toEqual({ ...features, maestroCue: true });
		expect(window.maestro.settings.set).toHaveBeenCalledWith('encoreFeatures', {
			...features,
			maestroCue: true,
		});
		expect(onClose).toHaveBeenCalledOnce();
		expect(openModal).toHaveBeenCalledExactlyOnceWith('cueModal');
	});

	it('opens an enabled Encore surface without rewriting settings', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: true },
		});
		const setEncoreFeatures = vi.spyOn(useSettingsStore.getState(), 'setEncoreFeatures');
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		const onClose = vi.fn(() => expect(openModal).not.toHaveBeenCalled());
		render(
			<DidYouKnowModal theme={mockTheme} isOpen startTipId="maestro-cue" onClose={onClose} />,
			{
				wrapper: LayerStackProvider,
			}
		);
		fireEvent.click(screen.getByRole('button', { name: 'Open Maestro Cue' }));
		expect(setEncoreFeatures).not.toHaveBeenCalled();
		expect(onClose).toHaveBeenCalledOnce();
		expect(openModal).toHaveBeenCalledExactlyOnceWith('cueModal');
	});

	it('uses the registered label and modal id for a regular surface', () => {
		const tip = order.find((entry) => entry.surface === 'shortcuts')!;
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		const onClose = vi.fn(() => expect(openModal).not.toHaveBeenCalled());
		render(<DidYouKnowModal theme={mockTheme} isOpen startTipId={tip.id} onClose={onClose} />, {
			wrapper: LayerStackProvider,
		});
		fireEvent.click(screen.getByRole('button', { name: 'Open Keyboard Shortcuts' }));
		expect(onClose).toHaveBeenCalledOnce();
		expect(openModal).toHaveBeenCalledExactlyOnceWith('shortcutsHelp');
	});

	it.each(['missing', 'blocked'] as const)('hides the action for a %s surface', (kind) => {
		const cue = uiSurfaces.resolveUiSurface('cue')!;
		vi.spyOn(uiSurfaces, 'resolveUiSurface').mockReturnValue(
			kind === 'missing' ? null : { ...cue, encore: 'symphony' }
		);
		useSettingsStore.setState({
			encoreFeatures: {
				...useSettingsStore.getState().encoreFeatures,
				maestroCue: false,
				symphony: false,
			},
		});
		render(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />, {
			wrapper: LayerStackProvider,
		});
		expect(screen.queryByRole('button', { name: /^(Open|Turn on) / })).toBeNull();
	});
});
