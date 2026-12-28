import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMarkdownLink } from '../../../../renderer/components/Markdown/components/MarkdownLink';

// Mock the URL openers so we can assert routing without touching the shell.
vi.mock('../../../../renderer/utils/openUrl', () => ({
	openUrl: vi.fn(),
	openInMaestroBrowser: vi.fn(),
	openInSystemBrowser: vi.fn(),
}));
vi.mock('../../../../renderer/utils/openMaestroLink', () => ({
	openMaestroLink: vi.fn(),
}));
vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));

import { openUrl } from '../../../../renderer/utils/openUrl';
import { openMaestroLink } from '../../../../renderer/utils/openMaestroLink';
import { notifyToast } from '../../../../renderer/stores/notificationStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

const theme = { colors: { accent: '#3366ff', accentText: '#88aaff' } } as any;

function makeEvent(overrides: Record<string, unknown> = {}) {
	return {
		preventDefault: vi.fn(),
		stopPropagation: vi.fn(),
		metaKey: false,
		ctrlKey: false,
		clientX: 10,
		clientY: 20,
		...overrides,
	} as any;
}

/** Invoke the factory's returned component and return the produced element. */
function renderLink(
	config: Parameters<typeof createMarkdownLink>[0],
	props: Record<string, unknown>
) {
	const Link = createMarkdownLink(config);
	return Link({ node: null, ...props } as any);
}

beforeEach(() => {
	vi.clearAllMocks();
	(window as any).maestro = {
		...(window as any).maestro,
		shell: { openPath: vi.fn(), openExternal: vi.fn() },
	};
});

const setConcertoEnabled = (concerto: boolean) =>
	useSettingsStore.setState({
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, concerto },
	});

describe('createMarkdownLink - shared targets', () => {
	it('renders a Concerto link as plain text while Concerto is off', () => {
		setConcertoEnabled(false);
		const el = renderLink(
			{ theme },
			{ href: 'maestro://concerto/movement/board', children: 'the board' }
		);

		expect(el.type).not.toBe('button');
		expect(el.props.onClick).toBeUndefined();
		expect(el.props.children).toBe('the board');
	});

	it('reports when a Concerto chip points to an unavailable Movement', async () => {
		setConcertoEnabled(true);
		const el = renderLink(
			{ theme },
			{ href: 'maestro://concerto/movement/missing', children: 'open it' }
		);

		el.props.onClick(makeEvent());

		await vi.waitFor(() =>
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ title: 'Concerto unavailable', color: 'orange' })
			)
		);
	});

	it('routes maestro:// through openMaestroLink', () => {
		const el = renderLink({ theme }, { href: 'maestro://settings', children: 'x' });
		el.props.onClick(makeEvent());
		expect(openMaestroLink).toHaveBeenCalledWith('maestro://settings');
	});

	it('opens a maestro-file:// link via onFileClick', () => {
		const onFileClick = vi.fn();
		const el = renderLink(
			{ theme, onFileClick },
			{ href: 'maestro-file://src/app.ts', children: 'x' }
		);
		el.props.onClick(makeEvent());
		expect(onFileClick).toHaveBeenCalled();
		expect(onFileClick.mock.calls[0][0]).toBe('src/app.ts');
	});

	it('detects file links via the data-maestro-file attribute fallback', () => {
		const onFileClick = vi.fn();
		const el = renderLink(
			{ theme, onFileClick },
			{ href: '#', 'data-maestro-file': 'report.csv', children: 'report.csv' }
		);
		el.props.onClick(makeEvent());
		expect(onFileClick.mock.calls[0][0]).toBe('report.csv');
	});
});

