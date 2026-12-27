// @vitest-environment node
/**
 * Holds the published native-client profile (docs/device-pairing-protocol.md) to the code. The
 * vector is read from the page itself, so a change to the suite, the encoding, the identities or
 * the proofs cannot ship while the page still describes the old protocol.
 */
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
	binding,
	grantBody,
	hash,
	identifiers,
	isValidDeviceCredential,
	loadOpaque,
	mac,
	verifies,
	type Challenge,
	type Grant,
} from '../../../../main/lite/pairing/protocol';

interface PairingVector {
	pin: string;
	capability: string;
	capabilityHash: string;
	challenge: Challenge;
	opaqueBlind: string;
	opaqueClientNonce: string;
	opaqueClientSecretKeyshare: string;
	clientIdentity: string;
	serverIdentity: string;
	ke1: string;
	ke2: string;
	oprfOutput: string;
	stretchedOutput: string;
	randomizedPassword: string;
	ke3: string;
	sessionKey: string;
	claimProof: string;
	grant: Grant;
	grantProof: string;
	credential: string;
}

const page = readFileSync(
	path.resolve(__dirname, '../../../../../docs/device-pairing-protocol.md'),
	'utf8'
);
const block = /```json pairing-vector\r?\n([\s\S]*?)\r?\n```/.exec(page);
if (!block) throw new Error('docs/device-pairing-protocol.md has no pairing-vector block');
const vector = JSON.parse(block[1]) as PairingVector;
const bytes = (value: string) => Buffer.from(value, 'base64url');
const hmac512 = (key: Buffer, ...parts: (Buffer | string)[]) =>
	createHmac('sha512', key)
		.update(Buffer.concat(parts.map((part) => Buffer.from(part as string))))
		.digest();

describe('published device pairing vector', () => {
	it('logs in through the OPAQUE library with the documented profile and message layout', async () => {
		const opaque = await loadOpaque();
		expect([vector.ke1, vector.ke2, vector.ke3].map((m) => bytes(m).length)).toEqual([96, 320, 64]);
		expect(bytes(vector.ke1).subarray(32, 64)).toEqual(bytes(vector.opaqueClientNonce));

		// The library serializes its client state as blind | KE1 | secret keyshare | nonce.
		const clientLoginState = Buffer.concat(
			[
				vector.opaqueBlind,
				vector.ke1,
				vector.opaqueClientSecretKeyshare,
				vector.opaqueClientNonce,
			].map(bytes)
		).toString('base64url');
		const result = opaque.client.finishLogin({
			clientLoginState,
			loginResponse: vector.ke2,
			password: vector.pin,
			identifiers: identifiers(vector.challenge),
		});
		expect(result?.finishLoginRequest).toBe(vector.ke3);
		expect(result?.sessionKey).toBe(vector.sessionKey);
		expect(result?.serverStaticPublicKey).toBe(vector.challenge.hostKey);
	});

	it('publishes intermediate values that open the masked response to the host key', () => {
		const randomized = hmac512(
			Buffer.alloc(64),
			bytes(vector.oprfOutput),
			bytes(vector.stretchedOutput)
		);
		expect(randomized.toString('base64url')).toBe(vector.randomizedPassword);
		const ke2 = bytes(vector.ke2);
		const maskingKey = hmac512(randomized, 'MaskingKey', Buffer.from([1]));
		const pad = hmac512(
			maskingKey,
			ke2.subarray(32, 64),
			'CredentialResponsePad',
			Buffer.from([1])
		);
		const hostKey = Buffer.from(ke2.subarray(64, 96).map((byte, i) => byte ^ pad[i]));
		expect(hostKey.toString('base64url')).toBe(vector.challenge.hostKey);
	});

	it('derives the documented identities, proofs and device credential', () => {
		const { challenge, grant, sessionKey } = vector;
		expect(hash(vector.capability)).toBe(vector.capabilityHash);
		expect(identifiers(challenge)).toEqual({
			client: vector.clientIdentity,
			server: vector.serverIdentity,
		});
		expect(grant.binding).toBe(binding(challenge));
		expect(mac(sessionKey, ['claim', binding(challenge)])).toBe(vector.claimProof);
		expect(verifies(sessionKey, vector.grantProof, ['grant', ...grantBody(grant)])).toBe(true);
		const credential = `${grant.id}.${mac(sessionKey, ['device', ...grantBody(grant)])}`;
		expect(credential).toBe(vector.credential);
		expect(isValidDeviceCredential(credential)).toBe(true);
	});
});
