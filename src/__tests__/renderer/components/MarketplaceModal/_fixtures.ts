import type {
	MarketplaceManifest,
	MarketplacePlaybook,
} from '../../../../shared/marketplace-types';
import { createMockTheme } from '../../../helpers/mockTheme';

export const mockTheme = createMockTheme({
	id: 'test-theme',
	name: 'Test',
	colors: {
		info: '#09f',
		textInverse: '#000',
	} as Record<string, string>,
});

export function makePlaybook(overrides: Partial<MarketplacePlaybook> = {}): MarketplacePlaybook {
	return {
		id: 'test-playbook',
		title: 'Test Playbook',
		description: 'A playbook for tests',
		category: 'Development',
		subcategory: 'Quality',
		author: 'Maestro Team',
		authorLink: 'https://example.com/author',
		tags: ['test', 'automation'],
		lastUpdated: '2026-01-01',
		path: 'playbooks/test-playbook',
		documents: [
			{ filename: 'phase-1', resetOnCompletion: false },
			{ filename: 'phase-2', resetOnCompletion: true },
		],
		loopEnabled: true,
		maxLoops: 3,
		prompt: null,
		...overrides,
	};
}

export function makeManifest(playbooks: MarketplacePlaybook[]): MarketplaceManifest {
	return {
		lastUpdated: '2026-01-01',
		playbooks,
	};
}
