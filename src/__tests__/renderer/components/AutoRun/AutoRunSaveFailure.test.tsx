/**
 * A document that did not reach the disk is not saved: the draft stays, the user
 * is told why, and no run is set up over text the run would not see.
 *
 * The main process reports a failed write as `{ success: false, error }`. It does
 * not reject, so a `catch` alone never sees it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { AutoRun } from '../../../../renderer/components/AutoRun';
import { AutoRunExpandedModal } from '../../../../renderer/components/AutoRun/AutoRunExpandedModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import {
	configureAutoRunMaestroMock,
	createAutoRunDefaultProps,
} from '../../../helpers/autoRunTestHarness';
import { resetAllStores } from '../../../helpers/resetStores';

vi.mock('../../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});
vi.mock('../../../../renderer/components/AutoRun/AutoRunDocumentSelector', async () =>
	(await import('../../../helpers/autoRunTestHarness')).autoRunDocumentSelectorModuleMock()
);

const REASON = 'EACCES: permission denied';
const REFUSED = { success: false, error: REASON };

let writeDoc: ReturnType<typeof configureAutoRunMaestroMock>['autorun']['writeDoc'];
const onOpenBatchRunner = vi.fn();
const toasts = () => useNotificationStore.getState().toasts;
const type = (value: string) =>
	fireEvent.change(screen.getByRole('textbox'), { target: { value } });
/** Shown while the text is unsaved. The window draws one of its own beside the panel's. */
const saveButton = () => screen.queryAllByRole('button', { name: /^save/i })[0];

function show(surface: 'panel' | 'expanded window', overrides = {}) {
	const props = createAutoRunDefaultProps({ onOpenBatchRunner, ...overrides });
	render(
		<LayerStackProvider>
			{surface === 'panel' ? (
				<AutoRun {...props} />
			) : (
				<AutoRunExpandedModal {...(props as any)} onClose={vi.fn()} />
			)}
		</LayerStackProvider>
	);
}
/** The Run button that saves first. The window draws its own beside the panel's. */
const run = () =>
	act(async () => {
		fireEvent.click(screen.getAllByTitle('Run auto-run on tasks')[0]);
	});

beforeEach(() => {
	resetAllStores();
	onOpenBatchRunner.mockReset();
	writeDoc = configureAutoRunMaestroMock().autorun.writeDoc;
});

describe.each(['panel', 'expanded window'] as const)('Run from the %s', (surface) => {
	it.each([
		['is refused', () => writeDoc.mockResolvedValue(REFUSED as never)],
		['fails outright', () => writeDoc.mockRejectedValue(new Error(REASON))],
	])('stops and says why when the save %s', async (_label, breakSave) => {
		breakSave();
		show(surface);
		type('Unsaved work');
		await waitFor(() => expect(saveButton()).toBeInTheDocument());

		await run();

		expect(writeDoc).toHaveBeenCalledTimes(1);
		expect(onOpenBatchRunner).not.toHaveBeenCalled();
		expect(toasts()).toHaveLength(1);
		expect(toasts()[0]).toMatchObject({ color: 'red', message: expect.stringContaining(REASON) });
		// Still a draft, so it can be saved again (the window looks for one every 100 ms)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 120));
		});
		expect(screen.getByRole('textbox')).toHaveValue('Unsaved work');
		expect(saveButton()).toBeInTheDocument();
	});

	it('opens the setup only once the save has landed', async () => {
		let land!: (result: unknown) => void;
		writeDoc.mockReturnValue(new Promise((resolve) => (land = resolve)) as never);
		show(surface);
		type('Saved work');
		await waitFor(() => expect(saveButton()).toBeInTheDocument());

		await run();
		expect(onOpenBatchRunner).not.toHaveBeenCalled();

		await act(async () => land({ success: true }));
		expect(onOpenBatchRunner).toHaveBeenCalledTimes(1);
		expect(toasts()).toEqual([]);
	});
});

describe('other writes of the document', () => {
	it('keeps a refused reset of the tasks unsaved, and says why', async () => {
		writeDoc.mockResolvedValue(REFUSED as never);
		show('panel', { content: '- [x] Done' });
		fireEvent.click(screen.getByTitle(/reset 1 completed task/i));
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Reset Tasks' }));
		});

		expect(writeDoc).toHaveBeenCalledTimes(1);
		expect(toasts()[0]?.message).toContain(REASON);
		expect(saveButton()).toBeInTheDocument();
	});
});
