/**
 * The theatre modal hangs its card in the gilt frame under the velvet bar, and
 * keeps the Modal contract: Escape and the backdrop answer `onClose`, the bar's
 * X answers `onCloseButton` when one is given.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { TheatreModal } from '../../../../renderer/components/ui/TheatreModal';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

function renderTheatre(props: Partial<React.ComponentProps<typeof TheatreModal>> = {}) {
	const onClose = props.onClose ?? vi.fn();
	renderWithLayerStack(
		<TheatreModal
			theme={mockTheme}
			title="Stage Door"
			priority={321}
			onClose={onClose}
			width={480}
			resizeKey="theatre-modal-test"
			{...props}
		>
			<p>On stage</p>
		</TheatreModal>
	);
	return { onClose };
}

describe('TheatreModal', () => {
	beforeEach(() => {
		useSettingsStore.setState({ modalSizes: {} });
	});

	it('hangs the card in the gilt frame under the velvet bar', () => {
		renderTheatre({ barLeading: <span data-testid="bar-emblem" /> });

		const bar = screen.getByTestId('theatre-modal-bar');
		expect(bar).toHaveTextContent('Stage Door');
		expect(bar).toContainElement(screen.getByTestId('bar-emblem'));
		expect(document.querySelector('[data-modal-frame] [data-testid="gilt-frame"]')).not.toBeNull();
		expect(screen.getByText('On stage')).toBeInTheDocument();
	});

	it('sends the X to onClose when no separate close handler is given', () => {
		const { onClose } = renderTheatre();

		fireEvent.click(screen.getByRole('button', { name: 'Close modal' }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('sends the X to onCloseButton and Escape to onClose when both are given', async () => {
		const onCloseButton = vi.fn();
		const { onClose } = renderTheatre({ onCloseButton });

		fireEvent.click(screen.getByRole('button', { name: 'Close modal' }));
		expect(onCloseButton).toHaveBeenCalledTimes(1);
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
	});
});
