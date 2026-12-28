/**
 * Tests for the movementStore reducer + bridge adapter. The store backs the
 * agent-driven Movement panels; `applyMovementPayload` is the single seam the
 * CLI/web bridge funnels through, so these pin op-mapping, the JSON spec parse
 * (incl. the visible error on bad JSON), position/size clamps, the `state`
 * snapshot the agent reads back, and the chat-chip flash.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	useMovementStore,
	applyMovementPayload,
	getMovementSnapshot,
	selectHasVisibleMovement,
	MOVEMENT_ITEM_DEFAULT_WIDTH,
	MOVEMENT_HTML_DEFAULT_WIDTH,
	MOVEMENT_HTML_DEFAULT_HEIGHT,
} from '../../../renderer/stores/movementStore';
import { useModalStore } from '../../../renderer/stores/modalStore';

/** The stage is a modal, so "is the Concerto layer up" lives in modalStore. */
function stageOpen(): boolean {
	return useModalStore.getState().isOpen('concertoStage');
}

function setStageOpen(open: boolean) {
	if (open) useModalStore.getState().openModal('concertoStage');
	else useModalStore.getState().closeModal('concertoStage');
}

function reset() {
	useMovementStore.setState({
		items: [],
		dismissedItems: [],
		viewportWidth: 0,
		viewportHeight: 0,
		flashedId: null,
	});
	setStageOpen(false);
}

