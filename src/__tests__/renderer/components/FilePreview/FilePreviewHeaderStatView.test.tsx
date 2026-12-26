/**
 * One stat of the File Preview header (subbar and phone sheet) with an action, as the Dataview time has: the button
 * runs the action, and cannot be pressed again while it is running.
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RefreshCw } from 'lucide-react';
import { FilePreviewHeaderStatView } from '../../../../renderer/components/FilePreview/FilePreviewActionsSheet';
import { mockTheme } from '../../../helpers/mockTheme';

describe('FilePreviewHeaderStatView', () => {
	it('runs the action of a stat, once per run', () => {
		const onClick = vi.fn();
		const stat = (busy: boolean) => (
			<FilePreviewHeaderStatView
				theme={mockTheme}
				stat={{
					key: 'dataview',
					label: 'Dataview',
					value: 'Jan 5, 2026, 02:30 PM',
					action: { icon: RefreshCw, label: 'Refresh Dataview', onClick, busy },
				}}
			/>
		);
		const { rerender } = render(stat(false));
		const button = screen.getByRole('button', { name: 'Refresh Dataview' });
		fireEvent.click(button);
		rerender(stat(true));
		fireEvent.click(button);
		expect(onClick).toHaveBeenCalledTimes(1);
		expect(button.getAttribute('aria-busy')).toBe('true');
	});
});
