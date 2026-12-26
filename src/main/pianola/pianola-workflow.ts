/** Whether a GitHub workflow can start for one push and the pull request that follows it. PURE. */

import { isRecord } from '../../shared/typeGuards';

/** Events that neither a push nor an open pull request sets off. Any other name might. */
const UNRELATED = new Set([
	'branch_protection_rule',
	'delete',
	'discussion',
	'discussion_comment',
	'fork',
	'gollum',
	'issue_comment',
	'issues',
	'label',
	'merge_group',
	'milestone',
	'public',
	'pull_request_review',
	'pull_request_review_comment',
	'registry_package',
	'release',
	'repository_dispatch',
	'schedule',
	'watch',
	'workflow_call',
	'workflow_dispatch',
]);

/** `**` is anything, `*` anything within one part. Null when only GitHub could tell. */
function patternOf(glob: string): RegExp | null {
	if (/[?+[\]\\${}]/.test(glob)) return null;
	const source = glob
		.split(/(\*+)/)
		.map((part) =>
			part.startsWith('**') ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.^|()]/g, '\\$&')
		)
		.join('');
	return new RegExp(`^${source}$`);
}

/** A filter as a list of texts, or null when it holds anything else. */
function listOf(value: unknown): string[] | null {
	const list = Array.isArray(value) ? value : [value];
	return list.length > 0 && list.every((entry) => typeof entry === 'string') ? list : null;
}

/** Whether `branches` and `branches-ignore` let a branch through. In doubt they do. */
function letsThrough(filters: Record<string, unknown>, branch: string): boolean {
	const { branches, 'branches-ignore': ignored } = filters;
	if (ignored !== undefined) {
		const list = listOf(ignored);
		return branches !== undefined || !list || !list.some((glob) => patternOf(glob)?.test(branch));
	}
	const list = listOf(branches);
	if (!list) return true;
	// The last pattern that matches decides, and `!` takes a match back.
	let through = false;
	for (const entry of list) {
		const not = entry.startsWith('!');
		const pattern = patternOf(not ? entry.slice(1) : entry);
		if (not ? pattern?.test(branch) : !pattern || pattern.test(branch)) through = !not;
	}
	return through;
}

/**
 * Whether a workflow can start when `branch` is pushed and its pull request into `base` is
 * opened. `paths` are not compared, so they never keep one from starting here.
 */
export function canStart(
	workflow: Record<string, unknown>,
	{ branch, base }: { branch: string; base: string }
): boolean {
	// YAML 1.1 reads the bare word `on` as true.
	const on = workflow.on ?? workflow.true;
	const events: Record<string, unknown> | null = isRecord(on)
		? on
		: Object.fromEntries((listOf(on) ?? []).map((name) => [name, null]));
	const names = Object.keys(events);
	if (names.length === 0) return true;
	return names.some((name) => {
		if (UNRELATED.has(name)) return false;
		const filters = events[name];
		if (!isRecord(filters)) return true;
		if (name === 'push') {
			const { tags, 'tags-ignore': tagsIgnored, branches, 'branches-ignore': ignored } = filters;
			const aboutTags = tags !== undefined || tagsIgnored !== undefined;
			if (branches === undefined && ignored === undefined) return !aboutTags;
			return letsThrough(filters, branch);
		}
		if (name === 'pull_request' || name === 'pull_request_target') {
			const types = filters.types === undefined ? null : listOf(filters.types);
			// Closing it is the person's step, and so is what starts then.
			if (types?.every((type) => type === 'closed')) return false;
			return (
				(filters.branches === undefined && filters['branches-ignore'] === undefined) ||
				letsThrough(filters, base)
			);
		}
		return true;
	});
}
