import { useRef } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useCommandKeyShortcut } from '../../../../renderer/hooks/keyboard/useCommandKeyShortcut';

function UnscopedHarness({ onTrigger }: { onTrigger: () => void }) {
	useCommandKeyShortcut('s', onTrigger, true);
	return <input aria-label="unscoped-input" />;
}

function ScopedHarness({ onTrigger }: { onTrigger: () => void }) {
	const scopeRef = useRef<HTMLDivElement>(null);
	useCommandKeyShortcut('s', onTrigger, true, { scopeRef });
	return (
		<div>
			<div ref={scopeRef}>
				<input aria-label="inside-input" />
			</div>
			<input aria-label="outside-input" />
		</div>
	);
}

describe('useCommandKeyShortcut', () => {
	it('invokes handler regardless of focus when no scopeRef is provided', () => {
		const onTrigger = vi.fn();
		render(<UnscopedHarness onTrigger={onTrigger} />);

		const input = screen.getByLabelText('unscoped-input');
		const event = new KeyboardEvent('keydown', {
			key: 's',
			metaKey: true,
			bubbles: true,
			cancelable: true,
		});
		input.dispatchEvent(event);

		expect(onTrigger).toHaveBeenCalledTimes(1);
		expect(event.defaultPrevented).toBe(true);
	});

	it('invokes handler only when target or focus is inside scopeRef', () => {
		const onTrigger = vi.fn();
		render(<ScopedHarness onTrigger={onTrigger} />);

		const insideInput = screen.getByLabelText('inside-input');
		const outsideInput = screen.getByLabelText('outside-input');

		outsideInput.focus();
		const outsideEvent = new KeyboardEvent('keydown', {
			key: 's',
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		outsideInput.dispatchEvent(outsideEvent);
		expect(onTrigger).not.toHaveBeenCalled();
		expect(outsideEvent.defaultPrevented).toBe(false);

		insideInput.focus();
		fireEvent.keyDown(insideInput, { key: 's', ctrlKey: true });
		expect(onTrigger).toHaveBeenCalledTimes(1);
	});

	it('falls back to document.activeElement when the event target is not an Element', () => {
		const onTrigger = vi.fn();
		render(<ScopedHarness onTrigger={onTrigger} />);

		const insideInput = screen.getByLabelText('inside-input');
		const outsideInput = screen.getByLabelText('outside-input');

		outsideInput.focus();
		const outsideDocEvent = new KeyboardEvent('keydown', {
			key: 's',
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		document.dispatchEvent(outsideDocEvent);
		expect(onTrigger).not.toHaveBeenCalled();
		expect(outsideDocEvent.defaultPrevented).toBe(false);

		insideInput.focus();
		const insideDocEvent = new KeyboardEvent('keydown', {
			key: 's',
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		document.dispatchEvent(insideDocEvent);
		expect(onTrigger).toHaveBeenCalledTimes(1);
		expect(insideDocEvent.defaultPrevented).toBe(true);
	});
});
