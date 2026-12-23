import { act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FilePreview } from '../../../../renderer/components/FilePreview';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { createLayerProbe, pressEscape } from '../../../helpers/layerProbe';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

vi.mock('../../../../renderer/components/FilePreview/markdownEditor', async () =>
	(await import('../../../helpers/mockMarkdownEditor')).markdownEditorModuleMock()
);

async function open(isTabMode: boolean) {
	const probe = createLayerProbe();
	const ui = (onClose: () => void) => (
		<>
			<probe.Probe />
			<FilePreview
				file={{ name: 'notes.txt', content: 'hello', path: '/test/notes.txt' }}
				onClose={onClose}
				theme={mockTheme}
				markdownEditMode={false}
				setMarkdownEditMode={vi.fn()}
				shortcuts={{}}
				isTabMode={isTabMode}
			/>
		</>
	);
	const first = vi.fn();
	const newest = vi.fn();
	const view = renderWithLayerStack(ui(first));
	await act(async () => view.rerender(ui(newest)));
	return { probe, first, newest, view };
}

describe('FilePreview layer', () => {
	it('registers a blocking overlay outside a tab, and Escape uses the newest onClose', async () => {
		const { probe, first, newest, view } = await open(false);
		expect(probe.layers()).toEqual([
			{
				type: 'overlay',
				priority: MODAL_PRIORITIES.FILE_PREVIEW,
				blocksLowerLayers: true,
				capturesFocus: true,
				blocksAppShortcuts: true,
				focusTrap: 'lenient',
				ariaLabel: 'File Preview',
				allowClickOutside: false,
			},
		]);

		pressEscape();
		expect(first).not.toHaveBeenCalled();
		expect(newest).toHaveBeenCalledTimes(1);

		view.rerender(<probe.Probe />);
		expect(probe.layers()).toEqual([]);
	});

	it('registers nothing in a tab, where Escape must not close it', async () => {
		const { probe, newest } = await open(true);
		expect(probe.layers()).toEqual([]);

		pressEscape();
		expect(newest).not.toHaveBeenCalled();
	});
});
