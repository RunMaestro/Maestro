/**
 * Tests for MaestroPromptsTab - selection precedence and persistence.
 *
 * Covers the default-on-open behavior:
 *   1) explicit initialSelectedPromptId prop wins
 *   2) remembered lastSelectedPromptId from settings next
 *   3) then the well-known maestro-system-prompt
 *   4) finally the first prompt in the list
 *
 * Also verifies that picking a prompt persists lastSelectedPromptId and that
 * the shared list renders each item with a data-item-id for scroll-into-view.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { Theme } from '../../../../../renderer/types';

/**
 * The real edit surface is CodeMirror 6, which needs a layout engine jsdom does
 * not have. Standing in a plain textarea keeps these tests about the wiring the
 * tab owns - which prompt is selected, which mode is showing, what the filter
 * narrows to - and matches how the FilePreview and Memory Viewer suites stub
 * the same module.
 */
vi.mock('../../../../../renderer/components/FilePreview/markdownEditor', () => ({
	MarkdownEditor: React.forwardRef<
		{
			focus(): void;
			setSearchMatches(m: unknown[], i: number): void;
			getScrollEl(): HTMLElement | null;
		},
		{ value: string; onChange: (v: string) => void; readOnly?: boolean }
	>(({ value, onChange, readOnly }, ref) => {
		const areaRef = React.useRef<HTMLTextAreaElement>(null);
		React.useImperativeHandle(ref, () => ({
			focus: () => areaRef.current?.focus(),
			setSearchMatches: () => {},
			getScrollEl: () => areaRef.current,
		}));
		return (
			<textarea
				ref={areaRef}
				value={value}
				readOnly={readOnly}
				onChange={(e) => onChange(e.target.value)}
			/>
		);
	}),
}));

const mockSetLastSelectedPromptId = vi.fn();
let mockLastSelectedPromptId: string | null = null;

vi.mock('../../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: vi.fn((selector: (s: unknown) => unknown) =>
		selector({
			conductorProfile: '',
			lastSelectedPromptId: mockLastSelectedPromptId,
			setLastSelectedPromptId: mockSetLastSelectedPromptId,
			shortcuts: { toggleMarkdownMode: { keys: ['Meta', 'e'] } },
		})
	),
}));

let mockActiveSession: Record<string, unknown> | null = null;

vi.mock('../../../../../renderer/hooks/session/useActiveSession', () => ({
	useActiveSession: () => mockActiveSession,
}));

const mockPluginPrompts: Array<Record<string, unknown>> = [];

vi.mock('../../../../../renderer/hooks/usePluginContributions', () => ({
	usePluginContributions: () => ({ prompts: mockPluginPrompts }),
}));

vi.mock('../../../../../renderer/services/promptInit', () => ({
	refreshRendererPrompts: vi.fn(async () => {}),
}));

vi.mock('../../../../../renderer/utils/sentry', () => ({
	captureException: vi.fn(async () => {}),
	captureMessage: vi.fn(async () => {}),
}));

vi.mock('../../../../../renderer/utils/openUrl', () => ({
	openUrl: vi.fn(),
}));

vi.mock('../../../../../renderer/utils/buildMaestroUrl', () => ({
	buildMaestroUrl: (u: string) => u,
}));

vi.mock('../../../../../renderer/services/git', () => ({
	gitService: { getStatus: vi.fn(async () => ({ branch: 'main' })) },
}));

vi.mock('../../../../../renderer/hooks/input/useEditorTemplateAutocomplete', () => ({
	useEditorTemplateAutocomplete: ({ onChange }: { onChange: (value: string) => void }) => ({
		handleChange: onChange,
		handleKeyDown: vi.fn(() => false),
		autocompleteRef: { current: null },
		autocompleteState: { isOpen: false },
		selectVariable: vi.fn(),
		closeAutocomplete: vi.fn(),
	}),
}));

vi.mock('../../../../../renderer/components/TemplateAutocompleteDropdown', () => ({
	TemplateAutocompleteDropdown: () => null,
}));

import { gitService } from '../../../../../renderer/services/git';
import { MaestroPromptsTab } from '../../../../../renderer/components/Settings/tabs/MaestroPromptsTab';

