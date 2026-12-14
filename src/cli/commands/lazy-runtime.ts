// Lazy-loaded command runtime for maestro-cli.
//
// scripts/build-cli.mjs bundles this module into the sibling CJS chunk
// `dist/cli/maestro-cli-commands.cjs`, which `src/cli/index.ts` loads on demand
// only when an actual command action runs (never for `--version`, `--help`, or
// `reference`). Keeping all command modules and shared singletons (`logger`,
// `verbosity`, `harnessRulesDir`) inside this one runtime graph avoids both
// duplicated dependencies and split-brain module state.

import type { Command } from 'commander';
import type { LiteControlAction } from '../../shared/lite-control';
import { setHarnessRulesDir } from '../../shared/harness-rules/handoff';
import { logger } from '../../main/utils/logger';
import { setVerbosity } from '../output/verbosity';
import { sendLiteCommand } from '../services/lite-client';

export { ExitCode } from '../exit-codes';
export { setVerbosity };

export { listGroups } from './list-groups';
export { listAgents } from './list-agents';
export { listPlaybooks } from './list-playbooks';
export { showPlaybook } from './show-playbook';
export { showAgent } from './show-agent';
export { cleanPlaybooks } from './clean-playbooks';
export { send } from './send';
export { dispatch } from './dispatch';
export { ask } from './ask';
export * as queueCmd from './queue';
export * as snoozeCmd from './snooze';
export { accountList, accountSwitch } from './account';
export * as windowCmd from './window';
export * as gaugeCmd from './throughput-gauge';
export * as curtainsCmd from './curtains';
export { sessionList, sessionShow } from './session';
export { journey } from './journey';
export { timeline, timelineShow } from './timeline';
export { listSessions } from './list-sessions';
export { openFile } from './open-file';
export { openVisualization } from './open-visualization';
export { imageList, imageSave } from './image';
export { openGraph } from './open-graph';
export * as browserCmd from './open-browser';
export { openModal } from './open-modal';
export { openTerminal } from './open-terminal';
export { refreshFiles } from './refresh-files';
export { filesRoot } from './files-root';
export { refreshAutoRun } from './refresh-auto-run';
export { status } from './status';
export { version } from './version';
export { installCommand } from './install-command';
export * as groupChatCmd from './group-chat';
export { doctor } from './doctor';
export { completions } from './completions';
export { autoRun } from './auto-run';
export { cueTrigger } from './cue-trigger';
export { cueList } from './cue-list';
export { cueStatus } from './cue-status';
export * as cueCtrlCmd from './cue-control';
export * as marketplaceCmd from './marketplace';
export { cueSchedule } from './cue-schedule';
export { cueModel } from './cue-model';
export * as cuePipelineCmd from './cue-pipeline';
export * as cueEngineCmd from './cue-engine';
export * as cuePolicyCmd from './cue-policy';
export * as cueSusCmd from './cue-susfactor';
export { cueSettingsGet, cueSettingsSet } from './cue-settings';
export * as cueRunCmd from './cue-run';
export * as cueBackupCmd from './cue-backup';
export { cueConfigShow, cueConfigValidate } from './cue-config';
export * as bundleCmd from './bundle';
export * as hostCmd from './host';
export * as remoteHostCmd from './remote-host';
export { lift } from './lift';
export { unlift, unliftAll } from './unlift';
export * as fedCmd from './federation';
export { createAgent } from './create-agent';
export { duplicateAgent } from './duplicate-agent';
export * as liveCmd from './live';
export { createGroup } from './create-group';
export { removeGroup } from './remove-group';
export { createWorktree } from './create-worktree';
export { removeAgent } from './remove-agent';
export { updateAgent } from './update-agent';
export { listSshRemotes } from './list-ssh-remotes';
export { listModels } from './list-models';
export { rollback } from './rollback';
export { listTerminals } from './list-terminals';
export { sendTerminal } from './send-terminal';
export { readTerminal } from './read-terminal';
export { createSshRemote } from './create-ssh-remote';
export { removeSshRemote } from './remove-ssh-remote';
export { testSshRemote } from './test-ssh-remote';
export { sshRemoteStatus } from './ssh-remote-status';
export { logs } from './logs';
export { claudeCanary } from './claude-canary';
export { harnessRules } from './harness-rules';
export { updateSshRemote } from './update-ssh-remote';
export { directorNotesHistory } from './director-notes-history';
export { directorNotesSynopsis } from './director-notes-synopsis';
export { settingsList } from './settings-list';
export { settingsGet, settingsMediaStatus } from './settings-get';
export { settingsSet } from './settings-set';
export * as displayCmd from './display-font';
export { displayHeading } from './display-heading';
export { settingsReset } from './settings-reset';
export * as settingsAgentCmd from './settings-agent';
export { promptsGet, promptsList } from './prompts-get';
export { gistCreate } from './gist';
export { notifyToast } from './notify-toast';
export { notifyFlash } from './notify-flash';
export { notificationInbox } from './notification-inbox';
export * as profilingCmd from './profiling';
export { quickChat } from './quick-chat';
export { maestroRun } from './maestro-run';
export * as dataviewCmdMod from './dataview';
export * as sqliteCmd from './sqlite';
export * as cadenzaCmd from './cadenza';
export * as movementCmd from './movement';
export { supportPackage } from './support-package';
export * as feedbackCmd from './feedback';
export * as statsCmd from './stats';
export { renameAgent } from './rename-agent';
export { renameGroup } from './rename-group';
export { updateGroup } from './update-group';
export * as autoRunCtrlCmd from './auto-run-control';
export * as steerAutoRunCmd from './steer-auto-run';
export * as reviewCmd from './diff-review';
export * as promptLinkCmd from './prompt-link';
export { recallOpen, recallSearch } from './recall';
export { removePlaybook } from './remove-playbook';
export { focusAgent, switchMode } from './agent-control';
export { interrupt } from './interrupt';
export * as tabCmd from './tab';
export { setBookmark } from './bookmark';
export { setTheme } from './set-theme';
export { gloss } from './gloss';
export * as themeCmd from './theme';
export { encoreList, encoreSet } from './encore';
export * as chCmd from './computer-history';
export { pianolaWatchScope } from './pianola-scope-watch';
export * as pianolaCmd from './pianola';
export { pianolaMemory } from './pianola-memory';
export { pianolaLearn } from './pianola-learn';
export { pianolaProfile, pianolaSetProfile } from './pianola-profile';
export * as pianolaOrchCmd from './pianola-orchestrate';
export { pianolaProgramLoop } from './pianola-program-loop';
export * as pianolaPortCmd from './pianola-portfolio';
export * as pianolaSupCmd from './pianola-supervise';
export * as pluginCmd from './plugin';
export * as agentRunCmd from './agent-run';
export { mcpServe } from './mcp';

