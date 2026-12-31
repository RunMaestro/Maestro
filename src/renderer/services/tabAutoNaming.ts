/**
 * tabAutoNaming - the one place an AI tab gets named from what the user asked for.
 *
 * Several surfaces want the same behavior and used to hand-roll it: the send
 * paths (`useInputProcessing`, the queue drain, remote dispatch), the manual
 * "Auto" rename in the rename modal (`useSessionLifecycle`), the inline wizard,
 * and consult tabs. Each copy repeated the
 * same four steps - build a capped prompt from the user's own messages, try the
 * cheap client-side pattern match, spawn the ephemeral namer, then write the
 * result back only if the tab has not been renamed in the meantime - and the
 * copies had already drifted (only one of them re-checked the tab before
 * writing). This module owns those steps so a fourth caller cannot drift again.
 *
 * Everything here is fire-and-forget. Naming is a nicety: when it fails the tab
 * keeps whatever name it had, the spinner clears, and the next send retries.
 */

import { getClaudeTokenSourceFields } from '../../shared/claudeTokenMode';
import { deriveConsultSubject } from '../../shared/crossAgentContext';
import {
	useSessionStore,
	getSessionById,
	getSessionAiTab,
	updateAiTab,
	updateSessionWith,
} from '../stores/sessionStore';
import { isTranscriptParked } from '../../shared/parkedTranscript';
import { ensureTabTranscript } from './parkedTranscripts';
import { renameHostedTab } from './hostedTurns';
import { useSettingsStore } from '../stores/settingsStore';
import { extractQuickTabName } from '../utils/tabHelpers';
import { codifyTurnSettings } from '../utils/providerTabSessions';
import {
	deriveConversationTitle,
	isConversationSession,
	isDefaultConversationName,
	makeUniqueConversationName,
} from '../utils/studioThreads';
import { isWebDesktop } from '../utils/runtimeContext';
import { captureException } from '../utils/sentry';
import { renameTabThroughDesktop } from './desktopTabEdit';
import { isMirroredWizard } from '../utils/wizardMirror';
import type { AITab, QueuedItem, Session } from '../types';
import { projectTabProvider } from '../utils/providerTabSessions';

/**
 * Ceiling on the text handed to the namer. Richer context produces names that
 * survive the extractor's filters, but the whole job is a 2-4 word title - past
 * a couple of thousand characters we are paying for tokens that change nothing.
 */
export const NAMING_PROMPT_MAX_CHARS = 2000;

/**
 * The name a wizard tab carries from the moment `/wizard` starts until we know
 * what it is actually planning. Treated as "not yet named" so auto-naming may
 * replace it, which is also how we tell it apart from a name the user typed.
 */
export const WIZARD_TAB_PLACEHOLDER_NAME = 'Wizard';

/** Prefix that marks an auto-named wizard tab, e.g. `wizard: Ingest Pipeline`. */
export const WIZARD_TAB_NAME_PREFIX = 'wizard: ';

/**
 * Build the naming prompt from the user's own messages, oldest first, capped at
 * `maxChars`. Prior messages win the budget over the current one: they are what
 * established the topic, and the current message is often a follow-up like
 * "yes, do that" which names nothing on its own.
 */
export function collectNamingPrompt(
	priorMessages: string[],
	currentMessage = '',
	maxChars = NAMING_PROMPT_MAX_CHARS
): string {
	const collected: string[] = [];
	let total = 0;
	for (const raw of priorMessages) {
		const text = raw.trim();
		if (!text) continue;
		if (total + text.length > maxChars) {
			collected.push(text.substring(0, maxChars - total));
			total = maxChars;
			break;
		}
		collected.push(text);
		total += text.length;
	}

	if (collected.length === 0) return currentMessage;
	if (total >= maxChars) return collected.join('\n\n');

	const current = currentMessage.trim().substring(0, maxChars - total);
	return current ? [...collected, current].join('\n\n') : collected.join('\n\n');
}

/**
 * Whether a wizard tab still carries its placeholder name and may therefore be
 * auto-named. A tab the user renamed by hand fails this and is left alone.
 */
export function isWizardTabAutoNameable(tab: AITab): boolean {
	return !tab.name || tab.name === WIZARD_TAB_PLACEHOLDER_NAME;
}

