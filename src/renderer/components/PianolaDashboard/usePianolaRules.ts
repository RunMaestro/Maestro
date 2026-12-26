/**
 * Rules and learning suggestions: load, and change one thing at a time.
 *
 * Every change re-reads the file first and applies itself to what is there now.
 * Saving the list this window loaded earlier would erase a rule added meanwhile
 * from the CLI or another window.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
	PianolaSuggestionReview,
	PianolaSuggestionsFile,
} from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import { notifyToast } from '../../stores/notificationStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { describeFailure } from './failure';
import { captureException } from '../../utils/sentry';

export interface PianolaRulesState {
	loaded: boolean;
	/** Why rules or suggestions could not be read, when they could not. */
	error: string | null;
	/** In the order the policy engine tries them. */
	rules: PianolaRule[];
	/** The file exists but cannot be parsed; it is never written over. */
	malformed: boolean;
	suggestions: PianolaSuggestionsFile | null;
	/** Add a rule, or replace the one with the same id. */
	saveRule: (rule: PianolaRule) => Promise<boolean>;
	setRuleEnabled: (id: string, enabled: boolean) => Promise<boolean>;
	deleteRule: (id: string) => Promise<boolean>;
	/** Swap a rule with its neighbor: -1 tries it earlier, 1 later. */
	moveRule: (id: string, by: -1 | 1) => Promise<boolean>;
	reviewSuggestion: (review: PianolaSuggestionReview) => Promise<boolean>;
	applyProfile: (text: string) => Promise<boolean>;
	refresh: () => Promise<void>;
}

/** The policy engine's order: lower priority first, older first within a tie. */
export function inRuleOrder(rules: readonly PianolaRule[]): PianolaRule[] {
	return [...rules].sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
}

/** Reorder by one place, rewriting only the priorities that have to change. */
export function moveInOrder(rules: readonly PianolaRule[], id: string, by: -1 | 1): PianolaRule[] {
	const ordered = inRuleOrder(rules);
	const from = ordered.findIndex((rule) => rule.id === id);
	const to = from + by;
	if (from < 0 || to < 0 || to >= ordered.length) return ordered;
	[ordered[from], ordered[to]] = [ordered[to], ordered[from]];
	let previous = -Infinity;
	return ordered.map((rule) => {
		const priority = rule.priority > previous ? rule.priority : previous + 1;
		previous = priority;
		return priority === rule.priority ? rule : { ...rule, priority, updatedAt: Date.now() };
	});
}

export function usePianolaRules(): PianolaRulesState {
	const [loaded, setLoaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [rules, setRules] = useState<PianolaRule[]>([]);
	const [malformed, setMalformed] = useState(false);
	const [suggestions, setSuggestions] = useState<PianolaSuggestionsFile | null>(null);
	const mounted = useRef(true);

	const refresh = useCallback(async () => {
		// Suggestions also read the decision log, whose trouble must not hide the rules.
		const [file, staged] = await Promise.allSettled([
			window.maestro.pianola.getRules(),
			window.maestro.pianola.getSuggestions(),
		]);
		if (!mounted.current) return;
		if (file.status === 'fulfilled') {
			setRules(inRuleOrder(file.value.rules));
			setMalformed(file.value.malformed);
		}
		if (staged.status === 'fulfilled') setSuggestions(staged.value);
		const failed = [file, staged].find((result) => result.status === 'rejected');
		setError(failed ? ipcErrorMessage(failed.reason) : null);
		setLoaded(true);
	}, []);

	useEffect(() => {
		mounted.current = true;
		void refresh();
		return () => {
			mounted.current = false;
		};
	}, [refresh]);

	const attempt = useCallback(
		async (action: () => Promise<void>, failure: string): Promise<boolean> => {
			try {
				await action();
				return true;
			} catch (cause) {
				const message = ipcErrorMessage(cause);
				notifyToast({
					color: 'red',
					title: failure,
					message: describeFailure('Nothing was changed', message).message,
				});
				if (!message.includes('PianolaDisabled'))
					void captureException(cause, { tags: { feature: 'pianola' } });
				await refresh();
				return false;
			}
		},
		[refresh]
	);

	const change = useCallback(
		(update: (current: PianolaRule[]) => PianolaRule[]) =>
			attempt(async () => {
				const file = await window.maestro.pianola.getRules();
				if (file.malformed) throw new Error('The rules file cannot be read.');
				setRules(inRuleOrder(await window.maestro.pianola.saveRules(update(file.rules))));
				setMalformed(false);
			}, 'Rule not saved'),
		[attempt]
	);

	return {
		loaded,
		error,
		rules,
		malformed,
		suggestions,
		saveRule: (rule) =>
			change((current) =>
				current.some((entry) => entry.id === rule.id)
					? current.map((entry) => (entry.id === rule.id ? rule : entry))
					: [...current, rule]
			),
		setRuleEnabled: (id, enabled) =>
			change((current) =>
				current.map((rule) => (rule.id === id ? { ...rule, enabled, updatedAt: Date.now() } : rule))
			),
		deleteRule: (id) => change((current) => current.filter((rule) => rule.id !== id)),
		moveRule: (id, by) => change((current) => moveInOrder(current, id, by)),
		reviewSuggestion: (review) =>
			attempt(async () => {
				const result = await window.maestro.pianola.reviewSuggestion(review);
				setRules(inRuleOrder(result.rules));
				setSuggestions(result.suggestions);
			}, 'Suggestion not saved'),
		applyProfile: (text) =>
			attempt(async () => {
				await window.maestro.pianola.applySuggestion({ profile: { text } });
				setSuggestions((current) => (current ? { ...current, previousProfile: text } : current));
			}, 'Profile not saved'),
		refresh,
	};
}
