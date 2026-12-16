import { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Music, RefreshCw } from 'lucide-react';
import { Modal } from '../ui/Modal';
import type { Theme } from '../../types';
import type { PianolaRule } from '../../../shared/pianola/types';
import { readPianolaOwnerIdentity } from '../../../shared/pianola/owner-identity';
import type {
	PianolaDecisionRecord,
	PianolaSuggestionsFile,
	PianolaSuggestionReview,
} from '../../../shared/pianola/storage';
import { useBracketTabCycle } from '../../hooks/utils/useBracketTabCycle';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { notifyToast } from '../../stores/notificationStore';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { isWebDesktop } from '../../utils/runtimeContext';
import { RuleEditor } from './RuleEditor';
import { DecisionsView } from './DecisionsView';
import { RulesView } from './RulesView';
import { SuggestionsView } from './SuggestionsView';
import { MemoryView } from './MemoryView';
import { PIANOLA_TABS, type PianolaTab, type DecisionFilter } from './shared';

// Shared helpers live in ./shared (one source for the views and RuleEditor); the
// dashboard's public surface keeps exposing them so the barrel, tests, and the
// editor can import them from this module.
export {
	describeRuleMatch,
	newBlankRule,
	RULE_SCOPES,
	RULE_ACTIONS,
	RULE_RISKS,
	RULE_KINDS,
} from './shared';

/** A 'PianolaDisabled' rejection is the expected feature-off path, not a bug. */
function isExpectedError(error: unknown): boolean {
	return error instanceof Error && error.message.includes('PianolaDisabled');
}

export interface PianolaModalProps {
	theme: Theme;
	onClose: () => void;
}

/**
 * Pianola dashboard. Two tabs: the decision audit log (what Pianola did and what
 * it escalated) and the editable auto-answer rules. Reads and writes the same
 * files the CLI watcher uses, via the gated `window.maestro.pianola` bridge.
 */
