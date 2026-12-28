/** Host-only handover, published by one canonical supervisor-registry mutation.
 * Checkpoints precede publication: an interrupted preparation grants no new owner.
 * Observation consent is supplied by the owner adapter; answer rules are untouched.
 */
import type { RulesLoadResult } from '../../shared/pianola/storage';
import type { PianolaFsStore } from '../../shared/pianola/fs-store';
import type { PianolaSupervisedTarget } from '../../shared/pianola/storage';
import { canonicalJson } from '../../shared/canonicalJson';
import { pianolaRuleSetRevision } from './rule-set-revision';
import {
	isPianolaWatchSelection,
	resolvePianolaScopeOwnership,
} from '../../shared/pianola/pianola-scope';
import { PIANOLA_CURSOR_UNAVAILABLE } from '../../shared/pianola/pianola-scope-checkpoint';
import {
	pianolaScopeBindingFingerprint,
	pianolaScopeConfigurationFingerprint,
	type PianolaScopeSnapshot,
} from '../../shared/pianola/pianola-scope-cycle';
import { everythingTarget, foldIntoEverything } from '../../shared/pianola/pianola-everything';
import { initialWatchState } from '../../shared/pianola/pianola-watcher';

export type PianolaLegacyMigrationResult = {
	status:
		| 'migrated'
		| 'already-migrated'
		| 'registered'
		| 'NeedsConfiguration'
		| 'Denied'
		| 'Unknown';
	scopeId: string;
	watchIds: string[];
	reason?: string;
};

type MigrationStore = Pick<
	PianolaFsStore,
	| 'updateSupervisorTargetsAsync'
	| 'readScopeCheckpoint'
	| 'withScopeCheckpointLockAsync'
	| 'readDecisions'
>;

/**
 * Migrate legacy watch ownership under scope and registry locks using a fresh native census.
 * Return a configuration refusal without changing ownership when prerequisites fail; retry a
 * changed scope identity under its own lock.
 */
