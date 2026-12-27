/**
 * Rules in plain words, and what a rule would do with questions that already
 * happened. The preview runs the real policy engine over the recorded ones, so
 * what it says is what the watcher does.
 */

import { canonicalJson } from '../../../shared/canonicalJson';
import { formatRelativeTime } from '../../../shared/formatters';
import { explainDecision } from '../../../shared/pianola/decision-explain';
import { decide, ruleAppliesToScope } from '../../../shared/pianola/pianola-policy';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type {
	PianolaClassification,
	PianolaDecision,
	PianolaRule,
} from '../../../shared/pianola/types';
import type { Group, Session } from '../../types';
import { generateId } from '../../utils/ids';

/** Names a rule needs to be readable: agents, groups and chats by id. */
export interface RuleNames {
	agent: (id: string) => string | undefined;
	group: (id: string) => string | undefined;
	chat: (id: string) => string | undefined;
}

export function ruleNames(sessions: readonly Session[], groups: readonly Group[]): RuleNames {
	const chat = (id: string): string | undefined => {
		for (const session of sessions) {
			const tab = session.aiTabs?.find((entry) => entry.id === id);
			if (tab) return tab.name ? `${session.name}, ${tab.name}` : session.name;
		}
		return undefined;
	};
	return {
		agent: (id) => sessions.find((session) => session.id === id)?.name,
		group: (id) => groups.find((group) => group.id === id)?.name,
		chat,
	};
}

/** Where a rule applies: "any watched agent", "Checkout API", "the Shop group". */
export function ruleWhere(rule: PianolaRule, names: RuleNames): string {
	const id = rule.scopeId ?? '';
	switch (rule.scope) {
		case 'global':
			return 'any watched agent';
		case 'agent':
			return names.agent(id) ?? 'an agent that no longer exists';
		case 'group':
			return names.group(id) ? `the ${names.group(id)} group` : 'a group that no longer exists';
		case 'project':
			return id
				? `the ${id.split(/[\\/]/).filter(Boolean).pop() ?? id} project`
				: 'a project that is not set';
		case 'tab':
			return names.chat(id) ? `the chat ${names.chat(id)}` : 'a chat that no longer exists';
	}
}

