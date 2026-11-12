import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render as rtlRender, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
	AutoRunDocumentSelector,
	DOCUMENT_DROPDOWN_HEIGHT_KEY,
	DocTreeNode,
} from '../../../renderer/components/AutoRun/AutoRunDocumentSelector';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';

import { mockTheme } from '../../helpers/mockTheme';
import { getElevatedSurfaceColors } from '../../../renderer/utils/elevatedSurface';

// Wrap render with LayerStackProvider so useModalLayer (used by the doc
// selector dropdown to own Escape) has the context it expects.
const render = (ui: React.ReactElement, options?: Parameters<typeof rtlRender>[1]) =>
	rtlRender(<LayerStackProvider>{ui}</LayerStackProvider>, options);
// Mock lucide-react icons
vi.mock('lucide-react', () => ({
	ChevronDown: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="chevron-down" className={className} style={style}>
			▼
		</span>
	),
	ChevronRight: ({ className }: { className?: string }) => (
		<span data-testid="chevron-right" className={className}>
			▶
		</span>
	),
	RefreshCw: ({ className }: { className?: string }) => (
		<span data-testid="refresh-icon" className={className}>
			↻
		</span>
	),
	FolderOpen: ({ className }: { className?: string }) => (
		<span data-testid="folder-open" className={className}>
			📂
		</span>
	),
	Plus: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="plus-icon" className={className} style={style}>
			+
		</span>
	),
	Folder: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="folder-icon" className={className} style={style}>
			📁
		</span>
	),
	Search: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="search-icon" className={className} style={style}>
			🔍
		</span>
	),
	Target: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="target-icon" className={className} style={style}>
			◎
		</span>
	),
}));

// Mock theme utils (getExplorerFileIcon returns JSX with lucide-react icons)
vi.mock('../../../renderer/utils/theme', () => ({
	getExplorerFileIcon: () => <span data-testid="file-icon">📄</span>,
	getExplorerFolderIcon: () => <span data-testid="folder-icon">📁</span>,
}));

// Test theme

const defaultProps = {
	theme: mockTheme,
	documents: ['doc1', 'doc2', 'doc3'],
	selectedDocument: null,
	onSelectDocument: vi.fn(),
	onRefresh: vi.fn(),
	onChangeFolder: vi.fn(),
	onCreateDocument: vi.fn().mockResolvedValue(true),
	isLoading: false,
};