// Local Models, System One, A Cappella, and the other verbs of the acappella branch.
export { logsClear } from './logs';
export { notifySpeak } from './notify-speak';
export { appStats } from './app-stats';
export {
	modelsEndpointsAdd,
	modelsEndpointsDetect,
	modelsEndpointsList,
	modelsEndpointsModels,
	modelsEndpointsRemove,
	modelsEndpointsTest,
	modelsEndpointsUpdate,
} from './models-endpoints';
export { modelsConfigSet, modelsConfigShow } from './models-config';
export { modelsAssign, modelsMap, modelsTasks } from './models-assign';
export {
	modelsAddHf,
	modelsCancel,
	modelsInstall,
	modelsList,
	modelsRemoveHf,
	modelsPause,
	modelsRemove,
	modelsVerify,
} from './models-manage';
export { modelsRun } from './models-run';
export { modelsRuntimesInstall, modelsRuntimesList } from './models-runtimes';
export { modelsIndex } from './models-index';
export { modelsProxyBlock, modelsProxyCache, modelsProxyStatus } from './models-proxy';
export {
	modelsTiersList,
	modelsTiersOptions,
	modelsTiersReset,
	modelsTiersSet,
	modelsTiersSuggest,
} from './models-tiers';
export {
	modelsServerKey,
	modelsServerSet,
	modelsServerStart,
	modelsServerStatus,
	modelsServerStop,
} from './models-server';
export {
	systemOneKeyClear,
	systemOneKeySet,
	systemOneLedger,
	systemOneSetAgents,
	systemOneSetBudget,
	systemOneSetEngine,
	systemOneSetFailPolicy,
	systemOneSetKeepInputs,
	systemOneSetTimeout,
	systemOneStatus,
	systemOneTest,
} from './system-one';
export { systemOneRoute } from './system-one-route';
export { modelsStatus } from './models-status';
export {
	voiceWakeAdd,
	voiceWakeClearBackground,
	voiceWakeList,
	voiceWakeRecord,
	voiceWakeRemove,
	voiceWakeStatus,
	voiceWakeStop,
	voiceWakeTrain,
	voiceWakeUndo,
} from './voice-wake';
export {
	voiceInputList,
	voiceInputSet,
	voiceLatency,
	voiceListen,
	voiceMute,
	voiceScope,
	voiceSelfTest,
	voiceSend,
	voiceSetup,
	voiceStart,
	voiceStatus,
	voiceStop,
	voiceStopReply,
	voiceUnmute,
	voiceVolume,
	voiceWait,
	voiceWakeTest,
} from './voice';
export {
	voiceCredentialsClear,
	voiceCredentialsList,
	voiceCredentialsSet,
	voiceCredentialsTest,
	voiceProvidersList,
	voiceProvidersSet,
	voiceVoicesList,
	voiceVoicesPreview,
	voiceVoicesSet,
	voiceDefaultAgentClear,
	voiceDefaultAgentSet,
	voiceDefaultAgentShow,
	voiceWakePhraseClear,
	voiceWakePhraseList,
	voiceWakePhraseSet,
} from './voice-providers';
export {
	voiceDevicesDisconnect,
	voiceDevicesDiscovery,
	voiceDevicesForget,
	voiceDevicesList,
	voiceDevicesRename,
	voiceDevicesRevoke,
	voiceDevicesRevokeAll,
	voiceDevicesTestConnection,
	voiceDevicesTurnCredentialClear,
	voiceDevicesTurnCredentialSet,
	voiceDevicesTurnCredentialStatus,
} from './voice-devices';
export { search } from './search';
export { tabSuggestCleanup } from './tab-suggest-cleanup';
export { groupSettings } from './group-settings';
export { updateGroupSettings } from './update-group-settings';
export { runGroupLifecycle } from './run-group-lifecycle';
export { delegationGraph } from './delegation-graph';
export { agentTestRunOn } from './agent-test-run-on';
export { agentFootprint } from './agent-footprint';
export { loadUserLocalModels } from '../services/local-model-settings';
export * as systemOneAskCmd from './system-one-ask';
export * as systemOneSpendCmd from './system-one-spend';
export * as systemOneGuideCmd from './system-one-guide';
export { gitCommand } from './git';

