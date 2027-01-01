import {
	VOICE_AGENT_HOTKEY_ID,
	VOICE_CONDUCTOR_HOTKEY_ID,
	defaultGlobalHotkeyKeys,
	globalHotkeyLabel,
} from '../../shared/global-hotkeys';
// Import from the shared type module rather than `../types`: the CLI reads
// these defaults (to print a surface's hotkey in `maestro-cli open`), and
// `../types` drags renderer-only, DOM-dependent modules into that build.
import type { Shortcut } from '../../shared/shortcut-types';

/**
 * LABELS ARE THE SEARCH INDEX.
 *
 * Every surface that lists a shortcut filters it by a substring or fuzzy match
 * on `label` and nothing else - Settings -> Shortcuts, the shortcuts help
 * sheet, and the command palette all do. So a word missing from a label is a
 * word that cannot find the action: "Change Branch" was invisible to anyone who
 * typed `git`, even though it is a git command sitting in the git menu.
 *
 * Two rules follow, and both are about that one string:
 *
 * 1. **A label carries the words a user would search for.** An action about
 *    agents says "Agent", one about tabs says "Tab", one about git says "Git".
 *    Prefer the noun the user has in mind over the one the code uses - "Remove"
 *    became "Remove Agent" for exactly this reason.
 * 2. **A family of related actions shares a `Family: Action` prefix.** The help
 *    sheet and the palette both SORT by label, so the prefix is also what draws
 *    the family as one block instead of scattering it down the list. `Git:`,
 *    `Media:`, `Group Chat:`, and `File Preview:` are the families today.
 *
 * Renaming a label is safe: the persisted binding is keyed on `id`, and the
 * merge in `migrateShortcuts` deliberately takes the label from these defaults
 * so a rename reaches users who already customized the chord. Renaming an `id`
 * is NOT safe - see the `toggleMode` note below.
 */