describe('applyMovementPayload', () => {
	beforeEach(reset);

	it('add creates an item with explicit fields and a parsed spec', () => {
		applyMovementPayload({
			op: 'add',
			id: 'a',
			x: 100,
			y: 60,
			width: 320,
			title: 'Repo',
			body: JSON.stringify({ blocks: [{ kind: 'text', text: 'hi' }] }),
		});
		const item = useMovementStore.getState().items[0];
		expect(item).toMatchObject({ id: 'a', x: 100, y: 60, width: 320, title: 'Repo' });
		expect(item.spec).toEqual({ blocks: [{ kind: 'text', text: 'hi' }] });
	});

	it('add defaults width and empty spec when omitted', () => {
		applyMovementPayload({ op: 'add', id: 'a' });
		const item = useMovementStore.getState().items[0];
		expect(item.width).toBe(MOVEMENT_ITEM_DEFAULT_WIDTH);
		expect(item.spec).toEqual({ blocks: [] });
	});

	it('opens HTML as an artifact-sized document and updates it in place', () => {
		applyMovementPayload({
			op: 'add',
			id: 'mockup',
			viewType: 'html',
			body: '<button>First</button>',
			revision: 7,
		});
		expect(useMovementStore.getState().items[0]).toMatchObject({
			viewType: 'html',
			html: '<button>First</button>',
			width: MOVEMENT_HTML_DEFAULT_WIDTH,
			height: MOVEMENT_HTML_DEFAULT_HEIGHT,
			timestamp: 7,
		});

		applyMovementPayload({
			op: 'update',
			id: 'mockup',
			body: '<button>Second</button>',
			revision: 8,
		});
		expect(useMovementStore.getState().items[0]).toMatchObject({
			viewType: 'html',
			html: '<button>Second</button>',
			timestamp: 8,
		});
	});

	it('reserves a preset HTML frame and replaces it in place on first authored paint', () => {
		applyMovementPayload({
			op: 'begin',
			id: 'mockup',
			title: 'Checkout flow',
			x: 80,
			y: 40,
		});
		expect(stageOpen()).toBe(false);
		expect(useMovementStore.getState().items[0]).toMatchObject({
			id: 'mockup',
			viewType: 'html',
			preparing: true,
			minimized: false,
			x: 80,
			y: 40,
			width: MOVEMENT_HTML_DEFAULT_WIDTH,
			height: MOVEMENT_HTML_DEFAULT_HEIGHT,
			html: undefined,
		});

		applyMovementPayload({
			op: 'add',
			id: 'mockup',
			viewType: 'html',
			body: '<main>Checkout</main>',
			revision: 3,
		});
		expect(useMovementStore.getState().items[0]).toMatchObject({
			id: 'mockup',
			preparing: false,
			x: 80,
			y: 40,
			html: '<main>Checkout</main>',
			timestamp: 3,
		});
	});

	it('keeps a prior prototype visible while a new revision is preparing', () => {
		applyMovementPayload({
			op: 'add',
			id: 'mockup',
			viewType: 'html',
			body: '<main>Existing</main>',
			revision: 4,
		});
		applyMovementPayload({ op: 'begin', id: 'mockup', title: 'Revised checkout' });

		expect(useMovementStore.getState().items[0]).toMatchObject({
			preparing: true,
			html: '<main>Existing</main>',
			timestamp: 4,
			title: 'Revised checkout',
		});
	});

	it('uses a fresh shell when beginning an id whose prior document was closed', () => {
		applyMovementPayload({
			op: 'add',
			id: 'mockup',
			viewType: 'html',
			body: '<main>Closed revision</main>',
		});
		useMovementStore.getState().dismissItem('mockup');

		applyMovementPayload({ op: 'begin', id: 'mockup', title: 'Fresh revision' });

		expect(useMovementStore.getState().items[0]).toMatchObject({
			id: 'mockup',
			preparing: true,
			html: undefined,
		});
		expect(useMovementStore.getState().dismissedItems).toEqual([]);
	});

	it('preserves the prior type when an update switches to HTML without a body', () => {
		applyMovementPayload({
			op: 'add',
			id: 'mockup',
			viewType: 'view',
			body: '{"blocks":[]}',
		});
		const timestamp = useMovementStore.getState().items[0].timestamp;

		applyMovementPayload({ op: 'update', id: 'mockup', viewType: 'html' });

		expect(useMovementStore.getState().items[0]).toMatchObject({
			viewType: 'view',
			timestamp,
		});
	});

	it('renders invalid JSON as a visible error callout instead of throwing', () => {
		applyMovementPayload({ op: 'add', id: 'a', body: '{ not json' });
		const spec = useMovementStore.getState().items[0].spec as { blocks: unknown[] };
		expect(spec.blocks[0]).toEqual({
			kind: 'callout',
			text: 'Invalid movement item JSON',
			color: 'error',
		});
	});

	it('ignores a payload with no id (except clear)', () => {
		applyMovementPayload({ op: 'add' } as never);
		expect(useMovementStore.getState().items).toHaveLength(0);
	});

	it('re-adding an existing id preserves its position when not re-specified', () => {
		applyMovementPayload({ op: 'add', id: 'a', x: 100, y: 60 });
		applyMovementPayload({ op: 'add', id: 'a', title: 'renamed' });
		const item = useMovementStore.getState().items[0];
		expect(useMovementStore.getState().items).toHaveLength(1);
		expect(item).toMatchObject({ x: 100, y: 60, title: 'renamed' });
	});

	it('update patches only the fields provided', () => {
		applyMovementPayload({ op: 'add', id: 'a', x: 10, y: 10, title: 'orig' });
		applyMovementPayload({ op: 'update', id: 'a', title: 'new' });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 10, y: 10, title: 'new' });
	});

	it('keeps the stage closed when an agent creates or updates panels', () => {
		applyMovementPayload({ op: 'add', id: 'a', body: '{"blocks":[]}' });
		expect(stageOpen()).toBe(false);

		applyMovementPayload({ op: 'update', id: 'a', body: '{"blocks":[]}' });
		expect(stageOpen()).toBe(false);

		applyMovementPayload({ op: 'add', id: 'b', body: '{"blocks":[]}' });
		expect(stageOpen()).toBe(false);
		expect(useMovementStore.getState().items.map((item) => item.id)).toEqual(['a', 'b']);
	});

	it('keeps an open stage open when an agent creates panels', () => {
		setStageOpen(true);
		applyMovementPayload({ op: 'begin', id: 'mockup', title: 'Mockup' });
		applyMovementPayload({ op: 'add', id: 'metrics' });

		expect(stageOpen()).toBe(true);
		expect(useMovementStore.getState().items).toHaveLength(2);
	});

	it('preserves a minimized panel when an agent begins and fills a new revision', () => {
		applyMovementPayload({ op: 'add', id: 'mockup', viewType: 'html', body: '<main>Old</main>' });
		useMovementStore.getState().setItemMinimized('mockup', true);
		applyMovementPayload({ op: 'begin', id: 'mockup', title: 'Updated mockup' });
		expect(useMovementStore.getState().items[0].minimized).toBe(true);
		applyMovementPayload({ op: 'add', id: 'mockup', viewType: 'html', body: '<main>New</main>' });

		expect(stageOpen()).toBe(false);
		expect(useMovementStore.getState().items[0]).toMatchObject({
			minimized: true,
			html: '<main>New</main>',
		});
	});

	it('move clamps negative coordinates to zero', () => {
		applyMovementPayload({ op: 'add', id: 'a', x: 50, y: 50 });
		applyMovementPayload({ op: 'move', id: 'a', x: -30, y: 20 });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 0, y: 20 });
	});

	it('add and update also clamp negative coordinates (no off-screen panels)', () => {
		applyMovementPayload({ op: 'add', id: 'a', x: -50, y: -20 });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 0, y: 0 });
		applyMovementPayload({ op: 'update', id: 'a', x: -400, y: 30 });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 0, y: 30 });
	});

	it('clamps far-positive coordinates so the header stays reachable', () => {
		useMovementStore.getState().setViewport(1920, 1080);
		applyMovementPayload({ op: 'add', id: 'a', x: 5000, y: 4000 });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 1800, y: 1040 });
		applyMovementPayload({ op: 'update', id: 'a', x: 99999 });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 1800, y: 1040 });
		useMovementStore.getState().moveItem('a', 2500, 30);
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 1800, y: 30 });
	});

	it('an unknown viewport (0x0) clamps only at zero, never at an upper bound', () => {
		applyMovementPayload({ op: 'add', id: 'a', x: 5000, y: 4000 });
		expect(useMovementStore.getState().items[0]).toMatchObject({ x: 5000, y: 4000 });
	});

	it('remove drops the item; clear empties all', () => {
		applyMovementPayload({ op: 'add', id: 'a' });
		applyMovementPayload({ op: 'add', id: 'b' });
		applyMovementPayload({ op: 'remove', id: 'a' });
		expect(useMovementStore.getState().items.map((i) => i.id)).toEqual(['b']);
		applyMovementPayload({ op: 'clear' });
		expect(useMovementStore.getState().items).toHaveLength(0);
	});

	it('replaces then removes a plugin-namespaced host view by id', () => {
		const id = 'com.acme.metrics/release-summary';
		applyMovementPayload({
			op: 'add',
			id,
			title: 'Release summary',
			body: JSON.stringify({ blocks: [{ kind: 'text', text: 'Initial report' }] }),
			sourcePlugin: 'Acme Metrics',
		});
		applyMovementPayload({
			op: 'add',
			id,
			title: 'Updated summary',
			body: JSON.stringify({ blocks: [{ kind: 'text', text: 'Updated report' }] }),
		});

		const [view] = useMovementStore.getState().items;
		expect(useMovementStore.getState().items).toHaveLength(1);
		expect(view).toMatchObject({
			id,
			title: 'Updated summary',
			sourcePlugin: 'Acme Metrics',
			spec: { blocks: [{ kind: 'text', text: 'Updated report' }] },
		});

		applyMovementPayload({ op: 'remove', id });
		expect(useMovementStore.getState().items).toHaveLength(0);
	});

	it('keeps the legacy CLI payload shape free of plugin provenance', () => {
		applyMovementPayload({ op: 'add', id: 'cli-status', body: JSON.stringify({ blocks: [] }) });

		expect(useMovementStore.getState().items[0].sourcePlugin).toBeUndefined();
	});
});

