/**
 * Owner-operator remote surface, shared by existing web-desktop and Lite.
 * Exact inventory: new IPC registrations are NOT automatically remote APIs.
 * Host lifecycle, security administration, native client UI, trusted renderer
 * request/reply channels and credential management are deliberately absent.
 */
import { conductorEnvReport } from '../../../shared/agentEnvironment';
import { canonicalJson } from '../../../shared/canonicalJson';

const METHODS: Record<string, string> = {
	// Voice settings and the send wait. A SESSION runs over the paired-device
	// channel instead (`web-desktop/browser-voice.ts`), which knows whose microphone
	// is open; the session channels here would act on the desktop's own. Pairing,
	// device administration, stored keys and the host's microphone stay desktop-only.
	// `list-credentials` answers whether a key is stored, never the key.
	acappella:
		'apply-providers get-send-wait hotkey-status last-turn list-credentials list-voices set-send-wait voice-studio-status',
	agent: 'clearError retryAfterError',
	agentRun: 'cancel event events list merge record resolveFinding retry show',
	agentSessions:
		'deleteMessagePair getAllNamedSessions getAvailableStorages getGlobalStats getOrigins getPath hasStorage list listPaginated read readHandoffRows releaseSnoozedTranscript removeHandoffRows saveHandoffRows search setSessionName setSessionPins setSessionStarred snapshotStarredTranscript',
	agents:
		'translateProvider consumeCodexResetCredit detect discoverSlashCommands get getAllCapabilities getAllCustomArgs getAllCustomEnvVars getAllCustomPaths getAllSnapshots getAntigravityUsageSnapshots getCapabilities getClaudeUsageAccountKeys getClaudeUsageSnapshots getCodexResetCredits getCodexUsageAccountKeys getCodexUsageSnapshots getConfig getConfigOptions getConfigValue getCustomArgs getCustomEnvVars getCustomPath getKnownAuthDirs getKnownEnvVarKeys getLimitResetAt getMaestroPDetectedPath getModels getRemoteMaestroPAvailable getSnapshot refresh reprobe setConfig setConfigValue setCustomArgs setCustomPath',
	aiCommand: 'suggest',
	antigravity: 'usage:refresh-all',
	// Read-only: what a bug report says about the host (version, commit, OS), and its hostname.
	// A browser client draws an agent's modal and answers it like any window.
	agentModals: 'list recent reopen respond',
	app: 'getDiagnostics getHostName getStartedAt',
	attachments: 'delete getPath list load save',
	// Removing a queued Auto Drive message lets go of the callback that waits for it.
	// The reply filter is read and rewritten from the browser's Edit Agent too.
	autoDrive: 'getFilter release writeFilter',
	autorun:
		'cancelVerifyCommand countTasks createBackup createWorkingCopy deleteBackups deleteFolder deleteImage hasDocuments listDocs listImages readDoc replaceImage restoreBackup runVerifyCommand saveImage unwatchFolder unwatchStatus watchFolder watchStatus writeDoc',
	bmad: 'getCommand getMetadata getPrompts refresh resetPrompt savePrompt',
	browser:
		'clearSessionData createTab liveClose liveOpen relayAction relayClose relayFrame relayInput relayOpen tunnelPrepare tunnelRetry',
	campaign: 'list record show',
	claude:
		'getCommands getProjectStats getSessionOrigins getSkills registerSessionOrigin updateSessionContextUsage updateSessionName updateSessionStarred usage:refresh-all',
	cli: 'getActivity',
	codex: 'usage:refresh-all',
	// Builds the sandboxed Concerto document for a Codex `visualize` reference;
	// the browser loads it from the web server's Concerto route.
	codexVisualization: 'load',
	'concerto-html': 'release restore',
	context: 'cancelGrooming getFootprint getStartContext getStoredSession groomContext',
	contextTimeline: 'clearCaptures getCaptures',
	coworking: 'getInstallStatus removeSession',
	// Safe Crew read/write channels for web-desktop. `set-visibility` stays desktop-only
	// (a remote browser tab must not pause host watchers), `chaos-drill` and `probe-local-inference`
	// stay desktop-only, host setup actions (`setup-install`, `setup-update`, `setup-preview`,
	// `setup-cancel`) stay desktop + CLI-only, and harness profile / FlashMob config writes
	// (`model-profile-update`, `model-profile-reset`, `flashmob-config-set`) stay desktop-only.
	crew: 'analytics-chemistry analytics-quadrant banter banter-history diagram-export diff-attribution dossier dossier-export draft-squad export-playbook export-review export-yearbook highlights meter-get model-efficacy pack-opt-in pack-opt-out packs-list posture-get posture-set pushback-list pushback-resolve refresh refresh-highlight resolve-workspace-hash roster roster-action settings-get settings-set setup-status setup-validate standup-digest status task-graph tasks trophies validate-repo-file-path watchdog-ack',
	'cross-agent': 'cancel consultBudget send',
	'cue-stats': 'get-aggregation get-historical-conductor-credit get-source-totals',
	// A browser client closes and raises the curtains with every other window.
	curtains: 'getState setClosed toggle',
	// setActive is absent on purpose: it is one host-wide visibility flag, and a
	// browser reporting its own visibility paused the host's scanners on every
	// phone lock.
	cue: 'cancelScheduledTask createScheduledTask deleteYaml disable enable getActiveRunProgress getActiveRuns getActivityLog getBatteryList getFanInHealth getFleetHourRuns getFleetSummary getGraphData getMetrics getQueueStatus getRunLiveOutput getRunStory getScreenStatus getSettings getStatus listScheduledTasks loadPipelineLayout notifyAutoRunCompleted readYaml refreshSession removeSession renamePipeline savePipelineLayout saveSettings setPipelinesEnabled setSubscriptionOnBattery stopAll stopRun triggerSubscription updateScheduledTask validateYaml writeYaml',
	cueBackup: 'create delete getDiffStatus inspect list readFile readLive restoreAll restoreFile',
	// Remote-safe read & low-risk policy controls only (PM-04). Tier 2/3 grants,
	// batch grants, preset changes, escalation approvals, and revoke-all stay
	// Desktop + local maestro-cli only.
	cuePolicy:
		'abortEscalation evaluateConfig getPreset grantTier1Waiver listAudit listEscalations listRules listWaivers queryAudit revokeWaiver',
	// Read-only quarantine visibility; allowBlock and dismissBlock stay Desktop + CLI only.
	cueSusFactor: 'listBlocks',
	// DQL and note embeds (DV-14). DataviewJS reads, the trust list, and opening Obsidian stay desktop and
	// CLI only.
	dataview: 'noteEmbed query queryInline rebuild status',
	devServer: 'detect expose getLogs list resolveUrl start stop stopAll',
	'director-notes':
		'generateSynopsis getGraphData getOffsetForTimestamp getRichOverviewStats getUnifiedHistory',
	documentGraph: 'unwatchFolder watchFolder',
	// Remote-safe Federation read, station link/unlink, and hosted-agent controls so a hosted
	// agent works in a browser as a local or SSH agent does. Pairing, paired-station management,
	// host lifecycle (setupHost, stopHost, autoRun, comeHome, lift, unlift, migrateStations,
	// windowRequest) stay desktop + CLI only.
	federation:
		'act autoStatus createAgent historyDelete historyGraph historyOffset historyPage hostStatus lastComeHomeReport linkStation listModels listProviders peers reconnect snapshot stations status transcript turnCancel turnStart turnWait unlinkStation',
	feedback:
		'check-gh-auth compose-prompt drafts:delete drafts:list drafts:save get-conversation-prompt gh-login-command issues:delete issues:list issues:refresh-states list-accounts remember-account search-issues submit submit-conversation subscribe-issue',
	fonts: 'detect',
	fs: 'cancelReadFile compressFolder copyPath countItems delete deleteMany directoryInfo directorySize downloadRemoteFile fetchImageAsBase64 getQuickChatDir homeDir listTreeBatchRemote listTreeRemote mkdir readDir readDirTree readFile rename stat writeFile writeImageFile',
	git: 'branch branches cancelCommand checkGhCli checkoutBranch commitAll commitCount createGist createPR diff getDefaultBranch getRepoRoot graph info init isRepo listWorktrees log numstat remote removeWorktree revert reviewDiff runCommand scanWorktreeDirectory show showFile stage status statusSummaryBatch switch tags unstage unwatchWorktreeDirectory watchWorktreeDirectory worktreeCheckout worktreeInfo worktreeRemovalStatus worktreeRunSetup worktreeSetup',
	groupChat:
		'addHistoryEntry addParticipant appendMessage archive clearHistory create delete deleteHistoryEntry getHistory getHistoryFilePath getImages getMessages getModeratorSessionId getQueue list load queueAdd queueEdit queueRemove queueReorder queueResume queueSteer removeParticipant rename reportAutoRunComplete resetParticipantContext saveImage sendToModerator sendToParticipant startModerator steerNew stopAll stopModerator submitMessage update workflowAction',
	groups: 'getAll setAll',
	harnessControl: 'listPending respond',
	history:
		'add clear delete getAll getAllPaginated getCueGroupRuns getFilePath getGraphData getOffsetForTimestamp listSessions listTabNames reload update updateSessionName',
	images: 'resolve',
	// The browser records what its user opens and browses, and reads it back for the prompt.
	journey: 'append path read',
	leaderboard: 'get getInstallationId getLongestRuns getStanding',
	// The Models settings tab, the tasks it assigns, and the surfaces that run them.
	// Dictation records in the BROWSER and sends the clip (`dictation:transcribe`);
	// `dictation:start` / `stop` would open the host's microphone and stay
	// desktop-only, while `cancel` only aborts this client's own transcription.
	// Credentials stay on the host: `server:key` reads the model server's key,
	// `systemOne:setKey` / `clearKey` manage a stored engine key.
	localModels:
		'cancel dictation:cancel dictation:transcribe download draftPullRequest endpoints:detect endpoints:listModels endpoints:test footprint hardware hf:add hf:preview hf:remove list pause pool:report pool:settings proxy:block proxy:ensurePort proxy:report remove remove-all resume routeTurn runOn:test runTask runtimes:footprint runtimes:install runtimes:list runtimes:remove-all search semanticIndex:browse semanticIndex:clear semanticIndex:status semanticIndex:storage server:installEngine server:report server:set server:start server:stop spokenNotices:agentFinished spokenNotices:speak suggestTabCleanup systemOne:agentAccess systemOne:ledger systemOne:report systemOne:set systemOne:test systemOne:usage taskReadiness tiers:options userModels verify',
	logger: 'getLogLevel log',
	// Read-only: a browser-spawned agent needs it to build the same system prompt.
	maestroRun: 'readyPath',
	marketplace: 'getDocument getManifest getReadme importPlaybook refreshManifest',
	memory: 'create delete getPath list orphans read search write',
	// Main owns the inbox; a browser marks read or clears through the same delta.
	notification: 'changeHistory',
	// The voice view of the Local Models store: the same models, by voice slot.
	models: 'cancel download footprint list pause readiness remove remove-all resume verify',
	runtimes: 'footprint install list remove-all',
	ompWorkbench:
		'cancelJob cancelSubagent checkDeletePath closeWarmSession getBranchPr getConfig getSessionSyncState getSessionTree getSnapshot listRecentSessions listScratchpadFolders preloadCommands readRecentTranscript refreshExternalSession sendRpc',
	openspec: 'getCommand getMetadata getPrompts refresh resetPrompt savePrompt',
	parquet: 'close export open query',
	permission: 'respond',
	pianola:
		'apply-suggestion approve-plan-task check-instructions dismiss-ask get-asks get-attention get-brief get-briefing get-damaged-files get-decisions get-instructions get-profiles get-programs get-reader get-rules get-suggestions hold-saved-work keep-agent leave-out memory merge-reviewed note-attention pr-status resolve-ask resolve-decision review-suggestion revise-plan-task save-rules saved-instructions set-aside-file set-drive set-instructions set-judge-answers set-program-status set-reader skip-plan-task supervise-program supervisor-add supervisor-list supervisor-remove supervisor-set-enabled sweep-waiting test-reader',
	playbooks: 'create delete deleteAll export import list update',
	plugins: 'contributions get-activity get-grants get-groupings invoke-command invoke-tool list',
	process:
		'broadcast-transcript-changed broadcast-user-input cancelCommand closeAgent getActiveProcesses getHeadlessActivity interrupt isTerminalBusy kill resize runCommand spawn spawnTerminalTab write',
	prompts:
		'get getAll getAllIds getBundledDefault getPath getSystemPromptPaths listFiles reset save',
	// getEnvVars answers with names, not values; editEnvVars changes them one by one (#2432).
	// The conversation only. The window (show, pin, size, text zoom) and the engine's own reports
	// (snapshot, saveRecent) stay with the desktop.
	quickChat: 'command getRecents getSnapshot',
	selfImprove:
		'addRule aiSearch clearHistory deleteRule distillNow getState polishNow rollback setPaused togglePinRule',
	sessions:
		'editEnvVars getActiveSessionId getAll getBootstrap getDeferredContent getEnvVars getFileTabContent setActiveSessionId setAll setMany',
	settings: 'addTotalActiveTimeMs get getAll set markDidYouKnowTipSeen',
	shell: 'trashItem',
	shells: 'detect',
	// A /btw question: a read-only fork of the conversation with its tools off.
	sideQuestion: 'ask',
	speckit: 'getCommand getMetadata getPrompts refresh resetPrompt savePrompt',
	sqlite:
		'beginTransaction cancelQuery checkIntegrity clearStatementLog close countRows deleteRow disableEditing enableEditing endTransaction exportQuery forgetQueryHistory insertRow listObjects open readColumns readObjectStats readQueryHistory readRows readSchema readStatementLog readTransaction runQuery saveBlob undoEdit updateCell',
	'ssh-remote':
		'checkReachability deleteConfig getConfigs getDefaultId getReachability getSshConfigHosts saveConfig setDefaultId test',
	stats:
		'cancel-refusal-import clear-initialization-result clear-old-data end-autorun export get-aggregation get-auto-drive get-autorun-sessions get-autorun-tasks get-database-size get-delegation-by-day get-delegation-totals get-earliest-timestamp get-indexing-state get-initialization-result get-model-usage get-pianola get-refusal-import get-refusals get-resilience get-season-review get-session-lifecycle get-shortcut-usage-by-day get-shortcut-usage-total get-stats get-token-usage get-wizard-runs record-auto-drive record-image-annotation record-query record-resilience record-session-closed record-session-created record-shortcut-usage record-task record-wizard-run set-refusal-outcome start-autorun start-refusal-import',
	symphony:
		'cancel checkPRStatuses clearCache cloneRepo complete createDraftPR fetchDocumentContent getActive getCompleted getIssueCounts getIssues getRegistry getState getStats manualCredit registerActive start startContribution syncContribution updateStatus',
	tabNaming: 'generateTabName matchExistingWorkspace suggestAgentWorkspace',
	tabs: 'aiTabClosed aiTabRetryState',
	tempfile: 'delete read write',
	// claimAutoRunStart / releaseAutoRunStartClaim serialize Auto Run starts across every
	// client, so a browser must reach them to start a run (#1862). Reclaiming orphaned
	// runs (takeOrphanedAutoRuns, abandonAutoRunReclaim) stays desktop-owned.
	web: 'broadcastSessionState broadcastTabsChange broadcastUserInput claimAutoRunStart controlAutoRun controlWizard getAutoRunStates releaseAutoRunStartClaim requestCloseTab requestNewTab requestReopenTab requestSteerQueueItem startAutoRun',
	windows: 'getForSession getState list',
	// floatingWidgets:* is absent on purpose: the browser build never opens widget windows.
};
const EVENTS: Record<string, string> = {
	agent: 'authExpired error',
	agentRun: 'eventAppended updated',
	agentModals: 'changed',
	browser: 'tunnelStatus',
	agentSessions: 'globalStatsUpdate',
	agents: 'snapshot-updated',
	app: 'systemResume',
	autorun: 'delegation fileChanged statusChanged',
	claude: 'projectStatsUpdate',
	cli: 'activityChange',
	'cross-agent': 'chunk',
	crew: 'setup-progress state-changed',
	cue: 'activityUpdate',
	curtains: 'changed',
	cuePolicy: 'escalationOpened escalationResolved',
	dataview: 'changed',
	devServer: 'changed',
	'director-notes': 'synopsisProgress',
	documentGraph: 'filesChanged',
	// The peer mirror's pushes, station link updates, and read-only Federation status events.
	federation: 'auto comeHomeReport event reset stationsChanged',
	git: 'commandOutput',
	groupChat:
		'autoRunBatchComplete autoRunTriggered historyEntry message moderatorSessionIdChanged moderatorUsage participantLiveOutput participantState participantsChanged queueState stateChange workflowRunChanged',
	history: 'entryAdded externalChange',
	// `dictation:interrupted` is absent: it goes to the one window recording.
	localModels:
		'pool:changed progress runtimes:progress semanticIndex:progress server:changed server:progress systemOne:changed userModels:changed',
	logger: 'levelChanged',
	marketplace: 'manifestChanged',
	models: 'progress',
	notification: 'commandCompleted historyChanged',
	'omp-workbench': 'event',
	parquet: 'fetchProgress',
	plugins: 'changed groupings-changed',
	process:
		'call-usage claude-mode-resolved command-exit data exit harness-interaction-request harness-interaction-settled headlessActivity model-refusal model-reported permission-request served-model session-id slash-commands ssh-remote stderr thinking-chunk tool-execution usage user-input',
	quickChat: 'snapshotChanged',
	// Display-only remote pushes, not owner command/reply listeners. Movement
	// is mirrored intentionally so host-created Concerto panels remain visible.
	remote:
		'movement cadenza cadenzaFlash cadenzaHidden notifyToast notifyCenterFlash autoRunStateMirror',
	runtimes: 'progress',
	selfImprove: 'changed',
	sessions: 'lifecycleSync transcriptSync transcriptCommitted',
	settings: 'externalChange',
	// The SQLite viewer's Log refreshes when any client or the CLI writes.
	sqlite: 'statementLogged',
	'ssh-remote': 'reachability',
	stats: 'indexingUpdate updated',
	symphony: 'contributionStarted prCreated updated',
	worktree: 'discovered removed',
};

