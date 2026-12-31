#!/usr/bin/env node
/**
 * Merge a pull request the way its base branch wants it: through the merge queue
 * when the branch has one, directly when it does not.
 *
 * Usage:
 *   node scripts/merge-pr.mjs <number> <head commit>
 *
 * GitHub refuses when the PR's head is no longer that commit, so what merges is
 * what was reviewed.
 *
 * `gh pr merge` cannot do this here. On a branch with a queue it asks for
 * auto-merge, which this repository has off, and fails:
 * https://github.com/cli/cli/issues/13398
 *
 * Exit codes: 0 merged or queued (the output says which), 1 refused, 2 misuse.
 */

import { execFileSync } from 'node:child_process';

const MERGE = `mutation($id: ID!, $head: GitObjectID!) {
	mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: MERGE }) {
		clientMutationId
	}
}`;
const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) {
	enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
		clientMutationId
	}
}`;
const LOOKUP = `query($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) { id isMergeQueueEnabled }
	}
}`;

function graphql(query, ...vars) {
	const out = execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`, ...vars], {
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return JSON.parse(out).data;
}

const [number, head] = process.argv.slice(2);
if (!/^\d+$/.test(number ?? '') || !/^[0-9a-f]{40}$/.test(head ?? '')) {
	console.error('Usage: node scripts/merge-pr.mjs <number> <full head commit>');
	process.exit(2);
}

try {
	const repo = ['-F', 'owner={owner}', '-F', 'repo={repo}'];
	const { pullRequest } = graphql(LOOKUP, ...repo, '-F', `number=${number}`).repository;
	const queue = pullRequest.isMergeQueueEnabled;
	graphql(queue ? ENQUEUE : MERGE, '-f', `id=${pullRequest.id}`, '-f', `head=${head}`);
	console.log(queue ? `#${number} is queued` : `#${number} is merged`);
} catch (error) {
	console.error(`#${number} was refused: ${(error.stderr || error.message).trim()}`);
	process.exit(1);
}
