/**
 * The Playbook view of a running Auto Run. A goal run has no documents, and
 * scoping the document picker to that empty list used to claim "No Documents
 * Found" in the middle of a healthy run.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AutoRunExpandedModal } from '../../../../renderer/components/AutoRun/AutoRunExpandedModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import type { BatchRunState } from '../../../../renderer/types';
import {
	configureAutoRunMaestroMock,
	createAutoRunDefaultProps,
} from '../../../helpers/autoRunTestHarness';
import { resetAllStores } from '../../../helpers/resetStores';

vi.mock('../../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});

function show(run: Partial<BatchRunState>) {
	const props = createAutoRunDefaultProps({
		mode: 'preview',
		content: '# Phase one',
		batchRunState: { ...DEFAULT_BATCH_STATE, isRunning: true, ...run },
	});
	render(
		<LayerStackProvider>
			<AutoRunExpandedModal
				{...(props as any)}
				onClose={vi.fn()}
				playbookView={{ errorPaused: false, onAutoFollowChange: vi.fn() }}
			/>
		</LayerStackProvider>
	);
}

beforeEach(() => {
	resetAllStores();
	configureAutoRunMaestroMock();
});

describe('Playbook view', () => {
	it('shows what a goal run is working from, not an empty folder', () => {
		show({
			goalMode: true,
			documents: [],
			goalText: 'Refresh the lab receipts',
			goalExitCriteria: 'Every receipt matches its source',
			goalRationale: 'Section 5 verified',
		});

		expect(screen.getByText('Refresh the lab receipts')).toBeInTheDocument();
		expect(screen.getByText('Every receipt matches its source')).toBeInTheDocument();
		expect(screen.getByText('Section 5 verified')).toBeInTheDocument();
		expect(screen.queryByText('No Documents Found')).not.toBeInTheDocument();
		// Nothing here is a document, so there is nothing to edit.
		expect(screen.queryByTitle('Preview document')).not.toBeInTheDocument();
	});

	it('shows the document of a document run', () => {
		show({ documents: ['test-doc'] });

		expect(screen.getByText('Phase one')).toBeInTheDocument();
		expect(screen.queryByText('No Documents Found')).not.toBeInTheDocument();
		expect(screen.getByTitle('Preview document')).toBeInTheDocument();
	});
});