describe('createMarkdownLink - chat behavior (directExternal, accentText, context menus)', () => {
	const chat = (extra: Record<string, unknown> = {}) => ({
		theme,
		linkColor: 'accentText' as const,
		behavior: { directExternal: true },
		...extra,
	});

	it('uses the accentText color slot', () => {
		const el = renderLink(chat(), { href: 'https://x.com', children: 'x' });
		expect(el.props.style.color).toBe(theme.colors.accentText);
	});

	it('calls onFileClick WITHOUT options (preserves historical chat call shape)', () => {
		const onFileClick = vi.fn();
		const el = renderLink(chat({ onFileClick }), {
			href: 'maestro-file://a.ts',
			children: 'x',
		});
		el.props.onClick(makeEvent({ metaKey: true }));
		expect(onFileClick).toHaveBeenCalledWith('a.ts');
		expect(onFileClick.mock.calls[0]).toHaveLength(1);
	});

	it('opens http(s) links inline via openUrl', () => {
		const el = renderLink(chat(), { href: 'https://example.com', children: 'x' });
		el.props.onClick(makeEvent({ ctrlKey: true }));
		expect(openUrl).toHaveBeenCalledWith('https://example.com', { ctrlKey: true });
	});

	it('translates Cmd-click (metaKey) into ctrlKey:true for openUrl (#1060)', () => {
		const el = renderLink(chat(), { href: 'https://example.com', children: 'x' });
		el.props.onClick(makeEvent({ metaKey: true }));
		expect(openUrl).toHaveBeenCalledWith('https://example.com', { ctrlKey: true });
	});

	it('hands a routing-hinted link to openUrl unstripped, so openUrl decides', () => {
		const el = renderLink(chat(), { href: 'maestro+http://localhost:5173/x', children: 'x' });
		el.props.onClick(makeEvent());
		expect(openUrl).toHaveBeenCalledWith('maestro+http://localhost:5173/x', { ctrlKey: false });
	});

	it('opens nothing for a hint in front of a non-http scheme', () => {
		const el = renderLink(chat(), { href: 'maestro+javascript:void(0)', children: 'x' });
		el.props.onClick(makeEvent());
		expect(openUrl).not.toHaveBeenCalled();
		expect((window as any).maestro.shell.openExternal).not.toHaveBeenCalled();
	});

	it('opens file:// links via the shell', () => {
		const el = renderLink(chat(), { href: 'file:///tmp/x.txt', children: 'x' });
		el.props.onClick(makeEvent());
		expect((window as any).maestro.shell.openPath).toHaveBeenCalledWith('/tmp/x.txt');
	});

	it('plays a file:// media link in Maestro rather than the OS default app', () => {
		// Files outside the project root are linked as file://, which used to send
		// an MP3 straight to the system player - a second app over the workspace to
		// do what Maestro's own player already does.
		const onFileClick = vi.fn();
		const el = renderLink(chat({ onFileClick }), {
			href: 'file:///Users/me/Scratch/ndr-identity.mp3',
			children: 'x',
		});
		el.props.onClick(makeEvent());

		expect(onFileClick).toHaveBeenCalledWith('/Users/me/Scratch/ndr-identity.mp3');
		expect((window as any).maestro.shell.openPath).not.toHaveBeenCalled();
	});

	it('sends a file:// video link to the player too', () => {
		const onFileClick = vi.fn();
		const el = renderLink(chat({ onFileClick }), {
			href: 'file:///tmp/clip.mp4',
			children: 'x',
		});
		el.props.onClick(makeEvent());
		expect(onFileClick).toHaveBeenCalledWith('/tmp/clip.mp4');
	});

	it('still hands a non-playable container to the OS', () => {
		// Chromium cannot demux mkv, so there is no player to route it to.
		const onFileClick = vi.fn();
		const el = renderLink(chat({ onFileClick }), { href: 'file:///tmp/movie.mkv', children: 'x' });
		el.props.onClick(makeEvent());

		expect((window as any).maestro.shell.openPath).toHaveBeenCalledWith('/tmp/movie.mkv');
		expect(onFileClick).not.toHaveBeenCalled();
	});

	it('falls back to the OS when the surface has no file-click handler', () => {
		const el = renderLink(chat(), { href: 'file:///tmp/song.mp3', children: 'x' });
		el.props.onClick(makeEvent());
		expect((window as any).maestro.shell.openPath).toHaveBeenCalledWith('/tmp/song.mp3');
	});

	it('converts git@ URLs to https and opens them', () => {
		const el = renderLink(chat(), { href: 'git@github.com:user/repo.git', children: 'x' });
		el.props.onClick(makeEvent());
		expect(openUrl).toHaveBeenCalledWith('https://github.com/user/repo', { ctrlKey: false });
	});

	it('does NOT treat unmatched relative links as file clicks', () => {
		const onFileClick = vi.fn();
		const el = renderLink(chat({ onFileClick }), { href: 'somewhere/relative.md', children: 'x' });
		el.props.onClick(makeEvent());
		expect(onFileClick).not.toHaveBeenCalled();
	});

	it('opens a file context menu on right-click of a file link (resolving via projectRoot)', () => {
		const onFileContextMenu = vi.fn();
		const el = renderLink(chat({ projectRoot: '/Users/me/proj', onFileContextMenu }), {
			href: '#',
			'data-maestro-file': 'docs/readme.md',
			children: 'x',
		});
		el.props.onContextMenu(makeEvent());
		expect(onFileContextMenu).toHaveBeenCalled();
		expect(onFileContextMenu.mock.calls[0][1]).toBe('/Users/me/proj/docs/readme.md');
		expect(onFileContextMenu.mock.calls[0][2]).toBe('readme.md');
	});

	it('opens the FILE context menu on right-click of a file:// link (outside the project root)', () => {
		const onFileContextMenu = vi.fn();
		const onLinkContextMenu = vi.fn();
		const el = renderLink(
			chat({ projectRoot: '/Users/me/proj', onFileContextMenu, onLinkContextMenu }),
			{
				href: 'file:///Users/me/Documents/Ritto-DNA-Report.pdf',
				children: 'x',
			}
		);
		el.props.onContextMenu(makeEvent());
		expect(onLinkContextMenu).not.toHaveBeenCalled();
		expect(onFileContextMenu.mock.calls[0][1]).toBe('/Users/me/Documents/Ritto-DNA-Report.pdf');
		expect(onFileContextMenu.mock.calls[0][2]).toBe('Ritto-DNA-Report.pdf');
	});

	it('keeps a Windows drive path from a file:/// link absolute (#2067)', () => {
		const onFileContextMenu = vi.fn();
		const el = renderLink(chat({ projectRoot: 'C:/repo', onFileContextMenu }), {
			href: 'file:///D:/shots/a.png',
			children: 'x',
		});
		el.props.onContextMenu(makeEvent());
		expect(onFileContextMenu.mock.calls[0][1]).toBe('D:/shots/a.png');
		expect(onFileContextMenu.mock.calls[0][2]).toBe('a.png');
	});

	it('resolves a backslash-leading file name against a POSIX project root', () => {
		const onFileContextMenu = vi.fn();
		const el = renderLink(chat({ projectRoot: '/Users/me/proj', onFileContextMenu }), {
			href: '#',
			'data-maestro-file': '\\notes.md',
			children: 'x',
		});
		el.props.onContextMenu(makeEvent());
		expect(onFileContextMenu.mock.calls[0][1]).toBe('/Users/me/proj/\\notes.md');
	});

	it('keeps a leading-backslash path absolute under a Windows project root', () => {
		const onFileContextMenu = vi.fn();
		const el = renderLink(chat({ projectRoot: 'C:\\repo', onFileContextMenu }), {
			href: '#',
			'data-maestro-file': '\\shared\\a.md',
			children: 'x',
		});
		el.props.onContextMenu(makeEvent());
		expect(onFileContextMenu.mock.calls[0][1]).toBe('\\shared\\a.md');
	});

	it('still opens the LINK context menu for a file:// link when no file handler is wired', () => {
		const onLinkContextMenu = vi.fn();
		const el = renderLink(chat({ onLinkContextMenu }), {
			href: 'file:///tmp/song.mp3',
			children: 'x',
		});
		el.props.onContextMenu(makeEvent());
		expect(onLinkContextMenu).toHaveBeenCalledWith(expect.anything(), 'file:///tmp/song.mp3');
	});

	it('opens a link context menu on right-click of an external link', () => {
		const onLinkContextMenu = vi.fn();
		const el = renderLink(chat({ onLinkContextMenu }), { href: 'https://x.com', children: 'x' });
		el.props.onContextMenu(makeEvent());
		expect(onLinkContextMenu).toHaveBeenCalledWith(expect.anything(), 'https://x.com');
	});
});

