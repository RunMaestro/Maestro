/**
 * The Operator's phrase corpus: a fixture roster and palette, and spoken lines
 * sorted by what the planner does with them.
 *
 * `acappella-operator-intent.test.ts` pins single behaviours against the roster
 * and palette below. `acappella-voice-corpus.test.ts` runs every line here
 * through `planOperatorIntent()` and holds two rules: a command line keeps its
 * plan, and a request line never runs as a certain command. It also holds the
 * early look to `INSTANT_PREFIX_LINES`.
 */

import type { RosterAgent } from '../../../shared/acappella/protocol';
import type { PaletteCommandInfo } from '../../../shared/interfaceNavigation';

export function agent(
	sessionId: string,
	name: string,
	tabs: Array<[string, string | null]> = []
): RosterAgent {
	return {
		sessionId,
		name,
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: tabs.map(([id, tabName]) => ({ id, name: tabName, lastActiveAt: null })),
	};
}

/**
 * Eight agents. "Settings" shares its name with a surface, and "Backend" and
 * "Backend API" share a first word, because both are what a real Left Bar holds.
 */
export const ROSTER: RosterAgent[] = [
	agent('a-voice', 'acappella+', [['t-review', 'Operator review']]),
	agent('a-lantern', 'burn/2026-10-15-paper-lantern'),
	agent('a-main', 'Maestro', [['t-auth', 'auth migration']]),
	agent('a-marketing', 'Maestro Marketing'),
	agent('a-site', 'RunMaestro.ai'),
	agent('a-backend', 'Backend'),
	agent('a-backend-api', 'Backend API', [
		['t-canvas', 'Canvas'],
		['t-links', 'Prompt links'],
	]),
	agent('a-settings', 'Settings'),
];

export const command = (id: string, label: string, keywords?: string[]): PaletteCommandInfo => ({
	id,
	label,
	...(keywords ? { keywords } : {}),
});

export const COMMANDS: PaletteCommandInfo[] = [
	command('toggleSidebar', 'Toggle Sidebar'),
	command('toggleRight', 'Toggle Right Panel'),
	command('graph', 'View in Document Graph'),
	command('lastGraph', 'Open Last Document Graph'),
	command('fileSearch', 'Fuzzy File Search'),
	command('gitDiff', 'Git: View Diff'),
	command('gitLog', 'Git: View Log'),
	command('theme', 'Change Theme'),
	command('snooze', 'Snooze Tab'),
	command('navBack', 'Navigate Back'),
	command('closeAll', 'Close All Tabs'),
	command('removeAgent', 'Remove Agent: acappella+'),
	command('newAgent', 'Create New Agent'),
	command('voice', 'Talk to Backend', ['voice']),
	// A jump row: the roster owns these, so the planner must not offer it.
	command('jump-a-backend', 'Jump to Backend'),
	// Rows as the live palette labels them, so the corpus reads against real words.
	command('navForward', 'Navigate Forward'),
	command('nextUnreadTab', 'Next Unread / Draft Tab'),
	command('previousUnreadTab', 'Previous Unread / Draft Tab'),
	command('newAiChat', 'New AI Chat Tab'),
	command('newTerminalTab', 'New Terminal Tab'),
	command('newBrowserTab', 'New Browser Tab'),
	command('closeCurrentTab', 'Close Tab'),
	command('reopenClosedTab', 'Reopen Closed Tab'),
	command('renameTab', 'Rename Tab'),
	command('toggleStarTab', 'Star Session'),
	command('markTabUnread', 'Mark as Unread'),
	command('toggleBookmark', 'Bookmark: Backend'),
	command('tabSwitcher', 'Tab Switcher'),
	command('executionQueue', 'View Execution Queue'),
	command('usageDashboard', 'Usage Dashboard'),
	command('directorNotes', "Director's Notes"),
	command('settings', 'Settings'),
	command('shortcuts', 'View Shortcuts'),
	command('logs', 'View System Logs'),
	command('open-media-player', 'Open Media Player'),
	command('clear-all-notifications', 'Clear All Notifications'),
	command('gitPush', 'Git: Push'),
	command('createPR', 'Git: Create Pull Request (main)'),
	command('toggleShowThinking', 'Toggle Show Thinking'),
	command('switchMode', 'Switch AI/Shell Mode'),
	command('collapseAllGroups', 'Collapse All Agent Groups'),
	command('recall', 'Search'),
	command('toggleUnreadFilters', 'Unread Only: On'),
	command('sendAllDrafts', 'Send All Draft Messages'),
	command('toggleMarkdown', 'Toggle Edit/Preview'),
];

/** A line the planner reads as a certain command today, and the plan it gives (`operatorPlanKey`). */
export interface CommandLine {
	line: string;
	expect: string;
}

/**
 * A command phrasing the planner does not read right yet, and the plan it
 * should give (`operatorPlanKey`). `today` is set when the planner already
 * gives a certain plan, but the wrong one; absent, it gives no plan or a
 * tentative one.
 */
