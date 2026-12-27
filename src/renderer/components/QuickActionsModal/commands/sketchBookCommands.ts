import type { Session } from '../../../types';
import type { QuickAction } from '../types';
import { resolveActiveTabRef } from '../../../utils/panelLayout';

interface BuildSketchBookCommandsArgs {
	/** `canUseSketchBook()`: the Encore flag is on and this is the desktop app. */
	sketchBookAvailable: boolean;
	activeSession: Session | undefined;
	/** Create a sketch owned by this agent and open it in a tab. */
	newSketchBook: (sessionId: string) => void;
	/** Open the Sketch Books list (every sketch, every agent). */
	showSketchBooks: () => void;
	setQuickActionOpen: (open: boolean) => void;
	newSketchBookShortcut?: QuickAction['shortcut'];
	showSketchBooksShortcut?: QuickAction['shortcut'];
	/** Show or hide the Collaborate panel of the sketch on screen. */
	toggleCollaborate: (sketchId: string) => void;
	collaborateShortcut?: QuickAction['shortcut'];
}

/**
 * Palette entries for Sketch Book. New Sketch Book needs an agent on screen,
 * since a sketch belongs to one; the Sketch Books list spans every agent and
 * needs none. Collaborate is a panel of the Sketch tab, so it is offered while
 * one is on screen. With the Encore Feature off none of them exists.
 */
export function buildSketchBookCommands({
	sketchBookAvailable,
	activeSession,
	newSketchBook,
	showSketchBooks,
	setQuickActionOpen,
	newSketchBookShortcut,
	showSketchBooksShortcut,
	toggleCollaborate,
	collaborateShortcut,
}: BuildSketchBookCommandsArgs): QuickAction[] {
	if (!sketchBookAvailable) return [];
	const list: QuickAction = {
		id: 'showSketchBooks',
		label: 'Sketch Books',
		subtext: 'Search, reopen, rename, or delete every sketch',
		shortcut: showSketchBooksShortcut,
		action: () => {
			showSketchBooks();
			setQuickActionOpen(false);
		},
	};
	if (!activeSession) return [list];
	const activeTab = activeSession.inputMode === 'ai' ? resolveActiveTabRef(activeSession) : null;
	const sketchTab =
		activeTab?.type === 'sketch'
			? activeSession.sketchTabs?.find((tab) => tab.id === activeTab.id)
			: undefined;
	const collaborate: QuickAction[] = sketchTab
		? [
				{
					id: 'sketchBookCollaborate',
					label: 'Sketch Book: Collaborate',
					subtext: `Show or hide the chat, room and share panel of ${sketchTab.name || 'this sketch'}`,
					keywords: ['share', 'invite', 'room', 'chat', 'guests'],
					shortcut: collaborateShortcut,
					action: () => {
						setQuickActionOpen(false);
						toggleCollaborate(sketchTab.sketchId);
					},
				},
			]
		: [];
	return [
		...collaborate,
		{
			id: 'newSketchBook',
			label: 'New Sketch Book',
			subtext: `Open a new Excalidraw sketch owned by ${activeSession.name}`,
			shortcut: newSketchBookShortcut,
			action: () => {
				newSketchBook(activeSession.id);
				setQuickActionOpen(false);
			},
		},
		list,
	];
}