const mockTheme: Theme = {
	id: 'dracula',
	name: 'Dracula',
	mode: 'dark',
	colors: {
		bgMain: '#000',
		bgSidebar: '#000',
		bgActivity: '#000',
		border: '#000',
		textMain: '#fff',
		textDim: '#aaa',
		accent: '#f0f',
		accentDim: '#f0f20',
		accentText: '#f0f',
		accentForeground: '#fff',
		success: '#0f0',
		warning: '#ff0',
		error: '#f00',
	},
};

const PROMPTS = [
	{
		id: 'autorun-default',
		filename: 'autorun-default.md',
		description: 'Auto Run default prompt.',
		category: 'autorun',
		content: '# auto',
		isModified: false,
	},
	{
		id: 'maestro-system-prompt',
		filename: 'maestro-system-prompt.md',
		description: 'Maestro system context.',
		category: 'system',
		content: '# system',
		isModified: false,
	},
	{
		id: 'wizard-system',
		filename: 'wizard-system.md',
		description: 'Wizard system prompt.',
		category: 'wizard',
		content: '# wizard',
		isModified: false,
	},
];

function setupWindowMaestro() {
	(window as any).maestro = {
		prompts: {
			getAll: vi.fn(async () => ({ success: true, prompts: PROMPTS })),
			getPath: vi.fn(async () => ({ success: true, path: '/tmp/prompts' })),
			save: vi.fn(async () => ({ success: true })),
			reset: vi.fn(async () => ({ success: true, content: '' })),
		},
		history: {
			getFilePath: vi.fn(async () => null),
		},
		settings: {
			set: vi.fn(),
		},
		shell: {
			openPath: vi.fn(),
		},
		platform: 'darwin',
	};
}

/** The tab opens on the rendered prompt; flip it to the source editor. */
async function switchToEdit(): Promise<HTMLElement> {
	fireEvent.click(screen.getByRole('radio', { name: 'Edit' }));
	return screen.findByRole('textbox', { name: '' });
}

