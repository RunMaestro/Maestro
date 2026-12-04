/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { QueuedItemsList } from '../../../renderer/components/QueuedItemsList';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useRetryStore, type RetryEntry } from '../../../renderer/stores/retryStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { mockTheme } from '../../helpers/mockTheme';
import type { QueuedItem } from '../../../renderer/types';
import { renderCallbackPrompt } from '../../../main/dispatch-callbacks/dispatch-callback-prompt';
import { getSteerEligibility } from '../../../renderer/utils/executionQueue';
import { mirrorQueuedItem } from '../../../renderer/utils/peerMirrorView';
import { createMockAITab, createMockSession } from '../../helpers';

function item(overrides: Partial<QueuedItem> = {}): QueuedItem {
	return {
		id: 'q1',
		timestamp: 0,
		tabId: 'tab-1',
		type: 'message',
		text: 'a queued message',
		...overrides,
	};
}

function setup(overrides: Record<string, unknown> = {}) {
	const props = {
		executionQueue: [item()],
		theme: mockTheme,
		onRemoveQueuedItem: vi.fn(),
		onTogglePauseQueuedItem: vi.fn(),
		...overrides,
	};
	// The confirmation modals register with the layer stack, so the provider has to
	// be in the tree for any test that opens one.
	const utils = render(
		<LayerStackProvider>
			<QueuedItemsList {...(props as any)} />
		</LayerStackProvider>
	);
	return { ...props, ...utils };
}

describe('QueuedItemsList pause/hold', () => {
	it('renders a Hold button and fires onTogglePauseQueuedItem for a runnable item', () => {
		const props = setup();
		fireEvent.click(screen.getByTitle(/Hold this message/i));
		expect(props.onTogglePauseQueuedItem).toHaveBeenCalledWith('q1');
	});

	it('shows the HELD badge and a Resume control for a paused item', () => {
		const props = setup({ executionQueue: [item({ paused: true })] });
		expect(screen.getByText('HELD')).toBeTruthy();
		fireEvent.click(screen.getByTitle(/Resume this message/i));
		expect(props.onTogglePauseQueuedItem).toHaveBeenCalledWith('q1');
	});

	it('says why a message waits on a translation review and opens it from the card', () => {
		const held = item({
			paused: true,
			translationHold: { provider: 'codex', reason: 'Review context translation first.' },
		});
		const onReviewTranslation = vi.fn();
		setup({ executionQueue: [held], onReviewTranslation });
		// With toasts off this card is the only place the hold shows, so it says why in words.
		expect(screen.getByText('NEEDS TRANSLATION REVIEW')).toBeTruthy();
		expect(screen.getByTestId('queued-translation-hold-reason')).toHaveTextContent(
			'Review context translation first.'
		);
		fireEvent.click(screen.getByTestId('queued-review-translation'));
		expect(onReviewTranslation).toHaveBeenCalledWith(held);
	});

	it('offers no review for an item that is not held on one', () => {
		setup({ executionQueue: [item({ paused: true })], onReviewTranslation: vi.fn() });
		expect(screen.queryByTestId('queued-review-translation')).toBeNull();
		expect(screen.queryByText('NEEDS TRANSLATION REVIEW')).toBeNull();
	});

	it('explains when an item is waiting for the connection', () => {
		setup({ executionQueue: [item({ waitingForConnection: true })] });
		expect(screen.getByText('WAITING FOR CONNECTION')).toHaveAttribute(
			'title',
			'This message will run after Maestro reconnects'
		);
	});

	it('says why every item waits while the agent is still moved onto a host (R3)', () => {
		const note =
			'Waiting to bring this agent back from gpu: timed out. Maestro tries again every 5 minutes. Its messages wait in its queue.';
		const { rerender } = setup({ waitingNote: note });
		expect(screen.getByTestId('queued-waiting-note')).toHaveTextContent(note);
		rerender(
			<LayerStackProvider>
				<QueuedItemsList executionQueue={[item()]} theme={mockTheme} />
			</LayerStackProvider>
		);
		expect(screen.queryByTestId('queued-waiting-note')).toBeNull();
	});

	it('omits the hold control when no toggle handler is provided', () => {
		setup({ onTogglePauseQueuedItem: undefined });
		expect(screen.queryByTitle(/Hold this message/i)).toBeNull();
		expect(screen.queryByText('HELD')).toBeNull();
	});
});