export interface PendingCommandLine {
	line: string;
	want: string;
	today?: string;
}

/** A line that is not a command, which the planner nonetheless runs as one today. */
export interface MisreadRequestLine {
	line: string;
	today: string;
}

/** A request that opens with a whole command the early look may end at its pause. */
export interface InstantPrefixLine {
	line: string;
	/** The opening words that are that command. */
	command: string;
}

/**
 * Asserted: each line plans to exactly `expect`. Phrasings come from the way
 * the conductor drives Maestro by voice and from the "Driving Maestro by voice"
 * table in `docs/voice-mode.md`, punctuated as a recogniser hands them over.
 */
export const COMMAND_LINES: CommandLine[] = [
	{ line: 'Scroll history down ten.', expect: 'nav:scroll:history:down:10:entry' },
	{ line: 'Scroll down.', expect: 'nav:scroll:front:down' },
	{ line: 'Scroll up a bit.', expect: 'nav:scroll:front:up:0.25:page' },
	{ line: 'Scroll down half a page.', expect: 'nav:scroll:front:down:0.5:page' },
	{ line: 'Scroll the tabs right three.', expect: 'nav:scroll:tabs:right:3:entry' },
	{ line: 'Page down.', expect: 'nav:scroll:front:down:1:page' },
	{ line: 'Go to the bottom.', expect: 'nav:scroll:front:bottom' },
	{ line: 'Go back to the top of the chat.', expect: 'nav:scroll:main:top' },
	{ line: 'Bottom of history.', expect: 'nav:scroll:history:bottom' },
	{ line: 'Press refresh.', expect: 'press:refresh' },
	{ line: 'Focus the search box.', expect: 'focus:search box' },
	{ line: 'Open the third entry in history.', expect: 'open:history/#3' },
	{ line: 'Expand the src folder in the files panel.', expect: 'expand:files/src folder' },
	{ line: 'Next tab.', expect: 'nav:tab:next' },
	{ line: 'Next tab please.', expect: 'nav:tab:next' },
	{ line: 'Go to the next tab.', expect: 'nav:tab:next' },
	{ line: 'Previous tab.', expect: 'nav:tab:previous' },
	{ line: 'Next unread.', expect: 'nav:unread:next' },
	{ line: 'Take me to the next unread tab.', expect: 'nav:unread:next' },
	{ line: 'Show me the next unread tab.', expect: 'nav:unread:next' },
	{ line: 'Go to the next unread.', expect: 'nav:unread:next' },
	{ line: 'Next unread message.', expect: 'nav:unread:next' },
	{ line: 'Jump to the next unread one.', expect: 'nav:unread:next' },
	{ line: 'Next unread, please.', expect: 'nav:unread:next' },
	{ line: 'Go to the next unread agent.', expect: 'nav:unread:next' },
	{ line: 'Unread.', expect: 'nav:unread:next' },
	{ line: 'Okay, show me the next unread tab.', expect: 'nav:unread:next' },
	{ line: "What's next?", expect: 'nav:unread:next' },
	{ line: 'Show me the next unread message.', expect: 'nav:unread:next' },
	{ line: 'Previous unread.', expect: 'nav:unread:previous' },
	{ line: 'Previous unread tab.', expect: 'nav:unread:previous' },
	{ line: 'Next agent.', expect: 'nav:agent:next' },
	{ line: 'Previous agent.', expect: 'nav:agent:previous' },
	{ line: 'Go to the next agent.', expect: 'nav:agent:next' },
	{ line: 'Go to the previous agent.', expect: 'nav:agent:previous' },
	{ line: 'Collapse the left panel.', expect: 'panel:left:close' },
	{ line: 'Hide the sidebar.', expect: 'panel:left:close' },
	{ line: 'Close the left panel.', expect: 'panel:left:close' },
	{ line: 'Shut the left panel.', expect: 'panel:left:close' },
	{ line: 'Open the left panel.', expect: 'panel:left:open' },
	{ line: 'Show the agent list.', expect: 'panel:left:open' },
	{ line: 'Hide the agent list.', expect: 'panel:left:close' },
	{ line: 'Toggle the sidebar.', expect: 'panel:left:toggle' },
	{ line: 'Open the right panel.', expect: 'panel:right:open' },
	{ line: 'Close the right panel.', expect: 'panel:right:close' },
	{ line: 'Toggle the right panel.', expect: 'panel:right:toggle' },
	{ line: 'Expand the right panel.', expect: 'panel:right:open' },
	{ line: 'Flip the right panel.', expect: 'panel:right:toggle' },
	{ line: 'Get rid of the right panel.', expect: 'panel:right:close' },
	{ line: 'Hide the right side bar.', expect: 'panel:right:close' },
	{ line: 'Hide both panels.', expect: 'panel:left:close + panel:right:close' },
	{ line: 'Collapse both panels.', expect: 'panel:left:close + panel:right:close' },
	{ line: 'Close all the panels.', expect: 'panel:left:close + panel:right:close' },
	{ line: 'Collapse the left panel now.', expect: 'panel:left:close' },
	{ line: 'Open the right panel please.', expect: 'panel:right:open' },
	{ line: 'Show me the files.', expect: 'panel:right:open/files' },
	{ line: 'Show me the file tree.', expect: 'panel:right:open/files' },
	{ line: 'Close the file tree.', expect: 'panel:right:close' },
	{ line: 'Show the history.', expect: 'panel:right:open/history' },
	{ line: 'Show history.', expect: 'panel:right:open/history' },
	{ line: 'Open the history panel.', expect: 'panel:right:open/history' },
	{ line: 'Close the history panel.', expect: 'panel:right:close' },
	{ line: 'Show me the Auto Run docs.', expect: 'panel:right:open/autorun' },
	{ line: 'Auto Run.', expect: 'panel:right:open/autorun' },
	{ line: 'Go to the auto run tab.', expect: 'panel:right:open/autorun' },
	{ line: "Director's notes.", expect: 'surface:director-notes' },
	{ line: "Open director's notes.", expect: 'surface:director-notes' },
	{ line: "Show me the director's notes.", expect: 'surface:director-notes' },
	{ line: 'New tab.', expect: 'open-tab:ai' },
	{ line: 'Open a new tab.', expect: 'open-tab:ai' },
	{ line: 'New AI tab.', expect: 'open-tab:ai' },
	{ line: 'New terminal.', expect: 'open-tab:terminal' },
	{ line: 'Open a new terminal.', expect: 'open-tab:terminal' },
	{ line: 'Open a new terminal tab.', expect: 'open-tab:terminal' },
	{ line: 'Open a browser.', expect: 'open-tab:browser' },
	{ line: 'New browser tab.', expect: 'open-tab:browser' },
	{ line: 'Open a new browser tab.', expect: 'open-tab:browser' },
	{ line: 'Close this tab.', expect: 'close-tab' },
	{ line: 'Close the tab.', expect: 'close-tab' },
	{ line: 'Reopen the last tab.', expect: 'command:reopenClosedTab' },
	{ line: 'Undo close tab.', expect: 'command:reopenClosedTab' },
	{ line: 'Rename this tab.', expect: 'command:renameTab' },
	{ line: 'Rename the tab.', expect: 'command:renameTab' },
	{ line: 'Mark it as unread.', expect: 'command:markTabUnread' },
	{ line: 'Snooze this tab.', expect: 'command:snooze' },
	{ line: 'Snooze tab.', expect: 'command:snooze' },
	{ line: 'Tab switcher.', expect: 'command:tabSwitcher' },
	{ line: 'Open settings.', expect: 'surface:settings' },
	{ line: 'Open the settings.', expect: 'surface:settings' },
	{ line: 'Open settings shortcuts.', expect: 'surface:settings/shortcuts' },
	{ line: 'Show me the shortcuts.', expect: 'surface:shortcuts' },
	{ line: 'Show me the keyboard shortcuts.', expect: 'surface:shortcuts' },
	{ line: 'Command palette.', expect: 'surface:quick-actions' },
	{ line: 'Quick actions.', expect: 'surface:quick-actions' },
	{ line: 'Open the command palette.', expect: 'surface:quick-actions' },
	{ line: 'Bring up the command palette.', expect: 'surface:quick-actions' },
	{ line: 'Switch agents.', expect: 'surface:agent-switcher' },
	{ line: 'Show running agents.', expect: 'surface:agent-switcher' },
	{ line: 'Open the agent switcher.', expect: 'surface:agent-switcher' },
	{ line: 'Show me the diff.', expect: 'command:gitDiff' },
	{ line: 'Git diff.', expect: 'command:gitDiff' },
	{ line: 'Show me the git diff.', expect: 'command:gitDiff' },
	{ line: 'Open the git diff.', expect: 'command:gitDiff' },
	{ line: 'Show me the changes.', expect: 'command:gitDiff' },
	{ line: 'Show me the git log.', expect: 'command:gitLog' },
	{ line: 'View the git log.', expect: 'command:gitLog' },
	{ line: 'Open the git log.', expect: 'command:gitLog' },
	{ line: 'Show me the commits.', expect: 'command:gitLog' },
	{ line: 'Usage dashboard.', expect: 'surface:usage-dashboard' },
	{ line: 'Open the usage dashboard.', expect: 'surface:usage-dashboard' },
	{ line: 'Pull up the usage dashboard.', expect: 'surface:usage-dashboard' },
	{ line: 'Show me the stats.', expect: 'surface:usage-dashboard' },
	{ line: 'Open Cue.', expect: 'surface:cue' },
	{ line: 'Pull up Maestro Cue.', expect: 'surface:cue' },
	{ line: 'Show me the queue.', expect: 'surface:queue-browser' },
	{ line: 'Pull up the execution queue.', expect: 'surface:queue-browser' },
	{ line: 'Notifications.', expect: 'surface:notification-center' },
	{ line: 'Open the notification center.', expect: 'surface:notification-center' },
	{ line: 'Go to the memory view.', expect: 'surface:memory-viewer' },
	{ line: 'Open the memory viewer.', expect: 'surface:memory-viewer' },
	{ line: 'Show the session log.', expect: 'surface:logs' },
	{ line: 'Show the system logs.', expect: 'surface:logs' },
	{ line: 'Open the logs.', expect: 'surface:logs' },
	{ line: 'Open the process monitor.', expect: 'surface:process-monitor' },
	{ line: 'Show me the processes.', expect: 'surface:process-monitor' },
	{ line: 'Open the delegation graph.', expect: 'surface:delegation-graph' },
	{ line: 'Open computer history.', expect: 'surface:computer-history' },
	{ line: 'Open the playbook exchange.', expect: 'surface:marketplace' },
	{ line: 'Open the prompt composer.', expect: 'surface:prompt-composer' },
	{ line: 'Open about.', expect: 'surface:about' },
	{ line: 'Open the media player.', expect: 'command:open-media-player' },
	{ line: 'Go to graph view.', expect: 'command:graph' },
	{ line: 'Open a file.', expect: 'command:fileSearch' },
	{ line: 'Change the theme.', expect: 'command:theme' },
	{ line: 'Make a new agent.', expect: 'command:newAgent' },
	{ line: 'Go back.', expect: 'command:navBack' },
	{ line: 'Back.', expect: 'command:navBack' },
	{ line: 'Navigate back.', expect: 'command:navBack' },
	{ line: 'Go forward.', expect: 'command:navForward' },
	{ line: 'Terminal.', expect: 'command:switchMode' },
	{ line: 'Switch to shell mode.', expect: 'command:switchMode' },
	{ line: 'Show thinking.', expect: 'command:toggleShowThinking' },
	{ line: 'Toggle edit preview.', expect: 'command:toggleMarkdown' },
	{ line: 'Exit.', expect: 'dismiss' },
	{ line: 'Escape.', expect: 'dismiss' },
	{ line: 'Exit that.', expect: 'dismiss' },
	{ line: 'Close it.', expect: 'dismiss' },
	{ line: 'Close that.', expect: 'dismiss' },
	{ line: 'Get out of that.', expect: 'dismiss' },
	{ line: 'Dismiss.', expect: 'dismiss' },
	{ line: 'Go to paper lantern.', expect: 'go-to:a-lantern' },
	{ line: 'Show me paper lantern.', expect: 'go-to:a-lantern' },
	{ line: 'Open paper lantern.', expect: 'go-to:a-lantern' },
	{ line: 'Bring me to paper lantern.', expect: 'go-to:a-lantern' },
	{ line: 'Take me to the marketing agent.', expect: 'go-to:a-marketing' },
	{ line: 'Go to maestro marketing.', expect: 'go-to:a-marketing' },
	{ line: 'Switch to the Maestro agent.', expect: 'go-to:a-main' },
	{ line: 'Go to the Maestro agent.', expect: 'go-to:a-main' },
	{ line: 'Jump to run maestro.', expect: 'go-to:a-site' },
	{ line: 'Jump to backend.', expect: 'go-to:a-backend' },
	{ line: 'Go to backend.', expect: 'go-to:a-backend' },
	{ line: 'Go to the backend agent.', expect: 'go-to:a-backend' },
	{ line: 'Head over to backend.', expect: 'go-to:a-backend' },
	{ line: 'Go to backend API.', expect: 'go-to:a-backend-api' },
	{ line: 'Switch to backend api.', expect: 'go-to:a-backend-api' },
	{ line: 'Take me to backend api.', expect: 'go-to:a-backend-api' },
	{ line: 'Go to the backend api agent.', expect: 'go-to:a-backend-api' },
	{ line: 'Go to settings.', expect: 'go-to:a-settings' },
	{ line: 'Switch to the settings agent.', expect: 'go-to:a-settings' },
	{ line: 'Take me to the prompt links tab.', expect: 'go-to:a-backend-api/t-links' },
	{ line: 'Switch to the canvas tab.', expect: 'go-to:a-backend-api/t-canvas' },
	{ line: 'Go to the canvas tab.', expect: 'go-to:a-backend-api/t-canvas' },
	{ line: 'Go to the auth migration tab.', expect: 'go-to:a-main/t-auth' },
	{ line: 'Go back to the auth migration tab.', expect: 'go-to:a-main/t-auth' },
	{ line: 'Take me to the operator review tab.', expect: 'go-to:a-voice/t-review' },
	{ line: 'Open status dot md.', expect: 'file:status.md' },
	{ line: 'Open the file read me dot md.', expect: 'file:read me.md' },
	{ line: 'Open package.json.', expect: 'file:package.json' },
	{ line: 'Go to github dot com.', expect: 'browse:https://github.com' },
	{ line: 'Open github dot com.', expect: 'open-tab:browser:https://github.com' },
	{
		line: 'Google rust lifetimes.',
		expect: 'browse:https://www.google.com/search?q=rust%20lifetimes',
	},
	{
		line: 'Navigate that browser tab to docs dot runmaestro dot ai.',
		expect: 'browse:https://docs.runmaestro.ai',
	},
	{ line: 'Run git status in the terminal.', expect: 'terminal:run:git status' },
	{ line: 'Unread only.', expect: 'nav:unread-filter:both:on' },
	{ line: 'Show unread tabs only.', expect: 'nav:unread-filter:tabs:on' },
	{ line: 'Show everything.', expect: 'nav:unread-filter:both:off' },
	{ line: 'Turn off the unread filter.', expect: 'nav:unread-filter:both:off' },
	{ line: 'Show all agents.', expect: 'nav:unread-filter:agents:off' },
	{ line: 'Where am I?', expect: 'nav:where' },
	{ line: 'Where am I right now?', expect: 'nav:where' },
	{ line: "What's running?", expect: 'report-working' },
	{ line: "Who's working right now?", expect: 'report-working' },
	{ line: 'Who is working?', expect: 'report-working' },
	{ line: 'Who is busy?', expect: 'report-working' },
	// Questions about Maestro, answered from what the window holds.
	{ line: 'How many unread tabs do I have?', expect: 'answer:count:tab:unread' },
	{ line: 'Show me how many unread tabs I have.', expect: 'answer:count:tab:unread' },
	{ line: 'Can you tell me how many tabs are unread?', expect: 'answer:count:tab:unread' },
	{ line: "What's the number of unread tabs in Maestro?", expect: 'answer:count:tab:unread' },
	{ line: 'Do I have any unread messages?', expect: 'answer:count:message:unread' },
	{ line: 'Which agents have unread tabs?', expect: 'answer:list:agent:unread' },
	{ line: 'What are my unread tabs?', expect: 'answer:list:tab:unread' },
	{ line: 'How many agents do I have?', expect: 'answer:count:agent' },
	{ line: 'How many agents are working right now?', expect: 'answer:count:agent:working' },
	{ line: 'Which agents are idle?', expect: 'answer:list:agent:idle' },
	{ line: 'Which agents have worktrees?', expect: 'answer:list:agent:worktrees' },
	{ line: 'Do I have any drafts?', expect: 'answer:count:message:draft' },
	{ line: 'How many Auto Runs are running?', expect: 'answer:count:agent:auto-run' },
	{ line: 'How many browser tabs are open?', expect: 'answer:count:browser' },
	{ line: 'How many group chats do I have?', expect: 'answer:count:group-chat' },
	{ line: 'How many tabs are open on this agent?', expect: 'answer:count:tab@front' },
	{ line: 'How many tabs does Backend API have?', expect: 'answer:count:tab@a-backend-api' },
	{
		line: 'How many snoozed tabs on the Maestro agent?',
		expect: 'answer:count:tab:snoozed@a-main',
	},
	{
		line: 'How many unread tabs do I have, and how many agents are working?',
		expect: 'answer:count:tab:unread + answer:count:agent:working',
	},
	// One request for many agents: read whole, with its own commas and "and"s.
	{
		line: 'Go to every agent that has work trees and ask the agent to clean up any finished work trees.',
		expect: 'ask-agents:worktrees:Clean up any finished work trees.',
	},
	{
		line: 'Ask every idle agent to run the tests, and then commit.',
		expect: 'ask-agents:idle:Run the tests, and then commit.',
	},
	{ line: 'Next tab and next tab.', expect: 'nav:tab:next + nav:tab:next' },
	{ line: 'Next tab and then next unread.', expect: 'nav:tab:next + nav:unread:next' },
	{ line: 'Close this tab and go to the next unread.', expect: 'close-tab + nav:unread:next' },
	{ line: 'Close this tab and then open a new terminal.', expect: 'close-tab + open-tab:terminal' },
	{
		line: 'Collapse the left panel and then open the right panel.',
		expect: 'panel:left:close + panel:right:open',
	},
	{
		line: 'Hide the left panel and show the files.',
		expect: 'panel:left:close + panel:right:open/files',
	},
	{
		line: 'Open the right panel and show history.',
		expect: 'panel:right:open + panel:right:open/history',
	},
	{ line: 'Close that and open the right panel.', expect: 'dismiss + panel:right:open' },
	{ line: 'Go to backend and open a new terminal.', expect: 'go-to:a-backend + open-tab:terminal' },
	{ line: 'Go to backend and open the right panel.', expect: 'go-to:a-backend + panel:right:open' },
	{ line: 'Close all tabs.', expect: 'confirm command:closeAll' },
	{ line: 'Remove this agent.', expect: 'confirm command:removeAgent' },
	{ line: 'Clear all notifications.', expect: 'confirm command:clear-all-notifications' },
	{ line: 'Git push.', expect: 'confirm command:gitPush' },
	{ line: 'Create a pull request.', expect: 'confirm command:createPR' },
	// Closed by widening the vocabulary (Rapid Voice phase 02).
	{ line: 'Next tab, next tab.', expect: 'nav:tab:next + nav:tab:next' },
	{ line: 'Next tab. Next tab.', expect: 'nav:tab:next + nav:tab:next' },
	{ line: 'Go back a tab.', expect: 'nav:tab:previous' },
	{ line: 'Back one tab.', expect: 'nav:tab:previous' },
	{ line: 'One tab back.', expect: 'nav:tab:previous' },
	{ line: 'Go left a tab.', expect: 'nav:tab:previous' },
	{ line: 'Go right one tab.', expect: 'nav:tab:next' },
	{ line: 'Move one tab to the right.', expect: 'nav:tab:next' },
	{ line: 'Tab over.', expect: 'nav:tab:next' },
	{ line: 'Take me to the previous tab.', expect: 'nav:tab:previous' },
	{ line: 'Next.', expect: 'nav:tab:next' },
	{ line: 'Previous.', expect: 'nav:tab:previous' },
	{ line: "What's next unread?", expect: 'nav:unread:next' },
	{ line: 'Next on read.', expect: 'nav:unread:next' },
	{ line: 'Nexon red tab.', expect: 'nav:unread:next' },
	{ line: 'Agent down.', expect: 'nav:agent:next' },
	{ line: 'Agent up.', expect: 'nav:agent:previous' },
	{ line: 'Zen mode.', expect: 'panel:left:close + panel:right:close' },
	{ line: 'Collapse the panels.', expect: 'panel:left:close + panel:right:close' },
	{ line: 'Put away the sidebar.', expect: 'panel:left:close' },
	{ line: 'Pop open the right panel.', expect: 'panel:right:open' },
	{ line: 'Autoron docs.', expect: 'panel:right:open/autorun' },
	{ line: 'Settings.', expect: 'surface:settings' },
	{ line: 'Open preferences.', expect: 'surface:settings' },
	{ line: 'Open the command menu.', expect: 'surface:quick-actions' },
	{ line: 'Open automations.', expect: 'surface:cue' },
	{ line: 'Hot keys.', expect: 'surface:shortcuts' },
	{ line: 'Fresh tab.', expect: 'open-tab:ai' },
	{ line: 'Kill this tab.', expect: 'close-tab' },
	{ line: 'Restore the tab.', expect: 'command:reopenClosedTab' },
	{ line: 'Star this tab.', expect: 'command:toggleStarTab' },
	{ line: 'Unstar this tab.', expect: 'command:toggleStarTab' },
	{ line: 'Mark this tab as unread.', expect: 'command:markTabUnread' },
	{ line: 'Snooze it.', expect: 'command:snooze' },
	{ line: 'Bookmark this agent.', expect: 'command:toggleBookmark' },
	{ line: 'Never mind.', expect: 'dismiss' },
	{ line: 'Forget it.', expect: 'dismiss' },
	{ line: 'Cancel that.', expect: 'dismiss' },
	{ line: 'Escape that.', expect: 'dismiss' },
	{ line: 'Back out.', expect: 'dismiss' },
	{ line: 'Open the readme.', expect: 'file:readme' },
	{ line: 'Show unread agents.', expect: 'nav:unread-filter:agents:on' },
	{ line: 'Unread tabs.', expect: 'nav:unread-filter:tabs:on' },
	{ line: 'Run npm test.', expect: 'terminal:run:npm test' },
	{ line: 'Type git status.', expect: 'terminal:type:git status' },
	// Dictating one line into the box that has focus.
	{ line: 'Dictate see you at three.', expect: 'composer:see you at three.' },
	{ line: 'Dictate looks good to me, and send it.', expect: 'composer:send:looks good to me' },
	{ line: 'Type auth bug here.', expect: 'composer:auth bug' },
	{ line: 'Type auth bug in the box.', expect: 'composer:auth bug' },
	{ line: 'Type auth bug into the field.', expect: 'composer:auth bug' },
	{ line: 'Type auth bug into the input.', expect: 'composer:auth bug' },
	// An agent or tab by its place (phase 02, numbers).
	{ line: 'Agent three.', expect: 'nav:agent:3' },
	{ line: 'Third agent.', expect: 'nav:agent:3' },
	{ line: 'Agent number three.', expect: 'nav:agent:3' },
	{ line: 'First agent.', expect: 'nav:agent:1' },
	{ line: 'Last agent.', expect: 'nav:agent:last' },
	{ line: 'Go to the first agent.', expect: 'nav:agent:1' },
	{ line: 'Switch to agent 5.', expect: 'nav:agent:5' },
	{ line: 'Agent for.', expect: 'nav:agent:4' },
	{ line: 'Tab two.', expect: 'nav:tab:2' },
	{ line: 'Second tab.', expect: 'nav:tab:2' },
	{ line: 'First tab.', expect: 'nav:tab:1' },
	{ line: 'Last tab.', expect: 'nav:tab:last' },
	{ line: 'Go to tab 3.', expect: 'nav:tab:3' },
	{ line: 'Go back to the first tab.', expect: 'nav:tab:1' },
	{ line: 'Tab to.', expect: 'nav:tab:2' },
	{ line: 'Tab too.', expect: 'nav:tab:2' },
	{ line: 'Tab for.', expect: 'nav:tab:4' },
	{ line: 'Third conversation.', expect: 'nav:tab:3' },
	{ line: 'Agent two, tab three.', expect: 'nav:agent:2 + nav:tab:3' }, // A count on a walk repeats it, up to five.
	{ line: 'Next tab twice.', expect: 'nav:tab:next + nav:tab:next' },
	{ line: 'Next agent two times.', expect: 'nav:agent:next + nav:agent:next' },
	{
		line: 'Previous tab three times.',
		expect: 'nav:tab:previous + nav:tab:previous + nav:tab:previous',
	},
	{ line: 'Next unread twice.', expect: 'nav:unread:next + nav:unread:next' },
	{ line: 'Next tab once.', expect: 'nav:tab:next' },
	{ line: 'Go back a tab twice.', expect: 'nav:tab:previous + nav:tab:previous' },
	{ line: 'Agent down 2 times.', expect: 'nav:agent:next + nav:agent:next' },
	{
		line: 'Next tab. Next tab. Next tab. Next tab. Next tab.',
		expect: 'nav:tab:next + nav:tab:next + nav:tab:next + nav:tab:next + nav:tab:next',
	},
];

