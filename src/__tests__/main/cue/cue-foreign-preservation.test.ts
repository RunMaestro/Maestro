import { describe, it, expect } from 'vitest';
import * as yaml from 'js-yaml';
import {
	mergeForeignSubscriptions,
	planForeignAwareDelete,
} from '../../../main/cue/config/cue-foreign-preservation';

const known = new Set(['local']);

const FOREIGN_FILE = `# Runs on the other Mac.
subscriptions:
  - name: "Theirs"
    event: time.heartbeat
    agent_id: other-mac
    interval_minutes: 60
    prompt_file: .maestro/prompts/theirs.md
settings:
  max_concurrent: 2
`;

const MIXED_FILE = `subscriptions:
  - name: Theirs
    event: time.heartbeat
    agent_id: other-mac
    interval_minutes: 60
    prompt_file: .maestro/prompts/theirs.md
  - name: Mine
    event: app.startup
    agent_id: local
    prompt_file: .maestro/prompts/mine.md
settings:
  max_concurrent: 2
`;

const THEIRS = {
	name: 'Theirs',
	event: 'time.heartbeat',
	agent_id: 'other-mac',
	interval_minutes: 60,
	prompt_file: '.maestro/prompts/theirs.md',
};

function parse(text: string) {
	return yaml.load(text) as { subscriptions: unknown[]; settings?: Record<string, unknown> };
}

describe('mergeForeignSubscriptions', () => {
	it('returns the new content unchanged when nothing on disk is foreign', () => {
		const next = 'subscriptions:\n  - name: Mine\n    agent_id: local\n';
		expect(mergeForeignSubscriptions(null, next, known)).toEqual({
			content: next,
			foreignCount: 0,
		});
		expect(
			mergeForeignSubscriptions('subscriptions:\n  - name: Old\n    agent_id: local\n', next, known)
		).toEqual({ content: next, foreignCount: 0 });
	});

	it('appends the foreign subscriptions and keeps the file settings and header', () => {
		const next = yaml.dump({
			subscriptions: [{ name: 'Mine', event: 'app.startup', agent_id: 'local' }],
			settings: { max_concurrent: 1, timeout_minutes: 30 },
		});

		const { content, foreignCount } = mergeForeignSubscriptions(FOREIGN_FILE, next, known);

		expect(foreignCount).toBe(1);
		expect(content.startsWith('# Runs on the other Mac.\n')).toBe(true);
		const doc = parse(content);
		expect(doc.subscriptions).toEqual([
			{ name: 'Mine', event: 'app.startup', agent_id: 'local' },
			THEIRS,
		]);
		expect(doc.settings).toEqual({ max_concurrent: 2 });
	});

	it('returns the on-disk bytes when the merge is the same document', () => {
		// The editor has nothing at this root and re-emits only the settings.
		const next = yaml.dump({ subscriptions: [], settings: { max_concurrent: 9 } });
		expect(mergeForeignSubscriptions(FOREIGN_FILE, next, known).content).toBe(FOREIGN_FILE);
	});

	it('does not duplicate a foreign entry the new content already holds', () => {
		const next = yaml.dump({ subscriptions: [THEIRS] });
		const doc = parse(mergeForeignSubscriptions(FOREIGN_FILE, next, known).content);
		expect(doc.subscriptions).toEqual([THEIRS]);
	});

	it('leaves unparseable new content to the caller validation', () => {
		const broken = 'subscriptions: [unclosed';
		expect(mergeForeignSubscriptions(FOREIGN_FILE, broken, known).content).toBe(broken);
	});
});

describe('planForeignAwareDelete', () => {
	it('deletes as before when nothing is foreign or there is no file', () => {
		expect(planForeignAwareDelete(null, known)).toEqual({ action: 'delete' });
		expect(
			planForeignAwareDelete('subscriptions:\n  - name: Mine\n    agent_id: local\n', known)
		).toEqual({ action: 'delete' });
	});

	it('keeps a foreign-only file untouched', () => {
		expect(planForeignAwareDelete(FOREIGN_FILE, known)).toEqual({
			action: 'keep',
			foreignCount: 1,
		});
	});

	it('rewrites a mixed file down to its foreign subscriptions and keeps their prompts', () => {
		const plan = planForeignAwareDelete(MIXED_FILE, known);
		if (plan.action !== 'rewrite') throw new Error(`expected rewrite, got ${plan.action}`);
		const doc = parse(plan.content);
		expect(doc.subscriptions).toEqual([THEIRS]);
		expect(doc.settings).toEqual({ max_concurrent: 2 });
		expect([...plan.keepPromptFiles]).toEqual(['.maestro/prompts/theirs.md']);
		expect(plan.foreignCount).toBe(1);
	});
});