describe('QueuedItemsList merge into the message above', () => {
	const MERGE_TITLE = /Merge into the message above/i;

	it('offers Merge on every card below another message', () => {
		setup({
			executionQueue: [item({ id: 'q1' }), item({ id: 'q2' }), item({ id: 'q3' })],
			onMergeQueuedItem: vi.fn(),
		});
		expect(screen.getAllByTitle(MERGE_TITLE)).toHaveLength(2);
	});

	it('confirms with both messages shown and Merge focused before merging', async () => {
		const onMergeQueuedItem = vi.fn();
		setup({
			executionQueue: [
				item({ id: 'q1', text: 'first message' }),
				item({ id: 'q2', text: 'second message' }),
			],
			onMergeQueuedItem,
		});
		fireEvent.click(screen.getByTitle(MERGE_TITLE));

		// Nothing merges until the user accepts.
		expect(onMergeQueuedItem).not.toHaveBeenCalled();
		expect(screen.getByText('Merge Queued Messages?')).toBeInTheDocument();
		expect(screen.getAllByText('first message').length).toBeGreaterThan(1);
		expect(screen.getAllByText('second message').length).toBeGreaterThan(1);
		expect(screen.getByText(/can't be undone/i)).toBeInTheDocument();

		const confirm = screen.getByRole('button', { name: 'Merge' });
		// The modal focuses Merge on the next frame, so Enter accepts.
		await waitFor(() => expect(document.activeElement).toBe(confirm));
		fireEvent.click(confirm);
		expect(onMergeQueuedItem).toHaveBeenCalledWith('q2');
		expect(screen.queryByText('Merge Queued Messages?')).toBeNull();
	});

	it('cancelling the confirmation leaves the queue alone', () => {
		const onMergeQueuedItem = vi.fn();
		setup({ executionQueue: [item({ id: 'q1' }), item({ id: 'q2' })], onMergeQueuedItem });
		fireEvent.click(screen.getByTitle(MERGE_TITLE));
		fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(onMergeQueuedItem).not.toHaveBeenCalled();
		expect(screen.queryByText('Merge Queued Messages?')).toBeNull();
	});

	it('hides Merge when the card above is a command or another tab', () => {
		setup({
			executionQueue: [
				item({ id: 'q1', type: 'command', command: '/commit' }),
				item({ id: 'q2' }),
				item({ id: 'q3', tabId: 'tab-2' }),
			],
			onMergeQueuedItem: vi.fn(),
		});
		expect(screen.queryByTitle(MERGE_TITLE)).toBeNull();
	});

	it('omits Merge when no handler is wired', () => {
		setup({ executionQueue: [item({ id: 'q1' }), item({ id: 'q2' })] });
		expect(screen.queryByTitle(MERGE_TITLE)).toBeNull();
	});

	// A local and an SSH agent's cards are this machine's queue; a hosted agent's are its host's
	// (`hostQueued`). Merge reads the same and hands the same id up in all three: only where the
	// merge runs differs (`mergeQueuedItemIntoAbove` routes a host item to the host).
	it.each([
		['local', undefined],
		['SSH', undefined],
		['hosted', true],
	] as const)('%s: offers Merge on the same cards', async (_mode, hostQueued) => {
		const onMergeQueuedItem = vi.fn();
		setup({
			executionQueue: [
				item({ id: 'q1', hostQueued }),
				item({ id: 'q2', tabId: 'tab-2', hostQueued }),
				item({ id: 'q3', hostQueued }),
			],
			onMergeQueuedItem,
			activeTabId: 'tab-1',
		});
		expect(screen.getAllByTitle(MERGE_TITLE)).toHaveLength(1);
		fireEvent.click(screen.getByTitle(MERGE_TITLE));
		fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
		expect(onMergeQueuedItem).toHaveBeenCalledWith('q3');
	});
});

describe('QueuedItemsList held-for-retry badge', () => {
	afterEach(() => {
		act(() => useRetryStore.setState({ retries: {} }));
	});

	function holdForRetry(heldItemId: string) {
		const entry = {
			sessionId: 's1',
			tabId: 'tab-1',
			key: 's1:tab-1',
			outageId: 'o1',
			strategy: 'token-exhaustion',
			mode: 'resend',
			status: 'scheduled',
			attempt: 0,
			startedAt: 0,
			nextRetryAt: 1,
			lastMessage: 'limit',
			heldItemId,
		} as RetryEntry;
		act(() => useRetryStore.setState({ retries: { [entry.key]: entry } }));
	}

	it('labels the parked failed turn, and only that item', () => {
		setup({ executionQueue: [item({ id: 'failed' }), item({ id: 'next', text: 'follow-up' })] });
		expect(screen.queryByTestId('held-for-retry-badge')).toBeNull();

		holdForRetry('failed');
		const badges = screen.getAllByTestId('held-for-retry-badge');
		expect(badges).toHaveLength(1);
		expect(badges[0]).toHaveAttribute('title', expect.stringMatching(/not a second copy/));
	});

	it('drops the label once the outage entry is gone', () => {
		setup({ executionQueue: [item({ id: 'failed' })] });
		holdForRetry('failed');
		expect(screen.getByTestId('held-for-retry-badge')).toBeTruthy();
		act(() => useRetryStore.setState({ retries: {} }));
		expect(screen.queryByTestId('held-for-retry-badge')).toBeNull();
	});
});

describe('QueuedItemsList force-send shortcut gate', () => {
	// Shape the Force Send button/shortcut needs: this tab idle, another tab busy.
	const forceSendProps = {
		forcedParallelEnabled: true,
		onForceSendQueuedItem: vi.fn(),
		// Full eligibility, not the narrowed busy-context this used to pass. The
		// inline card no longer re-derives "can I force this?" - main's fix made
		// both surfaces read one decision, so the fixture has to supply it.
		getForceSendContext: () => ({
			targetTabBusy: false,
			otherBusyTabs: [{ id: 'tab-2', displayName: 'Tab 2' }],
			requiresParallel: true,
			canForce: true,
			blockedReason: undefined,
		}),
		activeTabId: 'tab-1',
	};

	function fireShortcut() {
		act(() => {
			window.dispatchEvent(new CustomEvent('maestro:triggerForceSendQueued'));
		});
	}

	it('opens the confirmation when the list answers the shortcut (single-view default)', () => {
		setup(forceSendProps);
		expect(screen.queryByText('Force Send Message?')).toBeNull();
		fireShortcut();
		expect(screen.getByText('Force Send Message?')).toBeInTheDocument();
	});

	it('draws the confirmation outside the list, so the Main Panel cannot clip its buttons', () => {
		// In place, a phone drew the card under the composer with Force Send hidden.
		const { container } = setup(forceSendProps);
		fireShortcut();
		const title = screen.getByText('Force Send Message?');
		expect(container.contains(title)).toBe(false);
		expect(document.body.contains(title)).toBe(true);
		// The card's own Force Send stays in the list; the dialog's confirm is outside it.
		const confirm = screen
			.getAllByRole('button', { name: 'Force Send' })
			.filter((button) => !container.contains(button));
		expect(confirm).toHaveLength(1);
	});

	it('ignores the shortcut when disabled, so only one tiled pane can respond', () => {
		setup({ ...forceSendProps, shortcutEnabled: false });
		fireShortcut();
		// The per-item button is still there; the confirmation modal is not.
		// The tooltip copy now comes from getForceSendTitle and varies with the
		// eligibility, so match on the parallel-send wording this fixture produces
		// rather than the old fixed "Force send this message now".
		expect(screen.getByTitle(/Send now, running in parallel/i)).toBeInTheDocument();
		expect(screen.queryByText('Force Send Message?')).toBeNull();
	});
});

describe('QueuedItemsList steer button', () => {
	it('steers an eligible item on click', () => {
		const onSteerQueuedItem = vi.fn();
		setup({ onSteerQueuedItem, getSteerContext: () => ({ canSteer: true }) });
		const button = screen.getByText('Steer').closest('button')!;
		expect(button).toHaveAttribute('aria-disabled', 'false');
		fireEvent.click(button);
		expect(onSteerQueuedItem).toHaveBeenCalledWith('q1');
	});

	it('dims the button for an item with images, explains why, and ignores the click', () => {
		const onSteerQueuedItem = vi.fn();
		setup({
			onSteerQueuedItem,
			getSteerContext: () => ({ canSteer: false, blockedReason: 'has-images' }),
		});
		const button = screen.getByText('Steer').closest('button')!;
		expect(button).toHaveAttribute('aria-disabled', 'true');
		expect(button.getAttribute('title')).toContain('Remove the image');
		fireEvent.click(button);
		expect(onSteerQueuedItem).not.toHaveBeenCalled();
	});

	it('hides the button for a reason the card cannot fix', () => {
		setup({
			onSteerQueuedItem: vi.fn(),
			getSteerContext: () => ({ canSteer: false, blockedReason: 'tab-not-working' }),
		});
		expect(screen.queryByText('Steer')).toBeNull();
	});

	// The real eligibility, not a stub: a hosted agent's record keeps its SSH remote, but its host
	// runs the turn on its own machine, so its card steers exactly as a local agent's does. Only
	// where the steer runs differs (`steerQueuedItem` routes a host item to the host).
	it.each([
		['local', undefined, undefined],
		['hosted', 'remote-1', true],
	] as const)('%s: a busy tab offers the same live Steer', (_mode, sshRemoteId, hostQueued) => {
		const session = createMockSession({
			state: 'busy',
			activeTabId: 'tab-1',
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
			claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
			...(sshRemoteId ? { sshRemoteId } : {}),
		});
		const onSteerQueuedItem = vi.fn();
		setup({
			executionQueue: [item({ hostQueued })],
			onSteerQueuedItem,
			getSteerContext: (queued: QueuedItem) => getSteerEligibility(session, queued),
		});
		const button = screen.getByText('Steer').closest('button')!;
		expect(button).toHaveAttribute('aria-disabled', 'false');
		fireEvent.click(button);
		expect(onSteerQueuedItem).toHaveBeenCalledWith('q1');
	});
});

describe('QueuedItemsList drag-to-reorder', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const twoItems = [item({ id: 'q1', text: 'first' }), item({ id: 'q2', text: 'second' })];

	it('does not enable drag without a reorder handler', () => {
		const { container } = setup({ executionQueue: twoItems });
		const cards = container.querySelectorAll('.group.select-none');
		expect(cards.length).toBe(2);
		cards.forEach((card) => expect(card).not.toHaveStyle({ cursor: 'grab' }));
		// No drag handle dots when not draggable.
		expect(container.querySelector('.absolute.left-1')).toBeNull();
	});

	it('does not enable drag with only one item', () => {
		const { container } = setup({ executionQueue: [item()], onReorderItems: vi.fn() });
		const card = container.querySelector('.group.select-none');
		expect(card).not.toHaveStyle({ cursor: 'grab' });
		expect(container.querySelector('.absolute.left-1')).toBeNull();
	});

	it('enables drag (grab cursor, handle, drop zones) with a handler and multiple items', () => {
		const { container } = setup({ executionQueue: twoItems, onReorderItems: vi.fn() });
		const cards = container.querySelectorAll('.group.select-none');
		expect(cards.length).toBe(2);
		cards.forEach((card) => expect(card).toHaveStyle({ cursor: 'grab' }));
		// Drag handle is present (hidden until hover/grab via opacity).
		expect(container.querySelector('.absolute.left-1')).toBeInTheDocument();
		// n + 1 drop zones for n items.
		expect(container.querySelectorAll('.relative.h-1').length).toBe(3);
	});

	it('fires onReorderItems after a press-hold drag onto a later drop zone', () => {
		vi.useFakeTimers();
		const onReorderItems = vi.fn();
		const { container } = setup({ executionQueue: twoItems, onReorderItems });

		const firstCard = container.querySelectorAll('.group.select-none')[0];
		// Press and hold past the drag-initiation delay.
		fireEvent.mouseDown(firstCard, { button: 0 });
		// The drag starts after a press-hold delay; advancing the timer fires a
		// state update, so flush it inside act().
		act(() => {
			vi.advanceTimersByTime(200);
		});

		// Hover the final drop zone (gap after the last item) to set the drop target.
		const dropZones = container.querySelectorAll('.relative.h-1');
		fireEvent.mouseEnter(dropZones[dropZones.length - 1]);

		// Release to commit the reorder. The global mouseup listener completes it.
		fireEvent.mouseUp(window);

		// Item 0 dropped after item 1 → splice destination index 1.
		expect(onReorderItems).toHaveBeenCalledWith(0, 1);
	});

	// A hosted agent's cards are its host's queue (`hostQueued`); the drag reads and reports the
	// same in all three modes, and `reorderQueuedItems` routes a host item's move to the host.
	it.each([
		['local', undefined],
		['SSH', undefined],
		['hosted', true],
	] as const)('%s: offers the same drag and reports the same move', (_mode, hostQueued) => {
		vi.useFakeTimers();
		const onReorderItems = vi.fn();
		const { container } = setup({
			executionQueue: twoItems.map((queued) => ({ ...queued, hostQueued })),
			onReorderItems,
		});
		const cards = container.querySelectorAll('.group.select-none');
		cards.forEach((card) => expect(card).toHaveStyle({ cursor: 'grab' }));
		fireEvent.mouseDown(cards[0], { button: 0 });
		act(() => {
			vi.advanceTimersByTime(200);
		});
		const dropZones = container.querySelectorAll('.relative.h-1');
		fireEvent.mouseEnter(dropZones[dropZones.length - 1]);
		fireEvent.mouseUp(window);
		expect(onReorderItems).toHaveBeenCalledWith(0, 1);
	});

	it('does not start a drag when pressing an action button', () => {
		vi.useFakeTimers();
		const onReorderItems = vi.fn();
		setup({ executionQueue: twoItems, onReorderItems });

		const holdButton = screen.getAllByTitle(/Hold this message/i)[0];
		fireEvent.mouseDown(holdButton, { button: 0 });
		vi.advanceTimersByTime(200);
		fireEvent.mouseUp(window);

		expect(onReorderItems).not.toHaveBeenCalled();
	});
});

/**
 * The edit-message modal is opened from two places: the pencil on a queued row,
 * and the "Edit Last Queued Message" shortcut, which has no path into this
 * component. Both go through `uiStore.editingQueuedItemId`, so these tests drive
 * the store rather than the component's internals.
 */
describe('QueuedItemsList edit modal', () => {
	const editable = item({ id: 'q1', text: 'a queued message' });

	function renderList(queue: QueuedItem[] = [editable]) {
		const onEditQueuedItem = vi.fn(async () => ({ saved: true as const }));
		const utils = render(
			<LayerStackProvider>
				<QueuedItemsList
					executionQueue={queue}
					theme={mockTheme}
					onEditQueuedItem={onEditQueuedItem}
				/>
			</LayerStackProvider>
		);
		return { onEditQueuedItem, ...utils };
	}

	beforeEach(() => {
		useUIStore.getState().setEditingQueuedItemId(null);
	});

	afterEach(() => {
		useUIStore.getState().setEditingQueuedItemId(null);
	});

	// A local and an SSH agent's cards are this machine's queue; a hosted agent's are its host's
	// (`hostQueued`). Edit reads the same and hands the same patch up in all three: only where the
	// edit runs differs (`editQueuedItem` routes a host item to the host).
	it.each([
		['local', undefined],
		['SSH', undefined],
		['hosted', true],
	] as const)('%s: offers the same Edit and saves the same patch', (_mode, hostQueued) => {
		const { onEditQueuedItem } = renderList([item({ id: 'q1', text: 'draft', hostQueued })]);
		fireEvent.click(screen.getByTitle('Edit message and images'));
		fireEvent.change(screen.getByPlaceholderText('Message to send…'), {
			target: { value: 'final' },
		});
		fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(onEditQueuedItem).toHaveBeenCalledWith(
			'q1',
			expect.objectContaining({ text: 'final', images: [] })
		);
	});

	// A hosted card's images come off the host's queue (`mirrorQueuedItem`), so the card draws the
	// same thumbnails and its editor opens with, and saves, the same images as a local card.
	it.each([
		['local', undefined],
		['SSH', undefined],
		['hosted', true],
	] as const)('%s: draws the same images and saves them with the edit', (_mode, hostQueued) => {
		const images = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'];
		const queued = hostQueued
			? {
					...mirrorQueuedItem({
						itemId: 'q1',
						tabId: 'tab-1',
						queuedAt: 1,
						kind: 'message',
						text: 'draft',
						paused: false,
						images,
					}),
					hostQueued,
				}
			: item({ id: 'q1', text: 'draft', images });
		const { onEditQueuedItem, container } = renderList([queued]);
		expect(screen.getByText('2 images attached')).toBeInTheDocument();
		fireEvent.click(screen.getByTitle('Show thumbnails'));
		expect(
			Array.from(container.querySelectorAll('img')).map((img) => img.getAttribute('src'))
		).toEqual(images);
		fireEvent.click(screen.getByTitle('Edit message and images'));
		fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(onEditQueuedItem).toHaveBeenCalledWith(
			'q1',
			expect.objectContaining({ text: 'draft', images })
		);
	});

	it('opens the modal for the item named by uiStore, with no click involved', () => {
		useUIStore.getState().setEditingQueuedItemId('q1');
		renderList();

		expect(screen.getByPlaceholderText('Message to send…')).toHaveValue('a queued message');
	});

	it('records the clicked row in uiStore and opens its modal', () => {
		renderList();
		fireEvent.click(screen.getByTitle('Edit message and images'));

		expect(useUIStore.getState().editingQueuedItemId).toBe('q1');
		expect(screen.getByPlaceholderText('Message to send…')).toBeInTheDocument();
	});

	// As the Execution Queue browser does: the open modal edits the item captured when it opened,
	// so a message that starts while its modal is open (even while a save waits on a host) keeps
	// what the person typed, and the save says why it did not land.
	it('keeps the open modal and the typed text when its item leaves the queue', async () => {
		useUIStore.getState().setEditingQueuedItemId('q1');
		const onEditQueuedItem = vi.fn(async () => ({
			saved: false as const,
			reason: 'It no longer waits in the queue: it may have started already.',
		}));
		const { rerender } = render(
			<LayerStackProvider>
				<QueuedItemsList
					executionQueue={[editable]}
					theme={mockTheme}
					onEditQueuedItem={onEditQueuedItem}
				/>
			</LayerStackProvider>
		);
		fireEvent.change(screen.getByPlaceholderText('Message to send…'), {
			target: { value: 'typed' },
		});

		rerender(
			<LayerStackProvider>
				<QueuedItemsList
					executionQueue={[item({ id: 'q2', text: 'the next one' })]}
					theme={mockTheme}
					onEditQueuedItem={onEditQueuedItem}
				/>
			</LayerStackProvider>
		);

		expect(useUIStore.getState().editingQueuedItemId).toBe('q1');
		expect(screen.getByPlaceholderText('Message to send…')).toHaveValue('typed');
		fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Not saved: It no longer waits in the queue: it may have started already.'
		);
		expect(onEditQueuedItem).toHaveBeenCalledWith('q1', expect.objectContaining({ text: 'typed' }));
	});

	it('clears an id whose item left the queue before its modal opened', () => {
		useUIStore.getState().setEditingQueuedItemId('q1');
		renderList([item({ id: 'q2', text: 'the next one' })]);

		expect(useUIStore.getState().editingQueuedItemId).toBeNull();
		expect(screen.queryByPlaceholderText('Message to send…')).not.toBeInTheDocument();
	});

	// "Edit Last Queued Message" can target a message on another tab and switch to
	// it. If this list cleared the id just because the item is not in ITS slice,
	// it would race that switch and cancel the open before the new tab renders.
	it('keeps the id when the item is queued for a tab other than this one', () => {
		useUIStore.getState().setEditingQueuedItemId('q-other');
		render(
			<LayerStackProvider>
				<QueuedItemsList
					executionQueue={[editable, item({ id: 'q-other', tabId: 'tab-2' })]}
					theme={mockTheme}
					activeTabId="tab-1"
					onEditQueuedItem={vi.fn(async () => ({ saved: true as const }))}
				/>
			</LayerStackProvider>
		);

		expect(useUIStore.getState().editingQueuedItemId).toBe('q-other');
		// Not rendered here - the owning tab's list opens it once we land there.
		expect(screen.queryByPlaceholderText('Message to send…')).not.toBeInTheDocument();
	});

	it('opens the modal once the owning tab is the active one', () => {
		useUIStore.getState().setEditingQueuedItemId('q-other');
		const queue = [editable, item({ id: 'q-other', tabId: 'tab-2', text: 'from the other tab' })];
		const { rerender } = render(
			<LayerStackProvider>
				<QueuedItemsList
					executionQueue={queue}
					theme={mockTheme}
					activeTabId="tab-1"
					onEditQueuedItem={vi.fn(async () => ({ saved: true as const }))}
				/>
			</LayerStackProvider>
		);

		rerender(
			<LayerStackProvider>
				<QueuedItemsList
					executionQueue={queue}
					theme={mockTheme}
					activeTabId="tab-2"
					onEditQueuedItem={vi.fn(async () => ({ saved: true as const }))}
				/>
			</LayerStackProvider>
		);

		expect(screen.getByPlaceholderText('Message to send…')).toHaveValue('from the other tab');
	});
});

