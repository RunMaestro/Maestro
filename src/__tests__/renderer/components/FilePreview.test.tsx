import React from 'react';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { FilePreview } from '../../../renderer/components/FilePreview';
import { DOCUMENT_CHAT_BUTTON_CLEARANCE_PX } from '../../../renderer/components/DocumentChat';
import { notifyToast } from '../../../renderer/stores/notificationStore';

vi.mock('../../../renderer/stores/notificationStore', async () => {
	const actual = await vi.importActual('../../../renderer/stores/notificationStore');
	return { ...actual, notifyToast: vi.fn() };
});
import { formatShortcutKeys } from '../../../renderer/utils/shortcutFormatter';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useVoiceSessionStore } from '../../../renderer/stores/voiceSessionStore';
import { useImageAnnotatorStore } from '../../../renderer/components/ImageAnnotator/imageAnnotatorStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';

import { installLocalStorageMock } from '../../helpers/mockLocalStorage';
import { mockTheme } from '../../helpers/mockTheme';
import { AGENT_MODES } from '../../helpers';
import { requestHeadingPalette } from '../../../renderer/services/headingPalette';
import { requestDocumentChatPanel } from '../../../renderer/services/documentChatPanel';
import * as documentVoice from '../../../renderer/services/documentVoice';
// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => ({
	...(await importOriginal<typeof import('lucide-react')>()),
	// Icons the SQLite and Parquet viewers draw (FilePreview renders them inline).
	AlertCircle: () => <span data-testid="alert-circle-icon">AlertCircle</span>,
	ArrowDown: () => <span data-testid="arrow-down-icon">ArrowDown</span>,
	Check: () => <span data-testid="check-icon">Check</span>,
	CheckCircle2: () => <span data-testid="check-circle-2-icon">CheckCircle2</span>,
	Columns3: () => <span data-testid="columns-3-icon">Columns3</span>,
	Download: () => <span data-testid="download-icon">Download</span>,
	FlaskConical: () => <span data-testid="flask-conical-icon">FlaskConical</span>,
	HelpCircle: () => <span data-testid="help-circle-icon">HelpCircle</span>,
	History: () => <span data-testid="history-icon">History</span>,
	KeyRound: () => <span data-testid="key-round-icon">KeyRound</span>,
	Layers: () => <span data-testid="layers-icon">Layers</span>,
	ListTree: () => <span data-testid="list-tree-icon">ListTree</span>,
	Lock: () => <span data-testid="lock-icon">Lock</span>,
	Play: () => <span data-testid="play-icon">Play</span>,
	Plus: () => <span data-testid="plus-icon">Plus</span>,
	ScrollText: () => <span data-testid="scroll-text-icon">ScrollText</span>,
	Search: () => <span data-testid="search-icon">Search</span>,
	Square: () => <span data-testid="square-icon">Square</span>,
	Table2: () => <span data-testid="table-2-icon">Table2</span>,
	Undo2: () => <span data-testid="undo-2-icon">Undo2</span>,
	Unlock: () => <span data-testid="unlock-icon">Unlock</span>,
	FileCode: () => <span data-testid="file-code-icon">FileCode</span>,
	Eye: () => <span data-testid="eye-icon">Eye</span>,
	ChevronUp: () => <span data-testid="chevron-up">ChevronUp</span>,
	ChevronDown: () => <span data-testid="chevron-down">ChevronDown</span>,
	ChevronLeft: () => <span data-testid="chevron-left">ChevronLeft</span>,
	ChevronRight: () => <span data-testid="chevron-right">ChevronRight</span>,
	Clipboard: () => <span data-testid="clipboard-icon">Clipboard</span>,
	Copy: () => <span data-testid="copy-icon">Copy</span>,
	Loader2: () => <span data-testid="loader-icon">Loader2</span>,
	Image: () => <span data-testid="image-icon">Image</span>,
	Globe: () => <span data-testid="globe-icon">Globe</span>,
	Wand2: () => <span data-testid="wand-icon">Wand2</span>,
	Save: () => <span data-testid="save-icon">Save</span>,
	Edit: () => <span data-testid="edit-icon">Edit</span>,
	AlertTriangle: () => <span data-testid="alert-icon">AlertTriangle</span>,
	Share2: () => <span data-testid="share-icon">Share2</span>,
	GitGraph: () => <span data-testid="gitgraph-icon">GitGraph</span>,
	List: () => <span data-testid="list-icon">List</span>,
	ExternalLink: () => <span data-testid="external-link-icon">ExternalLink</span>,
	FolderOpen: () => <span data-testid="folder-open-icon">FolderOpen</span>,
	RefreshCw: () => <span data-testid="refresh-icon">RefreshCw</span>,
	X: () => <span data-testid="x-icon">X</span>,
	ZoomIn: () => <span data-testid="zoom-in-icon">ZoomIn</span>,
	ZoomOut: () => <span data-testid="zoom-out-icon">ZoomOut</span>,
	Maximize2: () => <span data-testid="maximize-icon">Maximize2</span>,
	// Icons added by PreviewTierChip in Phase 2.
	Sparkles: () => <span data-testid="sparkles-icon">Sparkles</span>,
	Zap: () => <span data-testid="zap-icon">Zap</span>,
	Database: () => <span data-testid="database-icon">Database</span>,
	WrapText: () => <span data-testid="wraptext-icon">WrapText</span>,
	// Icon for the toolbar's delete-file button.
	Trash2: () => <span data-testid="trash-icon">Trash2</span>,
	AppWindow: () => <span data-testid="appwindow-icon">AppWindow</span>,
	// Icons added by the search-kind toggle (text/regex/literal).
	Filter: () => <span data-testid="filter-icon">Filter</span>,
	Type: () => <span data-testid="type-icon">Type</span>,
	Regex: () => <span data-testid="regex-icon">Regex</span>,
	Hash: () => <span data-testid="hash-icon">Hash</span>,
	// Icons added by the floating font-zoom control.
	AArrowUp: () => <span data-testid="a-arrow-up-icon">AArrowUp</span>,
	AArrowDown: () => <span data-testid="a-arrow-down-icon">AArrowDown</span>,
	// Resting-circle icon for the collapsible variant of that control.
	ALargeSmall: () => <span data-testid="a-large-small-icon">ALargeSmall</span>,
	// Icons added by the document chat bubble and its composer.
	MessageSquare: () => <span data-testid="message-square-icon">MessageSquare</span>,
	RotateCcw: () => <span data-testid="rotate-ccw-icon">RotateCcw</span>,
	PanelRightOpen: () => <span data-testid="panel-right-open-icon">PanelRightOpen</span>,
	Mic: () => <span data-testid="mic-icon">Mic</span>,
	MicOff: () => <span data-testid="mic-off-icon">MicOff</span>,
	Send: () => <span data-testid="send-icon">Send</span>,
	ArrowUp: () => <span data-testid="arrow-up-icon">ArrowUp</span>,
}));

// Mock react-markdown
vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="markdown-content">{children}</div>
	),
}));

// Mock remark/rehype plugins
vi.mock('remark-gfm', () => ({ default: () => {} }));
vi.mock('rehype-raw', () => ({ default: () => {} }));
vi.mock('rehype-slug', () => ({ default: () => {} }));
vi.mock('remark-frontmatter', () => ({ default: () => {} }));

