/**
 * The Auto Run editor closes whenever another panel tab opens. Its caret and
 * scroll offset have to be on the agent's record by then, and only on the record
 * of the agent whose document it was showing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { AutoRun } from '../../../../renderer/components/AutoRun';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import {
	configureAutoRunMaestroMock,
	createAutoRunDefaultProps,
} from '../../../helpers/autoRunTestHarness';
import { createMockSession } from '../../../helpers/mockSession';
import { resetAllStores } from '../../../helpers/resetStores';

vi.mock('../../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});
vi.mock('../../../../renderer/components/AutoRun/AutoRunDocumentSelector', async () =>
	(await import('../../../helpers/autoRunTestHarness')).autoRunDocumentSelectorModuleMock()
);

const TEXT = 'A document long enough to hold a caret';
const agent = (id: string, position = 0, file = 'Phase 1') =>
	createMockSession({
		id,
		autoRunSelectedFile: file,
		autoRunCursorPosition: position,
		autoRunEditScrollPos: 0,
	});
const record = (id: string) =>
	useSessionStore.getState().sessions.find((session) => session.id === id)!;
const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox');

const onStateChange = vi.fn();
/** Auto Run on one agent's document, fed from that agent's record as the panel feeds it. */
function Panel({ id, mode = 'edit' }: { id: string; mode?: 'edit' | 'preview' }) {
	const [shown, setShown] = React.useState(mode);
	return (
		<LayerStackProvider>
			<AutoRun
				{...createAutoRunDefaultProps({
					sessionId: id,
					content: TEXT,
					selectedFile: 'Phase 1',
					mode: shown,
					onModeChange: setShown,
					onStateChange,
					initialCursorPosition: record(id).autoRunCursorPosition,
					initialEditScrollPos: record(id).autoRunEditScrollPos,
				})}
			/>
		</LayerStackProvider>
	);
}

beforeEach(() => {
	resetAllStores();
	configureAutoRunMaestroMock();
	onStateChange.mockReset();
	vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
	useSessionStore.setState({ sessions: [agent('one'), agent('two', 4)], activeSessionId: 'one' });
});
afterEach(() => {
	vi.useRealTimers();
});
const frames = () => act(() => vi.advanceTimersByTime(100));

describe('Auto Run editor position', () => {
	it('is recorded when the editor closes, and put back when it opens', () => {
		const first = render(<Panel id="one" />);
		frames();
		editor().setSelectionRange(10, 10);
		editor().scrollTop = 120;
		first.unmount();
		expect(record('one')).toMatchObject({ autoRunCursorPosition: 10, autoRunEditScrollPos: 120 });

		render(<Panel id="one" />);
		frames();
		expect(editor().selectionStart).toBe(10);
		expect(editor().scrollTop).toBe(120);
	});

	it('goes to the agent whose document it was, not to the one now active', () => {
		const view = render(<Panel id="one" />);
		frames();
		editor().setSelectionRange(10, 10);

		// The active agent changes first; the editor closes after
		act(() => useSessionStore.setState({ activeSessionId: 'two' }));
		view.unmount();

		expect(record('one').autoRunCursorPosition).toBe(10);
		expect(record('two').autoRunCursorPosition).toBe(4);
	});

	it('follows the agent when the same editor is handed to another one', () => {
		const view = render(<Panel id="one" />);
		frames();
		editor().setSelectionRange(10, 10);

		view.rerender(<Panel id="two" />);
		frames();
		expect(record('one').autoRunCursorPosition).toBe(10);
		expect(editor().selectionStart).toBe(4);

		view.unmount();
		expect(record('two').autoRunCursorPosition).toBe(4);
	});

	it('is not recorded against a document picked in the meantime', () => {
		const view = render(<Panel id="one" />);
		frames();
		editor().setSelectionRange(10, 10);
		act(() =>
			useSessionStore.setState({ sessions: [agent('one', 0, 'Phase 2'), agent('two', 4)] })
		);
		view.unmount();
		expect(record('one').autoRunCursorPosition).toBe(0);
	});

	it('survives a look at the preview', () => {
		const view = render(<Panel id="one" />);
		frames();
		editor().setSelectionRange(10, 10);

		fireEvent.click(screen.getByTitle('Switch to preview'));
		frames();
		expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
		expect(onStateChange).toHaveBeenLastCalledWith(
			expect.objectContaining({ mode: 'preview', cursorPosition: 10 })
		);

		fireEvent.click(screen.getByTitle('Switch to edit'));
		frames();
		expect(editor().selectionStart).toBe(10);

		fireEvent.click(screen.getByTitle('Switch to preview'));
		frames();
		view.unmount();
		expect(record('one').autoRunCursorPosition).toBe(10);
	});
});