export const DEFAULT_SHORTCUTS = {
	toggleSidebar: {
		id: 'toggleSidebar',
		label: 'Toggle Left Panel',
		keys: ['Alt', 'Meta', 'ArrowLeft'],
	},
	toggleRightPanel: {
		id: 'toggleRightPanel',
		label: 'Toggle Right Panel',
		keys: ['Alt', 'Meta', 'ArrowRight'],
	},
	cyclePrev: { id: 'cyclePrev', label: 'Previous Agent', keys: ['Meta', '['], windowScoped: true },
	cycleNext: { id: 'cycleNext', label: 'Next Agent', keys: ['Meta', ']'], windowScoped: true },
	navBack: { id: 'navBack', label: 'Navigate Back', keys: ['Meta', 'Shift', ','] },
	navForward: { id: 'navForward', label: 'Navigate Forward', keys: ['Meta', 'Shift', '.'] },
	newInstance: { id: 'newInstance', label: 'New Agent', keys: ['Meta', 'n'] },
	// G for Group chat. Moved off Opt+Cmd+C so Concerto - a far more frequently
	// toggled surface - can have the mnemonic C. Migrated in settingsShortcutsSlice.
	newGroupChat: { id: 'newGroupChat', label: 'New Group Chat', keys: ['Alt', 'Meta', 'g'] },
	// Shipped upstream on Opt+Cmd+G, which is New Group Chat here - that move off
	// Opt+Cmd+C happened on this branch and is migrated onto existing installs, so
	// the incumbent keeps the chord. The view toggle takes the Shift sibling of the
	// same letter, matching how Concerto's pair is spelled (Opt+Cmd+C / +Shift+C).
	toggleGroupChatModeratorOnly: {
		id: 'toggleGroupChatModeratorOnly',
		label: 'Group Chat: Team Chat / Moderator Only',
		keys: ['Alt', 'Meta', 'Shift', 'g'],
	},
	killInstance: { id: 'killInstance', label: 'Remove Agent', keys: ['Meta', 'Shift', 'Backspace'] },
	moveToGroup: { id: 'moveToGroup', label: 'Move Agent to Group', keys: ['Alt', 'Meta', 'm'] },
	openMemoryViewer: {
		id: 'openMemoryViewer',
		label: 'Open Memory Viewer',
		keys: ['Meta', 'Shift', 'm'],
	},
	// Id kept as `toggleMode` on purpose. It stopped toggling in afad8e7be (March
	// 2026) and now opens a terminal tab, but the id is what persisted custom
	// bindings key off - renaming it would orphan every saved override and
	// silently drop the user back to the default, which is a worse bug than a
	// stale name. Only the label moves.
	toggleMode: { id: 'toggleMode', label: 'New Terminal Tab', keys: ['Meta', 'j'] },
	quickAction: {
		id: 'quickAction',
		label: 'Quick Actions',
		keys: ['Meta', 'k'],
		windowScoped: true,
	},
	agentSwitcher: {
		id: 'agentSwitcher',
		label: 'Switch Agent',
		keys: ['Meta', 'o'],
		windowScoped: true,
	},
	help: { id: 'help', label: 'Show Shortcuts', keys: ['Meta', '/'] },
	settings: { id: 'settings', label: 'Open Settings', keys: ['Meta', ','] },
	agentSettings: { id: 'agentSettings', label: 'Open Agent Settings', keys: ['Alt', 'Meta', ','] },
	goToFiles: { id: 'goToFiles', label: 'Go to Files Tab', keys: ['Meta', 'Shift', 'f'] },
	goToHistory: { id: 'goToHistory', label: 'Go to History Tab', keys: ['Meta', 'Shift', 'h'] },
	goToAutoRun: { id: 'goToAutoRun', label: 'Go to Auto Run Tab', keys: ['Meta', 'Shift', '1'] },
	copyFilePath: { id: 'copyFilePath', label: 'Copy File Path (in Preview)', keys: ['Meta', 'p'] },
	toggleFilePreviewToc: {
		id: 'toggleFilePreviewToc',
		label: 'Toggle Table of Contents (Markdown Preview)',
		keys: ['Meta', '\\'],
	},
	toggleDocumentChat: {
		id: 'toggleDocumentChat',
		label: 'Toggle Document Chat (File Preview)',
		// Deliberately the Shift twin of the table of contents' Cmd+\: the two
		// floating panels of the same preview, one on each side, one chord apart.
		keys: ['Meta', 'Shift', '\\'],
	},
	toggleMarkdownMode: {
		id: 'toggleMarkdownMode',
		label: 'Toggle Edit/Preview',
		keys: ['Meta', 'e'],
	},
	// Ships unbound. It used to ride Cmd+E (toggleMarkdownMode), which was too
	// easy to hit by accident in the chat and not obvious to undo. The eye /
	// page button on every message still toggles it; bind a chord in
	// Settings -> Shortcuts to get a key back. toggleMarkdownMode keeps Cmd+E
	// for File Preview, Auto Run, and the other edit/preview surfaces.
	toggleChatRawText: {
		id: 'toggleChatRawText',
		label: 'Toggle Chat Plain Text / Formatted',
		keys: [],
	},
	// The Curtains: a visual screen over every window, not a lock. Ships
	// unbound; bind a chord in Settings -> Shortcuts. Pressing it again (or
	// Enter, Escape, a click) raises them.
	curtains: { id: 'curtains', label: 'Curtains', keys: [] },
	toggleAutoRunExpanded: {
		id: 'toggleAutoRunExpanded',
		label: 'Auto Run Expanded Preview',
		keys: ['Meta', 'Shift', '3'],
	},
	openBatchRunner: {
		id: 'openBatchRunner',
		label: 'Run Auto Run',
		keys: ['Meta', 'Shift', '2'],
	},
	focusInput: { id: 'focusInput', label: 'Toggle Input/Output Focus', keys: ['Meta', '.'] },
	focusSidebar: { id: 'focusSidebar', label: 'Focus Left Panel', keys: ['Meta', 'Shift', 'a'] },
	viewGitDiff: { id: 'viewGitDiff', label: 'Git: View Diff', keys: ['Meta', 'Shift', 'd'] },
	viewGitLog: { id: 'viewGitLog', label: 'Git: View Log', keys: ['Meta', 'Shift', 'g'] },
	// The rest of the branch-pill menu. All four ship UNBOUND: they act on the
	// active agent's repo and two of them (pull, push) write to a remote, so
	// claiming four default chords - any of which would sit next to an existing
	// Cmd+Shift binding - is not a cost to impose on everyone. Listing them here
	// is what puts them in Settings -> Shortcuts, the help sheet, and Cmd+K, and
	// lets anyone who lives in git give them chords.
	gitPull: { id: 'gitPull', label: 'Git: Pull', keys: [] },
	gitPush: { id: 'gitPush', label: 'Git: Push', keys: [] },
	gitChangeBranch: { id: 'gitChangeBranch', label: 'Git: Change Branch', keys: [] },
	gitCreatePR: { id: 'gitCreatePR', label: 'Git: Create Pull Request', keys: [] },
	refreshGitFileState: {
		id: 'refreshGitFileState',
		label: 'Refresh Files, Git, History',
		keys: ['Alt', 'Meta', 'r'],
	},
	agentSessions: {
		id: 'agentSessions',
		label: 'View Agent Sessions',
		keys: ['Meta', 'Shift', 'l'],
	},
	systemLogs: { id: 'systemLogs', label: 'System Log Viewer', keys: ['Alt', 'Meta', 'l'] },
	processMonitor: {
		id: 'processMonitor',
		label: 'System Process Monitor',
		keys: ['Alt', 'Meta', 'p'],
	},
	usageDashboard: { id: 'usageDashboard', label: 'Usage Dashboard', keys: ['Alt', 'Meta', 'u'] },
	// Unbound by default: every free Alt+Meta / Meta+Shift letter near it is a
	// chord someone already uses. Listing it here is what puts it in Settings ->
	// Shortcuts, the help sheet, and Cmd+K, so it can be bound.
	switchAccount: { id: 'switchAccount', label: 'Switch Provider Account', keys: [] },
	signInEverywhere: { id: 'signInEverywhere', label: 'Sign in Everywhere', keys: [] },
	executionQueue: {
		id: 'executionQueue',
		label: 'View Execution Queue',
		keys: ['Meta', 'Shift', 'x'],
	},
	// Opt+Cmd+Shift+D: D for Drafts. Cmd+Shift+D is the git diff and Ctrl+Cmd+D
	// splits a pane (Win+Ctrl+D also opens a virtual desktop on Windows), and
	// Opt+Cmd+D is the macOS Dock toggle, which never reaches the app.
	sendAllDrafts: {
		id: 'sendAllDrafts',
		label: 'Review All Draft Messages',
		keys: ['Alt', 'Meta', 'Shift', 'd'],
	},
	editLastQueuedMessage: {
		id: 'editLastQueuedMessage',
		label: 'Edit Last Queued Message',
		keys: ['Meta', 'Shift', 'e'],
	},
	// Back on Cmd+Shift+J, the chord this action ORIGINALLY shipped with
	// (b37423abf) and the one most installs never actually left - the Opt+J-era
	// migration missed them, so they kept it through both the Opt+J and
	// Opt+Cmd+Down eras. What made Cmd+Shift+J look unavailable was the tiling
	// family briefly claiming it; that family now lives on Ctrl+Cmd with the rest
	// of the pane commands, so the J key is free again. A bare Opt+letter is still
	// off the table here: it types a character while the composer has focus.
	jumpToBottom: { id: 'jumpToBottom', label: 'Jump to Bottom', keys: ['Meta', 'Shift', 'j'] },
	prevTab: { id: 'prevTab', label: 'Previous Tab', keys: ['Meta', 'Shift', '['] },
	nextTab: { id: 'nextTab', label: 'Next Tab', keys: ['Meta', 'Shift', ']'] },
	openImageCarousel: { id: 'openImageCarousel', label: 'Open Image Carousel', keys: ['Meta', 'y'] },
	openImageOrganizer: {
		id: 'openImageOrganizer',
		label: 'Open Image Organizer',
		keys: ['Meta', 'Shift', 'y'],
	},
	toggleTabStar: { id: 'toggleTabStar', label: 'Toggle Tab Star', keys: ['Meta', 'Shift', 's'] },
	toggleMessagePins: {
		id: 'toggleMessagePins',
		label: 'Toggle Pinned Messages',
		keys: ['Control', 'Meta', 'p'],
	},
	openPromptComposer: {
		id: 'openPromptComposer',
		label: 'Open Prompt Composer',
		keys: ['Meta', 'Shift', 'p'],
	},
	openWizard: { id: 'openWizard', label: 'New Agent Wizard', keys: ['Meta', 'Shift', 'n'] },
	openModelEffort: {
		id: 'openModelEffort',
		label: 'Change Tabs Model and Effort',
		keys: ['Alt', 'Meta', '.'],
	},
	fuzzyFileSearch: { id: 'fuzzyFileSearch', label: 'Fuzzy File Search', keys: ['Meta', 'g'] },
	toggleBookmark: { id: 'toggleBookmark', label: 'Toggle Bookmark', keys: ['Meta', 'Shift', 'b'] },
	openSymphony: { id: 'openSymphony', label: 'Maestro Symphony', keys: ['Meta', 'Alt', 'y'] },
	directorNotes: {
		id: 'directorNotes',
		label: "Director's Notes",
		keys: ['Meta', 'Shift', 'o'],
	},
	openCue: {
		id: 'openCue',
		label: 'Maestro Cue',
		keys: ['Alt', 'q'],
	},
	// Ctrl+Cmd, not Opt+Cmd: Opt+Cmd+H is the macOS "Hide Others" chord.
	computerHistory: {
		id: 'computerHistory',
		label: 'Computer History',
		keys: ['Control', 'Meta', 'h'],
	},
	// Ctrl+Cmd+C for Crew HQ (Alt+Meta+C belongs to Concerto). Matched strictly
	// via isPaneShortcut so plain Cmd+C / Ctrl+C copy is never intercepted.
	openCrew: {
		id: 'openCrew',
		label: 'Crew: Open Crew HQ',
		keys: ['Control', 'Meta', 'c'],
	},
	openCrewDossiers: {
		id: 'openCrewDossiers',
		label: 'Crew: Open Team Dossiers',
		keys: [],
	},
	toggleCrewFloating: {
		id: 'toggleCrewFloating',
		label: 'Crew: Dock / Float Live Stage',
		keys: [],
	},
	// Opt+Cmd, not a bare Opt: on macOS a plain Opt+letter is a TEXT-ENTRY combo
	// (Opt+C types "ç", Opt+U starts a dead-key umlaut), so it lands as a
	// character whenever the composer has focus - which is Maestro's usual state.
	// Adding Cmd suppresses the character, and it matches the Opt+Cmd family the
	// other feature surfaces already use (Usage Dashboard, System Logs).
	// C for Concerto; newGroupChat gave up this combo for it and moved to Opt+Cmd+G.
	toggleConcerto: {
		id: 'toggleConcerto',
		label: 'Show/Hide Concerto Stage',
		keys: ['Alt', 'Meta', 'c'],
	},
	// Shift+ the stage key: the same surface family, the broader "put it all
	// away" action.
	toggleCadenzas: {
		id: 'toggleCadenzas',
		label: 'Show/Hide All Cadenzas',
		keys: ['Alt', 'Meta', 'Shift', 'c'],
	},
	// T for Throughput (or tokens). Opt+Cmd+T is the Tab Switcher, so the gauge
	// takes the Shift sibling, the same way Cadenzas sit beside Concerto.
	toggleThroughputGauge: {
		id: 'toggleThroughputGauge',
		label: 'Show/Hide Throughput Gauge',
		keys: ['Alt', 'Meta', 'Shift', 't'],
	},
	// K for sKetch: Opt+Cmd+S is Snooze Tab and Opt+Cmd+D hides the macOS Dock,
	// so the Sketch Book takes the free K in the same Opt+Cmd family.
	newSketchBook: {
		id: 'newSketchBook',
		label: 'New Sketch Book',
		keys: ['Alt', 'Meta', 'k'],
	},
	// The list of every sketch takes the Shift sibling of New Sketch Book, the
	// way the Throughput Gauge sits beside the Tab Switcher.
	showSketchBooks: {
		id: 'showSketchBooks',
		label: 'Show Sketch Books',
		keys: ['Alt', 'Meta', 'Shift', 'k'],
	},
	// L for Link. Opt+Cmd+L is System Logs and Cmd+Shift+L is taken, so the
	// four-key chord is the free one in the L family. Inert unless the Prompt
	// Links Encore Feature is on.
	openPromptLinks: {
		id: 'openPromptLinks',
		label: 'Prompt Links',
		keys: ['Alt', 'Meta', 'Shift', 'l'],
	},
	filterUnreadAgents: {
		id: 'filterUnreadAgents',
		label: 'Filter Unread Agents',
		keys: ['Alt', 'u'],
	},
	nextUnreadTab: {
		id: 'nextUnreadTab',
		label: 'Next Unread / Draft Tab',
		// NOT Cmd+Shift+Down: that chord is in RESERVED_SHORTCUT_COMBOS (macOS
		// select-to-bottom inside a text field), so the new load-time guard strips
		// it and the action would arrive unbound. Alt+Meta+ArrowDown is free.
		keys: ['Alt', 'Meta', 'ArrowDown'],
	},
	// Ships unbound because it already has a chord: Focus Active Tab
	// (Opt+Cmd+Up) escalates to it on the second press, once the tab is
	// centered and focused and the first press has nothing left to do. Listing
	// it here is what puts it in the Shortcuts settings, the shortcuts help
	// sheet, and Cmd+K next to its Opt+Cmd+Down twin, and lets anyone who wants
	// a dedicated chord give it one.
	previousUnreadTab: {
		id: 'previousUnreadTab',
		label: 'Previous Unread / Draft Tab',
		keys: [],
	},
	// Ships unbound. Opt+U and Cmd+U already drive the two filters separately,
	// so claiming a third chord by default would spend a key for a convenience
	// most users reach from the palette. Listing it here is what makes it
	// bindable in Settings -> Shortcuts.
	toggleUnreadFilters: {
		id: 'toggleUnreadFilters',
		label: 'Unread Only (Agents + Tabs)',
		keys: [],
	},
	jumpToTerminal: {
		id: 'jumpToTerminal',
		label: 'Jump to Nearest Terminal',
		keys: ['Alt', 'Meta', 'j'],
	},
	fontSizeReset: {
		id: 'fontSizeReset',
		label: 'Reset Font Size',
		keys: ['Meta', 'Shift', '0'],
	},
	forcedParallelSend: {
		id: 'forcedParallelSend',
		label: 'Forced Parallel Send',
		keys: ['Meta', 'Shift', 'Enter'],
	},
	// Send the draft into the turn ALREADY RUNNING on this tab, or with an empty
	// draft, steer the newest queued message. Clear the binding to turn it off.
	steerSend: {
		id: 'steerSend',
		label: 'Steer Running Turn',
		keys: ['Alt', 'Meta', 'Enter'],
	},
	clearTerminal: {
		id: 'clearTerminal',
		label: 'Clear Terminal',
		keys: ['Meta', 'Shift', 'k'],
	},
	focusActiveTab: {
		id: 'focusActiveTab',
		label: 'Focus Active Tab',
		keys: ['Alt', 'Meta', 'ArrowUp'],
	},
	// Search: one search over every agent's conversations. The id stays `recall`
	// (the feature's internal name) so users' stored bindings carry over; the
	// user-facing name is Search. Opt+Cmd+F reads as an escalation of Cmd+F
	// (find in this tab). It took the chord from the retired per-agent cross-tab
	// search, which Search's Agent facet covers.
	//
	// NOT Cmd+Shift+/. macOS binds that chord to "Show Help menu" (symbolic hotkey
	// 98, on by default), and Chromium never hands a system-reserved hotkey to the
	// web contents: the keydown reaches neither `before-input-event` nor the
	// renderer, so the binding was dead on every Mac that kept the default.
	recall: {
		id: 'recall',
		label: 'Search',
		keys: ['Alt', 'Meta', 'f'],
	},
	// Tasks: every Obsidian-style task in the active agent's vault. A Dataview
	// Encore Feature surface, so it is listed in SHORTCUT_ENCORE_FLAGS. X as in the
	// `[x]` that ticks a task off: Opt+Cmd+T is the Tab Switcher, and Opt+Cmd+K
	// is New Sketch Book.
	taskBrowser: {
		id: 'taskBrowser',
		label: 'Tasks',
		keys: ['Alt', 'Meta', 'x'],
	},
	ompBackgroundJobs: {
		id: 'ompBackgroundJobs',
		label: 'Background Jobs & Workers',
		keys: ['Alt', 'Meta', 'Shift', 'j'],
	},
	ompStackSwitcher: {
		id: 'ompStackSwitcher',
		label: 'Roles, Modes & Agents',
		keys: ['Alt', 'Meta', 'Shift', 'm'],
	},
	ompSessionTree: {
		id: 'ompSessionTree',
		label: 'Session Tree',
		keys: ['Alt', 'Meta', 'Shift', 'b'],
	},
	newScratchpadThread: {
		id: 'newScratchpadThread',
		label: 'New Scratchpad Thread',
		keys: ['Alt', 'Meta', 'n'],
	},
	editClipboardImage: {
		id: 'editClipboardImage',
		label: 'Edit Image from Clipboard',
		keys: ['Alt', 'Meta', 'e'],
	},

	// Tab tiling (split panes) - the whole family lives on Ctrl+Cmd, the one
	// modifier combo unused by every other shortcut (Alt+Cmd+Arrow* is already the
	// sidebar/panel toggles). All are window-scoped: they act only on the active
	// window's active tab group. Matched by isPaneShortcut (which requires BOTH
	// Ctrl and Cmd), not the general isShortcut, so they never collide with the
	// plain-Cmd equivalents (Cmd+W close tab, Cmd+= font size, etc.).
	paneFocusLeft: {
		id: 'paneFocusLeft',
		label: 'Focus Pane Left',
		keys: ['Control', 'Meta', 'ArrowLeft'],
		windowScoped: true,
	},
	paneFocusRight: {
		id: 'paneFocusRight',
		label: 'Focus Pane Right',
		keys: ['Control', 'Meta', 'ArrowRight'],
		windowScoped: true,
	},
	paneFocusUp: {
		id: 'paneFocusUp',
		label: 'Focus Pane Up',
		keys: ['Control', 'Meta', 'ArrowUp'],
		windowScoped: true,
	},
	paneFocusDown: {
		id: 'paneFocusDown',
		label: 'Focus Pane Down',
		keys: ['Control', 'Meta', 'ArrowDown'],
		windowScoped: true,
	},
	paneSplitRow: {
		id: 'paneSplitRow',
		label: 'Split Pane (Side by Side)',
		keys: ['Control', 'Meta', 'd'],
		windowScoped: true,
	},
	paneSplitColumn: {
		id: 'paneSplitColumn',
		label: 'Split Pane (Stacked)',
		keys: ['Control', 'Meta', 'Shift', 'd'],
		windowScoped: true,
	},
	paneClose: {
		id: 'paneClose',
		label: 'Close Focused Pane',
		keys: ['Control', 'Meta', 'w'],
		windowScoped: true,
	},
	paneZoom: {
		id: 'paneZoom',
		label: 'Maximize / Restore Pane',
		keys: ['Control', 'Meta', 'z'],
		windowScoped: true,
	},
	paneRebalance: {
		id: 'paneRebalance',
		label: 'Rebalance Panes',
		keys: ['Control', 'Meta', '='],
		windowScoped: true,
	},
	// Cycle focus through the active group's panes in document order (prev/next with
	// wrap). Unlike the rest of the family these live on Alt+[ / Alt+] (matched by the
	// general isShortcut via its Alt+bracket e.code fallback, not isPaneShortcut) to
	// mirror the plain Cmd+[ / Cmd+] "cycle agent" and Cmd+Shift+[ / ] "cycle tab" pair.
	paneCyclePrev: {
		id: 'paneCyclePrev',
		label: 'Focus Previous Pane',
		keys: ['Alt', '['],
		windowScoped: true,
	},
	paneCycleNext: {
		id: 'paneCycleNext',
		label: 'Focus Next Pane',
		keys: ['Alt', ']'],
		windowScoped: true,
	},
	// The "tile a NEW tab" family. All four live on Ctrl+Cmd, alongside the pane
	// commands above, because that is literally what they do: Ctrl+Cmd+D splits
	// the current view, and each of these splits it AND puts a new tab of one kind
	// in the bottom half. The letter is the same mnemonic the plain "new tab"
	// chord uses (Cmd+J terminal, Cmd+B browser), so the tiled twin is the same
	// letter one modifier over.
	//
	// Ctrl+Cmd is the only modifier pair Maestro can express for a family like
	// this. `eventMatchesShortcutKeys` folds Meta and Ctrl into ONE modifier so a
	// single table serves macOS and Windows, which means Ctrl+Opt is not a
	// distinct chord there - on Windows it IS Cmd+Opt, where these letters already
	// carry Tab Switcher, Jump to Nearest Terminal and Search All Tabs. These are
	// matched by isPaneShortcut, which requires BOTH physical modifiers, so they
	// never fire on the plain-Cmd equivalents.
	//
	// The terminal one previously shipped on Cmd+Shift+J, reasoned as "one
	// modifier away from Cmd+J". That reasoning held against the defaults table
	// and not against real installs: Cmd+Shift+J was jumpToBottom's ORIGINAL
	// default (b37423abf), and the migration that later moved it only covered the
	// Opt+J era, so every install predating that still held Cmd+Shift+J for Jump
	// to Bottom and got two live actions on one key. Jump to Bottom now owns that
	// chord outright and the whole tiling family sits here instead.
	tileTerminalBelow: {
		id: 'tileTerminalBelow',
		label: 'Tile New Terminal Below',
		keys: ['Control', 'Meta', 'j'],
		windowScoped: true,
	},
	tileAiBelow: {
		id: 'tileAiBelow',
		label: 'Tile New AI Chat Below',
		keys: ['Control', 'Meta', 't'],
		windowScoped: true,
	},
	tileBrowserBelow: {
		id: 'tileBrowserBelow',
		label: 'Tile New Browser Below',
		keys: ['Control', 'Meta', 'b'],
		windowScoped: true,
	},
	tileFileBelow: {
		id: 'tileFileBelow',
		label: 'Tile New File Below',
		keys: ['Control', 'Meta', 'f'],
		windowScoped: true,
	},

	// Registered unassigned: the snoozed-tab list is reachable by click today and
	// there is no spare chord near Opt+Cmd+S worth spending by default. Listing
	// it here is what makes it appear in Settings -> Shortcuts so a user can bind
	// it, which is the whole point of allowing an empty `keys`.
	showSnoozeList: { id: 'showSnoozeList', label: 'Show Snoozed Tabs', keys: [] },

	// Registered unassigned for the same reason: Tab Cleanup Suggestions is an
	// occasional chore reached from the menu or the palette, not a chord worth
	// claiming by default.
	tabCleanupSuggestions: {
		id: 'tabCleanupSuggestions',
		label: 'Tab Cleanup Suggestions',
		keys: [],
	},

	// Registered unassigned: which chord the Delegation Graph gets is a product
	// decision that has not been made. Listing it here lets a user bind one in
	// Settings -> Shortcuts, and the menu and the palette then show it.
	openDelegationGraph: {
		id: 'openDelegationGraph',
		label: 'Delegation Graph',
		keys: [],
	},

	// Registered unassigned: both are set-up surfaces a user opens rarely.
	// Group Settings acts on the active agent's group, as its palette entry does.
	openGroupSettings: { id: 'openGroupSettings', label: 'Group Settings', keys: [] },
	openVoiceSetup: { id: 'openVoiceSetup', label: 'Set Up Voice Models', keys: [] },

	// Media player. All four ship unbound: the player is a floating widget most
	// users reach by opening a file, so claiming four default chords for it would
	// spend keys nobody asked for. Listing them is what puts them in
	// Settings -> Shortcuts for anyone who lives in the queue.
	openMediaPlayer: { id: 'openMediaPlayer', label: 'Open Media Player', keys: [] },
	mediaPlayPause: { id: 'mediaPlayPause', label: 'Media: Play / Pause', keys: [] },
	mediaNext: { id: 'mediaNext', label: 'Media: Next Track', keys: [] },
	mediaPrev: { id: 'mediaPrev', label: 'Media: Previous Track', keys: [] },

	// Palette-only actions that had no keyboard route at all. Same reasoning:
	// registered so they can be bound, unbound so nothing is claimed by default.
	openLeaderboard: { id: 'openLeaderboard', label: 'Open Leaderboard', keys: [] },
	openNotificationCenter: {
		id: 'openNotificationCenter',
		label: 'Open Notification Center',
		keys: [],
	},
	// Brings back a report or form an agent opened that is waiting or set aside.
	agentModals: { id: 'agentModals', label: 'Agent Modals', keys: [] },
	didYouKnow: { id: 'didYouKnow', label: 'Did You Know?', keys: [] },
	autoRunProgramme: {
		id: 'autoRunProgramme',
		label: 'Show last Auto Run programme',
		keys: [],
	},
	linkFederationStation: { id: 'linkFederationStation', label: 'Link Station', keys: [] },
	// W for Web interface.
	remoteControl: {
		id: 'remoteControl',
		label: 'Remote Control Web Interface',
		keys: ['Alt', 'Meta', 'Shift', 'w'],
	},
	remoteDesktopAccess: {
		id: 'remoteDesktopAccess',
		label: 'Remote Desktop Access',
		keys: [],
	},
	// R for Review. Opt+Cmd+R refreshes the git state and Cmd+Shift+R renames a
	// tab, so the four-key chord is the free one in the R family. Inert outside
	// December 1 to January 15.
	seasonReview: {
		id: 'seasonReview',
		label: 'Season in Review',
		keys: ['Alt', 'Meta', 'Shift', 'r'],
	},
	clearAllNotifications: {
		id: 'clearAllNotifications',
		label: 'Clear All Notifications',
		keys: [],
	},
	// Unbound by default: the bell popover and the palette already reach it, and
	// listing it here is what lets a user bind it in Settings -> Shortcuts.
	toggleInAppToasts: {
		id: 'toggleInAppToasts',
		label: 'Toggle In-App Toasts',
		keys: [],
	},
	openThemeSettings: { id: 'openThemeSettings', label: 'Open Theme Settings', keys: [] },

	// Dictation into the focused text box: tap to toggle, hold to record while
	// held. Unbound on purpose. It has to work inside every text box in the app,
	// so any default chord would take a key away from typing somewhere; the user
	// picks one that suits their keyboard.
	dictate: { id: 'dictate', label: 'Dictate into Text Box', keys: [] },
} satisfies Record<string, Shortcut>;