describe('AutoRunDocumentSelector', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('Exports', () => {
		it('exports DocTreeNode interface type', () => {
			// TypeScript compile-time check - if this compiles, the export exists
			const node: DocTreeNode = {
				name: 'test',
				type: 'file',
				path: 'test',
			};
			expect(node.name).toBe('test');
			expect(node.type).toBe('file');
		});

		it('exports AutoRunDocumentSelector component', () => {
			expect(AutoRunDocumentSelector).toBeDefined();
			// forwardRef components are objects with a $$typeof tag, not plain functions
			expect(AutoRunDocumentSelector).not.toBeNull();
		});
	});

	describe('Initial Render', () => {
		it('renders dropdown button with placeholder when no selection', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			expect(button).toBeInTheDocument();
			expect(button).toHaveTextContent('Select a document...');
		});

		it('renders dropdown button with selected document name', () => {
			render(<AutoRunDocumentSelector {...defaultProps} selectedDocument="doc1" />);

			const button = screen.getByRole('button', { name: /doc1\.md/i });
			expect(button).toBeInTheDocument();
			expect(button).toHaveTextContent('doc1.md');
		});

		it('renders create new document button', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const createButton = screen.getByTitle('Create new document');
			expect(createButton).toBeInTheDocument();
		});

		it('renders refresh button', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const refreshButton = screen.getByTitle('Refresh document list');
			expect(refreshButton).toBeInTheDocument();
		});

		it('renders change folder button', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const changeFolderButton = screen.getByTitle('Change folder');
			expect(changeFolderButton).toBeInTheDocument();
		});

		it('does not render a Bionify toggle (toggled globally via Cmd+K)', () => {
			render(<AutoRunDocumentSelector {...defaultProps} selectedDocument="doc1" />);

			expect(
				screen.queryByTitle('Enable Bionify for this document preview')
			).not.toBeInTheDocument();
			expect(
				screen.queryByTitle('Disable Bionify for this document preview')
			).not.toBeInTheDocument();
		});

		it('applies theme colors to dropdown button', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			expect(button).toHaveStyle({ backgroundColor: mockTheme.colors.bgActivity });
			expect(button).toHaveStyle({ color: mockTheme.colors.textMain });
		});
	});

	describe('Dropdown Toggle', () => {
		it('opens dropdown when button is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Dropdown should be visible with document options
			expect(screen.getByText('doc1.md')).toBeInTheDocument();
			expect(screen.getByText('doc2.md')).toBeInTheDocument();
			expect(screen.getByText('doc3.md')).toBeInTheDocument();
		});

		it('closes dropdown when button is clicked again', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);
			expect(screen.getByText('doc1.md')).toBeInTheDocument();

			fireEvent.click(button);
			expect(screen.queryByText('doc1.md')).not.toBeInTheDocument();
		});

		it('rotates chevron icon when dropdown is open', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			const chevron = within(button).getByTestId('chevron-down');

			// Initially not rotated
			expect(chevron.className).not.toContain('rotate-180');

			fireEvent.click(button);

			// Should have rotate-180 class when open
			expect(chevron.className).toContain('rotate-180');
		});
	});

	describe('Document Selection', () => {
		it('calls onSelectDocument when document is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			// Open dropdown
			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Click on a document
			const docButton = screen.getByText('doc2.md');
			fireEvent.click(docButton);

			expect(defaultProps.onSelectDocument).toHaveBeenCalledWith('doc2');
		});

		it('closes dropdown after selection', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			const docButton = screen.getByText('doc1.md');
			fireEvent.click(docButton);

			// Dropdown should be closed
			expect(screen.queryByText('doc2.md')).not.toBeInTheDocument();
		});

		it('highlights selected document in dropdown', () => {
			render(<AutoRunDocumentSelector {...defaultProps} selectedDocument="doc2" />);

			const button = screen.getByRole('button', { name: /doc2\.md/i });
			fireEvent.click(button);

			// In the flat list, the selected entry carries data-selected="true"
			// and is also the initial keyboard highlight (highlightedIndex starts
			// on the selected doc), so its background is the highlight tint.
			const selectedEntry = document.querySelector(
				'button[data-selected="true"][data-highlighted="true"]'
			) as HTMLElement | null;
			expect(selectedEntry).not.toBeNull();
			expect(selectedEntry).toHaveStyle({ color: mockTheme.colors.accent });
			expect(selectedEntry).toHaveStyle({
				backgroundColor: `${mockTheme.colors.accent}25`,
			});
		});
	});

	describe('Empty State', () => {
		it('shows empty message when no documents', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={[]} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			expect(screen.getByText('No markdown files found')).toBeInTheDocument();
		});
	});

	describe('Flat List Rendering (nested paths)', () => {
		// The dropdown is now a single flat keyboard-navigable list. Nested
		// document paths render as full path entries (e.g. "folder1/nested-doc.md")
		// rather than as expandable folders.
		it('renders nested documents as flat entries with full path', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['folder1/nested-doc', 'folder1/subfolder/deep-doc', 'root-doc']}
				/>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			expect(screen.getByText('folder1/nested-doc.md')).toBeInTheDocument();
			expect(screen.getByText('folder1/subfolder/deep-doc.md')).toBeInTheDocument();
			expect(screen.getByText('root-doc.md')).toBeInTheDocument();
		});

		it('selects a nested document by clicking its flat entry', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['folder1/nested-doc', 'folder1/subfolder/deep-doc', 'root-doc']}
				/>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			fireEvent.click(screen.getByText('folder1/nested-doc.md'));
			expect(defaultProps.onSelectDocument).toHaveBeenCalledWith('folder1/nested-doc');
		});

		it('marks the selected nested document with data-selected', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['folder1/nested-doc', 'folder1/subfolder/deep-doc', 'root-doc']}
					selectedDocument="folder1/subfolder/deep-doc"
				/>
			);

			const button = screen.getByRole('button', { name: /deep-doc\.md/i });
			fireEvent.click(button);

			// Both the trigger and the dropdown row show the doc text - pick
			// the dropdown row by its data-selected marker.
			const selectedButton = document.querySelector(
				'button[data-selected="true"]'
			) as HTMLElement | null;
			expect(selectedButton).not.toBeNull();
			expect(selectedButton?.textContent).toContain('folder1/subfolder/deep-doc.md');
		});
	});

	describe('Tree Rendering (nested-only docs)', () => {
		// Folders start collapsed on open and only reveal their files when the user
		// expands them. The empty-state ("No matches") is gated on an active filter,
		// so a collapsed folder with nothing selected must NOT show a false empty
		// state.
		const nestedTree: DocTreeNode[] = [
			{
				name: '2026-06-01-AI-Census',
				type: 'folder',
				path: '2026-06-01-AI-Census',
				children: [
					{
						name: 'CENSUS-01',
						type: 'file',
						path: '2026-06-01-AI-Census/CENSUS-01',
					},
					{
						name: 'CENSUS-02',
						type: 'file',
						path: '2026-06-01-AI-Census/CENSUS-02',
					},
				],
			},
		];
		const nestedDocuments = ['2026-06-01-AI-Census/CENSUS-01', '2026-06-01-AI-Census/CENSUS-02'];

		it('keeps folders collapsed on open and reveals files when expanded', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={nestedDocuments}
					documentTree={nestedTree}
					selectedDocument={null}
				/>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Folder starts collapsed -> nested files hidden, but no false empty state.
			expect(screen.queryByText('CENSUS-01.md')).not.toBeInTheDocument();
			expect(screen.queryByText('CENSUS-02.md')).not.toBeInTheDocument();
			expect(screen.queryByText(/No matches for/i)).not.toBeInTheDocument();

			// Expanding the folder reveals its files.
			fireEvent.click(screen.getByText('2026-06-01-AI-Census'));
			expect(screen.getByText('CENSUS-01.md')).toBeInTheDocument();
			expect(screen.getByText('CENSUS-02.md')).toBeInTheDocument();
		});

		it('shows "No matches" only when a filter query excludes everything', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={nestedDocuments}
					documentTree={nestedTree}
					selectedDocument={null}
				/>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			const filter = screen.getByPlaceholderText('Filter documents...');
			fireEvent.change(filter, { target: { value: 'zzz-no-such-doc' } });

			expect(screen.getByText(/No matches for/i)).toBeInTheDocument();
		});
	});

	describe('Goal Plans group', () => {
		const tree: DocTreeNode[] = [
			{ name: 'doc1', type: 'file', path: 'doc1' },
			{ name: 'doc2', type: 'file', path: 'doc2' },
		];
		const goalPlans = ['Goals/2026-11-12-ship-it.plan', 'Goals/2026-11-13-refactor.plan'];

		const openDropdown = () =>
			fireEvent.click(screen.getByRole('button', { name: /select a document/i }));

		it('lists Plan Docs under a separate "Goal Plans" heading, apart from the playbooks', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc1', 'doc2']}
					documentTree={tree}
					goalPlans={goalPlans}
				/>
			);
			openDropdown();

			const group = screen.getByTestId('autorun-goal-plans-group');
			expect(within(group).getByText('Goal Plans')).toBeInTheDocument();
			expect(within(group).getByText('2026-11-12-ship-it.plan.md')).toBeInTheDocument();
			expect(within(group).getByText('2026-11-13-refactor.plan.md')).toBeInTheDocument();
			// Playbooks stay outside the group.
			expect(within(group).queryByText('doc1.md')).not.toBeInTheDocument();
			expect(screen.getByText('doc1.md')).toBeInTheDocument();
		});

		it('opens a Plan Doc by its folder-relative path when clicked', () => {
			const onSelectDocument = vi.fn();
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc1', 'doc2']}
					documentTree={tree}
					goalPlans={goalPlans}
					onSelectDocument={onSelectDocument}
				/>
			);
			openDropdown();

			fireEvent.click(screen.getByText('2026-11-13-refactor.plan.md'));
			expect(onSelectDocument).toHaveBeenCalledWith('Goals/2026-11-13-refactor.plan');
			expect(screen.queryByTestId('autorun-document-dropdown')).not.toBeInTheDocument();
		});

		it('renders no group when the folder has no Plan Docs', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc1', 'doc2']}
					documentTree={tree}
				/>
			);
			openDropdown();

			expect(screen.queryByTestId('autorun-goal-plans-group')).not.toBeInTheDocument();
			expect(screen.queryByText('Goal Plans')).not.toBeInTheDocument();
		});

		it('shows the group, not the empty state, when the folder holds only Plan Docs', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={[]}
					documentTree={[]}
					goalPlans={goalPlans}
				/>
			);
			openDropdown();

			expect(screen.queryByText('No markdown files found')).not.toBeInTheDocument();
			expect(screen.getByTestId('autorun-goal-plans-group')).toBeInTheDocument();
			expect(screen.getByPlaceholderText('Filter documents...')).toBeInTheDocument();
		});

		it('filters Plan Docs with the same fuzzy filter as the playbooks', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc1', 'doc2']}
					documentTree={tree}
					goalPlans={goalPlans}
				/>
			);
			openDropdown();

			fireEvent.change(screen.getByPlaceholderText('Filter documents...'), {
				target: { value: 'refactor' },
			});

			const group = screen.getByTestId('autorun-goal-plans-group');
			expect(within(group).getByText('2026-11-13-refactor.plan.md')).toBeInTheDocument();
			expect(within(group).queryByText('2026-11-12-ship-it.plan.md')).not.toBeInTheDocument();
			expect(screen.queryByText('doc1.md')).not.toBeInTheDocument();
		});

		it('reaches Plan Docs with the arrow keys after the playbooks', () => {
			const onSelectDocument = vi.fn();
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc1', 'doc2']}
					documentTree={tree}
					goalPlans={goalPlans}
					onSelectDocument={onSelectDocument}
				/>
			);
			openDropdown();

			const filter = screen.getByPlaceholderText('Filter documents...');
			// doc1 (start) -> doc2 -> first Plan Doc.
			fireEvent.keyDown(filter, { key: 'ArrowDown' });
			fireEvent.keyDown(filter, { key: 'ArrowDown' });
			fireEvent.keyDown(filter, { key: 'Enter' });
			expect(onSelectDocument).toHaveBeenCalledWith('Goals/2026-11-12-ship-it.plan');
		});

		it('lists Plan Docs in the flat fallback when no tree is provided', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc1']}
					goalPlans={['Goals/2026-11-12-ship-it.plan']}
				/>
			);
			openDropdown();

			const group = screen.getByTestId('autorun-goal-plans-group');
			expect(within(group).getByText('2026-11-12-ship-it.plan.md')).toBeInTheDocument();
			expect(screen.getByText('doc1.md')).toBeInTheDocument();
		});
	});

	describe('Click Outside', () => {
		it('closes dropdown when clicking outside', () => {
			render(
				<div>
					<div data-testid="outside">Outside element</div>
					<AutoRunDocumentSelector {...defaultProps} />
				</div>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);
			expect(screen.getByText('doc1.md')).toBeInTheDocument();

			// Click outside
			fireEvent.mouseDown(screen.getByTestId('outside'));
			expect(screen.queryByText('doc1.md')).not.toBeInTheDocument();
		});
	});

	describe('Escape Key', () => {
		it('closes dropdown when Escape is pressed', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);
			expect(screen.getByText('doc1.md')).toBeInTheDocument();

			fireEvent.keyDown(document, { key: 'Escape' });
			expect(screen.queryByText('doc1.md')).not.toBeInTheDocument();
		});

		it('returns focus to button after closing with Escape', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			fireEvent.keyDown(document, { key: 'Escape' });

			expect(document.activeElement).toBe(button);
		});
	});

	describe('Refresh Button', () => {
		it('calls onRefresh when clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const refreshButton = screen.getByTitle('Refresh document list');
			fireEvent.click(refreshButton);

			expect(defaultProps.onRefresh).toHaveBeenCalledTimes(1);
		});

		it('is disabled when loading', () => {
			render(<AutoRunDocumentSelector {...defaultProps} isLoading={true} />);

			const refreshButton = screen.getByTitle('Refresh document list');
			expect(refreshButton).toBeDisabled();
		});

		it('shows spinning icon when loading', () => {
			render(<AutoRunDocumentSelector {...defaultProps} isLoading={true} />);

			const refreshIcon = screen.getByTestId('refresh-icon');
			expect(refreshIcon.className).toContain('animate-spin');
		});

		it('does not show spinning icon when not loading', () => {
			render(<AutoRunDocumentSelector {...defaultProps} isLoading={false} />);

			const refreshIcon = screen.getByTestId('refresh-icon');
			expect(refreshIcon.className).not.toContain('animate-spin');
		});
	});

	describe('Change Folder Button', () => {
		it('calls onChangeFolder when top-level button clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const changeFolderButton = screen.getByTitle('Change folder');
			fireEvent.click(changeFolderButton);

			expect(defaultProps.onChangeFolder).toHaveBeenCalledTimes(1);
		});

		it('calls onChangeFolder from dropdown option', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			// Open dropdown
			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Click "Change Folder..." option in dropdown
			const changeFolderOption = screen.getByText('Change Folder...');
			fireEvent.click(changeFolderOption);

			expect(defaultProps.onChangeFolder).toHaveBeenCalledTimes(1);
		});

		it('closes dropdown when Change Folder option is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);
			expect(screen.getByText('doc1.md')).toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: /Change Folder/ }));
			expect(screen.queryByText('doc1.md')).not.toBeInTheDocument();
		});
	});

	describe('Create Document Modal', () => {
		it('opens modal when create button is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const createButton = screen.getByTitle('Create new document');
			fireEvent.click(createButton);

			expect(screen.getByRole('dialog', { name: /create new document/i })).toBeInTheDocument();
		});

		it('renders modal with correct elements', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			expect(screen.getByText('Document Name')).toBeInTheDocument();
			expect(screen.getByPlaceholderText('my-tasks')).toBeInTheDocument();
			expect(screen.getByRole('button', { name: /cancel/i })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: /^create$/i })).toBeInTheDocument();
		});

		it('focuses input when modal opens', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			await waitFor(() => {
				const input = screen.getByPlaceholderText('my-tasks');
				expect(document.activeElement).toBe(input);
			});
		});

		it('closes modal when Cancel is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			expect(screen.getByRole('dialog')).toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('closes modal when backdrop is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const dialog = screen.getByRole('dialog');

			// Click on the backdrop (the dialog element itself, not its children)
			fireEvent.click(dialog);
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('does not close modal when modal content is clicked', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			// Click on the input inside the modal
			fireEvent.click(screen.getByPlaceholderText('my-tasks'));
			expect(screen.getByRole('dialog')).toBeInTheDocument();
		});

		it('closes modal on Escape key', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			expect(screen.getByRole('dialog')).toBeInTheDocument();

			fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('clears input when modal is closed', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'test-doc' } });
			expect(input).toHaveValue('test-doc');

			fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

			// Reopen modal
			fireEvent.click(screen.getByTitle('Create new document'));
			expect(screen.getByPlaceholderText('my-tasks')).toHaveValue('');
		});
	});

	describe('Duplicate Detection', () => {
		it('shows error when document name already exists', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={['existing-doc', 'doc2']} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'existing-doc' } });

			expect(screen.getByText(/a document with this name already exists/i)).toBeInTheDocument();
		});

		it('shows error for case-insensitive duplicates', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={['ExistingDoc', 'doc2']} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'existingdoc' } });

			expect(screen.getByText(/a document with this name already exists/i)).toBeInTheDocument();
		});

		it('shows error when adding .md makes duplicate', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={['test-doc', 'doc2']} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'test-doc.md' } });

			expect(screen.getByText(/a document with this name already exists/i)).toBeInTheDocument();
		});

		it('disables Create button when duplicate', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={['existing-doc', 'doc2']} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'existing-doc' } });

			const createButton = screen.getByRole('button', { name: /^create$/i });
			expect(createButton).toBeDisabled();
		});

		it('applies error border color to input when duplicate', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={['existing-doc', 'doc2']} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'existing-doc' } });

			expect(input).toHaveStyle({ borderColor: mockTheme.colors.error });
		});
	});

	describe('Form Submission', () => {
		it('calls onCreateDocument when Create button is clicked', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });

			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('new-doc');
			});
		});

		it('calls onCreateDocument when Enter is pressed', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('new-doc');
			});
		});

		it('does not submit when name is empty', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			expect(defaultProps.onCreateDocument).not.toHaveBeenCalled();
		});

		it('does not submit when name is only whitespace', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: '   ' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			expect(defaultProps.onCreateDocument).not.toHaveBeenCalled();
		});

		it('disables Create button when input is empty', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const createButton = screen.getByRole('button', { name: /^create$/i });
			expect(createButton).toBeDisabled();
		});

		it('shows Creating... state during submission', async () => {
			const slowCreateDocument = vi
				.fn()
				.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(true), 100)));

			render(<AutoRunDocumentSelector {...defaultProps} onCreateDocument={slowCreateDocument} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			expect(screen.getByText('Creating...')).toBeInTheDocument();

			await waitFor(() => {
				expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
			});
		});

		it('closes modal on successful creation', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
			});
		});

		it('keeps modal open on failed creation', async () => {
			const failingCreate = vi.fn().mockResolvedValue(false);

			render(<AutoRunDocumentSelector {...defaultProps} onCreateDocument={failingCreate} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(screen.getByRole('dialog')).toBeInTheDocument();
			});
		});
	});

	describe('File Extension Handling', () => {
		it('adds .md extension if not provided', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('new-doc');
			});
		});

		it('strips .md extension from document name', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc.md' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('new-doc');
			});
		});

		it('strips .MD extension (case insensitive)', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc.MD' } });
			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('new-doc');
			});
		});
	});

	describe('Folder Selection in Create Modal', () => {
		const documentTree: DocTreeNode[] = [
			{
				name: 'folder1',
				type: 'folder',
				path: 'folder1',
				children: [
					{
						name: 'subfolder',
						type: 'folder',
						path: 'folder1/subfolder',
						children: [],
					},
				],
			},
			{
				name: 'folder2',
				type: 'folder',
				path: 'folder2',
				children: [],
			},
		];

		it('shows folder selector when tree has folders', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			expect(screen.getByText('Location')).toBeInTheDocument();
			expect(screen.getByRole('combobox')).toBeInTheDocument();
		});

		it('does not show folder selector when no tree', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			expect(screen.queryByText('Location')).not.toBeInTheDocument();
		});

		it('does not show folder selector when tree is empty', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={[]} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			expect(screen.queryByText('Location')).not.toBeInTheDocument();
		});

		it('lists all folders in selector', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const select = screen.getByRole('combobox');
			expect(select).toBeInTheDocument();

			// Check options
			const options = within(select).getAllByRole('option');
			expect(options).toHaveLength(4); // Root + folder1 + subfolder + folder2
		});

		it('creates document in selected folder', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			// Select folder
			const select = screen.getByRole('combobox');
			fireEvent.change(select, { target: { value: 'folder1' } });

			// Enter document name
			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'nested-doc' } });

			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('folder1/nested-doc');
			});
		});

		it('creates document in nested folder', async () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const select = screen.getByRole('combobox');
			fireEvent.change(select, { target: { value: 'folder1/subfolder' } });

			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'deep-doc' } });

			fireEvent.click(screen.getByRole('button', { name: /^create$/i }));

			await waitFor(() => {
				expect(defaultProps.onCreateDocument).toHaveBeenCalledWith('folder1/subfolder/deep-doc');
			});
		});

		it('shows preview of full path in helper text', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const select = screen.getByRole('combobox');
			fireEvent.change(select, { target: { value: 'folder1' } });

			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'new-doc' } });

			expect(screen.getByText(/will create: folder1\/new-doc\.md/i)).toBeInTheDocument();
		});

		it('detects duplicate in subfolder', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['folder1/existing-doc']}
					documentTree={documentTree}
				/>
			);

			fireEvent.click(screen.getByTitle('Create new document'));

			const select = screen.getByRole('combobox');
			fireEvent.change(select, { target: { value: 'folder1' } });

			const input = screen.getByPlaceholderText('my-tasks');
			fireEvent.change(input, { target: { value: 'existing-doc' } });

			expect(
				screen.getByText(/a document with this name already exists in folder1/i)
			).toBeInTheDocument();
		});

		it('resets folder selection when modal closes', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const select = screen.getByRole('combobox');
			fireEvent.change(select, { target: { value: 'folder1' } });

			fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

			// Reopen and check
			fireEvent.click(screen.getByTitle('Create new document'));
			expect(screen.getByRole('combobox')).toHaveValue('');
		});
	});

	describe('Helper Text', () => {
		it('shows extension hint when no folder selected', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			expect(
				screen.getByText(/the \.md extension will be added automatically/i)
			).toBeInTheDocument();
		});

		it('shows path preview when folder is selected', () => {
			const documentTree: DocTreeNode[] = [
				{ name: 'folder1', type: 'folder', path: 'folder1', children: [] },
			];

			render(<AutoRunDocumentSelector {...defaultProps} documentTree={documentTree} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const select = screen.getByRole('combobox');
			fireEvent.change(select, { target: { value: 'folder1' } });

			// With folder selected, shows path preview instead of extension hint
			expect(
				screen.queryByText(/the \.md extension will be added automatically/i)
			).not.toBeInTheDocument();
			expect(screen.getByText(/will create: folder1\//i)).toBeInTheDocument();
		});
	});

	describe('Edge Cases', () => {
		it('handles documents with special characters', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['doc-with-dash', 'doc_with_underscore', 'doc.with.dots']}
				/>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			expect(screen.getByText('doc-with-dash.md')).toBeInTheDocument();
			expect(screen.getByText('doc_with_underscore.md')).toBeInTheDocument();
			expect(screen.getByText('doc.with.dots.md')).toBeInTheDocument();
		});

		it('handles document names with unicode', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={['日本語ドキュメント', 'émojis-📝']}
				/>
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			expect(screen.getByText('日本語ドキュメント.md')).toBeInTheDocument();
			expect(screen.getByText('émojis-📝.md')).toBeInTheDocument();
		});

		it('handles very long document names', () => {
			const longName = 'a'.repeat(200);
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={[longName]}
					selectedDocument={longName}
				/>
			);

			const button = screen.getByRole('button', { name: new RegExp(longName.substring(0, 50)) });
			expect(button).toBeInTheDocument();
		});

		it('handles rapid dropdown toggling', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });

			// Rapid toggling
			for (let i = 0; i < 10; i++) {
				fireEvent.click(button);
			}

			// Should be in a consistent state (even number of clicks = closed)
			expect(screen.queryByText('doc1.md')).not.toBeInTheDocument();
		});

		it('handles rapid refresh clicks', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const refreshButton = screen.getByTitle('Refresh document list');

			for (let i = 0; i < 5; i++) {
				fireEvent.click(refreshButton);
			}

			expect(defaultProps.onRefresh).toHaveBeenCalledTimes(5);
		});

		it('handles tree with only folders (no files)', () => {
			const foldersOnly: DocTreeNode[] = [
				{ name: 'folder1', type: 'folder', path: 'folder1', children: [] },
				{ name: 'folder2', type: 'folder', path: 'folder2', children: [] },
			];

			render(
				<AutoRunDocumentSelector {...defaultProps} documents={[]} documentTree={foldersOnly} />
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Should show empty message since no documents exist
			expect(screen.getByText('No markdown files found')).toBeInTheDocument();
		});

		it('handles XSS-like document names safely', () => {
			render(
				<AutoRunDocumentSelector {...defaultProps} documents={['<script>alert("xss")</script>']} />
			);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Should render as text, not execute
			const docElement = screen.getByText('<script>alert("xss")</script>.md');
			expect(docElement).toBeInTheDocument();
		});
	});

	describe('Styling', () => {
		it('applies theme colors to dropdown menu', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			const button = screen.getByRole('button', { name: /select a document/i });
			fireEvent.click(button);

			// Find the dropdown menu - the doc text is in a span, inside a button,
			// inside the scrollable list, inside the menu container (added when
			// the filter input was introduced).
			const docText = screen.getByText('doc1.md');
			const docButton = docText.closest('button');
			const scrollList = docButton?.parentElement;
			const menu = scrollList?.parentElement;
			expect(menu).toHaveStyle({
				backgroundColor: getElevatedSurfaceColors(mockTheme.colors).background,
			});
		});

		it('applies theme colors to create modal', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			// Find the modal content container - it's the inner div with the border style
			const modalHeader = screen.getByText('Create New Document');
			const modalContent = modalHeader.closest('div[style*="background"]');
			expect(modalContent).toHaveStyle({ backgroundColor: mockTheme.colors.bgSidebar });
		});

		it('applies loading opacity to refresh button', () => {
			render(<AutoRunDocumentSelector {...defaultProps} isLoading={true} />);

			const refreshButton = screen.getByTitle('Refresh document list');
			expect(refreshButton.className).toContain('opacity-50');
		});
	});

	describe('Resizable Height', () => {
		const originalInnerHeight = window.innerHeight;

		beforeEach(() => {
			installLocalStorageMock();
		});

		afterEach(() => {
			Object.defineProperty(window, 'innerHeight', {
				configurable: true,
				value: originalInnerHeight,
			});
		});

		const openDropdown = () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);
			fireEvent.click(screen.getByRole('button', { name: /select a document/i }));
			return screen.getByTestId('autorun-document-dropdown');
		};

		it('offers only a bottom-edge resize handle', () => {
			openDropdown();
			expect(screen.getByTestId('autorun-document-dropdown-resize-s')).toBeInTheDocument();
			expect(screen.queryByTestId('autorun-document-dropdown-resize-e')).not.toBeInTheDocument();
			expect(screen.queryByTestId('autorun-document-dropdown-resize-se')).not.toBeInTheDocument();
		});

		it('opens at the remembered height', () => {
			window.localStorage.setItem(DOCUMENT_DROPDOWN_HEIGHT_KEY, '400');
			expect(openDropdown()).toHaveStyle({ maxHeight: '400px' });
		});

		it('clamps a remembered height to the window so the bottom stays on screen', () => {
			Object.defineProperty(window, 'innerHeight', { configurable: true, value: 500 });
			window.localStorage.setItem(DOCUMENT_DROPDOWN_HEIGHT_KEY, '1200');
			// jsdom lays the dropdown out at top 0; the hook keeps an 8px margin.
			expect(openDropdown()).toHaveStyle({ maxHeight: '492px' });
		});
	});

	describe('Accessibility', () => {
		it('modal has correct aria attributes', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			fireEvent.click(screen.getByTitle('Create new document'));

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog).toHaveAttribute('aria-label', 'Create New Document');
		});

		it('buttons have accessible titles', () => {
			render(<AutoRunDocumentSelector {...defaultProps} />);

			expect(screen.getByTitle('Create new document')).toBeInTheDocument();
			expect(screen.getByTitle('Refresh document list')).toBeInTheDocument();
			expect(screen.getByTitle('Change folder')).toBeInTheDocument();
		});
	});

	describe('Folder Task Progress Badges', () => {
		const tree: DocTreeNode[] = [
			{
				name: 'phase-1',
				type: 'folder',
				path: 'phase-1',
				children: [
					{ name: 'A', type: 'file', path: 'phase-1/A' },
					{ name: 'B', type: 'file', path: 'phase-1/B' },
					{
						name: 'inner',
						type: 'folder',
						path: 'phase-1/inner',
						children: [{ name: 'C', type: 'file', path: 'phase-1/inner/C' }],
					},
				],
			},
			{
				name: 'untracked',
				type: 'folder',
				path: 'untracked',
				children: [{ name: 'D', type: 'file', path: 'untracked/D' }],
			},
		];
		const docs = ['phase-1/A', 'phase-1/B', 'phase-1/inner/C', 'untracked/D'];
		const taskCounts = new Map([
			['phase-1/A', { completed: 2, total: 4 }],
			['phase-1/B', { completed: 1, total: 2 }],
			['phase-1/inner/C', { completed: 0, total: 2 }],
		]);

		const openDropdown = () =>
			fireEvent.click(screen.getByRole('button', { name: /select a document/i }));

		const folderRow = (name: string) =>
			screen.getByText(name).closest('button') as HTMLButtonElement;

		it('shows a rolled-up percentage on a collapsed folder', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={docs}
					documentTree={tree}
					documentTaskCounts={taskCounts}
				/>
			);
			openDropdown();

			// 3 of 8 tasks across the whole subtree.
			expect(folderRow('phase-1')).toHaveTextContent('38% (8)');
		});

		it('shows a nested folder its own rollup when expanded', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={docs}
					documentTree={tree}
					documentTaskCounts={taskCounts}
				/>
			);
			openDropdown();
			fireEvent.click(screen.getByText('phase-1'));

			expect(folderRow('inner')).toHaveTextContent('0% (2)');
		});

		it('omits the badge for a folder whose documents have no tasks', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={docs}
					documentTree={tree}
					documentTaskCounts={taskCounts}
				/>
			);
			openDropdown();

			expect(folderRow('untracked')).not.toHaveTextContent('%');
		});

		it('keeps the folder badge describing the whole folder while filtering', () => {
			render(
				<AutoRunDocumentSelector
					{...defaultProps}
					documents={docs}
					documentTree={tree}
					documentTaskCounts={taskCounts}
				/>
			);
			openDropdown();

			fireEvent.change(screen.getByPlaceholderText('Filter documents...'), {
				target: { value: 'A' },
			});

			expect(folderRow('phase-1')).toHaveTextContent('38% (8)');
		});

		it('renders no folder badge when no task counts are provided', () => {
			render(<AutoRunDocumentSelector {...defaultProps} documents={docs} documentTree={tree} />);
			openDropdown();

			expect(folderRow('phase-1')).not.toHaveTextContent('%');
		});
	});
});