describe('QueuedItemsList turn setting pills', () => {
	// The queue can sit through any number of model changes, so naming the frozen
	// values on the row is the only way the user can tell which pending message
	// is on the big model before it runs.
	it('names the model and effort the item was queued with', () => {
		setup({
			executionQueue: [item({ turnSettings: { model: 'opus', effort: 'xhigh' } })],
		});
		expect(screen.getByTestId('turn-model-pill')).toHaveTextContent('opus');
		expect(screen.getByTestId('turn-effort-pill')).toHaveTextContent('xhigh');
	});

	// An item queued on the agent's own default is not labeled with a guess.
	it('renders no pills for an item queued on the agent default', () => {
		setup({ executionQueue: [item({ turnSettings: {} })] });
		expect(screen.queryByTestId('turn-model-pill')).not.toBeInTheDocument();
		expect(screen.queryByTestId('turn-effort-pill')).not.toBeInTheDocument();
	});
});

/**
 * A queued message is the user's own chat message waiting its turn, so it reads
 * the way it will read once sent: markdown rendered, with the same Cmd+E global
 * toggle (chatRawTextMode) dropping back to the raw source.
 */
describe('QueuedItemsList markdown rendering', () => {
	afterEach(() => {
		useSettingsStore.setState({ chatRawTextMode: false });
	});

	it('renders a queued message as markdown', () => {
		useSettingsStore.setState({ chatRawTextMode: false });
		const { container } = setup({
			executionQueue: [item({ text: '# Heading\n\n**bold**' })],
		});
		expect(container.querySelector('h1')).toHaveTextContent('Heading');
		expect(container.querySelector('strong')).toHaveTextContent('bold');
	});

	it('shows the raw source when chat raw-text mode is on', () => {
		useSettingsStore.setState({ chatRawTextMode: true });
		const { container } = setup({
			executionQueue: [item({ text: '# Heading' })],
		});
		expect(container.querySelector('h1')).toBeNull();
		expect(screen.getByText('# Heading')).toBeInTheDocument();
	});

	it('leaves a queued slash command as plain text', () => {
		const { container } = setup({
			executionQueue: [item({ type: 'command', command: '/review', commandArgs: '**not bold**' })],
		});
		expect(container.querySelector('strong')).toBeNull();
		expect(screen.getByText('**not bold**')).toBeInTheDocument();
	});
});

