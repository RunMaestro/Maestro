/**
 * The capability part of two real ACP `initialize` responses, observed 2026-12-27.
 * Session capabilities are written as `{}`, the protocol's form for "supported".
 */

/** OpenCode 2.5.1, `opencode acp`. */
export const OPENCODE_INITIALIZE = {
	protocolVersion: 1,
	agentCapabilities: {
		loadSession: true,
		promptCapabilities: { image: true, embeddedContext: true },
		mcpCapabilities: { http: true, sse: false },
		sessionCapabilities: {
			additionalDirectories: {},
			close: {},
			delete: {},
			fork: {},
			list: {},
			resume: {},
		},
	},
	authMethods: [{ id: 'opencode-login', name: 'opencode-login' }],
};

/** GitHub Copilot CLI 1.0.95, `copilot --acp`. */
export const COPILOT_INITIALIZE = {
	protocolVersion: 1,
	agentCapabilities: {
		loadSession: true,
		promptCapabilities: { image: true, embeddedContext: true },
		mcpCapabilities: { http: true, sse: true },
		sessionCapabilities: { close: {}, list: {} },
	},
	authMethods: [{ id: 'copilot-login', name: 'copilot-login', _meta: { 'terminal-auth': {} } }],
};
