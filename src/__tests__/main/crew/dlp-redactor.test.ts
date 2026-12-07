import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
	CREW_REDACTION_VERIFIED_STAMP,
	getSanitizedProjectCodename,
	redactCrewPayload,
	redactCrewText,
	SANITIZED_PROJECT_CODENAMES,
} from '../../../main/crew/dlp-redactor';
import { hasForbiddenCrewDtoKeys } from '../../../shared/crew/types';

describe('Crew DLP redactor', () => {
	it('has zero electron imports (Electron-free invariant)', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/dlp-redactor.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/from\s+['"]electron['"]/);
		expect(src).not.toMatch(/require\(['"]electron['"]\)/);
	});

	it('scrubs cloud/API secrets, Bearer tokens, and PEM blocks', () => {
		const fakeStripeKey = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
		const samples = [
			'aws AKIAIOSFODNN7EXAMPLE',
			'github ghp_abcdefghijklmnopqrstuvwxyz123456',
			'oauth gho_abcdefghijklmnopqrstuvwxyz123456',
			'anthropic sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
			'openai sk-proj-abcdefghijklmnopqrstuvwxyz123456',
			`stripe ${fakeStripeKey}`,
			'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456',
			'-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA12345\n-----END RSA PRIVATE KEY-----',
		];

		for (const sample of samples) {
			const res = redactCrewText(sample);
			expect(res.redacted, sample).toBe(true);
			expect(res.text).toContain('[REDACTED_');
			expect(res.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
			expect(res.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz');
			expect(res.text).not.toContain('gho_abcdefghijklmnopqrstuvwxyz');
			expect(res.text).not.toContain('sk-ant-api03-');
			expect(res.text).not.toContain('sk-proj-');
			expect(res.text).not.toContain('sk_live_');
			expect(res.text).not.toContain('MIIEpAIBAAKCAQEA12345');
		}
	});

	it('scrubs Luhn-valid credit-card PANs while leaving non-Luhn numbers intact', () => {
		// Standard Visa test card number (Luhn-valid)
		const card = redactCrewText('Charged card 4111-1111-1111-1111 for build');
		expect(card.redacted).toBe(true);
		expect(card.text).toContain('[REDACTED_CREDIT_CARD]');
		expect(card.text).not.toContain('4111-1111-1111-1111');

		// Non-Luhn 16-digit identifier should not be falsely redacted as a PAN
		const nonLuhn = redactCrewText('Build ID 4111-1111-1111-1112 completed');
		expect(nonLuhn.text).toContain('4111-1111-1111-1112');
	});

	it('scrubs US SSNs, email addresses, and raw macOS/Linux/Windows home paths', () => {
		const raw = [
			'SSN 123-45-6789',
			'Contact alice.smith@example.com',
			'macOS /Users/alice/dev/secret-repo/src/index.ts',
			'Linux /home/bob/projects/app',
			'Windows C:\\Users\\charlie\\Documents\\work\\file.ts',
		].join(' | ');

		const res = redactCrewText(raw);
		expect(res.redacted).toBe(true);
		expect(res.text).toContain('[REDACTED_SSN]');
		expect(res.text).toContain('[REDACTED_EMAIL]');
		expect(res.text).toContain('[REDACTED_PATH]');
		expect(res.text).not.toContain('123-45-6789');
		expect(res.text).not.toContain('alice.smith@example.com');
		expect(res.text).not.toContain('/Users/alice');
		expect(res.text).not.toContain('/home/bob');
		expect(res.text).not.toContain('C:\\Users\\charlie');
	});

	it('maps workspace hashes to deterministic Share Card codenames and emits REDACTION VERIFIED stamp', () => {
		const codeA1 = getSanitizedProjectCodename('ws-hash-alpha');
		const codeA2 = getSanitizedProjectCodename('ws-hash-alpha');
		const codeB = getSanitizedProjectCodename('ws-hash-beta');

		expect(codeA1).toBe(codeA2);
		expect(SANITIZED_PROJECT_CODENAMES).toContain(codeA1);
		expect(SANITIZED_PROJECT_CODENAMES).toContain(codeB);

		const fakeStripeKey = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
		const payload = {
			workspaceHash: 'ws-hash-alpha',
			workspaceLabel: 'TopSecretClientRepo',
			workspace_root_canonical: '/Users/alice/secret/TopSecretClientRepo',
			summary: `Blocked key ${fakeStripeKey} for alice@acme.org`,
			nested: {
				projectName: 'TopSecretClientRepo',
				avatarDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
			},
		};

		const result = redactCrewPayload(payload, { sanitized: true, nowMs: 1700000000000 });
		expect(result.sanitized).toBe(true);
		expect(result.stamp.status).toBe(CREW_REDACTION_VERIFIED_STAMP);
		expect(result.stamp.sanitized).toBe(true);
		expect(result.stamp.verifiedAtMs).toBe(1700000000000);
		expect(hasForbiddenCrewDtoKeys(result.data)).toBe(false);
		expect(result.data.workspaceLabel).toBe(codeA1);
		expect(result.data.nested.projectName).toBe(codeA1);
		expect(result.data.nested.avatarDataUrl).toBe('data:image/png;base64,iVBORw0KGgo=');
		expect(result.data.summary).not.toContain('sk_live_');
		expect(result.data.summary).not.toContain('alice@acme.org');
	});
});