describe('createMarkdownLink - document behavior (anchors, relativeAsFile, callbacks)', () => {
	const doc = (extra: Record<string, unknown> = {}) => ({
		theme,
		linkColor: 'accent' as const,
		behavior: { anchors: true, relativeAsFile: true, fileClickOptions: true },
		...extra,
	});

	it('uses the accent color slot and attaches NO context menu handler', () => {
		const el = renderLink(doc(), { href: 'https://x.com', children: 'x' });
		expect(el.props.style.color).toBe(theme.colors.accent);
		expect(el.props.onContextMenu).toBeUndefined();
	});

	it('calls onFileClick WITH openInNewTab for maestro-file links', () => {
		const onFileClick = vi.fn();
		const el = renderLink(doc({ onFileClick }), { href: 'maestro-file://a.ts', children: 'x' });
		el.props.onClick(makeEvent({ metaKey: true }));
		expect(onFileClick).toHaveBeenCalledWith('a.ts', { openInNewTab: true });
	});

	it('routes external http/mailto links through onExternalLinkClick', () => {
		const onExternalLinkClick = vi.fn();
		const el = renderLink(doc({ onExternalLinkClick }), {
			href: 'https://example.com',
			children: 'x',
		});
		el.props.onClick(makeEvent());
		expect(onExternalLinkClick).toHaveBeenCalledWith('https://example.com', { ctrlKey: false });
	});

	it('routes a routing-hinted link through onExternalLinkClick, not as a relative file', () => {
		const onExternalLinkClick = vi.fn();
		const onFileClick = vi.fn();
		const el = renderLink(doc({ onExternalLinkClick, onFileClick }), {
			href: 'system+https://example.com',
			children: 'x',
		});
		el.props.onClick(makeEvent());
		expect(onExternalLinkClick).toHaveBeenCalledWith('system+https://example.com', {
			ctrlKey: false,
		});
		expect(onFileClick).not.toHaveBeenCalled();
	});

	it('routes relative paths to onFileClick with options', () => {
		const onExternalLinkClick = vi.fn();
		const onFileClick = vi.fn();
		const el = renderLink(doc({ onExternalLinkClick, onFileClick }), {
			href: 'LICENSE',
			children: 'x',
		});
		el.props.onClick(makeEvent());
		expect(onFileClick).toHaveBeenCalledWith('LICENSE', { openInNewTab: false });
		expect(onExternalLinkClick).not.toHaveBeenCalled();
	});

	it('does not call onExternalLinkClick for relative paths', () => {
		const onExternalLinkClick = vi.fn();
		const el = renderLink(doc({ onExternalLinkClick }), { href: './README.md', children: 'x' });
		el.props.onClick(makeEvent());
		expect(onExternalLinkClick).not.toHaveBeenCalled();
	});

	it('invokes onAnchorClick for #anchor links', () => {
		const onAnchorClick = vi.fn();
		const el = renderLink(doc({ onAnchorClick }), { href: '#section', children: 'x' });
		el.props.onClick(makeEvent());
		expect(onAnchorClick).toHaveBeenCalledWith('section');
	});

	it('scrolls to the target when no onAnchorClick is provided', () => {
		const target = document.createElement('div');
		target.id = 'goto';
		target.scrollIntoView = vi.fn();
		document.body.appendChild(target);
		const el = renderLink(doc(), { href: '#goto', children: 'x' });
		el.props.onClick(makeEvent());
		expect(target.scrollIntoView).toHaveBeenCalled();
		document.body.removeChild(target);
	});

	it('passes the heading a file link names', () => {
		const onFileClick = vi.fn();
		const el = renderLink(doc({ onFileClick }), {
			href: 'maestro-file://Notes.md',
			'data-maestro-file': 'Notes.md',
			'data-maestro-heading': 'today',
			children: 'x',
		});
		el.props.onClick(makeEvent());
		expect(onFileClick).toHaveBeenCalledWith('Notes.md', { openInNewTab: false, heading: 'today' });
	});

	it('passes only the heading in chat, which has no new-tab option', () => {
		const onFileClick = vi.fn();
		const el = renderLink(
			{ theme, onFileClick },
			{ 'data-maestro-file': 'Notes.md', 'data-maestro-heading': 'today', children: 'x' }
		);
		el.props.onClick(makeEvent());
		expect(onFileClick).toHaveBeenCalledWith('Notes.md', { heading: 'today' });
	});

	it('splits the fragment off a relative link the file tree did not resolve', () => {
		const onFileClick = vi.fn();
		const el = renderLink(doc({ onFileClick }), { href: './Notes.md#today', children: 'x' });
		el.props.onClick(makeEvent());
		expect(onFileClick).toHaveBeenCalledWith('./Notes.md', {
			openInNewTab: false,
			heading: 'today',
		});
	});
});
