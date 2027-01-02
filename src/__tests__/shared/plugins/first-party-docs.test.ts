import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_PLUGIN_DEFINITIONS } from '../../../shared/plugins/first-party';

const documented = FIRST_PARTY_PLUGIN_DEFINITIONS.flatMap(({ name, usage }) =>
	usage?.docsSlug ? [[name, usage.docsSlug]] : []
);

describe('first-party plugin documentation links', () => {
	it.each(documented)('%s links to a page that exists (%s)', (_name, slug) => {
		const [page] = slug.split('#');
		expect(existsSync(resolve(process.cwd(), 'docs', `${page}.md`))).toBe(true);
	});

	it('links ACP Agents to its user page', () => {
		expect(documented).toContainEqual(['ACP Agents', 'acp-agents']);
	});
});