// Mock syntax highlighter
vi.mock('react-syntax-highlighter', () => ({
	Prism: ({ children }: { children: string }) => (
		<pre data-testid="syntax-highlighter">{children}</pre>
	),
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({
	vscDarkPlus: {},
	vs: {},
}));

// Mock unist-util-visit
vi.mock('unist-util-visit', () => ({
	visit: vi.fn(),
}));

// Mock LayerStackContext
vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-123'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

// Mock MODAL_PRIORITIES
vi.mock('../../../renderer/constants/modalPriorities', () => ({
	MODAL_PRIORITIES: {
		FILE_PREVIEW: 100,
	},
}));

// Mock useClickOutside hook - capture the container and TOC callbacks separately.
//
// Told apart by the SHAPE of the first argument rather than by call order: the
// preview container passes one ref, while every floating panel passes a pair
// (its own node plus its toggle button). Counting calls and taking every other
// one broke the moment a third panel - the document chat bubble - registered,
// and it would break again on the fourth.
const mockContainerClickOutside = { callback: null as (() => void) | null, enabled: false };
const mockChatClickOutside = { callback: null as (() => void) | null, enabled: false };
const mockTocClickOutside = { callback: null as (() => void) | null, enabled: false };
let useClickOutsideCallCount = 0;
vi.mock('../../../renderer/hooks/ui/useClickOutside', () => ({
	useClickOutside: (ref: unknown, callback: () => void, enabled: boolean, _options?: unknown) => {
		if (!Array.isArray(ref)) {
			mockContainerClickOutside.callback = callback;
			mockContainerClickOutside.enabled = enabled;
			return;
		}
		// Panels, in hook order: the chat bubble registers first, the ToC second.
		// Only the ToC's is asserted on, so the chat's is simply skipped.
		if (useClickOutsideCallCount % 2 === 1) {
			mockTocClickOutside.callback = callback;
			mockTocClickOutside.enabled = enabled;
		} else {
			mockChatClickOutside.callback = callback;
			mockChatClickOutside.enabled = enabled;
		}
		useClickOutsideCallCount++;
	},
}));
// Legacy aliases for backward compatibility with existing tests
const mockClickOutsideCallback = {
	get current() {
		return mockContainerClickOutside.callback;
	},
};
const mockClickOutsideEnabled = {
	get current() {
		return mockContainerClickOutside.enabled;
	},
};

// Mock MermaidRenderer
vi.mock('../../../renderer/components/MermaidRenderer', () => ({
	MermaidRenderer: () => <div data-testid="mermaid-renderer">Mermaid</div>,
}));

// Mock CsvTableRenderer
vi.mock('../../../renderer/components/CsvTableRenderer', () => ({
	CsvTableRenderer: ({
		content,
		searchQuery,
		delimiter,
	}: {
		content: string;
		searchQuery?: string;
		delimiter?: string;
	}) => (
		<div
			data-testid="csv-table-renderer"
			data-search={searchQuery ?? ''}
			data-delimiter={delimiter ?? ','}
		>
			{content.substring(0, 50)}
		</div>
	),
}));

// Mock token counter - countTokens must return a Promise
vi.mock('../../../renderer/utils/tokenCounter', () => ({
	countTokens: vi.fn(() => Promise.resolve(3)),
	formatTokenCount: vi.fn((count: number) => `${count} tokens`),
}));

// Mock shortcut formatter
vi.mock('../../../renderer/utils/shortcutFormatter', () => ({
	formatShortcutKeys: vi.fn((keys: string[]) => {
		const keyMap: Record<string, string> = {
			Meta: 'Ctrl',
			Alt: 'Alt',
			Shift: 'Shift',
			Control: 'Ctrl',
		};
		return keys.map((k: string) => keyMap[k] || k.toUpperCase()).join('+');
	}),
	isMacOS: vi.fn(() => false),
}));

// Mock remarkFileLinks
vi.mock('../../../renderer/utils/remarkFileLinks', () => ({
	remarkFileLinks: vi.fn(() => () => {}),
}));

// Mock remarkFrontmatterTable
vi.mock('../../../renderer/utils/remarkFrontmatterTable', () => ({
	remarkFrontmatterTable: vi.fn(() => () => {}),
}));

// Mock gitUtils
vi.mock('../../../shared/gitUtils', () => ({
	isImageFile: (filename: string) => /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(filename),
}));

// Mock runtimeContext so tests can flip the web-desktop build on per-test.
// Defaults to the Electron desktop (isWebDesktop === false), matching the
// pre-existing behavior every other test assumes.
vi.mock('../../../renderer/utils/runtimeContext', () => {
	const isWebDesktop = vi.fn(() => false);
	return {
		isWebDesktop,
		isElectronDesktop: () => !isWebDesktop(),
	};
});

// Mock MarkdownEditor. The real editor wraps CodeMirror, which jsdom can't
// satisfy `getByRole('textbox')` against. A bare `<textarea>` lets us keep
// the FilePreview wiring tests (controlled vs. internal editContent, onChange
// fan-out) without coupling to CodeMirror internals.
vi.mock('../../../renderer/components/FilePreview/markdownEditor', () => ({
	MarkdownEditor: React.forwardRef<unknown, { value: string; onChange: (v: string) => void }>(
		({ value, onChange }, _ref) => (
			<textarea value={value} onChange={(e) => onChange(e.target.value)} />
		)
	),
}));

const defaultProps = {
	file: { name: 'test.md', content: '# Hello World', path: '/test/test.md' },
	onClose: vi.fn(),
	theme: mockTheme,
	markdownEditMode: false,
	setMarkdownEditMode: vi.fn(),
	shortcuts: {},
};

describe('FilePreview', () => {
	it('shows the complete handler context when a real Save caller rejects', async () => {
		const filePath = path.join(process.cwd(), 'save-fixture.md');
		const onSave = vi
			.fn()
			.mockRejectedValue(
				new Error(
					"Error invoking remote method 'fs:writeFile': TypeError: Save failed: Error: remote rejected"
				)
			);
		render(
			<FilePreview
				{...defaultProps}
				file={{ name: 'save-fixture.md', path: filePath, content: '# Original' }}
				markdownEditMode={true}
				externalEditContent="# Edited"
				onSave={onSave}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
		await waitFor(() =>
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					title: 'Save Failed',
					message: 'Save failed: Error: remote rejected',
				})
			)
		);
		expect(onSave).toHaveBeenCalledExactlyOnceWith(filePath, '# Edited');
	});
	beforeEach(() => {
		vi.clearAllMocks();
		// Default every test to the Electron desktop build; the web-desktop tests
		// opt in explicitly. (clearAllMocks resets call history, not the return
		// value, so pin it back to false here.)
		vi.mocked(isWebDesktop).mockReturnValue(false);
		// `useFontScale` persists the pane's zoom to localStorage, so a test that
		// zooms hands its scale to the next test. A fresh mock per test is the reset.
		installLocalStorageMock();
		useSettingsStore.setState({ bionifyReadingMode: false });
		// Reset useClickOutside call counter so each test starts fresh
		useClickOutsideCallCount = 0;
		mockContainerClickOutside.callback = null;
		mockContainerClickOutside.enabled = false;
		mockChatClickOutside.callback = null;
		mockChatClickOutside.enabled = false;
		mockTocClickOutside.callback = null;
		mockTocClickOutside.enabled = false;
	});

	// Reset settings store after every test so mid-test `setState({ bionifyReadingMode: true })`
	// calls can't leak into sibling tests (including other suites) when a test throws mid-flight.
	afterEach(() => {
		useSettingsStore.setState({ bionifyReadingMode: false });
	});

	describe('Document Graph button', () => {
		it('leaves Cmd+Shift+G alone so View Git Log still gets it', () => {
			// The graph used to claim Cmd+Shift+G here, in a hardcoded branch that
			// called stopPropagation(). That chord belongs to View Git Log, so the
			// graph silently won it whenever a markdown preview had focus - and
			// because it was in no shortcut registry, it could not be seen in
			// Settings or rebound out of the way. The button is the way in now.
			const onOpenInGraph = vi.fn();
			const onOpenFuzzySearch = vi.fn();
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
					onOpenInGraph={onOpenInGraph}
					onOpenFuzzySearch={onOpenFuzzySearch}
					shortcuts={{
						fuzzyFileSearch: {
							id: 'fuzzyFileSearch',
							label: 'Fuzzy File Search',
							keys: ['Meta', 'g'],
						},
					}}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();

			fireEvent.keyDown(previewContainer!, { key: 'g', metaKey: true, shiftKey: true });

			expect(onOpenInGraph).not.toHaveBeenCalled();
			// Cmd+G's own handler must not catch the shifted chord on the way past.
			// Modifier matching is exact, so this is the guard on that staying true.
			expect(onOpenFuzzySearch).not.toHaveBeenCalled();
		});

		it('shows Document Graph button for markdown files when onOpenInGraph is provided', () => {
			const onOpenInGraph = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
					onOpenInGraph={onOpenInGraph}
				/>
			);

			const graphIcon = screen.getByTestId('gitgraph-icon');
			expect(graphIcon).toBeInTheDocument();
			expect(graphIcon.closest('button')).toBeInTheDocument();
		});

		it('calls onOpenInGraph when Document Graph button is clicked', () => {
			const onOpenInGraph = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
					onOpenInGraph={onOpenInGraph}
				/>
			);

			const graphButton = screen.getByTestId('gitgraph-icon').closest('button')!;
			fireEvent.click(graphButton);

			expect(onOpenInGraph).toHaveBeenCalledOnce();
		});

		it('does not show Document Graph button when onOpenInGraph is not provided', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
				/>
			);

			expect(screen.queryByTestId('gitgraph-icon')).not.toBeInTheDocument();
		});

		it('does not show Document Graph button for non-markdown files', () => {
			const onOpenInGraph = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'app.tsx', content: 'const x = 1;', path: '/test/app.tsx' }}
					onOpenInGraph={onOpenInGraph}
				/>
			);

			expect(screen.queryByTestId('gitgraph-icon')).not.toBeInTheDocument();
		});

		it('shows Document Graph button for uppercase .MD extension', () => {
			const onOpenInGraph = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'README.MD', content: '# Readme', path: '/test/README.MD' }}
					onOpenInGraph={onOpenInGraph}
				/>
			);

			expect(screen.getByTestId('gitgraph-icon')).toBeInTheDocument();
		});
	});

	describe('Open in Default App button', () => {
		it('shows Open in Default App button with ExternalLink icon', () => {
			render(<FilePreview {...defaultProps} />);

			const icon = screen.getByTestId('external-link-icon');
			expect(icon).toBeInTheDocument();
			expect(icon.closest('button')).toBeInTheDocument();
		});

		it('calls shell.openPath with file path when clicked', async () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
				/>
			);

			const button = screen.getByTestId('external-link-icon').closest('button')!;
			fireEvent.click(button);

			await waitFor(() =>
				expect(window.maestro?.shell?.openPath).toHaveBeenCalledWith('/test/readme.md')
			);
		});

		it('offers the header Open in Default App as a download in the web-desktop build', () => {
			// openPath hands the file to the HOST OS opener, which is not the browser
			// user's device, so in web-desktop the same control downloads the file to
			// this device instead (services/hostShell.ts) and never asks the host.
			vi.mocked(isWebDesktop).mockReturnValue(true);
			render(<FilePreview {...defaultProps} />);

			const button = screen.getByTestId('external-link-icon').closest('button')!;
			fireEvent.click(button);
			expect(window.maestro?.shell?.openPath).not.toHaveBeenCalled();
		});

		it('turns the binary-file Open in Default App button into a download in the web-desktop build', () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'lib.dll', content: 'MZ binary', path: '/test/lib.dll' }}
				/>
			);

			const button = screen.getByRole('button', { name: 'Download to This Client' });
			expect(button).toBeEnabled();
			fireEvent.click(button);
			expect(window.maestro?.shell?.openPath).not.toHaveBeenCalled();
		});

		it('keeps the binary-file Open in Default App button active on the desktop', async () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'lib.dll', content: 'MZ binary', path: '/test/lib.dll' }}
				/>
			);

			const button = screen.getByRole('button', { name: 'Open in Default App' });
			expect(button).toBeEnabled();
			fireEvent.click(button);
			await waitFor(() =>
				expect(window.maestro?.shell?.openPath).toHaveBeenCalledWith('/test/lib.dll')
			);
		});
	});

	describe('Reveal in file manager button', () => {
		it('shows the reveal button with its own FolderOpen icon', () => {
			render(<FilePreview {...defaultProps} />);

			const icon = screen.getByTestId('folder-open-icon');
			expect(icon).toBeInTheDocument();
			// Distinct icon from Open in Default App so the two actions read differently
			expect(icon.closest('button')).not.toBe(
				screen.getByTestId('external-link-icon').closest('button')
			);
		});

		it('calls shell.showItemInFolder with the file path when clicked', async () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
				/>
			);

			const button = screen.getByTestId('folder-open-icon').closest('button')!;
			fireEvent.click(button);

			await waitFor(() =>
				expect(window.maestro?.shell?.showItemInFolder).toHaveBeenCalledWith('/test/readme.md')
			);
		});
	});

	describe('file actions in every agent mode', () => {
		// The agent's files are on this disk (local) or on its SSH remote (SSH and
		// hosted, which keeps its SSH fields). Only the transport differs: a remote
		// file is fetched to this machine first, then gets the same OS action.
		const remoteIdFor = (mode: (typeof AGENT_MODES)[number]) =>
			mode === 'local' ? undefined : 'r1';
		const localCopy = '/tmp/maestro-remote-downloads/k/readme.md';

		beforeEach(() => {
			(window.maestro.fs as any).downloadRemoteFile = vi
				.fn()
				.mockResolvedValue({ success: true, path: localCopy });
		});

		it('draws the same toolbar file actions in every mode', () => {
			const toolbars = AGENT_MODES.map((mode) => {
				const { container, unmount } = render(
					<FilePreview
						{...defaultProps}
						file={{ name: 'page.html', content: '<p>x</p>', path: '/test/page.html' }}
						onOpenInBrowser={vi.fn()}
						sshRemoteId={remoteIdFor(mode)}
					/>
				);
				const labels = Array.from(container.querySelectorAll('button'))
					.map((b) => b.getAttribute('title') ?? b.textContent ?? '')
					.filter(Boolean);
				unmount();
				return labels;
			});
			expect(toolbars[1]).toEqual(toolbars[0]);
			expect(toolbars[2]).toEqual(toolbars[0]);
			// The icon mocks render their names: Open in Maestro Browser, Open in
			// Default App, and Reveal are all there in every mode.
			expect(toolbars[0]).toEqual(
				expect.arrayContaining(['AppWindow', 'ExternalLink', 'FolderOpen'])
			);
			expect(screen.queryByText('Download & Open')).not.toBeInTheDocument();
		});

		it.each(AGENT_MODES)(
			'%s: Open in Default App and Reveal act on a copy on this machine',
			async (mode) => {
				render(
					<FilePreview
						{...defaultProps}
						file={{ name: 'readme.md', content: '# Readme', path: '/test/readme.md' }}
						sshRemoteId={remoteIdFor(mode)}
					/>
				);
				const expected = mode === 'local' ? '/test/readme.md' : localCopy;

				fireEvent.click(screen.getByTestId('external-link-icon').closest('button')!);
				await waitFor(() => expect(window.maestro.shell.openPath).toHaveBeenCalledWith(expected));
				fireEvent.click(screen.getByTestId('folder-open-icon').closest('button')!);
				await waitFor(() =>
					expect(window.maestro.shell.showItemInFolder).toHaveBeenCalledWith(expected)
				);
				if (mode === 'local') {
					expect(window.maestro.fs.downloadRemoteFile).not.toHaveBeenCalled();
				} else {
					expect(window.maestro.fs.downloadRemoteFile).toHaveBeenCalledWith(
						'/test/readme.md',
						'r1'
					);
				}
			}
		);

		it.each(AGENT_MODES)(
			'%s: the binary fallback reads "Open in Default App" and opens a local copy',
			async (mode) => {
				render(
					<FilePreview
						{...defaultProps}
						file={{ name: 'lib.dll', content: 'MZ binary', path: '/test/lib.dll' }}
						sshRemoteId={remoteIdFor(mode)}
					/>
				);
				fireEvent.click(screen.getByRole('button', { name: 'Open in Default App' }));
				await waitFor(() =>
					expect(window.maestro.shell.openPath).toHaveBeenCalledWith(
						mode === 'local' ? '/test/lib.dll' : localCopy
					)
				);
			}
		);
	});

	describe('Mermaid (.mmd) preview', () => {
		const mermaidFile = {
			name: 'diagram.mmd',
			content: 'flowchart TB\n  A[Start] --> B[End]',
			path: '/test/diagram.mmd',
		};

		it('renders .mmd files as a diagram instead of raw text', () => {
			render(<FilePreview {...defaultProps} file={mermaidFile} />);

			expect(screen.getByTestId('mermaid-renderer')).toBeInTheDocument();
			expect(screen.queryByTestId('syntax-highlighter')).not.toBeInTheDocument();
		});

		it('also renders the uppercase .MERMAID extension as a diagram', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ ...mermaidFile, name: 'diagram.MERMAID', path: '/test/diagram.MERMAID' }}
				/>
			);

			expect(screen.getByTestId('mermaid-renderer')).toBeInTheDocument();
		});

		it('shows the raw source instead of the diagram in edit mode', () => {
			render(<FilePreview {...defaultProps} file={mermaidFile} markdownEditMode={true} />);

			expect(screen.queryByTestId('mermaid-renderer')).not.toBeInTheDocument();
		});
	});

	describe('readable text preview', () => {
		it('applies Bionify spans to .txt previews when reading mode is enabled', () => {
			useSettingsStore.setState({ bionifyReadingMode: true });

			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'notes.txt',
						content: 'Readable text preview content',
						path: '/test/notes.txt',
					}}
				/>
			);

			expect(document.querySelectorAll('.bionify-word').length).toBeGreaterThan(0);
			expect(container.textContent).toContain('Readable text preview content');
			expect(screen.queryByTestId('syntax-highlighter')).not.toBeInTheDocument();
		});

		it('keeps readable .txt previews plain when reading mode is disabled', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'notes.txt',
						content: 'Readable text preview content',
						path: '/test/notes.txt',
					}}
				/>
			);

			expect(screen.getByText('Readable text preview content')).toBeInTheDocument();
			expect(document.querySelector('.bionify-word')).not.toBeInTheDocument();
		});

		it('disables Bionify spans while search is active so readable text remains searchable', async () => {
			useSettingsStore.setState({ bionifyReadingMode: true });

			render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'notes.txt',
						content: 'reading mode keeps reading searchable',
						path: '/test/notes.txt',
					}}
					initialSearchQuery="reading"
				/>
			);

			await waitFor(() => expect(screen.getByText('1/2')).toBeInTheDocument());
			expect(document.querySelector('.bionify-word')).not.toBeInTheDocument();
		});

		it('shows the truncation banner for large readable text previews and can load the full file', () => {
			// Multi-line content sized to trigger the legacy 100KB truncation banner
			// (Rich tier) without crossing the long-line threshold that would
			// escalate to Giant tier.
			const largeContent = 'Readable paragraph with plenty of words for truncation.\n'.repeat(4000);

			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'large.txt', content: largeContent, path: '/test/large.txt' }}
				/>
			);

			expect(screen.getByText(/Large file preview truncated/)).toBeInTheDocument();
			expect(screen.queryByTestId('syntax-highlighter')).not.toBeInTheDocument();

			fireEvent.click(screen.getByText('Load full file'));

			expect(screen.queryByText(/Large file preview truncated/)).not.toBeInTheDocument();
		});

		it('does not render a per-preview Bionify toggle button (Bionify is controlled globally)', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'notes.txt',
						content: 'Readable text preview content',
						path: '/test/notes.txt',
					}}
				/>
			);

			expect(screen.queryByTitle('Enable Bionify for this preview')).not.toBeInTheDocument();
			expect(screen.queryByTitle('Disable Bionify for this preview')).not.toBeInTheDocument();
		});

		it('routes .mdx files through markdown preview instead of readable text preview', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'notes.mdx',
						content: '# MDX heading',
						path: '/test/notes.mdx',
					}}
				/>
			);

			expect(screen.getByTestId('markdown-content')).toBeInTheDocument();
			expect(screen.queryByTestId('syntax-highlighter')).not.toBeInTheDocument();
		});

		it('does not treat files with code extensions as readable-text basenames', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'README.ts',
						content: 'const value = true;',
						path: '/test/README.ts',
					}}
				/>
			);

			expect(screen.getByTestId('syntax-highlighter')).toBeInTheDocument();
		});

		it('does not treat other basename-style code files as readable text', () => {
			const files = [
				{ name: 'LICENSE.py', content: 'print("license")', path: '/test/LICENSE.py' },
				{ name: 'TODO.js', content: 'console.log("todo")', path: '/test/TODO.js' },
			];

			for (const file of files) {
				const { unmount } = render(<FilePreview {...defaultProps} file={file} />);
				expect(screen.getByTestId('syntax-highlighter')).toBeInTheDocument();
				unmount();
			}
		});
	});

	describe('file changed on disk banner', () => {
		it('shows reload banner when polling detects a newer mtime', async () => {
			vi.useFakeTimers();
			const onReloadFile = vi.fn();

			// Mock stat to return a newer mtime than lastModified
			const mockStat = vi.fn().mockResolvedValue({
				modifiedAt: new Date(2000).toISOString(),
				size: 100,
				isFile: true,
				isDirectory: false,
			});
			window.maestro.fs.stat = mockStat;

			render(<FilePreview {...defaultProps} lastModified={1000} onReloadFile={onReloadFile} />);

			// Banner should not be visible initially
			expect(screen.queryByText('File changed on disk.')).not.toBeInTheDocument();

			// Advance timer to trigger the 3s polling interval
			await act(async () => {
				vi.advanceTimersByTime(3000);
			});

			expect(screen.getByText('File changed on disk.')).toBeInTheDocument();
			expect(screen.getByTestId('refresh-icon')).toBeInTheDocument();

			vi.useRealTimers();
		});

		it('calls onReloadFile when Reload button is clicked', async () => {
			vi.useFakeTimers();
			const onReloadFile = vi.fn();

			window.maestro.fs.stat = vi.fn().mockResolvedValue({
				modifiedAt: new Date(2000).toISOString(),
				size: 100,
				isFile: true,
				isDirectory: false,
			});

			render(<FilePreview {...defaultProps} lastModified={1000} onReloadFile={onReloadFile} />);

			await act(async () => {
				vi.advanceTimersByTime(3000);
			});

			const reloadButton = screen.getByText('Reload');
			fireEvent.click(reloadButton);

			expect(onReloadFile).toHaveBeenCalledOnce();
			// Banner should be dismissed after reload
			expect(screen.queryByText('File changed on disk.')).not.toBeInTheDocument();

			vi.useRealTimers();
		});

		it('dismisses banner when X button is clicked', async () => {
			vi.useFakeTimers();

			window.maestro.fs.stat = vi.fn().mockResolvedValue({
				modifiedAt: new Date(2000).toISOString(),
				size: 100,
				isFile: true,
				isDirectory: false,
			});

			render(<FilePreview {...defaultProps} lastModified={1000} onReloadFile={vi.fn()} />);

			await act(async () => {
				vi.advanceTimersByTime(3000);
			});

			expect(screen.getByText('File changed on disk.')).toBeInTheDocument();

			const dismissButton = screen.getByTitle('Dismiss');
			fireEvent.click(dismissButton);

			expect(screen.queryByText('File changed on disk.')).not.toBeInTheDocument();

			vi.useRealTimers();
		});

		it('shows unsaved edits warning when in edit mode with changes', async () => {
			vi.useFakeTimers();

			window.maestro.fs.stat = vi.fn().mockResolvedValue({
				modifiedAt: new Date(2000).toISOString(),
				size: 100,
				isFile: true,
				isDirectory: false,
			});

			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: '# Original', path: '/test/test.md' }}
					markdownEditMode={true}
					externalEditContent="# Modified by user"
					lastModified={1000}
					onReloadFile={vi.fn()}
				/>
			);

			await act(async () => {
				vi.advanceTimersByTime(3000);
			});

			expect(screen.getByText(/File changed on disk\. You have unsaved edits/)).toBeInTheDocument();

			vi.useRealTimers();
		});

		it('does not poll when lastModified is not provided', async () => {
			vi.useFakeTimers();
			const mockStat = vi.fn().mockResolvedValue({
				modifiedAt: new Date(2000).toISOString(),
				size: 100,
				isFile: true,
				isDirectory: false,
			});
			window.maestro.fs.stat = mockStat;

			render(<FilePreview {...defaultProps} onReloadFile={vi.fn()} />);

			// Allow the initial file stats fetch to complete
			await act(async () => {
				await Promise.resolve();
			});

			const callsAfterMount = mockStat.mock.calls.length;

			// Advance timers past multiple poll intervals - no additional calls should happen
			await act(async () => {
				vi.advanceTimersByTime(6000);
			});

			expect(mockStat).toHaveBeenCalledTimes(callsAfterMount);

			vi.useRealTimers();
		});

		it('shows the missing-on-disk banner when polling stat throws (file gone)', async () => {
			vi.useFakeTimers();

			// stat rejects: the file no longer resolves at its cached path.
			window.maestro.fs.stat = vi.fn().mockRejectedValue(new Error('ENOENT'));

			render(<FilePreview {...defaultProps} lastModified={1000} onReloadFile={vi.fn()} />);

			expect(
				screen.queryByText(/no longer exists at its original location/)
			).not.toBeInTheDocument();

			await act(async () => {
				vi.advanceTimersByTime(3000);
			});

			expect(screen.getByText(/no longer exists at its original location/)).toBeInTheDocument();
			// There is nothing to reload, so no Reload button is offered.
			expect(screen.queryByText('Reload')).not.toBeInTheDocument();

			vi.useRealTimers();
		});

		it('dismisses the missing-on-disk banner when Dismiss is clicked', async () => {
			vi.useFakeTimers();

			window.maestro.fs.stat = vi.fn().mockRejectedValue(new Error('ENOENT'));

			render(<FilePreview {...defaultProps} lastModified={1000} onReloadFile={vi.fn()} />);

			await act(async () => {
				vi.advanceTimersByTime(3000);
			});

			expect(screen.getByText(/no longer exists at its original location/)).toBeInTheDocument();

			fireEvent.click(screen.getByText('Dismiss'));

			expect(
				screen.queryByText(/no longer exists at its original location/)
			).not.toBeInTheDocument();

			vi.useRealTimers();
		});
	});

	describe('text file editing', () => {
		it('shows edit button for markdown files', () => {
			render(<FilePreview {...defaultProps} />);

			expect(screen.getByTestId('edit-icon')).toBeInTheDocument();
		});

		it('shows edit button for JSON files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'config.json', content: '{"key": "value"}', path: '/test/config.json' }}
				/>
			);

			expect(screen.getByTestId('edit-icon')).toBeInTheDocument();
		});

		it('shows edit button for YAML files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'config.yaml', content: 'key: value', path: '/test/config.yaml' }}
				/>
			);

			expect(screen.getByTestId('edit-icon')).toBeInTheDocument();
		});

		it('shows edit button for TypeScript files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'app.ts', content: 'const x = 1;', path: '/test/app.ts' }}
				/>
			);

			expect(screen.getByTestId('edit-icon')).toBeInTheDocument();
		});

		it('does not show the text edit toggle for image files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'image.png',
						content: 'data:image/png;base64,...',
						path: '/test/image.png',
					}}
				/>
			);

			// Images can be opened in the annotator ("Edit image"), but never get
			// the text/markdown edit-mode toggle.
			expect(screen.queryByTestId('edit-text-toggle')).not.toBeInTheDocument();
		});

		it('opens the image annotator on the toggleMarkdownMode shortcut (Cmd+E)', () => {
			const openAnnotator = vi.fn();
			useImageAnnotatorStore.setState({ openAnnotator });

			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'image.png',
						content: 'data:image/png;base64,abc',
						path: '/test/image.png',
					}}
					shortcuts={{
						toggleMarkdownMode: {
							id: 'toggleMarkdownMode',
							label: 'Toggle Edit/Preview',
							keys: ['Meta', 'e'],
						},
					}}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();

			fireEvent.keyDown(previewContainer!, { key: 'e', metaKey: true });

			expect(openAnnotator).toHaveBeenCalledWith('data:image/png;base64,abc', expect.any(Function));
		});

		it('toggles to edit mode when edit button is clicked', () => {
			const setMarkdownEditMode = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'config.json', content: '{"key": "value"}', path: '/test/config.json' }}
					setMarkdownEditMode={setMarkdownEditMode}
				/>
			);

			const editButton = screen.getByTestId('edit-icon').parentElement;
			fireEvent.click(editButton!);

			expect(setMarkdownEditMode).toHaveBeenCalledWith(true);
		});

		it('shows textarea when in edit mode for non-markdown files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'config.json', content: '{"key": "value"}', path: '/test/config.json' }}
					markdownEditMode={true}
				/>
			);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toBeInTheDocument();
			expect(textarea).toHaveValue('{"key": "value"}');
		});
	});

	// `edit mode keyboard navigation` tests were removed when FilePreview's edit
	// surface was swapped from a raw <textarea> to CodeMirror. Cmd+Up/Down and
	// Cmd+Shift+Up/Down are now provided by CodeMirror's `defaultKeymap`
	// (cursorDocStart / cursorDocEnd / selectDocStart / selectDocEnd) - there's
	// no FilePreview-level handler to test, so the old tests would have only
	// exercised our mock.

	describe('basic rendering', () => {
		it('renders file preview with file name', () => {
			render(<FilePreview {...defaultProps} />);

			expect(screen.getByText('test.md')).toBeInTheDocument();
		});

		// Close button was removed - now handled by file tab's X button
		// See Phase 8: Cleanup & Polish task for details

		it('renders nothing when file is null', () => {
			const { container } = render(<FilePreview {...defaultProps} file={null} />);

			expect(container.firstChild).toBeNull();
		});
	});

	describe('large file handling', () => {
		it('shows truncation banner for files larger than 100KB', () => {
			// Create content larger than LARGE_FILE_PREVIEW_LIMIT (100KB)
			// Multi-line content to trigger the legacy Rich-tier truncation
			// banner without escalating to Giant via the long-line signal.
			const largeContent = ('x'.repeat(99) + '\n').repeat(1536); // ~150KB / ~1.5k lines
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'large.json', content: largeContent, path: '/test/large.json' }}
				/>
			);

			expect(screen.getByText(/Large file preview truncated/)).toBeInTheDocument();
			expect(screen.getByText('Load full file')).toBeInTheDocument();
		});

		it('does not show truncation banner for small files', () => {
			const smallContent = 'x'.repeat(50 * 1024); // 50KB - under threshold
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'small.json', content: smallContent, path: '/test/small.json' }}
				/>
			);

			expect(screen.queryByText(/Large file preview truncated/)).not.toBeInTheDocument();
		});

		it('does not show truncation banner for markdown files (they are not truncated)', () => {
			// Markdown files are rendered with ReactMarkdown, not SyntaxHighlighter
			// They should not be truncated as ReactMarkdown handles large content differently
			const largeMarkdown = '# Header\n'.repeat(20 * 1024); // Large markdown
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'large.md', content: largeMarkdown, path: '/test/large.md' }}
				/>
			);

			expect(screen.queryByText(/Large file preview truncated/)).not.toBeInTheDocument();
		});

		it('truncates displayed content to 100KB for syntax highlighting', () => {
			// Multi-line, no single line above the 10k long-line threshold.
			const largeContent = ('y'.repeat(99) + '\n').repeat(2048); // ~200KB / ~2k lines
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'large.ts', content: largeContent, path: '/test/large.ts' }}
				/>
			);

			// The syntax highlighter should receive truncated content
			const highlighter = screen.getByTestId('syntax-highlighter');
			// Content should be truncated to 100KB (LARGE_FILE_PREVIEW_LIMIT)
			expect(highlighter.textContent?.length).toBe(100 * 1024);
		});

		it('loads full file content when "Load full file" button is clicked', () => {
			// Multi-line, no single line above the 10k long-line threshold.
			const largeContent = ('y'.repeat(99) + '\n').repeat(2048); // ~200KB / ~2k lines
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'large.ts', content: largeContent, path: '/test/large.ts' }}
				/>
			);

			// Initially truncated
			expect(screen.getByTestId('syntax-highlighter').textContent?.length).toBe(100 * 1024);

			// Click load full file button
			fireEvent.click(screen.getByText('Load full file'));

			// Banner should disappear and full content should be shown
			expect(screen.queryByText(/Large file preview truncated/)).not.toBeInTheDocument();
			expect(screen.getByTestId('syntax-highlighter').textContent?.length).toBe(200 * 1024);
		});

		it('skips token counting for files larger than 1MB', async () => {
			// Create content larger than LARGE_FILE_TOKEN_SKIP_THRESHOLD (1MB)
			const hugeContent = 'z'.repeat(1.5 * 1024 * 1024); // 1.5MB
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'huge.json', content: hugeContent, path: '/test/huge.json' }}
				/>
			);

			// Token counting should be skipped for large files
			// countTokens should not have been called for this file
			// (it may have been called from previous tests, but not with this content)
			// The token count state should remain null for large files
			expect(screen.queryByText(/tokens/)).not.toBeInTheDocument();
		});
	});

	describe('click outside to dismiss', () => {
		it('calls onClose when clicking outside the preview', () => {
			const onClose = vi.fn();
			render(<FilePreview {...defaultProps} onClose={onClose} />);

			// Simulate click outside via the captured callback
			expect(mockClickOutsideCallback.current).not.toBeNull();
			mockClickOutsideCallback.current?.();

			expect(onClose).toHaveBeenCalledOnce();
		});

		it('calls onClose when clicking outside in edit mode without changes', () => {
			const onClose = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					onClose={onClose}
					markdownEditMode={true}
					file={{ name: 'test.md', content: 'original', path: '/test/test.md' }}
				/>
			);

			// Simulate click outside - should close since no changes were made
			mockClickOutsideCallback.current?.();

			expect(onClose).toHaveBeenCalledOnce();
		});

		it('registers useClickOutside hook with container ref and enabled when file exists', () => {
			render(<FilePreview {...defaultProps} />);

			// The hook should be registered with a callback
			expect(mockClickOutsideCallback.current).not.toBeNull();
		});

		it('uses the same callback for click outside as for escape key in overlay mode', () => {
			// This verifies that useClickOutside is set up with handleEscapeRequest
			// which provides consistent behavior between Escape key and click outside
			// This only applies to overlay mode (isTabMode=false or undefined)
			const onClose = vi.fn();
			render(<FilePreview {...defaultProps} onClose={onClose} isTabMode={false} />);

			// The callback should be registered
			expect(mockClickOutsideCallback.current).toBeDefined();
			expect(typeof mockClickOutsideCallback.current).toBe('function');

			// Invoking the callback should have the same effect as pressing Escape
			// (calling onClose when no overlays are open)
			mockClickOutsideCallback.current?.();
			expect(onClose).toHaveBeenCalledOnce();
		});

		it('does not close tab on Escape key when isTabMode is true', () => {
			// In tab mode, Escape should only close internal UI (search, TOC)
			// not the tab itself - tabs close via Cmd+W or close button
			const onClose = vi.fn();
			render(<FilePreview {...defaultProps} onClose={onClose} isTabMode={true} />);

			// The callback should be registered but disabled in tab mode
			expect(mockClickOutsideEnabled.current).toBe(false);

			// Even if callback is invoked, it should NOT close in tab mode
			// This matches the updated handleEscapeRequest behavior
		});

		it('disables click-outside-to-close when isTabMode is true', () => {
			// In tab mode, file preview tabs should persist until explicitly closed
			const onClose = vi.fn();
			render(<FilePreview {...defaultProps} onClose={onClose} isTabMode={true} />);

			// Click outside should be disabled in tab mode
			expect(mockClickOutsideEnabled.current).toBe(false);
		});

		it('enables click-outside-to-close when isTabMode is false or undefined', () => {
			const onClose = vi.fn();
			render(<FilePreview {...defaultProps} onClose={onClose} />);

			// Click outside should be enabled by default (non-tab mode)
			expect(mockClickOutsideEnabled.current).toBe(true);
		});
	});

	describe('edit content state persistence', () => {
		it('calls onEditContentChange when editing content', () => {
			const onEditContentChange = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'original content', path: '/test/test.md' }}
					markdownEditMode={true}
					onEditContentChange={onEditContentChange}
				/>
			);

			const textarea = screen.getByRole('textbox');
			fireEvent.change(textarea, { target: { value: 'modified content' } });

			expect(onEditContentChange).toHaveBeenCalledWith('modified content');
		});

		it('uses externalEditContent when provided', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'original content', path: '/test/test.md' }}
					markdownEditMode={true}
					externalEditContent="externally managed content"
				/>
			);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue('externally managed content');
		});

		it('falls back to internal state when externalEditContent is not provided', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'file content', path: '/test/test.md' }}
					markdownEditMode={true}
				/>
			);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue('file content');
		});

		it('preserves external edit content across re-renders', () => {
			const { rerender } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'original', path: '/test/test.md' }}
					markdownEditMode={true}
					externalEditContent="preserved content"
				/>
			);

			// Re-render with same external content
			rerender(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'original', path: '/test/test.md' }}
					markdownEditMode={true}
					externalEditContent="preserved content"
				/>
			);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue('preserved content');
		});

		// What Back used to do: the parent hands the SAME mounted preview another file.
		// The content effect skips an EMPTY file, so the first file's typed text stayed
		// on screen as unsaved changes, and Cmd+S wrote it over the file just opened.
		it('does not carry text typed in one file over to the next, even an empty one', () => {
			const onSave = vi.fn().mockResolvedValue(true);
			const fileA = { name: 'a.md', content: 'text of a', path: '/test/a.md' };
			const fileB = { name: 'b.md', content: '', path: '/test/b.md' };
			const props = {
				...defaultProps,
				markdownEditMode: true,
				onSave,
				onEditContentChange: vi.fn(),
			};
			const { rerender } = render(<FilePreview {...props} file={fileA} />);
			fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unsaved edit of a' } });
			// The file tab keeps the draft and hands it back down.
			rerender(<FilePreview {...props} file={fileA} externalEditContent="unsaved edit of a" />);
			expect(screen.getByRole('textbox')).toHaveValue('unsaved edit of a');

			// Back, once the user agreed to drop the edits: another path, no draft.
			rerender(<FilePreview {...props} file={fileB} externalEditContent={undefined} />);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue('');
			fireEvent.keyDown(textarea, { key: 's', metaKey: true });
			expect(onSave).not.toHaveBeenCalled();
		});

		it('shows the next file, not the previous file text, when that file has content', () => {
			const fileA = { name: 'a.md', content: 'text of a', path: '/test/a.md' };
			const fileB = { name: 'b.md', content: 'text of b', path: '/test/b.md' };
			const props = { ...defaultProps, markdownEditMode: true };
			const { rerender } = render(<FilePreview {...props} file={fileA} />);
			fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unsaved edit of a' } });

			rerender(<FilePreview {...props} file={fileB} />);

			expect(screen.getByRole('textbox')).toHaveValue('text of b');
		});

		it('keeps text typed in a file while that file stays on screen', () => {
			const fileA = { name: 'a.md', content: 'text of a', path: '/test/a.md' };
			const props = { ...defaultProps, markdownEditMode: true };
			const { rerender } = render(<FilePreview {...props} file={fileA} />);
			fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unsaved edit of a' } });

			// A re-render for any other reason (a new `file` object, same path and bytes).
			rerender(<FilePreview {...props} file={{ ...fileA }} />);

			expect(screen.getByRole('textbox')).toHaveValue('unsaved edit of a');
		});
	});

	describe('embedded document chat', () => {
		describe('Talk with Document shortcut', () => {
			let originalVoiceEnabled: boolean;

			beforeEach(() => {
				requestDocumentChatPanel();
				vi.spyOn(documentVoice, 'startDocumentVoice').mockResolvedValue();
				originalVoiceEnabled = useSettingsStore.getState().encoreFeatures.aCappella;
				useSettingsStore.setState({
					encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, aCappella: true },
				});
				useVoiceSessionStore.getState().reset();
			});

			afterEach(() => {
				vi.restoreAllMocks();
				useVoiceSessionStore.getState().reset();
				useSettingsStore.setState({
					encoreFeatures: {
						...useSettingsStore.getState().encoreFeatures,
						aCappella: originalVoiceEnabled,
					},
				});
			});

			it('opens the mounted preview chat and uses its embedded microphone', () => {
				render(<FilePreview {...defaultProps} sessionId="agent-1" />);
				expect(screen.queryByTestId('document-chat-panel')).not.toBeInTheDocument();
				act(() => {
					requestDocumentChatPanel({
						path: defaultProps.file.path,
						sessionId: 'agent-1',
						voice: true,
					});
				});
				expect(screen.getByTestId('document-chat-panel')).toBeInTheDocument();
				expect(documentVoice.startDocumentVoice).toHaveBeenCalledWith({
					path: defaultProps.file.path,
					sessionId: 'agent-1',
				});
			});

			it('remembers a request before the preview mounts and consumes each request once', () => {
				requestDocumentChatPanel({
					path: defaultProps.file.path,
					sessionId: 'agent-1',
					voice: true,
				});
				render(<FilePreview {...defaultProps} sessionId="agent-1" />);
				expect(screen.getByTestId('document-chat-panel')).toBeInTheDocument();
				fireEvent.keyDown(screen.getByTestId('document-chat-input'), { key: 'Escape' });
				act(() => useVoiceSessionStore.setState({ state: 'speaking' }));
				expect(screen.queryByTestId('document-chat-panel')).not.toBeInTheDocument();
				expect(documentVoice.startDocumentVoice).toHaveBeenCalledTimes(1);
				act(() => {
					requestDocumentChatPanel({
						path: defaultProps.file.path,
						sessionId: 'agent-1',
						voice: true,
					});
				});
				expect(screen.getByTestId('document-chat-panel')).toBeInTheDocument();
				expect(documentVoice.startDocumentVoice).toHaveBeenCalledTimes(2);
			});

			it.each([
				{ sessionId: 'other-agent', path: defaultProps.file.path },
				{ sessionId: 'agent-1', path: '/test/other.md' },
			])('does not open chat for a request to another document or agent: %o', (scope) => {
				requestDocumentChatPanel({ ...scope, voice: true });
				render(<FilePreview {...defaultProps} sessionId="agent-1" />);
				expect(screen.queryByTestId('document-chat-panel')).not.toBeInTheDocument();
				expect(documentVoice.startDocumentVoice).not.toHaveBeenCalled();
			});
		});

		it('docks outside the document scroller and stays open while reading', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: '# Document\nSome content', path: '/test/doc.md' }}
				/>
			);
			fireEvent.click(screen.getByTestId('document-chat-button'));
			const panel = screen.getByTestId('document-chat-panel');
			const scroller = screen.getByTestId('file-preview-font-scale').closest('.overflow-y-auto');
			expect(scroller).not.toBeNull();
			expect(scroller).not.toContainElement(panel);
			expect(mockChatClickOutside.enabled).toBe(false);
			fireEvent.mouseDown(screen.getByTestId('markdown-content'));
			expect(screen.getByTestId('document-chat-panel')).toBeInTheDocument();
		});

		describe('bottom clearance for the chat button', () => {
			const clearance = `${DOCUMENT_CHAT_BUTTON_CLEARANCE_PX}px`;

			it.each([
				['markdown', { name: 'doc.md', content: '# Document', path: '/test/doc.md' }],
				['CSV', { name: 'data.csv', content: 'Name,Age\nAlice,30', path: '/test/data.csv' }],
				['code', { name: 'main.ts', content: 'const a = 1;', path: '/test/main.ts' }],
				['JSON', { name: 'data.json', content: '{"a":1}', path: '/test/data.json' }],
			])('reserves the strip below a %s preview while the button shows', (_kind, file) => {
				render(<FilePreview {...defaultProps} file={file} />);
				expect(screen.getByTestId('document-chat-button')).toBeInTheDocument();
				expect(screen.getByTestId('file-preview')).toHaveStyle({ paddingBottom: clearance });
			});

			it('reserves nothing when the file has no chat button', () => {
				render(
					<FilePreview
						{...defaultProps}
						file={{
							name: 'image.png',
							content: 'data:image/png;base64,abc',
							path: '/test/image.png',
						}}
					/>
				);
				expect(screen.queryByTestId('document-chat-button')).not.toBeInTheDocument();
				expect(screen.getByTestId('file-preview').style.paddingBottom).toBe('');
			});
		});

		it('closes the embedded chat on Escape before closing the document', () => {
			const onClose = vi.fn();
			render(<FilePreview {...defaultProps} onClose={onClose} />);
			fireEvent.click(screen.getByTestId('document-chat-button'));
			fireEvent.keyDown(screen.getByTestId('document-chat-input'), { key: 'Escape' });
			expect(screen.queryByTestId('document-chat-panel')).not.toBeInTheDocument();
			expect(onClose).not.toHaveBeenCalled();
		});
	});

	describe('table of contents', () => {
		it('shows TOC button for markdown files with headings in preview mode', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2\n### Heading 3\nContent here';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			expect(screen.getByTitle('Table of Contents')).toBeInTheDocument();
			expect(screen.getByTestId('list-icon')).toBeInTheDocument();
		});

		it('does not show TOC button for markdown without headings', () => {
			const markdownNoHeadings = 'This is just plain text.\nNo headings here.';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownNoHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			expect(screen.queryByTitle('Table of Contents')).not.toBeInTheDocument();
		});

		it('does not include comments inside code fences as headings', () => {
			// This tests that # comments in code blocks are not parsed as headings
			const markdownWithCodeComments = `# Real Heading

\`\`\`bash
# This is a comment, not a heading
echo "hello"
# Another comment
\`\`\`

## Another Real Heading

\`\`\`python
# Python comment
print("world")
\`\`\`
`;
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithCodeComments, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Should only show 2 headings (the real ones), not the code comments
			expect(screen.getByText('2 headings')).toBeInTheDocument();
			expect(screen.getByText('Real Heading')).toBeInTheDocument();
			expect(screen.getByText('Another Real Heading')).toBeInTheDocument();
			// Code comments should NOT appear in the TOC
			expect(screen.queryByText('This is a comment, not a heading')).not.toBeInTheDocument();
			expect(screen.queryByText('Another comment')).not.toBeInTheDocument();
			expect(screen.queryByText('Python comment')).not.toBeInTheDocument();
		});

		it('does not show TOC button in edit mode', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={true}
				/>
			);

			expect(screen.queryByTitle('Table of Contents')).not.toBeInTheDocument();
		});

		it('does not show TOC button for non-markdown files', () => {
			const jsonContent = '{"title": "Not markdown"}';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'config.json', content: jsonContent, path: '/test/config.json' }}
				/>
			);

			expect(screen.queryByTitle('Table of Contents')).not.toBeInTheDocument();
		});

		it('hides the floating ToC and font zoom when showFloatingControls is false (unfocused tile)', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2\nContent here';
			const file = { name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' };
			const { rerender } = render(
				<FilePreview {...defaultProps} file={file} markdownEditMode={false} />
			);

			expect(screen.getByTitle('Table of Contents')).toBeInTheDocument();
			expect(screen.getByTestId('file-preview-font-scale')).toBeInTheDocument();
			// Open the ToC so blurring the tile has an open overlay to close.
			fireEvent.click(screen.getByTitle('Table of Contents'));
			expect(screen.getByText('Contents')).toBeInTheDocument();

			rerender(
				<FilePreview
					{...defaultProps}
					file={file}
					markdownEditMode={false}
					showFloatingControls={false}
				/>
			);
			expect(screen.queryByTitle('Table of Contents')).not.toBeInTheDocument();
			expect(screen.queryByTestId('file-preview-font-scale')).not.toBeInTheDocument();
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();

			// Refocusing the tile brings the buttons back, with the ToC closed.
			rerender(
				<FilePreview
					{...defaultProps}
					file={file}
					markdownEditMode={false}
					showFloatingControls={true}
				/>
			);
			expect(screen.getByTitle('Table of Contents')).toBeInTheDocument();
			expect(screen.getByTestId('file-preview-font-scale')).toBeInTheDocument();
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();
		});

		it('opens TOC overlay when button is clicked', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2\n### Heading 3';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// TOC overlay should be visible with heading entries
			expect(screen.getByText('Contents')).toBeInTheDocument();
			expect(screen.getByText('3 headings')).toBeInTheDocument();
			expect(screen.getByText('Heading 1')).toBeInTheDocument();
			expect(screen.getByText('Heading 2')).toBeInTheDocument();
			expect(screen.getByText('Heading 3')).toBeInTheDocument();
		});

		it('toggles TOC overlay with the toggleFilePreviewToc shortcut and reports usage', () => {
			const onShortcutUsed = vi.fn();
			const markdownWithHeadings = '# Heading 1\n## Heading 2\n### Heading 3';
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
					shortcuts={{
						toggleFilePreviewToc: {
							id: 'toggleFilePreviewToc',
							label: 'Toggle Table of Contents (Markdown Preview)',
							keys: ['Meta', '\\'],
						},
					}}
					onShortcutUsed={onShortcutUsed}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();

			// First firing opens the overlay and reports usage
			fireEvent.keyDown(previewContainer!, { key: '\\', metaKey: true });
			expect(screen.getByText('Contents')).toBeInTheDocument();
			expect(onShortcutUsed).toHaveBeenCalledWith('toggleFilePreviewToc');

			// Second firing closes it
			fireEvent.keyDown(previewContainer!, { key: '\\', metaKey: true });
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();
			expect(onShortcutUsed).toHaveBeenCalledTimes(2);
		});

		it('ignores toggleFilePreviewToc shortcut in edit mode (no TOC available)', () => {
			const onShortcutUsed = vi.fn();
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: '# Heading 1', path: '/test/doc.md' }}
					markdownEditMode={true}
					isTabMode={true}
					shortcuts={{
						toggleFilePreviewToc: {
							id: 'toggleFilePreviewToc',
							label: 'Toggle Table of Contents (Markdown Preview)',
							keys: ['Meta', '\\'],
						},
					}}
					onShortcutUsed={onShortcutUsed}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();

			fireEvent.keyDown(previewContainer!, { key: '\\', metaKey: true });
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();
			expect(onShortcutUsed).not.toHaveBeenCalled();
		});

		it('opens the heading palette on a bare # and lists every heading', () => {
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{
						name: 'doc.md',
						content: '# Heading 1\n## Heading 2\n### Heading 3',
						path: '/test/doc.md',
					}}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			fireEvent.keyDown(previewContainer!, { key: '#' });

			expect(screen.getByTestId('heading-palette-input')).toBeInTheDocument();
			const rows = container.querySelectorAll('[data-testid="heading-palette-row"]');
			expect(Array.from(rows).map((el) => (el as HTMLElement).title)).toEqual([
				'Heading 1',
				'Heading 2',
				'Heading 3',
			]);
		});

		it('Escape closes the heading palette before the TOC overlay', () => {
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: '# Heading 1\n## Heading 2', path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			fireEvent.click(screen.getByTitle('Table of Contents'));
			fireEvent.keyDown(previewContainer!, { key: '#' });

			// The palette supersedes the overlay rather than stacking on it.
			expect(screen.getByTestId('heading-palette-input')).toBeInTheDocument();
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();

			fireEvent.keyDown(previewContainer!, { key: 'Escape' });
			expect(screen.queryByTestId('heading-palette-input')).not.toBeInTheDocument();
		});

		it('ignores # in markdown edit mode, where it is just a character', () => {
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: '# Heading 1', path: '/test/doc.md' }}
					markdownEditMode={true}
					isTabMode={true}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			fireEvent.keyDown(previewContainer!, { key: '#' });
			expect(screen.queryByTestId('heading-palette-input')).not.toBeInTheDocument();
		});

		it('ignores # on a file with no headings', () => {
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: 'Just prose, no headings.', path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			fireEvent.keyDown(previewContainer!, { key: '#' });
			expect(screen.queryByTestId('heading-palette-input')).not.toBeInTheDocument();
		});

		it('opens the heading palette when the command palette asks over the event', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: '# Heading 1\n## Heading 2', path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			act(() => {
				requestHeadingPalette();
			});
			expect(screen.getByTestId('heading-palette-input')).toBeInTheDocument();
		});

		it('drops a heading-palette request on a file with no headings', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: 'Just prose.', path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			act(() => {
				requestHeadingPalette();
			});
			expect(screen.queryByTestId('heading-palette-input')).not.toBeInTheDocument();
		});

		it('ignores Cmd+# so a modified chord still reaches the global handler', () => {
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: '# Heading 1', path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			const previewContainer = container.querySelector('[tabindex="0"]');
			fireEvent.keyDown(previewContainer!, { key: '#', metaKey: true });
			expect(screen.queryByTestId('heading-palette-input')).not.toBeInTheDocument();
		});

		it('keeps TOC overlay open when clicking a heading entry', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Click a heading entry
			const headingEntry = screen.getByText('Heading 1');
			fireEvent.click(headingEntry);

			// TOC overlay should stay open so user can click multiple items
			expect(screen.getByText('Contents')).toBeInTheDocument();
		});

		it('displays Top and Bottom navigation buttons as sticky sash elements', () => {
			const markdownWithManyHeadings = Array.from(
				{ length: 20 },
				(_, i) => `# Heading ${i + 1}`
			).join('\n');
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithManyHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Both Top and Bottom buttons should be visible with their sash styling
			const topButton = screen.getByTestId('toc-top-button');
			const bottomButton = screen.getByTestId('toc-bottom-button');

			expect(topButton).toBeInTheDocument();
			expect(bottomButton).toBeInTheDocument();
			expect(topButton).toHaveTextContent('Top');
			expect(bottomButton).toHaveTextContent('Bottom');

			// Verify both buttons have border styling (indicating sash design)
			expect(topButton).toHaveClass('border-b');
			expect(bottomButton).toHaveClass('border-t');
		});

		it('keeps TOC open when clicking Top button', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Click Top button
			const topButton = screen.getByTestId('toc-top-button');
			fireEvent.click(topButton);

			// TOC overlay should stay open so user can click multiple items
			expect(screen.getByText('Contents')).toBeInTheDocument();
		});

		it('keeps TOC open when clicking Bottom button', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Click Bottom button
			const bottomButton = screen.getByTestId('toc-bottom-button');
			fireEvent.click(bottomButton);

			// TOC overlay should stay open so user can click multiple items
			expect(screen.getByText('Contents')).toBeInTheDocument();
		});

		it('closes TOC when clicking outside of it', async () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2\n## Heading 3';
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Verify TOC is open
			expect(screen.getByText('Contents')).toBeInTheDocument();

			// Simulate click outside by invoking the TOC click-outside callback
			// (the mock captures this callback when useClickOutside is called for TOC)
			// Wrap in act() to ensure React state updates are processed
			expect(mockTocClickOutside.callback).not.toBeNull();
			act(() => {
				mockTocClickOutside.callback?.();
			});

			// TOC should be closed
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();
		});

		it('closes TOC overlay when pressing Escape', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2';
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			// Open TOC
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);

			// Verify TOC is open
			expect(screen.getByText('Contents')).toBeInTheDocument();

			// Press Escape key on the container
			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();
			fireEvent.keyDown(previewContainer!, { key: 'Escape' });

			// TOC should be closed
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();
		});

		it('closes search before TOC when both are open and Escape is pressed', () => {
			const markdownWithHeadings = '# Heading 1\n## Heading 2';
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'doc.md', content: markdownWithHeadings, path: '/test/doc.md' }}
					markdownEditMode={false}
					isTabMode={true}
				/>
			);

			// Open TOC first
			const tocButton = screen.getByTitle('Table of Contents');
			fireEvent.click(tocButton);
			expect(screen.getByText('Contents')).toBeInTheDocument();

			// Open search (Cmd+F)
			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();
			fireEvent.keyDown(previewContainer!, { key: 'f', metaKey: true });

			// Search should be open
			expect(screen.getByPlaceholderText(/Search in file/)).toBeInTheDocument();

			// Press Escape - should close TOC first (it's checked first in the handler)
			fireEvent.keyDown(previewContainer!, { key: 'Escape' });

			// TOC should be closed, search should still be open
			expect(screen.queryByText('Contents')).not.toBeInTheDocument();
			expect(screen.getByPlaceholderText(/Search in file/)).toBeInTheDocument();

			// Press Escape again - should close search
			fireEvent.keyDown(previewContainer!, { key: 'Escape' });
			expect(screen.queryByPlaceholderText(/Search in file/)).not.toBeInTheDocument();
		});
	});

	describe('search state persistence', () => {
		it('calls onSearchQueryChange when typing in search', async () => {
			const onSearchQueryChange = vi.fn();
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.ts', content: 'const searchable = true;', path: '/test/test.ts' }}
					onSearchQueryChange={onSearchQueryChange}
				/>
			);

			// Open search with keyboard shortcut (Cmd/Ctrl+F)
			// The container div has tabIndex=0 and handles keyboard events
			const mainContainer = container.firstChild as HTMLElement;
			fireEvent.keyDown(mainContainer, { key: 'f', metaKey: true });

			// Find the search input and type
			const searchInput = screen.getByPlaceholderText(/Search in file/);
			fireEvent.change(searchInput, { target: { value: 'searchable' } });

			expect(onSearchQueryChange).toHaveBeenCalledWith('searchable');
		});

		it('initializes with initialSearchQuery and auto-opens search', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.ts', content: 'const foo = "bar";', path: '/test/test.ts' }}
					initialSearchQuery="foo"
				/>
			);

			// Search should be auto-opened with the initial query
			const searchInput = screen.getByPlaceholderText(/Search in file/);
			expect(searchInput).toBeInTheDocument();
			expect(searchInput).toHaveValue('foo');
		});

		it('does not auto-open search when initialSearchQuery is empty', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.ts', content: 'const foo = "bar";', path: '/test/test.ts' }}
					initialSearchQuery=""
				/>
			);

			// Search should not be open
			expect(screen.queryByPlaceholderText(/Search in file/)).not.toBeInTheDocument();
		});

		it('does not throw when onSearchQueryChange is not provided', async () => {
			const { container } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.ts', content: 'const searchable = true;', path: '/test/test.ts' }}
					// No onSearchQueryChange prop
				/>
			);

			// Open search and type - should not throw
			const mainContainer = container.firstChild as HTMLElement;
			fireEvent.keyDown(mainContainer, { key: 'f', metaKey: true });
			const searchInput = screen.getByPlaceholderText(/Search in file/);
			expect(() => fireEvent.change(searchInput, { target: { value: 'test' } })).not.toThrow();
		});
	});

	describe('scroll position persistence', () => {
		it('calls onScrollPositionChange when scrolling (throttled)', async () => {
			const onScrollPositionChange = vi.fn();
			vi.useFakeTimers();

			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content', path: '/test/test.md' }}
					onScrollPositionChange={onScrollPositionChange}
				/>
			);

			// Get the content container (the scrollable div)
			const container = document.querySelector('.overflow-y-auto');
			expect(container).not.toBeNull();

			// Simulate scroll events
			fireEvent.scroll(container!, { target: { scrollTop: 100 } });

			// The callback is throttled at 200ms
			expect(onScrollPositionChange).not.toHaveBeenCalled();

			// Fast-forward timers
			vi.advanceTimersByTime(200);

			expect(onScrollPositionChange).toHaveBeenCalledWith(100);

			vi.useRealTimers();
		});

		it('accepts initialScrollTop prop without errors', () => {
			// This just verifies the prop is accepted without errors
			// The actual scroll restoration uses requestAnimationFrame which is hard to test
			expect(() =>
				render(
					<FilePreview
						{...defaultProps}
						file={{ name: 'test.md', content: 'Some content', path: '/test/test.md' }}
						initialScrollTop={150}
					/>
				)
			).not.toThrow();
		});

		it('does not call onScrollPositionChange when not provided', () => {
			vi.useFakeTimers();

			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content', path: '/test/test.md' }}
					// No onScrollPositionChange prop
				/>
			);

			const container = document.querySelector('.overflow-y-auto');
			expect(container).not.toBeNull();

			// Simulate scroll - should not throw
			fireEvent.scroll(container!, { target: { scrollTop: 100 } });
			vi.advanceTimersByTime(200);

			// Test passes if no errors occurred

			vi.useRealTimers();
		});

		it('clears pending scroll save timer on unmount', () => {
			const onScrollPositionChange = vi.fn();
			vi.useFakeTimers();

			const { unmount } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content', path: '/test/test.md' }}
					onScrollPositionChange={onScrollPositionChange}
				/>
			);

			const container = document.querySelector('.overflow-y-auto');
			fireEvent.scroll(container!, { target: { scrollTop: 100 } });

			// Unmount before timer fires
			unmount();
			vi.advanceTimersByTime(200);

			// Callback should not be called after unmount
			expect(onScrollPositionChange).not.toHaveBeenCalled();

			vi.useRealTimers();
		});

		it('keeps the stats bar visible when overflow is too small to hide safely', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content\n'.repeat(20), path: '/test/test.md' }}
				/>
			);

			expect(screen.getByText('Lines:')).toBeInTheDocument();

			const container = document.querySelector('.overflow-y-auto') as HTMLElement;
			expect(container).not.toBeNull();

			// Barely overflowing - hiding the stats chrome would clamp scrollTop to 0
			// and re-show the bar (the jitter loop). Stay visible instead.
			Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 520 });
			Object.defineProperty(container, 'clientHeight', { configurable: true, value: 500 });
			Object.defineProperty(container, 'scrollTop', {
				configurable: true,
				writable: true,
				value: 15,
			});
			fireEvent.scroll(container);

			expect(screen.getByText('Lines:')).toBeInTheDocument();
		});

		it('hides the stats bar when scrolled past the chrome height with enough overflow', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content\n'.repeat(20), path: '/test/test.md' }}
				/>
			);

			expect(screen.getByText('Lines:')).toBeInTheDocument();

			const container = document.querySelector('.overflow-y-auto') as HTMLElement;
			expect(container).not.toBeNull();

			Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 });
			Object.defineProperty(container, 'clientHeight', { configurable: true, value: 500 });
			Object.defineProperty(container, 'scrollTop', {
				configurable: true,
				writable: true,
				value: 100,
			});
			fireEvent.scroll(container);

			expect(screen.queryByText('Lines:')).not.toBeInTheDocument();
		});

		it('does not hide the stats bar on a shallow scroll that would bounce after collapse', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content\n'.repeat(20), path: '/test/test.md' }}
				/>
			);

			expect(screen.getByText('Lines:')).toBeInTheDocument();

			const container = document.querySelector('.overflow-y-auto') as HTMLElement;
			expect(container).not.toBeNull();

			// Large overflow, but scrollTop is still inside the chrome band. Hiding
			// here would collapse the header and clamp scrollTop back to "at top".
			Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 });
			Object.defineProperty(container, 'clientHeight', { configurable: true, value: 500 });
			Object.defineProperty(container, 'scrollTop', {
				configurable: true,
				writable: true,
				value: 40,
			});
			fireEvent.scroll(container);

			expect(screen.getByText('Lines:')).toBeInTheDocument();
		});

		it('resets the stats bar visible when switching to a new file at the top', () => {
			const { rerender } = render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'tall.md', content: 'Some content\n'.repeat(20), path: '/test/tall.md' }}
				/>
			);

			const container = document.querySelector('.overflow-y-auto') as HTMLElement;
			expect(container).not.toBeNull();

			Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 });
			Object.defineProperty(container, 'clientHeight', { configurable: true, value: 500 });
			Object.defineProperty(container, 'scrollTop', {
				configurable: true,
				writable: true,
				value: 100,
			});
			fireEvent.scroll(container);
			expect(screen.queryByText('Lines:')).not.toBeInTheDocument();

			rerender(
				<FilePreview
					{...defaultProps}
					file={{ name: 'small.md', content: 'Short\n', path: '/test/small.md' }}
					initialScrollTop={0}
				/>
			);

			expect(screen.getByText('Lines:')).toBeInTheDocument();
		});

		it('shows the details again on a header click, then hides them on the next scroll', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'test.md', content: 'Some content\n'.repeat(20), path: '/test/test.md' }}
				/>
			);

			const container = document.querySelector('.overflow-y-auto') as HTMLElement;
			Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 800 });
			Object.defineProperty(container, 'clientHeight', { configurable: true, value: 500 });
			Object.defineProperty(container, 'scrollTop', {
				configurable: true,
				writable: true,
				value: 100,
			});
			fireEvent.scroll(container);
			expect(screen.queryByText('Lines:')).not.toBeInTheDocument();

			fireEvent.click(screen.getByTestId('file-preview-header-row'));
			expect(screen.getByText('Lines:')).toBeInTheDocument();
			expect(screen.getByText('/test')).toBeInTheDocument();

			// A scroll event that did not move (trailing momentum) keeps them.
			fireEvent.scroll(container);
			expect(screen.getByText('Lines:')).toBeInTheDocument();

			container.scrollTop = 160;
			fireEvent.scroll(container);
			expect(screen.queryByText('Lines:')).not.toBeInTheDocument();
		});
	});

	describe('CSV file rendering', () => {
		it('renders CsvTableRenderer for .csv files with comma delimiter', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'data.csv', content: 'Name,Age\nAlice,30', path: '/test/data.csv' }}
				/>
			);

			const renderer = screen.getByTestId('csv-table-renderer');
			expect(renderer).toBeInTheDocument();
			expect(renderer).toHaveAttribute('data-delimiter', ',');
		});

		it('renders CsvTableRenderer for .tsv files with tab delimiter', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'data.tsv', content: 'Name\tAge\nAlice\t30', path: '/test/data.tsv' }}
				/>
			);

			const renderer = screen.getByTestId('csv-table-renderer');
			expect(renderer).toBeInTheDocument();
			expect(renderer).toHaveAttribute('data-delimiter', '\t');
		});

		it('shows edit button for CSV files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'data.csv', content: 'Name,Age\nAlice,30', path: '/test/data.csv' }}
				/>
			);

			expect(screen.getByTestId('edit-icon')).toBeInTheDocument();
		});

		it('shows textarea when in edit mode for CSV files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'data.csv', content: 'Name,Age\nAlice,30', path: '/test/data.csv' }}
					markdownEditMode={true}
				/>
			);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toBeInTheDocument();
			expect(textarea).toHaveValue('Name,Age\nAlice,30');
		});

		it('does not render CsvTableRenderer when in edit mode', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ name: 'data.csv', content: 'Name,Age\nAlice,30', path: '/test/data.csv' }}
					markdownEditMode={true}
				/>
			);

			expect(screen.queryByTestId('csv-table-renderer')).not.toBeInTheDocument();
		});
	});

	describe('HTML render mode', () => {
		const htmlFile = {
			name: 'page.html',
			content: '<!doctype html><body><h1>hello</h1></body>',
			path: '/test/page.html',
		};

		it('shows the HTML render toggle for .html files', () => {
			render(<FilePreview {...defaultProps} file={htmlFile} />);
			expect(screen.getByTestId('html-render-toggle')).toBeInTheDocument();
		});

		it('shows the HTML render toggle for .htm files', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={{ ...htmlFile, name: 'legacy.htm', path: '/test/legacy.htm' }}
				/>
			);
			expect(screen.getByTestId('html-render-toggle')).toBeInTheDocument();
		});

		it('does not show the HTML render toggle for non-HTML files', () => {
			render(<FilePreview {...defaultProps} />);
			expect(screen.queryByTestId('html-render-toggle')).not.toBeInTheDocument();
		});

		it('does not show the HTML render toggle while in edit mode', () => {
			render(<FilePreview {...defaultProps} file={htmlFile} markdownEditMode={true} />);
			expect(screen.queryByTestId('html-render-toggle')).not.toBeInTheDocument();
		});

		it('does not render the iframe when htmlRenderMode is false', () => {
			render(<FilePreview {...defaultProps} file={htmlFile} htmlRenderMode={false} />);
			expect(screen.queryByTestId('html-render-iframe')).not.toBeInTheDocument();
		});

		it('renders a sandboxed iframe when htmlRenderMode is true', () => {
			render(<FilePreview {...defaultProps} file={htmlFile} htmlRenderMode={true} />);
			const iframe = screen.getByTestId('html-render-iframe') as HTMLIFrameElement;
			expect(iframe).toBeInTheDocument();
			// Security-critical: scripts may run but the iframe must not be
			// same-origin (no `allow-same-origin`), so the rendered page can't
			// reach the host renderer.
			const sandbox = iframe.getAttribute('sandbox') ?? '';
			expect(sandbox).toContain('allow-scripts');
			expect(sandbox).not.toContain('allow-same-origin');
			expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
			expect(iframe.getAttribute('srcdoc')).toBe(htmlFile.content);
		});

		it('does not render the iframe while in edit mode even if htmlRenderMode is true', () => {
			render(
				<FilePreview
					{...defaultProps}
					file={htmlFile}
					htmlRenderMode={true}
					markdownEditMode={true}
				/>
			);
			expect(screen.queryByTestId('html-render-iframe')).not.toBeInTheDocument();
		});

		it('calls onHtmlRenderModeChange when the toggle is clicked', () => {
			const onHtmlRenderModeChange = vi.fn();
			render(
				<FilePreview
					{...defaultProps}
					file={htmlFile}
					htmlRenderMode={false}
					onHtmlRenderModeChange={onHtmlRenderModeChange}
				/>
			);
			fireEvent.click(screen.getByTestId('html-render-toggle'));
			expect(onHtmlRenderModeChange).toHaveBeenCalledWith(true);
		});
	});

	describe('bare font-zoom keys', () => {
		// The scale is a persisted reading preference (`useScalePreference` writes
		// it to localStorage), so a case that zooms leaves the next one starting
		// at its value instead of at 100%. Install a fresh in-memory Storage per
		// case: it resets the key AND makes the environment deterministic, which
		// is why this only ever went red on CI - a local `vitest run` gets a
		// Storage-less jsdom where the writes silently no-op and nothing leaks.
		beforeEach(() => {
			installLocalStorageMock();
		});

		// The floating zoom control also answers bare -/+ and 0, so a reader can
		// resize the pane without reaching for the pill. Guarded on the view
		// being zoomable and on the event target not being a text input.
		function renderPreview(props: Record<string, unknown> = {}) {
			const { container } = render(<FilePreview {...defaultProps} {...props} />);
			const previewContainer = container.querySelector('[tabindex="0"]');
			expect(previewContainer).not.toBeNull();
			return previewContainer!;
		}

		function percentButton() {
			return screen.queryByRole('button', { name: /Reset (preview|editor) font size/ });
		}

		it('does not show a percentage until the pane is zoomed', () => {
			renderPreview();
			expect(percentButton()).toBeNull();
		});

		it('zooms in on a bare + and on its unshifted twin =', () => {
			const pane = renderPreview();
			fireEvent.keyDown(pane, { key: '+' });
			expect(percentButton()).toHaveTextContent('110%');
			fireEvent.keyDown(pane, { key: '=' });
			expect(percentButton()).toHaveTextContent('120%');
		});

		it('zooms out on a bare - and on its shifted twin _', () => {
			const pane = renderPreview();
			fireEvent.keyDown(pane, { key: '-' });
			expect(percentButton()).toHaveTextContent('90%');
			fireEvent.keyDown(pane, { key: '_' });
			expect(percentButton()).toHaveTextContent('80%');
		});

		it('snaps back to 100% on a bare 0', () => {
			const pane = renderPreview();
			fireEvent.keyDown(pane, { key: '+' });
			expect(percentButton()).toHaveTextContent('110%');
			fireEvent.keyDown(pane, { key: '0' });
			expect(percentButton()).toBeNull();
		});

		it('leaves a modified -/+ to the app font-size shortcuts', () => {
			const pane = renderPreview();
			fireEvent.keyDown(pane, { key: '+', metaKey: true });
			fireEvent.keyDown(pane, { key: '-', ctrlKey: true });
			fireEvent.keyDown(pane, { key: '0', altKey: true });
			expect(percentButton()).toBeNull();
		});

		it('lets a text input inside the pane keep its keys', () => {
			// The find bar and the CM6 editor live under the same keydown handler,
			// so a bare '-' typed into one must reach the field, not the zoom.
			const pane = renderPreview();
			const input = document.createElement('input');
			pane.appendChild(input);
			fireEvent.keyDown(input, { key: '-', bubbles: true });
			expect(percentButton()).toBeNull();
			pane.removeChild(input);
		});
	});
});
