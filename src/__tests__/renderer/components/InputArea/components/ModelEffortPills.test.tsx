/**
 * The composer's model menu is resizable by drag, above its pill or below it.
 * It keeps the edges beside its pill fixed while it resizes, and remembers its
 * size under the `model-menu` key, for both `menuAlign` directions.
 * Its filter picks source models from the keyboard like the provider's own.
 */
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelEffortPills } from '../../../../../renderer/components/InputArea/components/ModelEffortPills';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { resetStore } from '../../../../helpers/resetStores';
import { mockTheme } from '../../../../helpers/mockTheme';

const RESIZE_KEY = 'model-menu';
const ANCHOR = { top: 600, bottom: 620, left: 100, right: 900 };

function rect(left: number, top: number, width: number, height: number): DOMRect {
	return {
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		x: left,
		y: top,
		toJSON: () => ({}),
	} as DOMRect;
}

beforeEach(() => {
	resetStore(useSettingsStore);
	// jsdom lays nothing out: the pill sits at ANCHOR and the menu is as big as
	// its inline size says.
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
		this: HTMLElement
	) {
		if (this.getAttribute('aria-haspopup') === 'menu') {
			return rect(ANCHOR.left, ANCHOR.top, ANCHOR.right - ANCHOR.left, ANCHOR.bottom - ANCHOR.top);
		}
		if (this.hasAttribute('data-model-menu-portal')) {
			return rect(0, 0, parseFloat(this.style.width) || 0, parseFloat(this.style.maxHeight) || 0);
		}
		return rect(0, 0, 0, 0);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

function renderModelMenu(
	menuAlign: 'start' | 'end',
	menuPlacement?: 'above' | 'below',
	currentModel = 'opus',
	onModelChange = vi.fn()
) {
	render(
		<ModelEffortPills
			isVisible
			theme={mockTheme}
			currentModel={currentModel}
			availableModels={['opus', 'sonnet']}
			availableEfforts={[]}
			onModelChange={onModelChange}
			modelMenuOpen
			setModelMenuOpen={vi.fn()}
			modelMenuRef={createRef<HTMLDivElement>()}
			effortMenuOpen={false}
			setEffortMenuOpen={vi.fn()}
			effortMenuRef={createRef<HTMLDivElement>()}
			menuAlign={menuAlign}
			menuPlacement={menuPlacement}
		/>
	);
	return screen.getByRole('menu', { name: 'Choose model' });
}

function resizeGrip() {
	return screen.getByRole('separator', { name: 'Resize model menu' });
}

function dragHandle(direction: string, dx: number, dy: number) {
	drag(screen.getByTestId(`model-menu-resize-${direction}`), dx, dy);
}

function drag(handle: HTMLElement, dx: number, dy: number) {
	fireEvent.mouseDown(handle, { clientX: 500, clientY: 300 });
	fireEvent.mouseMove(document, { clientX: 500 + dx, clientY: 300 + dy });
	fireEvent.mouseUp(document);
}

it('exposes the complete model ID on hover and applies the full typed replacement', () => {
	const current = 'showcase/reasoning-model-with-an-extended-name-v3.1';
	const next = 'showcase/reasoning-model-with-an-extended-name-v3.2';
	const onChange = vi.fn();
	renderModelMenu('start', 'above', current, onChange);
	const trigger = screen.getByRole('button', { name: current });
	expect(trigger.title).toContain(current);
	expect(screen.getByRole('menuitemradio', { checked: true }).title).toBe(current);
	fireEvent.change(screen.getByRole('textbox'), { target: { value: next } });
	const apply = screen.getByRole('button', { name: `Use custom ID: ${next}` });
	expect(apply.title).toContain(next);
	fireEvent.click(apply);
	expect(onChange).toHaveBeenCalledWith(next);
	expect(document.activeElement).toBe(trigger);
});

describe('ModelEffortPills model menu resize', () => {
	it('opens at its remembered size', () => {
		act(() =>
			useSettingsStore.setState({ modalSizes: { [RESIZE_KEY]: { width: 300, height: 250 } } })
		);
		const menu = renderModelMenu('start');
		expect(menu.style.width).toBe('300px');
		expect(menu.style.maxHeight).toBe('250px');
	});

	it('a menu that opens below its pill grows down, its top edge fixed', () => {
		const menu = renderModelMenu('start', 'below');
		const top = menu.style.top;
		expect(top).not.toBe('');
		expect(menu.style.bottom).toBe('');
		expect(screen.queryByTestId('model-menu-resize-n')).toBeNull();
		const startWidth = parseFloat(menu.style.width);

		dragHandle('e', 30, 0);

		expect(menu.style.width).toBe(`${startWidth + 30}px`);
		expect(menu.style.top).toBe(top);
	});

	it.each(['above', 'below'] as const)('%s: widens for a long model name, up to 15%%', (side) => {
		const menu = renderModelMenu('start', side, 'showcase/a-model-with-a-somewhat-long-name');
		const width = parseFloat(menu.style.width);
		expect(width).toBeGreaterThan(340);
		expect(width).toBeLessThan(391);

		// The filter hides the long name; the menu keeps its width.
		fireEvent.change(screen.getByRole('textbox'), { target: { value: 'sonnet' } });
		expect(menu.style.width).toBe(`${width}px`);

		cleanup();
		const capped = renderModelMenu('start', side, `showcase/${'very-'.repeat(20)}long-name`);
		expect(capped.style.width).toBe('391px');
	});

	it('keeps its width for short names, and the size the user dragged for long ones', () => {
		expect(renderModelMenu('start').style.width).toBe('340px');

		cleanup();
		act(() =>
			useSettingsStore.setState({ modalSizes: { [RESIZE_KEY]: { width: 300, height: 250 } } })
		);
		const long = `showcase/${'very-'.repeat(20)}long-name`;
		expect(renderModelMenu('start', 'above', long).style.width).toBe('300px');
	});

	it('menuAlign start: grows up and right from the pill, bottom and left fixed', () => {
		const menu = renderModelMenu('start');
		expect(screen.getByTestId('model-menu-resize-n')).toBeTruthy();
		expect(screen.getByTestId('model-menu-resize-e')).toBeTruthy();
		expect(screen.queryByTestId('model-menu-resize-w')).toBeNull();
		// The bottom sits the 6px gap above the pill; the left lines up with it.
		const bottom = `${window.innerHeight - ANCHOR.top + 6}px`;
		expect(menu.style.bottom).toBe(bottom);
		expect(menu.style.left).toBe(`${ANCHOR.left}px`);
		expect(menu.style.top).toBe('');
		const startHeight = parseFloat(menu.style.maxHeight);
		const startWidth = parseFloat(menu.style.width);

		drag(resizeGrip(), 30, -40);

		expect(menu.style.maxHeight).toBe(`${startHeight + 40}px`);
		expect(menu.style.width).toBe(`${startWidth + 30}px`);
		expect(menu.style.bottom).toBe(bottom);
		expect(menu.style.left).toBe(`${ANCHOR.left}px`);
		expect(useSettingsStore.getState().modalSizes[RESIZE_KEY]).toEqual({
			width: startWidth + 30,
			height: startHeight + 40,
		});
	});

	it('menuAlign end: grows up and left from the pill, bottom and right fixed', () => {
		const menu = renderModelMenu('end');
		expect(screen.getByTestId('model-menu-resize-n')).toBeTruthy();
		expect(screen.getByTestId('model-menu-resize-w')).toBeTruthy();
		expect(screen.queryByTestId('model-menu-resize-e')).toBeNull();
		const bottom = `${window.innerHeight - ANCHOR.top + 6}px`;
		const right = `${window.innerWidth - ANCHOR.right}px`;
		expect(menu.style.bottom).toBe(bottom);
		expect(menu.style.right).toBe(right);
		expect(menu.style.left).toBe('');
		const startHeight = parseFloat(menu.style.maxHeight);
		const startWidth = parseFloat(menu.style.width);

		drag(resizeGrip(), -30, -40);

		expect(menu.style.maxHeight).toBe(`${startHeight + 40}px`);
		expect(menu.style.width).toBe(`${startWidth + 30}px`);
		expect(menu.style.bottom).toBe(bottom);
		expect(menu.style.right).toBe(right);
	});

	it('never grows past the room above the pill', () => {
		const menu = renderModelMenu('start');
		dragHandle('n', 0, -5000);
		// 600px above the pill, less the 6px gap and the 8px window padding.
		expect(menu.style.maxHeight).toBe(`${ANCHOR.top - 6 - 8}px`);
	});
});

describe('ModelEffortPills model menu keyboard', () => {
	const DEEPSEEK = 'deepseek-v4.1-flash:cloud';

	async function openWithSource() {
		useSettingsStore.setState({
			localModelEndpoints: [
				{
					id: 'ep-ollama',
					name: 'Ollama',
					kind: 'ollama',
					baseUrl: 'http://127.0.0.1:11434',
					enabled: true,
				},
			],
		});
		vi.mocked(window.maestro.localModels.endpoints.listModels).mockImplementation(
			async (endpoint) => ({
				ok: true,
				models: typeof endpoint === 'string' ? [] : [{ id: DEEPSEEK }],
			})
		);
		const onModelChange = vi.fn();
		const onSourceChange = vi.fn();
		render(
			<ModelEffortPills
				isVisible
				theme={mockTheme}
				currentModel="opus"
				availableModels={['opus', 'sonnet']}
				availableEfforts={[]}
				onModelChange={onModelChange}
				modelSources={{
					toolType: 'claude-code',
					value: { type: 'provider' },
					onChange: onSourceChange,
				}}
				modelMenuOpen
				setModelMenuOpen={vi.fn()}
				modelMenuRef={createRef<HTMLDivElement>()}
				effortMenuOpen={false}
				setEffortMenuOpen={vi.fn()}
				effortMenuRef={createRef<HTMLDivElement>()}
			/>
		);
		await waitFor(() => expect(screen.getByTestId('model-source-option')).toBeTruthy());
		return { onModelChange, onSourceChange, filter: screen.getByRole('textbox') };
	}

	const deepseekPicked = expect.objectContaining({ type: 'source', model: DEEPSEEK });

	it('Enter picks the source model the filter left, not a provider model of that name', async () => {
		const { onModelChange, onSourceChange, filter } = await openWithSource();

		fireEvent.change(filter, { target: { value: 'deep' } });
		fireEvent.keyDown(filter, { key: 'Enter' });

		expect(onSourceChange).toHaveBeenCalledWith(deepseekPicked);
		expect(onModelChange).not.toHaveBeenCalled();
	});

	it('the arrow keys reach the source models past the provider rows', async () => {
		const { onSourceChange, filter } = await openWithSource();

		fireEvent.keyDown(filter, { key: 'ArrowUp' });
		fireEvent.keyDown(filter, { key: 'Enter' });

		expect(onSourceChange).toHaveBeenCalledWith(deepseekPicked);
	});
});

const renderPills = (props: Partial<React.ComponentProps<typeof ModelEffortPills>>) =>
	render(
		<ModelEffortPills
			isVisible
			theme={mockTheme}
			provider="claude-code"
			availableModels={['opus', 'sonnet']}
			availableEfforts={['', 'high']}
			onModelChange={vi.fn()}
			onEffortChange={vi.fn()}
			modelMenuOpen={false}
			setModelMenuOpen={vi.fn()}
			modelMenuRef={createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement>}
			effortMenuOpen={false}
			setEffortMenuOpen={vi.fn()}
			effortMenuRef={createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement>}
			{...props}
		/>
	);
const pills = () => screen.getAllByRole('button').map((button) => button.textContent);

describe('ModelEffortPills in Studio', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
	});

	it('says the CLI decides while nothing is known', () => {
		renderPills({});
		expect(pills()).toEqual(['Claude Code default', 'Effort: CLI default']);
	});

	it("reads the CLI's own defaults, even before it lists any models", () => {
		renderPills({ availableModels: [], cliDefaultModel: 'gpt-6-sol', cliDefaultEffort: 'high' });
		expect(pills()).toEqual(['gpt-6-sol', 'High effort']);
	});

	it('names the version an alias ran as, but not one from a different family', () => {
		const { unmount } = renderPills({
			currentModel: 'opus',
			lastReportedModel: 'claude-opus-4-5-20251101',
		});
		expect(pills()[0]).toBe('Opus 4.5');
		unmount();
		renderPills({ currentModel: 'sonnet', lastReportedModel: 'claude-opus-4-5-20251101' });
		expect(pills()[0]).toBe('Sonnet');
	});
});