function inventory(groups: Record<string, string>): Readonly<Record<string, true>> {
	return Object.fromEntries(
		Object.entries(groups).flatMap(([namespace, names]) =>
			names.split(' ').map((name) => [`${namespace}:${name}`, true])
		)
	);
}

const allowedMethods = inventory(METHODS);
const allowedEvents = inventory(EVENTS);

export function isRemoteMethodAllowed(channel: string): boolean {
	return Object.prototype.hasOwnProperty.call(allowedMethods, channel);
}

export function isRemoteEventAllowed(channel: string): boolean {
	return Object.prototype.hasOwnProperty.call(allowedEvents, channel);
}

export function remoteDeniedChannelError(channel: string): string {
	return `Channel "${channel}" is not available over the web interface`;
}

// Configuration containers can include credentials even when a key is innocuous.
// Do not apply this to transcripts, file content or process output: this is an
// owner-operator workload API, not an attempt at content-based data-loss prevention.
export function isRemoteSecretField(key: string): boolean {
	// The NAME of the variable a Local Models endpoint reads its key from, never
	// the key. Stripping it would make a browser that saves the endpoint list
	// write every endpoint back without it.
	if (key === 'apiKeyEnvVar') return false;
	return /^(?:.*(?:auth|access|refresh|client|session|webAuth|id)Token|token|.*secret.*|.*password.*|.*api.?key.*|.*credential.*|private.?key(?:Pem|Content)?|(?:custom|remote|shell)Env.*|env(?:Vars|Disabled)?)$/i.test(
		key
	);
}