/**
 * The inline QUEUED card and the Execution Queue modal are two views of one
 * decision. They disagreed: the modal asked getForceSendEligibility, the inline
 * card re-derived the answer from a narrowed {targetTabBusy, otherBusyTabs} and
 * HID the button in cases the helper allows. On a quiet agent - idle target,
 * nothing else running - force send is always permitted, and the chat showed
 * nothing while the modal showed a working button.
 *
 * These assert the inline card now mirrors the modal: shown when force sending
 * is either possible or one settings toggle away, hidden when the block is a
 * dead end the user cannot act on from the card.
 */
describe('QueuedItemsList force send', () => {
	const eligibility = (over: Record<string, unknown> = {}) => ({
		targetTabBusy: false,
		otherBusyTabs: [],
		requiresParallel: false,
		canForce: true,
		blockedReason: undefined,
		...over,
	});

	const withForceSend = (ctx: unknown, extra: Record<string, unknown> = {}) =>
		setup({
			onForceSendQueuedItem: vi.fn(),
			getForceSendContext: () => ctx,
			...extra,
		});

	it('offers Force Send on a quiet agent - idle target, nothing else busy', () => {
		// The always-allowed case the old rule hid: it required at least one OTHER
		// busy tab, so jumping the queue on an idle agent was unreachable.
		withForceSend(eligibility());
		const button = screen.getByRole('button', { name: /Force Send/i });
		expect(button).toBeEnabled();
		expect(button.getAttribute('title')).toMatch(/ahead of the rest of the queue/i);
	});

	it('offers Force Send even when Forced Parallel Execution is off', () => {
		// forcedParallelEnabled is an INPUT to the helper, not a gate in front of
		// it. With nothing else running the setting is irrelevant.
		withForceSend(eligibility(), { forcedParallelEnabled: false });
		expect(screen.getByRole('button', { name: /Force Send/i })).toBeEnabled();
	});

	// Force Send asks the same eligibility and hands the same id up in all three modes;
	// `sendQueuedItemNow` runs a host item on its host.
	it.each([
		['local', undefined],
		['SSH', undefined],
		['hosted', true],
	] as const)('%s: offers the same Force Send and sends the same item', (_mode, hostQueued) => {
		const onForceSendQueuedItem = vi.fn();
		setup({
			executionQueue: [item({ id: 'q1', hostQueued })],
			onForceSendQueuedItem,
			getForceSendContext: () => eligibility(),
		});
		fireEvent.click(screen.getByRole('button', { name: /Force Send/i }));
		// The same confirmation, then the same id.
		const confirms = screen.getAllByRole('button', { name: 'Force Send' });
		fireEvent.click(confirms[confirms.length - 1]);
		expect(onForceSendQueuedItem).toHaveBeenCalledWith('q1');
	});

	it('hides Force Send when the target tab is already working', () => {
		// A tab runs one turn at a time, so this item is simply next in line and
		// the wait resolves itself. Offering a control whose only possible state
		// is disabled reads as the button being broken.
		withForceSend(
			eligibility({ targetTabBusy: true, canForce: false, blockedReason: 'target-tab-busy' })
		);
		expect(screen.queryByRole('button', { name: /Force Send/i })).toBeNull();
	});

	it('shows Force Send dimmed when another tab is busy and forced parallel is off', () => {
		withForceSend(
			eligibility({
				otherBusyTabs: [{ id: 'tab-2', displayName: 'Other' }],
				requiresParallel: true,
				canForce: false,
				blockedReason: 'needs-forced-parallel',
			})
		);
		const button = screen.getByRole('button', { name: /Force Send/i });
		expect(button).toHaveAttribute('aria-disabled', 'true');
		expect(button.getAttribute('title')).toMatch(/Forced Parallel Execution/i);
	});

	it('clicking the dimmed Force Send explains the block and links to the setting', () => {
		const onForceSendQueuedItem = vi.fn();
		withForceSend(
			eligibility({
				otherBusyTabs: [{ id: 'tab-2', displayName: 'Other' }],
				requiresParallel: true,
				canForce: false,
				blockedReason: 'needs-forced-parallel',
			}),
			{ onForceSendQueuedItem }
		);
		fireEvent.click(screen.getByRole('button', { name: /Force Send/i }));
		expect(screen.getByText('Force Send Is Off')).toBeInTheDocument();
		// No send confirmation, and nothing dispatched.
		expect(screen.queryByText('Force Send Message?')).toBeNull();
		expect(onForceSendQueuedItem).not.toHaveBeenCalled();

		fireEvent.click(
			screen.getByRole('button', { name: /Settings > General > Forced Parallel Execution/ })
		);
		const settings = useModalStore.getState().modals.get('settings');
		expect(settings?.open).toBe(true);
		expect(settings?.data).toEqual({ tab: 'general', settingId: 'general-forced-parallel' });
		expect(screen.queryByText('Force Send Is Off')).toBeNull();
		useModalStore.getState().closeModal('settings');
	});

	it('hides Force Send entirely when the item has no tab left to run on', () => {
		// The button could never work here, at any point in the future.
		withForceSend(eligibility({ canForce: false, blockedReason: 'no-target-tab' }));
		expect(screen.queryByRole('button', { name: /Force Send/i })).toBeNull();
	});

	it('hides Force Send when no eligibility is available', () => {
		withForceSend(null);
		expect(screen.queryByRole('button', { name: /Force Send/i })).toBeNull();
	});
});

