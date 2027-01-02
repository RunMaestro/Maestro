#!/usr/bin/env node
// Maestro CLI
// Command-line interface for Maestro

import { Argument, Command, InvalidArgumentError, Option } from 'commander';
import { asThinkingMode, type ThinkingMode } from '../shared/types';
import { BROWSER_VIEWPORT_PRESETS } from '../shared/browserViewport';
import { parseCliBool, parseCliPort, parseCliSeconds, isInheritValue } from './utils/parse';
import { parseCodexCyberAccessInput } from '../shared/codexCyberAccess';
import {
	DEFAULT_CHAT_SHELL_TAIL_LINES,
	DEFAULT_CHAT_SHELL_WAIT_SECONDS,
} from '../shared/chatShellCommands';
import {
	agentOpt,
	applyOptions,
	collect,
	focusOpts,
	rangeOpt,
	registerGroup,
	registerReviewCommands,
	registerSubcommands,
	SQLITE_ENABLE_EDITING_DESC,
	SQLITE_ROW_KEY_OPTS,
	sqlitePageOpts,
	withAgentOption,
	withDataDir,
	withJson,
	withRangeOption,
	type OptionMap,
	type SubcommandEntry,
	type SubcommandMap,
} from './utils/register';
import { registerCrewCommands } from './commands/crew/register';
import {
	addInlinePolicyOptions,
	allowWhileEncoreOff,
	CREATE_AGENT_TYPES,
	DEFAULT_TAIL_LINES,
	LOGS_LEVEL_HELP,
	LOGS_SOURCE_HELP,
	encoreCommand,
	readEncoreFlagsForHelp,
	registerGitCommandsLazy,
	registerLiteCommandsLazy,
	requireEncoreForOptions,
	runReference as reference,
	throughputGaugeFlagChoices,
} from './commands/entry-meta';
import type { HarnessRulesAction } from './commands/harness-rules';
import type * as SharedChunk from './commands/chunks/shared';
import type * as CoreChunk from './commands/chunks/core';
import type * as PeerChunk from './commands/chunks/peer';
import type * as ExtraChunk from './commands/chunks/extra';
import type * as CueChunk from './commands/chunks/cue';
import type * as CrewChunk from './commands/chunks/crew';
import type * as HostChunk from './commands/chunks/host';
import type * as DataviewChunk from './commands/chunks/dataview';
import type * as PianolaChunk from './commands/chunks/pianola';
import type * as RunnersChunk from './commands/chunks/runners';
import type * as ModelsChunk from './commands/chunks/models';
import { isSeasonReviewOpen, resolveEncoreFeatures } from '../shared/encoreFeatureDefaults';
import { applyCommandExamples } from './command-examples';
import { ExitCode, exitWith } from './exit-status';
import { formatStdinPipeHint } from './services/stdin';
import { registerSystemOneVerbs } from './commands/system-one-verbs';

const EXIT_INVALID_USAGE = 2;

type ChunkMap = {
	core: typeof CoreChunk;
	peer: typeof PeerChunk;
	extra: typeof ExtraChunk;
	cue: typeof CueChunk;
	crew: typeof CrewChunk;
	host: typeof HostChunk;
	dataview: typeof DataviewChunk;
	pianola: typeof PianolaChunk;
	runners: typeof RunnersChunk;
	models: typeof ModelsChunk;
};

// In the built CLI bundle, scripts/build-cli.mjs rewrites each `./commands/chunks/<name>`
// dynamic import to the external sibling CJS chunk `./maestro-cli-<name>.cjs`.
// Listing every chunk directly here also ensures `remote-install.ts` discovers
// and validates every sibling chunk referenced by `maestro-cli.js`.
const chunkLoaders: { [C in keyof ChunkMap]: () => Promise<ChunkMap[C]> } = {
	core: () => import('./commands/chunks/core'),
	peer: () => import('./commands/chunks/peer'),
	extra: () => import('./commands/chunks/extra'),
	cue: () => import('./commands/chunks/cue'),
	crew: () => import('./commands/chunks/crew'),
	host: () => import('./commands/chunks/host'),
	dataview: () => import('./commands/chunks/dataview'),
	pianola: () => import('./commands/chunks/pianola'),
	runners: () => import('./commands/chunks/runners'),
	models: () => import('./commands/chunks/models'),
};

let pendingVerbosity: { quiet?: boolean; verbose?: boolean } = {};
let sharedPromise: Promise<typeof SharedChunk> | null = null;
const chunkPromises: Partial<{ [C in keyof ChunkMap]: Promise<ChunkMap[C]> }> = {};

async function loadSharedRuntime(): Promise<typeof SharedChunk> {
	if (!sharedPromise) {
		sharedPromise = import('./commands/chunks/shared').then((mod) => {
			mod.initCliRuntime(pendingVerbosity);
			return mod;
		});
	}
	const mod = await sharedPromise;
	mod.setVerbosity(pendingVerbosity);
	return mod;
}

async function loadChunk<C extends keyof ChunkMap>(chunk: C): Promise<ChunkMap[C]> {
	await loadSharedRuntime();
	let pending = chunkPromises[chunk] as Promise<ChunkMap[C]> | undefined;
	if (!pending) {
		pending = chunkLoaders[chunk]();
		chunkPromises[chunk] = pending as never;
	}
	return pending;
}

type AnyFn = (...args: never[]) => unknown;

function lazyFn<C extends keyof ChunkMap, K extends keyof ChunkMap[C]>(
	chunk: C,
	key: K
): ChunkMap[C][K] extends AnyFn
	? (...args: Parameters<ChunkMap[C][K]>) => Promise<Awaited<ReturnType<ChunkMap[C][K]>>>
	: never {
	return (async (...args: unknown[]) => {
		const mod = await loadChunk(chunk);
		return (mod[key] as (...a: unknown[]) => unknown)(...args);
	}) as never;
}

function lazyNs<C extends keyof ChunkMap, K extends keyof ChunkMap[C]>(
	chunk: C,
	key: K
): ChunkMap[C][K] {
	return new Proxy({} as Record<string, (...a: unknown[]) => unknown>, {
		get(_target, prop: string) {
			return async (...args: unknown[]) => {
				const mod = await loadChunk(chunk);
				const ns = mod[key] as Record<string, (...a: unknown[]) => unknown>;
				return ns[prop](...args);
			};
		},
	}) as ChunkMap[C][K];
}

const listGroups = lazyFn('core', 'listGroups');
const shellRead = lazyFn('extra', 'shellRead');
const shellStop = lazyFn('extra', 'shellStop');
const draftsList = lazyFn('extra', 'draftsList');
const draftsEdit = lazyFn('extra', 'draftsEdit');
const draftsAttach = lazyFn('extra', 'draftsAttach');
const draftsSend = lazyFn('extra', 'draftsSend');
const draftsDelete = lazyFn('extra', 'draftsDelete');
const listAgents = lazyFn('core', 'listAgents');
const listPlaybooks = lazyFn('core', 'listPlaybooks');
const showPlaybook = lazyFn('extra', 'showPlaybook');
const showAgent = lazyFn('peer', 'showAgent');
const cleanPlaybooks = lazyFn('extra', 'cleanPlaybooks');
const send = lazyFn('runners', 'send');
const dispatch = lazyFn('peer', 'dispatch');
const ask = lazyFn('peer', 'ask');
const queueCmd = lazyNs('peer', 'queueCmd');
const snoozeCmd = lazyNs('core', 'snoozeCmd');
const accountList = lazyFn('extra', 'accountList');
const accountSwitch = lazyFn('extra', 'accountSwitch');
const accountHosts = lazyFn('extra', 'accountHosts');
const accountHostAdd = lazyFn('extra', 'accountHostAdd');
const accountHostRemove = lazyFn('extra', 'accountHostRemove');
const accountSignIn = lazyFn('extra', 'accountSignIn');
const windowCmd = lazyNs('core', 'windowCmd');
const gaugeCmd = lazyNs('extra', 'gaugeCmd');
const curtainsCmd = lazyNs('core', 'curtainsCmd');
const sketchAudit = lazyFn('extra', 'sketchAudit');
const sketchBotDecision = lazyFn('extra', 'sketchBotDecision');
const sketchBotPolicy = lazyFn('extra', 'sketchBotPolicy');
const sketchChat = lazyFn('extra', 'sketchChat');
const sketchClear = lazyFn('extra', 'sketchClear');
const sketchClose = lazyFn('extra', 'sketchClose');
const sketchDelete = lazyFn('extra', 'sketchDelete');
const sketchDeleteElements = lazyFn('extra', 'sketchDeleteElements');
const sketchLoad = lazyFn('extra', 'sketchLoad');
const sketchExport = lazyFn('extra', 'sketchExport');
const sketchKick = lazyFn('extra', 'sketchKick');
const sketchLink = lazyFn('extra', 'sketchLink');
const sketchList = lazyFn('extra', 'sketchList');
const sketchNew = lazyFn('extra', 'sketchNew');
const sketchOpen = lazyFn('extra', 'sketchOpen');
const sketchOwner = lazyFn('extra', 'sketchOwner');
const sketchRead = lazyFn('extra', 'sketchRead');
const sketchRename = lazyFn('extra', 'sketchRename');
const sketchRenameTab = lazyFn('extra', 'sketchRenameTab');
const sketchRequests = lazyFn('extra', 'sketchRequests');
const sketchResetLink = lazyFn('extra', 'sketchResetLink');
const sketchRevokeLink = lazyFn('extra', 'sketchRevokeLink');
const sketchRotate = lazyFn('extra', 'sketchRotate');
const sketchScreeningConsent = lazyFn('extra', 'sketchScreeningConsent');
const sketchShare = lazyFn('extra', 'sketchShare');
const sketchStats = lazyFn('extra', 'sketchStats');
const sketchUnlock = lazyFn('extra', 'sketchUnlock');
const sketchUnshare = lazyFn('extra', 'sketchUnshare');
const sketchUnsuspend = lazyFn('extra', 'sketchUnsuspend');
const navCmd = lazyNs('core', 'navCmd');
const modalCmd = lazyNs('core', 'modalCmd');
const sessionList = lazyFn('extra', 'sessionList');
const sessionShow = lazyFn('extra', 'sessionShow');
const journey = lazyFn('extra', 'journey');
const timeline = lazyFn('extra', 'timeline');
const timelineShow = lazyFn('extra', 'timelineShow');
const listSessions = lazyFn('core', 'listSessions');
const openFile = lazyFn('core', 'openFile');
const openVisualization = lazyFn('core', 'openVisualization');
const imageList = lazyFn('core', 'imageList');
const imageSave = lazyFn('core', 'imageSave');
const openGraph = lazyFn('core', 'openGraph');
const browserCmd = lazyNs('core', 'browserCmd');
const openModal = lazyFn('core', 'openModal');
const openTerminal = lazyFn('core', 'openTerminal');
const refreshFiles = lazyFn('core', 'refreshFiles');
const filesRoot = lazyFn('core', 'filesRoot');
const refreshAutoRun = lazyFn('core', 'refreshAutoRun');
const status = lazyFn('core', 'status');
const version = lazyFn('core', 'version');
const installCommand = lazyFn('extra', 'installCommand');
const groupChatCmd = lazyNs('extra', 'groupChatCmd');
const doctor = lazyFn('core', 'doctor');
const completions = lazyFn('core', 'completions');
const autoRun = lazyFn('extra', 'autoRun');
const autoRunQueue = lazyFn('extra', 'autoRunQueue');
const cueTrigger = lazyFn('cue', 'cueTrigger');
const cueList = lazyFn('cue', 'cueList');
const cueStatus = lazyFn('cue', 'cueStatus');
const cueFleet = lazyFn('cue', 'cueFleet');
const cueCtrlCmd = lazyNs('cue', 'cueCtrlCmd');
const cueSuspendCmd = lazyNs('cue', 'cueSuspendCmd');
const marketplaceCmd = lazyNs('extra', 'marketplaceCmd');
const cueSchedule = lazyFn('cue', 'cueSchedule');
const cueModel = lazyFn('cue', 'cueModel');
const cuePipelineCmd = lazyNs('cue', 'cuePipelineCmd');
const cueEngineCmd = lazyNs('cue', 'cueEngineCmd');
const cuePolicyCmd = lazyNs('cue', 'cuePolicyCmd');
const cueQuarantineCmd = lazyNs('cue', 'cueQuarantineCmd');
const cueSettingsGet = lazyFn('cue', 'cueSettingsGet');
const cueSettingsSet = lazyFn('cue', 'cueSettingsSet');
const cueRunCmd = lazyNs('cue', 'cueRunCmd');
const cueBackupCmd = lazyNs('cue', 'cueBackupCmd');
const cueConfigShow = lazyFn('cue', 'cueConfigShow');
const cueConfigValidate = lazyFn('cue', 'cueConfigValidate');
const bundleCmd = lazyNs('host', 'bundleCmd');
const hostCmd = lazyNs('host', 'hostCmd');
const remoteHostCmd = lazyNs('host', 'remoteHostCmd');
const lift = lazyFn('host', 'lift');
const unlift = lazyFn('host', 'unlift');
const unliftAll = lazyFn('host', 'unliftAll');
const fedCmd = lazyNs('host', 'fedCmd');
const createAgent = lazyFn('extra', 'createAgent');
const duplicateAgent = lazyFn('extra', 'duplicateAgent');
const liveCmd = lazyNs('extra', 'liveCmd');
const createGroup = lazyFn('extra', 'createGroup');
const removeGroup = lazyFn('extra', 'removeGroup');
const createWorktree = lazyFn('extra', 'createWorktree');
const removeAgent = lazyFn('peer', 'removeAgent');
const updateAgent = lazyFn('peer', 'updateAgent');
const listSshRemotes = lazyFn('core', 'listSshRemotes');
const listModels = lazyFn('core', 'listModels');
const listProviders = lazyFn('core', 'listProviders');
const rollback = lazyFn('extra', 'rollback');
const listTerminals = lazyFn('core', 'listTerminals');
const sendTerminal = lazyFn('extra', 'sendTerminal');
const readTerminal = lazyFn('extra', 'readTerminal');
const createSshRemote = lazyFn('extra', 'createSshRemote');
const removeSshRemote = lazyFn('extra', 'removeSshRemote');
const testSshRemote = lazyFn('extra', 'testSshRemote');
const sshRemoteStatus = lazyFn('extra', 'sshRemoteStatus');
const logs = lazyFn('extra', 'logs');
const claudeCanary = lazyFn('extra', 'claudeCanary');
const harnessRules = lazyFn('extra', 'harnessRules');
const updateSshRemote = lazyFn('extra', 'updateSshRemote');
const directorNotesHistory = lazyFn('extra', 'directorNotesHistory');
const directorNotesSynopsis = lazyFn('extra', 'directorNotesSynopsis');
const settingsList = lazyFn('core', 'settingsList');
const settingsGet = lazyFn('core', 'settingsGet');
const settingsMediaStatus = lazyFn('core', 'settingsMediaStatus');
const settingsSet = lazyFn('core', 'settingsSet');
const displayCmd = lazyNs('core', 'displayCmd');
const displayHeading = lazyFn('core', 'displayHeading');
const settingsReset = lazyFn('core', 'settingsReset');
const settingsAgentCmd = lazyNs('core', 'settingsAgentCmd');
const promptsGet = lazyFn('core', 'promptsGet');
const promptsList = lazyFn('core', 'promptsList');
const gistCreate = lazyFn('extra', 'gistCreate');
const notifyToast = lazyFn('core', 'notifyToast');
const notifyFlash = lazyFn('core', 'notifyFlash');
const notificationInbox = lazyFn('core', 'notificationInbox');
const profilingCmd = lazyNs('extra', 'profilingCmd');
const quickChat = lazyFn('extra', 'quickChat');
const maestroRun = lazyFn('extra', 'maestroRun');
const dataviewCmdMod = lazyNs('dataview', 'dataviewCmdMod');
const sqliteCmd = lazyNs('extra', 'sqliteCmd');
const cadenzaCmd = lazyNs('extra', 'cadenzaCmd');
const movementCmd = lazyNs('extra', 'movementCmd');
const supportPackage = lazyFn('extra', 'supportPackage');
const feedbackCmd = lazyNs('extra', 'feedbackCmd');
const statsCmd = lazyNs('extra', 'statsCmd');
const leaderboardCmd = lazyNs('extra', 'leaderboardCmd');
const renameAgent = lazyFn('extra', 'renameAgent');
const renameGroup = lazyFn('extra', 'renameGroup');
const updateGroup = lazyFn('extra', 'updateGroup');
const autoRunCtrlCmd = lazyNs('extra', 'autoRunCtrlCmd');
const steerAutoRunCmd = lazyNs('extra', 'steerAutoRunCmd');
const autoDriveCmd = lazyNs('extra', 'autoDriveCmd');
const autoRunProgramme = lazyFn('extra', 'autoRunProgramme');
const achievementCard = lazyFn('extra', 'achievementCard');
const reviewCmd = lazyNs('extra', 'reviewCmd');
const promptLinkCmd = lazyNs('extra', 'promptLinkCmd');
const recallOpen = lazyFn('extra', 'recallOpen');
const recallRecent = lazyFn('extra', 'recallRecent');
const recallSearch = lazyFn('extra', 'recallSearch');
const removePlaybook = lazyFn('extra', 'removePlaybook');
const focusAgent = lazyFn('core', 'focusAgent');
const switchMode = lazyFn('core', 'switchMode');
const interrupt = lazyFn('peer', 'interrupt');
const tabCmd = lazyNs('peer', 'tabCmd');
const setBookmark = lazyFn('extra', 'setBookmark');
const clearError = lazyFn('extra', 'clearError');
const setTheme = lazyFn('extra', 'setTheme');
const gloss = lazyFn('extra', 'gloss');
const themeCmd = lazyNs('extra', 'themeCmd');
const encoreList = lazyFn('extra', 'encoreList');
const encoreSet = lazyFn('extra', 'encoreSet');
const chCmd = lazyNs('extra', 'chCmd');
const pianolaWatchScope = lazyFn('pianola', 'pianolaWatchScope');
const pianolaCmd = lazyNs('pianola', 'pianolaCmd');
const pianolaMemory = lazyFn('pianola', 'pianolaMemory');
const pianolaLearn = lazyFn('pianola', 'pianolaLearn');
const pianolaProfile = lazyFn('pianola', 'pianolaProfile');
const pianolaSetProfile = lazyFn('pianola', 'pianolaSetProfile');
const pianolaOrchCmd = lazyNs('pianola', 'pianolaOrchCmd');
const pianolaProgramLoop = lazyFn('pianola', 'pianolaProgramLoop');
const pianolaPortCmd = lazyNs('pianola', 'pianolaPortCmd');
const pianolaSupCmd = lazyNs('pianola', 'pianolaSupCmd');
const pianolaManageCmd = lazyNs('pianola', 'pianolaManageCmd');
const pluginCmd = lazyNs('host', 'pluginCmd');
const agentRunCmd = lazyNs('pianola', 'agentRunCmd');
const mcpServe = lazyFn('extra', 'mcpServe');
const runLiteCommand = lazyFn('core', 'runLiteCommand');
const gitCommand = lazyFn('core', 'gitCommand');
const runPlaybookLazy = lazyFn('runners', 'runPlaybookLazy');
const goalRunLazy = lazyFn('runners', 'goalRunLazy');
const goalVerifyLazy = lazyFn('runners', 'goalVerifyLazy');
const runDocLazy = lazyFn('runners', 'runDocLazy');

// The acappella branch's verbs: Local Models, System One and A Cappella in the
// `models` chunk, the rest in `extra`.
const logsClear = lazyFn('extra', 'logsClear');
const notifySpeak = lazyFn('models', 'notifySpeak');
const appStats = lazyFn('extra', 'appStats');
const modelsEndpointsAdd = lazyFn('models', 'modelsEndpointsAdd');
const modelsEndpointsDetect = lazyFn('models', 'modelsEndpointsDetect');
const modelsEndpointsList = lazyFn('models', 'modelsEndpointsList');
const modelsEndpointsModels = lazyFn('models', 'modelsEndpointsModels');
const modelsEndpointsRemove = lazyFn('models', 'modelsEndpointsRemove');
const modelsEndpointsTest = lazyFn('models', 'modelsEndpointsTest');
const modelsEndpointsUpdate = lazyFn('models', 'modelsEndpointsUpdate');
const modelsConfigSet = lazyFn('models', 'modelsConfigSet');
const modelsConfigShow = lazyFn('models', 'modelsConfigShow');
const modelsAssign = lazyFn('models', 'modelsAssign');
const modelsMap = lazyFn('models', 'modelsMap');
const modelsRefusalList = lazyFn('models', 'modelsRefusalList');
const modelsRefusalAdd = lazyFn('models', 'modelsRefusalAdd');
const modelsRefusalRemove = lazyFn('models', 'modelsRefusalRemove');
const modelsRefusalMove = lazyFn('models', 'modelsRefusalMove');
const modelsTasks = lazyFn('models', 'modelsTasks');
const modelsAddHf = lazyFn('models', 'modelsAddHf');
const modelsCancel = lazyFn('models', 'modelsCancel');
const modelsInstall = lazyFn('models', 'modelsInstall');
const modelsList = lazyFn('models', 'modelsList');
const modelsRemoveHf = lazyFn('models', 'modelsRemoveHf');
const modelsPause = lazyFn('models', 'modelsPause');
const modelsRemove = lazyFn('models', 'modelsRemove');
const modelsVerify = lazyFn('models', 'modelsVerify');
const modelsRun = lazyFn('models', 'modelsRun');
const modelsScreen = lazyFn('models', 'modelsScreen');
const modelsRuntimesInstall = lazyFn('models', 'modelsRuntimesInstall');
const modelsRuntimesList = lazyFn('models', 'modelsRuntimesList');
const modelsIndex = lazyFn('models', 'modelsIndex');
const modelsIndexStorage = lazyFn('models', 'modelsIndexStorage');
const modelsIndexBrowse = lazyFn('models', 'modelsIndexBrowse');
const modelsIndexClear = lazyFn('models', 'modelsIndexClear');
const modelsProxyBlock = lazyFn('models', 'modelsProxyBlock');
const modelsProxyCache = lazyFn('models', 'modelsProxyCache');
const modelsProxyStatus = lazyFn('models', 'modelsProxyStatus');
const modelsTiersList = lazyFn('models', 'modelsTiersList');
const modelsTiersOptions = lazyFn('models', 'modelsTiersOptions');
const modelsTiersReset = lazyFn('models', 'modelsTiersReset');
const modelsTiersSet = lazyFn('models', 'modelsTiersSet');
const modelsTiersSuggest = lazyFn('models', 'modelsTiersSuggest');
const modelsPoolAdd = lazyFn('models', 'modelsPoolAdd');
const modelsPoolRemove = lazyFn('models', 'modelsPoolRemove');
const modelsPoolSet = lazyFn('models', 'modelsPoolSet');
const modelsPoolStatus = lazyFn('models', 'modelsPoolStatus');
const modelsServerKey = lazyFn('models', 'modelsServerKey');
const modelsServerSet = lazyFn('models', 'modelsServerSet');
const modelsServerStart = lazyFn('models', 'modelsServerStart');
const modelsServerStatus = lazyFn('models', 'modelsServerStatus');
const modelsServerStop = lazyFn('models', 'modelsServerStop');
const systemOneKeyClear = lazyFn('models', 'systemOneKeyClear');
const systemOneKeySet = lazyFn('models', 'systemOneKeySet');
const systemOneLedger = lazyFn('models', 'systemOneLedger');
const systemOneSetAgents = lazyFn('models', 'systemOneSetAgents');
const systemOneSetBudget = lazyFn('models', 'systemOneSetBudget');
const systemOneSetEngine = lazyFn('models', 'systemOneSetEngine');
const systemOneSetFailPolicy = lazyFn('models', 'systemOneSetFailPolicy');
const systemOneSetKeepInputs = lazyFn('models', 'systemOneSetKeepInputs');
const systemOneSetTimeout = lazyFn('models', 'systemOneSetTimeout');
const systemOneStatus = lazyFn('models', 'systemOneStatus');
const systemOneTest = lazyFn('models', 'systemOneTest');
const systemOneRoute = lazyFn('models', 'systemOneRoute');
const modelsStatus = lazyFn('models', 'modelsStatus');
const voiceWakeAdd = lazyFn('models', 'voiceWakeAdd');
const voiceWakeClearBackground = lazyFn('models', 'voiceWakeClearBackground');
const voiceWakeList = lazyFn('models', 'voiceWakeList');
const voiceWakeRecord = lazyFn('models', 'voiceWakeRecord');
const voiceWakeRemove = lazyFn('models', 'voiceWakeRemove');
const voiceWakeStatus = lazyFn('models', 'voiceWakeStatus');
const voiceWakeStop = lazyFn('models', 'voiceWakeStop');
const voiceWakeTrain = lazyFn('models', 'voiceWakeTrain');
const voiceWakeUndo = lazyFn('models', 'voiceWakeUndo');
const voiceInputList = lazyFn('models', 'voiceInputList');
const voiceInputSet = lazyFn('models', 'voiceInputSet');
const voiceLatency = lazyFn('models', 'voiceLatency');
const voiceListen = lazyFn('models', 'voiceListen');
const voiceListenMode = lazyFn('models', 'voiceListenMode');
const voiceForceSend = lazyFn('models', 'voiceForceSend');
const voiceDictate = lazyFn('models', 'voiceDictate');
const voiceMute = lazyFn('models', 'voiceMute');
const voiceScope = lazyFn('models', 'voiceScope');
const voiceSay = lazyFn('models', 'voiceSay');
const voiceSelfTest = lazyFn('models', 'voiceSelfTest');
const voiceSend = lazyFn('models', 'voiceSend');
const voiceSetup = lazyFn('models', 'voiceSetup');
const voiceStart = lazyFn('models', 'voiceStart');
const voiceStatus = lazyFn('models', 'voiceStatus');
const voiceStop = lazyFn('models', 'voiceStop');
const voiceStopReply = lazyFn('models', 'voiceStopReply');
const voiceUnmute = lazyFn('models', 'voiceUnmute');
const voiceVolume = lazyFn('models', 'voiceVolume');
const voiceWait = lazyFn('models', 'voiceWait');
const voiceWakeTest = lazyFn('models', 'voiceWakeTest');
const voiceCredentialsClear = lazyFn('models', 'voiceCredentialsClear');
const voiceCredentialsList = lazyFn('models', 'voiceCredentialsList');
const voiceCredentialsSet = lazyFn('models', 'voiceCredentialsSet');
const voiceCredentialsTest = lazyFn('models', 'voiceCredentialsTest');
const voiceProvidersList = lazyFn('models', 'voiceProvidersList');
const voiceProvidersSet = lazyFn('models', 'voiceProvidersSet');
const voiceVoicesList = lazyFn('models', 'voiceVoicesList');
const voiceVoicesStudio = lazyFn('models', 'voiceVoicesStudio');
const voiceVoicesPreview = lazyFn('models', 'voiceVoicesPreview');
const voiceVoicesSet = lazyFn('models', 'voiceVoicesSet');
const voiceDefaultAgentClear = lazyFn('models', 'voiceDefaultAgentClear');
const voiceDefaultAgentSet = lazyFn('models', 'voiceDefaultAgentSet');
const voiceDefaultAgentShow = lazyFn('models', 'voiceDefaultAgentShow');
const voiceWakePhraseClear = lazyFn('models', 'voiceWakePhraseClear');
const voiceWakePhraseList = lazyFn('models', 'voiceWakePhraseList');
const voiceWakePhraseSet = lazyFn('models', 'voiceWakePhraseSet');
const voiceDevicesDisconnect = lazyFn('models', 'voiceDevicesDisconnect');
const voiceDevicesDiscovery = lazyFn('models', 'voiceDevicesDiscovery');
const voiceDevicesForget = lazyFn('models', 'voiceDevicesForget');
const voiceDevicesList = lazyFn('models', 'voiceDevicesList');
const voiceDevicesRename = lazyFn('models', 'voiceDevicesRename');
const voiceDevicesRevoke = lazyFn('models', 'voiceDevicesRevoke');
const voiceDevicesRevokeAll = lazyFn('models', 'voiceDevicesRevokeAll');
const voiceDevicesTestConnection = lazyFn('models', 'voiceDevicesTestConnection');
const voiceDevicesTurnCredentialClear = lazyFn('models', 'voiceDevicesTurnCredentialClear');
const voiceDevicesTurnCredentialSet = lazyFn('models', 'voiceDevicesTurnCredentialSet');
const voiceDevicesTurnCredentialStatus = lazyFn('models', 'voiceDevicesTurnCredentialStatus');
const search = lazyFn('models', 'search');
const tabSuggestCleanup = lazyFn('models', 'tabSuggestCleanup');
const groupSettings = lazyFn('extra', 'groupSettings');
const updateGroupSettings = lazyFn('extra', 'updateGroupSettings');
const runGroupLifecycle = lazyFn('extra', 'runGroupLifecycle');
const delegationGraph = lazyFn('extra', 'delegationGraph');
const agentTestRunOn = lazyFn('models', 'agentTestRunOn');
const agentFootprint = lazyFn('extra', 'agentFootprint');
const loadUserLocalModels = lazyFn('models', 'loadUserLocalModels');
const systemOneAskCmd = lazyNs('models', 'systemOneAskCmd');
const systemOneSpendCmd = lazyNs('models', 'systemOneSpendCmd');
const systemOneGuideCmd = lazyNs('models', 'systemOneGuideCmd');
// Injected at build time by scripts/build-cli.mjs via esbuild `define`.
// The typeof guard keeps non-esbuild execution paths (ts-node, plain tsc output) from
// throwing a ReferenceError; in those paths the constant is never substituted.
declare const __MAESTRO_CLI_VERSION__: string;
const cliVersion: string =
	typeof __MAESTRO_CLI_VERSION__ !== 'undefined' ? __MAESTRO_CLI_VERSION__ : '0.0.0-dev';

const program = new Command();

function needsEncoreFlagsForHelp(argv: readonly string[]): boolean {
	const args = argv.slice(2);
	if (args.length === 0) return true;
	if (args.some((arg) => arg === '-h' || arg === '--help')) return true;
	if (args.some((arg) => arg === '-V' || arg === '--version')) return false;
	let sawPositional = false;
	for (const arg of args) {
		if (arg === 'help' || arg === 'reference' || arg === 'completions') {
			return true;
		}
		if (!arg.startsWith('-')) {
			sawPositional = true;
		}
	}
	return !sawPositional;
}

// A switched-off Encore Feature's verbs are registered hidden (absent from
// --help, `reference` and `completions`) and refuse to run; see encoreCommand.
// Only read maestro-settings.json during command registration when help,
// reference, or completions is requested; gated commands still check live
// settings fresh in their preAction hooks.
const encoreFlags = needsEncoreFlagsForHelp(process.argv)
	? readEncoreFlagsForHelp()
	: resolveEncoreFeatures(undefined);

program.name('maestro-cli').description('Command-line interface for Maestro').version(cliVersion);

// Global verbosity flags. `--verbose` has no short alias on purpose: several
// subcommands already use `-v` for their own verbose option, and a global `-v`
// would shadow them. The preAction hook below copies the parsed values into the
// shared verbosity module before any command action runs.
program
	.option('-q, --quiet', 'Suppress incidental success output (errors still print)')
	.option('--verbose', 'Print extra detail where available');

registerLiteCommandsLazy(program, runLiteCommand);
registerGitCommandsLazy(program, gitCommand);

program.hook('preAction', (thisCommand) => {
	const opts = thisCommand.opts();
	pendingVerbosity = { quiet: Boolean(opts.quiet), verbose: Boolean(opts.verbose) };
});
// AgentRun and campaign commands - neutral ledger/read-model spine for external
// agent work. Pianola remains the authoritative orchestrator; these commands
// record and inspect runs/campaigns without replacing `pianola plan`.
registerGroup(
	program,
	'agent-run',
	'Record and inspect agent runs',
	{
		record: [
			'Record or update an agent run from a JSON file',
			{ '!--file <json>': 'Agent run JSON file' },
			agentRunCmd.agentRunRecord,
		],
		'append-event <run-id>': [
			'Append an event to an agent run',
			{
				'!--type <type>': 'Event type',
				'--status <status>': 'Update the run status with this event',
				'--message <text>': 'Human-readable event message',
			},
			(runId, options) => agentRunCmd.agentRunAppendEvent(runId, options),
		],
		list: [
			'List recent agent runs',
			{
				'--status <status>': 'Filter by run status',
				'--campaign <id>': 'Filter by campaign id',
				'--limit <n>': 'Maximum number of runs to show',
			},
			agentRunCmd.agentRunList,
		],
		'show <run-id>': [
			'Show an agent run and its events',
			(runId, options) => agentRunCmd.agentRunShow(runId, options),
		],
	},
	{ json: true }
);

registerGroup(
	program,
	'campaign',
	'Record and inspect agent campaigns',
	{
		record: [
			'Record or update a campaign from a JSON file',
			{ '!--file <json>': 'Campaign JSON file' },
			agentRunCmd.campaignRecord,
		],
		list: [
			'List campaigns',
			{
				'--status <status>': 'Filter by campaign status',
				'--limit <n>': 'Maximum number of campaigns to show',
			},
			agentRunCmd.campaignList,
		],
		'show <id>': [
			'Show a campaign',
			(campaignId, options) => agentRunCmd.campaignShow(campaignId, options),
		],
	},
	{ json: true }
);

// List commands. `--json` help names the shape printed: JSON_DESC for one
// document, JSONL_DESC for one value per line (command-tree.test.ts pins which).
const JSON_DESC = 'Output as JSON (for scripting)';
const JSONL_DESC = 'Output as JSON lines (for scripting)';
registerGroup(
	program,
	'list',
	'List resources',
	{
		groups: ['List all session groups', undefined, listGroups, { json: JSON_DESC }],
		agents: [
			"List all agents, with each one's group and what it is for",
			{
				'-g, --group <id>': 'Filter by group ID',
				'-d, --descriptions': "Print each agent's peer description under it (JSON always has it)",
				'--visible-only': 'Leave out agents in hidden groups',
				'--hidden-only': 'Only agents in a hidden group',
				'--reachable':
					'Only the agents the caller may reach right now, with the access (Consult / Delegate)',
				'--from <agent>':
					"The caller for --reachable (default: this shell's agent, MAESTRO_CALLER_AGENT_ID)",
				'--peer <name>': "List the agents on one Federation peer (an SSH remote's name)",
				'--all-peers':
					'List local agents, then the agents on every SSH remote that runs a Federation host',
			},
			listAgents,
			{ json: JSON_DESC },
		],
		playbooks: [
			'List playbooks (optionally filter by agent)',
			{ '-a, --agent <id>': 'Agent ID (shows all if not specified)' },
			listPlaybooks,
			{ json: JSON_DESC },
		],
		'sessions <agent-id>': [
			'List agent sessions (most recent first)',
			{
				'-l, --limit <count>': 'Maximum number of sessions to show (default: 25)',
				'-k, --skip <count>': 'Number of sessions to skip for pagination (default: 0)',
				'-s, --search <keyword>': 'Filter sessions by keyword in name or first message',
			},
			listSessions,
		],
		'ssh-remotes': [
			'List all configured SSH remotes',
			undefined,
			listSshRemotes,
			{ json: JSONL_DESC },
		],
		'models <provider>': [
			'List the models a provider offers (e.g. opencode, claude-code), as the model pickers see them',
			{
				'--refresh': 'Re-run discovery past the cache and update every open model picker',
				'--ssh-remote <id>': 'Discover on this SSH remote instead of this machine',
			},
			listModels,
		],
		'providers [provider]': [
			'List the provider CLIs Maestro detects (e.g. claude-code, codex), as New Agent lists them',
			{
				'--recheck':
					'Detect again past the cache, like the refresh beside a provider in New Agent (finds a CLI installed after Maestro started, and says why a named one is still missing)',
				'--ssh-remote <id-or-name>':
					'Detect on this SSH remote (ID or name) instead of this machine',
			},
			listProviders,
		],
		terminals: [
			'List open terminal tabs in the desktop app (all agents unless --agent is given)',
			{ '-a, --agent <id>': 'Only list terminals belonging to this agent' },
			listTerminals,
		],
	},
	{ json: true }
);

// Show command
registerGroup(
	program,
	'show',
	'Show details of a resource',
	{
		'agent <id>': [
			'Show agent details: settings, the environment it is spawned with, peers, history and usage stats',
			{ '--show-secrets': 'Print secret environment values in full instead of masked' },
			showAgent,
		],
		'playbook <id>': ['Show detailed information about a playbook', showPlaybook],
	},
	{ json: true }
);

/** Shared per-run model/effort override flags for headless & Auto Run runners. */
const RUN_MODEL_OPTS: OptionMap = {
	'--model <model>': "Model to use for this run only, overriding the agent's configured default",
	'--effort <effort>':
		"Reasoning effort for this run only, overriding the agent's configured default",
};
const IGNORE_HINTS_OPT: OptionMap = {
	'--ignore-model-hints':
		'Ignore MAESTRO:MODEL markers in the documents and run every task at --model/--effort (or the agent default)',
};
const BATCH_RUN_OPTS: OptionMap = {
	'--dry-run': 'Show what would be executed without running',
	'--no-history': 'Do not write history entries',
	'--json': JSONL_DESC,
	'--debug': 'Show detailed debug output for troubleshooting',
	'--verbose': 'Show full prompt sent to agent on each iteration',
	'--no-synopsis': 'Skip synopsis generation after each task (reduces overhead)',
	'--wait': 'Wait for agent to become available if busy',
	...RUN_MODEL_OPTS,
	...IGNORE_HINTS_OPT,
};