export function isRemoteSettingReadable(key: unknown): key is string {
	return (
		typeof key === 'string' &&
		!/[.\[\]]/.test(key) &&
		!isRemoteSecretField(key) &&
		!['maestroRemoteInstanceId'].includes(key)
	);
}

export function isRemoteSettingWritable(key: unknown): key is string {
	return (
		isRemoteSettingReadable(key) &&
		!/^(?:pianolaLearningIdentity|pianolaJudgeAnswers|pianolaReader|hostPianolaEnabled|hostAutoDriveEnabled|webAuth|webInterface|persistentWebLink|encoreFeatures|dataviewJs|installationId|globalShowHotkey|customSyncPath|iCloudSyncEnabled|sshRemotes|leaderboardRegistration|cueBoundaryPreset|crewSettings|federationHostedAgents|federationAutoMove)/.test(
			key
		)
	);
}

export function sanitizeRemoteConfiguration(value: unknown): unknown {
	if (Array.isArray(value)) {
		let copy: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			const sanitized = sanitizeRemoteConfiguration(item);
			if (copy) {
				copy[i] = sanitized;
			} else if (!Object.is(sanitized, item)) {
				copy = value.slice(0, i);
				copy.push(sanitized);
			}
		}
		return copy ?? value;
	}
	if (!value || typeof value !== 'object') return value;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	let copy: Record<string, unknown> | undefined;
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (isRemoteSecretField(key)) {
			if (!copy) {
				copy = {};
				for (let j = 0; j < i; j++) {
					const prevKey = keys[j];
					copy[prevKey] = record[prevKey];
				}
			}
			continue;
		}
		const child = record[key];
		const sanitized = sanitizeRemoteConfiguration(child);
		if (copy) {
			copy[key] = sanitized;
		} else if (!Object.is(sanitized, child)) {
			copy = {};
			for (let j = 0; j < i; j++) {
				const prevKey = keys[j];
				copy[prevKey] = record[prevKey];
			}
			copy[key] = sanitized;
		}
	}
	return copy ?? value;
}

