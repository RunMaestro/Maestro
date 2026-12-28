/**
 * The desktop's inline wizards, drawn on the web interface.
 *
 * A wizard runs in one renderer: its conversation, its agent process and its document generation
 * are held by `useInlineWizard`, and an unfinished wizard tab never reaches the session store. The
 * owning desktop window therefore publishes `AITab.wizardState` beside the transcript, and a web
 * client keeps it as a copy marked `mirrored`. A copy is drawn like a local wizard, but every
 * action on it goes to the desktop (`src/renderer/services/wizardControl.ts`).
 */
import type { AITab, Session, SessionWizardState, WizardMode } from '../types';
import type { InlineWizardState } from '../hooks/batch/inlineWizard/types';
import type { SessionTranscriptPatch, WizardMirrorPatch } from '../../shared/sessionTranscript';
import { getRepairedUnifiedTabOrder, insertAiTabAtUnifiedIndex } from './tabHelpers';

type WizardTab = Pick<AITab, 'wizardState'>;

/** Whether this tab shows a wizard that runs on the desktop, not in this client. */
export function isMirroredWizard(tab: WizardTab | null | undefined): boolean {
	return tab?.wizardState?.mirrored === true;
}

/** The wizard this renderer itself runs on the tab, never a copy of the desktop's. */
export function ownWizardState(tab: WizardTab | null | undefined): SessionWizardState | undefined {
	return isMirroredWizard(tab) ? undefined : tab?.wizardState;
}

function sameFields(a: object, b: object): boolean {
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
		if (!Object.is(left[key], right[key])) return false;
	}
	return true;
}

/**
 * The drawn state of a live wizard. Arrays pass through by reference and an unchanged projection
 * returns `previous`, so a sync that changes nothing publishes nothing.
 */
export function projectWizardState(
	state: InlineWizardState,
	previous?: SessionWizardState
): SessionWizardState {
	const next: SessionWizardState = {
		isActive: state.isActive,
		isInitializing: state.isInitializing,
		isWaiting: state.isWaiting,
		mode: (state.mode === 'ask' ? 'new' : state.mode) as WizardMode,
		goal: state.goal ?? undefined,
		confidence: state.confidence,
		ready: state.ready,
		conversationHistory: state.conversationHistory,
		previousUIState: state.previousUIState ??
			previous?.previousUIState ?? {
				readOnlyMode: false,
				saveToHistory: true,
				showThinking: 'off',
			},
		error: state.error,
		isGeneratingDocs: state.isGeneratingDocs,
		docGenerationStartedAt: state.docGenerationStartedAt,
		generatedDocuments: state.generatedDocuments,
		streamingContent: state.streamingContent,
		currentDocumentIndex: state.currentDocumentIndex,
		currentGeneratingIndex: state.generationProgress?.current,
		totalDocuments: state.generationProgress?.total,
		autoRunFolderPath: state.projectPath ? `${state.projectPath}/Auto Run Docs` : undefined,
		subfolderPath: state.subfolderPath ?? undefined,
		agentSessionId: state.agentSessionId ?? undefined,
		subfolderName: state.subfolderName ?? undefined,
		crewCompatible: Boolean(state.crewCompatible),
		showWizardThinking: previous?.showWizardThinking ?? false,
		thinkingContent: previous?.thinkingContent ?? '',
		toolExecutions: previous?.toolExecutions,
	};
	return previous && sameFields(previous, next) ? previous : next;
}

/** The tab fields a client needs to draw a tab it has not received yet. */
export function tabMetadataOf(tab: AITab) {
	return {
		id: tab.id,
		name: tab.name,
		starred: tab.starred,
		createdAt: tab.createdAt,
		hidden: tab.hidden,
		readOnlyMode: tab.readOnlyMode,
		permissionMode: tab.permissionMode,
		saveToHistory: tab.saveToHistory,
		showThinking: tab.showThinking,
		customModel: tab.customModel,
		customEffort: tab.customEffort,
		cyberAccessProgram: tab.cyberAccessProgram,
	};
}

/** Fields that stream while the wizard works. A change in any other field is worth sending now. */
const STREAMING_FIELDS = new Set(['streamingContent', 'thinkingContent', 'toolExecutions']);