// Headless runner commands (lazy-loaded to keep CLI startup lean)
registerSubcommands(program, {
	'playbook <playbook-id>': [
		'Run a playbook',
		BATCH_RUN_OPTS,
		(playbookId: string, options: Record<string, unknown>) => runPlaybookLazy(playbookId, options),
	],
	'goal-run <agent-id> <goal>': [
		'Launch a Goal-Driven Auto Run: pursue a free-text goal until done',
		{
			'--exit-criteria <text>':
				'What "done" looks like and when to declare a deadlock (guides the agent; not enforced)',
			'--verify <command>':
				'Command Maestro runs when the agent says it is done; only exit code 0 completes the run',
			'--max-iterations <n>': 'Cap iterations (default: infinite)',
			'--persist <window>':
				'Keep the run going whatever the agent reports: 6h, 12h, 18h, or 1d-7d (no iteration cap). With --verify, each claim is still checked and the last one decides how the run ends',
			'--no-history': 'Do not write history entries',
			'--json': JSONL_DESC,
			'--verbose': 'Show full prompt sent to agent on each iteration',
			'--visible': 'Run inside the Maestro desktop app (visible Auto Run) instead of headlessly',
			'--wait': 'With --visible, wait for the agent to become available if busy',
			...RUN_MODEL_OPTS,
			'--model-source <target>':
				'Where this run\'s model runs, overriding the agent\'s model source: <source id>:<model>, or "provider"',
			'--model-source-context <tokens>': 'Context size for the model named by --model-source',
		},
		(agentId: string, goal: string, options: Record<string, unknown>) =>
			goalRunLazy(agentId, goal, options),
		{
			configure: (cmd) =>
				cmd.addHelpText(
					'after',
					`
Exit codes:
  With --verify:     0 only when the run completed and the check passed. 1 for every
                     other ending: verification failed, deadlock, stalled, iteration
                     limit, safety limit, or a --persist window that closed without a
                     passing last check (persisted).
  Without --verify:  0 however the run ended. Read exitReason in the --json output.
  With --visible:    0 when the run started in the app. It does not report how the
                     run ended, with or without --verify. 3 when Maestro is not
                     running.
  Any run:           1 when the run could not start or broke off with an error,
                     130 when stopped with Ctrl+C.`
				),
		},
	],
	// Try a goal run's --verify command first
	'goal-verify <agent-id> <command>': [
		"Test a goal run's --verify command in the agent's directory, on its own host",
		{ '--json': 'Output as a JSON line (for scripting)' },
		(agentId: string, command: string, options: Record<string, unknown>) =>
			goalVerifyLazy(agentId, command, options),
	],
	'run-doc <docs...>': [
		'Run one or more Auto Run documents headlessly (no saved playbook required)',
		{
			'!-a, --agent <id>':
				'Target agent by ID or name (use "maestro-cli list agents" to find agents)',
			'-p, --prompt <text>': 'Custom prompt for the run (defaults to the Auto Run prompt)',
			'--loop': 'Enable looping',
			'--max-loops <n>': 'Maximum loop count (implies --loop)',
			'--reset-on-completion': 'Enable reset-on-completion for all documents',
			...BATCH_RUN_OPTS,
		},
		(docs: string[], options: Record<string, unknown>) => runDocLazy(docs, options),
	],
});

// Clean command
registerGroup(
	program,
	'clean',
	'Clean up orphaned resources',
	{
		playbooks: [
			'Remove playbooks for deleted sessions',
			{
				'--dry-run': 'Show what would be removed without actually removing',
				'--force': 'Remove even when the agent list is empty',
			},
			cleanPlaybooks,
		],
	},
	{ json: true }
);

// Send, dispatch, and ask commands. These always print JSON; `--json` is
// accepted so every verb takes it.
const ALWAYS_JSON_DESC =
	'Output as JSON (this verb always does; accepted so every verb takes --json)';
registerSubcommands(program, {
	'send <agent-id> <message>': [
		'Send a message to an agent and get a JSON response',
		{
			'-s, --session <id>':
				'Resume a PROVIDER session id (the sessionId a previous send returned, or one from `list sessions`), not a Maestro tab id. Runs headless beside the desktop; to deliver into a live tab use `dispatch --tab <tab-id> --queue`',
			'-r, --read-only': 'Run in read-only/plan mode (agent cannot modify files)',
			'-t, --tab': 'Open/focus the session tab in Maestro desktop',
			'--model <model>':
				'Run this one turn on a model other than the agent\'s own. "auto" asks the model router for the tier and effort this message needs (see: s1 route). On a peer:agent it is your own choice for this turn ("auto" is refused there)',
			'--require-plugin-tools': 'Fail if a desktop-backed run with plugin tools is unavailable',
			'--require-tool-receipt <tool-id>':
				'Require a host-observed delivery receipt from this plugin tool ID',
			'--no-system-prompt':
				'Skip the Maestro system prompt (agent identity, git branch, history path, conductor profile). Default is to include it for parity with the desktop app.',
			'--no-history':
				'Do not write a History entry for this turn (written by default, desktop app running or not)',
			'--no-synopsis': 'Skip the synopsis turn; the History entry carries the response instead',
			'--json': ALWAYS_JSON_DESC,
			'--effort <level>': 'peer:agent only: the effort for this one turn, your own choice',
			'--cyber-access-program <program>':
				'peer:agent only, Codex: the Cyber Access Program for this one turn: standard (Daybreak off) | daybreak_blue | daybreak_red',
		},
		send,
	],
	'dispatch <agent-id> <message>': [
		'Dispatch a prompt to an agent in the Maestro desktop app and return its tab/session ID. Inside an Auto Run task, a dispatch that names no tab goes to a new hidden tab, and the run waits for it and hands its result to the next turn (autoRunTracked in the reply).',
		{
			'--dispatch-id <uuid>':
				'For dispatch and --queue: reconcile the same dispatch after an unknown acknowledgment; never generate another send for it',
			'--new-tab':
				'Create a fresh AI tab and deliver the prompt into it. The tab is hidden by default: it is named from the prompt but draws no chip until the user opens it from the completion toast or the delegation pill. It runs now, even while another tab of the agent is working.',
			'--visible':
				'With --new-tab: give the new tab a chip in the tab strip instead of creating it hidden (it still opens in the background unless --focus)',
			'--background':
				'Leave the view where it is (default with --new-tab; suppresses the agent switch otherwise)',
			'-t, --tab <id>': 'Target an existing tab by its tab id (mutually exclusive with --new-tab)',
			'-f, --force':
				'Write into a tab that is itself mid-turn (interleaves two answers); requires allowConcurrentSend. An idle tab of a busy agent needs no --force. Cannot be combined with --new-tab.',
			'--focus':
				'Switch to and focus the target agent/tab when dispatching (by default dispatch runs in the background without stealing focus)',
			'--queue':
				'If the target tab is busy, queue the prompt into the execution queue (FIFO) instead of rejecting it; an idle target tab dispatches immediately, even while another tab of the agent is working. Cannot be combined with --new-tab or --force. Returns the queue position.',
			'--wait': 'Alias for --queue',
			'--if-last-message <message-id>':
				"Deliver only if this is still the tab's last message (the last `id` from `session show <tab-id> --json`) and no turn is running. Otherwise nothing is sent and the code is LAST_MESSAGE_CHANGED. Requires --tab; cannot be combined with --new-tab, --queue, --held, --force or --shell. Not available for a hosted agent (UNSUPPORTED).",
			'--unless-auto-drive':
				'Send only if Auto Drive is off for the agent. Otherwise nothing is sent and the code is AUTO_DRIVE_ON. For an answer to a finished turn, which Auto Drive would answer too. Cannot be combined with --queue, --held or --shell.',
			'--routing <mode>':
				"How the message's @mentions run, like the composer's routing strip: parallel (both answer, this agent waits for the reply), consult-first (the mentioned agent answers first), handoff (this agent's answer is sent on), or only (just the mentioned agents answer). Overrides what the wording implies. Requires an @mention of another agent in the message; read it back with `queue list`.",
			'--held':
				"Queue the prompt PAUSED, even when the agent is idle, like the Send menu's Queue Held. It keeps its place until `queue resume <item-id>`. Implies --queue; returns the item id.",
			'--notify-on-complete <agent-id>':
				'Wake this agent with a real turn in its live tab when THIS dispatch finishes. Correlated to the dispatched tab, fires exactly once, and waits for a multi-task Auto Run to finish rather than firing per task. Requires --new-tab or --tab.',
			'--callback-tab <id>':
				'Specific tab of the --notify-on-complete agent to wake (default: the calling tab when an agent notifies itself, else a new tab)',
			'--callback-prompt <text>':
				'Override the callback prompt body. {{DISPATCH_STATUS}}, {{DISPATCH_TAB_ID}}, {{DISPATCH_TARGET_ID}}, {{DISPATCH_OUTPUT}}, {{DISPATCH_DURATION}}, {{DISPATCH_TASKS_COMPLETED}}, {{DISPATCH_TASKS_TOTAL}}, {{DISPATCH_PROMPT}}, {{DISPATCH_STATUS_NOTE}} and {{DISPATCH_CALLBACK_ID}} are substituted.',
			'--callback-timeout <seconds>':
				'Give up and fire a timeout callback after this long (default 3600, max 86400). Inside an Auto Run task it also bounds how long the run waits for this dispatch',
			'--json': ALWAYS_JSON_DESC,
			'--shell':
				"Run <message> as a shell command in the chat (command mode, the composer's `!`) instead of sending it to the agent. It runs now in the agent's working directory, even mid-turn; the agent never sees it. Returns a runId for `shell read`. Takes --tab, --run-id, --background and --focus only.",
			'--run-id <id>':
				'With --shell: the id the run takes (default: a new one). A failure prints it too: retry with it, and a command that did start is answered, never run a second time.',
		},
		dispatch,
	],
	'ask <agent-id> <question>': [
		"Ask another agent a question and print its answer (background consult - never touches the target's open conversation)",
		{
			'--from <agent-id>':
				'Your own agent id. Names the consult on the target, keeps continuity across repeat asks, forwards your working directory so it can read your project, and lets Stop cancel the consult. Defaults to the agent this runs under inside Maestro',
			'--with-context':
				'Forward your current transcript as context. Off by default: ask sends a self-contained question in a fresh context',
			'--btw':
				"Ask a side question (`/btw`) instead: answered from a throwaway fork of the agent's tab conversation, runs even while that tab is busy, and is never written to it. Claude Code agents only; the answer also shows on that tab's /btw card",
			'--tab <tab-id>':
				'With --btw: the AI tab whose conversation to fork (default: its active tab)',
			'--timeout <seconds>': 'How long to wait for the answer (default 600, min 10, max 3600)',
		},
		ask,
		{ json: 'Output the answer as JSON' },
	],
});

// Queue commands - inspect and manage the desktop execution queue populated by `dispatch --queue`.
const queue = registerGroup(
	program,
	'queue',
	'Inspect and manage the desktop execution queue (from dispatch --queue)',
	{
		list: [
			'List queued execution items as JSON (all agents, or one with --agent)',
			{
				...agentOpt('Only list items for this agent (default: every agent with queued items)'),
				'--filter <text>':
					"Only items that match every word, like the Execution Queue's filter box: fuzzy on agent and tab names, plain text on the message",
			},
			queueCmd.queueList,
		],
	},
	{ json: ALWAYS_JSON_DESC }
);
registerSubcommands(
	queue,
	{
		'remove <item-id>': [
			'Remove a queued item by its id (from dispatch --queue output or queue list)',
			undefined,
			queueCmd.queueRemove,
			{ json: ALWAYS_JSON_DESC },
		],
		'hold <item-id>': [
			'Hold a queued item, like the Hold button on its queued card: it keeps its place but does not run until resumed',
			queueCmd.queueHold,
		],
		'resume <item-id>': [
			'Resume a held queued item, like the Resume button on its queued card: it runs when its turn comes',
			queueCmd.queueResume,
		],
		'merge <item-id>': [
			"Merge a queued message into the message above it on the same tab, like the Merge button on its queued card: the two are sent as one message, in the upper one's place",
			queueCmd.queueMerge,
		],
		'edit <item-id>': [
			'Rewrite a queued message in place, like the Edit button on its queued card. It keeps its place, hold, and images. --model / --effort replace its own pair (one left out means the default); with neither it keeps them.',
			{
				'-t, --text <text>': 'The new message text (required)',
				'--model <model>': 'Model the message runs with',
				'--effort <effort>': 'Effort the message runs with',
			},
			queueCmd.queueEdit,
		],
		'move <item-id>': [
			"Move a queued item to another place, like dragging its queued card. --to counts from 0 (the first item that waits); with --tab it counts only that tab's items, as the tab's queue list draws them.",
			{
				'--to <position>': 'Where the item goes, 0 being the first (required)',
				'--tab <tab-id>': "Count positions among this tab's items only",
			},
			queueCmd.queueMove,
		],
		'send-now <item-id>': [
			"Run a queued item now instead of in its turn, like the Force Send button on its queued card. It never runs over a turn on its own tab; beside another tab's turn it runs in parallel only when Forced Parallel Execution is on.",
			queueCmd.queueSendNow,
		],
		'steer <item-id>': [
			'Steer a queued message into the turn already running on its tab, like the Steer button on the queued card (Claude agents on the interactive token source, or Codex agents on the app-server transport). The item leaves the queue once the agent has it and returns if the agent never takes it.',
			undefined,
			queueCmd.queueSteer,
			{ json: ALWAYS_JSON_DESC },
		],
	},
	{
		beforeOptions: (cmd) =>
			withAgentOption(cmd, 'Agent whose queue the item belongs to (required)'),
	}
);

// Window, provider accounts, and snooze commands
const WINDOW_TO_OPT: OptionMap = {
	'--to <window>': '"new", "main", a window number, a window id, or a window name',
};
registerGroup(
	program,
	'window',
	'List Maestro windows, and move agents or whole groups between them',
	{
		list: ['List open windows and the agents each one holds', windowCmd.windowList],
		'move-agent <agent-id>': [
			'Move an agent (with its worktrees) to another window',
			WINDOW_TO_OPT,
			windowCmd.windowMoveAgent,
		],
		'move-group <group-id>': [
			'Move every agent in a group (with subgroups when nesting is on) to another window',
			WINDOW_TO_OPT,
			windowCmd.windowMoveGroup,
		],
	},
	{ json: 'Output as JSON' }
);

/** The pair `account host-add` and `account host-remove` act on. */
const HOST_SIGN_IN_FLAGS = {
	'!--provider <id>': 'Provider: claude-code, codex or antigravity',
	'!--account <dir>': 'Account directory name, such as .claude-work (.gemini for antigravity)',
	'!--host <remote>': 'SSH remote, by name or id (see `list ssh-remotes`)',
};
registerGroup(
	program,
	'account',
	"List an agent's provider accounts, switch the agent to another, or sign in on SSH hosts",
	{
		list: [
			'List the provider accounts an agent can run as, with who is signed in',
			{ '!-a, --agent <id>': 'Agent to list accounts for' },
			accountList,
		],
		switch: [
			'Run an agent as another provider account (no login; open conversations carry over)',
			{
				'!-a, --agent <id>': 'Agent to switch',
				'!--to <accountKey>': 'Account directory to switch to (see `account list`)',
			},
			accountSwitch,
		],
		hosts: [
			'List the provider accounts turned on for each SSH host (Sign in Everywhere)',
			{
				'--check': 'Connect to those hosts and ask whether each account is signed in',
				'--find':
					'Connect to every enabled host, and turn on each account that is set up there, except those turned off',
			},
			accountHosts,
		],
		'host-add': [
			'Turn an account of this computer on for an SSH host, so its login there is checked',
			HOST_SIGN_IN_FLAGS,
			accountHostAdd,
		],
		'host-remove': [
			'Turn an account off for an SSH host (the login on the host stays as it is)',
			HOST_SIGN_IN_FLAGS,
			accountHostRemove,
		],
		'sign-in': [
			'Open Sign in Everywhere and start every login that is due; approve each in the browser',
			{},
			accountSignIn,
		],
	},
	{ json: 'Output as JSON' }
);
// Shell commands - the read and stop halves of `dispatch --shell`. They address a
// command-mode card in an AI chat, not a terminal tab (that is `send-terminal`
// and `read-terminal`).
registerGroup(
	program,
	'shell',
	'Read or stop a shell command run in an AI chat (start one with dispatch --shell)',
	{
		'read <agent-id> [run-id]': [
			"Print a chat shell command's output (default: the newest in the tab, whoever ran it)",
			{
				'-t, --tab <id>': "AI tab to read (default: the agent's active AI tab)",
				'--tail <n>': `Return only the last N lines (default: ${DEFAULT_CHAT_SHELL_TAIL_LINES})`,
				'--wait': 'Wait for the command to finish before printing',
				'--timeout <seconds>': `With --wait: give up and exit 1 after this long (default ${DEFAULT_CHAT_SHELL_WAIT_SECONDS}); the command keeps running`,
				'--json': 'Output as JSON: status, exit code, duration, and output',
			},
			shellRead,
		],
		'stop <agent-id> [run-id]': [
			"Stop a running chat shell command, as the card's Stop button does",
			{
				'-t, --tab <id>': "AI tab to act on (default: the agent's active AI tab)",
				'--json': 'Output as JSON',
			},
			shellStop,
		],
	}
);

const SNOOZE_WAKE_QUIET_DESC = 'Accepted and ignored: a wake restores the tab without focusing it';
registerGroup(
	program,
	'snooze',
	'Park a tab until later, and manage what is parked',
	{
		'tab <tab-id> <when>': [
			'Snooze a tab or tiled group until <when> (e.g. 2h, tomorrow, "next fri 3pm")',
			{
				'-a, --agent <id>':
					'Agent that owns the tab. Required for a file, terminal, browser, or group tab, which are not in the AI tab list',
				'-n, --note <text>': 'Note-to-self surfaced in the wake notification',
				'-p, --wake-prompt <text>':
					'Prompt sent to the agent the moment the tab comes back (AI tabs and groups only)',
				...focusOpts(
					'Park it without flashing the "Snoozed until ..." confirmation',
					'Show the confirmation flash (the default)'
				),
			},
			snoozeCmd.snoozeTabCommand,
			{ json: 'Output the stored snooze as JSON' },
		],
		list: [
			'List snoozed tabs across every agent, soonest wake first',
			{ '-a, --agent <id>': 'Only list snoozes held by this agent' },
			snoozeCmd.snoozeList,
		],
		'wake <snooze-id>': [
			'Bring a snoozed tab back right now (accepts a unique id prefix)',
			focusOpts(SNOOZE_WAKE_QUIET_DESC),
			snoozeCmd.snoozeWake,
		],
		'dismiss <snooze-id>': [
			"Drop a snooze and its tab - it won't come back",
			focusOpts(
				'Dismiss it without raising the "Snooze dismissed" toast',
				'Raise the toast (the default)'
			),
			snoozeCmd.snoozeDismiss,
		],
		'reschedule <snooze-id> <when>': [
			'Move a snooze to a new time, optionally rewriting its note or wake prompt',
			{
				'-n, --note <text>': 'Replace the note (pass an empty string to clear it)',
				'-p, --wake-prompt <text>': 'Replace the wake prompt (empty string clears it)',
			},
			snoozeCmd.snoozeReschedule,
		],
		history: [
			'Snoozes that have already resolved - woken, unsnoozed, or dismissed',
			{ '--limit <n>': 'Only show the newest <n> entries' },
			snoozeCmd.snoozeHistory,
		],
	},
	{ json: 'Output as JSON' }
);

registerSubcommands(
	program,
	{
		'unsnooze <snooze-id>': [
			'Bring a snoozed tab back right now (alias for "snooze wake")',
			focusOpts(SNOOZE_WAKE_QUIET_DESC),
			snoozeCmd.snoozeWake,
		],
	},
	{ json: 'Output as JSON' }
);

// Throughput Gauge commands (Encore-gated)
const gaugeFlagHelp = (label: string, field: Parameters<typeof throughputGaugeFlagChoices>[0]) =>
	`${label}: ${throughputGaugeFlagChoices(field).join(' | ')}`;

registerSubcommands(
	encoreCommand(program, 'throughput-gauge', 'throughputGauge', encoreFlags).description(
		'Show, hide, configure, or read the Throughput Gauge (tokens per second)'
	),
	{
		show: ['Put the gauge on screen (does not move focus)', gaugeCmd.throughputGaugeShow],
		hide: ['Take the gauge off screen', gaugeCmd.throughputGaugeHide],
		dock: [
			'Collapse the gauge to a pill in the Left Bar header (hover it to peek, click to float it)',
			gaugeCmd.throughputGaugeDock,
		],
		toggle: [
			'Flip the gauge on or off screen, like the hotkey (scripts should prefer show / hide)',
			gaugeCmd.throughputGaugeToggle,
		],
		set: [
			'Change one or more gauge settings, like the gear on the gauge',
			{
				'--scope <scope>': gaugeFlagHelp('Whose output to count', 'scope'),
				'--metric <metric>': gaugeFlagHelp('Which reading to show', 'metric'),
				'--layout <layout>': gaugeFlagHelp('One gauge or all three', 'layout'),
				'--style <style>': gaugeFlagHelp('How the reading is drawn', 'style'),
				'--window <seconds>': gaugeFlagHelp('Rolling-average window in seconds', 'windowMs'),
			},
			gaugeCmd.throughputGaugeSet,
		],
		'reset-peak': [
			'Start the peak mark again from the current reading',
			gaugeCmd.throughputGaugeResetPeak,
		],
		status: [
			'Read placement, settings, live rates, and peaks',
			undefined,
			gaugeCmd.throughputGaugeStatus,
			{ json: 'Output as JSON (enabled, visible, placement, settings, rates, peak, windowMs)' },
		],
	},
	{ json: 'Output the gauge status as JSON' }
);

// Curtains: a visual screen over every window, not a lock
registerGroup(
	program,
	'curtains',
	'Close, raise, or read the theatre curtain over every Maestro window (a visual screen, not a lock)',
	{
		close: ['Bring the curtains across every window', curtainsCmd.curtainsClose],
		open: ['Raise the curtains in every window', curtainsCmd.curtainsOpen],
		status: [
			'Read whether the curtains are closed',
			undefined,
			curtainsCmd.curtainsStatus,
			{ json: 'Output as JSON (closed, changedAt)' },
		],
	},
	{ json: 'Output the curtain state as JSON' }
);

// Navigation: the keyboard's walks, panels and palette, for scripts and the voice Operator
registerGroup(
	program,
	'nav',
	'Drive the interface like the keyboard: unread, agents, tabs, panels, files, and every command palette command',
	{
		where: [
			'Read the agent and tab in front, the unread filters, which side panels are open, and the modal on top with its tabs',
			undefined,
			navCmd.navWhere,
			{
				json: 'Output as JSON (moved, location, filters, panels, modal: surface, label, tab, tabs, under; null when none is open)',
			},
		],
		overview: [
			'Read every agent and tab with its state: working, errors, unread, starred, snoozed, drafts, queued messages',
			undefined,
			navCmd.navOverview,
			{
				json: 'Output as JSON (activeAgentId, agents: id, name, state, queued, tabs, snoozed; groups; groupChats)',
			},
		],
		'unread [direction]': [
			'Go to the next (or previous) unread tab, like Next Unread Tab',
			navCmd.navUnread,
		],
		'agent [target]': [
			'Go to the next (or previous) agent, like Cmd+], one by place (first | last | a number), or one by name',
			navCmd.navAgent,
		],
		'tab [target]': [
			'Go to the next (or previous) tab, like Cmd+Shift+], one by place (first | last | a number, like Cmd+1), or one by name',
			navCmd.navTab,
		],
		'unread-filter <scope> <mode>': [
			'Show only unread agents, tabs, or both: scope agents | tabs | both, mode on | off | toggle',
			navCmd.navUnreadFilter,
		],
		'panel <side> [mode]': [
			'Open, close or toggle a side panel: side left | right, mode open | close | toggle (default toggle)',
			{
				'-t, --tab <tab>': 'Turn the right panel to a tab and open it: files | history | autorun',
			},
			navCmd.navPanel,
		],
		commands: [
			'List every command the command palette (Cmd+K) offers right now, by id and label',
			{ '-s, --search <text>': 'Keep commands whose id, label or keywords contain this text' },
			navCmd.navCommands,
			{ json: 'Output as JSON (commands: id, label, keywords, shortcut)' },
		],
		'run <command-id>': [
			'Run one command palette command by id (list ids with `nav commands`)',
			navCmd.navRun,
		],
		'file <query...>': [
			'Open the file Fuzzy File Search ranks first for a name, on the agent in front',
			navCmd.navFile,
		],
		'browse <address...>': [
			'Point the browser tab in front at a URL or a search (opens a browser tab when none is in front)',
			navCmd.navBrowse,
		],
		dismiss: ['Close the modal on top, like Escape', navCmd.navDismiss],
		'type <text...>': [
			'Type into the box that has focus, or the composer of the tab in front when none has',
			{
				'--submit': "Then press that box's Enter (the composer's Send)",
				'--exact': 'Type the text as given, with no spaces added around it',
			},
			navCmd.navType,
		],
		'erase <text...>': [
			'Take text back off the end of the box `nav type` types into, only if it still ends with it',
			navCmd.navErase,
		],
		'scroll <words...>': [
			'Scroll one part of the window: [area] [direction] [amount] in any order, like `history down 10`, `chat up half`, `down 300px`, `tabs right 3`, `modal bottom`',
			undefined,
			navCmd.navScroll,
			{
				json: 'Output as JSON (moved, scroll: area, position, max, percent, atTop, atBottom, movedBy)',
			},
		],
		'press [name...]': [
			'Press what is on screen by the name it shows: an entry, a tab inside a modal, a button, a field, a choice of a dropdown',
			{
				'--in <area>':
					'Look only in: left | main | right | files | history | autorun | tabs | modal (opens a shut panel)',
				'--nth <n>':
					'Which one, when several share the name; with no name, which entry (a number or last)',
				'--open': 'Also open what one click only selects, like a file in the Files panel',
				'--expand': 'Expand it, unless it is expanded already',
				'--collapse': 'Collapse it, unless it is collapsed already',
				'--focus': 'Look among the fields only, and put the caret in one for `nav type`',
				'--confirm': 'Press a button that stops, deletes or publishes something',
			},
			navCmd.navPress,
			{
				json: 'Output as JSON (moved, pressed: name, kind, area, selected, expanded, focused; modal)',
			},
		],
		'look [area...]': [
			'Read what is on screen: where each part is scrolled to, and everything a press can name',
			undefined,
			navCmd.navLook,
			{ json: 'Output as JSON (screen: modal, scrolls, targets)' },
		],
		stream: [
			'Run gestures over one held-open connection: one per line on stdin (`scroll history down 10`, or a JSON request), one line of JSON out for each',
			undefined,
			() => navCmd.navStream(),
			{ json: 'Always on: every answer is JSON' },
		],
	},
	{ json: 'Output where the window landed as JSON' }
);

// Agent modals: a report or a form an agent builds, in a frame Maestro owns
const modalContentOpts: OptionMap = {
	'--body <json>': 'The content, as a JSON array of blocks',
	'--body-file <path>': 'Read the blocks from a file',
	'--markdown <text>': 'The content, as Markdown',
	'--markdown-file <path>': 'Read the Markdown from a file',
	'--html-file <path>': 'The content, as an HTML page (sandboxed, no network, themed style kit)',
	'--data <json>': 'JSON the HTML page reads as maestro.data',
	'--data-file <path>': 'Read that JSON from a file',
	'--size <size>': 'sm, md, lg, xl, or full (default: md)',
	'+--action <id:label[:tone]>':
		'A footer button: its id is the action you get back. Tone: primary, neutral, danger (repeatable, at most 5)',
};
registerGroup(
	program,
	'modal',
	'Show the user a report or a form you built, and get the answer back (style guide: maestro-cli prompts get _agent-modals)',
	{
		'open [id]': [
			'Open a modal. The answer comes back on stdout with --wait, else as a message in your tab',
			{
				'!--title <title>': 'The title, in the frame Maestro draws',
				...modalContentOpts,
				...agentOpt(
					'The agent it is from, for a call made outside an agent (an agent is always itself)'
				),
				'--wait': 'Wait for the answer and print it (exit 1 when dismissed, 5 on timeout)',
				'--timeout <seconds>':
					'With --wait: how long to wait. The modal stays open after it (default: no limit)',
				...focusOpts(
					'Announce it and let the user open it when ready, instead of coming up',
					"Bring it up by itself, once nothing else has the user's attention (default)"
				),
			},
			modalCmd.modalOpen,
		],
		'update <id>': [
			'Change an open modal in place. What the user has entered stays',
			{ '--title <title>': 'A new title', ...modalContentOpts },
			modalCmd.modalUpdate,
		],
		'close <id>': ['Take a modal down without an answer', modalCmd.modalClose],
		'reopen <id>': [
			'Bring back a modal that was dismissed, answered, or closed in the last day',
			{
				...focusOpts(
					'Announce it and let the user open it when ready, instead of coming up',
					"Bring it up by itself, once nothing else has the user's attention (default)"
				),
			},
			modalCmd.modalReopen,
		],
		list: [
			'List the open modals',
			{ '--recent': 'Also list the ones that ended in the last day, newest first' },
			modalCmd.modalList,
		],
		'result <id>': [
			'Read how a modal ended, or that it is still open (kept for a day)',
			{
				'--wait': 'Wait for the answer first',
				'--timeout <seconds>': 'With --wait: how long to wait (default: no limit)',
			},
			modalCmd.modalResult,
		],
		'inspect <id>': [
			'Save a PNG of a modal as the user sees it, and print what its page logged',
			{ '!-o, --output <path>': 'Where to save the PNG' },
			modalCmd.modalInspect,
		],
	},
	{ json: true }
);

// Session, timeline, and journey commands
registerGroup(
	program,
	'session',
	'Inspect open desktop tabs and their conversation history',
	{
		list: [
			'List open desktop AI tabs and their tab/session IDs',
			{
				'--include-hidden': 'Also list hidden tabs (consults) the tab bar does not show',
				'--hidden': 'List only hidden tabs (consults and other tabs the tab bar does not show)',
				'--all':
					'List every tab, visible, hidden, and orphaned (no tab-strip slot), with a visibility field',
				'--type <kind>': [
					'Which tabs: ai (default), file, browser, terminal, or all. Non-AI tabs are listed under "tabs" in JSON',
					'ai',
				],
			},
			sessionList,
		],
		'show <tab-id>': [
			'Print conversation history for a desktop tab',
			{
				'--since <timestamp>':
					'Only return messages after this timestamp (ISO-8601 or epoch ms/sec)',
				'--tail <n>': 'Only return the last N messages (applied after --since)',
			},
			sessionShow,
			{ json: 'Output as JSON (for scripting); default is a formatted transcript' },
		],
	},
	{ json: true }
);

const timelineCommand = applyOptions(
	program
		.command('timeline')
		.description('Show what happened, oldest first: agent turns, user actions in Maestro, commits'),
	{
		'-a, --agent <id>': 'Agent GUID or name (default: calling agent)',
		'--global': 'Read every agent instead of the calling agent',
		'--since <time>': 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1d)',
		'--until <time>': 'End (default now)',
		'--sources <list>': 'Comma list of sources (default history,journey,git)',
		'--tail <n>': 'Only the newest N events (default 30)',
		'--per-source <n>': 'Only the newest N events of each source (default 15)',
		'--grep <text>': 'Only events whose line matches (regex, case-insensitive)',
	}
);
withJson(timelineCommand).action(timeline);
registerSubcommands(
	timelineCommand,
	{
		'show <entry>': [
			'Show one agent turn in full (its reply, tab, and timing) by an [entry <id>] handle',
			{
				'-a, --agent <id>': 'Agent GUID or name (default: calling agent)',
				'--global': 'Search every agent instead of the calling agent',
			},
			// `timeline` declares --agent and --json too, so read both levels.
			(entry: string, _options, command: Command) => timelineShow(entry, command.optsWithGlobals()),
		],
	},
	{ json: true }
);

registerSubcommands(
	program,
	{
		journey: [
			'Show what the user did in Maestro: files opened/saved/renamed, pages browsed',
			{
				'-a, --agent <id>': 'Agent ID or name (default: every agent)',
				'--since <timestamp>': 'Only entries at or after this time (ISO-8601 or epoch ms/sec)',
				'--tail <n>': 'Only the newest N entries per agent (applied after the other filters)',
				'--kind <kinds>': 'Comma list of kinds, e.g. file.save,browser.navigate',
			},
			journey,
		],
	},
	{ json: true }
);
// Draft commands - the CLI half of the Draft Messages review (Cmd+K -> "Send All
// Draft Messages"): the unsent text, images and Design Mode picks waiting in AI
// tab composers. Shell-mode drafts are never listed or sent.
registerGroup(program, 'drafts', 'List, edit, send or delete unsent draft messages across agents', {
	list: [
		'List every unsent draft, agent by agent',
		{ '-a, --agent <id>': 'Only list drafts in this agent', '--json': 'Output as JSON' },
		draftsList,
	],
	'edit <tab-id> <text>': [
		"Replace a draft's text (accepts a unique tab id prefix; images and picks stay)",
		{ '-a, --agent <id>': 'Agent that owns the tab', '--json': 'Output the edited draft as JSON' },
		draftsEdit,
	],
	'attach <tab-id> <files...>': [
		'Upload local files to an SSH-linked station and add the returned paths to an AI draft',
		{
			'-a, --agent <id>': 'Local Linked Station agent ID',
			'--placement <mode>': 'temporary or project (required)',
			'--json': 'Output paths and any upload errors as JSON',
		},
		draftsAttach,
	],
	'send [tab-ids...]': [
		'Send drafts to their own tabs, queued behind any work the agent has',
		{
			'--all': 'Send every draft (of --agent, when given)',
			'-a, --agent <id>': 'Only act on drafts in this agent',
			'--json': 'Output as JSON',
		},
		draftsSend,
	],
	'delete [tab-ids...]': [
		'Discard drafts: their text, staged images and Design Mode picks',
		{
			'--all': 'Delete every draft (of --agent, when given)',
			'-a, --agent <id>': 'Only act on drafts in this agent',
			'--json': 'Output as JSON',
		},
		draftsDelete,
	],
});

// Group chat commands - start and drive multi-agent group chats in the desktop app.
registerGroup(
	program,
	'group-chat',
	'Start, message, and inspect group chats in the desktop app',
	{
		'start <name>': [
			'Create a group chat and send its moderator the opening message',
			{
				'+-p, --participant <agent>': 'Participant agent ID or name (repeatable; at least one)',
				'--moderator <agent-type>':
					"Moderator agent type (e.g. claude-code); defaults to the first participant's type",
				'--moderator-ssh-remote <id>':
					'Run the moderator on this SSH remote (ID or unique prefix) instead of this machine',
				'-m, --message <text>': 'Opening message for the moderator (defaults to the name)',
				'--message-file <path>': 'Read the opening message from a file',
			},
			groupChatCmd.groupChatStart,
		],
		'send <chat> [message]': [
			'Send a message to a group chat (ID, ID prefix, or name); refused while busy',
			{ '--message-file <path>': 'Read the message from a file' },
			groupChatCmd.groupChatSend,
		],
		'steer <chat> [message]': [
			'Type a message into the round running in a group chat instead of waiting for it to end',
			{
				'--message-file <path>': 'Read the message from a file',
				'--item <queued-id>': 'Steer a message already in the chat queue (ids are in status)',
				'--read-only': 'Only steer new text when the running round is read-only',
			},
			groupChatCmd.groupChatSteer,
		],
		'edit <chat> [message]': [
			'Replace the text of a message waiting in a group chat queue (keeps its images)',
			{
				'--item <queued-id>': 'The queued message to edit (ids are in status)',
				'--message-file <path>': 'Read the new text from a file',
			},
			groupChatCmd.groupChatEdit,
		],
		'status <chat>': [
			"Show a group chat's state, participants, and latest messages",
			{ '--tail <n>': 'How many recent messages to print (default 5; 0 for none)' },
			groupChatCmd.groupChatStatus,
		],
		list: [
			'List group chats and whether each is busy',
			{ '--all': 'Include archived chats' },
			groupChatCmd.groupChatList,
		],
		'stop <chat>': ["Stop a group chat's moderator and participants", groupChatCmd.groupChatStop],
		'workflow <chat>': [
			"Show a group chat's staged workflow run; --approve starts its plan, --cancel ends it, --dismiss hides a finished run's banner",
			{
				'--approve': 'Approve the plan waiting for approval (sends the moderator "go")',
				'--cancel': 'Cancel the workflow that is running or waiting for approval',
				'--dismiss': "Dismiss a finished (complete or failed) run's banner in the chat",
			},
			groupChatCmd.groupChatWorkflow,
		],
		'stage <chat> [stage]': [
			"Show a workflow's stages in full (or one: its number, ID, or name), or change a stage that has not started",
			{
				'--name <text>': 'Rename the stage',
				'+--agent <name>': 'Give the stage to this participant (repeatable; replaces its agents)',
				'--mode <mode>': 'How several agents work: serial or parallel',
				'--instruction <text>': 'What the agents do in the stage',
				'--instruction-file <path>': 'Read the instruction from a file',
				'--expects <text>': 'What the stage hands to the next one (empty clears it)',
				'--auto-run <agent>':
					"Start this participant's Auto Run in the stage (replaces its agents)",
				'--auto-run-file <file>': 'With --auto-run: the document to run',
				'--add': 'Add a stage with the fields above (at the end, or --at)',
				'--at <number>': 'With --add: the place of the new stage in the plan',
				'--move <number>': 'Move the stage to this place in the plan',
				'--remove': 'Remove the stage',
			},
			groupChatCmd.groupChatStage,
		],
		'add <chat> <agent>': [
			'Add an agent (ID, ID prefix, or name) to a group chat without an @mention; linked by ID',
			groupChatCmd.groupChatAdd,
		],
		'archive <chat>': [
			'Archive a group chat (stops its moderator and participants); --restore brings it back',
			{ '--restore': 'Unarchive the chat instead' },
			groupChatCmd.groupChatArchive,
		],
		'unread <chat>': [
			'Mark a group chat unread (the red dot on its Left Bar row)',
			(chat: string, options: { json?: boolean }) =>
				groupChatCmd.groupChatUnread(chat, true, options),
		],
		'read <chat>': [
			"Clear a group chat's unread dot",
			(chat: string, options: { json?: boolean }) =>
				groupChatCmd.groupChatUnread(chat, false, options),
		],
	},
	{ json: true }
);

