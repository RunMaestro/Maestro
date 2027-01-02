// Local Models, System One, and A Cappella voice CLI commands chunk
// (`dist/cli/maestro-cli-models.cjs`). The `models`, `s1`, `voice` and
// `search` verbs, kept apart so their model, audio and routing dependencies
// load only when one of them runs. `loadUserLocalModels` lives here too: it
// fills the catalog module these verbs read, and a catalog bundled into
// another chunk would be a separate copy.

export { notifySpeak } from '../notify-speak';
export {
	modelsEndpointsAdd,
	modelsEndpointsDetect,
	modelsEndpointsList,
	modelsEndpointsModels,
	modelsEndpointsRemove,
	modelsEndpointsTest,
	modelsEndpointsUpdate,
} from '../models-endpoints';
export { modelsConfigSet, modelsConfigShow } from '../models-config';
export {
	modelsAssign,
	modelsMap,
	modelsRefusalAdd,
	modelsRefusalList,
	modelsRefusalMove,
	modelsRefusalRemove,
	modelsTasks,
} from '../models-assign';
export {
	modelsAddHf,
	modelsCancel,
	modelsInstall,
	modelsList,
	modelsRemoveHf,
	modelsPause,
	modelsRemove,
	modelsVerify,
} from '../models-manage';
export { modelsRun } from '../models-run';
export { modelsScreen } from '../models-screen';
export { modelsRuntimesInstall, modelsRuntimesList } from '../models-runtimes';
export {
	modelsIndex,
	modelsIndexBrowse,
	modelsIndexClear,
	modelsIndexStorage,
} from '../models-index';
export { modelsProxyBlock, modelsProxyCache, modelsProxyStatus } from '../models-proxy';
export {
	modelsTiersList,
	modelsTiersOptions,
	modelsTiersReset,
	modelsTiersSet,
	modelsTiersSuggest,
} from '../models-tiers';
export {
	modelsServerKey,
	modelsServerSet,
	modelsServerStart,
	modelsServerStatus,
	modelsServerStop,
} from '../models-server';
export { modelsPoolAdd, modelsPoolRemove, modelsPoolSet, modelsPoolStatus } from '../models-pool';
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
} from '../system-one';
export { systemOneRoute } from '../system-one-route';
export { modelsStatus } from '../models-status';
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
} from '../voice-wake';
export {
	voiceInputList,
	voiceInputSet,
	voiceLatency,
	voiceDictate,
	voiceForceSend,
	voiceListen,
	voiceListenMode,
	voiceMute,
	voiceScope,
	voiceSay,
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
} from '../voice';
export {
	voiceCredentialsClear,
	voiceCredentialsList,
	voiceCredentialsSet,
	voiceCredentialsTest,
	voiceProvidersList,
	voiceProvidersSet,
	voiceVoicesList,
	voiceVoicesStudio,
	voiceVoicesPreview,
	voiceVoicesSet,
	voiceDefaultAgentClear,
	voiceDefaultAgentSet,
	voiceDefaultAgentShow,
	voiceWakePhraseClear,
	voiceWakePhraseList,
	voiceWakePhraseSet,
} from '../voice-providers';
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
} from '../voice-devices';
export { search } from '../search';
export { tabSuggestCleanup } from '../tab-suggest-cleanup';
export { agentTestRunOn } from '../agent-test-run-on';
export { loadUserLocalModels } from '../../services/local-model-settings';
export * as systemOneAskCmd from '../system-one-ask';
export * as systemOneSpendCmd from '../system-one-spend';
export * as systemOneGuideCmd from '../system-one-guide';
