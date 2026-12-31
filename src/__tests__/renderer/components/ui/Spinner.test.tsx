import { render, screen } from '@testing-library/react';
import { RefreshCw } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import { Spinner } from '../../../../renderer/components/ui/Spinner';

describe('Spinner', () => {
	it('rotates a wrapper, never the svg, so Chromium can composite it', () => {
		const { container } = render(<Spinner />);

		expect(screen.getByRole('status', { name: 'Loading' })).toHaveClass('animate-spin');
		expect(container.querySelector('svg')).not.toHaveClass('animate-spin');
	});

	it('keeps a still, silent icon when it is not spinning', () => {
		const { container } = render(<Spinner icon={RefreshCw} spinning={false} />);

		expect(container.querySelector('.animate-spin')).toBeNull();
		expect(screen.queryByRole('status')).toBeNull();
		expect(screen.getByTestId('refreshcw-icon')).toBeInTheDocument();
	});
});