export interface RequestTabAutoNameOptions {
	/**
	 * Agent that owns the tab. Passed in rather than looked up so the naming
	 * spawn inherits the SAME provider, cwd, env and SSH remote the caller is
	 * sending the message with.
	 */
	session: Session;
	/** AI tab to name. */
	tabId: string;
	/** Text the name is derived from - build it with `collectNamingPrompt()`. */
	prompt: string;
	/** Prepended to whatever name comes back, pattern-matched or generated. */
	prefix?: string;
	/**
	 * Guard on the tab, checked both before the namer is spawned and again
	 * against the live tab before the name is written. The second check is what
	 * keeps a slow naming turn from stomping a name the user typed while it ran.
	 * Defaults to "only name a tab that has no name".
	 */
	canApply?: (tab: AITab) => boolean;
	/**
	 * Ignore the `automaticTabNamingEnabled` setting. For the rename modal's
	 * "Auto" button, where the user asked for this name explicitly.
	 */
	force?: boolean;
	/** Distinguishes this trigger in the TabNaming logs. */
	label?: string;
}

const hasNoName = (tab: AITab): boolean => !tab.name;

function setGeneratingName(sessionId: string, tabId: string, isGeneratingName: boolean): void {
	updateAiTab(sessionId, tabId, (tab) => ({ ...tab, isGeneratingName }));
}

/**
 * Name an AI tab from the user's message. Fire-and-forget: returns immediately,
 * and the name lands (or does not) later.
 *
 * Tries `extractQuickTabName()` first - a PR or ticket reference names the tab
 * for free - and only spawns the ephemeral naming agent when no pattern matches.
 */
export function requestTabAutoName(options: RequestTabAutoNameOptions): void {
	const {
		session,
		tabId,
		prompt,
		prefix = '',
		canApply = hasNoName,
		force = false,
		label = 'auto',
	} = options;

	if (!force && !useSettingsStore.getState().automaticTabNamingEnabled) return;
	if (!prompt.trim()) return;

	const sessionId = session.id;
	const tab = session.aiTabs.find((t) => t.id === tabId);
	if (!tab) return;
	// A second namer over a running one just races the first for the same tab.
	if (tab.isGeneratingName) return;
	if (!canApply(tab)) return;
	const providerSession = projectTabProvider(session, tab).agent;

	const applyName = (generatedName: string, how: string) => {
		const liveTab = getSessionAiTab(sessionId, tabId);
		if (!liveTab) return;
		if (!canApply(liveTab)) {
			window.maestro.logger.log('info', 'Tab naming skipped (tab already named)', 'TabNaming', {
				tabId,
				sessionId,
				label,
				generatedName,
				existingName: liveTab.name,
			});
			if (liveTab.isGeneratingName) setGeneratingName(sessionId, tabId, false);
			return;
		}
		const name = `${prefix}${generatedName}`;
		if (isWebDesktop()) {
			void renameTabThroughDesktop(sessionId, tabId, name, { automatic: !force });
		} else {
			updateAiTab(sessionId, tabId, (t) => ({ ...t, name, isGeneratingName: false }));
		}
		// For Studio single-conversation threads (which hide the tab bar and show
		// `session.name` in the header & sidebar), upgrade `session.name` when it
		// still carries the default placeholder or auto-derived prompt prefix.
		const liveSession = getSessionById(sessionId);
		if (liveSession && isConversationSession(liveSession)) {
			const allSessions = useSessionStore.getState().sessions;
			const firstUserText = liveTab.logs.find((l) => l.source === 'user')?.text ?? prompt;
			const autoDerived = deriveConversationTitle(firstUserText, allSessions, sessionId);
			if (
				isDefaultConversationName(liveSession.name) ||
				(autoDerived && liveSession.name === autoDerived)
			) {
				const uniqueName = makeUniqueConversationName(allSessions, name, sessionId);
				updateSessionWith(sessionId, (s) => ({ ...s, name: uniqueName }));
			}
		}
		// A hosted tab's name lives on its host (a wizard that runs here names it here). From a
		// browser the desktop's rename above already reaches the host.
		if (!isWebDesktop()) renameHostedTab(getSessionById(sessionId), tabId, name);
		window.maestro.logger.log('info', `Tab named (${how}): "${name}"`, 'TabNaming', {
			tabId,
			sessionId,
			label,
			name,
		});
	};

	const quickName = extractQuickTabName(prompt);
	if (quickName) {
		applyName(quickName, 'pattern');
		return;
	}

	setGeneratingName(sessionId, tabId, true);
	window.maestro.logger.log('info', 'Tab naming started', 'TabNaming', {
		tabId,
		sessionId,
		label,
		agentType: providerSession.toolType,
		promptLength: prompt.length,
	});

	window.maestro.tabNaming
		.generateTabName({
			userMessage: prompt,
			ownerAgentId: sessionId,
			agentType: providerSession.toolType,
			cwd: session.cwd,
			// Lets main show a "local model unavailable" notice once per agent.
			sessionId,
			sessionSshRemoteConfig: session.sessionSshRemoteConfig,
			// Forward session env so naming uses the same provider auth as the chat.
			sessionCustomEnvVars: providerSession.customEnvVars,
			// And the agent's own binary, so naming runs the program the chat runs.
			sessionCustomPath: providerSession.customPath,
			// And the model the chat runs on (tab, then agent), which the main
			// process uses when the provider has no cheap model of its own.
			sessionCustomModel: codifyTurnSettings(tab, session).turnModel,
			// And its own arguments, which go with that model.
			sessionCustomArgs: providerSession.customArgs,
			// Honor the agent's Claude token source for the naming spawn. Shared
			// extractor guarantees the SAME complete triple the chat spawn forwards -
			// no partial/drifting forward possible.
			...getClaudeTokenSourceFields(providerSession),
		})
		.then((generatedName) => {
			if (!generatedName) {
				setGeneratingName(sessionId, tabId, false);
				window.maestro.logger.log('warn', 'Tab naming returned null', 'TabNaming', {
					tabId,
					sessionId,
					label,
				});
				return;
			}
			applyName(generatedName, 'agent');
		})
		.catch((error) => {
			setGeneratingName(sessionId, tabId, false);
			window.maestro.logger.log('error', 'Tab naming failed', 'TabNaming', {
				tabId,
				sessionId,
				label,
				error: String(error),
			});
		});
}