describe('movementStore actions', () => {
	beforeEach(reset);

	it('resizeItem clamps below the minimum panel size', () => {
		applyMovementPayload({ op: 'add', id: 'a', x: 40, y: 50, width: 400 });
		useMovementStore.getState().resizeItem('a', {
			x: 80,
			y: 90,
			width: 50,
			height: 40,
		});
		expect(useMovementStore.getState().items[0]).toMatchObject({
			x: 80,
			y: 90,
			width: 200,
			height: 120,
		});
	});

	it('surfaceItem un-stashes a panel and moves it above overlapping peers', () => {
		applyMovementPayload({ op: 'add', id: 'a' });
		applyMovementPayload({ op: 'add', id: 'b' });
		useMovementStore.getState().setItemMinimized('a', true);
		setStageOpen(false);

		useMovementStore.getState().surfaceItem('a');

		expect(stageOpen()).toBe(true);
		expect(useMovementStore.getState().items.map((item) => item.id)).toEqual(['b', 'a']);
		expect(useMovementStore.getState().items[1].minimized).toBe(false);
		expect(
			[...useMovementStore.getState().items]
				.sort((left, right) => left.taskbarOrder - right.taskbarOrder)
				.map((item) => item.id)
		).toEqual(['a', 'b']);
	});

	it('minimizes only the requested panel and preserves that choice across updates', () => {
		applyMovementPayload({ op: 'add', id: 'a' });
		applyMovementPayload({ op: 'add', id: 'b' });

		useMovementStore.getState().setItemMinimized('a', true);
		applyMovementPayload({ op: 'update', id: 'a', title: 'Updated' });

		expect(useMovementStore.getState().items).toMatchObject([
			{ id: 'a', minimized: true, title: 'Updated' },
			{ id: 'b', minimized: false },
		]);
	});

	it('dismisses a panel for chat-chip restoration and removes it permanently on remote remove', () => {
		applyMovementPayload({
			op: 'add',
			id: 'mockup',
			viewType: 'html',
			body: '<button>Open</button>',
			revision: 4,
		});

		useMovementStore.getState().dismissItem('mockup');
		expect(useMovementStore.getState().items).toEqual([]);
		expect(useMovementStore.getState().dismissedItems).toMatchObject([
			{ id: 'mockup', html: '<button>Open</button>' },
		]);

		expect(useMovementStore.getState().restoreDismissedItem('mockup', 9)).toBe(true);
		expect(useMovementStore.getState().items).toMatchObject([
			{ id: 'mockup', minimized: false, timestamp: 9 },
		]);

		useMovementStore.getState().dismissItem('mockup');
		applyMovementPayload({ op: 'remove', id: 'mockup' });
		expect(useMovementStore.getState().dismissedItems).toEqual([]);
		expect(useMovementStore.getState().restoreDismissedItem('mockup')).toBe(false);
	});

	it('updates retained source while a user-dismissed panel is closed', () => {
		applyMovementPayload({ op: 'add', id: 'report', title: 'Initial' });
		useMovementStore.getState().dismissItem('report');

		applyMovementPayload({ op: 'update', id: 'report', title: 'Updated' });

		expect(useMovementStore.getState().dismissedItems).toMatchObject([
			{ id: 'report', title: 'Updated' },
		]);
	});
});