// Open, browser, terminal, files, and refresh desktop commands
registerSubcommands(
	program,
	{
		'open-file <file-path>': [
			'Open a file as a preview tab in the Maestro desktop app (audio and video play in the floating media player instead; an http(s) URL to an MP4 or audio file streams in the player; a folder is revealed in the Files panel)',
			{
				'-a, --agent <id>':
					"Target agent (defaults to the agent owning this shell or terminal tab, else the file path's owning agent)",
				...focusOpts(
					'Open the preview tab without changing anything currently rendered, on any agent',
					'Switch to the file after opening it (default)'
				),
				'--no-switch': "Don't switch to the target agent, but still activate the tab there",
				'--queue':
					'Audio/video only: add to the media player queue and show the player without starting playback',
				'--heading <text>':
					'Markdown only: land on this heading, by its text or slug (fails if the file has no such heading)',
				'--chat':
					"Open the preview's Document Chat panel too (a file with text; not with --background)",
			},
			openFile,
		],
		'open-visualization <path>': [
			"Open a Codex visualize fragment in the system browser as a standalone page (Codex's own shell around the sandboxed frame), as the inline frame's Open in browser button does",
			{
				'-a, --agent <id>':
					"Agent whose CODEX_HOME supplies the visualize plugin (defaults to the agent owning this shell, else the path's owning agent, else ~/.codex)",
				'--title <title>': 'Page title (default: from the file name, as render.py titles it)',
				'-o, --output <file>': 'Write the page here instead of the default temp file (~ expanded)',
				'--no-open': 'Only write the page; do not open a browser',
			},
			openVisualization,
		],
		'open-graph [paths...]': [
			'Open the Document Graph over specific markdown files or a directory',
			{
				'-a, --agent <id>':
					"Target agent (defaults to the agent owning this shell or terminal tab, else the path's owning agent)",
				'--focus <path>': 'Center the graph on this document (default: the most-linked one)',
			},
			openGraph,
		],
		'open-browser <url>': [
			'Open a URL as a browser tab in the Maestro desktop app (http(s), file://, or a path to a local .html/.htm file)',
			{
				...agentOpt(),
				...focusOpts(
					'Create the tab without focusing it or switching agents (use for agent research, then close-browser when done)',
					'Switch to the browser tab after opening it (default)'
				),
			},
			browserCmd.openBrowser,
		],
		'open [surface]': [
			'Open a Maestro modal or dashboard (use --list to see every surface)',
			{
				'-t, --tab <tab>': 'Deep-link to a tab within the surface',
				'--sub-tab <sub-tab>': 'Deep-link to a tab inside that tab (needs --tab)',
				'-g, --group <id>':
					'Open the surface on one agent group (Delegation Graph, Group Settings)',
				'-a, --agent <id>':
					"Open one agent's surface for this agent (Edit Agent, Delegation Graph, Sketch Books, Continuity Preview)",
				'--persona <id>': 'Deep-link to a persona dossier (crew surface only)',
				'--list': 'List every openable surface, its tabs, and its shortcut',
			},
			openModal,
		],
	},
	{ json: true }
);

registerGroup(
	program,
	'image',
	'List and save images pasted into a Maestro chat',
	{
		list: [
			"List images pasted into an agent's conversation, newest first",
			{ '--limit <n>': 'Maximum images to show (default: 20)' },
			imageList,
		],
		'save [target]': [
			'Save a pasted image to disk (target: index, handle, or "latest")',
			{
				'-o, --output <path>': 'File or directory to write (default: a generated name in the cwd)',
				'--all': 'Save every image in scope instead of just the newest',
				'--force': 'Overwrite an existing file named by --output',
			},
			imageSave,
		],
	},
	{
		beforeOptions: (cmd) =>
			cmd
				.option('-a, --agent <id>', 'Only this agent (defaults to every agent)')
				.option('-t, --tab <tab-id>', 'Only this AI tab'),
		json: true,
	}
);

registerSubcommands(
	program,
	{
		'close-browser <tab-id>': [
			'Close a browser tab in the Maestro desktop app (owning agent resolved by tab ID)',
			browserCmd.closeBrowser,
		],
		'browser-pick <tab>': [
			"Add an element or a region of a browser tab to the agent's message, as Design Mode does (tab: id from open-browser, or browser:N)",
			{
				'-s, --selector <css>': 'CSS selector of the element (the first match is used)',
				'--rect <x,y,w,h>': 'Pick a region: x,y,width,height in viewport CSS px',
				'--note <text>': 'Note added under the pick, as typed in the pick card',
				'-a, --agent <id>': 'Agent that owns the tab (defaults to active)',
				'--ai-tab <tab-id>':
					"AI tab the pick goes to (exact or unique prefix, or new to open one; default: the agent's active AI tab)",
				...focusOpts(
					'Add it without switching the view to the AI tab',
					'Switch to the AI tab the pick lands in (default)'
				),
				'--queue': 'Queue it as its own message instead of a chip',
			},
			browserCmd.browserPick,
		],
		'browser-picks': [
			"List the Design Mode chips waiting in an agent's composer, edit one's note, or remove one",
			{
				'-a, --agent <id>': 'Agent whose composer holds the chips (defaults to active)',
				'--ai-tab <tab-id>':
					"AI tab whose chips to act on (exact or unique prefix; default: the agent's active AI tab)",
				'--edit <pickId>': "Replace this chip's note (with --note)",
				'--note <text>': 'The new note for --edit (an empty string clears it)',
				'--remove <pickId>': 'Remove this chip (id from the list, or from browser-pick)',
			},
			browserCmd.browserPicks,
		],
		'browser-viewport <tab> [preset]': [
			`Set or read the width a browser tab shows its page at (preset: ${BROWSER_VIEWPORT_PRESETS.join(', ')}; omit to read). tab: id from open-browser, or browser:N`,
			{ '-a, --agent <id>': 'Agent that owns the tab (defaults to active)' },
			browserCmd.browserViewport,
		],
		'browser-tunnel': [
			"Show the machine a remote or hosted agent's browser tabs load through, and whether it is reachable. Switch it with update-agent --browser-tunnel",
			{
				'-a, --agent <id>': 'Agent to look at (defaults to active)',
				'--retry': 'Connect again now and wait for the result',
			},
			browserCmd.browserTunnel,
		],
		'open-terminal': [
			'Open a new terminal tab in the Maestro desktop app',
			{
				...agentOpt(),
				'--cwd <path>': "Working directory for the terminal (must be within the agent's cwd)",
				'--shell <shell>': 'Shell binary to use (default: zsh)',
				'--name <name>': 'Display name for the tab',
				'--command <command>':
					'Command to run in the terminal (kept as the startup command, so it re-runs if the tab restarts)',
				'--background': 'Create the tab without moving the view (agent and tab stay put)',
				'--input-required': 'Notify the user that this terminal needs human input',
				'--focus': 'Switch to the terminal tab after opening it (default)',
			},
			openTerminal,
		],
		'send-terminal [command]': [
			'Run a command in an existing Maestro terminal tab',
			{
				...agentOpt(),
				'--tab <id-or-name>':
					"Terminal tab ID or display name (defaults to the agent's active terminal)",
				'--control <letter>': 'Send a control character instead of a command (e.g. C for Ctrl-C)',
				'--no-enter': 'Type the command without pressing Enter',
			},
			sendTerminal,
		],
		'read-terminal': [
			"Read a Maestro terminal tab's output",
			{
				...agentOpt(),
				'--tab <id-or-name>':
					"Terminal tab ID or display name (defaults to the agent's active terminal)",
				'--tail <n>': `Return only the last N lines (default: ${DEFAULT_TAIL_LINES})`,
			},
			readTerminal,
		],
		'refresh-files': [
			'Refresh the file tree in the Maestro desktop app (never moves the view)',
			{
				...agentOpt(),
				'--background': 'Accepted and ignored: this refresh never moves the view or shows a notice',
			},
			refreshFiles,
		],
		'files-root [directory]': [
			"Show or set which directory an agent's Files panel lists: its working directory or one of its Additional Directories (view only; never moves the view)",
			{
				...agentOpt(),
				'--main': 'Show the working directory again',
				'--background': 'Accepted and ignored: this switch never moves the view or shows a notice',
			},
			filesRoot,
		],
		'refresh-auto-run': [
			'Refresh Auto Run documents in the Maestro desktop app',
			{
				...agentOpt(),
				...focusOpts(
					'Refresh without switching to the target agent (default)',
					'Switch to the target agent while refreshing'
				),
			},
			refreshAutoRun,
		],
		'auto-run <docs...>': [
			'Configure and optionally launch an auto-run with documents',
			{
				'-a, --agent <id>': 'Target agent by ID (use "maestro-cli list agents" to find IDs)',
				'-p, --prompt <text>': 'Custom prompt for the auto-run',
				'--loop': 'Enable looping',
				'--max-loops <n>': 'Maximum loop count (implies --loop)',
				'--save-as <name>': "Save as a playbook with this name (don't launch)",
				'--launch': 'Start the auto-run immediately (default: just configure)',
				'--reset-on-completion': 'Enable reset-on-completion for all documents',
				'--worktree':
					'Run the auto-run inside a git worktree (requires --launch, --branch, --worktree-path)',
				'--branch <name>': 'Branch name for the worktree (created if it does not exist)',
				'--base-branch <name>':
					'Ref the new branch should be based on when it does not yet exist (e.g. "rc" or "main"). Defaults to the main repo HEAD.',
				'--worktree-path <path>':
					'Filesystem path for the worktree (must be a sibling of the repo)',
				'--create-pr': 'Open a GitHub PR when the auto-run completes successfully',
				'--pr-target-branch <branch>':
					'Target branch for the PR (defaults to the repo default branch)',
				'--per-document': 'One agent turn per document instead of one per task',
				'--no-auto-resume': 'Stay paused after an agent error',
				'--auto-resume-after <minutes>': 'Minutes between auto-resume attempts',
				'--max-auto-resumes <n>': 'Auto-resume attempt ceiling',
				...RUN_MODEL_OPTS,
				...IGNORE_HINTS_OPT,
				'--model-source <target>':
					"Where this run's model runs, overriding the agent's model source: <source id>:<model> (a Local Models source), or \"provider\" for the provider's own models",
				'--model-source-context <tokens>':
					"Context size for the model named by --model-source (default: what the source reports, or the agent's own when it is the same source and model)",
				'--queue':
					'Launch now if the agent is idle, otherwise queue behind its current Auto Run (implies --launch; list with auto-run-queue)',
				...focusOpts(
					'Do not show the notices a --worktree launch raises while it sets up (errors still show)',
					'Show those notices (default)'
				),
			},
			autoRun,
		],
		'auto-run-queue': [
			"List the Auto Runs queued behind an agent's current run, or remove, clear, or resume them",
			{
				...agentOpt('Target agent ID (list: omit to show every agent with a queue)'),
				'--remove <queueId>': 'Remove one queued run by its queue ID (or a unique prefix)',
				'--clear': 'Remove every queued run for the agent',
				'--resume':
					'Release a held queue (after a Stop or a failed launch) and start the next run if the agent is idle',
			},
			autoRunQueue,
		],
	},
	{ json: true }
);

// Auto Run control commands - stop a run and recover from an error pause.
registerSubcommands(
	program,
	{
		'stop-auto-run': [
			'Stop the active Auto Run for an agent (on a run already stopping, end it now)',
			(options) => autoRunCtrlCmd.stopAutoRun(options.agent, options),
		],
		'resume-auto-run': [
			'Resume an Auto Run that paused on an error',
			(options) => autoRunCtrlCmd.resumeAutoRun(options.agent, options),
		],
		'skip-auto-run': [
			'Skip the current document of an error-paused Auto Run and continue',
			(options) => autoRunCtrlCmd.skipAutoRun(options.agent, options),
		],
		'abort-auto-run': [
			'Abort an error-paused Auto Run (on a run already stopping, end it now)',
			(options) => autoRunCtrlCmd.abortAutoRun(options.agent, options),
		],
		'reset-auto-run-tasks <filename>': [
			'Reset all completed [x] tasks back to [ ] in an Auto Run document',
			(filename, options) => autoRunCtrlCmd.resetAutoRunTasks(options.agent, filename, options),
		],
		'auto-run-status': [
			'Show whether an Auto Run is active and its document/task progress',
			(options) => autoRunCtrlCmd.autoRunStatus(options.agent, options),
		],
		'auto-run-folder <path>': [
			"Point an agent at a different Auto Run folder (relative paths resolve against this shell's cwd)",
			(folder, options) => autoRunCtrlCmd.autoRunFolder(options.agent, folder, options),
		],
	},
	{
		beforeOptions: (cmd) => withAgentOption(cmd, 'Target agent ID', { required: true }),
		json: true,
	}
);

registerGroup(program, 'autorun', 'Read finished Auto Runs', {
	'programme [run]': [
		'Show a finished Auto Run as a theatre programme (the newest run when no id is given)',
		{
			...agentOpt('Only runs of this agent (default: every agent)'),
			'-o, --output <png>':
				'Also draw the programme image and write it to this PNG path (needs Maestro running)',
			'--queue':
				'List the finished runs waiting in the review queue, with the one on screen (needs Maestro running)',
			'--step <direction>':
				'Move the review to the next or prev run in the queue, as the arrows do (needs Maestro running)',
			'--dismiss':
				'Take the run out of the review queue (the one under review when no id is given; needs Maestro running)',
			'--dismiss-all':
				"Empty the review queue, or with -a only that agent's runs (needs Maestro running)",
		},
		autoRunProgramme,
		{ json: 'Output the programme as JSON' },
	],
});

// The CLI half of the reply filter under Auto Drive in Edit Agent. The setting
// itself is `update-agent --auto-drive`.
registerGroup(
	program,
	'auto-drive',
	'The reply filter an agent writes from its Auto Drive instructions',
	{
		filter: [
			'Show the filter that picks which replies the Auto Drive model reads, or have the agent write it again',
			{
				...agentOpt('Agent whose filter to read', { required: true }),
				'--regenerate':
					'Have the agent write another; the current one stays in use until the new one passes its tests',
			},
			autoDriveCmd.autoDriveFilter,
			{ json: 'Output the state, the patterns and their test replies as JSON' },
		],
	}
);

// Steering commands - the CLI half of the Thought Stream's Steer Auto Run bar.
registerGroup(program, 'steer-auto-run', 'Course-correct a running Auto Run without stopping it', {
	'send <note>': [
		'Send a steering note; it is delivered at the start of the next task',
		{
			...agentOpt('Agent whose Auto Run to steer', { required: true }),
			...focusOpts(
				'Queue it without flashing the "Steering note queued" confirmation',
				'Show the confirmation flash (the default)'
			),
		},
		steerAutoRunCmd.steerAutoRunSend,
		{ json: 'Output the stored note as JSON' },
	],
	list: [
		'Show the notes still waiting, and each delivered note with its task reply',
		{
			...agentOpt('Agent whose steering notes to read', { required: true }),
			...focusOpts('Accepted and ignored: reading the notes changes nothing on screen'),
		},
		steerAutoRunCmd.steerAutoRunList,
		{ json: 'Output as JSON, including each full reply' },
	],
	'cancel <note-id>': [
		'Take back a note no task has read yet (accepts a unique id prefix)',
		{
			...agentOpt('Agent that holds the note', { required: true }),
			...focusOpts('Accepted and ignored: cancelling a note raises no notice'),
		},
		steerAutoRunCmd.steerAutoRunCancel,
		{ json: 'Output the cancelled note as JSON' },
	],
	'dismiss <delivery-id>': [
		'Clear a delivered note and its task reply from the record (accepts a unique id prefix)',
		{
			...agentOpt('Agent that holds the delivered note', { required: true }),
			...focusOpts('Accepted and ignored: dismissing a note raises no notice'),
		},
		steerAutoRunCmd.steerAutoRunDismiss,
		{ json: 'Output the dismissed delivery as JSON' },
	],
});

// Git Diff & File review comments - the CLI halves of the Git Diff and File Preview Review trays.
registerReviewCommands(program, {
	name: 'diff-review',
	description: "Pin review comments to lines of an agent's git diff and send them as one review",
	agentDesc: 'Agent whose diff is being reviewed',
	fileScoped: false,
	descriptions: {
		list: 'Show the pending comments, flagging any whose lines changed since',
		add: 'Pin a comment to path:lines of the current diff (lines: 12 or 12-14)',
		clear: 'Discard every pending comment',
		send: 'Send every current comment to the agent as one queued prompt',
	},
	handlers: {
		list: reviewCmd.diffReviewList,
		add: reviewCmd.diffReviewAdd,
		edit: reviewCmd.diffReviewEdit,
		remove: reviewCmd.diffReviewRemove,
		clear: reviewCmd.diffReviewClear,
		send: reviewCmd.diffReviewSend,
	},
});

registerReviewCommands(program, {
	name: 'file-review',
	description: 'Pin review comments to lines of a file and send them to an agent as one review',
	agentDesc: 'Agent the review goes to',
	fileScoped: true,
	descriptions: {
		list: 'Show the pending comments on a file, flagging any whose lines changed since',
		add: 'Pin a comment to lines of a file (lines: 12 or 12-14), quoting them from disk',
		clear: 'Discard every pending comment on a file',
		send: 'Send every current comment on a file to the agent as one queued prompt',
	},
	handlers: {
		list: reviewCmd.fileReviewList,
		add: reviewCmd.fileReviewAdd,
		edit: reviewCmd.fileReviewEdit,
		remove: reviewCmd.fileReviewRemove,
		clear: reviewCmd.fileReviewClear,
		send: reviewCmd.fileReviewSend,
	},
});

// Prompt Links, Search, Playbook Exchange, and remove-playbook
registerGroup(
	program,
	'prompt-link',
	'Create, list, and revoke one-shot maestro://run links (the window: `open prompt-links`)',
	{
		'create <agent> [prompt]': [
			'Create a link that runs PROMPT in a new tab of AGENT; prints the URL once',
			{
				'--prompt-file <path>': 'Read the prompt from a file instead of the argument',
				'--uses <n>': 'How many times the link may run: a number, or "unlimited" (default: 1)',
				'--expires <duration>': 'Expire after 12h, 7d, 30d, ... or "never" (default: never)',
				'--label <text>': 'A name to recognize the link by in lists and toasts',
				'--open <mode>':
					'Where the tab opens when the link fires: background (default) or foreground',
				...focusOpts('Accepted and ignored: creating a link changes nothing on screen'),
			},
			promptLinkCmd.promptLinkCreate,
			{ json: 'Output the URL and link as JSON' },
		],
		list: [
			'List active prompt links (never their URLs: only a hash is stored)',
			{
				'--all': 'Include used, expired, and revoked links',
				...focusOpts('Accepted and ignored: listing changes nothing on screen'),
			},
			promptLinkCmd.promptLinkList,
			{ json: 'Output as JSON' },
		],
		'revoke <id>': [
			'Revoke a prompt link so it never runs again (accepts a unique id prefix)',
			focusOpts('Accepted and ignored: revoking changes nothing on screen'),
			promptLinkCmd.promptLinkRevoke,
			{ json: 'Output the revoked link as JSON' },
		],
	}
);

registerSubcommands(
	// Search, built in. `recall` is its former name (an Encore Feature until it
	// became built-in), kept as an alias so existing scripts keep working.
	program
		.command('search')
		.alias('recall')
		.description(
			"Search every agent's messages and tab names and jump to one (the modal: `open search`)"
		),
	{
		'search <query...>': [
			"Search every agent's messages and tab names (open, closed, and History's), newest first; each hit ends with the ids `search open` takes",
			{
				'--regex': 'Treat the query as a regular expression',
				'--case-sensitive': 'Match case exactly',
				'--semantic':
					'Match transcripts, History and notes by meaning, best first, on the Semantic search assignment',
				'+--source <source>':
					"Search past work in history, notes (Director's Notes), or transcripts instead; comma list or repeat",
				'+-a, --agent <id>': 'Only this agent (id, name, or unique prefix; comma list or repeat)',
				'+--filter <dimension=value>':
					'Only hits with this facet, as the rail sets it: group, provider, host, speaker (you, agent, thinking, tool, error, other) or tab (open, closed, history); comma list or repeat',
				'+--exclude <dimension=value>':
					'Drop hits with this facet (same dimensions as --filter); comma list or repeat',
				'--in <scope>': 'What to search: all (default), messages, or tabs (tab names only)',
				'--since <time>':
					'Only hits at or after this time: 30m, 2h, 7d, 1w, an ISO date, or epoch (the time strip)',
				'--until <time>': 'Only hits at or before this time (same forms as --since)',
				'-l, --limit <n>':
					'Most message hits, and most tab hits, to return (default 50, at most 500; with --semantic or --source, 20 and 100)',
			},
			// Past work (History, notes, transcripts) is another corpus with its own
			// answer shape, so naming a source or asking by meaning picks it.
			(query: string[], options) =>
				options.semantic || options.source.length > 0
					? search(query.join(' '), options)
					: recallSearch(query, options),
			// `maestro-cli search "<text>"` runs this without repeating the word.
			{ commandOptions: { isDefault: true } },
		],
		recent: [
			'List what the Search window shows before you type: recent searches, and the tabs with the newest activity',
			{ '--clear': 'Forget the recent searches first' },
			(options) => recallRecent(options),
		],
		'open <agentId> <tab> [logId]': [
			'Jump the desktop to one message, or (no logId) to one tab: TAB is a tab id, or the session id of a tab only History remembers. A closed tab is reopened, a History tab resumed',
			{
				'--query <text>': "Seed the tab's Find bar so every match stays highlighted",
				'--regex': 'The --query is a regular expression',
			},
			(agentId: string, tab: string, logId: string | undefined, options) =>
				recallOpen(agentId, tab, logId, options),
		],
	},
	{ json: true }
);

registerGroup(
	program,
	'marketplace',
	'Browse and import Playbook Exchange playbooks (the modal: `open marketplace`)',
	{
		list: [
			'List playbooks in the official + local catalog',
			{
				'-c, --category <name>': 'Only this category',
				'-s, --search <text>': 'Match id, title, description, or tags',
				'--refresh': 'Bypass the catalog cache',
			},
			marketplaceCmd.marketplaceList,
		],
		'show <playbook-id>': [
			"Show a playbook's details, documents, and README",
			marketplaceCmd.marketplaceShow,
		],
		'import <playbook-id>': [
			"Install a playbook into an agent's Auto Run folder",
			{
				'!-a, --agent <id>': 'Target agent ID',
				'-f, --folder <name>': 'Folder name under the Auto Run folder (default: from the title)',
			},
			marketplaceCmd.marketplaceImport,
		],
	},
	{ json: true }
);

registerSubcommands(
	program,
	{
		'remove-playbook <agent-id> <playbook-id>': [
			'Remove a saved playbook from an agent (find IDs via "list playbooks -a <agent>")',
			(agentId, playbookId, options) => removePlaybook(agentId, playbookId, options),
		],
	},
	{ json: true }
);

// Cue commands - interact with Maestro Cue automation
const cue = encoreCommand(program, 'cue', 'maestroCue', encoreFlags).description(
	'Interact with Maestro Cue automation'
);
const CUE_DESKTOP_DATA_DIR_DESC =
	'Maestro data directory whose desktop app is targeted (must already exist)';

registerSubcommands(
	cue,
	{
		'trigger <subscription-name>': [
			'Manually trigger a Cue subscription by name (pipeline siblings with identical trigger settings fire too)',
			{
				'-p, --prompt <text>': 'Override the subscription prompt with custom text',
				'--json': 'Output as JSON (for scripting)',
				'--source-agent-id <id>': 'Agent ID to pass as source context for write-back',
			},
			cueTrigger,
			{ json: false, dataDir: true, wrap: addInlinePolicyOptions },
		],
		list: ['List all Cue subscriptions across agents', cueList],
		status: [
			'Show whether the Cue engine is running, stopped, or blocked by a lease, and what it holds for power',
			undefined,
			cueStatus,
			{ dataDir: false },
		],
		'model <subscription-name>': [
			'Show or set the model tier, exact model, and effort a Cue subscription runs at (no setting flag = show)',
			{
				'-a, --agent <id-or-name>': 'Scope to one agent (required when the name exists on two)',
				'--tier <level>': 'Model tier: low, medium, high (mapped per provider)',
				'--model <id>': 'Exact model id (instead of --tier)',
				'--effort <level>': 'Effort: low, medium, high (mapped per provider)',
				'--clear-model': "Remove the tier / model and use the agent's own model",
				'--clear-effort': "Remove the effort and use the agent's own effort",
			},
			cueModel,
		],
		'enable <subscription>': [
			'Turn a Cue subscription on (name, or the full id from `cue list --json`)',
			{ '-a, --agent <id>': 'Disambiguate a name several agents share' },
			cueCtrlCmd.cueEnable,
		],
		'disable <subscription>': [
			'Turn a Cue subscription off without deleting it',
			{ '-a, --agent <id>': 'Disambiguate a name several agents share' },
			cueCtrlCmd.cueDisable,
		],
		// The pipeline editor's Gate field: a plain-language condition the Local
		// Models `cue-gate` task checks before an event starts a run. With no flag
		// it prints the gate, so a write can be read back.
		'gate <subscription>': [
			"Show, set, or remove a subscription's gate (a condition a local model checks before a run starts)",
			{
				'--set <condition>': 'Set the gate: a condition the event must meet, in plain language',
				'--on-unavailable <policy>':
					'When no model can answer: run (start the run and warn; default) or skip',
				'--clear': 'Remove the gate',
				'-a, --agent <id>': 'Disambiguate a name several agents share',
			},
			cueCtrlCmd.cueGate,
			{ dataDir: false },
		],
		// The pipeline editor's injection screen field: whether the Local Models
		// `injection-screen` task scores the untrusted text a subscription
		// substitutes before a run starts. With no flag it prints the screen.
		'screen <subscription>': [
			"Show or set a subscription's prompt-injection screen (a local classifier scores untrusted text before a run starts)",
			{
				'--mode <mode>':
					'on (always screen), off (never), or auto (screen GitHub and webhook events, and commands that use untrusted text; default)',
				'--threshold <score>': 'Block at or above this score, above 0 and at most 1 (default 0.8)',
				'-a, --agent <id>': 'Disambiguate a name several agents share',
			},
			cueCtrlCmd.cueScreen,
			{ dataDir: false },
		],
		// The Cue modal's Battery tab, and the pipeline editor's On battery field.
		// With a name and no flag it prints the choice and any work that waits now.
		'battery [subscription]': [
			'List what waits for power while this computer is on battery, or show or set it for one subscription',
			{
				'--mode <mode>':
					'run (never wait), hold (always wait), or auto (follow the Save battery setting; default)',
				'-a, --agent <id>': 'Disambiguate a name several agents share, or list one agent only',
			},
			cueCtrlCmd.cueBattery,
			{ dataDir: false },
		],
		// Suspend / resume whole pipelines - the Pipeline List's Suspend and Resume
		// buttons. Writes the agents' cue.yaml directly, so it works with the app closed.
		pipelines: [
			'List Cue pipelines with their owning agent, group, and suspended state',
			{
				'-a, --agent <id-or-name>': 'Only pipelines this agent owns',
				'-g, --group <id-or-name>': 'Only pipelines owned by an agent in this Left Bar group',
				'--sort <order>': ['Order by name, or creation (most recently created first)', 'name'],
			},
			cueSuspendCmd.cuePipelines,
		],
		'suspend [pipelines...]': [
			'Switch off every subscription of the named pipelines, or of every pipeline an agent or group owns',
			{
				'-a, --agent <id-or-name>': 'Suspend every pipeline this agent owns',
				'-g, --group <id-or-name>':
					'Suspend every pipeline owned by an agent in this Left Bar group',
				'--dry-run': 'Show which pipelines would change without writing anything',
			},
			cueSuspendCmd.cueSuspend,
		],
		'resume [pipelines...]': [
			'Switch every subscription of the named pipelines back on, or of every pipeline an agent or group owns',
			{
				'-a, --agent <id-or-name>': 'Resume every pipeline this agent owns',
				'-g, --group <id-or-name>':
					'Resume every pipeline owned by an agent in this Left Bar group',
				'--dry-run': 'Show which pipelines would change without writing anything',
			},
			cueSuspendCmd.cueResume,
		],
		fleet: [
			'The Cue Dashboard: runs per hour over the last day, the next fires, what triggers what, and what needs attention',
			{
				'--hour <hour>': 'List what ran in one local hour (0-23, or a timestamp)',
				'--heartbeats': 'Count time.heartbeat runs too (hidden by default, like the Dashboard)',
			},
			cueFleet,
			{ dataDir: false },
		],
		activity: [
			'Show recent Cue runs, newest first',
			{
				'-a, --agent <id>': 'Only runs for this agent',
				'-n, --limit <n>': 'How many runs to show (default 20)',
			},
			cueCtrlCmd.cueActivity,
			{
				dataDir:
					'Data directory whose app or host is asked, and whose cue.db is read when neither answers (default: MAESTRO_USER_DATA or the platform default)',
			},
		],
		schedule: [
			'Create a scheduled task (or --list / --cancel / --reschedule / --pause)',
			{
				'--in <duration>': 'One-shot: fire after a relative delay (e.g. 30s, 20m, 2h, 1d)',
				'--at <timestamp>': 'One-shot: fire at ISO-8601 timestamp or "YYYY-MM-DD HH:MM" (local)',
				'--daily-at <times>': 'Repeating: comma-separated HH:MM times (e.g. 09:00,17:30)',
				'--days <days>': 'Limit --daily-at to these days (e.g. mon,tue,wed,thu,fri)',
				'--every <duration>': 'Repeating: fire on an interval (e.g. 30m, 2h, 1d)',
				'--list': 'List scheduled tasks across agents',
				'--kind <kind>': 'Filter --list by kind: once, daily, interval, all (default: all)',
				'--cancel <name>': 'Cancel a scheduled task by name',
				'--reschedule <name>': 'Change when an existing task fires (pass the timing flag too)',
				'--pause <name>': 'Disable a task without deleting it',
				'--resume <name>': 'Re-enable a paused task',
				'-a, --agent <id-or-name>': 'Target agent (required when creating; scopes other modes)',
				'-p, --prompt <text>':
					'Prompt to send when the task fires. With --auto-run: extra instructions for the run',
				'--auto-run <documents...>':
					"Launch an Auto Run of these .md documents (inside the agent's Auto Run folder) instead of sending a prompt. Kept on a failed launch",
				'--reset-on-completion': 'With --auto-run: uncheck every task when the run finishes',
				'--loop': 'With --auto-run: re-run the documents once every task is checked off',
				'--max-loops <n>': 'With --auto-run: loop ceiling (implies --loop)',
				'--per-document': 'With --auto-run: one agent turn per document instead of one per task',
				'--ignore-model-hints': "With --auto-run: ignore the documents' MAESTRO:MODEL hints",
				'--model-source <target>':
					'With --auto-run: where the run\'s model runs, <source id>:<model> or "provider" (as auto-run --model-source)',
				'--model-source-context <tokens>':
					'With --auto-run: context size for the model named by --model-source',
				'--no-auto-resume': 'With --auto-run: stay paused after an agent error',
				'--auto-resume-after <minutes>': 'With --auto-run: minutes between auto-resume attempts',
				'--max-auto-resumes <n>': 'With --auto-run: auto-resume attempt ceiling',
				'--worktree-branch <name>':
					'With --auto-run: create a worktree on this branch when the run fires, and run there',
				'--worktree-agent <id-or-name>': 'With --auto-run: run in this already-open worktree agent',
				'--worktree-path <path>':
					'With --auto-run: run in the worktree already on disk at this path',
				'--base-branch <ref>':
					'With a worktree flag: ref a new branch is cut from, and the pull request target',
				'--create-pr': 'With a worktree flag: open a pull request when the run finishes',
				'--tab <tab-id>':
					'Deliver the prompt into this existing AI tab of --agent (waits behind a busy turn, marks the tab unread, never moves the view; a closed tab falls back to a new tab + toast)',
				'--here':
					'Like --tab, for the AI tab this command runs from (an agent scheduling its own follow-up); --agent defaults to that agent',
				'--notify': 'Show a toast notification when the task fires',
				'--sticky': 'Make the notify toast sticky (requires --notify)',
				'-m, --message <text>': 'Body for the notify toast (defaults to label/prompt)',
				'-n, --name <name>': 'Custom subscription name (auto-generated when omitted)',
				'-l, --label <text>': 'Human-readable label (defaults to truncated prompt)',
				'--pipeline <name>': 'Pipeline name (default: Tasks)',
				'--grace-minutes <n>': 'Override the default 360-minute grace window',
				'--tier <level>': 'Model tier for the prompt run: low, medium, high (mapped per provider)',
				'--model <id>':
					'Exact model id for the prompt run (instead of --tier). With --auto-run: model for this run only',
				'--effort <level>':
					'Effort for the prompt run: low, medium, high (mapped per provider). With --auto-run: reasoning effort for this run only',
				'--keep-on-failure':
					'Keep the subscription on a failed/timed-out run (default: self-destructs on both success and failure)',
				'--gate <condition>':
					'Only run when a local model says the fire meets this condition (edit later with `cue gate`)',
				'--gate-on-unavailable <policy>':
					'With --gate, when no model can answer: run (default) or skip',
				'--on-battery <mode>':
					'Repeating tasks: run on battery, or hold until power returns (default: follow the Save battery setting; edit later with `cue battery`)',
				'--data-dir <path>': 'Maestro data directory to use (overrides MAESTRO_USER_DATA)',
				'--json': 'Output as JSON (for scripting)',
			},
			cueSchedule,
			{ json: false, dataDir: false, wrap: addInlinePolicyOptions },
		],
	},
	{ json: true, dataDir: true, trailingOrder: 'json-first' }
);

// Cue pipeline subcommands
const PIPELINE_FROM_OPT: OptionMap = {
	'!--from <file>': 'JSON file with one pipeline entry (matches `get` output)',
};
registerGroup(
	cue,
	'pipeline',
	'Manage Cue pipeline layout entries (cue-pipeline-layout.json)',
	{
		list: ['List all pipelines in the layout file', cuePipelineCmd.cuePipelineList],
		'get <name>': [
			'Print one pipeline entry as JSON to stdout',
			undefined,
			cuePipelineCmd.cuePipelineGet,
			{ json: 'Output as JSON (default; flag kept for parity)' },
		],
		'export <name>': [
			'Alias for `get`: print one pipeline entry as JSON to stdout',
			undefined,
			cuePipelineCmd.cuePipelineExport,
			{ json: 'Output as JSON (default; flag kept for parity)' },
		],
		'add <name>': [
			'Add a new pipeline entry from a JSON file',
			{
				...PIPELINE_FROM_OPT,
				'--force': 'Replace any existing pipeline with the same name/id',
			},
			cuePipelineCmd.cuePipelineAdd,
		],
		'replace <name>': [
			'Replace an existing pipeline entry from a JSON file',
			PIPELINE_FROM_OPT,
			cuePipelineCmd.cuePipelineReplace,
		],
		'remove <name>': [
			'Remove a pipeline entry by name or id',
			{ '--force': 'Suppress the no-op error when the pipeline is already absent' },
			cuePipelineCmd.cuePipelineRemove,
		],
		'rename <old-name> <new-name>': [
			'Rename a Cue pipeline across every participating .maestro/cue.yaml and layout file',
			undefined,
			cuePipelineCmd.cuePipelineRename,
			{ dataDir: true },
		],
	},
	{ json: true }
);

// Cue engine subcommands
const parseOrInvalid =
	<T>(fn: (value: string, flag: string) => T, flag: string) =>
	(value: string): T => {
		try {
			return fn(value, flag);
		} catch (err) {
			throw new InvalidArgumentError((err as Error).message);
		}
	};

const cueEngine = registerGroup(
	cue,
	'engine',
	'Run Maestro Cue unattended (no desktop app) and control that runner',
	{
		start: [
			'Start the Cue engine in this process and block until Ctrl+C / stopped. Agents inherit the whole environment unless MAESTRO_SERVER_MODE=1 (set by the server unit and image), which passes only the server allowlist plus MAESTRO_SERVER_ENV_ALLOW and declared secrets',
			{
				'--json': 'Print machine-readable start/failure status',
				'--data-dir <path>':
					'Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)',
				'@logFormat': new Option(
					'--log-format <format>',
					'Log line format: text, or one JSON object per line on stderr'
				)
					.choices(['text', 'json'])
					.default('text'),
				'--require-ready':
					'Refuse to start (exit 1, nothing armed) when the readiness check finds any gap; see "cue engine check"',
				'--status-port <port>': [
					'Serve /healthz, /readyz and /status on 127.0.0.1 at this port (documented port: 7433). Off unless given',
					parseOrInvalid(parseCliPort, '--status-port'),
				],
				'--drain-timeout <seconds>': [
					'On SIGTERM/SIGINT, let runs in flight finish for this long before stopping them; a second signal stops at once',
					parseOrInvalid(parseCliSeconds, '--drain-timeout'),
					90,
				],
				'--notify-webhook <url>':
					'POST a JSON notice for every notify action and every expired agent login to this http(s) URL',
			},
			(opts) => cueEngineCmd.cueEngineStart({ ...opts, version: cliVersion }),
			{ json: false, dataDir: false, wrap: addInlinePolicyOptions },
		],
		check: [
			'Check that every agent, secret, workspace, cue.yaml and tool the engine needs is present, and that there is something to run; list every gap (exit 1 when not ready)',
			cueEngineCmd.cueEngineCheck,
		],
		stop: [
			// Stopping takes a footprint away, so it still runs with Cue switched off.
			'Stop a running standalone engine (refuses to signal a desktop-owned one)',
			{
				'--json': 'Output as JSON (for scripting)',
				'--data-dir <path>':
					'Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)',
				'--wait-ms <ms>': [
					'How long to wait for the lock to clear after signaling',
					(v: string) => parseInt(v, 10),
				],
			},
			(opts) => cueEngineCmd.cueEngineStop(opts),
			{ json: false, dataDir: false, wrap: allowWhileEncoreOff },
		],
		status: [
			'Report whether an engine is running and its last known heartbeat',
			cueEngineCmd.cueEngineStatus,
		],
		inspect: [
			'List every agent with a readable .maestro/cue.yaml and its subscription counts',
			cueEngineCmd.cueEngineInspect,
		],
	},
	{ json: true, dataDir: true, trailingOrder: 'json-first' }
);