/** What to publish for a tab whose wizard, or whose name while it runs one, changed. */
export function buildWizardMirrorPatch(
	tab: AITab,
	previous?: AITab
): WizardMirrorPatch | undefined {
	const state = ownWizardState(tab) as Record<string, unknown> | undefined;
	const before = ownWizardState(previous) as Record<string, unknown> | undefined;
	if (!state) return before ? { tab: tabMetadataOf(tab), state: null } : undefined;
	if (state === before && tab.name === previous?.name) return undefined;
	// A cleared field cannot travel as `undefined` in JSON, so it takes the whole state with it.
	const cleared =
		before &&
		Object.keys(before).some((key) => before[key] !== undefined && state[key] === undefined);
	if (!before || cleared) return { tab: tabMetadataOf(tab), state: { ...state }, full: true };
	return {
		tab: tabMetadataOf(tab),
		state: Object.fromEntries(
			Object.entries(state).filter(([key, value]) => !Object.is(value, before[key]))
		),
	};
}

/** Whether a patch only carries more of a stream, and so can wait for the next flush. */
export function isStreamingWizardPatch(patch: WizardMirrorPatch): boolean {
	if (patch.full || !patch.state) return false;
	const fields = Object.keys(patch.state);
	return fields.length > 0 && fields.every((field) => STREAMING_FIELDS.has(field));
}

/** Apply the desktop's wizard to a web client's agent. A wizard this client runs is left alone. */
export function applyWizardMirrorPatch(
	session: Session,
	patch: Pick<SessionTranscriptPatch, 'tabId' | 'wizard' | 'snapshot'>
): Session {
	const { tabId, wizard } = patch;
	if (!tabId || !wizard) return session;
	const existing = session.aiTabs.find((tab) => tab.id === tabId);
	if (ownWizardState(existing)) return session;
	const name = (wizard.tab.name as string | null | undefined) ?? null;
	const withTab = (wizardState: SessionWizardState | undefined): Session => ({
		...session,
		aiTabs: session.aiTabs.map((tab) => (tab.id === tabId ? { ...tab, name, wizardState } : tab)),
	});

	if (!wizard.state) return existing ? withTab(undefined) : session;
	// A change can only build on a copy this client already holds.
	const base = wizard.full ? undefined : existing?.wizardState;
	if (!wizard.full && !base) return session;
	const wizardState = { ...base, ...wizard.state, mirrored: true } as SessionWizardState;
	if (existing) return withTab(wizardState);

	const added: Session = {
		...session,
		aiTabs: [
			...session.aiTabs,
			{
				...(wizard.tab as ReturnType<typeof tabMetadataOf>),
				agentSessionId: null,
				logs: [],
				inputValue: '',
				stagedImages: [],
				state: 'idle',
				wizardState,
			},
		],
		// The rows above this patch are still on the host, unless it brought all of them.
		...(!patch.snapshot && {
			deferredContent: {
				...session.deferredContent,
				tabIds: [...(session.deferredContent?.tabIds ?? []), tabId],
			},
		}),
	};
	return { ...added, unifiedTabOrder: getRepairedUnifiedTabOrder(added) };
}

/**
 * Put back the live wizard tabs a merge with the session store dropped. The store never holds an
 * unfinished wizard, so its silence about one is not a close.
 */
export function keepLiveWizardTabs(next: Session, current: Session): Session {
	const present = new Set(next.aiTabs.map((tab) => tab.id));
	let kept = next;
	for (const tab of current.aiTabs) {
		if (!tab.wizardState?.isActive || present.has(tab.id)) continue;
		const index = (current.unifiedTabOrder ?? []).findIndex(
			(ref) => ref.type === 'ai' && ref.id === tab.id
		);
		kept = {
			...kept,
			...insertAiTabAtUnifiedIndex(kept, tab, index < 0 ? Number.MAX_SAFE_INTEGER : index),
		};
	}
	return kept;
}

/**
 * Leave the stored rows of mirrored wizard tabs as the host last wrote them. A web client holds a
 * copy of the wizard, not the tab's record, so its save must neither add nor remove that record.
 */
export function withHostWizardRows(
	prepared: Session,
	live: Session,
	baseline: Session | undefined
): Session {
	const mirrored = new Set((live.aiTabs ?? []).filter(isMirroredWizard).map((tab) => tab.id));
	if (!mirrored.size || !baseline) return prepared;
	const aiTabs = prepared.aiTabs.filter((tab) => !mirrored.has(tab.id));
	(baseline.aiTabs ?? []).forEach((tab, index) => {
		if (mirrored.has(tab.id)) aiTabs.splice(Math.min(index, aiTabs.length), 0, tab);
	});
	return { ...prepared, aiTabs };
}