// Non-editable shortcuts (displayed in help but not configurable)
export const FIXED_SHORTCUTS: Record<string, Shortcut> = {
	jumpToSession: {
		id: 'jumpToSession',
		label: 'Jump to Session (1-9, 0=10th)',
		keys: ['Alt', 'Meta', '1-0'],
	},
	filterFiles: { id: 'filterFiles', label: 'Filter Files (in Files tab)', keys: ['Meta', 'f'] },
	filterSessions: {
		id: 'filterSessions',
		label: 'Filter Agents (in Left Panel)',
		keys: ['Meta', 'f'],
	},
	filterHistory: {
		id: 'filterHistory',
		label: 'Filter History (in History tab)',
		keys: ['Meta', 'f'],
	},
	historyJumpToSession: {
		id: 'historyJumpToSession',
		label: 'Jump to Entry Session (in History tab)',
		keys: ['Meta', 'Enter'],
	},
	searchLogs: { id: 'searchLogs', label: 'Search System Logs', keys: ['Meta', 'f'] },
	searchOutput: {
		id: 'searchOutput',
		label: 'Search Output (in Main Window)',
		keys: ['Meta', 'f'],
	},
	searchDirectorNotes: {
		id: 'searchDirectorNotes',
		label: "Search Director's Notes",
		keys: ['Meta', 'f'],
	},
	filePreviewBack: {
		id: 'filePreviewBack',
		label: 'File Preview: Go Back',
		keys: ['Meta', 'ArrowLeft'],
	},
	filePreviewForward: {
		id: 'filePreviewForward',
		label: 'File Preview: Go Forward',
		keys: ['Meta', 'ArrowRight'],
	},
	// I for Invite. Fires only while focus is inside a Sketch tab
	// (`SketchTab.tsx`). Cmd+Shift+C is Browser Design Mode, and Excalidraw
	// binds no action to Cmd+Shift+I (its eyedropper is a bare I).
	sketchBookCollaborate: {
		id: 'sketchBookCollaborate',
		label: 'Sketch Book: Collaborate',
		keys: ['Meta', 'Shift', 'i'],
	},
	// Excalidraw's Add link (Cmd+K) and Open (Cmd+O) chords stay Quick Actions
	// and Switch Agent on the canvas, so the two actions move here
	// (`sketchKeyboard.ts` replays Excalidraw's chord to it). Canvas only, like
	// Collaborate; neither chord is bound anywhere else, nor by Excalidraw.
	// Opt+Cmd, never a bare Opt+letter, which types a character on macOS.
	sketchBookAddLink: {
		id: 'sketchBookAddLink',
		label: 'Sketch Book: Add Link',
		keys: ['Alt', 'Meta', 'b'],
	},
	sketchBookOpenFile: {
		id: 'sketchBookOpenFile',
		label: 'Sketch Book: Open File',
		keys: ['Alt', 'Meta', 'o'],
	},
	renameAgentSession: {
		id: 'renameAgentSession',
		label: 'Rename Session (in Sessions Browser)',
		keys: ['Meta', 'e'],
	},
	fontSizeIncrease: {
		id: 'fontSizeIncrease',
		label: 'Increase Font Size',
		keys: ['Meta', '='],
	},
	fontSizeDecrease: {
		id: 'fontSizeDecrease',
		label: 'Decrease Font Size',
		keys: ['Meta', '-'],
	},
	// File Preview code editor (markdownEditor/codeEditing.ts). Live only while
	// the editor has focus; ids match CODE_EDITOR_SHORTCUT_IDS there.
	editorToggleComment: {
		id: 'editorToggleComment',
		label: 'File Editor: Toggle Comment',
		keys: ['Meta', '/'],
	},
	// Cmd+D / Cmd+Shift+D work in every text field and editor, not just the
	// File Preview: native fields through services/textFieldMultiSelection.ts,
	// CodeMirror through markdownEditor/occurrenceKeymap.ts. Cmd+Shift+D is
	// Git: View Diff unless the focused field has text selected.
	editorSelectNextOccurrence: {
		id: 'editorSelectNextOccurrence',
		label: 'Text: Select Next Occurrence (edit all at once)',
		keys: ['Meta', 'd'],
	},
	editorSelectPreviousOccurrence: {
		id: 'editorSelectPreviousOccurrence',
		label: 'Text: Select Previous Occurrence (with text selected)',
		keys: ['Meta', 'Shift', 'd'],
	},
	editorMoveLineUp: {
		id: 'editorMoveLineUp',
		label: 'File Editor: Move Line Up',
		keys: ['Alt', 'ArrowUp'],
	},
	editorMoveLineDown: {
		id: 'editorMoveLineDown',
		label: 'File Editor: Move Line Down',
		keys: ['Alt', 'ArrowDown'],
	},
	editorDuplicateLineUp: {
		id: 'editorDuplicateLineUp',
		label: 'File Editor: Duplicate Line Up',
		keys: ['Alt', 'Shift', 'ArrowUp'],
	},
	editorDuplicateLineDown: {
		id: 'editorDuplicateLineDown',
		label: 'File Editor: Duplicate Line Down',
		keys: ['Alt', 'Shift', 'ArrowDown'],
	},
	editorAcceptCompletion: {
		id: 'editorAcceptCompletion',
		label: 'File Editor: Accept Completion',
		keys: ['Tab'],
	},
	editorReplaceAll: {
		id: 'editorReplaceAll',
		label: 'File Editor: Replace All (in the replace field)',
		keys: ['Meta', 'Enter'],
	},
	// Git Diff viewer review comments (GitDiffViewer.tsx). Live only while the
	// viewer is open over an agent that can take a review.
	gitDiffMoveLineCursor: {
		id: 'gitDiffMoveLineCursor',
		label: 'Git Diff: Move Line Cursor (Down / Up)',
		keys: ['ArrowDown'],
	},
	gitDiffExtendLineSelection: {
		id: 'gitDiffExtendLineSelection',
		label: 'Git Diff: Extend Line Selection (Down / Up)',
		keys: ['Shift', 'ArrowDown'],
	},
	gitDiffCommentOnLines: {
		id: 'gitDiffCommentOnLines',
		label: 'Git Diff: Comment on Selected Lines',
		keys: ['c'],
	},
	gitDiffSaveComment: {
		id: 'gitDiffSaveComment',
		label: 'Git Diff: Save Comment (in the comment box)',
		keys: ['Meta', 'Enter'],
	},
	gitDiffSendReview: {
		id: 'gitDiffSendReview',
		label: 'Git Diff: Send Review to Agent',
		keys: ['Meta', 'Shift', 'Enter'],
	},
};