registerSubcommands(
	cueEngine,
	{
		enable: [
			'Start the Cue engine inside the running Maestro desktop app',
			cueEngineCmd.cueEngineEnable,
		],
		disable: [
			'Stop the Cue engine inside the running Maestro desktop app',
			undefined,
			cueEngineCmd.cueEngineDisable,
			{ wrap: allowWhileEncoreOff },
		],
	},
	{ dataDir: CUE_DESKTOP_DATA_DIR_DESC, json: true }
);

// Cue policy, susfactor, settings, run, backup, and config subcommands
const POLICY_KEY_FILE_OPT: OptionMap = {
	'--policy-key-file <path>':
		'Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable',
};
registerGroup(
	cue,
	'policy',
	'Inspect and manage Maestro Cue boundary rules, presets, waivers, escalations, and audit receipts',
	{
		list: [
			'List canonical Cue boundary policy rules (optionally filtered by tier)',
			{ '--tier <tier>': 'Filter by policy tier: 0, 1, 2, or 3' },
			cuePolicyCmd.cuePolicyList,
		],
		'preset [action] [preset]': [
			'Get or set the host Cue boundary preset (get | set <strict|balanced|power-user|custom>)',
			(action, presetValue, opts) => cuePolicyCmd.cuePolicyPreset(action, presetValue, opts),
		],
		waivers: [
			'List active (or all) Cue policy waivers',
			{
				'--active': 'Show active waivers only (default)',
				'--all': 'Include expired, consumed, and revoked waivers',
				'--policy <id>': 'Filter by policy ID',
				'--project <path>': 'Filter by project root path',
			},
			cuePolicyCmd.cuePolicyWaivers,
		],
		'waive <policy-id>': [
			'Grant a scoped waiver for an overridable Tier 1/2/3 Cue policy rule',
			{
				'!--scope <scope>':
					'Waiver scope: once, duration, subscription, pipeline, project, or global',
				'--ttl <duration>':
					'Duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)',
				'--subscription <name>': 'Bind waiver to a specific subscription name',
				'--pipeline <name>': 'Bind waiver to a specific pipeline name',
				'--project <path>': 'Bind waiver to a project root path',
				'--override-value <json>': 'Optional numeric or JSON override value for guardrail rules',
				'--reason <text>': 'Reason recorded in the audit receipt (required >= 8 chars for Tier 3)',
				'--confirm-phrase <exact>': 'Exact typed confirmation phrase required for Tier 3 rules',
				...POLICY_KEY_FILE_OPT,
			},
			cuePolicyCmd.cuePolicyWaive,
		],
		'revoke [waiver-id]': [
			'Revoke one Cue policy waiver by ID or all active waivers with --all',
			{
				'--all': 'Revoke all active waivers (optionally scoped by --project or --tier)',
				'--project <path>': 'With --all: only revoke waivers scoped to this project root',
				'--tier <tier>': 'With --all: only revoke waivers of tier 1, 2, or 3',
				'--reason <text>': 'Reason recorded in the audit receipt',
			},
			cuePolicyCmd.cuePolicyRevoke,
		],
		escalations: [
			'List pending runtime Cue policy escalations awaiting resolution',
			cuePolicyCmd.cuePolicyEscalations,
		],
		'resolve <escalation-id>': [
			'Approve or abort a parked Cue policy escalation using its single-use correlation token',
			{
				'--approve': 'Approve the escalation and resume the parked run',
				'--abort': 'Abort the escalation without running',
				'!--token <tok>': 'Single-use correlation token from `cue policy escalations`',
				'--scope <scope>': 'Waiver scope when approving (default: once)',
				'--ttl <duration>':
					'Waiver duration when approving with --scope duration (e.g. 15m, 1h, 24h, 7d)',
				'--override-value <json>': 'Optional JSON override value when approving',
				'--reason <text>': 'Reason recorded in the audit receipt (required >= 8 chars for Tier 3)',
				'--confirm-phrase <exact>': 'Exact typed confirmation phrase required for Tier 3 approvals',
				...POLICY_KEY_FILE_OPT,
			},
			cuePolicyCmd.cuePolicyResolve,
		],
		audit: [
			'Query the hash-chained Cue policy audit trail',
			{
				'-n, --limit <n>': 'Maximum audit events to return (default: 50)',
				'--policy <id>': 'Filter by policy ID',
				'--kind <kind>': 'Filter by audit event kind',
				'--since <iso>': 'Only events at or after this ISO-8601 timestamp or epoch ms',
			},
			cuePolicyCmd.cuePolicyAudit,
		],
	},
	{ dataDir: true, json: true }
);

registerGroup(
	cue,
	'quarantine',
	'The events a prompt-injection screen stopped (Dashboard > Waiting for You): list, allow once, dismiss',
	{
		list: [
			'List the events the local screen or SusFactor blocked, or held because it could not score them',
			{
				'--session <id>': 'Filter by session/agent ID',
				'--subscription <name>': 'Filter by subscription name',
				'--all': 'Include events already allowed or dismissed',
				'-n, --limit <n>': 'Maximum events to return',
			},
			cueQuarantineCmd.cueQuarantineList,
		],
		'allow <subscription-id> <content-hash>': [
			'Allow one quarantined event to run once, pinned to its content hash (writes a Tier 2 policy receipt)',
			{
				'--reason <text>': 'Optional reason recorded in the policy receipt',
				'--dispatch':
					'Run the event now instead of when it next arrives (requires the desktop app)',
			},
			cueQuarantineCmd.cueQuarantineAllow,
		],
		'dismiss <subscription-id> <content-hash>': [
			'Dismiss a quarantined event without running it',
			{ '--reason <text>': 'Optional reason recorded in the audit trail' },
			cueQuarantineCmd.cueQuarantineDismiss,
		],
		status: [
			'Which screen outside events (GitHub, webhook) go through now (requires the desktop app)',
			{},
			cueQuarantineCmd.cueQuarantineStatus,
			{ dataDir: false },
		],
	},
	{ dataDir: true, json: true }
).alias('susfactor');

registerGroup(
	cue,
	'settings',
	'Read and update global Maestro Cue settings across participating cue.yaml files',
	{
		get: ['Show merged global Cue settings', cueSettingsGet],
		set: [
			'Update global Cue settings (policy-gated via CuePolicyService)',
			{
				'--timeout-minutes <n>': 'Run timeout in minutes',
				'--timeout-on-fail <mode>': 'Fan-in timeout behavior: break or continue',
				'--max-concurrent <n>': 'Max concurrent runs per session',
				'--queue-size <n>': 'Per-session queue capacity (0 = no buffering)',
				'--max-global-concurrent <n>': 'Max concurrent Cue runs across all agents',
				'--max-chain-depth <n>': 'Max chain propagation hops from root trigger',
				'--max-chain-runs <n>': 'Max total runs spawned per chain root',
				'--max-runs-per-hour <n>': 'Sliding-window runs per hour cap per subscription',
				'--circuit-breaker-failures <n>': 'Consecutive failures before tripping circuit breaker',
				'--circuit-breaker-cooldown-minutes <n>': 'Cooldown in minutes after circuit breaker trips',
				'--max-cost-usd-per-day <usd>': 'Rolling 24h USD spend cap across Cue runs',
				'--max-tokens-per-day <n>': 'Rolling 24h token cap fallback when USD is omitted',
				'--susfactor-enabled <bool>': 'Enable or disable 0DIN SusFactor scanning (true|false)',
				'--susfactor-threshold <n>': 'SusFactor block threshold (0..1)',
				'--susfactor-fail-mode <mode>': 'SusFactor fail mode: open, closed, or escalate',
				'--susfactor-max-chars <n>': 'Max characters scored and injected for external bodies',
				'--save-battery <boolean>':
					'On battery, heartbeat, scheduled and GitHub agent work, and agent work another Cue run triggers, waits until power returns. Agents on another computer keep running. Saved for this computer, not in cue.yaml; pass it alone',
				'--injection-second-opinion <boolean>':
					'Ask System One about a text the local prompt-injection screen flagged before the run is stopped. A cloud engine is sent only text of a public GitHub repository. Saved for this computer, not in cue.yaml',
			},
			cueSettingsSet,
			{ wrap: addInlinePolicyOptions },
		],
	},
	{ dataDir: true, json: true }
);

registerGroup(
	cue,
	'run',
	'List, show, and stop active Cue runs in the running Maestro desktop engine',
	{
		list: ['List currently active Cue runs', cueRunCmd.cueRunList],
		'show <run-id>': ['Show what an active Cue run has said and done so far', cueRunCmd.cueRunShow],
		'stop <run-id>': [
			'Stop a specific active Cue run by ID',
			undefined,
			cueRunCmd.cueRunStop,
			{ wrap: allowWhileEncoreOff },
		],
		'stop-all': [
			'Stop all currently active Cue runs',
			undefined,
			cueRunCmd.cueRunStopAll,
			{ wrap: allowWhileEncoreOff },
		],
	},
	{ dataDir: CUE_DESKTOP_DATA_DIR_DESC, json: true }
);

registerGroup(
	cue,
	'backup',
	'Create, list, inspect, diff, restore, and delete Cue configuration backups',
	{
		create: [
			'Create a new zip backup of every workspace .maestro/cue.yaml and prompts',
			cueBackupCmd.cueBackupCreate,
		],
		list: ['List Cue backups in the data directory, newest first', cueBackupCmd.cueBackupList],
		'inspect <id>': [
			'Inspect a backup manifest (accepts filename, unique prefix, or path)',
			cueBackupCmd.cueBackupInspect,
		],
		'diff <id>': [
			'Compare every file in a backup against its live counterpart on disk',
			cueBackupCmd.cueBackupDiff,
		],
		'restore <id>': [
			'Restore a single file (--file <rel>) or all files (--all) from a backup',
			{
				'--file <rel>': 'Relative path inside .maestro/ to restore (e.g. cue.yaml)',
				'--workspace <id>': 'Workspace ID when --file appears in multiple workspaces',
				'--all': 'Restore every file in the backup (default when --file is omitted)',
			},
			cueBackupCmd.cueBackupRestore,
		],
		'delete <id>': [
			'Delete a backup zip from the cue-backups directory',
			cueBackupCmd.cueBackupDelete,
		],
	},
	{ dataDir: true, json: true, wrap: allowWhileEncoreOff }
);

registerGroup(
	cue,
	'config',
	'Show and validate .maestro/cue.yaml files against schema and boundary policies',
	{
		'show [agent-or-path]': [
			'Print the raw .maestro/cue.yaml for an agent or project directory',
			{ '-a, --agent <id-or-name>': 'Agent ID or name whose cue.yaml to display' },
			cueConfigShow,
		],
		'validate [path-or-agent]': [
			'Validate a .maestro/cue.yaml file against Cue schema and boundary policies',
			{ '-a, --agent <id-or-name>': 'Agent ID or name whose cue.yaml to validate' },
			cueConfigValidate,
		],
	},
	{ dataDir: true, json: true }
);

// Bundle commands
registerGroup(
	program,
	'bundle',
	'Export, validate, inspect, and import portable Cue pipeline and agent bundles',
	{
		export: [
			'Export one Cue pipeline or one agent to a deterministic bundle zip. Refuses, writing nothing, when an exported cue.yaml would fail bundle validate',
			{
				'-a, --agent <id-or-name>': 'Export this agent (exclusive with --pipeline)',
				'-p, --pipeline <name>': 'Export this Cue pipeline (exclusive with --agent)',
				'-o, --output <path>': 'Zip to write (default: ./<name>.maestro-bundle.zip)',
				'--allow-inline-secrets': 'Export subscriptions that hold a literal webhook.secret',
				'--data-dir <path>': "Read Maestro's data from this directory instead of the default",
				'--created-at <iso>': 'Record this ISO-8601 time as the bundle creation time',
				'--no-claude-skills': 'Leave out Claude Code skills (.claude/skills)',
				'--no-claude-mcp': 'Leave out .mcp.json (exported with secrets as ${VAR} references)',
				'--no-claude-memory':
					'Leave out CLAUDE.md and Claude auto memory (exported with secret-looking tokens redacted)',
				'--no-cue': "Leave out the agent's Cue subscriptions (--agent only)",
				'--exact':
					'Exact copy: also carry secret values, binary paths, SSH and other providers settings, and local folders, so an import on this machine restores the agent as it was. Do not share the file',
			},
			(options) => bundleCmd.bundleExport(cliVersion, options),
		],
		'validate <bundle>': [
			'Check a bundle zip: file hashes both ways, cue.yaml, references, secrets, and engine version',
			{
				'--check-env':
					'Also check that this machine supplies each required secret (systemd credential, /run/secrets file, or environment variable); missing or unusable ones are warnings',
			},
			(bundlePath, options) => bundleCmd.bundleValidate(cliVersion, bundlePath, options),
		],
		'inspect <bundle>': [
			'Describe a bundle from its manifest and README without unpacking the rest',
			bundleCmd.bundleInspect,
		],
		'import <bundle>': [
			'Import a bundle into the running app, or with it closed into a data directory, plus local workspace folders. Prints the plan, shell commands included, before the first write',
			{
				'+-w, --workspace <key=path>':
					'Map a bundle workspace to its own local folder (repeatable, one per workspace)',
				'+--agent-path <tool=path>':
					'Set the binary a provider runs, e.g. claude-code=/usr/local/bin/claude (repeatable)',
				'--data-dir <path>': 'Import into this Maestro data directory instead of the default',
				'--dry-run': 'Report everything the import would do, including conflicts; write nothing',
				'--force': 'Overwrite conflicting agents, subscriptions, playbooks, files, and paths',
				'-g, --group <id>': 'Put the agents the import creates in this Left Bar group',
				'--use-local':
					"Apply an exact copy's machine data (secret values, binary paths, SSH, folders; off by default)",
				'--no-local':
					"Ignore an exact copy's machine data (secret values, binary paths, SSH, folders; default)",
				'--allow-shell':
					'Allow importing subscriptions that run shell commands (refused by default)',
				'--reject-shell-commands':
					'Refuse the import, before anything is written, if any subscription runs a shell command (default)',
				'--allow-mcp':
					'Allow importing or merging .mcp.json MCP server definitions (refused by default)',
				'--allow-executables':
					'Allow importing skill scripts with executable (0755) permissions (refused by default)',
				'--start-active':
					'Keep imported Cue triggers enabled instead of pausing them on import (paused by default)',
			},
			(bundlePath, options) => bundleCmd.bundleImport(cliVersion, bundlePath, options),
			{
				json: 'Output as JSON (for scripting): one document, after the import',
				wrap: addInlinePolicyOptions,
			},
		],
	},
	{ json: true }
);

// Director's Notes commands
registerSubcommands(
	encoreCommand(program, 'director-notes', 'directorNotes', encoreFlags).description(
		"Director's Notes: unified history and AI synopsis"
	),
	{
		history: [
			'Show unified history across all agents',
			{
				'--filter <type>': 'Filter by entry type: auto, user, cue, agent',
				'-l, --limit <n>': 'Maximum entries to show (default: 100)',
				'-s, --search <text>':
					'Only entries whose summary, response, tab name, agent name, or sender match <text>',
				'-g, --group <group...>':
					'Only agents in these Left Bar groups (name or id, or "ungrouped"); includes nested groups',
			},
			directorNotesHistory,
		],
		synopsis: [
			'Generate AI synopsis of recent activity (requires running Maestro app)',
			directorNotesSynopsis,
		],
	},
	{
		beforeOptions: (cmd) =>
			cmd
				.option('-d, --days <n>', 'Lookback period in days (default: from app settings)')
				.option('-f, --format <type>', 'Output format: json, markdown, text (default: text)'),
		json: 'Output as JSON (shorthand for --format json)',
	}
);

// Status, version, and doctor commands
registerSubcommands(program, {
	status: [
		'Check if the Maestro desktop app is running and reachable, and how long it has been up',
		undefined,
		status,
		{ json: true },
	],
	version: [
		"Show the running Maestro app's version, build commit hash, and uptime",
		undefined,
		(options) => version(cliVersion, options),
		{ json: true },
	],
	doctor: [
		'Diagnose CLI connectivity, version skew, and configuration',
		undefined,
		(options) => doctor(cliVersion, options),
		{ json: true },
	],
});

// Host & remote-host commands (Federation)
const HOST_DATA_DIR_DESC = 'Maestro data directory (default: resolved like the desktop app)';
registerGroup(
	program,
	'host',
	'Run the Maestro runtime detached, with no desktop app, and control it',
	{
		start: [
			'Start a detached host that serves this data directory over the bridge',
			{
				'--port <port>': 'Port to listen on (default: any free port)',
				'--foreground': 'Serve in this process instead of detaching (what the detached child runs)',
				'--stop-grace <seconds>':
					'On SIGTERM/SIGINT, wait this long for work in flight before stopping (default 30; 0 stops at once)',
				'--no-prevent-sleep':
					'macOS: let the Mac sleep even while work is in flight (default: caffeinate holds it awake)',
			},
			(options) => hostCmd.hostStart(options, cliVersion),
		],
		status: [
			'Report the host: pid, uptime, lock holder, Cue state, and work in flight',
			(options) => hostCmd.hostStatus(options),
		],
		'auto-drive [state]': [
			'Show or set (on | off) whether this host answers the finished turns of agents with Auto Drive on; off by default',
			(state: string | undefined, options) => hostCmd.hostAutoDrive(state, options),
		],
		'pianola [state]': [
			'Turn headless host Pianola on or off, or report its state (on | off | status)',
			(state: string | undefined, options) => hostCmd.hostPianola(state, options),
		],
		endpoint: [
			"Print this data directory's host endpoint (port, token, CLI secret) for Federation over SSH",
			undefined,
			(options) => hostCmd.hostEndpoint(options),
			{ json: 'Output as JSON, with the token and the CLI secret' },
		],
		stop: [
			'Stop the host (refuses while a turn, Auto Run or Cue run is in flight, unless --wait or --force)',
			{
				'--wait [seconds]':
					'Wait for work in flight to finish (default 300s), then stop; never forces',
				'--force': 'Stop even with work in flight; a run records how it ended first',
			},
			(options) => hostCmd.hostStop(options),
		],
	},
	{
		beforeOptions: (cmd) =>
			withDataDir(cmd, HOST_DATA_DIR_DESC).option('--dev', 'Use the development data directory'),
		json: true,
	}
);

const REMOTE_HOST_EACH_TIMEOUT: OptionMap = {
	'--timeout <seconds>': 'Give up on each SSH call after this many seconds (default 60)',
};
registerGroup(
	program,
	'remote-host',
	'Install, check, start, stop, and remove the maestro-cli host on an SSH remote (Federation)',
	{
		'status <ssh-remote>': [
			'Report whether Maestro is installed on the remote, whether its host runs, and the version skew',
			{ '--timeout <seconds>': 'Give up on the SSH call after this many seconds (default 60)' },
			(ref: string, options) => remoteHostCmd.remoteHostStatus(ref, options, cliVersion),
		],
		'install <ssh-remote>': [
			"Copy this maestro-cli to the remote (with Node.js and SQLite for the remote's platform), or upgrade an older one",
			{
				'--start': 'Start the host on the remote once the CLI is in place',
				'--force': 'Install even over a maestro-cli that Maestro did not install there',
				'--restart': 'Replace a running host on an older version: stop it, upgrade, start it',
				'--no-service':
					'Do not register the host with the remote service manager (systemd user unit, launchd agent)',
				'--timeout <seconds>': 'Give up on the install after this many seconds (default 600)',
			},
			(ref: string, options) => remoteHostCmd.remoteHostInstall(ref, options, cliVersion),
		],
		'start <ssh-remote>': [
			'Start the host on the remote (as the SSH user) when none runs, then report status',
			REMOTE_HOST_EACH_TIMEOUT,
			(ref: string, options) => remoteHostCmd.remoteHostStart(ref, options, cliVersion),
		],
		'stop <ssh-remote>': [
			'Stop the host on the remote and disable its boot service, so it does not come back after a reboot; the install and its data stay',
			{
				'--force': 'Stop even though agents live on the host (their data stays on the remote)',
				...REMOTE_HOST_EACH_TIMEOUT,
			},
			(ref: string, options) => remoteHostCmd.remoteHostStop(ref, options),
		],
		'uninstall <ssh-remote>': [
			"Stop the host, then remove its boot service and Maestro's own install under ~/.maestro; a maestro-cli Maestro did not install is left alone",
			{
				'--force': 'Remove even though agents live on the host (their data stays on the remote)',
				'--purge-data':
					"Also remove the host's data directory; refused while the host holds an agent",
				...REMOTE_HOST_EACH_TIMEOUT,
			},
			(ref: string, options) => remoteHostCmd.remoteHostUninstall(ref, options),
		],
	},
	{ json: true }
);

registerSubcommands(
	program,
	{
		'lift <agent>': [
			'Move an SSH remote agent, with its tabs, transcripts, provider sessions and queue, onto the host on its remote',
			{
				'--dry-run': 'Print what would move and what stays, then stop',
				'--with-env': 'Send secret env vars too (non-secret ones always move)',
			},
			(agent: string, options) => lift(agent, options),
		],
		'unlift [agent]': [
			"Move a hosted agent back from its host: an SSH agent again, with the host's tabs and transcripts; automatic moves then leave it alone",
			{
				'--all': 'Move every agent that is on a host back, one at a time, and report each one',
				'--offline': "Do not reach the host: restore from this machine's copy only",
				'--keep-host-copy': 'Leave the agent on the host too (it then has two owners)',
			},
			(agent: string | undefined, options) => {
				if (options.all && agent) {
					console.error('Pass an agent or --all, not both');
					process.exitCode = EXIT_INVALID_USAGE;
					return;
				}
				if (options.all) return unliftAll(options);
				if (!agent) {
					console.error('Name the agent to move back, or pass --all');
					process.exitCode = EXIT_INVALID_USAGE;
					return;
				}
				return unlift(agent, options);
			},
		],
	},
	{ json: true }
);

// Federation peer mirror - the peers the desktop mirrors in its Left Bar (FED-SSH-05)
const federation = registerGroup(
	program,
	'federation',
	'List and reconnect the Federation peers the desktop app mirrors in its Left Bar',
	{
		peers: [
			'List the peers the desktop mirrors, with connection state and agent count',
			(options) => fedCmd.federationPeers(options),
		],
	},
	{ json: true }
);

registerGroup(
	federation,
	'station',
	"Manage the desktop's linked station groups",
	{
		list: [
			'List linked stations and host groups with their IDs and connection and collapse state',
			undefined,
			(options) => fedCmd.federationStation({ action: 'stations' }, options),
			{ json: true },
		],
		...Object.fromEntries(
			(
				[
					['link', "Show a reachable host's agents in a station group"],
					['unlink', 'Remove a station group and its automatically added rows from this desktop'],
					['collapse', "Collapse a station's group in the Left Bar"],
					['expand', "Expand a station's group in the Left Bar"],
				] as const
			).map(([verb, desc]): [string, SubcommandEntry] => [
				`${verb} <remote-id>`,
				[
					desc,
					verb === 'collapse' || verb === 'expand'
						? { '--group <host-group-id>': 'Target a group on the station' }
						: undefined,
					(remoteId: string, options) =>
						fedCmd.federationStation(
							{ action: `${verb}-station`, remoteId, group: options.group },
							options
						),
					{},
				],
			])
		),
	},
	{ json: 'Output linked stations as JSON (for scripting)' }
);

const federationAutoCommand = withJson(
	federation
		.command('auto')
		.description(
			'Show what automatic Federation did, waits on, or needs from you, per SSH remote and SSH agent (exit 1 when something needs you)'
		)
).action((options) => fedCmd.federationAuto(options));

registerSubcommands(
	federationAutoCommand,
	{
		run: [
			'Run an automatic Federation pass now: start stopped hosts, install where SSH agents need one, and move agents that pass every check',
			(options) => fedCmd.federationAutoRun(options),
		],
	},
	{ json: true }
);

registerSubcommands(
	federation,
	{
		paired: [
			'List paired zero-SSH Federation stations with transport and enabled status',
			(options) => fedCmd.federationPaired(options),
		],
		'unpair <station-id>': [
			'Remove a paired zero-SSH Federation station, unlink it, and forget its saved credential',
			(stationId: string, options) => fedCmd.federationUnpair(stationId, options),
		],
		devices: [
			'List the computers paired with this one for Federation, and whether their browser tabs may use its network',
			(options) => fedCmd.federationDevices(options),
		],
		'network-access <device-id> <on|off>': [
			"Let a paired computer's browser tabs open pages through this computer's network, or stop it. On asks the person at this computer first",
			(deviceId: string, value: string, options) =>
				fedCmd.federationNetworkAccess(deviceId, value, options),
		],
		links: [
			'List the computers linked with this one, whether agents on both may reach each other, and the agents each shares',
			(options) => fedCmd.federationLinks(options),
		],
		'link-agents <computer-id> <on|off>': [
			'Let every agent here and every agent on a linked computer consult and delegate to each other, or stop it. Both computers must turn it on. On asks the person at this computer first',
			(linkId: string, value: string, options) =>
				fedCmd.federationLinkAgents(linkId, value, options),
		],
		agents: [
			'List every agent the mirrored hosts run, and which ones the Left Bar shows',
			{
				'--peer <peer>': 'Only this peer',
				'--not-added': 'Only the agents the Left Bar does not show yet',
			},
			(options) => fedCmd.federationAgents(options),
		],
		'add <agent>': [
			"Add a host's agent (peer:agent) to the Left Bar, the same as Add Hosted Agent. Remove it with remove-agent; the host keeps it",
			{
				'-g, --group <group>': 'Local group id or name for the row (default: ungrouped)',
				'--background': 'Add it without selecting it (Left Bar selection stays put)',
			},
			(agent: string, options) => fedCmd.federationAdd(agent, options),
		],
		'reconnect <peer>': [
			'Force the desktop to reconnect to a peer and reload its agent list',
			(peer: string, options) => fedCmd.federationReconnect(peer, options),
		],
		'providers <peer>': [
			'List AI providers detected on a connected Federation peer or station',
			(peer: string, options) => fedCmd.federationProviders(peer, options),
		],
		'models <peer> <provider>': [
			'List available models for a provider on a connected Federation peer or station',
			{
				'--refresh': 'Bypass the remote provider model cache',
			},
			(peer: string, provider: string, options) => fedCmd.federationModels(peer, provider, options),
		],
		conflicts: [
			"List hosted agents' settings that this machine and the host both changed (exit 1 while any wait)",
			(options) => fedCmd.federationConflicts(options),
		],
		'resolve <agent> <field>': [
			"Settle a settings conflict using its listed target: take the host's value, keep this machine's, or send a merged text",
			{
				'--take <side>': 'host or local',
				'--value <text>': 'A merged text to use instead (free-text fields only)',
			},
			(agent: string, field: string, options) => fedCmd.federationResolve(agent, field, options),
		],
	},
	{ json: true }
);

registerGroup(
	federation,
	'pair',
	'Discover and pair zero-SSH Federation stations',
	{
		status: [
			'Show current zero-SSH discovery and pairing status',
			(options) => fedCmd.federationPairStatus(options),
		],
		start: [
			'Start discovering remote Maestro hosts for zero-SSH pairing',
			{
				'--no-tailscale': 'Disable Tailscale discovery',
				'--lan': 'Enable LAN (mDNS) discovery',
			},
			(options) => fedCmd.federationPairStart(options),
		],
		stop: ['Stop zero-SSH discovery', (options) => fedCmd.federationPairStop(options)],
		'import <invitation>': [
			'Import a host invitation URL or string for zero-SSH pairing',
			(invitation: string, options) => fedCmd.federationPairImport(invitation, options),
		],
		'request <key>': [
			'Request pairing with a discovered candidate key',
			{
				'!--generation <n>': 'Discovery generation number from pair status',
				'!--name <name>': 'Display name for the paired station',
			},
			(key: string, options) => fedCmd.federationPairRequest(key, options),
		],
		'submit <pin>': [
			'Submit the pairing PIN displayed on the remote Maestro host',
			(pin: string, options) => fedCmd.federationPairSubmit(pin, options),
		],
		cancel: [
			'Cancel an in-progress zero-SSH pairing handshake',
			(options) => fedCmd.federationPairCancel(options),
		],
	},
	{ json: true }
);

// Groups+ gated option helpers
const GROUPS_PLUS_OPTION_KEYS = [
	'icon',
	'color',
	'parent',
	'clearIcon',
	'clearColor',
	'clearParent',
] as const;
const groupsPlusOption = (flags: string, description: string): Option =>
	new Option(flags, description).hideHelp(!encoreFlags.groupsPlus);
const withGroupsPlusGuard = (cmd: Command): void => {
	cmd.hook('preAction', (_command, action) =>
		requireEncoreForOptions('groupsPlus', action.opts(), GROUPS_PLUS_OPTION_KEYS)
	);
};