/**
 * A queued card used to collapse anything over 200 characters, so a two-line
 * message got a "Show all (1 lines)" toggle whose expanded state looked all but
 * identical to its collapsed one: the toggle cost more screen than it saved, and
 * the label counted newlines rather than the text actually hidden. The card now
 * previews 600 characters and only offers the toggle when at least 400 more
 * remain behind it.
 */
describe('QueuedItemsList long-message collapse', () => {
	afterEach(() => {
		useSettingsStore.setState({ chatRawTextMode: false });
	});

	const body = (len: number) => 'x'.repeat(len);

	it('renders a message just over the preview in full, with no toggle', () => {
		useSettingsStore.setState({ chatRawTextMode: true });
		const text = body(700);
		setup({ executionQueue: [item({ text })] });
		expect(screen.getByText(text)).toBeInTheDocument();
		expect(screen.queryByText(/Show all/i)).toBeNull();
		expect(screen.queryByText(/Show less/i)).toBeNull();
	});

	it('leaves a short message alone', () => {
		useSettingsStore.setState({ chatRawTextMode: true });
		const text = body(260);
		setup({ executionQueue: [item({ text })] });
		expect(screen.getByText(text)).toBeInTheDocument();
		expect(screen.queryByText(/Show all/i)).toBeNull();
	});

	it('collapses a genuinely long message and names the hidden characters', () => {
		useSettingsStore.setState({ chatRawTextMode: true });
		const text = body(2000);
		setup({ executionQueue: [item({ text })] });
		expect(screen.queryByText(text)).toBeNull();
		expect(screen.getByText(body(600) + '...')).toBeInTheDocument();
		// 2000 - 600 hidden, rendered through formatNumber.
		expect(
			screen.getByRole('button', { name: /Show all \(1\.4K more characters\)/i })
		).toBeTruthy();
	});

	it('expands to the full text and back', () => {
		useSettingsStore.setState({ chatRawTextMode: true });
		const text = body(2000);
		setup({ executionQueue: [item({ text })] });
		fireEvent.click(screen.getByRole('button', { name: /Show all/i }));
		expect(screen.getByText(text)).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /Show less/i }));
		expect(screen.getByText(body(600) + '...')).toBeInTheDocument();
	});
});