/**
 * Run a naming request that must never throw into a send path. A failure is
 * reported to Sentry and the send carries on.
 */
function nameWithoutThrowing(
	sessionId: string,
	tabId: string,
	label: string,
	request: () => void
): void {
	// Whether a namer was already running when we got here. If the request throws
	// after flagging the tab, the flag is ours to clear - left set, it would
	// block every later attempt and the tab would never be named.
	const wasGenerating = !!getSessionAiTab(sessionId, tabId)?.isGeneratingName;
	try {
		request();
	} catch (error) {
		if (!wasGenerating && getSessionAiTab(sessionId, tabId)?.isGeneratingName) {
			setGeneratingName(sessionId, tabId, false);
		}
		captureException(error, { extra: { operation: 'tab-auto-name', label, tabId } });
	}
}

/**
 * Name an AI tab from a message that is about to run in it, whatever produced
 * that message: the composer, a queue drain, or a remote dispatch
 * (`maestro-cli dispatch`, `send --live`, `dispatch --new-tab`, a web client).
 *
 * Naming used to be wired into the composer alone, so a tab whose messages
 * only ever arrived from outside it kept `name === null` forever - there is
 * no second composer send to trigger the retry. Every path that hands a user
 * message to an AI tab calls this instead of building its own prompt.
 *
 * The prompt is the tab's earlier user messages plus `message`. Callers differ
 * on whether `message` is already in the tab's logs when they get here (the
 * dequeue path appends it before spawning), so a trailing copy is dropped
 * rather than fed to the namer twice. Guards are `requestTabAutoName`'s: the
 * setting, a non-empty message, no existing name, no namer already running.
 *
 * The tab is read from the LIVE store, not from `session`: callers hold a
 * snapshot taken before an await (agent config, system prompt), and a namer
 * started by another send during that gap is invisible to the snapshot - which
 * would spawn a second, paid naming job for the same tab. `session` is only the
 * fallback for a caller whose agent is not in the store. A cross-agent consult
 * tab (`consultOrigin`) is skipped here: it is named once, when it is created, by
 * `requestConsultTabAutoName`, which keeps the `↩ <Agent>` prefix this path knows
 * nothing about. Other hidden tabs ARE named - a hand-off from `dispatch --new-tab` runs hidden by
 * default, and its name is what the completion toast, History, and the chip
 * read once the user opens it.
 *
 * Never throws. The send paths call this synchronously right before they
 * spawn (the queue drain before its own recovery `try`), and a naming bug must
 * not cost the user the message it was trying to name - so a failure is
 * reported to Sentry and the send carries on.
 */