/**
 * Requests whose first words are an instant command. A pause of the early look's
 * length right after `command` runs it, and that cost is accepted (it is why
 * the early look has a setting). Asserted beyond `REQUEST_LINES`: the early look
 * ends no word-prefix of the line at its pause except `command`, and never the
 * whole line.
 */
export const INSTANT_PREFIX_LINES: InstantPrefixLine[] = [
	{ line: 'next tab is slow to render', command: 'next tab' },
	{ line: 'where am I going wrong here', command: 'where am I' },
	{ line: 'next unread should skip drafts', command: 'next unread' },
	{ line: 'previous tab had the stack trace I need', command: 'previous tab' },
	{ line: 'who is working on the payments refactor', command: 'who is working' },
	{ line: 'collapse the left panel when the diff opens', command: 'collapse the left panel' },
	{ line: 'never mind the lint errors and ship it', command: 'never mind' },
	{ line: 'tab two has the failing test output', command: 'tab two' },
	{ line: 'next agent should review this change', command: 'next agent' },
	{ line: 'unread tabs keep coming back after a restart', command: 'unread tabs' },
];

/**
 * Fragments that end with a closer or take-back ("send it", "scratch that",
 * "hold on") and are longer than it. Asserted in two places: the pending-thought
 * matcher reads none of them as a control (`send-phrase.test.ts`), and as
 * {@link REQUEST_LINES} none plans to a certain command.
 */
