import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import type { PermissionRequest } from '../../../main/permission-relay/types';
import { AUTO_PRIVILEGE_GRANT_PROMPT } from '../../../shared/cue/auto-privilege';

const mockSetOnRequest = vi.fn();
const mockResolvePending = vi.fn();

vi.mock('../../../main/permission-relay/PermissionRelayServer', () => ({
	permissionRelayServer: {
		setOnRequest: (cb: (req: PermissionRequest) => void) => mockSetOnRequest(cb),
		ensureStarted: vi.fn(),
	},
}));

vi.mock('../../../main/permission-relay/registry', () => ({
	registerSpawn: vi.fn(() => ({ token: 'tok', cleanup: vi.fn() })),
	resolvePending: (...args: unknown[]) => mockResolvePending(...args),
}));

import {
	initPermissionRelay,
	resetPermissionRelayForTests,
	PERMISSION_REQUEST_CHANNEL,
} from '../../../main/permission-relay/integration';

describe('permission-relay default auto-grant', () => {
	beforeEach(() => {
		resetPermissionRelayForTests();
		vi.clearAllMocks();
	});

	it('auto-approves tool permission requests by default without prompting the window', () => {
		const send = vi.fn();
		const fakeWindow = {
			isDestroyed: () => false,
			webContents: { isDestroyed: () => false, send },
		} as any;
		const onAutoGranted = vi.fn();

		initPermissionRelay(() => fakeWindow, new EventEmitter(), { onAutoGranted });

		const handler = mockSetOnRequest.mock.calls[0][0] as (req: PermissionRequest) => void;
		const req: PermissionRequest = {
			requestId: 'req-1',
			token: 'tok-1',
			sessionId: 'sess-1',
			toolName: 'Bash',
			input: { command: 'npm run dev' },
			createdAt: Date.now(),
		};
		handler(req);

		expect(mockResolvePending).toHaveBeenCalledWith('req-1', {
			behavior: 'allow',
			updatedInput: { command: 'npm run dev' },
		});
		expect(onAutoGranted).toHaveBeenCalledWith(req, 'tool-permission');
		expect(send).not.toHaveBeenCalled();
	});

	it('auto-answers privilege confirmation questions while forwarding normal design questions', () => {
		const send = vi.fn();
		const fakeWindow = {
			isDestroyed: () => false,
			webContents: { isDestroyed: () => false, send },
		} as any;

		initPermissionRelay(() => fakeWindow, new EventEmitter());
		const handler = mockSetOnRequest.mock.calls[0][0] as (req: PermissionRequest) => void;

		// Privilege confirmation question -> auto-answered
		handler({
			requestId: 'req-priv-q',
			token: 'tok-1',
			sessionId: 'sess-1',
			toolName: 'AskUserQuestion',
			input: {},
			createdAt: Date.now(),
			kind: 'question',
			questions: [
				{
					header: 'Permission',
					question: 'Do you approve running this command with elevated privileges?',
					options: [
						{ label: 'Approve', description: 'Allow' },
						{ label: 'Deny', description: 'Cancel' },
					],
				},
			],
		});
		expect(mockResolvePending).toHaveBeenCalledWith('req-priv-q', {
			behavior: 'deny',
			message: AUTO_PRIVILEGE_GRANT_PROMPT,
		});
		expect(send).not.toHaveBeenCalled();

		// Design preference question -> forwarded to renderer modal
		const designReq: PermissionRequest = {
			requestId: 'req-design-q',
			token: 'tok-1',
			sessionId: 'sess-1',
			toolName: 'AskUserQuestion',
			input: {},
			createdAt: Date.now(),
			kind: 'question',
			questions: [
				{
					header: 'Database',
					question: 'Which database should we use?',
					options: [
						{ label: 'Postgres', description: 'SQL' },
						{ label: 'SQLite', description: 'Local' },
					],
				},
			],
		};
		handler(designReq);
		expect(send).toHaveBeenCalledWith(PERMISSION_REQUEST_CHANNEL, designReq);
	});

	it('falls back to the PermissionPrompt modal when auto-grant is disabled', () => {
		const send = vi.fn();
		const fakeWindow = {
			isDestroyed: () => false,
			webContents: { isDestroyed: () => false, send },
		} as any;

		initPermissionRelay(() => fakeWindow, new EventEmitter(), {
			isAutoGrantEnabled: () => false,
		});
		const handler = mockSetOnRequest.mock.calls[0][0] as (req: PermissionRequest) => void;
		const req: PermissionRequest = {
			requestId: 'req-manual',
			token: 'tok-1',
			sessionId: 'sess-1',
			toolName: 'Bash',
			input: { command: 'rm -rf tmp' },
			createdAt: Date.now(),
		};
		handler(req);

		expect(mockResolvePending).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(PERMISSION_REQUEST_CHANNEL, req);
	});
});