// Utility, agent CRUD, group CRUD, worktree, bookmark, focus, mode, and interrupt commands
registerSubcommands(
	program,
	{
		'install-command <provider>': [
			'Print the command that installs a provider CLI (e.g. codex) on this platform, for an agent whose CLI is missing',
			{
				'--platform <platform>': 'Target platform: darwin, linux, or win32 (default: this machine)',
			},
			(provider: string, options) => installCommand(provider, options),
		],
		'rollback [version]': [
			'List earlier Maestro releases you can roll back to, or download one (e.g. 1.0.3) so the next restart installs it',
			{
				'--prerelease':
					'Include beta and RC releases (default: the "Include pre-release updates" setting)',
			},
			(ver: string | undefined, options) => rollback(ver, options),
		],
		'completions <shell>': [
			'Print a shell completion script (bash, zsh, or fish)',
			undefined,
			(shell: string) => completions(program, shell),
			{ json: false },
		],
		reference: [
			'Print the full command reference (Markdown, or --format json)',
			{
				'--format <format>': 'Output format: md (default) or json',
				'--all': 'Include the commands of Encore Features that are switched off',
			},
			(options) => reference(program, options),
			{ json: false },
		],
		'create-agent <name>': [
			"Create a new agent in the Maestro desktop app. With --group, the agent starts from that group's defaults (see group-settings); flags you pass take precedence",
			{
				'-d, --cwd <path>':
					'Working directory for the agent (required, unless --group names a group whose defaults set one)',
				'-t, --type <type>': [`Agent type (${CREATE_AGENT_TYPES.join(', ')})`, 'claude-code'],
				'--kind <kind>': 'Session kind: agent (default) | conversation (Studio quick thread)',
				'-g, --group <id>':
					"Group to assign the agent to. The agent starts from the group's defaults (provider, model, environment variables, peers, ...), and every flag below overrides one",
				'--no-group-defaults':
					"Create a bare agent in --group, ignoring the group's defaults (no effect without --group)",
				'--nudge <message>':
					'Nudge message appended to every message you type (not to dispatch or automation)',
				'--auto-drive <instructions>':
					'What a model answers for you when a turn ends; "on" starts from a default',
				'--auto-drive-model <source>':
					"Model that reads the reply for Auto Drive: a `models assign` source (default: the auto-drive task's own)",
				'--new-session-message <message>': 'Message prefixed to first message in new sessions',
				'--custom-path <path>': 'Custom binary path for the agent',
				'--custom-args <args>': 'Custom CLI arguments for the agent',
				'+--env <KEY=VALUE>': 'Environment variable (repeatable)',
				'--model <model>':
					'Model override (e.g., sonnet, opus; "auto" lets the model router pick the tier and effort of each turn)',
				'--effort <level>': 'Effort/reasoning level override',
				'--cyber-access-program <program>':
					'Codex Cyber Access Program every turn requests: default (follow config.toml) | standard (Daybreak off) | daybreak_blue | daybreak_red (Codex agents only; Daybreak needs account enrollment)',
				'--context-window <size>': 'Context window size in tokens',
				'--provider-path <path>': 'Custom provider path',
				'--codex-transport <transport>':
					'Codex transport: app-server (default, streams reasoning and enables steering) | exec (Codex only)',
				'--control-mode <mode>':
					"Control Mode: current (default) | native (the provider's native protocol; local only)",
				'--ssh-remote <id-or-name>': 'SSH remote (ID or name) for remote execution',
				'--ssh-cwd <path>':
					'Working directory on the SSH remote (the agent runs there; defaults to --cwd)',
				'--station <peer-or-station-id>':
					'Create the agent on a federated station or peer (peer name, peer ID, or paired station ID)',
				'--sync-history-to-remote <bool>':
					'Sync history entries to .maestro/history/ on the remote host (true/false; requires --ssh-remote)',
				'--auto-run-folder <path>':
					'Path to the agent Auto Run / playbooks folder (overrides the default <cwd>/.maestro/playbooks)',
				'--gateway-url <url|none>':
					"Local Models gateway: an HTTP proxy this agent's provider traffic goes through, set as its base-URL variable at launch. Set the Maestro token proxy mode afterwards with update-agent --proxy-mode",
				'--model-source <target>':
					"Where this agent's model runs: provider (the default), or <source id>:<model> for a model on a Local Models source (maestro-server for the Maestro model server; ids from models endpoints list). The agent keeps its provider's CLI",
				'--model-source-context <tokens>':
					"Context size the harness is told a --model-source source has (at least 40960; default: the model's catalog context on the Maestro model server, elsewhere the context the source reports for the model, else 40960)",
				// The Peers tab of the New Agent dialog, spelled as on update-agent.
				'+--peer <agent:access>':
					'Set one explicit peer row (repeatable): <agent>:r (consult), :w (delegate), :rw, or :none (exclude the peer from a group, worktree or all-agents grant)',
				'+--peer-note <agent:text>':
					'Set the note on a peer row, the hint the agent reads for when to reach it (repeatable; needs a row)',
				'--group-peers <r|w|rw|off>':
					'Grant access to every other agent in the same group, resolved live',
				'--worktree-peers <r|w|rw|off>':
					"Grant access to the agent's worktree family, resolved live",
				'--all-peers <r|w|rw|off>':
					'Grant access to every other agent, including agents created later, resolved live',
				...focusOpts(
					'Create the agent without selecting it (Left Bar selection stays put)',
					'Select the new agent after creating it (default)'
				),
			},
			(name, options, command: Command) =>
				createAgent(name, {
					...options,
					// `--type` carries a default, so only its source says whether it was typed.
					typeExplicit: command.getOptionValueSource('type') !== 'default',
				}),
		],
		'duplicate-agent <agent>': [
			'Duplicate an agent with the same settings the Left Bar "Duplicate..." copies (read back with show agent <id>)',
			{
				'-n, --name <name>': 'Name for the copy (default: "<source name> (Copy)")',
				'-g, --group <id>': "Group ID or prefix for the copy (default: the source agent's group)",
				'-d, --cwd <path>':
					"Working directory for the copy (default: the source agent's; a remote path for an SSH agent)",
				...focusOpts(
					'Create the copy without selecting it (Left Bar selection stays put)',
					'Select the copy after creating it (default)'
				),
			},
			duplicateAgent,
		],
		'create-group <name>': [
			'Create a new group in the Maestro desktop app',
			{
				'-e, --emoji <emoji>': 'Emoji icon for the group',
				'@icon': groupsPlusOption(
					'--icon <icon-id>',
					'Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji'
				),
				'@color': groupsPlusOption(
					'--color <color>',
					'Label color as #RRGGBB, or a plugin color ID'
				),
				'@parent': groupsPlusOption('--parent <group-id>', 'Create inside this root group'),
			},
			createGroup,
			{ configure: withGroupsPlusGuard },
		],
		'remove-group <group-id>': [
			'Remove a group from the Maestro desktop app (agents inside are ungrouped, not deleted)',
			{ '-f, --force': 'Delete even if the group still has agents (ungroups them)' },
			removeGroup,
		],
		'rename-group <group-id> <new-name>': [
			'Rename a group in the Maestro desktop app',
			(groupId, newName, options) => renameGroup(groupId, newName, options),
		],
		'update-group <group-id>': [
			"Update a group's name, icon, color, parent, Left Bar visibility, or collapsed state in the Maestro desktop app",
			{
				'-n, --name <name>': 'New group name',
				'-e, --emoji <emoji>': 'Emoji icon for the group. Mutually exclusive with --icon',
				'@icon': groupsPlusOption(
					'--icon <icon-id>',
					'Built-in icon ID (folder, briefcase, rocket, ...) or a plugin icon ID. Mutually exclusive with --emoji'
				),
				'@color': groupsPlusOption(
					'--color <color>',
					'Label color as #RRGGBB, or a plugin color ID'
				),
				'@parent': groupsPlusOption('--parent <group-id>', 'Move the group inside this root group'),
				'--clear-emoji': 'Reset the emoji to the default folder',
				'@clearIcon': groupsPlusOption('--clear-icon', 'Remove the icon'),
				'@clearColor': groupsPlusOption('--clear-color', 'Remove the label color'),
				'@clearParent': groupsPlusOption('--clear-parent', 'Promote the group to the top level'),
				'--hide':
					'Park the group out of the Left Bar. Its agents stay reachable through search and the switcher',
				'--show': 'Bring a hidden group back into the Left Bar',
				'--collapse': 'Fold the group in the Left Bar so its agents are tucked away',
				'--expand': 'Unfold a collapsed group in the Left Bar',
			},
			(groupId, options) => updateGroup(groupId, options),
			{ configure: withGroupsPlusGuard },
		],
		'create-worktree': [
			'Create a new agent in a git worktree branched off an existing parent agent',
			{
				'!-a, --agent <id>':
					'Parent agent ID the worktree branches from (use "maestro-cli list agents" to find IDs)',
				'!-b, --branch <name>': 'Branch name for the worktree (created if it does not exist)',
				'--base-branch <name>':
					'Ref the new branch is based on when it does not yet exist (e.g. "rc" or "main"). Defaults to the parent repo HEAD.',
				'-m, --message <text>':
					'Optional initial prompt to dispatch to the new agent after creation',
				...focusOpts(
					'Create the agent without selecting it (Left Bar selection stays put)',
					'Select the new worktree agent after creating it (default)'
				),
			},
			createWorktree,
		],
		'remove-agent <agent-id>': [
			"Remove an agent from the Maestro desktop app, or, given peer:agent, from that peer's host",
			{ '--force': 'Remove it even while it runs a turn (the turn stops and its answer is lost)' },
			removeAgent,
		],
		'update-agent <agent-id>': [
			"Update an existing agent's group, working directory, and per-agent settings",
			{
				'-g, --group <id>':
					'Move the agent to this group (use "none" to ungroup; supports partial IDs)',
				'-d, --cwd <path>':
					"Change the agent's working directory (resolved to absolute; agent must be stopped)",
				'--ssh-remote <id-or-name>':
					'Set the SSH remote (ID or name) for remote execution (use "none" to revert to local; agent must be stopped)',
				'--ssh-cwd <path>': 'Working directory override on the SSH remote',
				'--sync-history-to-remote <bool>':
					'Sync history entries to .maestro/history/ on the remote host (true/false)',
				'--nudge <message>':
					'Nudge message appended to every message you type (not to dispatch or automation; empty string clears)',
				'--auto-drive <instructions>':
					'What a model answers for you when a turn ends, or "on" / "off" (empty string removes it)',
				'--auto-drive-model <source>':
					'Model that reads the reply for Auto Drive: a `models assign` source, or "default" for the auto-drive task\'s own',
				'--peer-description <text>':
					"This agent's specialty advertised to its peers (empty string clears)",
				'--new-session-message <message>':
					'Message prefixed to the first message of new sessions (empty string clears)',
				'--custom-path <path>': 'Override the agent binary path (empty string clears)',
				'--custom-args <args>': 'Custom CLI arguments for the agent (empty string clears)',
				'+--env <KEY=VALUE>': 'Set an environment variable (repeatable; replaces the env map)',
				'--clear-env': 'Clear all per-agent environment variables',
				'--gateway-url <url|none>':
					'Local Models gateway: an HTTP proxy this agent\'s provider traffic goes through, set as its base-URL variable at launch ("none" clears)',
				'--model-source <target>':
					"Where this agent's model runs: provider (its provider's own model; clears a target), or <source id>:<model> for a model on a Local Models source (maestro-server for the Maestro model server; ids from models endpoints list). Check it with agent test-run-on",
				'--model-source-context <tokens>':
					"Context size the harness is told the model source has (at least 40960). Alone, it changes the context of the agent's current model source",
				'--proxy-mode <mode>':
					'Maestro token proxy for this agent: off | passthrough | compress | compress-early. Any mode but off points the gateway at the proxy; off clears it. compress shortens a tool result after the model has read it once; compress-early shortens it before, so the model works from the shortened output (requires the desktop app)',
				'--proxy-retrieval <on|off>':
					'Whether the model of this agent may ask the Maestro token proxy for the original lines of a tool result it shortened (the retrieve_compressed_original tool). On by default, and used only while the proxy mode is compress or compress-early: compress-early then cuts long command output to an excerpt. Read it with show agent (requires the desktop app)',
				'+--tier <tier=target>':
					"Where a low, medium or high task of this agent launches (repeatable): low=<source id>:<model>, high=provider:<model>, medium=provider (the provider, on the agent's own model), or low=default to follow the harness default again. Read them with show agent",
				'--background-requests <target>':
					"Where the Maestro token proxy sends this agent's side requests (titles, summaries): <source id>:<model> for a model on a source that serves the Anthropic Messages route, or none. Claude Code agents on the token proxy only",
				'--system-one <on|off>':
					'Whether this agent may ask System One with maestro-cli s1: off switches it off for this agent only, on follows "Let agents use System One" (default on)',
				// The Peers tab. An agent is named by id, unique id prefix, or display name.
				'+--peer <agent:access>':
					'Set one explicit peer row (repeatable): <agent>:r (consult), :w (delegate), :rw, or :none (exclude the peer from a group, worktree or all-agents grant)',
				'+--peer-note <agent:text>':
					'Set the note on a peer row, the hint the agent reads for when to reach it (repeatable; needs a row, empty text clears)',
				'+--remove-peer <agent>':
					'Delete a peer row (repeatable). Not the same as :none: a deleted row lets the group and worktree grants apply again',
				'--group-peers <r|w|rw|off>':
					'Grant access to every other agent in the same group, resolved live (off clears)',
				'--worktree-peers <r|w|rw|off>':
					"Grant access to the agent's worktree family: parent, sibling and child worktrees, resolved live (off clears)",
				'--all-peers <r|w|rw|off>':
					'Grant access to every other agent, including agents created later, resolved live (off clears)',
				'--model <model>':
					'Model override (e.g. sonnet, opus; "auto" lets the model router pick per turn; empty string clears)',
				'--effort <level>': 'Effort/reasoning level override (empty string clears)',
				'--cyber-access-program <program>':
					'Codex Cyber Access Program every turn requests: default (clears; follow config.toml) | standard (Daybreak off) | daybreak_blue | daybreak_red (Codex agents only; Daybreak needs account enrollment)',
				'--context-window <size>': 'Context window size in tokens (0 or "none" clears)',
				'--token-source <mode>':
					'Claude token source: api | tui | dynamic (Claude Code agents only)',
				'--maestro-p-path <path>': 'Override the maestro-p binary path (empty string clears)',
				'--codex-transport <transport>':
					'Codex transport: app-server (default, streams reasoning and enables steering) | exec (Codex only)',
				'--control-mode <mode>':
					"Control Mode: current (default) | native (the provider's native protocol; local only)",
				'--bookmark <bool>': 'Bookmark the agent in the Left Bar (true/false)',
				'--browser-tunnel <bool>':
					'Load the browser tabs of a remote or hosted agent through its machine, so localhost is that machine (true/false, default true)',
				// Agent Resilience and the rest of the Edit Agent dialog.
				'--retry-on-availability <bool>':
					'Agent Resilience: resend a turn the provider refused as overloaded (true/false; "default" drops the choice, which is on)',
				'--retry-on-token-exhaustion <bool>':
					'Agent Resilience: resend a turn refused for a spent quota once it resets (true/false; "default" drops the choice, which is on)',
				'--codex-auto-reset <bool>':
					'Spend a Codex rate-limit reset credit when the quota is exhausted (true/false; "default" drops the choice; Codex only)',
				'--codex-keep-alive <bool>':
					'Renew this agent\'s Codex login while it is idle (true/false; "default" drops the choice, which is on; Codex only)',
				'+--additional-dir <path[:access]>':
					'A directory outside the working directory the agent may use (repeatable; replaces the list): <path> is read-only, <path>:rw adds write',
				'--clear-additional-dirs': 'Remove every additional directory',
				'+--env-park <KEY>':
					'Switch an environment variable off without deleting it (repeatable): kept and editable, never spawned with',
				'+--env-unpark <KEY>': 'Switch a parked environment variable back on (repeatable)',
				'--share-history-to-project-dir <bool>':
					"Mirror History entries into the local project's .maestro/history/ (true/false; for an agent another Maestro controls; agent must be stopped)",
				'--kind <kind>':
					'Session kind: agent | conversation (use "agent" to promote a thread to a long-lasting agent)',
				'--archive': 'Archive a Studio thread (stops running work, keeps history restorable)',
				'--unarchive': 'Restore an archived Studio thread',
				'--provider <type>':
					'Switch to another provider; tabs keep their transcripts and start fresh conversations there',
				'--convert':
					'With --provider: also convert owned conversations and selected project knowledge (opt-in; implied by the translation options below)',
				'--project-resources': 'Install native project resources and add local git exclude entries',
				'--force': 'Alias for --accept-translation-limitations',
				'--dry-run': 'Plan provider migration without native writes (requires --provider)',
				'--accept-translation-limitations':
					'Accept the reported unverified or partial conversion limitations',
				'--migration <action>': 'Migration operation: plan | apply | status | recover | rollback',
				'--migration-plan <id>': 'Use the reviewed plan or inspect/recover a specific operation ID',
				'+--translation-resource <path>':
					'Select one user-level resource (repeatable; no account-global import)',
			},
			updateAgent,
		],
		'rename-agent <agent-id> <new-name>': [
			'Rename an agent in the Maestro desktop app',
			(agentId, newName, options) => renameAgent(agentId, newName, options),
		],
		'bookmark <agent-id>': [
			"Bookmark an agent (pins it to the Left Bar's Bookmarks section)",
			(agentId, options) => setBookmark(agentId, true, options),
		],
		'unbookmark <agent-id>': [
			"Remove an agent's bookmark",
			(agentId, options) => setBookmark(agentId, false, options),
		],
		'focus-agent <agent-id>': [
			'Focus (select) an agent in the Maestro desktop UI',
			{
				'--tab <tab>':
					'Also focus this AI tab of the agent: its ID, a unique ID prefix, or its name',
			},
			(agentId, options) => focusAgent(agentId, options),
		],
		'switch-mode <agent-id> <mode>': [
			'Switch an agent between "ai" and "terminal" mode',
			focusOpts(
				'Refuse the switch if the agent is the one on screen, rather than changing what the user is looking at',
				'Switch even when the agent is the one on screen (default)'
			),
			(agentId, mode, options) => switchMode(agentId, mode, options),
		],
		'interrupt <agent-id>': [
			"Stop an agent's running turn (every busy tab, like the Stop pill), or one tab's with --tab",
			{ '--tab <tab-id>': 'Stop only this tab (exact id, unique prefix, or "active")' },
			(agentId, options) => interrupt(agentId, options),
		],
		'clear-error <agent-id>': [
			"Clear an agent's errors on every tab, like Clear Error in the Left Bar right-click menu",
			(agentId, options) => clearError(agentId, options),
		],
	},
	{ json: true }
);

// Delegation commands - the fleet's peer relationships read as one graph, the
// model the Delegation Graph draws. Read only: an edge is written with
// `update-agent --peer` / `--remove-peer`, and `open delegation-graph` shows
// the canvas.
registerGroup(
	program,
	'delegation',
	'Read which agents may consult or delegate to which (the Delegation Graph)',
	{
		graph: [
			'Print the Delegation Graph: every agent, whom it may consult or delegate to, and who reaches it',
			{
				'-g, --group <id>':
					'Only one agent group, and the agents outside it that an edge joins to it',
			},
			delegationGraph,
			{ json: 'Output the graph model (nodes and edges) as JSON' },
		],
	}
);

// Group settings commands - the Group Settings dialog: the defaults a new agent
// created in a group starts with (copy-at-create; never a runtime layer), and
// the group's pill label. `group-settings` reads, `update-group-settings` writes.
// `run-group-lifecycle` runs a group's Onboarding or Offboarding prompt now, on
// one agent of the group: Group Settings > Lifecycle > "Run now on an agent...".
// It writes nothing, and an Offboarding run removes nothing.
registerSubcommands(
	program,
	{
		'group-settings <group-id>': [
			"Show a group's defaults (what a new agent in it starts with) and its Left Bar pill label",
			(groupId, options) => groupSettings(groupId, options),
		],
		'update-group-settings <group-id>': [
			"Set a group's defaults for new agents and its pill label (requires the desktop app). Existing agents change only with --publish",
			{
				'--provider <type>':
					'Default provider for new agents (use "none" for no default; switching resets the profile\'s provider-bound values)',
				'-d, --cwd <path>': 'Default working directory (empty string clears)',
				'--nudge <message>': 'Nudge message appended to every message (empty string clears)',
				'--auto-drive <instructions>':
					'What a model answers for you when a turn ends, or "on" / "off" (empty string removes it)',
				'--auto-drive-model <source>':
					'Model that reads the reply for Auto Drive: a `models assign` source, or "default" for the auto-drive task\'s own',
				'--new-session-message <message>':
					'Message prefixed to the first message of new sessions (empty string clears)',
				'--custom-path <path>': 'Override the agent binary path (empty string clears)',
				'--custom-args <args>': 'Custom CLI arguments for the agent (empty string clears)',
				'+--env <KEY=VALUE>': 'Set an environment variable (repeatable; replaces the env map)',
				'--clear-env': 'Clear all environment variable defaults',
				'--gateway-url <url|none>':
					'Local Models gateway URL ("none" clears). Not combinable with --proxy-mode',
				'--model-source <target>':
					'Where new agents run their model: provider, or <source id>:<model> on a Local Models source',
				'--model-source-context <tokens>':
					'Context size the harness is told the model source has (at least 40960)',
				'--proxy-mode <mode>':
					'Maestro token proxy for new agents: off | passthrough | compress | compress-early',
				'+--tier <tier=target>':
					'Where a low, medium or high task launches (repeatable): low=<source id>:<model>, high=provider:<model>, medium=provider, or low=default',
				'--background-requests <target>':
					'Where the token proxy sends side requests: <source id>:<model>, or none',
				'--system-one <on|off>':
					'Whether new agents may ask System One: off switches it off for them',
				'+--peer <agent:access>':
					'Set one explicit peer row (repeatable): <agent>:r, :w, :rw, or :none',
				'+--peer-note <agent:text>':
					'Set the note on a peer row (repeatable; needs a row, empty text clears)',
				'+--remove-peer <agent>': 'Delete a peer row (repeatable). Not the same as :none',
				'--group-peers <r|w|rw|off>': 'Grant access to every other agent in the same group',
				'--worktree-peers <r|w|rw|off>': "Grant access to the agent's worktree family",
				'--all-peers <r|w|rw|off>': 'Grant access to every other agent',
				'--model <model>': 'Default model ("auto" lets the model router pick; empty string clears)',
				'--effort <level>': 'Default effort/reasoning level (empty string clears)',
				'--context-window <size>': 'Default context window in tokens (0 or "none" clears)',
				'--token-source <mode>':
					'Claude token source: api | tui | dynamic (needs the Claude Code provider)',
				'--maestro-p-path <path>': 'Override the maestro-p binary path (empty string clears)',
				'--codex-transport <transport>':
					'Codex transport: exec | app-server (needs the Codex provider)',
				'--ssh-remote <id>':
					'Default SSH remote for new agents, by id or name (use "none" for local execution)',
				'--ssh-cwd <path>': 'Working directory override on the SSH remote',
				'--sync-history-to-remote <bool>':
					'Sync history entries to .maestro/history/ on the remote host (true/false)',
				'--short-label <text>':
					"Text for the pill drawn beside the group's bookmarked agents, at most 12 characters (empty string returns to the automatic abbreviation). Display only: never copied or published",
				'--lead <agent|none>':
					'Set the Group Lead: a member agent (id, id prefix or name), or "none" for no lead. A property of the group: never copied or published',
				'--clear':
					'Remove the defaults entirely. Does not touch --short-label, which is group display state and not an agent default. Cannot be combined with other defaults or --publish',
				'--publish':
					"Also write this call's changes into the agents already in the group (provider, working directory and SSH remote are never written; env vars merge by key, lists replace). Needs --yes unless you answer a prompt",
				'--yes': 'Confirm a --publish without asking',
				'--onboarding <on|off|clear>':
					'Onboarding: the prompt the group runs when an agent joins it. on/off keeps the prompt; clear removes the hook',
				'--onboarding-prompt <text|@file>':
					'The Onboarding prompt ({{VARIABLES}} allowed). @path reads it from a file',
				'--onboarding-events <list>':
					'Which agents fire Onboarding, comma separated: agent, worktree',
				'--onboarding-runs-in <self|agent>':
					'The agent that runs the Onboarding prompt: self (the agent itself) or another agent by id or name',
				'--onboarding-tab <name>': 'Tab name the Onboarding prompt runs in (empty string resets)',
				'--onboarding-tier <default|low|medium|high>': 'Model tier the Onboarding turn runs at',
				'--offboarding <on|off|clear>':
					'Offboarding: the prompt the group runs when an agent leaves it. on/off keeps the prompt; clear removes the hook',
				'--offboarding-prompt <text|@file>':
					'The Offboarding prompt ({{VARIABLES}} allowed). @path reads it from a file',
				'--offboarding-events <list>':
					'Which agents fire Offboarding, comma separated: agent, worktree',
				'--offboarding-runs-in <self|agent>':
					'The agent that runs the Offboarding prompt: self (the agent itself) or another agent by id or name',
				'--offboarding-tab <name>': 'Tab name the Offboarding prompt runs in (empty string resets)',
				'--offboarding-tier <default|low|medium|high>': 'Model tier the Offboarding turn runs at',
				'--offboarding-timeout <minutes>':
					'Minutes removal waits for the Offboarding turn before it goes ahead (1-60, empty string resets to 5)',
			},
			(groupId, options) => updateGroupSettings(groupId, options),
		],
		'run-group-lifecycle <group-id> <stage>': [
			"Run a group's Onboarding or Offboarding prompt now on one of its agents (requires the desktop app). Removes nothing",
			{ '!-a, --agent <id>': 'The agent the prompt is about (it must be in the group)' },
			(groupId, stage, options) => runGroupLifecycle(groupId, stage, options),
		],
	},
	{ json: true }
);

// Agent verbs that act on one agent and are not a setting of it.
registerGroup(
	program,
	'agent',
	'Act on one agent',
	{
		'test-run-on <agent-id>': [
			"Send one short read-only turn through the agent's harness on its model source and report the reply (requires the desktop app)",
			(agentId, options) => agentTestRunOn(agentId, options),
		],
		'footprint [agent-id]': [
			"Audit what could be adding to an agent's prompt: instruction files, memory, skills and MCP servers on disk (size estimates, activation unknown), and the text Maestro's settings add (sized as configured now, delivery unknown). For a local Claude Code agent, also measures what its recent sessions loaded at their start and what went unused. Read only; counts nothing as savings. Defaults to the agent this runs under",
			{ '--days <n>': 'Days of sessions the measured part covers, 1 to 90 (default: 7)' },
			(agentId, options) => agentFootprint(agentId, options),
		],
	},
	{ json: true }
);

// Live mode commands - the Left Bar LIVE pill and its Remote Control row
registerGroup(
	program,
	'live',
	'Read or switch Live mode (the web interface other devices on the network can open)',
	{
		status: [
			'Show whether Live mode is on, its web interface URL, and Remote Control',
			(options) => liveCmd.liveStatus(options),
		],
		on: [
			'Turn Live mode on, as the LIVE pill does (no-op when already on; answers with the status)',
			{
				'--tunnel': 'Also start Remote Control (the Cloudflare tunnel; needs cloudflared)',
				'--background': 'Accepted for uniformity; Live mode moves no view',
			},
			(options) => liveCmd.liveOn(options),
		],
		off: [
			'Turn Live mode off and stop Remote Control, as the LIVE pill does (no-op when already off)',
			{ '--background': 'Accepted for uniformity; Live mode moves no view' },
			(options) => liveCmd.liveOff(options),
		],
		'disconnect-all': [
			'Cut off everyone who has the web link, as the Remote Control modal\'s "Disconnect Everyone" does: new access token, all browsers and voice devices disconnected, Web Login sessions ended',
			(options) => liveCmd.liveDisconnectAll(options),
		],
		'tunnel <state>': [
			'Start (on) or stop (off) Remote Control, the Cloudflare tunnel to the web interface. "on" needs Live mode on.',
			(state, options) => liveCmd.liveTunnel(state, options),
		],
		'tunnel-config': [
			'Show, set, or clear your own Cloudflare tunnel, so the remote URL stays the same across restarts. No options shows it.',
			{
				'--hostname <host>': 'Public hostname routed to the tunnel (e.g. maestro.example.com)',
				'--token <token>':
					'Tunnel token from the Cloudflare dashboard (visible in `ps`; prefer --token-file)',
				'--token-file <path>': 'Read the tunnel token from a file',
				'--name <tunnel>': 'Name or UUID of a tunnel made with `cloudflared tunnel create`',
				'--clear': 'Forget the named tunnel and go back to quick tunnels',
			},
			(options) => liveCmd.liveTunnelConfig(options),
		],
		'stable-link [action]': [
			'One fixed Remote Control address through runmaestro.ai, free and with no account: "on", "off" (runmaestro.ai forgets it), or "rotate" (new link, the old one stops working). No action shows it.',
			(action, options) => liveCmd.liveStableLink(action, options),
		],
		'https [state]': [
			'Also serve the web interface over HTTPS on the local network, with a self-signed certificate: "on" or "off". No argument shows it.',
			{ '--port <port>': 'HTTPS port (default 8443); alone, it moves HTTPS to this port' },
			(state, options) => liveCmd.liveHttps(state, options),
		],
	},
	{ json: true }
);

// Tab commands - manage an agent's AI tabs in the desktop app.
const tab = program
	.command('tab')
	.alias('tabs')
	.description("Manage an agent's tabs in the desktop app");
const tabTargetOptions = (cmd: Command): Command =>
	withJson(withAgentOption(cmd, 'Whose active tab, when <tab-id> is "active"'));

function tabBoolArg(value: string, label: string): boolean {
	try {
		return parseCliBool(value, label);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return exitWith(ExitCode.GeneralError);
	}
}

registerSubcommands(
	tab,
	{
		new: [
			'Open a new tab for an agent (optionally seeded with a prompt)',
			{
				...agentOpt('Target agent ID', { required: true }),
				'-p, --prompt <text>': 'Seed the new AI tab with this prompt',
				...focusOpts(
					'Create the tab without moving the view (agent and tab stay put)',
					'Switch to the new tab after creating it (default)'
				),
			},
			(options) => tabCmd.tabNew(options),
		],
	},
	{ json: true }
);

registerSubcommands(
	tab,
	{
		'close <tab-id>': [
			'Close a tab (owning agent is resolved automatically)',
			(tabId, options) => tabCmd.tabClose(tabId, options),
		],
		'rename <tab-id> <new-name>': [
			'Rename a tab',
			(tabId, newName, options) => tabCmd.tabRename(tabId, newName, options),
		],
		'delete-message <tab-id> <message-id>': [
			"Delete a message you sent and the reply after it, from the tab and the agent's context (a hosted agent's on its host, for every client)",
			(tabId, messageId, options) => tabCmd.tabDeleteMessage(tabId, messageId, options),
		],
		'star <tab-id>': ['Star a tab', (tabId, options) => tabCmd.tabStar(tabId, true, options)],
		'unstar <tab-id>': ['Unstar a tab', (tabId, options) => tabCmd.tabStar(tabId, false, options)],
		'unread <tab-id>': [
			'Mark a tab unread (flags it for the human in the tab bar)',
			(tabId, options) => tabCmd.tabUnread(tabId, true, options),
		],
		'read <tab-id>': [
			"Clear a tab's unread marker",
			(tabId, options) => tabCmd.tabUnread(tabId, false, options),
		],
		'save-to-history <tab-id> <bool>': [
			"Enable/disable synopsizing this tab's completions into History (true/false)",
			(tabId, bool, options) =>
				tabCmd.tabSaveToHistory(tabId, tabBoolArg(bool, 'save-to-history'), options),
		],
		'show <tab-id>': [
			"Show one tab's settings (model, effort, cyber access, thinking, access, history)",
			(tabId, options) => tabCmd.tabShow(tabId, options),
		],
		'thinking <tab-id> <mode>': [
			'Set the thinking display: off, on, sticky, or cycle',
			(tabId, mode, options) => {
				const v = String(mode).trim().toLowerCase();
				if (v !== 'cycle' && asThinkingMode(v) === undefined) {
					console.error(`Invalid mode "${mode}". Use off, on, sticky, or cycle.`);
					exitWith(ExitCode.GeneralError);
				}
				return tabCmd.tabThinking(tabId, v as ThinkingMode | 'cycle', options);
			},
		],
		'read-only <tab-id> <bool>': [
			'Put the tab in read-only/plan mode so the agent cannot modify files',
			(tabId, bool, options) => tabCmd.tabReadOnly(tabId, tabBoolArg(bool, 'read-only'), options),
		],
		'model <tab-id> <model>': [
			'Override the model for this tab ("inherit" clears the override; "auto" lets the model router pick the tier and effort of each turn)',
			(tabId, model, options) =>
				tabCmd.tabModel(tabId, isInheritValue(model) ? null : model, options),
		],
		'model-source <tab-id> <source>': [
			'Run this tab on a model source: <source id>:<model> (Ollama, LM Studio, the Maestro server), "provider" for its provider\'s own models, or "inherit" to follow the agent\'s model source',
			{
				'--context <tokens>':
					'Context size for a source model (default: where the picker starts it)',
			},
			(tabId, source, options) =>
				tabCmd.tabModelSource(tabId, isInheritValue(source) ? null : source, options),
		],
		'effort <tab-id> <level>': [
			'Override the effort/reasoning level for this tab ("inherit" clears it)',
			(tabId, level, options) =>
				tabCmd.tabEffort(tabId, isInheritValue(level) ? null : level, options),
		],
		'cyber-access <tab-id> <program>': [
			'Override the Codex Cyber Access Program for this tab: standard (Daybreak off) | daybreak_blue | daybreak_red ("inherit" clears it)',
			(tabId, value, options) => {
				const program = isInheritValue(value) ? null : parseCodexCyberAccessInput(value);
				if (program === undefined) {
					console.error(
						`Invalid program "${value}". Use standard, daybreak_blue, daybreak_red, or inherit.`
					);
					process.exit(1);
				}
				return tabCmd.tabCyberAccess(tabId, program, options);
			},
		],
		'enter-to-send <tab-id> <bool>': [
			'Per-tab send key: true = Enter, false = Cmd+Enter, "inherit" = global setting',
			(tabId, bool, options) =>
				tabCmd.tabEnterToSend(
					tabId,
					isInheritValue(bool) ? null : tabBoolArg(bool, 'enter-to-send'),
					options
				),
		],
		'move <tab-id> <position>': [
			'Move a tab to a position in its agent\'s tab bar (0-based, or "first"/"last")',
			(tabId, position, options) => tabCmd.tabMove(tabId, position, options),
		],
	},
	{ beforeOptions: tabTargetOptions }
);

// Read-only: the CLI half of the Tab Cleanup Suggestions modal. It prints what
// the Tab cleanup assignment suggests and the verb that applies each one.
registerSubcommands(
	tab,
	{
		'suggest-cleanup': [
			'Suggest tabs to close, snooze, or wake across every agent (read-only; uses the Tab cleanup Local Models assignment)',
			tabSuggestCleanup,
		],
	},
	{ json: true }
);

// Refresh Session from Disk belongs to Native Workbench (Encore-gated).
tabTargetOptions(
	encoreCommand(tab, 'refresh <tab-id>', 'ompWorkbench', encoreFlags).description(
		'Reload a tab from its provider session on disk, after turns that ran outside Maestro (Refresh Session from Disk)'
	)
).action((tabId, options) => tabCmd.tabRefresh(tabId, options));

registerSubcommands(
	tab,
	{
		closed: [
			'List the closed tabs an agent can reopen, newest first (index 0 = Cmd+Shift+T)',
			{ '--all': "Every agent's closed tabs, grouped by agent (agents with none are left out)" },
			(options) => tabCmd.tabClosed(options),
		],
		reopen: [
			'Reopen a closed tab (default: the newest, as Cmd+Shift+T) and print its tab id',
			{
				'--index <n>': 'Position from "tab closed" (0 = newest)',
				'--tab <tab-id>': 'The id the tab had when it was closed (exact or unique prefix)',
				...focusOpts(
					'Restore the tab without moving the view (agent and tab stay put)',
					'Switch to the restored tab (default)'
				),
			},
			(options) => tabCmd.tabReopen(options),
		],
	},
	{
		beforeOptions: (cmd) =>
			withAgentOption(cmd, 'Whose closed tabs (default: the agent selected in the desktop)'),
		json: true,
	}
);

registerGroup(
	tab,
	'pins',
	"Read and change an AI tab's pinned messages (default: list them)",
	{
		list: [
			"List a tab's pinned messages in transcript order",
			undefined,
			(options) => tabCmd.tabPinsList(options),
			{ commandOptions: { isDefault: true } },
		],
		'add [message-id]': [
			'Pin a message by transcript entry id, or the newest one with --last',
			{ '--last <who>': 'Pin the newest message of this kind: user or agent' },
			(messageId, options) => tabCmd.tabPinsAdd(messageId, options),
		],
		'remove <pin-id>': [
			'Unpin a message (pin id: exact or unique prefix)',
			(pinId, options) => tabCmd.tabPinsRemove(pinId, options),
		],
		'rename <pin-id> [label...]': [
			"Rename a pin; no label restores the message's own first line",
			(pinId, label, options) => tabCmd.tabPinsRename(pinId, label, options),
		],
		show: [
			'Open the pin panel over the tab (selects the agent and the tab)',
			(options) => tabCmd.tabPinsShow(options),
		],
	},
	{
		beforeOptions: (cmd) =>
			withJson(
				withAgentOption(
					cmd.option(
						'-t, --tab <tab-id>',
						'The AI tab (exact, unique prefix, or "active"; default: active)'
					),
					'Whose active tab, when the tab is "active"'
				)
			),
	}
);

registerGroup(
	tab,
	'refusals',
	'Steps the model declined in an AI tab, and the follow-up to the Refusal model (default: list them)',
	{
		list: [
			"List a tab's declined steps, oldest first",
			undefined,
			(options) => tabCmd.tabRefusalsList(options),
			{ commandOptions: { isDefault: true } },
		],
		'preview [step-id]': [
			'Show what asking the Refusal model for a step would send, and send nothing (default: the newest open step)',
			{
				'--note <text>':
					'End the message with this line, such as where to send the result (up to 2000 characters)',
			},
			(stepId, options) => tabCmd.tabRefusalsPreview(stepId, options),
		],
		'ask [step-id]': [
			'Ask the Refusal model for a declined step (default: the newest open step)',
			{
				'--note <text>':
					'End the message with this line, such as where to send the result (up to 2000 characters)',
				'--if-latest':
					'Send only when nothing was sent in the tab after the step was declined; else exit 1',
			},
			(stepId, options) => tabCmd.tabRefusalsAsk(stepId, options),
		],
		'dismiss [step-id]': [
			'Dismiss the offer for a declined step (default: the newest open step)',
			(stepId, options) => tabCmd.tabRefusalsDismiss(stepId, options),
		],
	},
	{
		beforeOptions: (cmd) =>
			withJson(
				withAgentOption(
					cmd.option(
						'-t, --tab <tab-id>',
						'The AI tab (exact, unique prefix, or "active"; default: active)'
					),
					'Whose active tab, when the tab is "active"'
				)
			),
	}
);

registerSubcommands(
	tab,
	{
		'compact [tab-id]': [
			'Context: Compact - summarize a tab into a new tab beside it (default: the active tab) and print its id',
			focusOpts(
				'Keep the source tab selected (no view change, no toast)',
				'Switch to the compacted tab (default)'
			),
			(tabId, options) => tabCmd.tabCompact(tabId, options),
		],
		'continuity [tab-id]': [
			'Preview what a continuation of a tab must keep (default: the active tab): its constraints, pending work, verified results and failures with sources, what is unknown, and signals (repeated calls, readiness). Read only: starts no turn and changes nothing',
			(tabId, options) => tabCmd.tabContinuity(tabId, options),
		],
		'translate [tab-id]': [
			"Inspect a tab's context translation, or override what its next send does by itself (default: the active tab): the plan it would convert with. --apply converts it now",
			{
				'--apply': 'Commit the translation (default: plan only, nothing changes)',
				'--accept-translation-limitations':
					'With --apply: accept the warnings the plan lists (the review checkbox)',
				'--migration-plan <id>': 'With --apply: the reviewed plan id the plan printed',
				'--continue <transcript|fresh>':
					'Carry the conversation as plain text ahead of the next message instead of converting it, or start fresh, which drops it',
				'--provider <type>':
					"Translate to this provider (default: what the tab's next queued message runs on, else the tab's provider)",
			},
			(tabId, options) => tabCmd.tabTranslate(tabId, options),
		],
		'merge [tab-id]': [
			"Context: Merge Into - send a tab's transcript, verbatim, into another agent's tab (default: the active tab)",
			{
				'!--into <agent>': 'The agent whose tab receives the context',
				'--target-tab <tab-id>': "The tab that receives it (default: that agent's active tab)",
				'--new-agent':
					'Combine both tabs into a new agent and print its id; neither tab changes, and the context goes with its first message',
				...focusOpts(
					'Stay put; the context waits on the target tab and sends when that tab is opened',
					'Jump to the target tab, which sends the context, or to the new agent (default)'
				),
			},
			(tabId, options) => tabCmd.tabMerge(tabId, options),
		],
		'transfer [tab-id]': [
			"Context: Send to Agent - open a new tab in another agent carrying this tab's transcript, verbatim",
			{
				'!--to <agent>': 'The agent that gets the new tab',
				...focusOpts(
					'Add the tab without selecting it or the agent',
					'Jump to the new tab (default)'
				),
			},
			(tabId, options) => tabCmd.tabTransfer(tabId, options),
		],
	},
	{ beforeOptions: tabTargetOptions }
);

const federationOption = (): Option =>
	new Option(
		'--federation <on|off>',
		'Look for a Maestro host on this remote (on, the default) or never (off)'
	);
const keepTurnsOption = (): Option =>
	new Option(
		'--keep-turns <on|off>',
		'Keep a turn running on this remote when the connection drops, and pick it up again (off, the default)'
	);

// SSH remote, logs, canary, and harness-rules commands
registerSubcommands(
	program,
	{
		'create-ssh-remote <name>': [
			'Create a new SSH remote configuration',
			{
				'!-H, --host <host>': 'SSH hostname or IP (or SSH config Host pattern with --ssh-config)',
				'-p, --port <port>': 'SSH port (default: 22)',
				'-u, --username <user>': 'SSH username',
				'-k, --key <path>': 'Path to private key file',
				'+--env <KEY=VALUE>': 'Remote environment variable (repeatable)',
				'+--ssh-option <KEY=VALUE>':
					'Extra ssh -o option, e.g. ProxyCommand=... or ConnectTimeout=45 (repeatable)',
				'--ssh-config': 'Use ~/.ssh/config for connection settings (host becomes Host pattern)',
				'--disabled': 'Create in disabled state',
				'@federation': federationOption(),
				'@keepTurns': keepTurnsOption(),
				'--set-default': 'Set as the global default SSH remote',
			},
			createSshRemote,
		],
		'update-ssh-remote <remote-id>': [
			'Update an existing SSH remote configuration',
			{
				'-n, --name <name>': 'Display name',
				'-H, --host <host>': 'SSH hostname, IP, or SSH config Host pattern',
				'-p, --port <port>': 'SSH port',
				'-u, --username <user>': 'SSH username (empty string clears it)',
				'-k, --key <path>': 'Path to private key file (empty string clears it)',
				'+--env <KEY=VALUE>': 'Remote environment variable, merged with existing (repeatable)',
				'--clear-env': 'Remove all remote environment variables before applying --env',
				'+--disable-env <KEY>': 'Switch an env var off, keeping its value (repeatable)',
				'+--enable-env <KEY>': 'Switch a previously disabled env var back on (repeatable)',
				'+--ssh-option <KEY=VALUE>': 'Extra ssh -o option, merged with existing (repeatable)',
				'--clear-ssh-options': 'Remove all extra ssh -o options before applying --ssh-option',
				'+--disable-ssh-option <KEY>':
					'Switch an ssh -o option off, keeping its value (repeatable)',
				'+--enable-ssh-option <KEY>':
					'Switch a previously disabled ssh -o option back on (repeatable)',
				'--ssh-config <bool>': 'Use ~/.ssh/config for connection settings (true/false)',
				'--enabled <bool>': 'Enable or disable this remote (true/false)',
				'@federation': federationOption(),
				'@keepTurns': keepTurnsOption(),
				'--set-default': 'Set as the global default SSH remote',
			},
			updateSshRemote,
		],
		'remove-ssh-remote <remote-id>': ['Remove an SSH remote configuration', removeSshRemote],
		'test-ssh-remote <remote>': [
			'Test an SSH remote connection and report what the remote answered',
			{
				'-a, --agent <command>': 'Also check whether this binary is on the remote PATH',
				'--timeout <seconds>': ['Give up after this many seconds', Number, 60],
			},
			testSshRemote,
		],
		'ssh-remote-status': [
			'List SSH remotes the running app holds as unreachable, or re-check one (the dialog\'s "Check Now")',
			{ '--check <remote-id>': 'Probe this remote now; exits 2 if it is still unreachable' },
			sshRemoteStatus,
		],
		'claude-canary': [
			'Show whether the installed Claude Code passed the TUI canary (one real maestro-p turn the app runs after every Claude Code update); --run runs it now',
			{ '--run': 'Run the canary now; exits 2 if Claude Code fails it' },
			claudeCanary,
		],
		'harness-rules': [
			'Signed Claude TUI dialog fixes downloaded from runmaestro.ai: status (setting, whether updates run and why, pack serial, rules applied for the installed Claude Code, last check), check (fetch now), enable, disable',
			undefined,
			(action: HarnessRulesAction, options: { json?: boolean }) => harnessRules(action, options),
			{
				configure: (cmd) =>
					cmd.addArgument(
						new Argument('[action]', 'What to do')
							.choices(['status', 'check', 'enable', 'disable'])
							.default('status')
					),
			},
		],
	},
	{ json: true }
);

// Display / typography commands
registerGroup(
	program,
	'display',
	'View and manage typography (fonts, sizes, zoom)',
	{
		'font [surface] [value]': [
			'Get or set a surface font. Surfaces: interface, terminal, chat, filePreview, documentGraph, fileEditor. Pass "inherit" (or "inherit:terminal") to follow a root surface. Omit the surface to list all.',
			(surface: string | undefined, value: string | undefined, options: { json?: boolean }) => {
				if (!surface) displayCmd.displayFontList(options);
				else displayCmd.displayFont(surface, value, options);
			},
		],
		'size <surface> [value]': [
			'Get or set a surface font size in px. Pass "inherit" to follow the interface size.',
			displayCmd.displayFontSize,
		],
		'zoom [level]': [
			'Get or set the global zoom applied to every surface (e.g. 125% or 1.25)',
			displayCmd.displayZoom,
		],
		'preset [name]': [
			'Get the active typography preset, or reset every font and size to one (default | hacker | maesbro)',
			displayCmd.displayPreset,
		],
		'heading [level]': [
			'Get or set the font and size of a markdown heading level (h1-h6). Omit the level to list all six. Pass "default" to --font or --size to clear one field, or --reset to clear the level (or every level when none is named).',
			{
				'--font <family>': 'Font family for this level ("default" keeps the surrounding text font)',
				'--size <px>': 'Size in px before zoom ("default" keeps the stylesheet size)',
				'--reset': 'Restore the default style (one level, or all six when no level is named)',
			},
			displayHeading,
		],
		fonts: [
			'List the fonts bundled with Maestro (guaranteed available on any machine)',
			displayCmd.displayFontsCatalog,
		],
	},
	{ json: true }
);

