import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	buildCrewPlaybookDiscoveryAddendum,
	buildCrewPlaybookGenerationAddendum,
} from '../../../shared/crew/crewPlaybookPrompt';

describe('crewPlaybookPrompt', () => {
	it('has zero Electron, Node, or React imports and zero em/en-dashes', () => {
		const sourcePath = path.resolve(__dirname, '../../../shared/crew/crewPlaybookPrompt.ts');
		const source = fs.readFileSync(sourcePath, 'utf-8');

		expect(source).not.toMatch(/\bfrom\s+['"](?:electron|node:|fs|path|react)/i);
		expect(source).not.toMatch(/[\u2013\u2014]/);
	});

	describe('buildCrewPlaybookDiscoveryAddendum', () => {
		it('guides discovery for Crew-compatible playbooks without breaking JSON format', () => {
			const addendum = buildCrewPlaybookDiscoveryAddendum();

			expect(addendum).toContain('Crew-compatible Auto Run Playbook');
			expect(addendum).toContain('planning');
			expect(addendum).toContain('decomposition');
			expect(addendum).toContain('adversarial verification');
			expect(addendum).toContain('JSON');
			expect(addendum).not.toMatch(/[\u2013\u2014]/);
		});
	});

	describe('buildCrewPlaybookGenerationAddendum', () => {
		it('enforces Maestro Auto Run checkbox rules and bans human-only checkboxes', () => {
			const addendum = buildCrewPlaybookGenerationAddendum();

			expect(addendum).toContain('- [ ]');
			expect(addendum).toContain('ask user');
			expect(addendum).toContain('visually verify');
			expect(addendum).toContain('Manual Follow-Up');
			expect(addendum).not.toMatch(/[\u2013\u2014]/);
		});

		it('structures Phase 01 planning, implementation waves, and adversarial verification', () => {
			const addendum = buildCrewPlaybookGenerationAddendum();

			// Phase 01 planning & CrewFlashMob slicing
			expect(addendum).toContain('Phase 01');
			expect(addendum).toContain('RainMaker');
			expect(addendum).toContain('PropellerHead');
			expect(addendum).toContain('Hipster');
			expect(addendum).toContain('.crew/flashmob/<slug>/plan.json');
			expect(addendum).toContain('.crew/flashmob/<slug>/board.md');
			expect(addendum).toContain('recommendedMaxTurns');

			// Implementation wave lanes & v0.8.10 guardrail
			expect(addendum).toContain('NeckBeard');
			expect(addendum).toContain('InfraSmith');
			expect(addendum).toContain('CipherPunk');
			expect(addendum).toContain('StoryTeller');
			expect(addendum).toContain('CrewFlashMob v0.8.10');
			expect(addendum).toContain('NEVER modify application source code');

			// Verification & board audit
			expect(addendum).toContain('EdgeLord');
			expect(addendum).toContain('TinFoil');
			expect(addendum).toContain('MeasureUp');
			expect(addendum).toContain('UserChamp');
			expect(addendum).toContain('crew-flashmob board audit');

			// CLI + skill compatibility
			expect(addendum).toContain('~/.claude/skills');
			expect(addendum).toContain('~/.gemini/config/plugins');

			// CodeRabbit I19: Exact board.md header and numbered closed HTML post markers
			expect(addendum).toContain('<!-- crew-board:v1 flashmob=<slug> -->');
			expect(addendum).toContain('<!-- post N from=<handle> to=<target> -->');
			expect(addendum).toContain('<!-- /post -->');
			expect(addendum).toContain('Roster: @<handle> <role>');
		});
	});
});