describe('QueuedItemsList dispatch callbacks', () => {
	// A callback that reaches a busy tab waits in the queue. It must look like the
	// result card the transcript draws, not a wall of raw callback prose.
	const callbackText = renderCallbackPrompt({
		fire: {
			entry: {
				callbackId: 'cb_1',
				targetAgentId: 'agent-target',
				targetTabId: 'tab-target',
				targetName: 'Writer',
				callerAgentId: 'agent-caller',
				processSessionId: 'agent-target-ai-tab-target',
				createdAt: 0,
				expiresAt: 1000,
				state: 'fired',
				timeoutMs: 1000,
				prompt: 'add video directive support '.repeat(40),
			},
			status: 'completed',
			exitCode: 0,
			durationMs: 455_000,
		},
		output: '',
	});

	it('renders a queued callback as the result card, with no raw text or Show all toggle', () => {
		setup({ executionQueue: [item({ text: callbackText })] });
		expect(screen.getByTestId('dispatch-callback-card')).toBeTruthy();
		expect(screen.getByText('Writer')).toBeTruthy();
		expect(screen.queryByText(/\[Maestro dispatch callback\]/)).toBeNull();
		expect(screen.queryByText(/Show all/)).toBeNull();
	});

	it('keeps the queue controls on a callback card', () => {
		setup({ executionQueue: [item({ text: callbackText })] });
		expect(screen.getByTitle('Remove from queue')).toBeTruthy();
		expect(screen.getByTitle(/Hold this message/i)).toBeTruthy();
	});
});
