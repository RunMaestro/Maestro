/**
 * The one-time announcement, driven through its real hook, the real layer
 * stack, and a fake clock. The announcements here are made up.
 */

import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ web: false }));
vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: () => runtime.web,
}));

import { OneTimeAnnouncementModal } from '../../../renderer/components/OneTimeAnnouncementModal';
import { Modal } from '../../../renderer/components/ui/Modal';
import { MODAL_PRIORITIES } from '../../../renderer/constants/modalPriorities';
import {
	ACTIVE_ANNOUNCEMENT,
	ANNOUNCEMENT_FOOTNOTE,
	announcementSeenKey,
	getAnnouncementVariant,
	type Announcement,
} from '../../../renderer/constants/oneTimeAnnouncement';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import {
	QUIET_SECONDS,
	STARTUP_GRACE_SECONDS,
} from '../../../renderer/hooks/ui/useOneTimeAnnouncement';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';

const NEWS: Announcement = {
	id: 'moon-base',
	startsAt: '2030-03-01T17:00:00Z',
	endsAt: '2030-03-15T00:00:00Z',
	link: 'https://example.com/moon-base?from=app',
	variants: [
		{ title: 'Moon base opens soon', body: 'Pack a warm coat.', action: 'See the plan' },
		{
			from: '2030-03-08T17:00:00Z',
			title: 'Moon base is open',
			body: 'The door is on the left.',
			action: 'Take a look',
		},
	],
};
const [TEASER, OPEN] = NEWS.variants;
const STARTS = Date.parse(NEWS.startsAt);
const OPENS = Date.parse(OPEN.from!);
const ENDS = Date.parse(NEWS.endsAt);
const DAY = 24 * 60 * 60 * 1000;

/** What is on disk. Survives a remount, which is how a restart is simulated. */
let disk: Record<string, unknown>;
let writeSucceeds: boolean;

function App({
	announcement = NEWS,
	otherModal = false,
	otherPriority = MODAL_PRIORITIES.UPDATE_CHECK,
}: {
	announcement?: Announcement | null;
	otherModal?: boolean;
	otherPriority?: number;
}) {
	return (
		<LayerStackProvider>
			<textarea data-testid="composer" />
			<iframe data-testid="guest" title="guest" />
			<OneTimeAnnouncementModal theme={mockTheme} announcement={announcement} />
			{otherModal && (
				<Modal theme={mockTheme} title="Update" priority={otherPriority} onClose={() => {}}>
					update
				</Modal>
			)}
		</LayerStackProvider>
	);
}

const seconds = (count: number) => act(() => vi.advanceTimersByTimeAsync(count * 1000));
const settle = () => seconds(STARTUP_GRACE_SECONDS + QUIET_SECONDS);
/** Render and let the seen flag load. `act` holds state updates until it returns,
 *  so without this the wait would only begin after the first clock jump. */
const launch = async (ui: ReactElement) => {
	const view = render(ui);
	await seconds(0);
	return view;
};
const notice = () => screen.queryByTestId('one-time-announcement-modal');
const seen = (id = NEWS.id) => disk[announcementSeenKey(id)];

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(STARTS + DAY);
	runtime.web = false;
	disk = {};
	writeSucceeds = true;
	vi.spyOn(window.maestro.settings, 'get').mockImplementation(async (key: string) => disk[key]);
	vi.spyOn(window.maestro.settings, 'set').mockImplementation(async (key, value) => {
		if (writeSucceeds) disk[key] = value;
		return writeSucceeds;
	});
	window.maestro.shell.openExternal = vi.fn().mockResolvedValue(undefined);
	vi.spyOn(document, 'hasFocus').mockReturnValue(true);
	useSettingsStore.setState({
		settingsLoaded: true,
		typographyPromptSeen: false,
		themePromptSeen: false,
		updatesPromptSeen: false,
		agentPowersPromptSeen: false,
	});
	useSessionStore.setState({ sessionsLoaded: true, sessions: [createMockSession({ id: 'a' })] });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('the shipped announcement', () => {
	it('is null or complete', () => {
		if (!ACTIVE_ANNOUNCEMENT) return;
		const { id, startsAt, endsAt, link, variants } = ACTIVE_ANNOUNCEMENT as Announcement;
		expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
		expect(new URL(link).protocol).toBe('https:');
		const instants = [startsAt, ...variants.slice(1).map((v) => v.from ?? ''), endsAt].map((at) =>
			Date.parse(at)
		);
		expect(instants).not.toContain(NaN);
		expect(instants).toEqual([...new Set(instants)].sort((a, b) => a - b));
		expect(variants[0].from).toBeUndefined();
	});
});