export const PENDING_CONTROL_CONTENT_LINES: string[] = [
	'write the email and send it',
	'fix the typo in the header, then send that',
	"tell the agent that's it",
	"rename the column to total, that's it",
	'delete the second paragraph, scratch that',
	'ask the deploy agent to cancel that',
	'the migration failed again, never mind',
	'make the retry back off for one second',
	'tell the agent to hold on',
	'the build is flaky so wait',
];

/**
 * Asserted: each line plans to nothing, or to a tentative plan, and never to a
 * certain `run` or `confirm`. Requests for an agent that open with a command's
 * words, then ordinary room talk that shares a word with a control.
 */
export const REQUEST_LINES: string[] = [
	'scroll down to the login section',
	'scroll the list component into view when a row is added',
	'page down should move by one screen',
	'bottom of the page needs more padding',
	'click handler on the save button is broken',
	'tap targets are too small on mobile',
	'press release for the launch',
	'press on with the refactor',
	'focus on the code editor',
	'hit me with your best idea',
	'pick a good name for the function',
	'expand the test coverage',
	'open a pull request for the settings change',
	'close the gap between the header and the list',
	'show me why the history panel flickers',
	'next, tab through the form fields and check focus',
	'collapse the two helper functions into one',
	'go to the usage dashboard code and fix the chart',
	'hide the left panel when the window is narrow',
	'new tab should open beside the current one, fix that',
	'run the unread filter logic through the debugger',
	'toggle the right panel state in the store, not in the component',
	'open settings is broken on the web build',
	'what is running in the terminal and why is it slow',
	'type check the repo',
	'write a function that dictates the order',
	'type the user id as a string, not a number',
	'write a test for the next tab shortcut',
	'find the file where we register shortcuts and add one',
	'clear the filters before each test',
	'fix the left panel collapse bug',
	'show me the failing tests in the auth module',
	'what are you working on',
	'tell backend to deploy',
	'create a new agent that handles billing',
	'close the deal with the client',
	'open the right thing',
	'what did I touch since this morning',
	'go to backend and tell it to run the tests',
	'open a new tab and tell it to fix the bug',
	'open the logs and find the error',
	'How are we looking on that voice mode?',
	"What's your name?",
	'Oh, it does.',
	'So...',
	'Do we have CLI options for doing things like jump to next unread?',
	'Tell the Maestro agent to fix the next tab bug.',
	'I think the next tab should be the one with the files.',
	'The left panel is too wide.',
	'Why did you close my tab?',
	'Send a message to the team.',
	'Can you close the garage door?',
	'Settings are wrong on the thermostat.',
	'Its tab has the details.',
	'History is written by the victors.',
	'Search for flights to Denver.',
	'Back in a minute.',
	'Files are in the shared drive.',
	"What's on my calendar?",
	'Exit the highway at the next stop.',
	'Next time remember that.',
	'Show me the weather.',
	'Open the garage.',
	"Ask paper lantern what's on my calendar.",
	'Did you send it?',
	"Don't send it.",
	'Next week we should go.',
	'Terminal velocity is fast.',
	'Go to bed, kids.',
	'Close the door.',
	'Clear the table.',
	'Start over with the recipe.',
	'Forward this to the team.',
	'Show the kids the video.',
	"Never mind, I'll do it myself later tonight.",
	'Cancel my meeting with the vendor.',
	'Unread messages from the team?',
	'Show some respect.',
	'Back to the drawing board.',
	'One tab is enough.',
	'The tab to the right has it.',
	'Show the history of Rome.',
	"Forget it, you're useless.",
	'The tab is on me tonight.',
	'Go pick up the tab.',
	'Keep a tab on the kids.',
	'Read it to me.',
	'Mark my words.',
	'Star Wars tonight?',
	'Split the bill.',
	'Zoom call at three.',
	'Focus on your homework.',
	'Previous owner left it.',
	'Escape room tonight?',
	'Push the fix to the branch when the tests pass.',
	'Rename the helper to something clearer.',
	'Search the codebase for the old setting name.',
	'Snooze the alarm for ten minutes.',
	'Switch the default model to the cheaper one.',
	'Change the theme colors in the dark palette.',
	'Go back and check the migration again.',
	'Open an issue for the flaky test.',
	'Close the loop with the backend team.',
	'Review the diff before you commit.',
	'Show me how the git log parser handles merges.',
	'Make the new agent dialog wider.',
	'Remove the dead code in the settings module.',
	// Room talk that shares a word with the phase 02 vocabulary.
	'She left me on read.',
	'Put away the dishes.',
	'Kill the process on port 3000.',
	'Run git bisect to find the regression.',
	'Restore the backup from yesterday.',
	'Star the repo on GitHub.',
	'Cancel my subscription.',
	// A place said in a sentence is about the tab or agent, not a move to it.
	'tab two is broken',
	'agent three never replies',
	'the first tab should be pinned',
	// "Again" inside a request is about the request, not a repeat of a command.
	'try that again with the other account',
	'run the tests again',
	'say that again',
	// Requests that open with a whole instant command.
	...INSTANT_PREFIX_LINES.map((entry) => entry.line),
	// Requests that END with a closer or take-back are content, never the control.
	...PENDING_CONTROL_CONTENT_LINES,
	// Room talk that names a control without opening with it.
	'Is it unread?',
	'Right on.',
	// Questions with a word Maestro cannot account for are somebody else's.
	'How many tabs does the settings page have?',
	'How many files are there?',
	'How many files did you change?',
	'Show me how many browser windows the test opens.',
	'What are you working on?',
	'Which agent wrote the parser?',
	// Names agents without asking them all, or narrows them past what can be read.
	'Fix the bug where all agents show as idle.',
	'Ask all agents except Backend API to commit.',
	'Count to ten.',
	// What people say to an agent, not to a box or a terminal.
	'Type errors show up here.',
	'Enter key does nothing in the search box.',
	'run it again',
];