// Settings commands
const settings = registerGroup(program, 'settings', 'View and manage Maestro configuration', {
	list: [
		'List all settings with current values',
		{
			'--json': JSONL_DESC,
			'-v, --verbose': 'Show descriptions for each setting (useful for LLM context)',
			'--keys-only': 'Show only setting key names',
			'--defaults': 'Show default values alongside current values',
			'-c, --category <name>': 'Filter by category (e.g., appearance, shell, editor)',
			'--show-secrets': 'Show sensitive values like API keys (masked by default)',
		},
		settingsList,
	],
	'get <key>': [
		'Get the value of a setting (supports dot-notation, e.g., encoreFeatures.directorNotes)',
		{
			'--json': 'Output as JSON (for scripting)',
			'-v, --verbose': 'Show full details including description, type, and default',
		},
		settingsGet,
	],
	'set <key> <value>': [
		'Set a setting value (auto-detects type: bool, number, JSON, string)',
		{
			'--json': 'Output as JSON (for scripting)',
			'--raw <json>': 'Pass an explicit JSON value (bypasses auto type coercion)',
		},
		settingsSet,
	],
	'reset <key>': ['Reset a setting to its default value', undefined, settingsReset, { json: true }],
	'media-status': [
		'Report media tools available to this CLI process and allowed models as JSON',
		{ '--json': ALWAYS_JSON_DESC },
		settingsMediaStatus,
	],
});

registerGroup(settings, 'agent', 'View and manage per-agent configuration', {
	'list [agent-id]': [
		'List provider configurations (all, or one provider type), or the settings of one agent when given an agent ID',
		{
			'--json': JSONL_DESC,
			'-v, --verbose': 'Show descriptions for each config key',
		},
		settingsAgentCmd.settingsAgentList,
	],
	'get <agent-id> <key>': [
		'Get a provider config value, or one setting of an agent when given an agent ID (e.g. codexTransport)',
		{
			'--json': 'Output as JSON (for scripting)',
			'-v, --verbose': 'Show full details including description',
		},
		settingsAgentCmd.settingsAgentGet,
	],
	'set <agent-id> <key> <value>': [
		'Set an agent config value (auto-detects type)',
		{
			'--json': 'Output as JSON (for scripting)',
			'--raw <json>': 'Pass an explicit JSON value (bypasses auto type coercion)',
		},
		settingsAgentCmd.settingsAgentSet,
	],
	'reset <agent-id> <key>': [
		'Remove an agent config key',
		undefined,
		settingsAgentCmd.settingsAgentReset,
		{ json: true },
	],
});

// Theme, gloss, custom theme, and encore commands
registerSubcommands(
	program,
	{
		'set-theme [name-or-id]': [
			'Switch the active Maestro theme (applies live). Use --list to see options.',
			{ '-l, --list': 'List available themes' },
			(nameOrId, options) => setTheme(nameOrId, options),
		],
		'gloss [level]': [
			'Set the surface gloss level: off, sheen, strong or max (applies live). Omit the level to see the current one.',
			{ '-l, --list': 'List the gloss levels and what each one does' },
			(level, options) => gloss(level, options),
		],
	},
	{ json: true }
);

registerGroup(
	program,
	'theme',
	'Manage the custom theme palette',
	{
		show: [
			'Print the current custom theme palette and base (reads from disk)',
			(options) => themeCmd.themeShow(options),
		],
		export: [
			'Export the custom theme as portable JSON (stdout, or --file <path>)',
			{ '-f, --file <path>': 'Write the theme JSON to this file instead of stdout' },
			(options) => themeCmd.themeExport(options),
		],
		'import <file>': [
			'Import a theme JSON file, apply it live, and activate it',
			{ '--no-activate': 'Save the palette without switching to the Custom theme' },
			(file, options) => themeCmd.themeImport(file, options),
		],
		'set [assignments...]': [
			'Set custom theme colors (key=value, e.g. accent=#ff0000) and/or re-base',
			{
				'-b, --base <id>': 'Initialize from a built-in theme before applying overrides',
				'-a, --activate': 'Switch to the Custom theme after applying',
			},
			(assignments, options) => themeCmd.themeSet(assignments, options),
		],
	},
	{ json: true }
);

registerGroup(
	program,
	'encore',
	'List and toggle the optional features on Settings > Plugins',
	{
		list: ['List the optional features and whether each is on', (options) => encoreList(options)],
		'enable <feature>': [
			'Turn a feature on (any id from `encore list`, e.g. computerHistory or groups-plus)',
			(feature, options) => encoreSet(feature, true, options),
		],
		'disable <feature>': [
			'Turn a feature off',
			(feature, options) => encoreSet(feature, false, options),
		],
	},
	{ json: true }
);

// Computer History - local record of what the user saw and typed (Encore-gated)
const computerHistory = encoreCommand(
	program,
	'computer-history',
	'computerHistory',
	encoreFlags
).description(
	'Computer History: query what the user saw and typed across apps (local, untrusted content)'
);

registerSubcommands(
	computerHistory,
	{
		status: [
			'Show whether recording is on, permission state, and store size',
			(options) => chCmd.computerHistoryStatus(options),
		],
		list: [
			'List recorded 15-minute segments in a time range',
			{
				'--since <time>': 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 2h)',
				'--until <time>': 'End (default now)',
				'--app <id>': 'Only segments that include this app id',
			},
			(options) => chCmd.computerHistoryList(options),
		],
		query: [
			'Search recorded events (text, selections, snapshots, app and window changes)',
			{
				'--since <time>': 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1h)',
				'--until <time>': 'End (default now)',
				'+--app <id>': 'App id or name (comma list or repeat)',
				'+--kind <kind>': 'text | selection | snapshot | app | window (comma list or repeat)',
				'--grep <regex>': 'Case-insensitive regex over text, titles, URLs, and labels',
				'--limit <n>': 'Most recent N matches (default 200)',
				'--drafts': 'Keep text commits a later commit in the same field supersedes',
			},
			(options) => chCmd.computerHistoryQuery(options),
		],
		apps: [
			'Apps used in a time range, by foreground time and event count',
			{
				'--since <time>': 'Start (default 1d)',
				'--until <time>': 'End (default now)',
				'--by-window': 'One entry per 15-minute window, newest first, with its apps',
			},
			(options) => chCmd.computerHistoryApps(options),
		],
		overview: [
			'What you worked on, day by day: time per app, threads of work, open items (untrusted content)',
			{
				'--since <time>':
					'Start, widened to its whole local day: 1d, 1w, ISO-8601, or epoch (default today)',
				'--until <time>': 'End (default now)',
			},
			(options) => chCmd.computerHistoryOverview(options),
		],
		digests: [
			'List 15-minute digests, 6-hour roll-ups, and daily digests (model-written, untrusted content)',
			{
				'--since <time>': 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default 1d)',
				'--until <time>': 'End (default now)',
				'--kind <kind>': '15m | 6h | day (default all)',
				'--grep <regex>': 'Case-insensitive regex over each digest summary (literal when invalid)',
			},
			(options) => chCmd.computerHistoryDigests(options),
		],
		pause: [
			'Pause recording (until resumed, or for a duration)',
			{ '--for <duration>': 'Pause for 30m, 2h, 1d, 1w (default: until resumed)' },
			(options) => chCmd.computerHistoryPause(options),
		],
		resume: ['Resume recording', (options) => chCmd.computerHistoryResume(options)],
	},
	{ json: true }
);

registerGroup(
	computerHistory,
	'rules',
	'Which apps are recorded (exclude or include mode) and domains never recorded',
	{
		list: [
			'Show the app mode and user rules (built-in exclusions always apply)',
			(options) => chCmd.computerHistoryRulesList(options),
		],
		'mode [mode]': [
			'Show or set the app mode: exclude (record every app except ignored ones) or include (record only the record-only list)',
			(mode, options) => chCmd.computerHistoryRulesMode(mode, options),
		],
		add: [
			'Never record an app or a domain (and its subdomains); with --include, add an app to the record-only list',
			{
				'--app <id>': 'App id or exact name: macOS bundle id, Windows exe name, Linux desktop id',
				'--domain <domain>': 'Domain, e.g. bank.example.com',
				'--include': 'Add the app to the record-only list used in include mode',
			},
			(options) => chCmd.computerHistoryRulesAdd(options),
		],
		'remove <id>': [
			'Remove a rule by id (or by its app id / domain)',
			{ '--include': 'When removing by value, remove it from the record-only list' },
			(id, options) => chCmd.computerHistoryRulesRemove(id, options),
		],
	},
	{ json: true }
);

registerSubcommands(
	computerHistory,
	{
		clear: [
			// Deleting a recording takes a footprint away, so it still runs with the feature switched off.
			'Delete recorded history: everything since a time, or all of it',
			{
				'--since <time>': 'Delete what was recorded since: 30m, 2h, 1d, 1w, ISO-8601',
				'--all': 'Delete all recorded history (settings and rules stay)',
			},
			(options) => chCmd.computerHistoryClear(options),
			{ wrap: allowWhileEncoreOff },
		],
		redact: [
			// Scrubbing a recording only takes a footprint away, so it runs with the feature switched off.
			'Re-redact stored history with the current rules (one-time codes, secrets) and remove events of apps the built-in exclusions now cover. Counts only, never text',
			{
				'--dry-run': 'Count what would change without writing (reads the store; app may be closed)',
			},
			(options) => chCmd.computerHistoryRedact(options),
			{ wrap: allowWhileEncoreOff },
		],
		'enable-accessibility': [
			'macOS: show the Accessibility prompt. Linux: turn on the desktop accessibility bus. Windows: not needed',
			(options) => chCmd.computerHistoryEnableAccessibility(options),
		],
		config: [
			'Show settings, or change them with the flags below',
			{
				'--retention-days <n>': 'Keep this many days (default 90)',
				'--max-gb <n>': 'Keep at most this many GB (default 25)',
				'--snapshots <on|off>': 'Record visible window text snapshots',
				'--skip-private-windows <on|off>':
					'Never record private / incognito browser windows (default on)',
				'--digests <on|off>': 'Write 15-minute digests (off by default)',
				'--digest-source <local|agent>':
					'Who writes digests: the model assigned to the history-digests task (models assign), or the digest agent',
				'--digest-agent <id>':
					'Agent that writes digests; also sets the source to agent (empty string clears it)',
				'--digest-rollup <on|off>':
					'Also write 6-hour roll-ups and daily digests from the 15-minute digests (default on)',
			},
			(options) => chCmd.computerHistoryConfig(options),
		],
	},
	{ json: true }
);

// Pianola - the autonomous manager agent (Encore-gated)
const pianola = encoreCommand(program, 'pianola', 'pianola', encoreFlags).description(
	'Pianola manager agent: watch tabs, auto-answer or escalate per your rules'
);

registerSubcommands(
	pianola,
	{
		'resolve <id>': [
			'Resolve a persisted manager handoff or founder ask after revalidation',
			{
				'--answer <text>': 'Answer the requesting agent exactly once',
				'--escalation <text>': 'Ask the human to decide, with a concrete recommendation',
				'--option <text>': 'Resolve a founder ask with this option',
				'--note <text>': 'Add a note to a founder-ask resolution',
				'--background': 'Preserve the active agent and tab',
			},
			(id, options) =>
				options.option !== undefined
					? pianolaPortCmd.pianolaResolve(id, options)
					: pianolaCmd.pianolaResolveDecision(id, options),
			{ json: 'Output as JSON' },
		],
		'watch-scope <scope-id>': [
			'Run one registered agent/group selection under the native supervisor',
			{
				'--once': 'Run one bounded scope cycle and exit',
				'--dry-run': 'Classify and record without sending answers',
			},
			(scopeId, options) => pianolaWatchScope(scopeId, options),
			{ json: 'Output cycle status as JSON' },
		],
		'watch <tab-id>': [
			'Watch a desktop tab and act on awaiting-input prompts per your rules',
			{
				'--agent <agent-id>': 'Agent id to dispatch answers to (defaults to the tab owner)',
				'--interval <seconds>': 'Polling interval in seconds (default 5)',
				'--idle-hours <hours>':
					'Stop watching after this many hours with no tab activity (default 6, 0 = never)',
				'--dry-run': 'Classify and record decisions but never send a message',
				'--once': 'Run a single iteration instead of looping',
			},
			(tabId, options) => pianolaCmd.pianolaWatch(tabId, options),
			{ json: 'Reserved for scripting; affects the disabled-feature error only' },
		],
		rules: ['List the configured Pianola rules', (options) => pianolaCmd.pianolaRules(options)],
		'add-rule': [
			'Add a Pianola rule (how the manager agent turns a conversation into a durable rule)',
			{
				'--scope <scope>': 'global | project | tab (default global)',
				'--scope-id <id>': 'Project path (scope project) or tab id (scope tab)',
				'--action <action>': 'auto_answer | escalate | ignore (required)',
				'--answer <text>': 'Reply text (required for auto_answer)',
				'--max-risk <risk>': 'Only fire when risk is at most: low | medium | high',
				'--kinds <list>': 'Comma list of signal kinds: question,blocked,none',
				'--topic-includes <list>': 'Comma list of case-insensitive topic substrings',
				'--priority <n>': 'Lower runs first (default 100)',
				'--description <text>': 'Human-readable description',
				'--disabled': 'Create the rule disabled',
			},
			(options) => pianolaCmd.pianolaAddRule(options),
		],
		learn: [
			'Crawl installed CLI transcripts into a labeled decision corpus (Claude Code, Codex, Grok CLI)',
			{
				'--agent <list>':
					'Comma list of agents to crawl: claude-code, codex, grok (default claude-code,codex)',
				'--limit <n>': 'Max sessions per agent, newest first (default 300)',
				'--since <date>': 'Only crawl transcripts modified on/after this date (e.g. 2026-06-01)',
				'--project <substr>':
					'Only keep decisions from sessions whose path contains this substring',
				'--exclude <substr>': 'Drop decisions from sessions whose path contains this substring',
				'--max-pairs <n>':
					'Max decision pairs to print inline when --out is not used (default 200)',
				'--out <file>': 'Write the full corpus JSON to a file instead of stdout',
			},
			(options) => pianolaLearn(options),
			{ json: 'Compact JSON output (for scripting)' },
		],
		profile: [
			'Read a learned decision profile (per-project with --project, else global)',
			{ '--project <path>': 'Project path to read the profile for (falls back to global)' },
			(options) => pianolaProfile(options),
		],
		'set-profile': [
			'Save a learned decision profile from --file or stdin (per-project or global)',
			{
				'--project <path>': 'Project path this profile is for (omit for the global profile)',
				'--file <path>': 'Read the profile markdown from this file (else reads stdin)',
				'--pair-count <n>': 'How many decision pairs this profile was synthesized from',
			},
			(options) => pianolaSetProfile(options),
		],
		'memory [action] [value...]': [
			'Backfill and retrieve evidence-backed user and project memory',
			{
				'--project <path>': 'Project scope',
				'--provider <id>': 'Historical provider for a custom root',
				'--root <path>': 'Custom account/data root',
				'--mine': 'Explicitly attribute selected pools to your human-authored history',
				'--mode <mode>': 'local, cli, or hosted',
				'--cli-provider <id>': 'Installed Maestro CLI to use for extraction',
				'--hosted-provider <id>': 'Hosted extraction provider: openai or nan',
				'--model <model>': 'Extraction model',
				'--endpoint <url>': 'Loopback local extraction endpoint',
				'--qualify-model <model>': 'Recall qualification model (default: qwen3:8b)',
				'--qualify-provider <id>': 'Recall qualification provider: local or hosted',
				'--qualify-endpoint <url>': 'Qualification endpoint (loopback for local)',
				'--rerank-model <model>': 'Hosted recall reranker model (default: rerank)',
				'--rerank-endpoint <url>': 'Hosted reranker endpoint',
				'--tokens <n>': 'Total token cap including reservations',
				'--dollars <n>': 'Total cost cap including reservations',
				'--exclude <paths...>': 'Exclude absolute roots/projects/files before reads',
				'--consent-hosted': 'Consent to off-device processing of selected excerpts',
				'--ongoing': 'Continue incremental learning after backfill completes',
				'--no-ongoing': 'Stop after the current backfill completes',
				'--kind <kind>': 'preference, project, decision, episode, commitment, or context',
				'--history': 'List-only: browse all lifecycle statuses and dates',
				'--intent <mode>':
					'Recall: current, as-of, previous, proposed, contested, or history (default: current; --qualify may infer)',
				'--at <date>': 'Required instant for --intent as-of',
				'--qualify': 'Opt into slower, fallible local model review; not a correctness guarantee',
				'--rerank': 'Opt into hosted reranking; sends the question and shortlisted assertions',
				'--out <file>': 'Write JSON output to a file',
			},
			(action, values, options) => pianolaMemory(action ?? 'status', values ?? [], options),
			{ json: 'JSON output' },
		],
		log: [
			'Show recent Pianola decisions from the audit log',
			{ '--limit <n>': 'Maximum number of records to show (default 20)' },
			(options) => pianolaCmd.pianolaLog(options),
		],
	},
	{ json: true }
);

registerGroup(
	pianola,
	'program',
	'Manage product programs',
	{
		apply: [
			'Apply a product program manifest',
			{ '!--file <path>': 'YAML or JSON program manifest' },
			(options) => pianolaPortCmd.pianolaProgramApply(options),
		],
		list: ['List product programs', (options) => pianolaPortCmd.pianolaProgramList(options)],
		'show <id>': [
			'Show a product program',
			(id, options) => pianolaPortCmd.pianolaProgramShow(id, options),
		],
		'pause <id>': [
			'Pause a product program',
			(id, options) => pianolaPortCmd.pianolaProgramStatus(id, 'paused', options),
		],
		'resume <id>': [
			'Resume a product program',
			(id, options) => pianolaPortCmd.pianolaProgramStatus(id, 'active', options),
		],
	},
	{ json: 'Output as JSON' }
);

registerSubcommands(pianola, {
	briefing: [
		"What Pianola's page shows now: what needs you, what is ready to send, what finished",
		{ '--json': 'Output as JSON' },
		(options) => pianolaManageCmd.pianolaBriefing(options),
	],
	'keep-moving': [
		'Keep all agents moving until their work is done (the owner approves it in the app)',
		{
			'--only-watch': 'Watch all of Maestro without answering or continuing anything',
			'--agent <agent>': 'Only this agent (name or id), beside the ones it already keeps moving',
			'--json': 'Output as JSON',
		},
		(options) => pianolaManageCmd.pianolaWatchAll(options),
	],
	'drive <on|off>': [
		'Let Pianola keep the watched agents going, or only watch them',
		{ '--json': 'Output as JSON' },
		(mode, options) => pianolaManageCmd.pianolaDrive(mode, options),
	],
	reader: [
		'Show or test which model reads finished turns for Pianola',
		{
			'--test': 'Run a tool-less health probe against the currently configured reader',
			'--json': 'Output as JSON',
		},
		(options) => pianolaManageCmd.pianolaReader(options),
	],
	'set-reader <mode>': [
		'Choose which model reads finished turns (tiered | strong | small | custom | local; the owner approves it in the app)',
		{
			'--provider <provider>': 'CLI provider id when mode is custom',
			'--model <model>': 'Model id (required for local, optional for custom)',
			'--endpoint <url>': 'Loopback Ollama or OpenAI-compatible URL when mode is local',
			'--json': 'Output as JSON',
		},
		(mode, options) => pianolaManageCmd.pianolaSetReader(mode, options),
	],
	sweep: [
		'Immediately sweep pre-existing idle waiting chats across active driving scopes',
		{ '--json': 'Output as JSON' },
		(options) => pianolaManageCmd.pianolaSweep(options),
	],
	'pr-status': [
		'Inspect open pull requests and CI checks across active driven branches, optionally dispatching fixes',
		{
			'--fix': 'Dispatch failing CI check logs back into idle owning agent tabs',
			'--json': 'Output as JSON',
		},
		(options) => pianolaManageCmd.pianolaPrStatus(options),
	],
	'merge-reviewed <runId>': [
		'Locally merge the exact reviewed commit SHA of an eligible AgentRun (owner approves in the app; never pushes)',
		{ '--json': 'Output as JSON' },
		(runId, options) => pianolaManageCmd.pianolaMergeReviewed(runId, options),
	],
	presets: [
		'List built-in plain-English instruction presets for Pianola',
		{ '--json': 'Output as JSON' },
		(options) => pianolaManageCmd.pianolaPresets(options),
	],
	'instructions [text]': [
		'Show how Pianola should decide, or replace it (the owner approves the text in the app)',
		{
			'--preset <id>':
				'Apply a built-in preset (ship-it | balanced | overnight | cautious | read-only)',
			'--agent <agent>': 'Only for this agent (name or id)',
			'--group <group>': 'Only for this group (name or id)',
			'--json': 'Output as JSON',
		},
		(text, options) => pianolaManageCmd.pianolaInstructions(text, options),
	],
	stats: [
		'Show Pianola turn automation statistics (replies sent, answer rate, held, done)',
		{
			'--range <range>': 'Time range: day | week | month | year | all (default: week)',
			'--json': 'Output as JSON',
		},
		(options) => pianolaManageCmd.pianolaStats(options),
	],
	'leave-out': [
		'Stop watching one agent or group',
		{
			'--agent <agent>': 'Agent name or id',
			'--group <group>': 'Group name or id',
			'--json': 'Output as JSON',
		},
		(options) => pianolaManageCmd.pianolaLeaveOut(options, true),
	],
	'take-back': [
		'Watch an agent or group again that was left out (the owner approves it in the app)',
		{
			'--agent <agent>': 'Agent name or id',
			'--group <group>': 'Group name or id',
			'--json': 'Output as JSON',
		},
		(options) => pianolaManageCmd.pianolaLeaveOut(options, false),
	],
	escalate: [
		'Record a request for owner review',
		{
			'!--title <text>': undefined,
			'!--detail <text>': undefined,
			'--program <id>': undefined,
			'--agent <id>': undefined,
			'--tab <id>': undefined,
			'--severity <level>': undefined,
			'--requested-action <text>': undefined,
			'+--option <label:value>':
				'An answer button on the card (repeatable); choosing it resolves the ask with value (on a high or critical ask it fills the answer, and Decide resolves it)',
			'--recommended <value>': 'Mark the --option that has this value as recommended',
			'--distinct': undefined,
			'--json': undefined,
		},
		(options) => pianolaPortCmd.pianolaEscalate(options),
	],
	'needs-me': [
		'List open requests for owner review',
		{ '--json': undefined },
		(options) => pianolaPortCmd.pianolaNeedsMe(options),
	],
	'dismiss <askId>': [
		'Dismiss a request for owner review',
		{ '--json': undefined },
		(askId, options) => pianolaPortCmd.pianolaDismiss(askId, options),
	],
	brief: [
		'Show the current product program brief',
		{ '--json': undefined },
		(options) => pianolaPortCmd.pianolaBrief(options),
	],
});

registerGroup(
	pianola,
	'plan',
	'Author and inspect Pianola task plans (DAGs)',
	{
		set: [
			'Save a plan from --file or piped stdin (validated before write)',
			{ '--file <path>': 'Read the plan JSON from this file (else reads stdin)' },
			(options) => pianolaOrchCmd.pianolaPlanSet(options),
		],
		'revise <planId> <taskId>': [
			'Revise a reviewed or failed task and queue it again without replacing its plan',
			{ '!--prompt <text>': 'Corrected implementation instructions; validation stays unchanged' },
			(planId, taskId, options) => pianolaOrchCmd.pianolaPlanRevise(planId, taskId, options),
		],
		'skip <planId> <taskId>': [
			'Skip a failed task while keeping its dependents blocked',
			(planId, taskId, options) => pianolaOrchCmd.pianolaPlanSkip(planId, taskId, options),
		],
		list: [
			'List saved plans with a progress summary',
			(options) => pianolaOrchCmd.pianolaPlanList(options),
		],
		'show <planId>': [
			'Show one plan: its tasks, statuses, and dependencies',
			(planId, options) => pianolaOrchCmd.pianolaPlanShow(planId, options),
		],
	},
	{ json: true }
);

registerSubcommands(
	pianola,
	{
		'orchestrate <planId>': [
			'Run a saved plan to completion, dispatching tasks as their dependencies finish',
			{
				'--interval <seconds>': 'Polling interval in seconds (default 5)',
				'--concurrency <n>': 'Max tasks running at once (default 3)',
				'--once': 'Run a single iteration instead of looping',
				'--baseline':
					'Run validation checks on the starting checkout first and block only on new failures',
				'--review': 'Run independent cross-family review-by-execution after validation passes',
				'--reviewers <providers>':
					'Comma-separated CLI providers for independent review (must differ from worker family)',
			},
			(planId, options) => pianolaOrchCmd.pianolaOrchestrate(planId, options),
		],
		'validate <planId> <taskId>': [
			'Run the task validation oracle in the sandbox and append its Agent Run check',
			(planId, taskId, options) => pianolaOrchCmd.pianolaValidate(planId, taskId, options),
		],
		'program-loop <programId>': [
			'Run the product program control loop',
			{
				'--interval <seconds>': 'Polling interval (default 120)',
				'--once': 'Perform one tick and exit',
			},
			(programId, options) => pianolaProgramLoop(programId, options),
			{ json: 'Output as JSON' },
		],
	},
	{ json: true }
);

registerGroup(
	pianola,
	'supervise',
	'Register desktop-supervised watchers and orchestrations (survive crashes/restarts)',
	{
		scope: [
			'Configure or reconcile an owner-authorized agent/group selection through the desktop host',
			{
				'!--manager <agent-id>': 'Manager agent id',
				'!--label <label>': 'Selection label',
				'--id <scope-id>': 'Existing owner-authorized selection id',
				'--agents <ids>': 'Comma-separated agent IDs',
				'--groups <ids>': 'Comma-separated group IDs',
				'--exclude <ids>': 'Comma-separated excluded agent IDs',
				'--future-local-agents':
					'Include future local agents (requires --id or --request-owner-approval)',
				'--request-owner-approval':
					'Request one native owner confirmation for this exact configuration',
				'--enable': 'Request an enabled new scope (requires --request-owner-approval)',
			},
			(options) => pianolaSupCmd.pianolaSuperviseScope(options),
			{ json: 'Output as JSON' },
		],
		'watch <tabId>': [
			'Register a supervised tab watcher the desktop keeps alive',
			{
				'--agent <agent-id>': 'Agent id to dispatch answers to (required)',
				'--interval <seconds>': 'Polling interval in seconds (default 5)',
				'--idle-hours <hours>':
					'Retire the watcher after this many hours with no tab activity (default 6, 0 = never)',
			},
			(tabId, options) => pianolaSupCmd.pianolaSuperviseWatch(tabId, options),
		],
		'orchestrate <planId>': [
			'Register a supervised plan orchestration the desktop keeps alive',
			{
				'--concurrency <n>': 'Max tasks running at once (default 3)',
				'--interval <seconds>': 'Polling interval in seconds (default 5)',
			},
			(planId, options) => pianolaSupCmd.pianolaSuperviseOrchestrate(planId, options),
		],
		'program <programId>': [
			'Register a desktop-supervised product program loop',
			{ '--interval <seconds>': 'Polling interval (default 120)' },
			(programId, options) => pianolaSupCmd.pianolaSuperviseProgram(programId, options),
			{ json: 'Output as JSON' },
		],
		list: [
			'List registered supervised targets',
			{ '--live': 'Read worker and coverage status from the desktop host' },
			(options) => pianolaSupCmd.pianolaSuperviseList(options),
		],
		'remove <id>': [
			'Unregister a supervised target by id (the desktop stops its child)',
			(id, options) => pianolaSupCmd.pianolaSuperviseRemove(id, options),
		],
		'enable <id>': [
			'Enable a supervised target by id',
			(id, options) => pianolaSupCmd.pianolaSuperviseSetEnabled(id, true, options),
		],
		'disable <id>': [
			'Disable a supervised target by id (the desktop stops its child)',
			(id, options) => pianolaSupCmd.pianolaSuperviseSetEnabled(id, false, options),
		],
	},
	{ json: true }
);

// Prompts, gist, notify, profiling, maestro-run, and dataview commands
registerGroup(
	program,
	'prompts',
	'Read Maestro system prompts',
	{
		list: ['List all known prompt ids with descriptions', promptsList],
		'get <id>': [
			'Print a prompt by id (honors user customizations from Settings → Maestro Prompts)',
			undefined,
			promptsGet,
			{ json: 'Output as JSON object with metadata + content' },
		],
	},
	{ json: true }
);

registerGroup(program, 'gist', 'Publish session context to GitHub gists', {
	'create <agent-id>': [
		"Publish an agent's session transcript as a GitHub gist (requires running Maestro app)",
		{
			'-d, --description <text>': 'Gist description',
			'-p, --public': 'Create a public gist (default: private)',
			'-s, --session <id>':
				"Publish one provider session's transcript (from `send -s <id>`) instead of the agent's open desktop tabs",
			'--allow-secrets':
				'Publish even when the secret screen finds a possible credential (default: refuse and list them, masked)',
			'--json': ALWAYS_JSON_DESC,
		},
		gistCreate,
	],
});

const notify = registerGroup(
	program,
	'notify',
	'Show notifications in the Maestro desktop app',
	{
		'toast <title> <message>': [
			'Show a toast notification (queued, click X or icon to dismiss)',
			{
				'-c, --color <color>': 'green | yellow | orange | red | theme (default: theme)',
				'-t, --timeout <seconds>':
					'Auto-dismiss after N seconds (range: (0, 60]; omitted = app default)',
				'--dismissible':
					'Sticky toast - no auto-dismiss; user must click to close. Cannot combine with --timeout',
				'-a, --agent <id>': 'Associate with an agent so clicking jumps to it',
				'--source-agent <label>':
					'Label shown in the toast header identifying which agent/pipeline fired it. Store-independent, so it shows even for cron/watchdog toasts. Wins over the name resolved from --agent; pair with --agent to also get click-to-jump',
				'--tab <id>': 'AI tab ID within the agent - clicking jumps to that tab (requires --agent)',
				'--action-url <url>':
					'Inline link rendered beneath the message body (opens in browser when clicked)',
				'--action-label <text>': 'Label for --action-url (defaults to the URL itself)',
				'--open-file <path>':
					'On click, switch to the agent and open this file in its File Preview pane (requires --agent; mutually exclusive with the other --open-* flags)',
				'--open-terminal [tab]':
					'On click, switch to the agent and focus a terminal tab. Optional value is a tab id or name; bare uses the active terminal tab (requires --agent)',
				'--open-browser <url>':
					'On click, open this URL in a new in-app browser tab on the agent (requires --agent)',
				'--open-browser-tab <id>':
					'On click, focus this existing in-app browser tab (the id `open-browser` printed; requires --agent)',
				'--open-url <url>':
					'On click, open this URL in the system browser (opens outside Maestro; use --open-browser for an in-app tab)',
			},
			notifyToast,
		],
	},
	{ json: true }
);

registerGroup(
	notify,
	'inbox',
	'Read and manage the desktop notification center history',
	{
		list: [
			'List retained notifications with stable IDs',
			{ '--unread': 'Only list unread entries' },
			(options) => notificationInbox({ action: 'list', unread: options.unread }, options),
		],
		...Object.fromEntries(
			(
				[
					['open', 'Open the notification center'],
					['close', 'Close the notification center'],
					['read-all', 'Mark every history entry read'],
					['clear', 'Clear retained history'],
					['collapse', 'Collapse expanded notification details'],
				] as const
			).map(([action, desc]): [string, SubcommandEntry] => [
				action,
				[desc, (options) => notificationInbox({ action }, options)],
			])
		),
		'dismiss [id]': [
			'Dismiss one notification or all visible toasts and mark their entries read',
			(id, options) => notificationInbox({ action: 'dismiss', id }, options),
		],
		...Object.fromEntries(
			(
				[
					['read', 'Mark one notification read'],
					['activate', 'Run a notification body action'],
					['link', 'Open a notification inline link'],
					[
						'detail',
						'Expand full notification details in the inbox (requires notificationCenterDetails)',
					],
				] as const
			).map(([action, desc]): [string, SubcommandEntry] => [
				`${action} <id>`,
				[desc, (id, options) => notificationInbox({ action, id }, options)],
			])
		),
	},
	{ json: 'Output as JSON' }
);

registerSubcommands(
	notify,
	{
		'flash <message>': [
			'Show a center-screen flash (momentary, exclusive - replaces any active flash)',
			{
				'-c, --color <color>': 'green | yellow | orange | red | theme (default: theme)',
				'-D, --detail <text>': 'Optional second line shown beneath the message',
				'-t, --timeout <seconds>': 'Auto-dismiss after N seconds (range: (0, 5]; default 1.5)',
			},
			notifyFlash,
		],
	},
	{ json: true }
);

notify
	.command('speak <text>')
	.description(
		'Say one line aloud on the computer running Maestro, with a local voice. Waits until it was spoken; queued behind other notices, and refused while a voice session is live'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(notifySpeak);

// Voice (A Cappella). The Voice HUD and Settings > Voice, verb for verb: the
// session and its controls, providers and voices, cloud keys, paired devices,
// and wake phrase training. The verbs wrapped in `allowWhileEncoreOff` end
// something or remove it, or list what there is to remove: a stored key, a
// paired device and a recording of the user's voice all outlive the feature.
const voice = encoreCommand(program, 'voice', 'aCappella', encoreFlags).description(
	'A Cappella voice: sessions, the HUD controls, providers, voices, cloud keys, paired devices and the wake word'
);

voice
	.command('status')
	.description(
		'Show whether voice is on, the live session, the send wait, and what blocks a session from starting (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceStatus);

voice
	.command('say <line>')
	.description(
		'Run one line through the voice Operator as if it were said in Conductor mode: plan it, then move the interface. No microphone or session needed, nothing is spoken, and no prompt is sent (requires the desktop app and A Cappella)'
	)
	.option('--dry-run', 'Show the plan and run nothing')
	.option(
		'-y, --yes',
		'Answer yes: run a plan that asks first, submit a terminal run, send dictated words'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceSay);

voice
	.command('start')
	.description(
		'Start a voice session on the Conductor (the default), an agent, one tab, a document, or Quick Chat. Its HUD opens in the window you are looking at'
	)
	.option('-a, --agent <id>', 'Talk to this agent (id, id prefix, or exact name)')
	.option('--tab <id>', 'Talk to this tab only ("active" for the selected tab)')
	.option('--conductor', 'Talk to the Conductor, which routes each request to an agent')
	.option('--document <path>', 'Talk about this document with the agent named by --agent')
	.option(
		'--quick-chat',
		'Talk to Quick Chat: opens its window and locks the session to its chat (no "voice scope")'
	)
	.option(
		'--paused',
		'Open with the microphone shut (push-to-talk): nothing is heard until "voice listen on"'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceStart);

allowWhileEncoreOff(
	voice
		.command('stop')
		.description('End the voice session and close the microphone. Works with voice switched off')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceStop)
);

voice
	.command('listen <state>')
	.description(
		'Open (on) or shut (off) the microphone and keep the session: the HUD talk button, and both ends of push-to-talk'
	)
	.option('--send', 'With "off": send what was said, as releasing push-to-talk does')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceListen);

voice
	.command('listen-mode <mode>')
	.description(
		'Open mic (open), wake word (wake-word), or push-to-talk: the HUD mode button. Stored for the next session too; a live one follows at once'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceListenMode);

voice
	.command('force-send <state>')
	.description(
		'Send each spoken request at once (on), or wait until the session is free (off): the HUD Force Send switch. Needs forced parallel execution in Settings'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceForceSend);

voice
	.command('dictate <state>')
	.description(
		'Arm (on) or disarm (off) dictation mode, as saying "start dictating" or "stop dictating" does: what is said is typed into the box that has focus and nothing is sent to an agent'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDictate);

voice
	.command('send')
	.description('Send what was said now, without waiting out the pause: the HUD "Send now" button')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceSend);

voice
	.command('stop-reply')
	.description('Cut off the spoken reply and keep the session open')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceStopReply);

voice
	.command('scope <mode>')
	.description(
		'Re-aim the live session: conductor, agent, or tab (the HUD Tab / Agent / Conductor switch). Refused for a Quick Chat session, which is locked'
	)
	.option('-a, --agent <id>', 'The agent, for agent and tab (default: the active agent)')
	.option('--tab <id>', 'The tab, for tab (default: the selected tab)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceScope);

voice
	.command('wait [ms]')
	.description(
		'Show, or set for this conversation, how long a pause sends a request. "default" returns to the saved wait'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWait);

voice
	.command('volume <level>')
	.description(
		'Set the volume of the spoken reply (0.1 to 1): saved, and applied to what is playing'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceVolume);

voice
	.command('mute')
	.description('Silence the spoken reply for now. Not saved, like the HUD mute button')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceMute);

voice
	.command('unmute')
	.description('Return the spoken reply to the saved volume')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceUnmute);

voice
	.command('latency')
	.description('Show where the time went in the last finished voice turn, hop by hop')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceLatency);

voice
	.command('self-test')
	.description(
		'Load each native runtime voice runs on and read the microphone permission. Works with voice switched off'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceSelfTest);

voice
	.command('setup')
	.description(
		'Show the models local voice needs and which are on disk. Downloads nothing unless --download is passed'
	)
	.option('--download', 'Download what is missing, as the Voice Setup Download button does')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceSetup);

const voiceInput = voice.command('input').description('The microphone voice listens on');

voiceInput
	.command('list')
	.description('List the microphones the app has seen and the one selected')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceInputList);