export async function migratePianolaLegacyWatches(
	target: PianolaSupervisedTarget,
	deps: {
		store: MigrationStore;
		/** Synchronous native census INSIDE the registry lock, never caller-supplied metadata. */
		snapshot: () => PianolaScopeSnapshot;
		/** True only for a host-owned child whose proof is checked on every native send. */
		canFence: (watchId: string) => boolean;
		featureEnabled: () => boolean;
		/** Close what waits in a chat because driving takes the same question from here. */
		takeOverQuestions?: (agentId: string, tabId: string) => void;
		/** Host configuration adapter, evaluated under the same registry lock. */
		prepare?: (
			current: PianolaSupervisedTarget[],
			snapshot: PianolaScopeSnapshot
		) => PianolaSupervisedTarget | string;
	}
): Promise<PianolaLegacyMigrationResult> {
	let result: PianolaLegacyMigrationResult = {
		status: 'NeedsConfiguration',
		scopeId: target.id,
		watchIds: [],
		reason: 'Select native agents/groups and an owner-authorized manager policy',
	};
	if (
		target.kind !== 'watch-scope' ||
		!isPianolaWatchSelection(target.selection) ||
		!target.managerAgentId
	)
		return result;
	const cleanTarget = { ...target };
	delete cleanTarget.legacyMigration;
	delete cleanTarget.migratedToScopeId;
	let scope = {
		...cleanTarget,
		selection: target.selection,
		managerAgentId: target.managerAgentId,
	};
	let lockedScopeId = scope.id;
	/**
	 * Prepare the locked migration from current registry and native ownership evidence. Preserve
	 * existing consent and unresolved state, write the checkpoint before publishing replacement
	 * owners, and leave the registry unchanged on refusal.
	 */
	const migrateLocked = (
		stored: PianolaSupervisedTarget[],
		write: PianolaFsStore['writeScopeCheckpoint']
	) => {
		if (!deps.featureEnabled()) {
			result.reason = 'Pianola is disabled';
			return stored;
		}
		const snapshot = deps.snapshot();
		if (
			!snapshot.complete ||
			!Number.isSafeInteger(snapshot.capturedAt) ||
			snapshot.capturedAt < 0 ||
			new Set(snapshot.owners.map((owner) => owner.id)).size !== snapshot.owners.length ||
			new Set(stored.map((entry) => entry.id)).size !== stored.length
		) {
			result.reason = 'Native census unavailable; legacy ownership is unchanged';
			return stored;
		}
		if (deps.prepare) {
			const prepared = deps.prepare(stored, snapshot);
			if (typeof prepared === 'string') {
				result.reason = prepared;
				return stored;
			}
			if (!isPianolaWatchSelection(prepared.selection) || !prepared.managerAgentId) {
				result.reason = 'Select native agents/groups and a manager';
				return stored;
			}
			scope = {
				...prepared,
				selection: prepared.selection,
				managerAgentId: prepared.managerAgentId!,
			};
			result.scopeId = scope.id;
		}
		// Automation can propose a different ID for an existing standing scope.
		// Resolve that host identity without mutating, then reacquire its own lock.
		if (scope.id !== lockedScopeId) return stored;
		// One watch covers all of Maestro, so the lists it replaces go in the same commit.
		const current =
			scope.selection.mode === 'everything'
				? stored.filter((entry) => entry.kind !== 'watch-scope' || entry.id === scope.id)
				: stored;
		const matches = (tab: PianolaScopeSnapshot['tabs'][number]) =>
			resolvePianolaScopeOwnership(
				{ ...tab, paused: false },
				snapshot.owners,
				[{ ...scope, enabled: true }],
				[]
			).kind === 'scope';
		const selectedTabs = snapshot.tabs.filter(matches);
		const selectedTabIds = new Map(selectedTabs.map((tab) => [tab.tabId, tab.agentId]));
		const existing = current.find((entry) => entry.id === scope.id);
		const replacementEnabled = existing?.enabled ?? scope.enabled;
		const legacy = current.filter(
			(watch) =>
				watch.kind === 'watch' &&
				!watch.migratedToScopeId &&
				watch.agentId &&
				watch.tabId &&
				selectedTabIds.get(watch.tabId) === watch.agentId
		);
		// A paused replacement cannot assume responsibility for a running watcher.
		const active = replacementEnabled ? legacy.filter((watch) => watch.enabled) : [];
		if (
			existing &&
			(existing.kind !== 'watch-scope' ||
				!existing.selection ||
				!existing.managerAgentId ||
				(!deps.prepare &&
					canonicalJson(existing.delegationPolicy ?? null) !==
						canonicalJson(scope.delegationPolicy ?? null)) ||
				(!deps.prepare &&
					pianolaScopeConfigurationFingerprint({
						...existing,
						selection: existing.selection,
						managerAgentId: existing.managerAgentId,
					}) !== pianolaScopeConfigurationFingerprint(scope)))
		) {
			result.reason = 'Scope configuration changed; reconcile the existing selection first';
			return stored;
		}
		const selectionChanged =
			!!existing?.selection &&
			!!existing.managerAgentId &&
			pianolaScopeConfigurationFingerprint({
				...existing,
				selection: existing.selection,
				managerAgentId: existing.managerAgentId,
			}) !== pianolaScopeConfigurationFingerprint(scope);
		/**
		 * Check whether the existing configured scope already selected this tab. Evaluate native
		 * ownership with the scope enabled to distinguish selection from its current pause state.
		 */
		const previouslySelected = (tab: PianolaScopeSnapshot['tabs'][number]) =>
			!!existing?.selection &&
			!!existing.managerAgentId &&
			resolvePianolaScopeOwnership(
				{ ...tab, paused: false },
				snapshot.owners,
				[
					{
						...existing,
						enabled: true,
						selection: existing.selection,
						managerAgentId: existing.managerAgentId,
					},
				],
				[]
			).kind === 'scope';
		if (active.length) {
			const manager = snapshot.owners.filter(
				(owner) => owner.id === scope.managerAgentId && !owner.remote
			);
			if (
				manager.length !== 1 ||
				!scope.delegationPolicy ||
				scope.delegationPolicy.managerAgentId !== scope.managerAgentId
			) {
				result.reason =
					'Legacy takeover requires a unique native manager and an owner-authorized standing policy';
				return stored;
			}
			// Old manager prompts contained an unguarded dispatch command, with no
			// recipient-bound receipt/lifecycle. Killing the watcher cannot revoke
			// that independent manager turn. Never guess that it has completed.
			const unboundHandoff = deps.store
				.readDecisions()
				.find(
					(record) =>
						!record.dryRun &&
						!record.lifecycle &&
						record.decision.action === 'escalate' &&
						record.decision.reason.startsWith('handed off to Pianola for ') &&
						legacy.some((watch) => watch.agentId === record.agentId && watch.tabId === record.tabId)
				);
			if (unboundHandoff) {
				result.reason = `Legacy manager handoff ${unboundHandoff.id} has no revocable answer binding; reconcile it before takeover`;
				return stored;
			}
			const pendingDelivery = deps.store
				.readDecisions()
				.find(
					(record) =>
						!record.dryRun &&
						legacy.some(
							(watch) => watch.agentId === record.agentId && watch.tabId === record.tabId
						) &&
						(record.lifecycle?.delivery === 'unknown' ||
							record.lifecycle?.delivery === 'intent' ||
							(record.lifecycle?.delivery === 'accepted' &&
								!record.lifecycle.acknowledgedAt &&
								record.lifecycle.status !== 'done'))
				);
			if (pendingDelivery) {
				result.reason = `Legacy delivery ${pendingDelivery.id} requires acknowledgment or outcome reconciliation before takeover`;
				return stored;
			}
			const unfenced = active.filter((watch) => !deps.canFence(watch.id));
			if (unfenced.length) {
				result.watchIds = unfenced.map((watch) => watch.id);
				result.reason =
					'Legacy owner lacks a host-verified send fence; restart its supervised worker before takeover';
				return stored;
			}
		}
		if (existing && !active.length && canonicalJson(existing) === canonicalJson(scope)) {
			result = {
				status: existing.legacyMigration ? 'already-migrated' : 'registered',
				scopeId: existing.id,
				watchIds: existing.legacyMigration?.watchIds ?? [],
			};
			return stored;
		}
		const startsDriving = scope.drive === true && existing?.drive !== true;
		const changesStanding =
			scope.drive !== existing?.drive || scope.onlyWatch !== existing?.onlyWatch;
		if (
			existing?.legacyMigration &&
			!active.length &&
			!selectionChanged &&
			!changesStanding &&
			canonicalJson(existing.delegationPolicy ?? null) ===
				canonicalJson(scope.delegationPolicy ?? null)
		) {
			result = {
				status: 'already-migrated',
				scopeId: scope.id,
				watchIds: existing.legacyMigration.watchIds,
			};
			// A label is presentation only and is excluded from the consent
			// fingerprint. Save it without changing the paused state, receipt,
			// worker settings or checkpoint of the existing scope.
			return current.map((entry) =>
				entry.id === existing.id
					? { ...existing, selection: { ...existing.selection!, label: scope.selection.label } }
					: entry
			);
		}
		// Preserve an explicitly paused scope and each disabled concrete tab watch.
		const replacement = {
			...scope,
			enabled: replacementEnabled,
			...(existing?.legacyMigration ? { legacyMigration: existing.legacyMigration } : {}),
		};
		if (active.length) {
			replacement.legacyMigration = {
				version: 1,
				watchIds: [
					...new Set([
						...(existing?.legacyMigration?.watchIds ?? []),
						...active.map((watch) => watch.id),
					]),
				],
				completedAt: snapshot.capturedAt,
			};
		}
		const next = current.map((entry) =>
			active.some((watch) => watch.id === entry.id)
				? { ...entry, enabled: false, migratedToScopeId: scope.id }
				: entry.id === scope.id
					? replacement
					: entry
		);
		if (!existing) next.push(replacement);
		if (
			selectionChanged ||
			startsDriving ||
			active.length ||
			!existing ||
			(!!deps.prepare && !existing.delegationPolicy)
		) {
			// Check the registry that would actually be published, after retiring
			// legacy watches. An overlapping older scope has no handover baseline
			// or receipt and could replay a historical busy question on idle.
			const scopes = next.flatMap((entry) =>
				entry.kind === 'watch-scope' && entry.selection && entry.managerAgentId
					? [
							{
								...entry,
								enabled: true,
								selection: entry.selection,
								managerAgentId: entry.managerAgentId,
							},
						]
					: []
			);
			const enabledState = new Map(next.map((entry) => [entry.id, entry.enabled]));
			const effectiveScopes = scopes.map((entry) => ({
				...entry,
				enabled: enabledState.get(entry.id) === true,
			}));
			const watches = next.filter((entry) => entry.kind === 'watch');
			for (const tab of snapshot.tabs.filter(
				(tab) => matches(tab) || (selectionChanged && previouslySelected(tab))
			)) {
				// Resolve the potential winner after resume, not current send authority.
				// Temporary scope/tab pauses must not hide a missing handover baseline.
				const owner = resolvePianolaScopeOwnership(
					{ ...tab, paused: false },
					snapshot.owners,
					scopes,
					watches
				);
				if (owner.kind === 'scope' && owner.scopeId !== scope.id) {
					result.reason = `Legacy takeover would assign ${tab.agentId}/${tab.tabId} to scope ${owner.scopeId} without a handover baseline; reconcile overlapping scopes first`;
					return stored;
				}
				if (active.some((watch) => watch.tabId === tab.tabId && watch.agentId === tab.agentId)) {
					const effective = resolvePianolaScopeOwnership(
						{ ...tab, paused: false },
						snapshot.owners,
						effectiveScopes,
						watches
					);
					if (effective.kind !== 'scope' || effective.scopeId !== scope.id) {
						result.reason = `Legacy takeover would leave ${tab.agentId}/${tab.tabId} without the selected scope; reconcile paused or overlapping targets first`;
						return stored;
					}
				}
			}
		}
		if (
			selectionChanged ||
			startsDriving ||
			active.length ||
			!existing ||
			(!!deps.prepare && !existing.delegationPolicy)
		) {
			const checkpoint = deps.store.readScopeCheckpoint(scope.id) ?? {
				version: 1 as const,
				scopeId: scope.id,
				configurationFingerprint: pianolaScopeConfigurationFingerprint(scope),
				activatedAt: snapshot.capturedAt,
				status: 'armed' as const,
				tabs: [],
			};
			if (
				!selectionChanged &&
				!startsDriving &&
				checkpoint.tabs.some((tab) => tab.unresolvedIntent)
			) {
				result.reason = 'Scope has an unresolved delivery; reconcile its outcome before takeover';
				return stored;
			}
			if (snapshot.capturedAt < (checkpoint.lastSnapshotAt ?? checkpoint.activatedAt))
				throw new Error('Migration clock precedes scope checkpoint');
			// A confirmed takeover may follow activation of a previously saved paused scope.
			// Give the newly taken-over tabs their explicit boundary, while other tabs
			// still require an ordinary resume baseline.
			if (active.length && checkpoint.status === 'suspended') {
				checkpoint.status = 'armed';
				for (const member of checkpoint.tabs) {
					member.status = 'suspended';
					delete member.handover;
					delete member.emptyEnrollment;
				}
			}
			// All existing chats are historical at handover, including busy streams.
			// Never expose the old unanswered question by setting baselineBusy=true.
			for (const tab of selectedTabs) {
				const saved = checkpoint.tabs.find(
					(entry) => entry.agentId === tab.agentId && entry.tabId === tab.tabId
				);
				const takenOver = active.some(
					(watch) => watch.agentId === tab.agentId && watch.tabId === tab.tabId
				);
				// The person asked for exactly this: a chat that stands still at a turn the host
				// can prove is taken from there, not from its next one. A new chat may still be
				// settling, and is then read as soon as that is over.
				const goesOn =
					startsDriving &&
					replacement.enabled &&
					!tab.paused &&
					!saved?.unresolvedIntent &&
					(tab.cursorAvailable ? !!tab.cursor?.native && !tab.busy : !!tab.turnStart);
				if (goesOn) deps.takeOverQuestions?.(tab.agentId, tab.tabId);
				if (
					saved &&
					!takenOver &&
					!goesOn &&
					(!selectionChanged ||
						(previouslySelected(tab) && existing?.managerAgentId === scope.managerAgentId))
				)
					continue;
				const handover = tab.cursorAvailable
					? undefined
					: goesOn
						? tab.turnStart
						: tab.busy
							? undefined
							: tab.historicalHandover;
				if (!tab.cursorAvailable && !handover) {
					// A running legacy watcher owns this chat; it cannot be retired
					// without a proven boundary between its work and the new owner's.
					if (takenOver) {
						result.reason = `Migration cursor unavailable: ${tab.agentId}/${tab.tabId}`;
						return stored;
					}
					// An unused or not yet verified chat must not veto the rest of the
					// selection. Enroll it inert, as the worker does. The barrier lets a
					// run that starts after this moment count from its first question.
					const pending = {
						agentId: tab.agentId,
						tabId: tab.tabId,
						baseline: null,
						lastSeen: null,
						state: initialWatchState(),
						status: 'suspended' as const,
						unresolvedIntent: saved?.unresolvedIntent ?? null,
						bindingFingerprint: pianolaScopeBindingFingerprint(scope, tab.agentId, snapshot.owners),
						handover:
							replacement.enabled && !tab.paused && !(tab.busy && tab.turnStart)
								? tab.turnBarrier
								: undefined,
						coverage: {
							observedAt: snapshot.capturedAt,
							status: tab.paused ? ('paused' as const) : ('blocked' as const),
							ownerScopeId: scope.id,
							reason: PIANOLA_CURSOR_UNAVAILABLE,
							nextActor: tab.paused ? ('none' as const) : ('operator' as const),
							nextAction: 'The next census after a genuine turn baselines this tab',
						},
					};
					if (saved) Object.assign(saved, pending);
					else checkpoint.tabs.push(pending);
					continue;
				}
				const baseline = {
					agentId: tab.agentId,
					tabId: tab.tabId,
					bindingFingerprint: pianolaScopeBindingFingerprint(scope, tab.agentId, snapshot.owners),
					emptyEnrollment: handover ? undefined : tab.enrollment,
					handover: replacement.enabled && !tab.paused ? handover : undefined,
					baseline: goesOn ? null : tab.cursor,
					// Still at work when the person switched this on: its end is read, also when that
					// is the text it was writing just then.
					baselineBusy: startsDriving && tab.busy && !tab.paused && !!tab.cursor?.native,
					nativeStreamingBaseline: false,
					historicalNativeQuestions: !goesOn && !!tab.cursor?.native,
					// The same chat, not looked at yet: the next cycle reads this very turn.
					lastSeen:
						goesOn && tab.cursor
							? { ...tab.cursor, native: { ...tab.cursor.native!, revision: 0 } }
							: tab.cursor,
					state: initialWatchState(),
					status: tab.paused ? ('suspended' as const) : ('active' as const),
					unresolvedIntent: saved?.unresolvedIntent ?? null,
				};
				if (saved) Object.assign(saved, baseline);
				else checkpoint.tabs.push(baseline);
			}
			checkpoint.configurationFingerprint = pianolaScopeConfigurationFingerprint(scope);
			checkpoint.enrollmentRevision = (checkpoint.enrollmentRevision ?? 0) + 1;
			checkpoint.lastSnapshotAt = snapshot.capturedAt;
			write(checkpoint, true);
		}
		result = {
			status: active.length ? 'migrated' : 'registered',
			scopeId: scope.id,
			watchIds: replacement.legacyMigration?.watchIds ?? [],
		};
		return next;
	};
	// Checkpoint then registry: capture native state and publish both commits
	// synchronously after both lock waits, with no stale census across an await.
	for (let attempt = 0; attempt < 2; attempt++) {
		lockedScopeId = scope.id;
		await deps.store.withScopeCheckpointLockAsync(lockedScopeId, (write) =>
			deps.store.updateSupervisorTargetsAsync((current) => migrateLocked(current, write))
		);
		if (scope.id === lockedScopeId) return result;
	}
	throw new Error('Scope identity changed; reload before configuration');
}

