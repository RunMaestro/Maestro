import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockTheme } from '../../../helpers/mockTheme';
import { AutoRunFolderSizeBanner } from '../../../../renderer/components/AutoRun/AutoRunFolderSizeBanner';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { describeAutoRunDocumentCap } from '../../../../shared/autoRunDocumentLimit';

const theme = createMockTheme() as any;

describe('AutoRunFolderSizeBanner', () => {
	beforeEach(() => {
		localStorage.clear();
		useBatchStore.setState({ documentListTruncation: null });
	});

	it('renders nothing when the folder is under the cap', () => {
		const { container } = render(<AutoRunFolderSizeBanner theme={theme} />);
		expect(container).toBeEmptyDOMElement();
	});

	it('says how many documents the folder holds and how many are shown', () => {
		useBatchStore.setState({ documentListTruncation: { totalFound: 6279, shown: 1000 } });
		render(<AutoRunFolderSizeBanner theme={theme} />);

		expect(screen.getByText('Auto Run Folder Too Large')).toBeInTheDocument();
		expect(
			screen.getByText(describeAutoRunDocumentCap({ totalFound: 6279, shown: 1000 }))
		).toBeInTheDocument();
	});

	it('offers to change the folder', () => {
		useBatchStore.setState({ documentListTruncation: { totalFound: 6279, shown: 1000 } });
		const onChangeFolder = vi.fn();
		render(<AutoRunFolderSizeBanner theme={theme} onChangeFolder={onChangeFolder} />);

		fireEvent.click(screen.getByRole('button', { name: /Change Folder/ }));
		expect(onChangeFolder).toHaveBeenCalledTimes(1);
	});

	it('disappears once the folder is back under the cap', () => {
		useBatchStore.setState({ documentListTruncation: { totalFound: 6279, shown: 1000 } });
		render(<AutoRunFolderSizeBanner theme={theme} />);
		expect(screen.getByText('Auto Run Folder Too Large')).toBeInTheDocument();

		act(() => {
			useBatchStore.setState({ documentListTruncation: null });
		});
		expect(screen.queryByText('Auto Run Folder Too Large')).not.toBeInTheDocument();
	});
});