voiceInput
	.command('set <device-id>')
	.description(
		'Choose the microphone, from the next capture on. "default" follows the system default'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceInputSet);

const voiceProviders = voice
	.command('providers')
	.description('What transcribes speech, speaks replies, and routes a request');

voiceProviders
	.command('list')
	.description('Show what each slot (stt, tts, brain) runs and what it could run')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceProvidersList);

voiceProviders
	.command('set <slot> <provider-id>')
	.description(
		'Pick what a slot runs (stt, tts, brain, realtime), or the pipeline (cascade, realtime), then tell the running app'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceProvidersSet);

const voiceVoices = voice.command('voices').description('The voice replies are spoken in');

voiceVoices
	.command('list')
	.description('List the voices the Text-to-Speech provider offers and the one selected')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceVoicesList);

voiceVoices
	.command('studio')
	.description('Check the local VoiceStudio source: whether it answers, and the voices it offers')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceVoicesStudio);

voiceVoices
	.command('set <voice-id>')
	.description('Pick the voice replies are spoken in')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceVoicesSet);

voiceVoices
	.command('preview [voice-id]')
	.description(
		'Speak one line in a voice (the selected one by default). Refused while a session is live'
	)
	.option('--text <text>', 'The line to speak (default: the Settings Preview line)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceVoicesPreview);

const voiceCredentials = voice
	.command('credentials')
	.description(
		'The cloud keys hosted voice providers use (openai, elevenlabs, anthropic), kept in the OS keychain'
	);

allowWhileEncoreOff(
	voiceCredentials
		.command('list')
		.description('Show which keys are stored. Never prints a key')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceCredentialsList)
);

voiceCredentials
	.command('set <service>')
	.description(
		'Store a key read from standard input (never an argument, so it stays out of shell history)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceCredentialsSet);

voiceCredentials
	.command('test <service>')
	.description('Ask the service whether the stored key works')
	.option('--stdin', 'Test a key read from standard input instead, before storing it')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceCredentialsTest);

allowWhileEncoreOff(
	voiceCredentials
		.command('clear <service>')
		.description('Remove a stored key')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceCredentialsClear)
);

const voiceDevices = voice
	.command('devices')
	.description(
		'Devices paired to hold a voice session from elsewhere. Pairing itself is approved in the app'
	);

allowWhileEncoreOff(
	voiceDevices
		.command('list')
		.description('List every paired device, whether it is connected, and LAN discovery')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesList)
);

voiceDevices
	.command('rename <device> <name>')
	.description('Rename a paired device (id, id prefix, or exact name)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDevicesRename);

allowWhileEncoreOff(
	voiceDevices
		.command('revoke <device>')
		.description('End a pairing now: the device is disconnected and must pair again')
		.option('-y, --yes', 'Do not ask for confirmation')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesRevoke)
);

allowWhileEncoreOff(
	voiceDevices
		.command('forget <device>')
		.description("Delete a device's record altogether")
		.option('-y, --yes', 'Do not ask for confirmation')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesForget)
);

allowWhileEncoreOff(
	voiceDevices
		.command('revoke-all')
		.description('End every pairing now')
		.option('-y, --yes', 'Do not ask for confirmation')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesRevokeAll)
);

allowWhileEncoreOff(
	voiceDevices
		.command('disconnect')
		.description('Drop every live device connection and keep the pairings')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesDisconnect)
);

allowWhileEncoreOff(
	voiceDevices
		.command('discovery <state>')
		.description('Advertise this machine on the local network (on), or stop (off)')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesDiscovery)
);

voiceDevices
	.command('test-connection')
	.description(
		'Probe which paths a device could reach this machine on: local network, STUN, TURN relay'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDevicesTestConnection);

const voiceDevicesTurnCredential = voiceDevices
	.command('turn-credential')
	.description('Manage the TURN relay credential in the OS keychain (never stored in settings)');

allowWhileEncoreOff(
	voiceDevicesTurnCredential
		.command('status')
		.description('Show whether a TURN relay credential is stored (never prints the credential)')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesTurnCredentialStatus)
);

voiceDevicesTurnCredential
	.command('set')
	.description('Store the TURN relay credential in the OS keychain, read from standard input')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDevicesTurnCredentialSet);

allowWhileEncoreOff(
	voiceDevicesTurnCredential
		.command('clear')
		.description('Remove the stored TURN relay credential')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceDevicesTurnCredentialClear)
);

const voiceWakePhrase = voice
	.command('wake-phrase')
	.description('A wake phrase of its own for one agent: saying it opens a session on that agent');

voiceWakePhrase
	.command('list')
	.description('List every agent with a wake phrase of its own')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakePhraseList);

voiceWakePhrase
	.command('set <agent> <phrase>')
	.description("Set one agent's wake phrase, leaving every other agent's as it is")
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakePhraseSet);

voiceWakePhrase
	.command('clear <agent>')
	.description("Remove one agent's wake phrase")
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakePhraseClear);

const voiceDefaultAgent = voice
	.command('default-agent')
	.description(
		'The agent a Conductor request goes to when no agent is clearly meant (instead of the agent on screen)'
	);

voiceDefaultAgent
	.command('show')
	.description('Show the default agent, and whether it is still in use')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDefaultAgentShow);

voiceDefaultAgent
	.command('set <agent>')
	.description('Send voice requests no agent is clearly meant for to this agent')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDefaultAgentSet);

voiceDefaultAgent
	.command('clear')
	.description('Remove the default agent, so the agent on screen takes unclear requests again')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceDefaultAgentClear);

const voiceWake = voice
	.command('wake')
	.description(
		'Teach the wake word a phrase from your own recordings: record or add WAV files, then train (requires the desktop app)'
	);

voiceWake
	.command('test [phrase]')
	.description(
		'Run the wake word alone for a few seconds and count how often it fired (default: the configured phrase)'
	)
	.option('--seconds <n>', 'How long to listen, 1 to 60 (default 10)')
	.option('--sensitivity <n>', 'Try a sensitivity from 0 to 1 without saving it')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeTest);

allowWhileEncoreOff(
	voiceWake
		.command('list')
		.description('List every phrase with recordings, and whether each is trained')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceWakeList)
);

voiceWake
	.command('status [phrase]')
	.description(
		'Show what is recorded for a phrase and what its trained model measured (default: the configured wake phrase)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeStatus);

voiceWake
	.command('record [phrase]')
	.description(
		'Open the microphone and keep each burst of speech as one recording of the phrase (default: the configured wake phrase), until "voice wake stop"'
	)
	.option(
		'--other-speech',
		'Record ordinary speech that is NOT the phrase instead (about 30 seconds)'
	)
	.addOption(new Option('--background').hideHelp())
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeRecord);

allowWhileEncoreOff(
	voiceWake
		.command('stop')
		.description('End the recording in progress and close the microphone')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceWakeStop)
);

voiceWake
	.command('add <phrase> <files...>')
	.description(
		'Add recordings from 16-bit PCM WAV files instead of the microphone, one recording of the phrase per file'
	)
	.option('--other-speech', 'The files are ordinary speech that is NOT the phrase')
	.addOption(new Option('--background').hideHelp())
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeAdd);