/** Shared native UI / bridge configuration path. Only a verified human owner may
 * create or change observation consent. Automation can reconcile the exact standing
 * selection already authorized on the host, never change its policy or pause.
 * This does not grant answer authority or delegated configuration rights.
 */
export async function configurePianolaScope(
	target: PianolaSupervisedTarget,
	deps: Parameters<typeof migratePianolaLegacyWatches>[1] & {
		ownerAuthorized: () => boolean;
		readRules: () => RulesLoadResult;
		/** One-use host consent precondition, checked inside the registry lock. */
		approvalValid?: (current: PianolaSupervisedTarget[]) => boolean;
		/** The caller may narrow the watch, but this is not an approval of the current rules. */
		keepPolicy?: boolean;
	}
): Promise<PianolaLegacyMigrationResult> {
	return migratePianolaLegacyWatches(target, {
		...deps,
		/**
		 * Reconcile requested scope configuration with stored consent while holding the registry
		 * lock. Only an owner-authorized request may change selection; non-owner triggers reuse
		 * host-stamped future-agent baselines and stored policy.
		 */
		prepare: (current, snapshot) => {
			if (deps.approvalValid && !deps.approvalValid(current))
				return 'Owner approval expired or configuration changed';
			const ownerAuthorized = deps.ownerAuthorized();
			if (ownerAuthorized && target.selection?.mode === 'everything') {
				const already = everythingTarget(current);
				// Asking again for what is already so changes nothing about who is left out.
				if (already && already.id !== target.id) {
					const { drive: _was, onlyWatch: _chose, ...kept } = already;
					target = {
						...kept,
						managerAgentId: target.managerAgentId,
						...(target.drive ? { drive: true as const } : { onlyWatch: true as const }),
					};
				} else if (!already) target = foldIntoEverything(target, current, snapshot.owners);
			}
			if (
				ownerAuthorized &&
				target.selection?.mode === 'agents-and-groups' &&
				target.selection.futureLocalAgents
			) {
				const previous = current.find((entry) => entry.id === target.id)?.selection;
				const baseline =
					previous?.mode === 'agents-and-groups' && previous.futureLocalAgents
						? previous.futureAgentBaselineIds
						: snapshot.owners.map((owner) => owner.id).sort();
				if (!baseline || baseline.length > 500)
					return 'Future-agent baseline unavailable or exceeds supported selection size';
				target = {
					...target,
					selection: { ...target.selection, futureAgentBaselineIds: baseline },
				};
			}
			// Non-owner callers may only reconcile a stored future selection. Its
			// host-stamped baseline is part of the fingerprint, not CLI authority.
			if (
				!ownerAuthorized &&
				target.selection?.mode === 'agents-and-groups' &&
				target.selection.futureLocalAgents
			) {
				const previous = current.find((entry) => entry.id === target.id)?.selection;
				if (
					previous?.mode === 'agents-and-groups' &&
					previous.futureLocalAgents &&
					previous.futureAgentBaselineIds
				) {
					target = {
						...target,
						selection: {
							...target.selection,
							futureAgentBaselineIds: previous.futureAgentBaselineIds,
						},
					};
				}
			}
			const requestedFingerprint = pianolaScopeConfigurationFingerprint({
				...target,
				selection: target.selection!,
				managerAgentId: target.managerAgentId!,
			});
			const matches = current.filter(
				(entry) =>
					entry.kind === 'watch-scope' &&
					entry.selection &&
					entry.managerAgentId &&
					pianolaScopeConfigurationFingerprint({
						...entry,
						selection: entry.selection,
						managerAgentId: entry.managerAgentId,
					}) === requestedFingerprint
			);
			const byId = current.find((entry) => entry.id === target.id);
			if (matches.length > 1)
				return 'Ambiguous standing scope selection; reconcile duplicates on the host';
			const existing = byId ?? matches[0];
			if (byId && (!ownerAuthorized || byId.kind !== 'watch-scope') && !matches.includes(byId))
				return 'Scope configuration changed; reconcile the existing selection first';
			if (
				!ownerAuthorized &&
				(!existing?.delegationPolicy ||
					!existing.delegationPolicy.enabled ||
					existing.delegationPolicy.managerAgentId !== target.managerAgentId ||
					!matches.includes(existing))
			)
				return 'Owner-authorized standing selection required; save this exact selection in the native owner UI first';
			const managers = snapshot.owners.filter(
				(owner) => owner.id === target.managerAgentId && !owner.remote
			);
			if (managers.length !== 1) return 'Select a unique native manager on the host';
			const rules = deps.readRules();
			if (rules.malformed)
				return 'Pianola rules unavailable; repair the host rules before configuration';
			const ruleSetRevision = pianolaRuleSetRevision(rules.rules);
			if (!ownerAuthorized && existing?.delegationPolicy?.ruleSetRevision !== ruleSetRevision)
				return 'Owner approval required for changed Pianola rules; save this scope in the native owner UI or request owner approval';
			// Renewal changes admission authority, not answer rules or enrollment.
			// Older tasks keep their original policy fingerprint and cannot adopt it.
			const policyChanged =
				existing?.delegationPolicy?.managerAgentId !== target.managerAgentId ||
				existing?.delegationPolicy?.ruleSetRevision !== ruleSetRevision;
			const policy = existing?.delegationPolicy
				? {
						...existing.delegationPolicy,
						...(ownerAuthorized && policyChanged && !deps.keepPolicy
							? {
									managerAgentId: target.managerAgentId!,
									ruleSetRevision,
									revision: existing.delegationPolicy.revision + 1,
								}
							: {}),
					}
				: {
						version: 1 as const,
						revision: 1,
						enabled: true,
						managerAgentId: managers[0].id,
						coverage: 'selected-agents' as const,
						ruleSetRevision,
					};
			// A CLI request is only a trigger for the stored consent. Its ID, label,
			// enabled flag, timestamps, worker options and policy confer no rights.
			// The owner's last word holds: to keep them moving, or to only watch.
			const chosen: Pick<PianolaSupervisedTarget, 'drive' | 'onlyWatch'> | null =
				!ownerAuthorized || !(target.drive || target.onlyWatch)
					? null
					: target.drive
						? { drive: true, onlyWatch: undefined }
						: { drive: undefined, onlyWatch: true };
			return existing
				? {
						...existing,
						...chosen,
						selection: ownerAuthorized ? target.selection! : existing.selection,
						managerAgentId: ownerAuthorized ? target.managerAgentId : existing.managerAgentId,
						delegationPolicy: policy,
					}
				: { ...target, delegationPolicy: policy };
		},
	});
}
