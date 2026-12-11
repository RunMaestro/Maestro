import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CodeCopyButton } from '../../../../renderer/components/CodeFence/CodeCopyButton';
import { COPIED_FEEDBACK_MS } from '../../../../renderer/hooks/ui/useCopiedFeedback';
import { mockTheme } from '../../../helpers/mockTheme';

/** Click the button and let the awaited copy settle. */
async function clickCopy() {
	await act(async () => {
		fireEvent.click(screen.getByTestId('code-copy-button'));
	});
}

describe('CodeCopyButton', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// Regression: Quick Chat passed a bare clipboard write as onCopy and its window
	// mounts no center flash, so a click showed nothing. The button owns the feedback.
	it('shows a Copied checkmark after a copy, then reverts', async () => {
		vi.useFakeTimers();
		const onCopy = vi.fn(async () => true);
		render(<CodeCopyButton code="ffmpeg -i in.mp4" theme={mockTheme} onCopy={onCopy} />);

		await clickCopy();

		expect(onCopy).toHaveBeenCalledWith('ffmpeg -i in.mp4');
		const button = screen.getByTestId('code-copy-button');
		expect(button).toHaveAttribute('data-copied', 'true');
		expect(button).toHaveAttribute('aria-label', 'Copied');

		act(() => {
			vi.advanceTimersByTime(COPIED_FEEDBACK_MS);
		});
		expect(button).not.toHaveAttribute('data-copied');
		expect(button).toHaveAttribute('aria-label', 'Copy code');
	});

	it('shows the checkmark for a handler that returns nothing', async () => {
		render(<CodeCopyButton code="x" theme={mockTheme} onCopy={() => undefined} />);
		await clickCopy();
		expect(screen.getByTestId('code-copy-button')).toHaveAttribute('data-copied', 'true');
	});

	it('shows no checkmark when the copy reports failure', async () => {
		render(<CodeCopyButton code="x" theme={mockTheme} onCopy={async () => false} />);
		await clickCopy();
		expect(screen.getByTestId('code-copy-button')).not.toHaveAttribute('data-copied');
	});
});
