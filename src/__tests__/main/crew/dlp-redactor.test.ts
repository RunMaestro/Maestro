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
		const fakeAnthropicKey = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
		const samples = [
			'aws AKIAIOSFODNN7EXAMPLE',
			'github ghp_abcdefghijklmnopqrstuvwxyz123456',
			'oauth gho_abcdefghijklmnopqrstuvwxyz123456',
			`anthropic ${fakeAnthropicKey}`,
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

	it('preserves local paths when redactPaths is false while still scrubbing secrets, PII, regulated markings, and sanitized exports', () => {
		const fakeStripeKey = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
		const fakeGhTok = ['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_');
		const line = [
			[
				"Cloning into '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob'...",
				'Linux /home/bob/.local/bin/crew-flashmob',
				'Win C:\\Users\\charlie\\.local\\bin\\crew-flashmob',
				`token ${fakeGhTok} ${fakeStripeKey}`,
				'SSN 123-45-6789 alice@example.com',
			].join(' | '),
			'CUI//SP-EXPT restricted line',
		].join('\n');

		const preserved = redactCrewText(line, { redactPaths: false });
		expect(preserved.text).toContain(
			"Cloning into '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob'..."
		);
		expect(preserved.text).toContain('/home/bob/.local/bin/crew-flashmob');
		expect(preserved.text).toContain('C:\\Users\\charlie\\.local\\bin\\crew-flashmob');
		expect(preserved.text).not.toContain('[REDACTED_PATH]');
		expect(preserved.text).not.toContain(['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_'));
		expect(preserved.text).not.toContain(fakeStripeKey);
		expect(preserved.text).not.toContain('123-45-6789');
		expect(preserved.text).not.toContain('alice@example.com');
		expect(preserved.text).not.toContain('CUI//SP-EXPT');

		// Payload helper preserves paths when redactPaths: false, but still strips forbidden DTO keys
		const localPayload = redactCrewPayload(
			{
				logTail: ["Cloning into '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob'..."],
				workspace_root_canonical: '/Users/alice/secret',
				err: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.sig1234567890',
			},
			{ redactPaths: false }
		);
		expect(localPayload.data.logTail[0]).toBe(
			"Cloning into '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob'..."
		);
		expect(hasForbiddenCrewDtoKeys(localPayload.data)).toBe(false);
		expect(localPayload.data.err).not.toContain('eyJhbGci');
		expect(localPayload.data.err).toContain('[REDACTED_');

		// sanitized: true ALWAYS forces path redaction even if redactPaths: false is passed
		const sanitizedExport = redactCrewPayload(
			{
				summary: "Cloning into '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob'...",
			},
			{ sanitized: true, redactPaths: false }
		);
		expect(sanitizedExport.data.summary).toContain('[REDACTED_PATH]');
		expect(sanitizedExport.data.summary).not.toContain('/Users/alice');
	});

	it('caps recursion depth on 15,000-level nested objects and strips prototype pollution keys safely', () => {
		// Build a 15,000-level nested object iteratively (would blow V8 call stack without MAX_WALK_DEPTH)
		const root: Record<string, unknown> = {};
		let cur = root;
		for (let i = 0; i < 15_000; i++) {
			const next: Record<string, unknown> = {};
			cur.child = next;
			cur = next;
		}
		cur.secret = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');

		expect(() => redactCrewPayload(root)).not.toThrow();
		const deepResult = redactCrewPayload(root);
		expect(JSON.stringify(deepResult.data)).not.toContain('sk-ant-api03-');

		// Explicit __proto__ / constructor / prototype own properties must be stripped without invoking setter
		const hostile: Record<string, unknown> = { safe: 'hello' };
		Object.defineProperty(hostile, '__proto__', {
			value: { pollutedViaDlp: true },
			enumerable: true,
			configurable: true,
		});
		Object.defineProperty(hostile, 'constructor', {
			value: { prototype: { bad: true } },
			enumerable: true,
			configurable: true,
		});
		Object.defineProperty(hostile, 'prototype', {
			value: { bad2: true },
			enumerable: true,
			configurable: true,
		});

		const cleaned = redactCrewPayload(hostile);
		expect(({} as Record<string, unknown>).pollutedViaDlp).toBeUndefined();
		expect(Object.prototype.hasOwnProperty.call(cleaned.data, '__proto__')).toBe(false);
		expect(Object.prototype.hasOwnProperty.call(cleaned.data, 'constructor')).toBe(false);
		expect(Object.prototype.hasOwnProperty.call(cleaned.data, 'prototype')).toBe(false);
		expect(cleaned.data.safe).toBe('hello');
	});

	it('closes avatarDataUrl DLP bypass, redacts full regulated lines, redacts case-insensitive/spaced home paths, and redacts object keys', () => {
		const fakeKey = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
		const payload = {
			// Unanchored raster prefix with trailing secret MUST be redacted
			avatarDataUrl: `data:image/png;base64,iVBORw0KGgo= ${fakeKey}`,
			nested: {
				// Arbitrary svg+xml with embedded secret MUST NOT be exempted from DLP
				avatarDataUrl: `data:image/svg+xml;base64,PHN2Zz4= ${fakeKey} /users/alice/secret`,
				validRaster: {
					avatarDataUrl: 'data:image/webp;base64,UklGRhIAAABXRUJQ',
				},
			},
			// Secret and home path smuggled inside object keys MUST be redacted
			[fakeKey]: 'val1',
			'/users/alice/secret-repo': 'val2',
			'alice@corp.example': 'val3',
		};

		const res = redactCrewPayload(payload);
		const serialized = JSON.stringify(res.data);
		expect(serialized).not.toContain(fakeKey);
		expect(serialized).not.toContain('/users/alice/secret');
		expect(serialized).not.toContain('alice@corp.example');
		expect(res.data.nested.validRaster.avatarDataUrl).toBe(
			'data:image/webp;base64,UklGRhIAAABXRUJQ'
		);

		// Regulated CUI//, PHI:, and ITAR markers redact the ENTIRE line (including prefix) before flattening
		const longTail = 'x'.repeat(200) + ', "secret-after-comma-and-quote"';
		const regulatedLines = [
			`Project Atlas - CUI//SP-PRVCY ${longTail}`,
			`Record PHI: patient, "Jane Doe" ${longTail}`,
			`Export ITAR ${longTail}`,
			'Clean second line stays visible',
		].join('\n');
		const regRes = redactCrewText(regulatedLines);
		expect(regRes.text).not.toContain('Project Atlas');
		expect(regRes.text).not.toContain('secret-after-comma-and-quote');
		expect(regRes.text).not.toContain('Jane Doe');
		expect(regRes.text).toContain('Clean second line stays visible');

		// With preserveNewlines: false, regulated line is redacted whole BEFORE flattening so adjacent lines survive
		const flatReg = redactCrewText('Project Atlas - CUI// restricted note\nPublic next line', {
			preserveNewlines: false,
		});
		expect(flatReg.text).toBe('[REDACTED_REGULATED] Public next line');
		expect(flatReg.text).not.toContain('Project Atlas');
		expect(flatReg.text).not.toContain('restricted note');

		// Lowercase /users/... and active homeDir with spaces redact completely up to terminators
		const pathLine =
			'Case /users/bob/repo/a.ts | Spaced "/Users/Alice Smith/My Secret Work/file.ts"';
		const pathRes = redactCrewText(pathLine, { homeDir: '/Users/Alice Smith' });
		expect(pathRes.text).not.toContain('/users/bob');
		expect(pathRes.text).not.toContain('Alice Smith');
		expect(pathRes.text).not.toContain('My Secret Work');
		expect(pathRes.text).toContain('[REDACTED_PATH]');
	});

	it('redacts full PEM private-key body when a regulated marking shares the BEGIN line, and redacts URI passwords containing apostrophes', () => {
		const overlapping = [
			'CUI//SP-PRVCY -----BEGIN RSA PRIVATE KEY-----',
			'MIIEpAIBAAKCAQEAsecretBodyLineOne123456',
			'MIIEpAIBAAKCAQEAsecretBodyLineTwo789012',
			'-----END RSA PRIVATE KEY-----',
			'Public trailing line stays visible',
		].join('\n');
		const res = redactCrewText(overlapping);
		expect(res.redacted).toBe(true);
		expect(res.text).not.toContain('CUI//SP-PRVCY');
		expect(res.text).not.toContain('BEGIN RSA PRIVATE KEY');
		expect(res.text).not.toContain('secretBodyLineOne');
		expect(res.text).not.toContain('secretBodyLineTwo');
		expect(res.text).not.toContain('END RSA PRIVATE KEY');
		expect(res.text).toContain('[REDACTED_REGULATED]');
		expect(res.text).toContain('Public trailing line stays visible');

		const uriRes = redactCrewText("db https://demo:pa'ssword99@example.invalid/docs ok");
		expect(uriRes.redacted).toBe(true);
		expect(uriRes.text).not.toContain("pa'ssword99");
		expect(uriRes.text).toContain('https://[REDACTED_SECRET]@example.invalid/docs');
	});

	it('redacts moved Crew token/PGP/URI rules, respects authority terminators, preserves :// with custom placeholder, and preserves colliding redacted keys', () => {
		// Moved provider keys & PGP block (reverted out of shared/redactSecrets.ts into dlp-redactor.ts)
		const gcpKey = 'AIzaSyD-1234567890abcdefghijklmnopqrstu';
		const npmTok = 'npm_abcdefghijklmnopqrstuvwxyz123456';
		const hfTok = 'hf_abcdefghijklmnopqrstuvwxyz123456';
		const pypiTok = 'pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTA';
		const pgpBlock =
			'-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGP1234567890==\n-----END PGP PRIVATE KEY BLOCK-----';

		expect(redactCrewText(`gcp ${gcpKey}`).text).toBe('gcp [REDACTED_API_KEY]');
		expect(redactCrewText(`npm ${npmTok}`).text).toBe('npm [REDACTED_API_KEY]');
		expect(redactCrewText(`hf ${hfTok}`).text).toBe('hf [REDACTED_API_KEY]');
		expect(redactCrewText(`pypi ${pypiTok}`).text).toBe('pypi [REDACTED_API_KEY]');
		expect(redactCrewText(`before\n${pgpBlock}\nafter`).text).toBe(
			'before\n[REDACTED_SECRET]\nafter'
		);

		// URI credentials including empty-username and JWT password after canonical redactSecrets()
		expect(redactCrewText('cache redis://:hunter2@localhost:6379/0 ok').text).toBe(
			'cache redis://[REDACTED_SECRET]@localhost:6379/0 ok'
		);
		const longJwtPass = `eyJ${'a'.repeat(40)}.${'b'.repeat(200)}.${'c'.repeat(80)}`;
		expect(
			redactCrewText(`connect https://svc:${longJwtPass}@api.internal:8443/v1/items done`).text
		).toBe('connect https://[REDACTED_SECRET]@api.internal:8443/v1/items done');

		// Authority terminators `, ; ) ] } |` and closing `'` prevent false merges across adjacent text
		expect(
			redactCrewText('(http://localhost:3000),user@example.com', { redactEmails: false }).text
		).toBe('(http://localhost:3000),user@example.com');
		expect(redactCrewText('(http://localhost:3000),user@example.com').text).toBe(
			'(http://localhost:3000),[REDACTED_EMAIL]'
		);
		expect(
			redactCrewText('[http://localhost:3000];{http://localhost:4000}|user@example.com', {
				redactEmails: false,
			}).text
		).toBe('[http://localhost:3000];{http://localhost:4000}|user@example.com');
		expect(
			redactCrewText("url='https://example.com:8443',email='dev@example.com'", {
				redactEmails: false,
			}).text
		).toBe("url='https://example.com:8443',email='dev@example.com'");

		// Custom placeholder MUST preserve `://` in URI credentials
		expect(
			redactCrewText('https://user:pass@db.internal/prod', { placeholder: '[redacted]' }).text
		).toBe('https://[redacted]@db.internal/prod');

		// Distinct raw object keys that redact to the same placeholder must NOT overwrite each other
		const colliding = redactCrewPayload({
			'/Users/alice/app-a': { label: 'alpha' },
			'/Users/bob/app-b': { label: 'beta' },
		});
		const entries = Object.entries(colliding.data);
		expect(entries).toHaveLength(2);
		expect(JSON.stringify(colliding.data)).not.toContain('alice');
		expect(JSON.stringify(colliding.data)).not.toContain('bob');
		expect(entries.map(([, v]) => (v as { label: string }).label).sort()).toEqual([
			'alpha',
			'beta',
		]);
	});
});