export async function runPlaybookLazy(
	playbookId: string,
	options: Record<string, unknown>
): Promise<void> {
	const { runPlaybook } = await import('./run-playbook');
	return runPlaybook(playbookId, options);
}

export async function goalRunLazy(
	agentId: string,
	goal: string,
	options: Record<string, unknown>
): Promise<void> {
	const { goalRun } = await import('./goal-run');
	return goalRun(agentId, goal, options);
}

export async function runDocLazy(docs: string[], options: Record<string, unknown>): Promise<void> {
	const { runDoc } = await import('./run-doc');
	return runDoc(docs, options as never);
}

let runtimeInitialized = false;

/**
 * Initialize process-wide CLI runtime singletons once when the lazy command
 * chunk loads.
 */
export function initCliRuntime(verbosity: { quiet?: boolean; verbose?: boolean }): void {
	if (!runtimeInitialized) {
		runtimeInitialized = true;
		// stdout carries command output (often JSON that scripts parse), so the
		// main-process logger shared with modules like the WakaTime manager must
		// keep its diagnostics on stderr. See #1698.
		logger.routeConsoleToStderr();
		// maestro-p turns this CLI spawns (src/cli/services/agent-spawner.ts)
		// answer Claude's dialogs with the harness rules pack the app stored in
		// the data directory, resolved at each spawn so `--data-dir` is honored.
		setHarnessRulesDir('default');
	}
	setVerbosity(verbosity);
}

/** Execute a Maestro Lite control action (mirrors `src/cli/commands/lite.ts`). */
export async function runLiteCommand(
	action: LiteControlAction,
	command: Command,
	payload?: () => unknown | Promise<unknown>
): Promise<void> {
	const options = command.optsWithGlobals();
	try {
		if ((action === 'remove' || action === 'trust' || action === 'close') && options.yes !== true) {
			throw new Error('This destructive Lite action requires --yes.');
		}
		const result = await sendLiteCommand(action, await payload?.(), {
			userData: typeof options.userData === 'string' ? options.userData : undefined,
			confirmed: options.yes === true,
		});
		console.log(JSON.stringify(result, null, 2));
		if (!result.success) process.exitCode = 1;
	} catch (error) {
		console.log(
			JSON.stringify(
				{ success: false, error: error instanceof Error ? error.message : String(error) },
				null,
				2
			)
		);
		process.exitCode = 1;
	}
}
