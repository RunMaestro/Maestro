/**
 * agentAccountSwitch - move an agent onto another provider account without a
 * login round trip.
 *
 * Every account listed already holds its own credentials in its own config dir,
 * so the switch is an env edit plus making open conversations resumable from
 * the new dir. The decisions (who may switch, what the env becomes) live in
 * `src/shared/providerAccountSwitch.ts`; this module reads the live inputs the
 * spawner will use and applies the result.
 *
 * Every surface calls it - the Switch Account modal (also opened from the quota
 * outage card and the login prompt) and `maestro-cli account switch` - so the
 * env they write and the conversations they carry cannot drift apart.
 */

import { useSessionStore, selectSessionById, updateSessionWith } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useClaudeUsageStore } from '../stores/claudeUsageStore';
import { useCodexUsageStore } from '../stores/codexUsageStore';
import { getRetryEntry } from '../stores/retryStore';
import {
	providerKeyForSession,
	releaseSwitchedAgent,
	useAuthOutageStore,
	type AuthOutage,
} from '../stores/authOutageStore';
import { beginAccountSwitch } from '../stores/accountSwitchInFlight';
import { resolveHomeDir } from '../utils/homeDir';
import { collectSnoozedAiTabs, isSnoozedGroup } from '../utils/snoozeHelpers';
import { isWebDesktop } from '../utils/runtimeContext';
import { prepareSessionForPersistence } from '../hooks/utils/useDebouncedPersistence';
import { resolveAgentEnvironment } from '../../shared/agentEnvironment';
import {
	getAccountKeyHelpers,
	getProviderProfileConfig,
	resolveAgentAccountKey,
} from '../../shared/providerProfiles';
import {
	accountSwitchBlocker,
	accountSwitchEnv,
	type ProviderAccountIdentity,
} from '../../shared/providerAccountSwitch';
import type { AITab, Session, SnoozedTabEntry } from '../types';

export interface AgentAccountContext {
	/** Why this agent cannot switch accounts, or null when it can. */
	blocker: string | null;
	/** The account the agent runs as right now. Null when it cannot be resolved. */
	currentAccountKey: string | null;
	/** Every account dir for the provider, with who is signed into it. */
	identities: ProviderAccountIdentity[];
}

async function readProviderEnv(toolType: string): Promise<Record<string, string>> {
	return (await window.maestro.agents.getCustomEnvVars(toolType)) ?? {};
}

/**
 * The account the agent's process is pointed at. Resolved in the main process
 * from the same layers the spawner reads, so an inherited CLAUDE_CONFIG_DIR /
 * CODEX_HOME (set in Maestro's launch env, invisible to the renderer) counts.
 */
async function currentAccountKey(session: Session): Promise<string | null> {
	const dir = await window.maestro.agents.resolveAccountDir({
		toolType: session.toolType,
		customEnvVars: session.customEnvVars,
		sshRemote: Boolean(session.sessionSshRemoteConfig?.enabled),
	});
	return dir ? getAccountKeyHelpers(session.toolType)!.normalizeKey(dir) : null;
}

function blockerFor(session: Session, providerEnv: Record<string, string>): string | null {
	// Classified against the spawner's full layer stack, because a key or a
	// gateway set at ANY layer outranks the config dir's login.
	const env = Object.fromEntries(
		resolveAgentEnvironment({
			global: useSettingsStore.getState().shellEnvVars,
			agent: providerEnv,
			session: session.customEnvVars,
		}).map((entry) => [entry.key, entry.value])
	);
	return accountSwitchBlocker({
		toolType: session.toolType,
		env,
		agentName: session.name,
		remote: Boolean(session.sessionSshRemoteConfig?.enabled),
	});
}

/**
 * A tab whose turn is running would have its transcript copied mid-write, and
 * its process keeps the account it was spawned with anyway. A tab waiting on a
 * scheduled auto-retry is not running anything - that is exactly the moment a
 * spent quota sends the user here.
 *
 * The agent itself can be busy with no tab marked busy: a CLI-driven playbook
 * or dispatch runs outside any tab. That is still a live process on the
 * transcript, so the agent-level state counts too.
 */