voiceWake
	.command('undo [phrase]')
	.description('Remove the newest recording of the phrase (default: the configured wake phrase)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeUndo);

voiceWake
	.command('clear-background [phrase]')
	.description(
		'Remove the ordinary speech recorded for a phrase, so it can be recorded again (default: the configured wake phrase)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeClearBackground);

voiceWake
	.command('train [phrase]')
	.description(
		'Build the wake word model for a phrase from its recordings (default: the configured wake phrase); waits until training finishes'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(voiceWakeTrain);

allowWhileEncoreOff(
	voiceWake
		.command('remove <phrase>')
		.description('Delete the trained model and every recording of a phrase')
		.option('--json', 'Output as JSON (for scripting)')
		.action(voiceWakeRemove)
);

// Local Models commands - the model catalog, model servers the user runs
// (Ollama, LM Studio, OpenAI-compatible), task assignments, and the task
// router. Endpoint list/add/remove and assign edit settings directly; the
// catalog verbs, test/detect, run, status, and readiness run in the desktop app.
const models = program.command('models').description('Local Models: model sources Maestro can use');

// The models the user added from Hugging Face join the catalog before any
// `models` verb reads an id, so they resolve the way they do in the desktop.
models.hook('preAction', () => loadUserLocalModels());

models
	.command('list')
	.description(
		'List the local model Library grouped by what each model is for, with install status, size, what it is good at, and what uses it (requires the desktop app)'
	)
	.option(
		'-k, --kind <kind>',
		'Only one kind: text-gen | embedding | classifier | stt | tts | wake-word'
	)
	.option(
		'--fit',
		'Say whether each model runs on this computer: Fits, Tight or Too large, with the reason'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsList);

models
	.command('add-hf <repo> <file>')
	.description(
		'Add a GGUF text model from Hugging Face to the Library by repo id and file name, pinned and labeled "Not verified by Maestro"; prints its license and downloads nothing (requires the desktop app)'
	)
	.option('--dry-run', 'Describe the model and its license without adding it')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsAddHf);

models
	.command('remove-hf <model-id>')
	.description(
		'Take a model added with add-hf out of the Library and delete its files. Refuses a model a task is assigned to unless --force (requires the desktop app)'
	)
	.option('-f, --force', 'Remove it even though assigned tasks become unavailable')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRemoveHf);

models
	.command('install <model-id>')
	.description(
		'Download and verify a local model and the engine it runs on, resuming a paused download; waits until it finishes (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsInstall);

const modelRuntimes = models
	.command('runtimes')
	.description('The native engines local models run on (ONNX Runtime, llama.cpp)');

modelRuntimes
	.command('list')
	.description(
		'List the engines with install state, size, and the models each runs (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRuntimesList);

modelRuntimes
	.command('install <runtime-id>')
	.description(
		'Download, verify and install one engine (onnx | llama), or update a stale one; waits until it is usable (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRuntimesInstall);

models
	.command('pause <model-id>')
	.description(
		'Pause a running download and keep what arrived; models install resumes it (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsPause);

models
	.command('cancel <model-id>')
	.description(
		'Cancel a download and delete its partial files; an installed model is not touched (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsCancel);

models
	.command('remove <model-id>')
	.description(
		'Delete a downloaded model. Refuses a model a task is assigned to unless --force (requires the desktop app)'
	)
	.option('-f, --force', 'Remove it even though assigned tasks become unavailable')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRemove);

models
	.command('verify <model-id>')
	.description(
		'Re-hash a downloaded model against the catalog; never deletes or re-downloads (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsVerify);

models
	.command('assign <task-id> <assignment>')
	.description(
		'Choose what a task runs on: off | agent-model | housekeeping-model | system-one | local:<model-id> | endpoint:<endpoint>:<model>'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsAssign);

models
	.command('map [slot] [source]')
	.description(
		'Show the Model Map, or set a slot (agent | housekeeping) to: provider | provider:<agent-id>[:<model>] | local:<model-id> | endpoint:<endpoint>:<model>'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsMap);

const modelsRefusal = models
	.command('refusal')
	.description('The Refusal models: what a message a model refused is asked again on, in order');

modelsRefusal
	.command('list')
	.description('List the Refusal models in the order they are asked')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRefusalList);

modelsRefusal
	.command('add <model>')
	.description(
		'Add a Refusal model: provider:<agent-id>[:<model>] | local:<model-id> | endpoint:<endpoint>:<model>'
	)
	.option('--at <position>', 'Its place in the order, from 1 (default: last)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRefusalAdd);

modelsRefusal
	.command('remove <model>')
	.description('Remove a Refusal model, named by its position or its model')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRefusalRemove);

modelsRefusal
	.command('move <model> <position>')
	.description('Change when a Refusal model is asked; 1 is first')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRefusalMove);

models
	.command('tasks')
	.description(
		'List every task with its assignment, plus readiness when the desktop app is running'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsTasks);

models
	.command('run <task-id>')
	.description(
		'Run a text-generation task (or dictation, with --audio) through its assignment; prints the text, or why it did not run (requires the desktop app)'
	)
	.option('-i, --input <text>', 'The prompt to send (required, except with --cwd or --audio)')
	.option(
		'--cwd <path>',
		'git-drafts only: draft a pull request title and body for the branch checked out in this repository'
	)
	.option('--base <branch>', 'git-drafts only: the target branch (default: main, then master)')
	.option(
		'--audio <file>',
		'dictation only: transcribe this 16-bit PCM WAV file and print the transcript'
	)
	.option('-s, --system <text>', 'System prompt')
	.option('--max-tokens <n>', 'Token budget for the reply (default 512)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsRun);

models
	.command('screen')
	.description(
		'Score a text for prompt injection with the classifiers installed on this computer; exits 0 clean, 1 flagged, 7 could not score, 8 none installed (requires the desktop app)'
	)
	.option('-i, --input <text>', 'The text to score')
	.option(
		'-f, --file <path>',
		'Score a text file, or - for standard input (the default for a pipe)'
	)
	.option(
		'-m, --model <id>',
		'Score with this classifier only (repeatable; default: every installed one, highest score wins)',
		collect,
		[]
	)
	.option('-t, --threshold <n>', 'The score that flags the text (default 0.8)')
	.option('--json', "Output as JSON, with each model's own score")
	.action(modelsScreen);

models
	.command('status [task-id]')
	.description(
		'Whether each task (or one) would run on its assignment, and if not why and what to do (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsStatus);

const modelIndex = models
	.command('index')
	.description(
		'What the semantic index is doing: its state, and how many sources are indexed (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsIndex);

modelIndex
	.command('storage')
	.description(
		'What the index holds: chunks per embedding model and source type, and its size on disk (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsIndexStorage);

modelIndex
	.command('browse')
	.description(
		'List the indexed sources one page at a time, for the model that holds the most unless --model names another (requires the desktop app)'
	)
	.option('--model <id>', 'Embedding model to list, as `models index storage` names it')
	.option('--source <type>', 'Only one source type: history, directors-notes, or transcript')
	.option('--offset <n>', 'Skip this many sources')
	.option('--limit <n>', 'Sources per page (default 20, at most 50)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsIndexBrowse);

modelIndex
	.command('clear')
	.description(
		'Delete every vector in the index. History, notes and transcripts are kept (requires the desktop app)'
	)
	.option('--yes', 'Do not ask first')
	.option('--json', 'Output as JSON (needs --yes)')
	.action(modelsIndexClear);

const modelProxy = models
	.command('proxy')
	.description('The Maestro token proxy: what it carried, saved, and shortened');

modelProxy
	.command('status')
	.description(
		'Whether the proxy is listening, the agents on it and their mode, and for the last 30 days the estimated tokens saved and added latency by agent, mode and provider route, what it did with the requests, the counts the provider reported by class, recent compressions, the originals read back since the app started, and the read opportunities it observed but did not apply (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsProxyStatus);

modelProxy
	.command('block <hash>')
	.description(
		'Show one compressed block from the cache: a diff of what the agent sent against what was sent in its place (requires the desktop app)'
	)
	.option('--original', 'Print only the text the agent sent')
	.option('--compressed', 'Print only the text sent in its place')
	.option(
		'--lines <start:end>',
		'Original lines, inclusive and 1-based, at most 1000 lines / 256 KiB (requires --original); exact text on stdout, range completeness on stderr or in JSON; EOF may return fewer lines'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsProxyBlock);

const modelProxyCache = modelProxy
	.command('cache')
	.description(
		'What the compression cache holds: entries, size, and the least recent use. The proxy prunes it daily while it listens (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((options: { json?: boolean }) => modelsProxyCache(false, options));

modelProxyCache
	.command('prune')
	.description(
		'Prune the compression cache now: entries unused for 30 days (or --older-than), then the least recently used past 512 MB. Entries used in the last day are never removed (requires the desktop app)'
	)
	.option('--older-than <duration>', 'Idle limit, such as 7d or 2w (never below 1d)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options: { olderThan?: string; json?: boolean }) => modelsProxyCache(true, options));

const modelServer = models
	.command('server')
	.description(
		"The Maestro model server: llama.cpp's llama-server, serving downloaded models to agent harnesses over HTTP"
	);

modelServer
	.command('status')
	.description(
		'State, address, engine build and accelerator, models served and loaded, key storage and log path (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsServerStatus);

modelServer
	.command('start')
	.description('Start the model server and wait until it answers (requires the desktop app)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsServerStart);

modelServer
	.command('stop')
	.description('Stop the model server and wait until it exits (requires the desktop app)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsServerStop);

modelServer
	.command('set')
	.description(
		'Change who can reach it, how many models stay loaded, the key, or the engine build; a running server restarts (requires the desktop app)'
	)
	.option('--bind <mode>', 'local (127.0.0.1, this machine) | network (0.0.0.0, needs the key)')
	.option('--max-models <n>', 'Models loaded at the same time (1 to 16, default 1)')
	.option('--rotate-key', 'Replace the API key; whatever used the old key needs the new one')
	.option(
		'--start-on-launch <on|off>',
		'Whether it starts when Maestro starts (start turns this on, stop turns it off)'
	)
	.option(
		'--build <choice>',
		'Install this engine build: default | cpu | cuda | rocm (cuda and rocm on Windows and Linux x64 only)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsServerSet);

modelServer
	.command('key')
	.description(
		'Print the API key a harness sends to the model server, made on first use (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsServerKey);

const modelPool = models
	.command('pool')
	.description('The Maestro Pool: your own computers running local models for each other');

modelPool
	.command('status')
	.description(
		'What each computer in the pool offers now, and every model the pool can run (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsPoolStatus);

modelPool
	.command('set')
	.description('Share this computer with your others, or hold background model work on battery')
	.option(
		'--share <on|off>',
		"Whether your other computers may use this one's models (default off; requires the desktop app)"
	)
	.option(
		'--hold-on-battery <on|off>',
		'Whether digests and semantic indexing wait for power (default on)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsPoolSet);

modelPool
	.command('add <ssh-remote>')
	.description(
		'Let this computer ask an SSH remote (name, ID or ID prefix) to run tasks (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsPoolAdd);

modelPool
	.command('remove <ssh-remote>')
	.description('Stop asking an SSH remote to run tasks (requires the desktop app)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsPoolRemove);

// System One: the engine that answers typed questions (yes or no, pick one,
// rate on a rubric). Every verb runs in the desktop app.
const systemOne = program
	.command('s1')
	.description(
		'System One: ask typed questions about a text (yes, pick, rate, ask, rank, batch) and get calibrated judgments back; plus the engine that answers them (Jev, OpenJev, or a local judge), its key, a test, the decision ledger and the spend'
	);

systemOne
	.command('status')
	.description(
		'The engine in force, its address, model and timeout, where each key comes from, the fail policies, and what agents may ask and spend (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneStatus);

const systemOneSet = systemOne
	.command('set')
	.description(
		'Change the System One engine, its timeout, a task fail policy, what the ledger keeps, or what agents may ask and spend'
	);

systemOneSet
	.command('engine <engine>')
	.description(
		'Choose the engine: off | jev-cloud (sends task text to TypeSafe) | openjev (your server) | local-judge (a local model, not calibrated) (requires the desktop app)'
	)
	.option('--url <url>', 'The OpenJev server (openjev only)')
	.option(
		'--model <model>',
		'jev-cloud, openjev: pin this model, or "default" to remove the pin. local-judge: the source it answers on, local:<model-id> or endpoint:<endpoint>:<model>'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneSetEngine);

systemOneSet
	.command('timeout <ms>')
	.description(
		'The request budget for Jev and OpenJev, in milliseconds (100 to 60000, default 1500) (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneSetTimeout);

systemOneSet
	.command('fail-policy <task> <policy>')
	.description(
		'What a task does when the engine gives no answer: open (the work goes ahead) | closed (it stops) | default (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneSetFailPolicy);

systemOneSet
	.command('keep-inputs <on|off>')
	.description(
		'Whether a decision record keeps the state and questions it was asked, with secrets redacted (default off) (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneSetKeepInputs);

systemOneSet
	.command('agents <on|off>')
	.description(
		"Let agents use System One: whether an agent's own s1 yes, pick, rate, ask, rank and batch are answered, and whether its system prompt says so (default on; one agent is switched off with update-agent --system-one off) (requires the desktop app)"
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneSetAgents);

systemOneSet
	.command('budget [usd]')
	.description(
		'What agents may spend on System One in a local day, in US dollars across all agents (0 to 1000, default 1; 0 refuses every agent request) (requires the desktop app)'
	)
	.option(
		'--per-agent <usd|none>',
		'The most one agent may spend in a day, or "none" for no cap of its own (default none)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneSetBudget);

const systemOneKey = systemOne
	.command('key')
	.description('The API key Maestro stores, sealed, for Jev or OpenJev. No verb prints a key');

systemOneKey
	.command('set')
	.description(
		`Store a key read from standard input, never from an argument (requires the desktop app). For example: ${formatStdinPipeHint('s1 key set')}`
	)
	.option('--engine <engine>', 'jev-cloud | openjev (default: the engine in force)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneKeySet);

systemOneKey
	.command('clear')
	.description('Forget the stored key (requires the desktop app)')
	.option('--engine <engine>', 'jev-cloud | openjev (default: the engine in force)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneKeyClear);

systemOne
	.command('test')
	.description(
		'Ask the engine one fixed question and print the answer, the latency and the engine; exits non-zero with no answer (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneTest);

systemOne
	.command('ledger')
	.description(
		'The decision ledger: what each System One run decided, or what its fail policy did with no answer, newest first, kept 30 days (requires the desktop app)'
	)
	.option('--task <task>', 'Only this task (list them with: models tasks)')
	.option(
		'--outcome <outcome>',
		'ok | failed-open | failed-closed | unavailable | cancelled | timeout'
	)
	.option(
		'--text <text>',
		'Only decisions whose row contains this text, case ignored: subject, question, answer, model, outcome, agent'
	)
	.option('--since <time>', 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default: 30 days)')
	.option('--limit <n>', 'At most this many decisions, 1 to 1000 (default 100)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneLedger);

systemOne
	.command('route <prompt>')
	.description(
		'A dry run of the model router: the tier and effort the model-routing task picks for a prompt, the router that decided and its latency, without sending anything. With --agent, also what a turn on the Auto model would launch on for that agent. Exits 6 when the router is off and 7 when it gave no decision (requires the desktop app)'
	)
	.option(
		'--agent <id>',
		'Resolve the decision for this agent: its tier targets, the harness defaults, and the model, effort and place a turn on Auto would launch on (supports partial IDs)'
	)
	.option(
		'--correct <tier>',
		'Record that this prompt needed low | medium | high instead of routing it. The embedding router votes with the correction from the next prompt'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(systemOneRoute);

// The verbs an agent asks System One with: yes, pick, rate, ask, rank, batch,
// and what they cost (usage, cost).
registerSystemOneVerbs(systemOne, {
	yes: systemOneAskCmd.systemOneYes,
	pick: systemOneAskCmd.systemOnePick,
	rate: systemOneAskCmd.systemOneRate,
	ask: systemOneAskCmd.systemOneAsk,
	rank: systemOneAskCmd.systemOneRank,
	batch: systemOneAskCmd.systemOneBatch,
	usage: systemOneSpendCmd.systemOneUsage,
	cost: systemOneSpendCmd.systemOneCost,
	guide: systemOneGuideCmd.systemOneGuide,
	examples: systemOneGuideCmd.systemOneExamples,
});

const modelTiers = models
	.command('tiers')
	.description(
		'Harness tier defaults: which model a low, medium or high task launches on, per harness'
	);

modelTiers
	.command('list')
	.description(
		'Each tier of each harness with its value and where it came from: Harness default (set by you) or Built-in'
	)
	.option('--harness <id>', 'Only this harness (e.g. claude-code, codex, opencode)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsTiersList);

modelTiers
	.command('options <harness>')
	.description(
		'What a harness can launch a tier on: its own catalogue and the model sources, each in the spelling "tiers set" takes (requires the desktop app)'
	)
	.option('--refresh', "Ask the harness again instead of using the app's cached list")
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsTiersOptions);

modelTiers
	.command('suggest <harness>')
	.description(
		'A suggested model per tier with the reason, from what the harness lists; a guess says so, and a tier is blank only when nothing is listed (requires the desktop app)'
	)
	.option('--apply', 'Save the suggested tiers; a tier with no suggestion keeps its value')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsTiersSuggest);

modelTiers
	.command('set <harness> <tier> <target>')
	.description(
		"Set one tier (low | medium | high) of one harness. Target: default (clear it) | provider (the agent's own model) | provider:<model> | <source id>:<model>"
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsTiersSet);

modelTiers
	.command('reset <harness>')
	.description('Put a harness back on the built-in tier table, or one tier with --tier')
	.option('--tier <tier>', 'Only this tier: low | medium | high')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsTiersReset);

const modelConfig = models
	.command('config')
	.description('Local Models configuration: where model files are downloaded from');

modelConfig
	.command('show')
	.description('Show the download base in force (works with Maestro closed)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsConfigShow);

modelConfig
	.command('set <key> <value>')
	.description(
		'Set a Local Models option. Key: download-base, the host models and Hugging Face metadata are requested from (a mirror when your network blocks Hugging Face; "default" restores https://huggingface.co). Every download is still checked against its hash'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsConfigSet);

const modelEndpoints = models
	.command('endpoints')
	.description('Model servers you run: Ollama, LM Studio, or any OpenAI-compatible base URL');

modelEndpoints
	.command('list')
	.description('List configured endpoints (flags an API key variable that is not set)')
	.option('--json', 'Output as JSON lines (for scripting)')
	.action(modelsEndpointsList);

modelEndpoints
	.command('add')
	.description('Add an endpoint. Ollama and LM Studio default to their standard local port')
	.requiredOption('--kind <kind>', 'ollama | lmstudio | openai-compatible')
	.option('--url <url>', 'Base URL (http/https, no credentials); required for openai-compatible')
	.option('--name <name>', 'Display name (default: the kind, e.g. "Ollama")')
	.option(
		'--api-key-env <name>',
		'NAME of the Settings -> Environment variable holding the API key (the key itself is never stored)'
	)
	.option(
		'--forwards-to-cloud',
		'The server passes every request on to a cloud, so its models never count as running on this machine'
	)
	.option('--disabled', 'Add it switched off')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsEndpointsAdd);

modelEndpoints
	.command('update <endpoint>')
	.description('Edit an endpoint, named by id, id prefix, or name; only the fields you pass change')
	.option('--name <name>', 'Display name')
	.option('--url <url>', 'Base URL (http/https, no credentials)')
	.option('--kind <kind>', 'ollama | lmstudio | openai-compatible')
	.option(
		'--api-key-env <name>',
		'NAME of the Settings -> Environment variable holding the API key (the key itself is never stored)'
	)
	.option('--clear-api-key-env', 'Stop sending an API key')
	.option(
		'--forwards-to-cloud',
		'The server passes every request on to a cloud, so its models never count as running on this machine'
	)
	.option('--no-forwards-to-cloud', 'Its models run where its URL points (the default)')
	.option('--enable', 'Switch the endpoint on')
	.option('--disable', 'Switch the endpoint off; tasks assigned to it become unavailable')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsEndpointsUpdate);

modelEndpoints
	.command('remove <endpoint>')
	.description('Remove an endpoint, named by id, id prefix, or name')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsEndpointsRemove);

modelEndpoints
	.command('models <endpoint>')
	.description(
		'List the models an endpoint serves now, for models assign endpoint:<endpoint>:<model> (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsEndpointsModels);

modelEndpoints
	.command('test <endpoint>')
	.description('Send a one-token chat and report latency (requires the desktop app)')
	.option('-m, --model <model>', 'Model to test (default: the first one the server lists)')
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsEndpointsTest);

modelEndpoints
	.command('detect')
	.description(
		'Probe this machine for Ollama, LM Studio and Colibri not yet configured; adds nothing (requires the desktop app)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action(modelsEndpointsDetect);

registerGroup(
	program,
	'profiling',
	'Start/stop a Chromium performance capture in the desktop app (for perf iteration)',
	{
		start: [
			'Begin a performance capture (no-ops if one is already recording)',
			{
				'--max <duration>':
					'Stop after 30s, 1m, 2m, or 5m (or "full": run until the trace buffer fills). The app then ends and saves the capture itself',
				'--send-to <agent>':
					'Agent (name or ID) that gets the saved profile in a new tab for analysis, however the capture ends',
			},
			profilingCmd.profilingStart,
		],
		stop: [
			'Stop the capture and write the compressed .zip bundle to --output',
			{
				'!-o, --output <path>':
					'Destination .zip path (absolute or relative to cwd; ~ expanded). Parent dirs are created.',
			},
			profilingCmd.profilingStop,
		],
		status: [
			'Report whether a capture is recording, its buffer use, time cap, time left, and target agent',
			profilingCmd.profilingStatus,
		],
	},
	{ json: true }
);

registerSubcommands(
	encoreCommand(program, 'maestro-run', 'maestroRun', encoreFlags).description(
		'MaestroRun (macOS): install the launcher and grant it Full Disk Access for scheduled scripts'
	),
	{
		status: [
			'Re-check the launcher: installed version, signature, and Full Disk Access',
			{ '--check-latest': 'Also ask GitHub for the newest release' },
			(options) => maestroRun('status', options),
		],
		install: [
			'Download, verify, and install the newest MaestroRun release for this Mac (or update it)',
			(options) => maestroRun('install', options),
		],
		grant: [
			'Open System Settings on the Full Disk Access list and watch for the switch (the user flips it)',
			{ '--reveal': 'Also show MaestroRun.app in Finder, for dragging into the list' },
			(options) => maestroRun('grant', options),
		],
	},
	{ json: true }
);

const dataviewCmd = encoreCommand(program, 'dataview', 'dataview', encoreFlags).description(
	"Dataview: run a note's Dataview queries, manage the vault index, and choose the vaults DataviewJS trusts"
);

registerSubcommands(
	dataviewCmd,
	{
		'query <file>': [
			"Run a note's dataview and Obsidian Tasks blocks with `this` bound to the note (DataviewJS blocks are desktop-only)",
			{
				'--block <n>':
					'Run only the n-th dataview or tasks block (1-based; dataviewjs fences not counted)',
				'--agent <id>': 'Agent the note belongs to (default: the agent whose folder holds it)',
			},
			(file, options) => dataviewCmdMod.dataviewQuery(file, options),
		],
		'eval <file> <dql>': [
			'Run an ad-hoc DQL query with `this` bound to the note; start with = for an inline expression',
			{ '--agent <id>': 'Agent the note belongs to (default: the agent whose folder holds it)' },
			(file, dql, options) => dataviewCmdMod.dataviewEval(file, dql, options),
		],
		'rendered <file>': [
			"Show when a note's Dataview blocks were last rendered, and whether each output is still current",
			{ '--agent <id>': 'Agent the note belongs to (default: the agent whose folder holds it)' },
			(file, options) => dataviewCmdMod.dataviewRendered(file, options),
		],
		'refresh <file>': [
			"Render all of a note's Dataview blocks again in the app, whatever is cached (scripts only in a trusted vault)",
			{ '--agent <id>': 'Agent the note belongs to (default: the agent whose folder holds it)' },
			(file, options) => dataviewCmdMod.dataviewRefresh(file, options),
		],
		'open <file>': [
			'Open a file of an Obsidian vault in the Obsidian app on this computer',
			(file, options) => dataviewCmdMod.dataviewOpen(file, options),
		],
		tasks: [
			"List the tasks in an agent's vault, filtered as in the Tasks modal (Opt+Cmd+X)",
			{
				'--agent <id>':
					'Agent whose vault to read (default: the agent whose folder holds the current directory)',
				'--status <status>': 'open (default), done, or all',
				'--due <range>': 'any (default), overdue, today, week, upcoming, or none',
				'--search <text>': "Text the task's description must contain",
				'--path <text>': "Text the task's vault-relative file path must contain",
				'--tag <tag>': 'Text one of the task tags must contain',
				'--group-by <group>': 'none, file (default), folder, or due',
				'--sort <field>': 'due (default), priority, or path',
				'--print-query': 'Print the Obsidian Tasks query as a ```tasks block and run nothing',
			},
			(options) => dataviewCmdMod.dataviewTasks(options),
		],
	},
	{ json: true }
);

registerGroup(
	dataviewCmd,
	'index',
	'Inspect or rebuild the Dataview index of a vault',
	{
		'status [root]': [
			'Show the open vault indexes, or one vault root (pages, revision, watcher, cache)',
			(root, options) => dataviewCmdMod.dataviewIndexStatus(root, options),
		],
		'rebuild <root>': [
			"Drop a vault root's index cache and index it again from scratch",
			(root, options) => dataviewCmdMod.dataviewIndexRebuild(root, options),
		],
	},
	{
		beforeOptions: (cmd) =>
			cmd.option('--agent <id>', 'Agent whose SSH remote holds the root (default: a local root)'),
		json: true,
	}
);

registerSubcommands(
	dataviewCmd,
	{
		'trust <root>': [
			'Trust a vault root: its DataviewJS blocks run in the sandbox without asking',
			(root, options) => dataviewCmdMod.dataviewTrust(root, options),
		],
		'untrust <root>': [
			'Stop trusting a vault root: its DataviewJS blocks ask before they run',
			(root, options) => dataviewCmdMod.dataviewUntrust(root, options),
		],
		trusted: [
			'List the vault roots whose DataviewJS blocks run without asking',
			(options) => dataviewCmdMod.dataviewTrusted(options),
		],
	},
	{ json: true }
);

// Maestro Crew commands - live FlashMob stage, UML diagrams, audited persona
// dossiers, 5-horizon spotlights, banter, and One-Click Setup. Hidden and
// refused while `encoreFeatures.crew` is off.
registerCrewCommands(program, encoreFlags, () => loadChunk('crew'));

// SQLite commands - read a database the way the file preview's SQLite viewer shows it
registerGroup(
	program,
	'sqlite',
	'SQLite: inspect, query, and (with --enable-editing) change a database the way the file preview does',
	{
		'info <path>': [
			"Show a SQLite database's page size and count, free pages, encoding, journal mode, user_version, and application_id, and optionally check its integrity",
			{
				'--check <mode>':
					'Also check integrity: quick (PRAGMA quick_check) or full (PRAGMA integrity_check, slower); exits 1 when problems are found',
			},
			(file, options) => sqliteCmd.sqliteInfo(file, options),
		],
		'tables <path>': [
			'List the tables, views, indexes, and triggers in a SQLite database, with row counts and sizes',
			{
				'--internal':
					'Also list internal objects (sqlite_sequence, autoindexes, FTS shadow tables)',
			},
			(file, options) => sqliteCmd.sqliteTables(file, options),
		],
		'schema <path> <object>': [
			"Show a table's or view's columns (type, affinity, nullability, default, primary key, foreign keys), an index's key columns, and the object's CREATE SQL",
			{
				'--kind <kind>':
					'Pick table, view, index, or trigger when a trigger shares a name with another object',
			},
			(file, object, options) => sqliteCmd.sqliteSchema(file, object, options),
		],
		'rows <path> <object>': [
			"Show one window of a table's or view's rows, paged with LIMIT/OFFSET and optionally filtered and sorted in SQLite",
			{
				...sqlitePageOpts(),
				'--sort <column>': 'Sort by this column (server side, ties broken by rowid or primary key)',
				'--desc': 'Sort descending (needs --sort)',
				'--filter <expr>':
					'Filter rows in SQLite, in the viewer\'s filter language (e.g. "status = active and price > 100", or a bare word to search every column)',
			},
			(file, object, options) => sqliteCmd.sqliteRows(file, object, options),
		],
		'count <path> <object>': [
			"Count a table's or view's rows, or the rows a filter matches, the way the viewer's footer counts them",
			{
				'--filter <expr>':
					"Count only the rows this filter matches, in the viewer's filter language",
			},
			(file, object, options) => sqliteCmd.sqliteCount(file, object, options),
		],
		'blob <path> <object> <column>': [
			"Save one BLOB cell to a file, whole, the way the viewer's record view saves it (the database is not changed)",
			{
				'--rowid <id>': "The row, by rowid (`sqlite rows --json` lists each row's rowid)",
				'--offset <n>':
					'The row, by position: what `sqlite rows --offset <n> --limit 1` shows with the same --sort and --filter',
				'--sort <column>': 'Order used to place --offset (as for `sqlite rows`)',
				'--desc': 'Sort descending (needs --sort)',
				'--filter <expr>': 'Filter used to place --offset (as for `sqlite rows`)',
				'!--output <file>': 'File to write; replaced if it exists',
			},
			(file, object, column, options) => sqliteCmd.sqliteBlob(file, object, column, options),
		],
		'query <path> <sql>': [
			"Run one read-only statement (SELECT, WITH, VALUES, EXPLAIN, or a read PRAGMA) the way the viewer's Query mode runs it, and show a window of its result; a statement that would write is refused unless --enable-editing, and an error points at the line and token it is about",
			{
				'+--param <name=value>':
					'Bind a parameter (`?1`, `:id`, or `id`) as TEXT (repeatable); values are bound, never spliced into the SQL',
				'+--param-number <name=value>': 'Bind a parameter as a number (repeatable)',
				'+--param-null <name>': 'Bind a parameter as NULL (repeatable)',
				'--plan':
					"Show the statement's EXPLAIN QUERY PLAN as a tree instead of its rows (full scans, index searches, temporary sorts); nothing is read from the tables",
				...sqlitePageOpts({
					offsetDesc: 'Result rows to skip (not with --plan or --output)',
					limitDesc: 'Rows to show (at most 1000; not with --plan or --output)',
				}),
				'--output <file>':
					"Write EVERY row to this file instead, whole (Query mode's Export): CSV, or JSON Lines for a .jsonl / .ndjson name; the app writes it",
				'--format <format>': 'Export format: csv or jsonl (default: from the --output name)',
				'--enable-editing':
					"Lift the read-only assertion for this one run, as the viewer's Enable editing does in Query mode: a statement that changes the database (INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, ...) runs once in a transaction of its own, the session's first change backing the file up beside itself first. ATTACH, DETACH, VACUUM INTO, and BEGIN/COMMIT stay refused",
				'--dry-run':
					"With --enable-editing, Query mode's Dry run: say what kind of statement it is and what it would change, then change nothing. A write is tried once in a transaction and rolled back (no backup); a read is not run; VACUUM and a writing PRAGMA are not tried",
			},
			(file, sql, options) => sqliteCmd.sqliteQuery(file, sql, options),
		],
		'history <path>': [
			"List the statements run against a database, newest first, as the viewer's Query mode History rail shows them (runs from the viewer and from `sqlite query` alike)",
			{
				'--forget <id>': 'Forget one entry, by its id or the start of it the listing shows',
				'--clear': "Forget the database's whole query history",
			},
			(file, options) => sqliteCmd.sqliteHistory(file, options),
		],
		'log <path>': [
			'List every write made to a database through Maestro, newest first, as the viewer\'s Log shows it: cell edits, inserts, deletes, Undo, Query-mode writes, and transactions, from the viewer and from this CLI alike. Answers "what did I just do to this database"',
			{
				'--limit <n>': ['Writes to show, newest first', '20'],
				'--clear': "Forget the database's whole statement log",
			},
			(file, options) => sqliteCmd.sqliteLog(file, options),
		],
		'set <path> <table> <column>': [
			"Change one cell the way the viewer's table view does: one parameterised UPDATE of the row named by its rowid or primary key. Writes to the database, so it needs --enable-editing; the session's first change backs the file up beside itself first",
			{
				...SQLITE_ROW_KEY_OPTS,
				'--value <text>': 'The new value, bound as TEXT (the column affinity converts it)',
				'--value-number <n>': 'The new value, bound as a number',
				'--null': 'Set the cell to NULL',
				'--if-version <version>':
					"Change nothing unless the row still has this version (`sqlite rows --json` lists each row's `rowVersions`), so a change made since you read it is never overwritten",
				'--enable-editing': SQLITE_ENABLE_EDITING_DESC,
			},
			(file, table, column, options) => sqliteCmd.sqliteSet(file, table, column, options),
		],
		'insert <path> <table>': [
			"Add one row the way the viewer's Insert row does: one parameterised INSERT, columns not given taking their DEFAULT; a NOT NULL, UNIQUE, CHECK, or FOREIGN KEY failure is reported in SQLite's words. Writes to the database, so it needs --enable-editing; the session's first change backs the file up beside itself first",
			{
				'+--value <column=value>':
					'A column value, bound as TEXT (repeatable; the column affinity must keep it as text)',
				'+--value-number <column=value>': 'A column value, bound as a number (repeatable)',
				'+--null <column>':
					'Set a column to NULL (repeatable); a NULL rowid column takes the next rowid',
				'--enable-editing': SQLITE_ENABLE_EDITING_DESC,
			},
			(file, table, options) => sqliteCmd.sqliteInsert(file, table, options),
		],
		'delete <path> <table>': [
			"Remove one row the way the viewer's record view does: one parameterised DELETE of the row named by its rowid or primary key. Foreign keys are enforced, so a row a child still references is refused in SQLite's words, and rows ON DELETE CASCADE or triggers changed are counted. Needs --enable-editing; the session's first change backs the file up beside itself first",
			{
				...SQLITE_ROW_KEY_OPTS,
				'--if-version <version>':
					"Delete nothing unless the row still has this version (`sqlite rows --json` lists each row's `rowVersions`), so a row changed since you read it is never removed",
				'--enable-editing': SQLITE_ENABLE_EDITING_DESC,
			},
			(file, table, options) => sqliteCmd.sqliteDelete(file, table, options),
		],
		'undo <path>': [
			"Take back one write the way the viewer's Undo does: apply the `undo` step that sqlite set, insert, or delete printed (with --json, or as the Undo step line): a cell gets its old value back, an inserted row is removed, a deleted row is put back whole with its rowid. Refused, with nothing written, when the row changed since the write. Needs --enable-editing",
			{
				'--step <json>': 'The undo step as JSON, or @file holding it',
				'--enable-editing': SQLITE_ENABLE_EDITING_DESC,
			},
			(file, options) => sqliteCmd.sqliteUndo(file, options),
		],
		'transaction <path> <sql...>': [
			"Run several statements in ONE transaction, the way the viewer's Begin transaction, Run, and Commit or Roll back do in Query mode: each statement (one per argument, in order) sees what the ones before it changed, each one's outcome and rows are printed, and nothing reaches the file unless --commit and every statement succeeded. The first failure stops it and rolls everything back. Needs --enable-editing",
			{
				'--commit': 'Commit at the end, when every statement ran',
				'--rollback': 'Roll back at the end: see what the statements do, keep nothing',
				'--limit <n>': ['Rows to show per statement that returns rows (at most 1000)', '50'],
				'--enable-editing':
					'Unlock editing for this one call (the tab\'s "Enable editing"); the session\'s first change backs the file up beside itself first',
			},
			(file, statements, options) => sqliteCmd.sqliteTransaction(file, statements, options),
		],
	},
	{ json: true }
);

// Sketch Book commands - the verbs that need no room (spec section 9). Each
// rides `sketch_command` to the SketchService the Sketch tab uses.
const sketchCmd = encoreCommand(program, 'sketch', 'sketchBook', encoreFlags).description(
	'Sketch Book: create, list, open, rename, delete, read, export and share Excalidraw whiteboards owned by an agent, answer @bot requests, run the shared room (stats, kick, unlock, unsuspend, audit), and manage cloud screening consent'
);

sketchCmd
	.command('new')
	.description('Create a sketch owned by a local agent and open it in a background tab there')
	.requiredOption('--agent <id>', 'Agent that owns the sketch (local agents only)')
	.option('--name <name>', 'Sketch name (default: "Untitled Sketch")')
	.option('--background', 'Open the tab without moving the view (the default)')
	.option('--focus', 'Show the new sketch: switch to its agent and tab')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => sketchNew(options));

sketchCmd
	.command('list')
	.description('List every sketch, or the sketches one agent owns')
	.option('--agent <id>', 'Only the sketches this agent owns')
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => sketchList(options));

sketchCmd
	.command('open <sketchId>')
	.description('Show a sketch in a tab on the agent that owns it')
	.option('--background', 'Add the tab without moving the view')
	.option('--focus', 'Switch to the agent and tab (the default)')
	.option('--collaborate', 'Show its Collaborate panel (chat, room and share) too')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchOpen(sketchId, options));

sketchCmd
	.command('rename <sketchId> <name>')
	.description('Rename a sketch (its tabs keep their own labels)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, name, options) => sketchRename(sketchId, name, options));

sketchCmd
	.command('delete <sketchId>')
	.description(
		'Delete a sketch and close its tabs. Refused while it is shared. An agent caller gets a desktop confirmation'
	)
	.option('--yes', 'Delete without the terminal prompt')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchDelete(sketchId, options));

sketchCmd
	.command('close <sketchId>')
	.description("Close a sketch's tab. The drawing stays; `sketch open` brings the tab back")
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchClose(sketchId, options));

sketchCmd
	.command('rename-tab <sketchId> <name>')
	.description("Relabel a sketch's open tab (the sketch keeps its own name)")
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, name, options) => sketchRenameTab(sketchId, name, options));

sketchCmd
	.command('delete-elements <sketchId> <elementId...>')
	.description(
		'Delete elements from the drawing, with the text bound to them (`sketch audit --flagged` names the flagged ones). An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, elementIds, options) => sketchDeleteElements(sketchId, elementIds, options));

sketchCmd
	.command('clear <sketchId>')
	.description('Remove everything drawn. An agent caller gets a desktop confirmation')
	.option('--yes', 'Clear without the terminal prompt')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchClear(sketchId, options));

sketchCmd
	.command('load <sketchId> <file>')
	.description(
		'Replace the drawing with a file: .excalidraw, or a PNG or SVG exported with its scene embedded. An agent caller gets a desktop confirmation'
	)
	.option('--yes', 'Replace without the terminal prompt')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, file, options) => sketchLoad(sketchId, file, options));

sketchCmd
	.command('read <sketchId>')
	.description('Print the saved board: a summary of shapes and connections, or its elements')
	.option('--format <format>', 'summary or elements', 'summary')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchRead(sketchId, options));

sketchCmd
	.command('export <sketchId>')
	.description('Write the saved board to a file as PNG, SVG or Excalidraw JSON')
	.requiredOption('--format <format>', 'png, svg or json')
	.requiredOption('--output <path>', 'File to write (relative paths resolve against the cwd)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchExport(sketchId, options));

sketchCmd
	.command('screening-consent <op>')
	.description(
		'grant, revoke or show your consent to screen guest text on a cloud engine (Jev, OpenJev). An agent caller gets a desktop confirmation'
	)
	.option('--engine <engine>', 'jev or openjev (grant and revoke)')
	.option('--yes', 'Grant without the terminal prompt (you have read what it sends)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((op, options) => sketchScreeningConsent(op, options));

sketchCmd
	.command('share <sketchId>')
	.description(
		'Share a sketch on RunMaestro.ai and print a new link (the room on the first share). An agent caller gets a desktop confirmation'
	)
	.option('--role <role>', 'rw (view and edit, the default) or ro (view only)')
	.option('--expires-days <days>', 'Days until the link expires (default 7 for rw, 30 for ro)')
	.option('--label <label>', 'A name for the link, shown in the Collaborate panel')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchShare(sketchId, options));

sketchCmd
	.command('unshare <sketchId>')
	.description(
		'Stop sharing: delete the room on RunMaestro.ai (the sketch stays). An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchUnshare(sketchId, options));

sketchCmd
	.command('revoke-link <sketchId> <capId>')
	.description(
		'Revoke one share link (its id is in sketch share and sketch list --json). An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, capId, options) => sketchRevokeLink(sketchId, capId, options));

sketchCmd
	.command('link <sketchId> <capId>')
	.description(
		"Print a live share link again (the Collaborate panel's Copy link). An agent caller gets a desktop confirmation"
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, capId, options) => sketchLink(sketchId, capId, options));

sketchCmd
	.command('reset-link <sketchId> <capId>')
	.description(
		'Revoke one share link and print its replacement with the same access. An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, capId, options) => sketchResetLink(sketchId, capId, options));

sketchCmd
	.command('rotate <sketchId>')
	.description(
		'Reset all access: revoke every link, clear the room, re-upload under a new key. An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchRotate(sketchId, options));

sketchCmd
	.command('owner <op>')
	.description("status, register or sign-out: this device's RunMaestro.ai sign-in for sharing")
	.option('--email <address>', 'The address to confirm (register)')
	.option('--wait', 'Wait for the confirmation link to be clicked (register, up to 15 minutes)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((op, options) => sketchOwner(op, options));

sketchCmd
	.command('chat <sketchId> [message...]')
	.description(
		"Read a sketch's chat, or post a message as you first. A message that starts with @bot asks the agent; anything else goes to the room. An agent caller's post gets a desktop confirmation, and an agent caller never reads a guest's text"
	)
	.option('--last <n>', 'How many of the newest messages to print (default 20)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, message, options) => sketchChat(sketchId, message ?? [], options));

sketchCmd
	.command('requests')
	.description(
		'List open @bot requests: approvals, running turns, held replies, and your messages that can run with full access'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((options) => sketchRequests(options));

sketchCmd
	.command('approve <replyTo>')
	.description(
		'Run a guest @bot request (the approval chip): restricted posture. An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((replyTo, options) => sketchBotDecision('approve', replyTo, options));

sketchCmd
	.command('deny <replyTo>')
	.description('Deny a guest @bot request (the approval chip); it counts toward their lockout')
	.option('--json', 'Output as JSON (for scripting)')
	.action((replyTo, options) => sketchBotDecision('deny', replyTo, options));

sketchCmd
	.command('escalate <replyTo>')
	.description(
		'Run with full access: run your own @bot message again once, after a guest edit made it restricted. An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((replyTo, options) => sketchBotDecision('escalate', replyTo, options));

sketchCmd
	.command('publish <replyTo>')
	.description(
		'Publish anyway: post a bot reply the outbound screen held. An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((replyTo, options) => sketchBotDecision('publish', replyTo, options));

sketchCmd
	.command('discard <replyTo>')
	.description('Discard a held bot reply: the request ends as failed')
	.option('--json', 'Output as JSON (for scripting)')
	.action((replyTo, options) => sketchBotDecision('discard', replyTo, options));

sketchCmd
	.command('bot-policy <sketchId> [policy]')
	.description(
		'Who may ask the agent: conductor (only you) or writers (read-write guests too, each request needs your approval). No policy prints it. An agent setting writers gets a desktop confirmation'
	)
	.option(
		'--yes',
		'Turn writers on without the terminal confirmation (after reading what it allows)'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, policy, options) => sketchBotPolicy(sketchId, policy, options));

sketchCmd
	.command('stats <sketchId>')
	.description(
		"Print the shared sketch's room (the Collaborate panel): screening, members with their counters and lock state, links with expiry and @bot suspension"
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchStats(sketchId, options));

sketchCmd
	.command('kick <sketchId> <actorId>')
	.description(
		'Disconnect a guest and block that device for a while (60 minutes by default). Temporary: revoke the link to keep someone out'
	)
	.option('--minutes <minutes>', 'How long the device stays blocked, 1 to 1440 (default 60)')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, actorId, options) => sketchKick(sketchId, actorId, options));

sketchCmd
	.command('unlock <sketchId> <actorId>')
	.description(
		"Clear a guest's lockout (3 rejected @bot requests in a row) so they may ask the agent again. An agent caller gets a desktop confirmation"
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, actorId, options) => sketchUnlock(sketchId, actorId, options));

sketchCmd
	.command('unsuspend <sketchId> <capId>')
	.description(
		'Give a link back its @bot access after the server suspended it (5 rejected requests). An agent caller gets a desktop confirmation'
	)
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, capId, options) => sketchUnsuspend(sketchId, capId, options));

sketchCmd
	.command('audit <sketchId>')
	.description(
		"Print the guardrail's audit log for a sketch: every screening decision (never the text), and the elements withheld as flagged"
	)
	.option('--flagged', 'Only the elements whose newest decision is flagged')
	.option('--json', 'Output as JSON (for scripting)')
	.action((sketchId, options) => sketchAudit(sketchId, options));

// Quick Chat commands - the hotkey-summoned floating chat window
const qcSimple = (
	verb: 'show' | 'hide' | 'return' | 'toggle' | 'status' | 'new' | 'history' | 'stop',
	desc: string
): SubcommandEntry => [desc, (options) => quickChat(verb, {}, options)];
const qcState = (
	verb: 'keep' | 'pin' | 'tab' | 'thinking' | 'font',
	desc: string
): SubcommandEntry => [
	desc,
	(state: string | undefined, options) => quickChat(verb, { state }, options),
];
const qcMsg = (verb: 'reveal' | 'new-tab' | 'steer', desc: string): SubcommandEntry => [
	desc,
	(messageId: string | undefined, options) => quickChat(verb, { messageId }, options),
];
registerSubcommands(
	encoreCommand(program, 'quick-chat', 'quickChat', encoreFlags).description(
		'Drive the Quick Chat window: a floating chat with one agent, summoned by a hotkey'
	),
	{
		show: qcSimple('show', 'Open the Quick Chat window (same as the hotkey when it is closed)'),
		hide: qcSimple('hide', 'Close the Quick Chat window; the conversation is kept'),
		return: qcSimple(
			'return',
			'Close the Quick Chat window and bring Maestro forward (the show-Maestro hotkey)'
		),
		toggle: qcSimple(
			'toggle',
			'Open the window, focus it, or close it (exactly what the hotkey does)'
		),
		status: qcSimple(
			'status',
			'Show the window state, the agent, the mode, and the current conversation'
		),
		'send [message...]': [
			'Send a message in the current Quick Chat (starts a chat if none is open); --image attaches images',
			{ '--image <path...>': 'Image file(s) to send with the message (PNG, JPG, GIF, WebP)' },
			(words: string[], options) => quickChat('send', { text: words.join(' ') }, options),
		],
		new: qcSimple(
			'new',
			"Start a new chat (the previous one finishes any reply in progress; an ephemeral one is then deleted). In Daily tab mode it alternates between today's chat and a new tab"
		),
		'keep [state]': qcState(
			'keep',
			'Keep the current chat as a visible tab on its agent ("off" makes it ephemeral)'
		),
		'pin [state]': qcState(
			'pin',
			'Float the window above other windows ("off" lets it fall behind them)'
		),
		'tab [target]': qcState(
			'tab',
			"Where the next message goes: a tab id (from status), new, auto, daily (today's Quick Chat YYYY-MM-DD tab), or yesterday (yesterday's, if it still exists); the chat stays there (no target prints it)"
		),
		'thinking [mode]': qcState(
			'thinking',
			"Show the agent's reasoning: off, on (until the answer arrives), sticky (kept), or cycle (no mode prints it)"
		),
		'font [size]': qcState(
			'font',
			'Text size of the conversation: in, out, reset, or a size such as 120% (no size prints it)'
		),
		'agent <agent-id>': [
			'Switch Quick Chat to another agent and start a new chat there',
			(agent: string, options) => quickChat('agent', { agent }, options),
		],
		'reveal [message-id]': qcMsg(
			'reveal',
			'Open a tab of the chat in the main Maestro window: the tab a message went to, or the latest'
		),
		'new-tab [message-id]': qcMsg(
			'new-tab',
			'Send a message to a new tab instead of the tab it went to: out of the queue, or stopped and sent again if it already ran (default: the latest queued one)'
		),
		'steer [message-id]': qcMsg(
			'steer',
			'Steer a queued message into the reply already running in its tab, so the agent changes course now instead of answering it afterwards (default: the latest steerable one)'
		),
		history: qcSimple(
			'history',
			"List the recent chats, newest first (what the window's History button shows)"
		),
		'recall <chat>': [
			'Bring back a recent chat (its agent, tab, and messages): its number in `history`, its id, or an id prefix',
			(chat: string, options) => quickChat('recall', { chatId: chat }, options),
		],
		stop: qcSimple('stop', 'Stop the replies in progress and withdraw the messages still queued'),
		bounds: [
			'Move or resize the window, as dragging it does, and remember it (--height is the conversation height)',
			{
				'--x <px>': 'Left edge, in screen points (give with --y)',
				'--y <px>': 'Top edge, in screen points (give with --x)',
				'--width <px>': 'Width',
				'--height <px>': 'Height of the conversation shape',
			},
			(options) => quickChat('bounds', {}, options),
		],
	},
	{ json: true }
);

// Cadenza and Movement commands (Concerto)
registerSubcommands(
	encoreCommand(program, 'cadenza', 'concerto', encoreFlags).description(
		'Open small cadenza views to display or track work in the Maestro desktop app'
	),
	{
		'open <id>': [
			'Open (or replace by id) a cadenza view',
			{
				'--type <type>':
					'tracker | file | markdown | image | code | view | html | decision (default: tracker)',
				'--title <text>': 'Header label for the panel',
				'--body <text>':
					'Body content - tracker line, markdown/code source, JSON block spec (--type view), HTML document, or decision prompt',
				'--body-file <path>': 'Read body content from a file (markdown, view JSON, code, or HTML)',
				'--path <path>':
					'File/image path (required for file and image; for --type code, shows that file as a snippet)',
				'--lang <lang>': 'Language for --type code highlighting (inferred from --path if omitted)',
				'+--option <label:value>':
					'A decision button (repeatable); clicking replies value to --agent. Requires --type decision',
				'-c, --color <color>': 'green | yellow | orange | red | theme (default: theme)',
				'-a, --agent <id>':
					'Owning agent - lets a file cadenza expand into its tab, and the reply target for --type decision',
			},
			cadenzaCmd.cadenzaOpen,
		],
		'update <id>': [
			'Update fields of an open cadenza in place (the living view)',
			{
				'--title <text>': 'New header label',
				'--body <text>': 'New body content (tracker line or markdown source)',
				'--body-file <path>': 'Read new body content from a file',
				'--path <path>': 'New file/image path',
				'-c, --color <color>': 'green | yellow | orange | red | theme',
			},
			cadenzaCmd.cadenzaUpdate,
		],
		'close <id>': ['Close a cadenza view by id', cadenzaCmd.cadenzaClose],
	},
	{ json: true }
);

registerSubcommands(
	encoreCommand(program, 'movement', 'concerto', encoreFlags).description(
		'Compose the agent-driven movement (free-placed data views) in the Maestro main window'
	),
	{
		'begin <id>': [
			'Reserve a host-rendered Concerto shell without opening the stage',
			{
				'!--title <text>': 'Concerto title shown in its frame',
				'--x <px>': 'X position (px from the Concerto stage left)',
				'--y <px>': 'Y position (px from the Concerto stage top)',
				'--width <px>': 'Shell width in px (default: 880)',
				'--height <px>': 'Shell height in px (default: 560)',
			},
			movementCmd.movementBegin,
		],
		'add <id>': [
			'Add or replace a native data view or HTML mockup without opening the stage',
			{
				'--type <type>': 'view | html (default: view)',
				'--x <px>': 'X position (px from movement left)',
				'--y <px>': 'Y position (px from movement top)',
				'--width <px>': 'Item width in px (default: 500 view, 880 html)',
				'--height <px>': 'Optional fixed item height in px (default: fit content)',
				'--title <text>': 'Item header title',
				'--body <content>':
					'Block spec JSON for --type view, or a complete document for --type html',
				'--body-file <path>': 'Read the view JSON or HTML document from a file',
				'--html-file <path>': 'Read an HTML document from a file (implies --type html)',
			},
			movementCmd.movementAdd,
		],
		'update <id>': [
			'Update fields of an existing movement item in place',
			{
				'--type <type>': 'Switch or confirm the item type: view | html',
				'--x <px>': 'New X position',
				'--y <px>': 'New Y position',
				'--width <px>': 'New width',
				'--height <px>': 'New fixed height',
				'--title <text>': 'New title',
				'--body <content>': 'New block spec JSON or HTML document',
				'--body-file <path>': 'Read the new view JSON or HTML document from a file',
				'--html-file <path>': 'Read a new HTML document from a file (implies --type html)',
			},
			movementCmd.movementUpdate,
		],
		'move <id>': [
			'Reposition a movement item',
			{ '!--x <px>': 'New X position', '!--y <px>': 'New Y position' },
			movementCmd.movementMove,
		],
		'remove <id>': ['Remove a movement item by id', movementCmd.movementRemove],
		clear: ['Remove all movement items', movementCmd.movementClear],
		'progress <id>': [
			"Report one Concerto track's current design phase and subdivision",
			{
				'!--title <text>': 'Concerto title shown in the pipeline',
				'!--phase <phase>': 'composing | refining | arranging | reviewing | testing',
				'--step <n>': 'Active one-based substep (default: 1)',
				'--steps <n>': 'Planned substeps in this phase, 1 through 8 (default: 1)',
				'--notes <pattern>':
					'Comma-separated quarter/eighth/sixteenth notes with optional +dotted, +triad, or +tie',
			},
			movementCmd.movementProgress,
		],
		state: [
			'Read the current movement layout (items + size) to compose around it',
			movementCmd.movementState,
		],
		'inspect <id>': [
			'Capture a visible HTML Movement preview (requires an open stage) and diagnostics',
			{ '!--output <png>': 'Write the live mockup screenshot to this PNG path' },
			movementCmd.movementInspect,
		],
		'interact <id>': [
			'Interact with a live HTML Movement by CSS selector',
			{
				'--click <selector>': 'Click the matching element',
				'--type <selector>': 'Enter text into the matching input or editable element',
				'--value <text>': 'Text used with --type',
			},
			movementCmd.movementInteract,
		],
	},
	{ json: true }
);

registerSubcommands(
	program,
	{
		'app-stats': [
			'Show what Maestro costs this computer, as Debug: View Application Stats does: memory, CPU and processes for Electron, agent trees and the model server, resident local models, and Local Models disk',
			appStats,
		],
	},
	{ json: true }
);

// The System Log Viewer: read (its pills, search and Export) and Clear.
registerGroup(
	program,
	'logs',
	"Read or clear the System Log Viewer's logs: Maestro's own log and the model server's, interleaved newest first (default: show)",
	{
		show: [
			'Print the logs the viewer shows, in its Export format',
			{
				'--source <ids>': `Sources to read, comma-separated (default: all): ${LOGS_SOURCE_HELP}`,
				'--level <levels>': `Levels to keep, comma-separated (default: all): ${LOGS_LEVEL_HELP}`,
				'--context <context>': 'Only entries from this context (e.g. WebServer)',
				'--since <time>': 'Only entries since then: 30m, 2h, ISO-8601, or epoch',
				'--search <text>': 'Keep entries whose message, context or data contain this text',
				'--limit <n>': 'Keep only the newest n matching entries',
				'-o, --output <file>': 'Write the entries to a file instead, as Export does',
			},
			(options) => logs(options),
			{ commandOptions: { isDefault: true } },
		],
		clear: [
			"Clear Maestro's own log, as the viewer's Clear button does (file logs are kept)",
			(options) => logsClear(options),
		],
	},
	{ json: true }
);

// Support package and feedback commands
registerSubcommands(
	program,
	{
		'support-package': [
			'Write a sanitized support (debug) package zip, as Create Debug Package does, without a save dialog',
			{
				'!-o, --output <dir>':
					'Directory to write maestro-debug-<timestamp>.zip into (created if missing; ~ expanded)',
				'--no-logs': 'Leave out application logs',
				'--no-errors': 'Leave out recent errors',
				'--no-sessions': 'Leave out agent/session metadata',
				'--no-group-chats': 'Leave out group chat metadata',
				'--no-batch-state': 'Leave out Auto Run state',
				'--allow-secrets':
					'Write the package even when the secret screen finds a possible credential (default: refuse and list them, masked)',
			},
			supportPackage,
		],
	},
	{ json: true }
);

registerGroup(
	program,
	'feedback',
	'Send Feedback from the CLI: check gh, find duplicates, +1 an issue, or file a new one (open the modal with `open feedback`)',
	{
		auth: [
			'Check that the GitHub CLI (gh) is installed, logged in, and allowed to file on the feedback repo (required to file); names the gh account, and prints the login command when signing in can fix it',
			{ '--fresh': 'Skip the cached verdict (after logging in elsewhere)' },
			feedbackCmd.feedbackAuth,
		],
		login: [
			'Sign the GitHub CLI in for feedback (gh auth login, device code + browser), as the modal\'s "Log in to GitHub" does',
			undefined,
			feedbackCmd.feedbackLogin,
			{ json: 'Output the result as JSON (for scripting)' },
		],
		accounts: [
			'List the provider accounts the Feedback chat can run as, in the order it tries them (first usable one wins)',
			{
				'--use <key>': 'Make this account (a key from the list) the one the next chat tries first',
				'--clear': 'Forget the remembered account and pick automatically again',
			},
			feedbackCmd.feedbackAccounts,
		],
		diagnose: [
			'Read the live app state the Feedback chat starts from: agents that are busy, errored, limit-paused, retrying, or running Auto Run, plus recent warnings and errors (redacted, read-only)',
			feedbackCmd.feedbackDiagnose,
		],
		'search <query>': [
			'Search RunMaestro/Maestro for issues matching a description',
			feedbackCmd.feedbackSearch,
		],
		submit: [
			'File a GitHub issue exactly as the Feedback modal does. Stops on likely duplicates unless --force',
			{
				'!-c, --category <category>': 'bug | feature | improvement | general',
				'!-s, --summary <text>': 'One-line summary (max 120 chars; becomes the title)',
				'!-e, --expected <text>': 'Expected behavior (bug) or desired outcome (other categories)',
				'!-a, --actual <text>': 'Actual behavior (bug) or details (other categories)',
				'--steps <text>': 'Steps to reproduce',
				'--context <text>': 'Additional context',
				'--attach <image...>':
					'Screenshots to attach: PNG, JPG, GIF, or WebP, up to 5 files, 10 MB each',
				'--support-package':
					'Generate a sanitized support package and link it from the issue (the modal checkbox)',
				'--force': 'File even when possible duplicates exist',
				'--allow-secrets':
					'File even when the secret screen finds a possible credential (default: refuse and list them, masked)',
			},
			feedbackCmd.feedbackSubmit,
		],
		'subscribe <issue>': [
			'Add a +1 to an existing issue instead of filing a duplicate',
			{
				'--comment <text>': 'Also post this comment on the issue',
				'--allow-secrets':
					'Post the comment even when the secret screen finds a possible credential in it',
			},
			feedbackCmd.feedbackSubscribe,
		],
	},
	{ json: true }
);

// Stats commands - introspect the Usage Dashboard's SQLite store
const statsCommand = withJson(
	withRangeOption(
		encoreCommand(program, 'stats', 'usageStats', encoreFlags).description(
			'Show aggregated Usage Dashboard metrics for a time range'
		)
	),
	'Output the full aggregation object as JSON'
).action(statsCmd.stats);

// `stats` owns `--range` and `--json` too, and Commander hands a flag to the
// first command that knows it, so the flags written after `models` land on the
// parent. `optsWithGlobals()` reads them from wherever they landed.
withJson(
	withRangeOption(
		statsCommand
			.command('models')
			.description(
				"Show what every model other than a provider's own did: sources, tasks, agents on a model source, System One and the token proxy (the Usage Dashboard's Models tab)"
			)
	),
	'Output the full model usage record as JSON'
).action((_options: unknown, command: Command) => statsCmd.statsModels(command.optsWithGlobals()));

withJson(
	withRangeOption(
		encoreCommand(program, 'stats-tokens', 'usageStats', encoreFlags).description(
			'Show token usage, cost, tokens per second (average and peak) per provider and model, and the throughput level'
		)
	).option('--refresh', "Re-read changed transcripts instead of the app's cached result"),
	'Output the full token usage object as JSON'
).action(statsCmd.statsTokens);

registerSubcommands(program, {
	// Not gated on Usage & Stats: About Maestro's Global Statistics, which this reads, is not.
	'stats-lifetime': [
		"Show lifetime usage (About's Global Statistics): cost, tokens and sessions per provider and source, and the first-use date",
		undefined,
		statsCmd.statsLifetime,
		{ json: 'Output the full lifetime usage object as JSON' },
	],
	// Not gated: About Maestro's standing strip, which this reads, is not.
	'leaderboard-standing': [
		"Show your leaderboard standing (About's standing strip): your rank, and the conductors directly ahead and behind with the time between you",
		undefined,
		leaderboardCmd.leaderboardStanding,
		{ json: 'Output the standing object as JSON' },
	],
	// Not gated: About Maestro's "Share Your Card", which this mirrors, is not.
	'achievement-card': [
		"Copy or save your achievement share card (About's Share Your Card): the same PNG the preview shows",
		{
			'-o, --output <png>': 'Write the PNG here (no save dialog; ~ expanded)',
			'--copy': 'Put the card on the clipboard',
			'--background <n|name>':
				'The painting to draw on, by number or name (default: the one last chosen in the preview)',
			'--list-backgrounds': 'List the paintings and exit',
		},
		achievementCard,
		{ json: 'Output the result as JSON' },
	],
	'stats-project-tokens': [
		"Show the token usage this machine's host answers a peer for projects kept here (SSH and hosted agents)",
		{
			'!--provider <id>': 'Provider id (claude-code, codex, ...)',
			'!+--project <path>': 'Working directory on this machine (repeatable)',
		},
		statsCmd.statsProjectTokens,
		{ json: 'Output the conversations and unreadable providers as JSON' },
	],
	'stats-indexing': [
		'Show progress of a usage-data scan (a one-time re-read after an upgrade, or a first index)',
		{
			'--wait': 'Block until no scan is running, printing progress each second',
			'--timeout <seconds>': 'With --wait, give up after this many seconds (exit code 1)',
		},
		statsCmd.statsIndexing,
		{ json: 'Output as JSON' },
	],
});

withJson(
	encoreCommand(program, 'stats-query <sql>', 'usageStats', encoreFlags)
		.description('Run a read-only SQL query against the stats database (SELECT / read PRAGMA only)')
		.option(
			'-p, --param <value>',
			'Bind a value to a positional ? placeholder (repeatable, in order)',
			collect,
			[]
		),
	'Output rows as JSON instead of a tab-separated table'
).action(statsCmd.statsQuery);

// Offered from December 1 to January 15 only, so the rest of the year no help lists it.
withJson(
	encoreCommand(program, 'stats-season', 'usageStats', {
		...encoreFlags,
		usageStats: encoreFlags.usageStats && isSeasonReviewOpen(),
	}).description(
		"Show the year's stats and cast behind the Season in Review film (December 1 to January 15)"
	),
	'Output the stats and the film plan as JSON'
).action(statsCmd.statsSeason);

const statsCommands: SubcommandMap = {
	'stats-delegation': [
		'Show the delegation split (interactive vs Auto Run vs Auto Drive turns vs Cue runs) for a range and per day',
		rangeOpt(),
		statsCmd.statsDelegation,
		{ json: 'Output totals, delegated share, and the per-day split as JSON' },
	],
	'stats-cue': [
		'Show the Usage Dashboard Cue tab: run totals, durations, and per-pipeline breakdowns',
		{
			...rangeOpt(),
			'+--exclude-trigger <type>':
				'Leave out a trigger type, like the Cue tab filter chips (repeatable)',
		},
		statsCmd.statsCue,
		{ json: 'Output the full Cue statistics object as JSON' },
	],
	'stats-plan-usage': [
		'Show the last sampled plan usage per Anthropic (Claude), OpenAI (Codex), and Antigravity account',
		{ '--provider <provider>': 'Only one provider: claude, codex, or antigravity' },
		statsCmd.statsPlanUsage,
		{ json: 'Output the accounts as JSON' },
	],
	'stats-agents': [
		'Show Agents Over Time: agents that existed each day, plus created and deleted',
		rangeOpt(),
		statsCmd.statsAgents,
		{ json: 'Output the daily series as JSON' },
	],
	'stats-activity': [
		'Show Auto Run runs, wizard runs, resilience outages, Auto Drive answers, and shortcut presses for a range and per day',
		rangeOpt(),
		statsCmd.statsActivity,
		{ json: 'Output totals and the daily counts as JSON' },
	],
	'stats-refusals': [
		'Show refused turns, what came of them, and the refusal rate, by model, category, agent and surface',
		rangeOpt(),
		statsCmd.statsRefusals,
		{ json: 'Output the summary and the daily counts as JSON' },
	],
	'stats-refusals-import': [
		'Import past refusals from the Claude Code transcripts on this machine, as counts with no rate (the Import button of the Refusals tab)',
		{
			'--days <n>': 'How many days back to read (default: 30)',
			'--status': 'Show how the last import went, and start none',
			'--cancel': 'Stop the running import; nothing is added',
		},
		statsCmd.statsRefusalsImport,
		{ json: 'Output the final import state as JSON' },
	],
	'stats-export': [
		'Export everything the Usage Dashboard reads for a range (the Export button)',
		{
			'!-o, --output <path>': 'File to write (a .zip of CSVs, or a .json file)',
			'-f, --format <format>': 'csv (a zip of CSV files) or json (default: csv)',
			...rangeOpt(),
		},
		statsCmd.statsExport,
		{ json: 'Output the result (path, row counts, notes) as JSON' },
	],
};
registerSubcommands(program, statsCommands);

// Plugin authoring commands
registerGroup(
	program,
	'plugin',
	'Author, validate, sign, and package Maestro plugins',
	{
		list: [
			'Read installed plugin versions, load status, and enable state from the desktop',
			undefined,
			(options) => pluginCmd.pluginRuntime('list', undefined, options),
			{ json: 'Output as JSON' },
		],
		'update <dir>': [
			'Update an installed plugin from a local package directory, preserving data',
			undefined,
			(dir, options) => pluginCmd.pluginRuntime('update', dir, options),
			{ json: 'Output the resulting plugin registry as JSON' },
		],
		'init [dir]': [
			'Scaffold a new plugin in <dir> (defaults to the current directory)',
			{
				'--tier <0|1|2>': 'Plugin trust/capability tier (default 1)',
				'--id <id>': 'Plugin id (defaults to a slug of the directory name)',
				'--name <name>': 'Human-readable plugin name (defaults to the id)',
				'--force': 'Scaffold into a non-empty directory',
			},
			(dir, options) => pluginCmd.pluginInit(dir, options),
		],
		'validate [dir]': [
			'Validate <dir>/plugin.json and, when present, its signature.json',
			{
				'--trusted-key <keys>':
					'Comma-separated base64 public keys to treat as trusted when resolving signature status',
			},
			(dir, options) => pluginCmd.pluginValidate(dir, options),
		],
		'sign <dir>': [
			'Sign <dir> with ed25519 and write signature.json',
			{
				'--key <path>': 'Private key to sign with (PEM, or base64-encoded PKCS8 DER)',
				'--gen-key': 'Generate a fresh ed25519 keypair (requires --key-out)',
				'--key-out <path>': 'Where to write the generated private key (with --gen-key)',
			},
			(dir, options) => pluginCmd.pluginSign(dir, options),
		],
		'pack <dir>': [
			'Package <dir> into a distributable archive (excludes node_modules/.git/keys)',
			{ '--out <file>': 'Output archive path (default <id>-<version>.tgz)' },
			(dir, options) => pluginCmd.pluginPack(dir, options),
		],
	},
	{ json: true }
);

// MCP bridge command
registerGroup(program, 'mcp', 'Model Context Protocol bridge for Maestro plugin tools', {
	serve: [
		'Run an MCP stdio server exposing registered plugin tools (spawned by an agent via its MCP config)',
		{ '--tab <id>': 'Originating desktop tab id (diagnostics only)' },
		(options) => mcpServe(options),
	],
});

// Every command shows its examples in `--help` and in `reference`.
applyCommandExamples(program);

// The tree walk in src/__tests__/cli/command-tree.test.ts imports this module for
// `program`; it must not parse the test runner's argv.
export { program };
// Commander auto-switches to from: 'electron' when process.versions.electron is
// set, which is still true under ELECTRON_RUN_AS_NODE=1. In that mode Commander
// only strips argv[0] and treats the script path as the first user command.
// Force node-style argv parsing so the shim that spawns us via Electron-as-Node
// (see MaestroCliManager.writeUnixShim / writeWindowsShim) works correctly.
if (!process.env.VITEST) {
	program.parse(process.argv, { from: 'node' });
}