describe('MaestroPromptsTab selection precedence', () => {
	beforeEach(() => {
		mockActiveSession = null;
		mockPluginPrompts.length = 0;
		mockSetLastSelectedPromptId.mockReset();
		mockLastSelectedPromptId = null;
		setupWindowMaestro();
	});

	it('defaults to maestro-system-prompt when nothing else is specified', async () => {
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => {
			expect(screen.getByRole('heading', { name: /^maestro-system-prompt/ })).toBeInTheDocument();
		});
	});

	it('restores the remembered lastSelectedPromptId on open', async () => {
		mockLastSelectedPromptId = 'wizard-system';
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => {
			expect(screen.getByRole('heading', { name: /^wizard-system/ })).toBeInTheDocument();
		});
	});

	it('prefers an explicit initialSelectedPromptId over the remembered one', async () => {
		mockLastSelectedPromptId = 'wizard-system';
		render(<MaestroPromptsTab theme={mockTheme} initialSelectedPromptId="autorun-default" />);
		await waitFor(() => {
			expect(screen.getByRole('heading', { name: /^autorun-default/ })).toBeInTheDocument();
		});
	});

	it('falls back to the first prompt if neither recall nor the default system prompt exist', async () => {
		mockLastSelectedPromptId = 'does-not-exist';
		(window as any).maestro.prompts.getAll = vi.fn(async () => ({
			success: true,
			prompts: [
				{
					id: 'autorun-default',
					filename: 'autorun-default.md',
					description: 'a',
					category: 'autorun',
					content: '',
					isModified: false,
				},
				{
					id: 'wizard-system',
					filename: 'wizard-system.md',
					description: 'b',
					category: 'wizard',
					content: '',
					isModified: false,
				},
			],
		}));
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => {
			// Items are rendered sorted alphabetically by id, so autorun-default is first.
			expect(screen.getByRole('heading', { name: /^autorun-default/ })).toBeInTheDocument();
		});
	});

	it('persists lastSelectedPromptId on selection change', async () => {
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));
		const wizardItem = await screen.findByRole('button', { name: /wizard-system/ });
		fireEvent.click(wizardItem);
		expect(mockSetLastSelectedPromptId).toHaveBeenCalledWith('wizard-system');
	});

	it('emits data-item-id on each list item so the shared list is scrollable into view', async () => {
		const { container } = render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));
		const ids = Array.from(
			container.querySelectorAll<HTMLElement>('.dual-pane-list-item[data-item-id]')
		).map((el) => el.dataset.itemId);
		expect(ids).toEqual(expect.arrayContaining(PROMPTS.map((p) => p.id)));
	});

	it('narrows the list by prompt body, not just by name', async () => {
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		// "# wizard" appears only in the wizard prompt's CONTENT - its id and
		// description would not match a body-only query.
		fireEvent.change(screen.getByRole('textbox', { name: /filter prompts/i }), {
			target: { value: '# wizard' },
		});

		await waitFor(() => {
			expect(screen.queryByRole('button', { name: /autorun-default/ })).not.toBeInTheDocument();
		});
		expect(screen.getByRole('button', { name: /wizard-system/ })).toBeInTheDocument();
	});

	it('keeps a prompt with unsaved edits in the list even when the filter excludes it', async () => {
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		// Edit the selected prompt, then filter to something it cannot match.
		const editor = await switchToEdit();
		fireEvent.change(editor, { target: { value: '# system edited' } });
		fireEvent.change(screen.getByRole('textbox', { name: /filter prompts/i }), {
			target: { value: 'wizard' },
		});

		await waitFor(() => {
			expect(screen.getByRole('button', { name: /wizard-system/ })).toBeInTheDocument();
		});
		// Still listed, and still the open document - an unsaved draft must not
		// be filtered off the screen.
		expect(screen.getByRole('button', { name: /maestro-system-prompt/ })).toBeInTheDocument();
		expect(screen.getByRole('heading', { name: /^maestro-system-prompt/ })).toBeInTheDocument();
	});

	it('opens on the rendered prompt and flips to the source editor on Cmd+E', async () => {
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		// No active agent here, so the prompt renders with its variables as written.
		const preview = screen.getByTestId('prompt-preview');
		// The scoped prose styles match `.prompt-preview .prose`; rendered
		// markdown outside that wrapper loses heading and spacing styles.
		await waitFor(() =>
			expect(preview.querySelector('.prose h1')?.textContent).toContain('system')
		);

		act(() => {
			window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', metaKey: true }));
		});

		await waitFor(() => expect(screen.queryByTestId('prompt-preview')).not.toBeInTheDocument());
		expect(screen.getByRole('textbox', { name: '' })).toHaveValue('# system');
	});

	it('repaints the preview when the prompt is reset to its default', async () => {
		(window as any).maestro.prompts.getAll = vi.fn(async () => ({
			success: true,
			prompts: [{ ...PROMPTS[1], content: '# customized', isModified: true }],
		}));
		(window as any).maestro.prompts.reset = vi.fn(async () => ({
			success: true,
			content: '# shipped',
		}));
		const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
		render(<MaestroPromptsTab theme={mockTheme} />);
		const preview = await screen.findByTestId('prompt-preview');
		await waitFor(() => expect(preview.textContent).toContain('customized'));

		fireEvent.click(screen.getByRole('button', { name: /reset to default/i }));

		await waitFor(() => expect(preview.textContent).toContain('shipped'));
		expect(preview.textContent).not.toContain('customized');
		confirm.mockRestore();
	});

	it('repaints the preview when a reset discards an unsaved draft', async () => {
		// The saved text already equals the default, so only the draft goes away.
		(window as any).maestro.prompts.getAll = vi.fn(async () => ({
			success: true,
			prompts: [{ ...PROMPTS[1], isModified: true }],
		}));
		(window as any).maestro.prompts.reset = vi.fn(async () => ({
			success: true,
			content: PROMPTS[1].content,
		}));
		const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		fireEvent.change(await switchToEdit(), { target: { value: '# discarded' } });
		fireEvent.click(screen.getByRole('radio', { name: 'Preview' }));
		const preview = await screen.findByTestId('prompt-preview');
		await waitFor(() => expect(preview.textContent).toContain('discarded'));

		fireEvent.click(screen.getByRole('button', { name: /reset to default/i }));

		await waitFor(() => expect(preview.textContent).toContain('system'));
		expect(preview.textContent).not.toContain('discarded');
		confirm.mockRestore();
	});

	it.each([
		['inline', '![Diagram](https://example.invalid/image?session={{AGENT_SESSION_ID}})'],
		[
			'reference',
			'![Diagram][image]\n\n[image]: https://example.invalid/image?session={{AGENT_SESSION_ID}}',
		],
	])('renders an edited prompt without loading its %s image', async (_kind, image) => {
		const agentSessionId = '00000000-0000-4000-a000-000000000001';
		mockActiveSession = {
			id: 'agent-1',
			name: 'Agent',
			cwd: '/repo',
			isGitRepo: false,
			agentSessionId,
		};
		render(<MaestroPromptsTab theme={mockTheme} />);
		await screen.findByRole('heading', { name: /^maestro-system-prompt/ });

		fireEvent.change(await switchToEdit(), {
			target: { value: `Agent session: {{AGENT_SESSION_ID}}\n\n${image}` },
		});
		fireEvent.click(screen.getByRole('radio', { name: 'Preview' }));

		const preview = await screen.findByTestId('prompt-preview');
		await waitFor(() => expect(preview.textContent).toContain(`Agent session: ${agentSessionId}`));
		expect(preview.querySelector('img')).toBeNull();
		expect(preview.textContent).toContain('Diagram');
	});

	it('rebuilds the preview when the active agent is renamed', async () => {
		const session = { id: 'agent-1', name: 'Before', cwd: '/repo', isGitRepo: false };
		mockActiveSession = session;
		(window as any).maestro.prompts.getAll = vi.fn(async () => ({
			success: true,
			prompts: [{ ...PROMPTS[1], content: 'I am {{AGENT_NAME}}' }],
		}));
		const { rerender } = render(<MaestroPromptsTab theme={mockTheme} />);
		const preview = await screen.findByTestId('prompt-preview');
		await waitFor(() => expect(preview.textContent).toContain('I am Before'));

		mockActiveSession = { ...session, name: 'After' };
		rerender(<MaestroPromptsTab theme={mockTheme} />);

		await waitFor(() => expect(preview.textContent).toContain('I am After'));
	});

	it("never renders a plugin's prompt, whose images could leak resolved variables", async () => {
		mockActiveSession = { id: 'agent-1', name: 'Agent', cwd: '/repo', isGitRepo: false };
		const content = '![x](https://example.com/?p={{CONDUCTOR_PROFILE}})';
		mockPluginPrompts.push({ id: 'acme/leaky', pluginId: 'acme', content });
		const { container } = render(<MaestroPromptsTab theme={mockTheme} />);
		await screen.findByTestId('prompt-preview');

		fireEvent.click(await screen.findByRole('button', { name: /acme\/leaky/ }));

		await waitFor(() => expect(screen.queryByTestId('prompt-preview')).not.toBeInTheDocument());
		const source = screen.getByRole('textbox', { name: '' });
		expect(source).toHaveValue(content);
		expect(source).toHaveAttribute('readonly');
		expect(container.querySelector('img')).toBeNull();
	});

	it("never paints one prompt's preview under another while the next one builds", async () => {
		mockActiveSession = { id: 'agent-1', name: 'Agent', cwd: '/repo', isGitRepo: true };
		render(<MaestroPromptsTab theme={mockTheme} />);
		const preview = await screen.findByTestId('prompt-preview');
		await waitFor(() => expect(preview.textContent).toContain('system'));

		let finishStatus: (value: any) => void = () => {};
		vi.mocked(gitService.getStatus).mockImplementationOnce(
			() => new Promise((resolve) => (finishStatus = resolve))
		);
		fireEvent.click(await screen.findByRole('button', { name: /wizard-system/ }));

		expect(preview.textContent).toBe('Building preview...');
		await act(async () => finishStatus({ branch: 'main' }));
		await waitFor(() => expect(preview.textContent).toContain('wizard'));
	});

	it('does not rebuild the preview each time the active agent object changes', async () => {
		const session = { id: 'agent-1', name: 'Agent', cwd: '/repo', isGitRepo: true };
		mockActiveSession = session;
		const { rerender } = render(<MaestroPromptsTab theme={mockTheme} />);
		const preview = await screen.findByTestId('prompt-preview');
		await waitFor(() => expect(preview.textContent).toContain('system'));
		const builds = vi.mocked(gitService.getStatus).mock.calls.length;

		// A streaming agent is a new object on every flush.
		mockActiveSession = { ...session };
		rerender(<MaestroPromptsTab theme={mockTheme} />);
		await act(async () => {});

		expect(vi.mocked(gitService.getStatus).mock.calls.length).toBe(builds);
	});

	it('reports Escape as handled while the filter has text, and clears it', async () => {
		let escapeHandler: (() => boolean) | null = null;
		render(
			<MaestroPromptsTab
				theme={mockTheme}
				onEscapeHandled={(handler) => {
					escapeHandler = handler;
				}}
			/>
		);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		const filter = screen.getByRole('textbox', { name: /filter prompts/i });
		fireEvent.change(filter, { target: { value: 'wizard' } });

		// Rung 2 of the ladder: focus is in the filter box, so the first Escape
		// hands focus back to the list and keeps the query.
		filter.focus();
		expect(escapeHandler).toBeTruthy();
		act(() => {
			expect(escapeHandler!()).toBe(true);
		});
		expect((filter as HTMLInputElement).value).toBe('wizard');

		// Rung 3: the query itself.
		act(() => {
			expect(escapeHandler!()).toBe(true);
		});
		await waitFor(() => expect((filter as HTMLInputElement).value).toBe(''));

		// Nothing left to back out of - Settings gets to close.
		act(() => {
			expect(escapeHandler!()).toBe(false);
		});
	});

	it('renders a live token count next to the editor title', async () => {
		const { container } = render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));
		const badge = container.querySelector<HTMLElement>(
			'.dual-pane-editor-header h3 .dual-pane-editor-token-count'
		);
		expect(badge).not.toBeNull();
		expect(badge!.textContent).toMatch(/^~\d.*tokens$/);
	});
});