/**
 * Not asserted yet: command phrasings the planner should read and does not.
 * A line is closed by widening the planner's vocabulary and moved into
 * `COMMAND_LINES`. Commands that need an action the Operator does not have yet
 * (sending or clearing the composer, dictation) are added by the phase that adds the action.
 */
export const PENDING_COMMAND_LINES: PendingCommandLine[] = [];

/**
 * Not asserted yet: room talk the planner runs as a certain command today. Each
 * belongs in `REQUEST_LINES` once the planner leaves it alone.
 */
export const MISREAD_REQUEST_LINES: MisreadRequestLine[] = [];

/**
 * Asserted: a command opened with the escape word (`stripVerbatimEscape()`),
 * and the words it sends in every scope. Each `rest` is a certain command on its
 * own, so the escape is the only thing keeping the line words.
 */
export interface VerbatimLine {
	line: string;
	rest: string;
}

export const VERBATIM_LINES: VerbatimLine[] = [
	{ line: 'Literally next tab.', rest: 'next tab.' },
	{ line: 'Literally, next unread.', rest: 'next unread.' },
	{ line: 'Literally open the right panel.', rest: 'open the right panel.' },
	{ line: 'Verbatim: close the left panel.', rest: 'close the left panel.' },
	{ line: 'Say exactly go to the next agent.', rest: 'go to the next agent.' },
];