const list = (items: readonly string[]): string =>
	items.length < 2
		? (items[0] ?? '')
		: `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

/** What a question has to look like for the rule to fit. */
export function ruleWhen(rule: PianolaRule): string {
	const { match } = rule;
	const kind =
		match.kinds?.length === 1
			? match.kinds[0] === 'question'
				? 'asks a question'
				: 'needs a choice or permission'
			: 'asks something';
	const risk = match.maxRisk === 'low' ? ', at low risk' : '';
	if (match.exactQuestion) return `${kind} worded exactly "${oneLine(match.exactQuestion)}"${risk}`;
	if (match.topicIncludes?.length)
		return `${kind} that contains ${list(match.topicIncludes.map((words) => `"${words}"`))}${risk}`;
	return `${kind}${risk}`;
}

const oneLine = (text: string): string => {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
};

/** The action half: `answer "yes"`, "bring it to you", "do nothing, ...". */
export function ruleThen(rule: PianolaRule): string {
	if (rule.action === 'auto_answer')
		return rule.answer?.trim()
			? `answer "${oneLine(rule.answer)}"`
			: 'answer with the reply you write';
	return rule.action === 'escalate' ? 'bring it to you' : 'do nothing, so the agent keeps waiting';
}

/** Short name for a rule, used wherever a decision points back at it. */
export function ruleTitle(rule: PianolaRule): string {
	const described = rule.description?.trim();
	if (described && !rule.id.startsWith('suggested:')) return described;
	const { match } = rule;
	const subject = match.exactQuestion ?? match.topicIncludes?.[0];
	if (subject) return oneLine(subject);
	return `When an agent ${ruleWhen(rule)}, ${ruleThen(rule)}`;
}

/** The limits that hold for every rule, plus the ones this rule sets. */
export function ruleWillNot(rule: PianolaRule): string[] {
	if (rule.action !== 'auto_answer')
		return rule.action === 'ignore' ? ['High-risk questions, whatever they say.'] : [];
	return [
		'High-risk questions, like deploying, pushing or deleting data.',
		...(rule.match.maxRisk === 'low'
			? ['Medium-risk questions, like installing packages or changing config.']
			: []),
		...(rule.match.kinds?.length === 1 && rule.match.kinds[0] === 'question'
			? ['Choices, permission prompts and plan reviews.']
			: []),
		...(rule.match.groupId !== undefined ? ['This agent once it moves to another group.'] : []),
		'Anything Pianola is not sure is a question.',
	];
}

export interface RulePreviewRow {
	record: PianolaDecisionRecord;
	/** How many recorded asks share this exact topic. */
	count: number;
	verdict: 'answers' | 'ignores' | 'yours' | 'other-rule';
	/** Why it is not handled by this rule, when it is not. */
	note?: string;
}

/**
 * Replay recorded asks against `rule` placed among the other rules. Only asks
 * the rule's own wording reaches are listed; the rest are not about this rule.
 */
export function previewRule(
	rule: PianolaRule,
	others: readonly PianolaRule[],
	decisions: readonly PianolaDecisionRecord[],
	groupOf: (agentId: string) => string | null | undefined
): RulePreviewRow[] {
	const rules = [...others.filter((entry) => entry.id !== rule.id), { ...rule, enabled: true }];
	const rows = new Map<string, RulePreviewRow>();
	for (let i = decisions.length - 1; i >= 0; i -= 1) {
		const record = decisions[i];
		const { classification } = record;
		if (classification.kind === 'none' || !classification.topic) continue;
		const context = {
			agentId: record.agentId,
			tabId: record.tabId,
			projectPath: record.projectPath,
			groupId: groupOf(record.agentId) ?? null,
		};
		if (!ruleAppliesToScope(rule, context) || !wordingReaches(rule, record)) continue;
		const key = `${classification.topic}\n${classification.risk}\n${classification.kind}`;
		const seen = rows.get(key);
		if (seen) seen.count += 1;
		else
			rows.set(key, {
				record,
				count: 1,
				...judge(rule, classification, decide(classification, rules, context)),
			});
	}
	return [...rows.values()];
}

/** What the real decision means for this one rule. */
function judge(
	rule: PianolaRule,
	classification: PianolaClassification,
	decision: PianolaDecision
): Pick<RulePreviewRow, 'verdict' | 'note'> {
	if (classification.risk === 'high') return { verdict: 'yours', note: 'High risk' };
	if (decision.matchedRuleId === null)
		return {
			verdict: 'yours',
			note:
				classification.risk === 'medium' && rule.match.maxRisk === 'low'
					? 'Medium risk'
					: 'Not the kind of question this rule covers',
		};
	if (decision.matchedRuleId !== rule.id)
		return { verdict: 'other-rule', note: 'A rule above handles it' };
	if (decision.action === 'auto_answer') return { verdict: 'answers' };
	if (decision.action === 'ignore') return { verdict: 'ignores' };
	return {
		verdict: 'yours',
		note:
			rule.action === 'auto_answer' && classification.confidence === 'low'
				? 'Pianola is not sure it is a question'
				: undefined,
	};
}

/** Whether the rule's words alone reach a recorded ask, ignoring its limits. */
function wordingReaches(rule: PianolaRule, record: PianolaDecisionRecord): boolean {
	const { exactQuestion, topicIncludes } = rule.match;
	const { topic, questionText } = record.classification;
	if (exactQuestion !== undefined) return questionText === exactQuestion;
	if (!topicIncludes?.length) return true;
	const lower = topic.toLowerCase();
	return topicIncludes.some((words) => lower.includes(words.toLowerCase()));
}

/** A new rule, last in line and with nothing decided for the user yet. */
export function newRule(rules: readonly PianolaRule[]): PianolaRule {
	const now = Date.now();
	return {
		id: generateId(),
		enabled: true,
		scope: 'global',
		match: { maxRisk: 'low', topicIncludes: [] },
		action: 'auto_answer',
		answer: '',
		priority: Math.max(100, ...rules.map((rule) => rule.priority + 10)),
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * A rule drafted from an ask that really happened: the same wording, the same
 * agent, no more risk than that ask had. The user widens it, never the draft.
 */
export function ruleFromAsk(
	record: PianolaDecisionRecord,
	answer: string,
	rules: readonly PianolaRule[]
): PianolaRule {
	const { topic, risk } = record.classification;
	return {
		...newRule(rules),
		scope: 'agent',
		scopeId: record.agentId,
		match: {
			maxRisk: risk === 'low' ? 'low' : 'medium',
			// The classifier cuts long topics and marks the cut; the marker is not wording.
			topicIncludes: [topic.replace(/\.\.\.$/, '')],
		},
		answer,
	};
}

export interface RuleUsage {
	answered: number;
	undelivered: number;
	/** Sent on to the user, also when the rule fits but may not answer. */
	brought: number;
	ignored: number;
	/** Epoch ms of the newest one. */
	last: number;
}

/** What each rule really did, by rule id. A reply that never arrived is not an answer. */
export function ruleUsage(
	decisions: readonly PianolaDecisionRecord[]
): ReadonlyMap<string, RuleUsage> {
	const byRule = new Map<string, RuleUsage>();
	for (const record of decisions) {
		const { matchedRuleId } = record.decision;
		if (!matchedRuleId || record.dryRun) continue;
		const usage = byRule.get(matchedRuleId) ?? {
			answered: 0,
			undelivered: 0,
			brought: 0,
			ignored: 0,
			last: 0,
		};
		byRule.set(matchedRuleId, usage);
		const { outcome } = explainDecision(record);
		// Still on its way, or nobody knows: neither an answer nor a failure yet.
		if (outcome === 'answered-by-rule') usage.answered += 1;
		else if (outcome === 'failed' || outcome === 'unconfirmed') usage.undelivered += 1;
		else if (outcome === 'ignored') usage.ignored += 1;
		else usage.brought += 1;
		usage.last = Math.max(usage.last, Date.parse(record.timestamp));
	}
	return byRule;
}

/** "Answered 2 times, 1 not delivered, last 8h ago". */
export function describeUsage(usage: RuleUsage | undefined): string {
	if (!usage) return 'Not used yet';
	const times = (n: number): string => `${n} ${n === 1 ? 'time' : 'times'}`;
	const parts = [
		usage.answered > 0 ? `answered ${times(usage.answered)}` : '',
		usage.undelivered > 0 ? `${usage.undelivered} not delivered` : '',
		usage.brought > 0 ? `brought ${usage.brought} to you` : '',
		usage.ignored > 0 ? `did nothing ${times(usage.ignored)}` : '',
		`last ${formatRelativeTime(usage.last)}`,
	].filter(Boolean);
	const text = parts.join(', ');
	return text[0].toUpperCase() + text.slice(1);
}

export interface RuleChange {
	kind: 'added' | 'removed' | 'changed';
	rule: PianolaRule;
	/** The rule as it was, for `changed`. */
	before?: PianolaRule;
}

/** What is different between two rule sets. Order alone counts as a change of the moved rule. */
export function ruleChanges(
	before: readonly PianolaRule[],
	after: readonly PianolaRule[]
): RuleChange[] {
	const old = new Map(before.map((rule) => [rule.id, rule]));
	const ids = new Set(after.map((rule) => rule.id));
	const policy = ({ updatedAt: _touched, ...rest }: PianolaRule): string => canonicalJson(rest);
	return [
		...after.flatMap((rule): RuleChange[] => {
			const was = old.get(rule.id);
			if (!was) return [{ kind: 'added', rule }];
			return policy(was) === policy(rule) ? [] : [{ kind: 'changed', rule, before: was }];
		}),
		...before
			.filter((rule) => !ids.has(rule.id))
			.map((rule): RuleChange => ({ kind: 'removed', rule })),
	];
}

export interface RepeatedAsk {
	record: PianolaDecisionRecord;
	count: number;
	/** The reply the user gave most recently, when they gave one here. */
	lastAnswer?: string;
}

/** Asks the user keeps getting that a rule could take over, most frequent first. */
export function repeatedAsks(
	decisions: readonly PianolaDecisionRecord[],
	rules: readonly PianolaRule[],
	groupOf: (agentId: string) => string | null | undefined
): RepeatedAsk[] {
	const byTopic = new Map<string, RepeatedAsk>();
	for (const record of decisions) {
		const { classification, decision } = record;
		if (record.dryRun || classification.kind === 'none' || !classification.topic) continue;
		if (classification.risk === 'high' || classification.confidence === 'low') continue;
		if (decision.reason.startsWith('program-loop:')) continue;
		const byHuman = record.lifecycle?.source.kind === 'human';
		if (decision.action !== 'escalate' && !byHuman) continue;
		const key = classification.topic.toLowerCase();
		const entry = byTopic.get(key) ?? { record, count: 0 };
		entry.record = record;
		entry.count += 1;
		if (byHuman && decision.action === 'auto_answer') entry.lastAnswer = decision.answer;
		byTopic.set(key, entry);
	}
	return [...byTopic.values()]
		.filter(
			({ record, count }) =>
				count > 1 &&
				decide(record.classification, rules, {
					agentId: record.agentId,
					tabId: record.tabId,
					projectPath: record.projectPath,
					groupId: groupOf(record.agentId) ?? null,
				}).matchedRuleId === null
		)
		.sort((a, b) => b.count - a.count);
}