describe('with no announcement', () => {
	it.each([
		['an existing install', true],
		['a fresh install', false],
	])('does nothing for %s: no UI, timer, listener, read or write', async (_label, existing) => {
		if (!existing) useSessionStore.setState({ sessions: [] });
		// React adds one `selectionchange` listener to the document with its first
		// root. Let an unrelated root take that, so any call below is ours.
		render(<div />);
		const spies = [
			vi.spyOn(window, 'setInterval'),
			vi.spyOn(window, 'setTimeout'),
			vi.spyOn(document, 'addEventListener'),
			vi.spyOn(window, 'addEventListener'),
			vi.spyOn(useSettingsStore, 'subscribe'),
			vi.spyOn(useSessionStore, 'subscribe'),
		];
		const { container } = render(
			<OneTimeAnnouncementModal theme={mockTheme} announcement={null} />
		);
		const added = spies.map((spy) => spy.mock.calls.length);
		await seconds(3600);

		expect(container).toBeEmptyDOMElement();
		expect(added).toEqual(spies.map(() => 0));
		expect(vi.getTimerCount()).toBe(0);
		expect(window.maestro.settings.get).not.toHaveBeenCalled();
		expect(window.maestro.settings.set).not.toHaveBeenCalled();
		expect(disk).toEqual({});
	});

	it('does not rule out a fresh install, which sees the next announcement', async () => {
		useSessionStore.setState({ sessions: [] });
		const { unmount } = await launch(<App announcement={null} />);
		await settle();
		expect(disk).toEqual({});

		unmount();
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a' })] });
		await launch(<App />);
		await settle();
		expect(notice()).toBeInTheDocument();
	});
});

describe('getAnnouncementVariant', () => {
	it.each([
		['the last ms before the start', STARTS - 1, null],
		['the start instant', STARTS, TEASER],
		['the last ms of the first variant', OPENS - 1, TEASER],
		['the instant the second variant takes over', OPENS, OPEN],
		['the last ms of the window', ENDS - 1, OPEN],
		['the end instant', ENDS, null],
	])('at %s', (_label, now, expected) => {
		expect(getAnnouncementVariant(NEWS, now)).toBe(expected);
	});

	it('keeps a single variant for the whole window', () => {
		const single: Announcement = { ...NEWS, variants: [TEASER] };
		expect(getAnnouncementVariant(single, STARTS)).toBe(TEASER);
		expect(getAnnouncementVariant(single, ENDS - 1)).toBe(TEASER);
	});
});

describe('OneTimeAnnouncementModal copy', () => {
	it.each([
		['first', TEASER, STARTS + DAY],
		['second', OPEN, OPENS + DAY],
	])('shows the %s variant', async (_label, copy, now) => {
		vi.setSystemTime(now);
		await launch(<App />);
		await settle();
		expect(screen.getByText(copy.title)).toBeInTheDocument();
		expect(screen.getByText(copy.body)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: copy.action })).toBeInTheDocument();
		expect(screen.getByText(ANNOUNCEMENT_FOOTNOTE)).toBeInTheDocument();
	});

	it('uses the clock at the moment it appears, not at startup', async () => {
		vi.setSystemTime(OPENS - 5000);
		await launch(<App />);
		await settle();
		expect(screen.getByText(OPEN.title)).toBeInTheDocument();
	});

	it('holds until the start time in an app that is already open', async () => {
		vi.setSystemTime(STARTS - 120_000);
		await launch(<App />);
		await seconds(119);
		expect(notice()).toBeNull();
		expect(seen()).toBeUndefined();
		await seconds(1);
		expect(notice()).toBeInTheDocument();
	});

	it('shows nothing and writes nothing after the window', async () => {
		vi.setSystemTime(ENDS);
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
		expect(seen()).toBeUndefined();
	});

	it('gives up when the window closes while it waits', async () => {
		vi.setSystemTime(ENDS - 5000);
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
		expect(seen()).toBeUndefined();
	});
});

