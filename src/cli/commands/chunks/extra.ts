// Secondary desktop & utility CLI commands chunk (`dist/cli/maestro-cli-extra.cjs`).
// Keeps `maestro-cli-core.cjs` lean while remaining free of Cue, Host,
// Dataview, Pianola, and headless SDK runner dependencies.

export { accountList, accountSwitch } from '../account';
export { accountHosts, accountHostAdd, accountHostRemove, accountSignIn } from '../account-hosts';
export * as gaugeCmd from '../throughput-gauge';
export { sessionList, sessionShow } from '../session';
export { journey } from '../journey';
export { timeline, timelineShow } from '../timeline';
export { installCommand } from '../install-command';
export * as groupChatCmd from '../group-chat';
export { autoRun } from '../auto-run';
export { autoRunQueue } from '../auto-run-queue';
export { autoRunProgramme } from '../autorun-programme';
export { achievementCard } from '../achievement-card';
export * as marketplaceCmd from '../marketplace';
export * as liveCmd from '../live';
export { createAgent } from '../create-agent';
export { duplicateAgent } from '../duplicate-agent';
export { createGroup } from '../create-group';
export { removeGroup } from '../remove-group';
export { createWorktree } from '../create-worktree';
export { renameAgent } from '../rename-agent';
export { renameGroup } from '../rename-group';
export { updateGroup } from '../update-group';
export { sendTerminal } from '../send-terminal';
export { readTerminal } from '../read-terminal';
export { shellRead, shellStop } from '../shell';
export { draftsDelete, draftsEdit, draftsList, draftsAttach, draftsSend } from '../drafts';
export { createSshRemote } from '../create-ssh-remote';
export { removeSshRemote } from '../remove-ssh-remote';
export { testSshRemote } from '../test-ssh-remote';
export { sshRemoteStatus } from '../ssh-remote-status';
export { updateSshRemote } from '../update-ssh-remote';
export { cleanPlaybooks } from '../clean-playbooks';
export { removePlaybook } from '../remove-playbook';
export { showPlaybook } from '../show-playbook';
export { logs } from '../logs';
export { claudeCanary } from '../claude-canary';
export { harnessRules } from '../harness-rules';
export { rollback } from '../rollback';
export { directorNotesHistory } from '../director-notes-history';
export { directorNotesSynopsis } from '../director-notes-synopsis';
export { gistCreate } from '../gist';
export * as profilingCmd from '../profiling';
export { quickChat } from '../quick-chat';
export { maestroRun } from '../maestro-run';
export * as sqliteCmd from '../sqlite';
export * as cadenzaCmd from '../cadenza';
export * as movementCmd from '../movement';
export { supportPackage } from '../support-package';
export * as feedbackCmd from '../feedback';
export * as statsCmd from '../stats';
export * as leaderboardCmd from '../leaderboard';
export * as autoRunCtrlCmd from '../auto-run-control';
export * as steerAutoRunCmd from '../steer-auto-run';
export * as autoDriveCmd from '../auto-drive';
export * as reviewCmd from '../diff-review';
export * as promptLinkCmd from '../prompt-link';
export { recallOpen, recallRecent, recallSearch } from '../recall';
export { setBookmark } from '../bookmark';
export { clearError } from '../clear-error';
export { setTheme } from '../set-theme';
export { gloss } from '../gloss';
export * as themeCmd from '../theme';
export { encoreList, encoreSet } from '../encore';
export * as chCmd from '../computer-history';
export { mcpServe } from '../mcp';

// The acappella branch: logs clear, app stats, Group Settings and lifecycle,
// the Delegation Graph, and the context footprint audit.
export { logsClear } from '../logs';
export { appStats } from '../app-stats';
export { groupSettings } from '../group-settings';
export { updateGroupSettings } from '../update-group-settings';
export { runGroupLifecycle } from '../run-group-lifecycle';
export { delegationGraph } from '../delegation-graph';
export { agentFootprint } from '../agent-footprint';
export {
	sketchAudit,
	sketchBotDecision,
	sketchBotPolicy,
	sketchChat,
	sketchClear,
	sketchClose,
	sketchDelete,
	sketchDeleteElements,
	sketchLoad,
	sketchExport,
	sketchKick,
	sketchLink,
	sketchList,
	sketchNew,
	sketchOpen,
	sketchOwner,
	sketchRead,
	sketchRename,
	sketchRenameTab,
	sketchRequests,
	sketchResetLink,
	sketchRevokeLink,
	sketchRotate,
	sketchScreeningConsent,
	sketchShare,
	sketchStats,
	sketchUnlock,
	sketchUnshare,
	sketchUnsuspend,
} from '../sketch';