function runningTurn(session: Session): boolean {
	const retrying = (tab: Session['aiTabs'][number]) =>
		getRetryEntry(session.id, tab.id)?.status === 'scheduled';
	if (session.aiTabs.some((tab) => tab.state === 'busy' && !retrying(tab))) return true;
	// Agent busy with no tab busy: work driven from the CLI, outside any tab.
	return session.state === 'busy' && !session.aiTabs.some((tab) => tab.state === 'busy');
}

/** Everything the Switch Account modal needs that is not already in a store. */
export async function loadAgentAccountContext(session: Session): Promise<AgentAccountContext> {
	const blocker = blockerFor(session, await readProviderEnv(session.toolType));
	if (blocker) return { blocker, currentAccountKey: null, identities: [] };
	const identities = await window.maestro.agents.getProviderAccounts(session.toolType);
	return {
		blocker: null,
		currentAccountKey: await currentAccountKey(session),
		identities,
	};
}

/**
 * The quota stores start empty and fill lazily. Load the one this provider reads
 * so a listing or the modal shows the bars instead of "No usage sampled yet".
 */
export async function loadQuotaStoreFor(toolType: string): Promise<void> {
	if (toolType === 'claude-code' && !useClaudeUsageStore.getState().loaded) {
		await useClaudeUsageStore.getState().refresh();
	}
	if (toolType === 'codex' && !useCodexUsageStore.getState().loaded) {
		await useCodexUsageStore.getState().refresh();
	}
}

export type SwitchAgentAccountResult =
	| { ok: true; unchanged?: boolean; missingConversations: number }
	| { ok: false; error: string };

/** Every conversation the agent can resume: open AI tabs and snoozed AI tabs. */
function conversationTabs(session: Session): AITab[] {
	const snoozed = (session.snoozedTabs ?? []).flatMap((entry) => collectSnoozedAiTabs(entry));
	return [...session.aiTabs, ...snoozed];
}

/** A tab whose transcript did not carry starts a new conversation on the target account. */
function forgetMissingConversation(tab: AITab, missing: Set<string>): AITab {
	return tab.agentSessionId && missing.has(tab.agentSessionId)
		? { ...tab, agentSessionId: null }
		: tab;
}

/** Clears a missing conversation wherever a snoozed entry holds it: standalone or inside a group. */
function forgetMissingInSnoozed(entry: SnoozedTabEntry, missing: Set<string>): SnoozedTabEntry {
	if (isSnoozedGroup(entry)) {
		return {
			...entry,
			members: entry.members.map((member) =>
				member.type === 'ai'
					? { ...member, tab: forgetMissingConversation(member.tab, missing) }
					: member
			),
		};
	}
	return entry.type === 'ai'
		? { ...entry, tab: forgetMissingConversation(entry.tab, missing) }
		: entry;
}

/**
 * Point `sessionId` at `targetAccountKey`. The next turn on every tab runs on
 * the new account and resumes the conversation it was in.
 *
 * The agent is held for the whole switch: scheduled retries wait (see
 * `accountSwitchInFlight.ts`), and the busy check runs again after the
 * transcript copies, right before the env is written.
 *
 * An agent stopped by rejected credentials resumes once it is on the new
 * account, the same way it would after a login.
 */
/**
 * A save that failed after the live account moved to `accountKey` while the
 * agent was blocked by the outage that started at `outageStartedAt`. The live
 * session keeps the new account, so the retry finds it already live and takes
 * the `unchanged` path; that retry releases the agent only for that same outage.
 */
interface UnsavedAccountMove {
	accountKey: string;
	outageStartedAt: number;
	/**
	 * The account whose login the outage rejected. Later failed moves keep this value,
	 * so a move back to it, without a repaired login, never releases the agent.
	 */
	rejectedAccountKey: string | null;
}
const unsavedAccountMoves = new Map<string, UnsavedAccountMove>();

/** The auth outage that currently holds this agent, or null. */
function outageHolding(sessionId: string): AuthOutage | null {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return null;
	const outage = useAuthOutageStore.getState().outages[providerKeyForSession(session)];
	return outage?.blocked.some((b) => b.sessionId === sessionId) ? outage : null;
}

/**
 * `landed` is true only when the effective account changed, never for a same-account write.
 * `accountKey` is the account the agent ends on, set only for a successful move.
 */
type MoveResult = SwitchAgentAccountResult & { landed?: boolean; accountKey?: string };