describe('OneTimeAnnouncementModal once-only', () => {
	it('saves the flag when shown, before any answer, and stays away after a restart', async () => {
		const { unmount } = await launch(<App />);
		await settle();
		expect(notice()).toBeInTheDocument();
		expect(seen()).toBe(true);

		unmount();
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
	});

	it('does not show the second variant to someone who saw the first', async () => {
		const { unmount } = await launch(<App />);
		await settle();
		unmount();
		vi.setSystemTime(OPENS + DAY);
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
	});

	it('shows a later announcement once to someone who saw an earlier one', async () => {
		const first = await launch(<App />);
		await settle();
		first.unmount();

		const later: Announcement = { ...NEWS, id: 'mars-base' };
		const second = await launch(<App announcement={later} />);
		await settle();
		expect(notice()).toBeInTheDocument();
		expect(seen()).toBe(true);
		expect(seen(later.id)).toBe(true);

		second.unmount();
		await launch(<App announcement={later} />);
		await settle();
		expect(notice()).toBeNull();
	});

	it('stays hidden when the flag cannot be saved', async () => {
		writeSucceeds = false;
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
	});

	it('closes on "Not now" without opening anything', async () => {
		await launch(<App />);
		await settle();
		fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
		expect(notice()).toBeNull();
		expect(window.maestro.shell.openExternal).not.toHaveBeenCalled();
	});

	it('closes on Escape', async () => {
		await launch(<App />);
		await settle();
		fireEvent.keyDown(window, { key: 'Escape' });
		await seconds(0);
		expect(notice()).toBeNull();
	});

	it('opens the link in the system browser even when links open in Maestro', async () => {
		useSettingsStore.setState({ useSystemBrowser: false });
		await launch(<App />);
		await settle();
		fireEvent.click(screen.getByRole('button', { name: TEASER.action }));
		expect(window.maestro.shell.openExternal).toHaveBeenCalledExactlyOnceWith(NEWS.link);
		expect(notice()).toBeNull();
	});
});

describe('OneTimeAnnouncementModal audience', () => {
	it('skips a fresh install, and still skips it once that user has agents', async () => {
		useSessionStore.setState({ sessions: [] });
		const { unmount } = await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
		expect(seen()).toBe(true);

		unmount();
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a' })] });
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
	});

	it('counts a user with no agents left as existing', async () => {
		useSessionStore.setState({ sessions: [] });
		useSettingsStore.setState({ typographyPromptSeen: true });
		await launch(<App />);
		await settle();
		expect(notice()).toBeInTheDocument();
	});

	it('never shows or writes in the web client', async () => {
		runtime.web = true;
		await launch(<App />);
		await settle();
		expect(notice()).toBeNull();
		expect(seen()).toBeUndefined();
	});
});

describe('OneTimeAnnouncementModal timing', () => {
	it('waits out the startup grace period', async () => {
		await launch(<App />);
		await seconds(STARTUP_GRACE_SECONDS - 1);
		expect(notice()).toBeNull();
		await seconds(1);
		expect(notice()).toBeInTheDocument();
	});

	it('waits for another modal to close, then for a quiet spell', async () => {
		const { rerender } = await launch(<App otherModal />);
		await seconds(300);
		expect(notice()).toBeNull();
		expect(seen()).toBeUndefined();

		rerender(<App />);
		await seconds(QUIET_SECONDS - 1);
		expect(notice()).toBeNull();
		await seconds(1);
		expect(notice()).toBeInTheDocument();
	});

	it.each([
		['above', MODAL_PRIORITIES.AGENT_ERROR],
		['below', MODAL_PRIORITIES.SETTINGS],
	])('steps aside when a modal ranked %s it opens, then returns', async (_rank, priority) => {
		const { rerender } = await launch(<App />);
		await settle();
		rerender(<App otherModal otherPriority={priority} />);
		expect(notice()).not.toBeVisible();
		rerender(<App />);
		expect(notice()).toBeVisible();
	});

	it('waits while the user types', async () => {
		await launch(<App />);
		await seconds(STARTUP_GRACE_SECONDS - 1);
		for (let i = 0; i < 5; i++) {
			fireEvent.keyDown(screen.getByTestId('composer'), { key: 'a' });
			await seconds(QUIET_SECONDS - 1);
			expect(notice()).toBeNull();
		}
		await seconds(1);
		expect(notice()).toBeInTheDocument();
	});

	it('waits while an unsent draft has the caret', async () => {
		await launch(<App />);
		const composer = screen.getByTestId<HTMLTextAreaElement>('composer');
		composer.focus();
		composer.value = 'half a thought';
		await seconds(120);
		expect(notice()).toBeNull();
		composer.value = '';
		await seconds(QUIET_SECONDS);
		expect(notice()).toBeInTheDocument();
	});

	it('waits while a guest page has focus, since its keys are invisible here', async () => {
		await launch(<App />);
		screen.getByTestId('guest').focus();
		await seconds(120);
		expect(document.activeElement).toBe(screen.getByTestId('guest'));
		expect(notice()).toBeNull();
	});

	it('waits while Maestro is in the background', async () => {
		vi.mocked(document.hasFocus).mockReturnValue(false);
		await launch(<App />);
		await seconds(120);
		expect(notice()).toBeNull();
		expect(seen()).toBeUndefined();
	});
});