export function sanitizeRemoteResult(channel: string, result: unknown): unknown {
	if (channel === 'sessions:getDeferredContent') return result;
	if (channel === 'agents:getCustomEnvVars') return null;
	if (channel === 'agents:getAllCustomEnvVars') return {};
	if (channel === 'settings:getAll' && result && typeof result === 'object') {
		return Object.fromEntries(
			Object.entries(result)
				.filter(([key]) => isRemoteSettingReadable(key))
				.map(([key, value]) => [key, sanitizeRemoteConfiguration(value)])
		);
	}
	if (
		channel.startsWith('agents:') ||
		channel.startsWith('sessions:') ||
		channel === 'context:getStoredSession' ||
		channel === 'federation:snapshot' ||
		channel === 'ssh-remote:getConfigs' ||
		channel === 'settings:get'
	) {
		return sanitizeRemoteConfiguration(result);
	}
	return result;
}

type EnvHolder = { id?: unknown; customEnvVars?: unknown };

/**
 * A sanitized agent list for a Federation conductor: each record gets its env report back, read
 * from the raw record at the same place. Only for a client that proved the CLI secret or a peer
 * grant, which can already run code here. A browser never gets it.
 */
export function withConductorEnv(raw: unknown, sanitized: unknown): unknown {
	if (!Array.isArray(raw) || !Array.isArray(sanitized)) return sanitized;
	return sanitized.map((record: unknown, index) =>
		record && typeof record === 'object'
			? { ...record, ...conductorEnvReport((raw[index] as EnvHolder).customEnvVars) }
			: record
	);
}

/**
 * The arguments of the `AGENT_ENV_CHANNEL` frame that goes to conductors beside a
 * `sessions:lifecycleSync` payload: the env report of each agent it adds, and of each it updates
 * with another env than before. Undefined when there is nothing to tell.
 */
export function conductorEnvArgs(lifecyclePayload: unknown): unknown[] | undefined {
	const list = (value: unknown) => (Array.isArray(value) ? (value as EnvHolder[]) : []);
	const { added, updated, baselines } = (lifecyclePayload ?? {}) as Record<string, unknown>;
	const before = new Map(list(baselines).map((record) => [record.id, record]));
	const changed = list(updated).filter((record) => {
		const prior = before.get(record.id);
		return (
			!prior ||
			canonicalJson(prior.customEnvVars ?? null) !== canonicalJson(record.customEnvVars ?? null)
		);
	});
	const agents = [...list(added), ...changed].map((record) => ({
		id: record.id,
		...conductorEnvReport(record.customEnvVars),
	}));
	return agents.length > 0 ? [{ agents }] : undefined;
}