// Tab navigation shortcuts (AI mode only)
export const TAB_SHORTCUTS = {
	tabSwitcher: { id: 'tabSwitcher', label: 'Tab Switcher', keys: ['Alt', 'Meta', 't'] },
	newTab: { id: 'newTab', label: 'New Tab', keys: ['Meta', 't'] },
	newBrowserTab: { id: 'newBrowserTab', label: 'New Browser Tab', keys: ['Meta', 'b'] },
	newFileTab: { id: 'newFileTab', label: 'New File Tab', keys: ['Alt', 'n'] },
	focusBrowserAddress: {
		id: 'focusBrowserAddress',
		label: 'Focus Browser Address Bar',
		keys: ['Meta', 'l'],
	},
	// Chrome's own "inspect element" chord, so the hand already knows it.
	toggleBrowserDesignMode: {
		id: 'toggleBrowserDesignMode',
		label: 'Toggle Browser Design Mode',
		keys: ['Meta', 'Shift', 'c'],
	},
	closeTab: { id: 'closeTab', label: 'Close Tab', keys: ['Meta', 'w'] },
	closeAllTabs: { id: 'closeAllTabs', label: 'Close All Tabs', keys: ['Meta', 'Shift', 'w'] },
	closeOtherTabs: { id: 'closeOtherTabs', label: 'Close Other Tabs', keys: ['Alt', 'Meta', 'w'] },
	snoozeTab: { id: 'snoozeTab', label: 'Snooze Tab', keys: ['Alt', 'Meta', 's'] },
	closeTabsLeft: {
		id: 'closeTabsLeft',
		label: 'Close Tabs to Left',
		keys: ['Meta', 'Shift', 'Alt', '['],
	},
	closeTabsRight: {
		id: 'closeTabsRight',
		label: 'Close Tabs to Right',
		keys: ['Meta', 'Shift', 'Alt', ']'],
	},
	reopenClosedTab: {
		id: 'reopenClosedTab',
		label: 'Reopen Closed Tab',
		keys: ['Meta', 'Shift', 't'],
	},
	renameTab: { id: 'renameTab', label: 'Rename Tab', keys: ['Meta', 'Shift', 'r'] },
	// Unbound by default: Rename Tab already reaches a tiled pane, and the group
	// itself is renamed from its chip or the command palette.
	renameTabGroup: { id: 'renameTabGroup', label: 'Rename Tab Group', keys: [] },
	moveTabToStart: {
		id: 'moveTabToStart',
		label: 'Move Tab to First',
		keys: ['Meta', 'Alt', '['],
	},
	moveTabToEnd: {
		id: 'moveTabToEnd',
		label: 'Move Tab to Last',
		keys: ['Meta', 'Alt', ']'],
	},
	toggleReadOnlyMode: {
		id: 'toggleReadOnlyMode',
		label: 'Toggle Read-Only Mode',
		keys: ['Meta', 'r'],
	},
	toggleSaveToHistory: {
		id: 'toggleSaveToHistory',
		label: 'Toggle Save to History',
		keys: ['Meta', 's'],
	},
	toggleShowThinking: {
		id: 'toggleShowThinking',
		label: 'Toggle Show Thinking',
		keys: ['Meta', 'Shift', 'k'],
	},
	filterUnreadTabs: { id: 'filterUnreadTabs', label: 'Filter Unread Tabs', keys: ['Meta', 'u'] },
	toggleTabUnread: {
		id: 'toggleTabUnread',
		label: 'Toggle Tab Unread',
		keys: ['Meta', 'Shift', 'u'],
	},
	goToTab1: { id: 'goToTab1', label: 'Go to Tab 1', keys: ['Meta', '1'] },
	goToTab2: { id: 'goToTab2', label: 'Go to Tab 2', keys: ['Meta', '2'] },
	goToTab3: { id: 'goToTab3', label: 'Go to Tab 3', keys: ['Meta', '3'] },
	goToTab4: { id: 'goToTab4', label: 'Go to Tab 4', keys: ['Meta', '4'] },
	goToTab5: { id: 'goToTab5', label: 'Go to Tab 5', keys: ['Meta', '5'] },
	goToTab6: { id: 'goToTab6', label: 'Go to Tab 6', keys: ['Meta', '6'] },
	goToTab7: { id: 'goToTab7', label: 'Go to Tab 7', keys: ['Meta', '7'] },
	goToTab8: { id: 'goToTab8', label: 'Go to Tab 8', keys: ['Meta', '8'] },
	goToTab9: { id: 'goToTab9', label: 'Go to Tab 9', keys: ['Meta', '9'] },
	goToLastTab: { id: 'goToLastTab', label: 'Go to Last Tab', keys: ['Meta', '0'] },
	/**
	 * The two A Cappella hotkeys. They live here so the Shortcuts tab can rebind
	 * them like any other key, but they are SYSTEM-WIDE: the main process
	 * registers them through the global hotkey registry, so they fire from any
	 * application rather than only inside Maestro. Nothing in the renderer's
	 * keyboard handler matches these ids, and nothing should - a second, in-app
	 * handler would fire alongside the global one.
	 *
	 * Ids, labels, and defaults all come from `shared/global-hotkeys.ts`, which is
	 * what main reads too: a hotkey the Settings list and the registry spelled
	 * differently would be rebindable and inert.
	 */
	[VOICE_CONDUCTOR_HOTKEY_ID]: {
		id: VOICE_CONDUCTOR_HOTKEY_ID,
		label: `${globalHotkeyLabel(VOICE_CONDUCTOR_HOTKEY_ID)} (Global)`,
		keys: defaultGlobalHotkeyKeys(VOICE_CONDUCTOR_HOTKEY_ID),
	},
	[VOICE_AGENT_HOTKEY_ID]: {
		id: VOICE_AGENT_HOTKEY_ID,
		label: `${globalHotkeyLabel(VOICE_AGENT_HOTKEY_ID)} (Global)`,
		keys: defaultGlobalHotkeyKeys(VOICE_AGENT_HOTKEY_ID),
	},
} satisfies Record<string, Shortcut>;

/**
 * Every valid shortcut id. Lookups keyed by these unions are compile-checked, so a
 * typo (or a stale name after a rename) surfaces as a type error instead of a
 * silently-undefined shortcut that renders no key hint in the UI.
 */
export type ShortcutId = keyof typeof DEFAULT_SHORTCUTS;
export type TabShortcutId = keyof typeof TAB_SHORTCUTS;

/**
 * Actions that ship UNBOUND but are still reachable, by pressing another
 * action's chord twice. Maps the unbound action's id to the id of the chord
 * that reaches it.
 *
 * The shortcuts help sheet reads this so it renders the real way in instead of
 * "Unassigned", which would tell the user an action they can already fire is
 * out of reach. Resolved through the OTHER action's live binding, so rebinding
 * the host chord keeps the hint honest.
 */
export const DOUBLE_PRESS_ACCESS: Record<string, string> = {
	// Focus Active Tab centers and focuses the current tab header; a second
	// press has nothing left to do, so it walks backward through unread/draft
	// tabs (the mirror of Next Unread / Draft Tab).
	previousUnreadTab: 'focusActiveTab',
};