export async function switchAgentAccount(
	sessionId: string,
	targetAccountKey: string
): Promise<SwitchAgentAccountResult> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return { ok: false, error: 'That agent no longer exists.' };
	const pending = unsavedAccountMoves.get(sessionId);
	const endSwitch = beginAccountSwitch(sessionId);
	let moved: MoveResult;
	try {
		moved = await moveAgentToAccount(session, sessionId, targetAccountKey);
	} finally {
		endSwitch();
	}
	const { landed, accountKey, ...result } = moved;
	if (result.ok) unsavedAccountMoves.delete(sessionId);
	// A pending recovery counts only while the outage it was saved in still holds this
	// agent. Otherwise it would release a later failure that the switch never repaired.
	const held = !!pending && outageHolding(sessionId)?.startedAt === pending.outageStartedAt;
	const recovering = held && pending?.accountKey === accountKey;
	// Landing on the rejected account repairs nothing: its login is still the rejected one.
	const backOnRejected = held && pending?.rejectedAccountKey === accountKey;
	// After the hold ends, so the replayed turn is not one the switch keeps back.
	// A same-account write (including the default account) still presents the login
	// that was rejected, so it stays blocked.
	if (result.ok && (landed || recovering) && !backOnRejected) releaseSwitchedAgent(sessionId);
	return result;
}

