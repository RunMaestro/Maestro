/**
 * Rules in plain words, and what a rule would do with asks that already
 * happened. The preview runs the real policy engine over the recorded asks, so
 * what it says is what the watcher does.
 */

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

/** What an ask has to look like for the rule to fit. */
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

/** The action half: `answer "yes"`, "bring it to you", "ignore it". */
export function ruleThen(rule: PianolaRule): string {
	if (rule.action === 'auto_answer') return `answer "${oneLine(rule.answer ?? '')}"`;
	return rule.action === 'escalate' ? 'bring it to you' : 'ignore it';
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
		return rule.action === 'ignore' ? ['High-risk asks. Those still come to you.'] : [];
	return [
		'High-risk asks, like deploying, pushing or deleting data.',
		...(rule.match.maxRisk === 'low'
			? ['Medium-risk asks, like installing packages or changing config.']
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
					: 'Not the kind of ask this rule covers',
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