export function PianolaModal({ theme, onClose }: PianolaModalProps) {
	const [tab, setTab] = useState<PianolaTab>('decisions');
	const [rules, setRules] = useState<PianolaRule[]>([]);
	const [decisions, setDecisions] = useState<PianolaDecisionRecord[]>([]);
	const [filter, setFilter] = useState<DecisionFilter>('all');
	const [loading, setLoading] = useState(true);
	const [editing, setEditing] = useState<PianolaRule | null>(null);
	const [creating, setCreating] = useState(false);
	// Cmd/Ctrl+Shift+[ / ] walks the tabs; the rule editor owns the keys while it is open.
	useBracketTabCycle({
		enabled: !editing && !creating,
		values: PIANOLA_TABS,
		active: tab,
		onChange: setTab,
	});
	// True when the rules file exists but is unparseable. We then block writes so
	// a corrupt hand-edited file is not silently overwritten with an empty list.
	const [rulesMalformed, setRulesMalformed] = useState(false);
	const [suggestions, setSuggestions] = useState<PianolaSuggestionsFile | null>(null);
	const [ownerState, setOwnerState] = useState<
		'loading' | 'available' | 'confirmed' | 'restricted'
	>('loading');

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const [rulesResult, loadedDecisions, loadedSuggestions, identity] = await Promise.all([
				window.maestro.pianola.getRules(),
				window.maestro.pianola.getDecisions(500),
				window.maestro.pianola.getSuggestions(),
				isWebDesktop()
					? Promise.resolve(null)
					: window.maestro.settings.get('pianolaLearningIdentity'),
			]);
			if (!isWebDesktop()) {
				setOwnerState(readPianolaOwnerIdentity(identity).state);
			}
			setRules(rulesResult.rules);
			setRulesMalformed(rulesResult.malformed);
			setDecisions(loadedDecisions);
			setSuggestions(loadedSuggestions);
			if (rulesResult.malformed) {
				notifyToast({
					color: 'orange',
					title: 'Pianola',
					message: 'The rules file could not be parsed. Fix it on disk; editing is disabled.',
					dismissible: true,
				});
			}
		} catch (error) {
			setOwnerState('loading');
			logger.error('[Pianola] Failed to load', undefined, error);
			if (!isExpectedError(error)) void captureException(error, { tags: { feature: 'pianola' } });
			notifyToast({
				color: 'red',
				title: 'Pianola',
				message: 'Could not load rules and decisions.',
			});
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const persistRules = useCallback(
		async (next: PianolaRule[]) => {
			// Refuse to write over a file we could not read, to avoid clobbering it.
			if (rulesMalformed) {
				notifyToast({
					color: 'orange',
					title: 'Pianola',
					message: 'Rules file is malformed. Fix it on disk before editing here.',
				});
				return false;
			}
			try {
				const saved = await window.maestro.pianola.saveRules(next);
				setRules(saved);
				return true;
			} catch (error) {
				logger.error('[Pianola] Failed to save rules', undefined, error);
				if (!isExpectedError(error)) void captureException(error, { tags: { feature: 'pianola' } });
				notifyToast({ color: 'red', title: 'Pianola', message: 'Could not save rules.' });
				void load();
				return false;
			}
		},
		[load, rulesMalformed]
	);

	const handleToggleRule = useCallback(
		(id: string) => {
			const next = rules.map((r) =>
				r.id === id ? { ...r, enabled: !r.enabled, updatedAt: Date.now() } : r
			);
			void persistRules(next);
		},
		[rules, persistRules]
	);

	const handleDeleteRule = useCallback(
		(id: string) => {
			void persistRules(rules.filter((r) => r.id !== id));
		},
		[rules, persistRules]
	);

	const handleSaveRule = useCallback(
		async (rule: PianolaRule) => {
			const exists = rules.some((r) => r.id === rule.id);
			const next = exists ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule];
			const ok = await persistRules(next);
			if (ok) {
				setEditing(null);
				setCreating(false);
			}
		},
		[rules, persistRules]
	);

	const handleReviewSuggestion = useCallback(
		async (review: PianolaSuggestionReview) => {
			try {
				const result = await window.maestro.pianola.reviewSuggestion(review);
				setRules(result.rules);
				setSuggestions(result.suggestions);
				notifyToast({ color: 'green', title: 'Pianola', message: 'Suggestion review saved.' });
			} catch (error) {
				logger.error('[Pianola] Failed to review suggestion', undefined, error);
				if (!isExpectedError(error)) void captureException(error, { tags: { feature: 'pianola' } });
				notifyToast({
					color: 'red',
					title: 'Pianola',
					message: 'Review failed or evidence changed. Refresh and review again.',
				});
				void load();
			}
		},
		[load]
	);

	const handleApplyProfile = useCallback(async (text: string) => {
		try {
			await window.maestro.pianola.applySuggestion({ profile: { text } });
			setSuggestions((prev) => (prev ? { ...prev, previousProfile: text } : prev));
			notifyToast({
				color: 'green',
				title: 'Pianola',
				message: 'Profile updated from suggestion.',
			});
		} catch (error) {
			logger.error('[Pianola] Failed to apply profile', undefined, error);
			if (!isExpectedError(error)) void captureException(error, { tags: { feature: 'pianola' } });
			notifyToast({ color: 'red', title: 'Pianola', message: 'Could not apply profile.' });
		}
	}, []);

	const sortedRules = useMemo(
		() => [...rules].sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt),
		[rules]
	);

	const filteredDecisions = useMemo(() => {
		const view =
			filter === 'all' ? decisions : decisions.filter((d) => d.decision.action === filter);
		// Most recent first for reading.
		return [...view].reverse();
	}, [decisions, filter]);

	const escalationCount = useMemo(
		() => decisions.filter((d) => d.decision.action === 'escalate').length,
		[decisions]
	);

	return (
		<>
			<Modal
				theme={theme}
				title="Pianola"
				priority={MODAL_PRIORITIES.PIANOLA_MODAL}
				onClose={onClose}
				closeOnBackdropClick
				portal
				zIndex={MODAL_PRIORITIES.PIANOLA_MODAL}
				width={980}
				maxWidthCss="92vw"
				maxHeight="min(86vh, 920px)"
				surfaceColor="bgMain"
				showHeader={false}
				cardClassName="rounded-xl h-[86vh] select-none"
				contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			>
				{/* Header */}
				<div
					className="shrink-0 flex items-center justify-between px-5 py-4 border-b"
					style={{ borderColor: theme.colors.border }}
				>
					<div className="flex items-center gap-2">
						<Music className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h2 className="text-base font-bold" style={{ color: theme.colors.textMain }}>
							Pianola
						</h2>
						<span className="text-xs" style={{ color: theme.colors.textDim }}>
							autonomous manager
						</span>
					</div>
					<div className="flex items-center gap-1">
						<button
							onClick={() => void load()}
							className="p-1.5 rounded-md hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textDim }}
							aria-label="Refresh"
							title="Refresh"
						>
							<RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
						</button>
						<button
							onClick={onClose}
							className="p-1.5 rounded-md hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textDim }}
							aria-label="Close"
							title="Close"
						>
							<X className="w-4 h-4" />
						</button>
					</div>
				</div>

				{/* Tabs */}
				<div
					className="shrink-0 flex items-center gap-1 px-4 pt-3 border-b"
					style={{ borderColor: theme.colors.border }}
				>
					{(
						[
							['decisions', `Decisions${escalationCount ? ` (${escalationCount} escalated)` : ''}`],
							['rules', `Rules (${rules.length})`],
							['memory', 'Memory'],
							[
								'suggestions',
								`Suggestions${suggestions?.proposals.length ? ` (${suggestions.proposals.length})` : ''}`,
							],
						] as const
					).map(([id, label]) => (
						<button
							key={id}
							onClick={() => setTab(id)}
							className="px-3 py-2 text-sm font-medium rounded-t-md transition-colors"
							style={{
								color: tab === id ? theme.colors.textMain : theme.colors.textDim,
								borderBottom: `2px solid ${tab === id ? theme.colors.accent : 'transparent'}`,
							}}
						>
							{label}
						</button>
					))}
				</div>

				{/* Body */}
				<div className="flex-1 overflow-y-auto scrollbar-thin">
					{tab === 'memory' && <MemoryView theme={theme} />}
					{tab === 'decisions' && (
						<DecisionsView
							theme={theme}
							decisions={filteredDecisions}
							filter={filter}
							onFilterChange={setFilter}
							loading={loading}
						/>
					)}
					{tab === 'rules' && (
						<RulesView
							theme={theme}
							rules={sortedRules}
							loading={loading}
							malformed={rulesMalformed}
							onAdd={() => setCreating(true)}
							onEdit={setEditing}
							onToggle={handleToggleRule}
							onDelete={handleDeleteRule}
						/>
					)}
					{tab === 'suggestions' && (
						<>
							{!isWebDesktop() && ownerState !== 'loading' && (
								<div className="px-5 py-3 text-sm" style={{ color: theme.colors.textMain }}>
									{ownerState === 'confirmed'
										? 'Desktop owner confirmed.'
										: ownerState === 'restricted'
											? 'Desktop owner setup is restricted.'
											: 'Explicit decisions in this desktop can be used as owner learning evidence.'}
								</div>
							)}
							<SuggestionsView
								theme={theme}
								suggestions={suggestions}
								loading={loading}
								rules={rules}
								onReview={handleReviewSuggestion}
								onClose={onClose}
								onApplyProfile={handleApplyProfile}
							/>
						</>
					)}
				</div>

				{/* Footer: how the autonomous runtime is started. Pianola watches and
				    answers agents from the CLI watcher; this dashboard configures the
				    rules it uses and shows what it did. */}
				<div
					className="shrink-0 px-5 py-2.5 border-t text-xs-plus select-text"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					Pianola watches an agent and acts on these rules when you run{' '}
					<code
						className="px-1 rounded"
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
					>
						maestro pianola watch &lt;tab-id&gt;
					</code>
					. Every decision it makes, here or from the CLI, is recorded above.
				</div>
			</Modal>

			{/* Rule editor (create or edit) */}
			{(creating || editing) && (
				<RuleEditor
					key={editing?.id ?? 'new'}
					theme={theme}
					rule={editing}
					onCancel={() => {
						setEditing(null);
						setCreating(false);
					}}
					onSave={handleSaveRule}
				/>
			)}
		</>
	);
}
