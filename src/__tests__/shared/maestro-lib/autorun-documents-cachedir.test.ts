import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listAutoRunDocuments } from '../../../shared/maestro-lib/autorun/documents';

describe('listAutoRunDocuments scope', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-autorun-docs-'));
	const write = (rel: string, body = '- [ ] task\n') => {
		const full = path.join(root, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, body);
	};
	write('plan.md');
	write('Working/REPORT.md');
	write(
		'Working/run/cargo-home/registry/CACHEDIR.TAG',
		'Signature: 8a477f597d28d172789f06886806bc55\n'
	);
	write('Working/run/cargo-home/registry/src/serde/README.md');
	write('app/node_modules/pkg/README.md');
	write('CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55\n');
	afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

	it('skips tagged cache folders and dependency trees, but never the root', () => {
		const listing = listAutoRunDocuments(root);
		expect(listing.status).toBe('ok');
		if (listing.status !== 'ok') return;
		expect(listing.documents.map((d) => d.name).sort()).toEqual(['Working/REPORT', 'plan']);
	});
});