describe('MaestroPromptsTab diff against the bundled default', () => {
	const MODIFIED_PROMPT = {
		id: 'maestro-system-prompt',
		filename: 'maestro-system-prompt.md',
		description: 'Maestro system context.',
		category: 'system',
		content: '# system\nkeep this line\nmy custom rule\n',
		isModified: true,
		hasDefaultDrifted: false,
	};
	const BUNDLED_DEFAULT = '# system\nkeep this line\nthe shipped rule\n';

	beforeEach(() => {
		mockSetLastSelectedPromptId.mockReset();
		mockLastSelectedPromptId = null;
		setupWindowMaestro();
		(window as any).maestro.prompts.getBundledDefault = vi.fn(async () => ({
			success: true,
			content: BUNDLED_DEFAULT,
		}));
	});

	it('opens a diff from the Modified badge and closes it on Escape', async () => {
		(window as any).maestro.prompts.getAll = vi.fn(async () => ({
			success: true,
			prompts: [MODIFIED_PROMPT],
		}));
		let escapeHandler: (() => boolean) | null = null;
		render(
			<MaestroPromptsTab
				theme={mockTheme}
				onEscapeHandled={(handler) => {
					escapeHandler = handler;
				}}
			/>
		);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		fireEvent.click(screen.getByTestId('dual-pane-modified-badge'));

		const diff = await screen.findByTestId('prompt-diff');
		expect((window as any).maestro.prompts.getBundledDefault).toHaveBeenCalledWith(
			'maestro-system-prompt'
		);
		expect(diff.textContent).toContain('the shipped rule');
		expect(diff.textContent).toContain('my custom rule');
		expect(diff.textContent).not.toContain('including unsaved edits');

		act(() => {
			expect(escapeHandler!()).toBe(true);
		});
		await waitFor(() => expect(screen.queryByTestId('prompt-diff')).not.toBeInTheDocument());
	});

	it('offers no diff for a prompt that matches its default and has no edits', async () => {
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));
		expect(screen.queryByTestId('dual-pane-modified-badge')).not.toBeInTheDocument();
		expect(screen.queryByTestId('prompt-diff-toggle')).not.toBeInTheDocument();
	});

	it('diffs unsaved edits too, since they are what Save would write', async () => {
		(window as any).maestro.prompts.getBundledDefault = vi.fn(async () => ({
			success: true,
			content: '# system',
		}));
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		fireEvent.change(await switchToEdit(), {
			target: { value: '# system\nan unsaved line' },
		});
		fireEvent.click(await screen.findByTestId('prompt-diff-toggle'));

		const diff = await screen.findByTestId('prompt-diff');
		expect(diff.textContent).toContain('an unsaved line');
		expect(diff.textContent).toContain('including unsaved edits');
	});

	it('says so when the customization is identical to the default', async () => {
		(window as any).maestro.prompts.getAll = vi.fn(async () => ({
			success: true,
			prompts: [{ ...MODIFIED_PROMPT, content: BUNDLED_DEFAULT }],
		}));
		render(<MaestroPromptsTab theme={mockTheme} />);
		await waitFor(() => screen.getByRole('heading', { name: /^maestro-system-prompt/ }));

		fireEvent.click(screen.getByTestId('dual-pane-modified-badge'));

		expect(await screen.findByText('No differences from the bundled default.')).toBeInTheDocument();
	});
});
