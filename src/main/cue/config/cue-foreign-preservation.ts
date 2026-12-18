/**
 * Keep another install's Cue subscriptions intact when this install rewrites
 * or deletes a cue.yaml.
 *
 * The pipeline editor and the "Remove Cue configuration" action both treat a
 * cue.yaml as wholly theirs: a save overwrites it with only the subscriptions
 * the editor loaded, and a delete unlinks it and prunes every prompt file. In
 * a repository that is an agent on several machines, that file also holds
 * subscriptions for an agent that exists only elsewhere (see
 * `src/shared/cue/foreign-subscriptions.ts`). These planners fold those
 * foreign subscriptions back in, so every write keeps them and their prompt
 * files, and a root that still has any is never deleted.
 *
 * Pure functions over raw YAML text: the IPC handlers own the filesystem.
 */

import { isDeepStrictEqual } from 'util';
import * as yaml from 'js-yaml';
import {
	collectPromptFileRefs,
	partitionForeignSubscriptions,
} from '../../../shared/cue/foreign-subscriptions';
import { extractLeadingCommentBlock } from '../cue-yaml-write';

type YamlDoc = Record<string, unknown>;

/** Parse a cue.yaml into a mapping, or `null` when it is missing, empty,
 *  not a mapping, or unparseable. */
function parseDoc(raw: string | null): YamlDoc | null {
	if (raw === null) return null;
	try {
		const parsed = yaml.load(raw);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as YamlDoc)
			: null;
	} catch {
		return null;
	}
}

function subscriptionsOf(doc: YamlDoc | null): unknown[] {
	return doc && Array.isArray(doc.subscriptions) ? doc.subscriptions : [];
}

/** Same dump options as the pipeline editor's `recordsToYaml`, so a merged
 *  file reads like one the editor wrote. */
function dumpDoc(doc: YamlDoc): string {
	return yaml.dump(doc, {
		indent: 2,
		lineWidth: 120,
		noRefs: true,
		quotingType: "'",
		forceQuotes: false,
	});
}

/**
 * The text to write when `newContent` replaces `existingRaw`, with every
 * foreign subscription of the existing file carried through.
 *
 * - No foreign subscriptions on disk: `newContent` exactly as given.
 * - The merge is the same document as the file on disk: `existingRaw`, so the
 *   bytes on disk never change and no watcher fires.
 * - Otherwise the new document with the foreign subscriptions appended after
 *   its own, in their original order. A foreign entry the new content already
 *   holds verbatim is not added twice. The file's own `settings` block and
 *   leading comment block are kept, since the other install shares them.
 *
 * An unparseable `newContent` is returned unchanged: the caller's own
 * validation reports it, and a merge cannot be built without a document.
 */
export function mergeForeignSubscriptions(
	existingRaw: string | null,
	newContent: string,
	knownAgentIds: ReadonlySet<string>
): { content: string; foreignCount: number } {
	const existingDoc = parseDoc(existingRaw);
	const foreign = partitionForeignSubscriptions(
		subscriptionsOf(existingDoc),
		knownAgentIds
	).foreign;
	if (foreign.length === 0) return { content: newContent, foreignCount: 0 };

	let newDoc: YamlDoc | null;
	try {
		const parsed = yaml.load(newContent);
		newDoc =
			parsed === undefined || parsed === null
				? {}
				: typeof parsed === 'object' && !Array.isArray(parsed)
					? (parsed as YamlDoc)
					: null;
	} catch {
		newDoc = null;
	}
	if (!newDoc) return { content: newContent, foreignCount: 0 };

	const ownSubs = subscriptionsOf(newDoc);
	const carried = foreign.filter((sub) => !ownSubs.some((own) => isDeepStrictEqual(own, sub)));
	const merged: YamlDoc = { ...newDoc, subscriptions: [...ownSubs, ...carried] };
	// `settings` is one block for the whole file, so the other install runs
	// under it too. Keep the file's own block rather than stamping this
	// install's globals over the other machine's limits.
	if (existingDoc && existingDoc.settings !== undefined) {
		merged.settings = existingDoc.settings;
	}

	if (existingRaw !== null && existingDoc && isDeepStrictEqual(merged, existingDoc)) {
		return { content: existingRaw, foreignCount: foreign.length };
	}
	const header =
		extractLeadingCommentBlock(newContent) || extractLeadingCommentBlock(existingRaw ?? '');
	return { content: header + dumpDoc(merged), foreignCount: foreign.length };
}

/**
 * What deleting a cue.yaml means once foreign subscriptions are accounted for.
 *
 * - `delete`: nothing foreign in the file (or no file); unlink it and prune
 *   every prompt, as before.
 * - `keep`: the file holds foreign subscriptions and nothing of this
 *   install's; leave the file and every prompt file exactly as they are.
 * - `rewrite`: the file mixes both; write `content` (this install's
 *   subscriptions removed, everything else kept) and prune prompts down to
 *   `keepPromptFiles`, the files the foreign subscriptions reference.
 */
export type ForeignAwareDeletePlan =
	| { action: 'delete' }
	| { action: 'keep'; foreignCount: number }
	| { action: 'rewrite'; content: string; keepPromptFiles: Set<string>; foreignCount: number };

export function planForeignAwareDelete(
	existingRaw: string | null,
	knownAgentIds: ReadonlySet<string>
): ForeignAwareDeletePlan {
	const doc = parseDoc(existingRaw);
	const { local, foreign } = partitionForeignSubscriptions(subscriptionsOf(doc), knownAgentIds);
	if (!doc || existingRaw === null || foreign.length === 0) return { action: 'delete' };
	if (local.length === 0) return { action: 'keep', foreignCount: foreign.length };
	return {
		action: 'rewrite',
		content: extractLeadingCommentBlock(existingRaw) + dumpDoc({ ...doc, subscriptions: foreign }),
		keepPromptFiles: collectPromptFileRefs(foreign),
		foreignCount: foreign.length,
	};
}