export function requestTabAutoNameForMessage(
	session: Session,
	tabId: string,
	message: string,
	label = 'auto'
): void {
	nameWithoutThrowing(session.id, tabId, label, () => {
		const text = message.trim();
		if (!text) return;
		const liveSession = getSessionById(session.id) ?? session;
		const tab = liveSession.aiTabs.find((t) => t.id === tabId);
		if (!tab || tab.consultOrigin) return;
		if (isTranscriptParked(tab) && !tab.name) {
			// The earlier messages are on disk. Name the tab once they are back, or not at all.
			void ensureTabTranscript(session.id, tabId).then((loaded) => {
				if (loaded) requestTabAutoNameForMessage(session, tabId, message, label);
			});
			return;
		}

		const prior = tab.logs.filter((entry) => entry.source === 'user').map((entry) => entry.text);
		if (prior.length > 0 && prior[prior.length - 1]?.trim() === text) prior.pop();

		requestTabAutoName({
			session: liveSession,
			tabId,
			prompt: collectNamingPrompt(prior, message),
			label,
		});
	});
}

export interface RequestConsultTabAutoNameOptions {
	/** The consulted (or dispatched-to) agent, which owns the tab and runs the namer. */
	sessionId: string;
	/** The tab that was just created. */
	tabId: string;
	/** Kept in front of the generated description, e.g. `↩ Pedsidian `. */
	prefix: string;
	/** The name the tab was created with. Any other name means someone renamed it. */
	createdName: string;
	/** The question or dispatched prompt the tab was created for. */
	question: string;
	/** Distinguishes this trigger in the TabNaming logs. Defaults to `consult`. */
	label?: string;
}

/**
 * Replace the description part of a new consult tab's name with a generated one,
 * as `↩ <Agent> <name>`. The tab is created with a subject cut from the question,
 * which is often half a sentence. Tabs that `maestro-cli dispatch --new-tab` opens
 * for another agent are named the same way, through this function.
 *
 * Call it only for a tab that was just created. The tab is reused by every later
 * consult from the same source tab, and its first description must stay. A name
 * the user typed no longer equals `createdName` and is left alone. With the
 * setting off, the tab keeps the derived subject. Never throws: a naming bug must
 * not cost the caller its consult.
 */
export function requestConsultTabAutoName(options: RequestConsultTabAutoNameOptions): void {
	const { sessionId, tabId, prefix, createdName, question, label = 'consult' } = options;
	nameWithoutThrowing(sessionId, tabId, label, () => {
		const session = getSessionById(sessionId);
		if (!session) return;
		requestTabAutoName({
			session,
			tabId,
			// Without the `@mention`: it names the agent being asked, not the topic.
			prompt: deriveConsultSubject(question, NAMING_PROMPT_MAX_CHARS),
			prefix,
			canApply: (tab) => tab.name === createdName,
			label,
		});
	});
}

/**
 * The text a queued item names its tab from as it runs, or undefined when it names nothing: a
 * command (its text is a command name, not a request), a released consult hold (`agentContext`,
 * Maestro's own "X replied" note), or a turn still waiting on a consult. One rule for every drain:
 * the local queue drain and a hosted agent's hand-off to its host both ask it.
 */
export function queuedItemNamingText(item: QueuedItem): string | undefined {
	if (item.type !== 'message' || item.agentContext || item.awaitingConsult) return undefined;
	return item.text?.trim() ? item.text : undefined;
}

/**
 * Name a wizard tab from the first thing the user tells it, as `wizard: <name>`.
 *
 * The wizard opens on a placeholder name because the tab exists before anyone
 * knows what it is for. This replaces that placeholder the moment there IS a
 * subject - the `/wizard <input>` argument, or the first message typed into the
 * wizard - and keeps the prefix so the tab still reads as a wizard at a glance.
 * A tab the user renamed by hand is left alone.
 */
export function requestWizardTabAutoName(
	session: Session,
	tabId: string,
	currentMessage: string,
	priorMessages: string[] = []
): void {
	requestTabAutoName({
		session,
		tabId,
		prompt: collectNamingPrompt(priorMessages, currentMessage),
		prefix: WIZARD_TAB_NAME_PREFIX,
		canApply: isWizardTabAutoNameable,
		label: 'wizard',
	});
}

/**
 * Name a wizard tab from a message the user sends into it. A wizard mirrored from the desktop is
 * named there, by the window that receives the message.
 */
export function requestWizardTabAutoNameForMessage(
	session: Session,
	tab: AITab,
	message: string
): void {
	if (isMirroredWizard(tab)) return;
	requestWizardTabAutoName(
		session,
		tab.id,
		message,
		(tab.wizardState?.conversationHistory ?? [])
			.filter((entry) => entry.role === 'user')
			.map((entry) => entry.content)
	);
}
