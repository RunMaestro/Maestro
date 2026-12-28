/**
 * Tab stays inside the top strict layer. Runs the real LayerStackProvider, layer
 * stack and useModalLayer, because the trap lives in the joint between them.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useRef, type KeyboardEvent } from 'react';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useModalLayer } from '../../../renderer/hooks/ui/useModalLayer';

function Dialog({
	name,
	priority,
	focusTrap,
	onLastKeyDown,
}: {
	name: string;
	priority: number;
	focusTrap?: 'strict' | 'lenient';
	onLastKeyDown?: (e: KeyboardEvent) => void;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	useModalLayer(priority, name, () => {}, { focusTrap, containerRef });
	return (
		<div ref={containerRef} data-testid={name} tabIndex={-1}>
			<button>{name} first</button>
			<button disabled>{name} disabled</button>
			<button onKeyDown={onLastKeyDown}>{name} last</button>
			<button tabIndex={-1}>{name} skipped</button>
		</div>
	);
}

/** Press Tab where focus is now. True when the trap (or a control) took the key. */
const pressTab = (shiftKey = false) =>
	!fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', shiftKey });

describe('useModalLayer focus trap', () => {
	it('wraps Tab at both ends of a strict dialog and leaves the middle to the browser', () => {
		render(
			<LayerStackProvider>
				<Dialog name="A" priority={10} />
			</LayerStackProvider>
		);
		screen.getByText('A last').focus();
		expect(pressTab()).toBe(true);
		expect(document.activeElement).toBe(screen.getByText('A first'));

		expect(pressTab()).toBe(false);

		expect(pressTab(true)).toBe(true);
		expect(document.activeElement).toBe(screen.getByText('A last'));

		// Many dialogs focus their own card on open.
		screen.getByTestId('A').focus();
		expect(pressTab(true)).toBe(true);
		expect(document.activeElement).toBe(screen.getByText('A last'));
	});

	it('pulls focus in from behind the dialog before the field there can use Tab', () => {
		let composerSawTab = false;
		render(
			<LayerStackProvider>
				<textarea data-testid="composer" onKeyDown={() => (composerSawTab = true)} />
				<Dialog name="A" priority={10} />
			</LayerStackProvider>
		);
		screen.getByTestId('composer').focus();
		expect(pressTab()).toBe(true);
		expect(document.activeElement).toBe(screen.getByText('A first'));
		expect(composerSawTab).toBe(false);
	});

	it('traps in the top layer only, and not at all under a lenient one', () => {
		const { rerender } = render(
			<LayerStackProvider>
				<Dialog name="A" priority={10} />
				<Dialog name="B" priority={20} />
			</LayerStackProvider>
		);
		screen.getByText('A last').focus();
		pressTab();
		expect(document.activeElement).toBe(screen.getByText('B first'));

		rerender(
			<LayerStackProvider>
				<Dialog name="A" priority={10} />
				<Dialog name="B" priority={20} focusTrap="lenient" />
			</LayerStackProvider>
		);
		screen.getByText('B last').focus();
		expect(pressTab()).toBe(false);
	});

	it('lets a control that uses Tab itself keep it', () => {
		render(
			<LayerStackProvider>
				<Dialog name="A" priority={10} onLastKeyDown={(e) => e.preventDefault()} />
			</LayerStackProvider>
		);
		const last = screen.getByText('A last');
		last.focus();
		pressTab();
		expect(document.activeElement).toBe(last);
	});
});