async function moveAgentToAccount(
	session: Session,
	sessionId: string,
	targetAccountKey: string
): Promise<MoveResult> {
	const config = getProviderProfileConfig(session.toolType);

	const [providerEnv, homeDir] = await Promise.all([
		readProviderEnv(session.toolType),
		resolveHomeDir().then((dir) => dir ?? ''),
	]);
	const blocker = blockerFor(session, providerEnv);
	if (blocker || !config) return { ok: false, error: blocker ?? 'This agent has no accounts.' };
	if (!homeDir) return { ok: false, error: 'Could not resolve your home directory.' };
	if (runningTurn(session)) return busyError(session);

	const target = getAccountKeyHelpers(session.toolType)!.normalizeKey(targetAccountKey);
	const fromAccountKey = await currentAccountKey(session);
	// An inherited CLAUDE_CONFIG_DIR / CODEX_HOME is invisible to `currentAccountKey`,
	// so a reported default can still run on a nondefault dir. Selecting the default
	// always writes the blank override instead of short-circuiting.
	const targetIsDefault = target === resolveAgentAccountKey(session.toolType, {}, homeDir);
	if (fromAccountKey === target && !targetIsDefault) {
		// The live agent is right, but the stored one may still name another dir
		// (everything outside this renderer reads that one). Asking for the switch
		// again must repair it, so the live record is saved, not just compared.
		updateSessionWith(sessionId, (s) => ({
			...s,
			customEnvVarsDisabled: withoutParkedVar(s.customEnvVarsDisabled, config.envVar),
		}));
		const saveError = await saveAgentRecord(sessionId);
		if (saveError) return { ok: false, error: saveError };
		return { ok: true, unchanged: true, missingConversations: 0, accountKey: target };
	}
	// Only a directory Maestro lists is a switch target. Anything else would point
	// the agent at a dir with no login, and the next turn would fail to sign in.
	const known = await window.maestro.agents.getProviderAccounts(session.toolType);
	if (!known.some((account) => account.accountKey === target)) {
		return { ok: false, error: `${targetAccountKey} is not one of this provider's accounts.` };
	}

	// Carry before writing the env: if a copy fails, the agent stays on the
	// account whose transcripts it can still resume.
	const missing = new Set<string>();
	const carried = new Set(
		conversationTabs(session)
			.map((tab) => tab.agentSessionId)
			.filter((id): id is string => !!id)
	);
	const movingAccount = !!fromAccountKey && fromAccountKey !== target;
	if (movingAccount) {
		try {
			for (const providerSessionId of carried) {
				const result = await window.maestro.agents.carryProviderSession({
					toolType: session.toolType,
					fromAccountKey,
					toAccountKey: target,
					sessionId: providerSessionId,
					cwd: session.cwd,
				});
				if (result === 'missing') missing.add(providerSessionId);
			}
		} catch (err) {
			// Reported as a result, not thrown: the caller must always get back to
			// its own state (the modal clears its switching lock on every path).
			return {
				ok: false,
				error: `Could not carry the conversation to the new account: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	// The copies awaited above. A turn that started meanwhile wrote to the account
	// being left, so switching now would strand it. Read the live session again.
	// Everything from this read to the commit below is synchronous, so no resume
	// can land between the check and the write.
	const current = selectSessionById(sessionId)(useSessionStore.getState());
	if (!current) return { ok: false, error: 'That agent no longer exists.' };
	if (runningTurn(current)) return busyError(current);
	// A conversation that started during the copies was never carried. Committing
	// its ID would point the new account at a transcript it does not have.
	if (movingAccount) {
		const uncarried = conversationTabs(current).some(
			(tab) => !!tab.agentSessionId && !carried.has(tab.agentSessionId)
		);
		if (uncarried) {
			return {
				ok: false,
				error: `${current.name} started a conversation during the switch. Switch again.`,
			};
		}
	}

	updateSessionWith(sessionId, (s) => {
		// The new account decides its key outright, including the default account.
		// The env is built from the live session here, so an edit made during the
		// copies survives the switch.
		const nextEnv = accountSwitchEnv({
			toolType: s.toolType,
			sessionEnv: s.customEnvVars,
			providerEnv,
			homeDir,
			targetAccountKey: target,
		});
		return {
			...s,
			customEnvVars: nextEnv,
			customEnvVarsDisabled: withoutParkedVar(s.customEnvVarsDisabled, config.envVar),
			aiTabs: missing.size
				? s.aiTabs.map((tab) => forgetMissingConversation(tab, missing))
				: s.aiTabs,
			snoozedTabs:
				missing.size && s.snoozedTabs
					? s.snoozedTabs.map((entry) => forgetMissingInSnoozed(entry, missing))
					: s.snoozedTabs,
			// Both fields describe the account being left. The header's quota bars
			// prefer the stamped snapshot key, so a stale one keeps drawing the old
			// account's bars; and a sticky `limit` holds API mode for as long as the
			// NEW account's windows are open, which on a fresh account is always.
			claudeInteractive: s.claudeInteractive
				? { ...s.claudeInteractive, modeReason: 'auto', lastUsageSnapshotKey: undefined }
				: s.claudeInteractive,
		};
	});

	const saveError = await saveAgentRecord(sessionId);
	if (saveError) {
		// Only a move that changed the account leaves a live login the retry must
		// repair; a default-account write that moved nothing keeps the rejected one.
		const outage = fromAccountKey !== target ? outageHolding(sessionId) : null;
		if (outage) {
			// The first failed move in an outage saw the rejected account live. A later
			// failed move in the same outage must not replace it.
			const prior = unsavedAccountMoves.get(sessionId);
			const sameOutage = prior?.outageStartedAt === outage.startedAt;
			unsavedAccountMoves.set(sessionId, {
				accountKey: target,
				outageStartedAt: outage.startedAt,
				rejectedAccountKey: sameOutage ? prior.rejectedAccountKey : fromAccountKey,
			});
		}
		return { ok: false, error: saveError };
	}
	return {
		ok: true,
		missingConversations: missing.size,
		landed: fromAccountKey !== target,
		accountKey: target,
	};
}

/**
 * A parked copy of the config-dir var would be unreachable state that
 * re-enabling could resurrect over the switch.
 */
function withoutParkedVar(
	parked: Session['customEnvVarsDisabled'],
	envVar: string
): Session['customEnvVarsDisabled'] {
	if (!parked || !(envVar in parked)) return parked;
	const rest = { ...parked };
	delete rest[envVar];
	return rest;
}

/**
 * Write the live agent to the store now, so a switch is on disk before it is
 * reported done: `maestro-cli show agent` and every other reader of the stored
 * agent would otherwise see the old account until the debounced save. A browser
 * client leaves it to that save, which carries the baseline the host needs.
 * Returns why it failed, or null.
 */
async function saveAgentRecord(sessionId: string): Promise<string | null> {
	if (isWebDesktop()) return null;
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return 'That agent no longer exists.';
	const failed = `${session.name} uses the new account now, but the change could not be saved`;
	try {
		const saved = await window.maestro.sessions.setMany(
			[prepareSessionForPersistence(session)],
			[]
		);
		return saved === false ? `${failed}.` : null;
	} catch (err) {
		return `${failed}: ${err instanceof Error ? err.message : String(err)}`;
	}
}

function busyError(session: Session): SwitchAgentAccountResult {
	return {
		ok: false,
		error: `${session.name} is in the middle of a turn. Switch once it finishes.`,
	};
}