describe('ModelEffortPills model menu', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, studio: false },
			modalSizes: {},
		}));
	});

	const menu = () => screen.getByRole('menu', { name: 'Choose model' });

	it('opens at the size it was dragged to, and forgets it on a double-click', () => {
		const { unmount } = renderPills({ modelMenuOpen: true });
		expect(menu().style.width).toBe('340px');

		fireEvent.mouseDown(screen.getByTestId('model-menu-resize-e'), { clientX: 340, clientY: 0 });
		fireEvent.mouseMove(document, { clientX: 440, clientY: 0 });
		fireEvent.mouseUp(document);
		expect(useSettingsStore.getState().modalSizes['model-menu'].width).toBe(440);
		unmount();

		renderPills({ modelMenuOpen: true });
		expect(menu().style.width).toBe('440px');
		fireEvent.doubleClick(screen.getByTestId('model-menu-resize-e'));
		expect(menu().style.width).toBe('340px');
		expect(useSettingsStore.getState().modalSizes['model-menu']).toBeUndefined();
	});

	it('marks the models that support Daybreak and says nothing on the others', () => {
		renderPills({
			provider: 'codex',
			modelMenuOpen: true,
			availableModels: ['gpt-6-sol', 'gpt-6.3-astra'],
			daybreak: {
				on: true,
				models: ['gpt-6-sol', 'gpt-6.3-astra'],
				support: new Map([
					['gpt-6-sol', true],
					['gpt-6.3-astra', false],
				]),
				inheritedModel: 'gpt-6-sol',
				onProgram: undefined,
			},
		});
		expect(screen.getByTitle('gpt-6-sol').textContent).toBe('gpt-6-solDaybreak');
		expect(screen.getByTitle('gpt-6.3-astra').textContent).toBe('gpt-6.3-astra');
	});
});
