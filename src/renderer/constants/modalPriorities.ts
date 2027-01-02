/**
 * Modal Priority Constants
 *
 * Defines the priority/z-index values for all modals and overlays in the application.
 * Higher values appear on top. The layer stack system uses these priorities to determine
 * which layer should handle the Escape key and which layer should be visually on top.
 *
 * Priority Ranges:
 * - 1000+: Critical modals (confirmations)
 * - 900-999: High priority modals (rename, create)
 * - 700-899: Standard modals (new instance, quick actions)
 * - 400-699: Settings and informational modals
 * - 100-399: Overlays and previews
 * - 1-99: Search and autocomplete
 */
export const MODAL_PRIORITIES = {
	/**
	 * The Curtains: a visual screen over everything, toasts and celebrations
	 * included. Enter, Escape, a click, or the hotkey raises them.
	 */
	CURTAINS: 1200,

	/** Standing ovation achievement overlay - celebration! */
	STANDING_OVATION: 1100,

	/** Keyboard mastery level-up celebration - high priority celebration */
	KEYBOARD_MASTERY: 1095,

	/**
	 * First-run typography chooser. Above the tour because it decides what every
	 * later surface is drawn in - touring an app whose look is about to change
	 * shows the user the wrong app.
	 */
	TYPOGRAPHY_CHOICE: 1060,

	/**
	 * First-run theme chooser, updates step, and the "your agents can drive
	 * Maestro" step. They run in sequence after the typography chooser, one at a
	 * time, so they share its band - only one of the four is ever mounted.
	 */
	THEME_CHOICE: 1059,
	UPDATES_CHOICE: 1058,
	AGENT_POWERS: 1057,

	/** Onboarding tour overlay - above wizard, guides new users */
	TOUR: 1050,

	/** Quit confirmation modal - highest priority, blocks app quit */
	QUIT_CONFIRM: 1020,

	/** Switch Account (pick the provider account an agent runs as) - above the login prompt that opens it */
	ACCOUNT_SWITCHER: 1017,

	/** Provider CLI install terminal - above the agent error modal it replaces */
	PROVIDER_INSTALL: 1016,

	/** Provider re-authentication terminal - above the agent error modal it replaces */
	REAUTH: 1015,

	/**
	 * An SSH remote stopped answering. Above the per-agent error modal, whose
	 * failures on that remote it reports in one place.
	 */
	SSH_UNREACHABLE: 1012,

	/** Agent error modal - critical, shows recovery options */
	AGENT_ERROR: 1010,

	/** Claude Code standard-mode permission prompt - blocks until the user decides */
	PERMISSION_PROMPT: 1008,

	/**
	 * Sketch Book cloud screening confirmation (spec section 8.10): raised
	 * unasked when a live room's screen would run on a cloud engine, so it sits
	 * above every ordinary confirmation.
	 */
	SKETCH_CLOUD_SCREENING_CONSENT: 1003,

	/** Maestro Cue Tier 3 critical typed-confirmation modal (above Tier 2 review, below PERMISSION_PROMPT) */
	CUE_POLICY_CRITICAL_CONFIRM: 1007,

	/** Maestro Cue Tier 2 high-risk policy consent modal (above AGENT_IMPORT 829 & CONFIRM 1000) */
	CUE_POLICY_RISK_REVIEW: 1006,

	/** Forced parallel execution warning - one-time acknowledgment */
	FORCED_PARALLEL_WARNING: 1005,

	/** A removal waiting on its group's Offboarding prompt. Above the delete
	 * confirmation that started it, so it is what Escape closes first. */
	OFFBOARDING_PROGRESS: 1002,

	/** Confirmation dialogs - highest priority, always on top */
	CONFIRM: 1000,

	/** Full-screen pan/zoom viewer for a diagram or image. Opens from inside other
	 * modals (Auto Run expanded, Director's Notes, file preview), so it sits
	 * above all of them and Escape closes it first. */
	ZOOM_VIEWER: 990,

	/** Folder or file picker for an agent whose paths live on a remote (`pickDirectory()`).
	 * Opens from inside other modals (Edit Agent, Auto Run setup, worktree config), so it
	 * sits above all of them and Escape closes it first. */
	PATH_PICKER: 985,

	/** Gist publish confirmation modal - high priority */
	GIST_PUBLISH: 980,

	/** Commit message entry sits above the diff and below destructive confirmation. */
	GIT_COMMIT: 970,

	/** Playbook delete confirmation - high priority, appears on top of BatchRunner */
	PLAYBOOK_DELETE_CONFIRM: 950,

	/** Playbook name input modal - appears on top of BatchRunner */
	PLAYBOOK_NAME: 940,

	/**
	 * Usage-data scan progress (a version upgrade re-reading session history).
	 * The scan is started by opening the Usage Dashboard, About, or the Agent
	 * Sessions browser, so it must land above all of them; it stays below the
	 * confirmations, which ask about something the user is doing right now.
	 */
	STATS_INDEXING: 930,

	/** Rename instance modal */
	RENAME_INSTANCE: 900,

	/** Rename tab modal */
	RENAME_TAB: 875,

	/**
	 * Snooze tab modal (pick a wake time).
	 * Sits above SNOOZED_TABS because it opens on top of that list when
	 * rescheduling an existing snooze.
	 */
	SNOOZE_TAB: 874,

	/** Terminal tab startup command configuration modal */
	TERMINAL_STARTUP_COMMAND: 873,

	/**
	 * Keyboard-only model/effort picker for the active AI tab. Sits with the
	 * other per-tab dialogs: it retunes one tab and nothing else.
	 */
	MODEL_EFFORT: 872,

	/**
	 * Read-only continuity preview of one AI tab (Context: Preview Continuity).
	 * Another per-tab dialog. It sits just below MODEL_EFFORT: it opens from the
	 * tab menu or the palette and nothing opens on top of it.
	 */
	CONTINUITY_PREVIEW: 871,

	/** Director's Notes modal - unified history and AI overview */
	DIRECTOR_NOTES: 848,

	/** Group picker in Director's Notes search (above it so Escape closes the picker first) */
	DIRECTOR_NOTES_GROUP_FILTER: 849,

	/** Rename group modal */
	RENAME_GROUP: 850,

	/**
	 * Group Settings modal: the defaults a new agent in one group starts with.
	 * Sits with Rename Group, the other per-group dialog. Its publish and clear
	 * confirmations use CONFIRM, which is above it.
	 */
	GROUP_SETTINGS: 849,

	/** Export Agent modal (Left Bar right-click on an agent) */
	AGENT_EXPORT: 830,

	/** Import Agent modal (Left Bar right-click on a group) */
	AGENT_IMPORT: 829,

	/** Move to Host modal (Federation lift: Left Bar right-click or palette on an SSH agent) */
	MOVE_TO_HOST: 828,

	/** Federation settings conflicts: fields a hosted agent's host and this machine both changed */
	FEDERATION_SETTINGS_CONFLICTS: 827,

	/** Link a Federation host as a station in the Left Bar. */
	LINK_STATION: 825,

	/** Season in Review: the year's film, playing. */
	SEASON_REVIEW: 823,

	/** Remote Desktop Access: let another Maestro control this computer */
	REMOTE_DESKTOP_ACCESS: 824,

	/** Remote Control: the web interface, its addresses, and who can reach it */
	REMOTE_CONTROL: 822,

	/** Create new group modal */
	CREATE_GROUP: 800,

	/** Delete group chat confirmation */
	DELETE_GROUP_CHAT: 660,

	/** Moderator settings, opened by Customize in the group chat form. */
	GROUP_CHAT_MODERATOR_SETTINGS: 655,

	/** New group chat creation modal */
	NEW_GROUP_CHAT: 650,

	/** Edit group chat modal */
	EDIT_GROUP_CHAT: 645,

	/** Rename group chat modal */
	RENAME_GROUP_CHAT: 640,

	/** Group chat info overlay */
	GROUP_CHAT_INFO: 630,

	/** Wizard exit confirmation dialog - appears above wizard when exiting mid-flow */
	WIZARD_EXIT_CONFIRM: 770,

	/** Existing Auto Run docs detection modal - appears above wizard during directory selection */
	EXISTING_AUTORUN_DOCS: 768,

	/** Wizard resume dialog - appears above wizard to ask about resuming */
	WIZARD_RESUME: 765,

	/** Onboarding wizard - high priority, guides new users through setup */
	WIZARD: 760,

	/** Onboarding wizard's planner model dropdown - Escape closes it, not the wizard */
	WIZARD_PLANNER_MODEL_MENU: 761,

	/** Inline wizard mode prompt - appears when user runs /wizard with existing docs */
	WIZARD_MODE_PROMPT: 762,

	/** Inline wizard exit confirmation dialog - appears when user presses Escape during wizard */
	INLINE_WIZARD_EXIT_CONFIRM: 775,

	/** Create PR modal (from worktree) */
	CREATE_PR: 755,

	/** Create worktree modal (quick create from context menu) */
	CREATE_WORKTREE: 753,

	/** Worktree configuration modal */
	WORKTREE_CONFIG: 752,

	/** New agent choice modal (Manual vs Wizard) */
	NEW_AGENT_CHOICE: 756,

	/** New instance creation modal */
	NEW_INSTANCE: 750,

	/** Batch runner modal for scratchpad auto mode */
	BATCH_RUNNER: 720,

	/** Crew standalone Shift Handoff / Standup drawer when Director's Notes is not open */
	CREW_STANDALONE_STANDUP: 723,

	/** Document selector modal (opens from BatchRunner to add documents) */
	DOCUMENT_SELECTOR: 727,

	/** Tab switcher modal (Opt+Cmd+T) */
	TAB_SWITCHER: 729,

	/** Cross-tab message search modal (Opt+Cmd+F) */
	CROSS_TAB_SEARCH: 709,

	/** Search, across every agent (Opt+Cmd+F) */
	RECALL: 714,

	/** Recall's actions menu (Cmd+Enter or right-click on a result) */
	RECALL_ACTIONS: 716,

	/** Tasks: every task in the active agent's vault (Opt+Cmd+X, Dataview) */
	TASK_BROWSER: 724,

	/** OMP Workbench Background Jobs & Workers drawer (Alt+Meta+Shift+J) */
	OMP_BACKGROUND_JOBS: 717,

	/** OMP Workbench Stack Switcher (model roles, thinking, specialist agents) */
	OMP_STACK_SWITCHER: 718,

	/** OMP Workbench Session Tree & Branch Switcher (/tree) */
	OMP_SESSION_TREE: 719,

	/** OMP Workbench Fuzzy Scratchpad Folder Launcher (Alt+Meta+N) */
	OMP_SCRATCHPAD_LAUNCHER: 721,

	/** OMP Workbench Import Recent External Sessions modal */
	OMP_IMPORT_SESSIONS: 722,

	/** Tab context menu (right-click on tab) */
	TAB_CONTEXT_MENU: 708,

	/** Snoozed tabs list modal (shows every agent's snoozed tabs) */
	SNOOZED_TABS: 703,

	/** Tab Cleanup Suggestions (suggested closes, snoozes, and wakes across every agent) */
	TAB_CLEANUP: 701,

	/** Sketch Books list (every sketch across every agent: open, rename, delete) */
	SKETCH_BOOKS: 699,

	/**
	 * Snooze history log. Must rank ABOVE SNOOZED_TABS: it opens on top of that
	 * list, and Escape closes the highest-priority layer. Ranked below, Escape
	 * closed the list instead, which unmounted the history with it.
	 */
	SNOOZE_HISTORY: 704,

	/** Prompt Links window (Opt+Cmd+Shift+L): create, copy, and revoke maestro://run links */
	PROMPT_LINKS: 713,

	/** Prompt composer modal for long prompts */
	PROMPT_COMPOSER: 725,

	/** Crew Squad Draft Picker popover inside PromptComposerModal (> PROMPT_COMPOSER so Escape closes popover first) */
	CREW_PROMPT_DRAFT_POPOVER: 726,

	/** Agent prompt composer modal (opens from batch runner) */
	AGENT_PROMPT_COMPOSER: 730,

	/** Auto Run setup/folder selection modal */
	AUTORUN_SETUP: 728,

	/** Auto Run expanded view modal */
	AUTORUN_EXPANDED: 705,

	/** Auto Run search bar (within expanded modal) */
	AUTORUN_SEARCH: 706,

	/** Auto Run document selector dropdown (above expanded modal so Esc closes
	 * the dropdown first, leaving the modal open for a second Esc). */
	AUTORUN_DOC_SELECTOR: 707,

	/** Playbook Exchange modal - browse and import community playbooks (opens from BatchRunner or AutoRunExpanded, so needs higher priority than both) */
	MARKETPLACE: 735,

	/** Symphony modal - browse and contribute to open source projects */
	SYMPHONY: 710,

	/** Symphony agent creation dialog - appears above Symphony modal for agent selection */
	SYMPHONY_AGENT_CREATION: 711,

	/** Auto Run lightbox (above expanded modal so Escape closes it first) */
	AUTORUN_LIGHTBOX: 715,

	/** Auto Run reset tasks confirmation modal */
	AUTORUN_RESET_TASKS: 712,

	/** Quick actions command palette (Cmd+K) */
	QUICK_ACTION: 700,

	/** Quick Chat in a browser (the desktop has a window for it) */
	QUICK_CHAT: 695,

	/** Fuzzy file search modal (Cmd+G) */
	FUZZY_FILE_SEARCH: 690,

	/** Merge session contexts modal (via Command Palette or right-click menu) */
	MERGE_SESSION: 685,

	/** Send to agent modal (cross-agent context transfer) */
	SEND_TO_AGENT: 686,

	/** Merge progress modal (appears during merge operation) */
	MERGE_PROGRESS: 684,

	/** Transfer progress modal (appears during cross-agent transfer operation) */
	TRANSFER_PROGRESS: 683,

	/** Transfer error modal (appears when cross-agent transfer fails) */
	TRANSFER_ERROR: 682,

	/** Summarization progress modal (appears during context compaction) */
	SUMMARIZE_PROGRESS: 681,

	/** Agent sessions browser (Cmd+Shift+L) */
	AGENT_SESSIONS: 680,

	/** New memory filename modal (appears above Memory Viewer) */
	MEMORY_CREATE: 696,

	/** Execution queue browser modal */
	EXECUTION_QUEUE_BROWSER: 670,

	/** Draft Messages review (Cmd+K -> Review All Draft Messages). Its Send/Delete confirm is CONFIRM. */
	DRAFT_MESSAGES: 669,

	/** Sign in Everywhere: provider accounts against SSH hosts, with the logins run in it. */
	SIGN_IN_EVERYWHERE: 668,

	/** Keyboard shortcuts help modal */
	SHORTCUTS_HELP: 651,

	/** Startup discovery notice: below group chat at 630, above registration at 620,
	 * so it yields to deliberately opened higher-priority surfaces. */
	DID_YOU_KNOW: 625,

	/** The list of open and recent agent modals. Over AGENT_MODAL, to switch from one to another. */
	AGENT_MODAL_LIST: 619,

	/** A report or form an agent opened (`maestro-cli modal`). It comes up only over a clear screen. */
	AGENT_MODAL: 617,
	/** A select menu inside an agent modal, so Escape closes the menu first. */
	AGENT_MODAL_MENU: 618,

	/** Auto Run programme: opened deliberately, from a notice, History, or the palette. */
	AUTO_RUN_PROGRAMME: 627,

	/** Leaderboard registration modal */
	LEADERBOARD_REGISTRATION: 620,

	/** Debug package generation modal */
	DEBUG_PACKAGE: 605,

	/** Debug: View Application Stats modal */
	DEBUG_APPLICATION_STATS: 604,

	/** Debug: Re-Probe Agents modal */
	DEBUG_AGENT_PROBE: 603,

	/** Debug: Widget Gallery (shared widget-library preview) */
	DEBUG_WIDGET_GALLERY: 602,

	/** Debug: Performance-profiling capture progress modal */
	DEBUG_PROFILING_CAPTURE: 606,

	/** Debug: Start Performance Profiling dialog (time cap, target agent) */
	DEBUG_PROFILING_START: 607,

	/** The agent picker menu inside the Start Performance Profiling dialog */
	DEBUG_PROFILING_START_AGENT_MENU: 608,

	/** What asking the Refusal model for a declined step sends (from a chat card) */
	DECLINED_STEP: 609,

	/** Windows warning modal - shown on startup for Windows users */
	WINDOWS_WARNING: 615,

	/** About/info modal */
	ABOUT: 600,

	/** Achievement share card preview, hung over About (which opens it) */
	ACHIEVEMENT_SHARE_PREVIEW: 601,

	/** Update check modal */
	UPDATE_CHECK: 610,

	/** One-time announcement of major news. Only ever opens over a clear screen. */
	ONE_TIME_ANNOUNCEMENT: 590,

	/** Feedback modal */
	FEEDBACK: 595,

	/** GitHub CLI login opened from Send Feedback. Above the Feedback modal. */
	GH_LOGIN: 597,

	/** Process monitor modal */
	PROCESS_MONITOR: 550,

	/** Crew Executive Impact Review & Yearbook modal */
	CREW_YEARBOOK: 552,

	/** Crew HQ persona dossier detail sub-modal (above CREW_HQ so Escape unwinds Dossier -> Crew HQ) */
	CREW_DOSSIER_DETAIL: 549,

	/** Crew HQ live stage, roster & watercooler modal */
	CREW_HQ: 548,

	/** Document Graph modal */
	DOCUMENT_GRAPH: 545,

	/**
	 * Delegation Graph (the fleet's peer relationships, drawn). Must rank BELOW
	 * NEW_INSTANCE: its Peers link opens the Edit Agent modal on top of it, and
	 * Escape closes the highest-priority layer.
	 */
	DELEGATION_GRAPH: 546,

	/**
	 * The Delegation Graph's edge editor, a popover over its canvas. Above the
	 * graph, so Escape closes the editor first and leaves the graph open for a
	 * second Escape.
	 */
	DELEGATION_GRAPH_EDGE_EDITOR: 551,

	/** Computer History viewer (destination surface) */
	COMPUTER_HISTORY: 547,

	/** Usage Dashboard modal */
	USAGE_DASHBOARD: 540,

	/** AgentRun ledger dashboard modal - above the Usage Dashboard and its sub-modals */
	AGENT_RUN_DASHBOARD: 544,
	/** Agent card fuzzy filter in the Usage Dashboard's Agents tab. Registered
	 *  only while the box holds text, so Escape clears the filter before it
	 *  closes the dashboard. Sits below the detail sub-modal: with both open,
	 *  Escape dismisses the sub-modal first. */
	USAGE_DASHBOARD_AGENT_FILTER: 541,

	/** Per-group detail sub-modal opened from the Usage Dashboard's Groups tab.
	 *  Sits BELOW the per-agent detail: an agent row inside this modal opens the
	 *  agent detail on top of it, and Escape has to unwind agent-then-group. */
	USAGE_DASHBOARD_GROUP_DETAIL: 542,

	/** Per-agent detail sub-modal opened from the Usage Dashboard's Agents tab,
	 *  or from an agent row inside the group detail modal. */
	USAGE_DASHBOARD_AGENT_DETAIL: 543,

	/** System log viewer overlay */
	LOG_VIEWER: 500,

	/** Maestro Cue runtime escalation slide-over drawer (above all Cue tabs & sub-modals) */
	CUE_ESCALATION_DRAWER: 471,

	/** Maestro Cue backup diff viewer (above Cue modal + help) */
	CUE_BACKUP_DIFF: 470,

	/** Maestro Cue help modal (above Cue modal) */
	CUE_HELP: 466,

	/** Maestro Cue pattern preview modal (above YAML editor) */
	CUE_PATTERN_PREVIEW: 465,

	/** Maestro Cue YAML editor modal (above Cue modal, below help) */
	CUE_YAML_EDITOR: 464,

	/** Inline pipeline-rename field in the Cue modal's Pipeline List tab.
	 *  Registered only while a rename is open, so Escape cancels the rename
	 *  instead of closing the Cue modal. Same reasoning as
	 *  CUE_SCHEDULED_TASK_FILTER below - an inline control inside the Cue modal
	 *  can only claim Escape by outranking it in the layer stack. */
	CUE_PIPELINE_RENAME: 463,

	/** Fuzzy filter box in the Cue modal's Scheduled Tasks tab. Registered only
	 *  while the box holds text, so Escape clears the filter before it closes
	 *  the Cue modal. Sits just above CUE_MODAL and below every Cue sub-modal.
	 *  461 is taken by PIANOLA_RULE_EDITOR, so this sits at 462. */
	CUE_SCHEDULED_TASK_FILTER: 462,

	/** The Pipeline Graph's pipeline / agent picker, while its menu is open.
	 *  Same reasoning as CUE_SCHEDULED_TASK_FILTER: the menu holds a filter box,
	 *  and only a layer above CUE_MODAL can keep Escape from closing the whole
	 *  Cue modal. No Cue sub-modal can be open while this menu is, so the free
	 *  slot above them is safe. */
	CUE_PIPELINE_SELECTOR: 467,

	/** Maestro Cue dashboard modal */
	CUE_MODAL: 460,

	/** Pianola's "Choose agents to watch" dialog, opened from its workspace. */
	PIANOLA_WATCH_PICKER: 459,

	/** Pianola rule editor, opened from its workspace. */
	PIANOLA_RULE_EDITOR: 461,

	/** SSH Remote configuration modal (above settings) */
	SSH_REMOTE: 458,

	/** Concerto stage - the agent-composed movement panels in one resizable
	 * window. Sits below the plugin band and every settings-level modal, so a
	 * modal opened on top of the stage takes Escape first and the stage stays up
	 * behind it. */
	CONCERTO_STAGE: 415,

	/** Reserved band for community-plugin panels/modals. Plugin UI is allocated
	 * sequentially from PLUGIN_PANEL_BASE up to (but not reaching) SSH_REMOTE/
	 * Settings, so plugins always sit below first-party settings-level modals and
	 * never above critical/confirmation modals. Use pluginPanelPriority(index). */
	PLUGIN_PANEL_BASE: 420,

	/** Custom theme base-theme picker dropdown (above settings so Escape closes
	 * the dropdown first, leaving the Settings modal open for a second Esc). */
	CUSTOM_THEME_BASE_SELECTOR: 451,

	/** Extension/plugin details pane inside Settings (above settings so Escape
	 * goes back to the extensions grid instead of closing the whole modal). */
	EXTENSION_DETAILS: 452,

	/** Wake phrase training dialog, opened from Voice Controls inside Settings.
	 * Above Settings so Escape closes the dialog (and its microphone) and leaves
	 * Settings open; below CONFIRM so "delete these recordings?" layers on top. */
	WAKE_PHRASE_TRAINING: 453,

	/** Settings modal */
	SETTINGS: 450,

	/** A Cappella Voice HUD - floating, non-blocking. Above the other floating
	 * panels because it is the surface of a live conversation: Escape has to end
	 * the voice session before it touches a git overlay or the thought stream.
	 * Still below real modals, which keep Escape when one is open. */
	VOICE_HUD: 230,

	/** Thought Stream introspection panel - floating, non-blocking; sits below
	 * real modals so they take Escape/focus first, above git overlays. */
	THOUGHT_STREAM: 210,
	/** Header git pill dropdown - above the modals it launches so Escape closes
	 * the menu first. */
	GIT_PILL_MENU: 220,

	/** A "..." menu in Studio's review: Escape closes it, not the review under it. */
	STUDIO_DIFF_MENU: 223,

	/** Header voice pill dropdown. Above the HUD, so Escape closes the menu the
	 * user just opened rather than ending the conversation underneath it - the
	 * one Escape in this feature that must NOT reach for the microphone. */
	VOICE_PILL_MENU: 232,
	/** Header notification center popover - same tier as the git pill menu:
	 * Escape closes the popover before anything underneath it. */
	NOTIFICATION_CENTER: 221,

	/** Files panel directory switcher (the `⋯` beside the path) - a small
	 * dropdown, so Escape closes it before anything underneath. */
	FILE_TREE_ROOT_MENU: 222,

	/** Branch switcher (fuzzy branch picker from the header git pill) - above the
	 * git viewers so it layers on top when opened while one is showing. 205, not
	 * 210: THOUGHT_STREAM already owns 210, and the uniqueness guard in
	 * modalPriorities.test.ts caps the tree at four duplicate values. */
	BRANCH_SWITCHER: 205,

	/** Streaming git command console (pull / push) - above the branch switcher,
	 * which is what launches a checkout that can spill into it. */
	GIT_COMMAND_RUNNER: 215,

	/** Crew diff-to-persona attribution popover inside GitDiffViewer (> GIT_DIFF: 200) */
	CREW_DIFF_ATTRIBUTION_POPOVER: 201,

	/** Git diff preview overlay */
	GIT_DIFF: 200,

	/** Git log viewer overlay */
	GIT_LOG: 190,

	/** Save markdown modal */
	SAVE_MARKDOWN: 160,

	/** Image save destination modal (overwrite vs save-as) - above the annotator
	 * so it layers correctly if the annotator is still settling closed. */
	IMAGE_SAVE: 168,

	/** Image annotator modal - above lightbox so Escape closes annotator first */
	IMAGE_ANNOTATOR: 165,

	/** Image lightbox overlay */
	LIGHTBOX: 150,

	/** Crew Squad Draft Picker popover in the main AI composer toolbar */
	CREW_DRAFT_POPOVER: 146,

	/** Edit-queued-item modal (below lightbox/annotator so those open on top of it
	 * and Escape closes them first while editing a queued message's images). */
	QUEUED_ITEM_EDIT: 145,

	/** Staged-images organizer (drag-to-reorder at a readable size). Below the
	 * lightbox and annotator, both of which open from inside it. */
	STAGED_IMAGES_ORGANIZER: 143,

	/** A Design Mode chip's popover in the composer (its block and note). Beside
	 * the staged-images organizer, its neighbour above the composer; nothing
	 * opens from inside it. */
	DESIGN_PICK_POPOVER: 144,

	/**
	 * Record view for one row of a tabular preview - CSV/TSV, parquet, and
	 * SQLite all open `<RecordDetailModal>` from the file preview beneath them.
	 * One constant rather than one per format: they are the same surface at the
	 * same tier, and two names at the same number is a distinction the layer
	 * stack cannot act on.
	 */
	TABLE_ROW_DETAIL: 110,

	/** The Review tray's tab dropdown (above the file preview that hosts it) */
	FILE_REVIEW_TAB_MENU: 101,

	/** File preview overlay */
	FILE_PREVIEW: 100,

	/** Slash command autocomplete */
	SLASH_AUTOCOMPLETE: 50,

	/** File tree filter input */
	FILE_TREE_FILTER: 30,
} as const;

/** Top of the reserved plugin band (exclusive). Plugin priorities are clamped
 * below this so a plugin can never outrank SSH_REMOTE (458) / Settings (450). */
const PLUGIN_PANEL_BAND_TOP = 449;

/**
 * Allocate a modal priority for the Nth open plugin panel within the reserved
 * plugin band. Later panels sit above earlier ones, but the whole band stays
 * below first-party settings-level modals. Clamped so it cannot escape the band.
 */
export function pluginPanelPriority(index: number): number {
	const base = MODAL_PRIORITIES.PLUGIN_PANEL_BASE;
	const safeIndex = Number.isFinite(index) && index > 0 ? Math.floor(index) : 0;
	return Math.min(base + safeIndex, PLUGIN_PANEL_BAND_TOP);
}

/**
 * Type for modal priority keys
 */
export type ModalPriorityKey = keyof typeof MODAL_PRIORITIES;

/**
 * Type for modal priority values
 */
export type ModalPriorityValue = (typeof MODAL_PRIORITIES)[ModalPriorityKey];