describe('getMovementSnapshot', () => {
	beforeEach(reset);

	it('rounds coordinates and prefers the measured height over the explicit one', () => {
		useMovementStore.getState().setViewport(1920, 1080);
		applyMovementPayload({ op: 'add', id: 'a', x: 10.6, y: 20.4, width: 300.9, height: 200 });
		useMovementStore.getState().setMeasuredHeight('a', 260);
		setStageOpen(true);
		const snap = getMovementSnapshot();
		expect(snap).toMatchObject({ width: 1920, height: 1080, hidden: false });
		expect(snap.items[0]).toMatchObject({
			id: 'a',
			x: 11,
			y: 20,
			width: 301,
			height: 260,
			z: 1,
		});
	});

	it('returns only non-minimized items with their real back-to-front layers', () => {
		applyMovementPayload({ op: 'add', id: 'back' });
		applyMovementPayload({ op: 'add', id: 'minimized' });
		applyMovementPayload({ op: 'add', id: 'front' });
		useMovementStore.getState().setItemMinimized('minimized', true);
		useMovementStore.getState().surfaceItem('back');
		setStageOpen(false);

		expect(getMovementSnapshot()).toMatchObject({
			hidden: true,
			items: [
				{ id: 'front', z: 2 },
				{ id: 'back', z: 3 },
			],
		});
	});
});

describe('selectHasVisibleMovement', () => {
	beforeEach(reset);

	it('requires at least one panel that is not minimized to the taskbar', () => {
		applyMovementPayload({ op: 'begin', id: 'design', title: 'Design' });
		expect(selectHasVisibleMovement(useMovementStore.getState())).toBe(true);

		useMovementStore.getState().setItemMinimized('design', true);
		expect(selectHasVisibleMovement(useMovementStore.getState())).toBe(false);

		useMovementStore.getState().setItemMinimized('design', false);
		expect(selectHasVisibleMovement(useMovementStore.getState())).toBe(true);
	});
});

describe('flashItem', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		reset();
	});
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it('reopens the stage, pulses the id, then clears after the timeout', () => {
		applyMovementPayload({ op: 'add', id: 'deploy' });
		applyMovementPayload({ op: 'add', id: 'other' });
		setStageOpen(false);
		useMovementStore.getState().flashItem('deploy');
		expect(stageOpen()).toBe(true);
		expect(useMovementStore.getState().flashedId).toBe('deploy');
		expect(useMovementStore.getState().items.map((item) => item.id)).toEqual(['other', 'deploy']);
		vi.advanceTimersByTime(2200);
		expect(useMovementStore.getState().flashedId).toBeNull();
	});
});
