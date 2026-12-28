/**
 * Agent Output Parsers
 *
 * This module initializes and exports all output parser implementations.
 * Call initializeOutputParsers() at application startup to register
 * all available parsers.
 *
 * Usage:
 * ```typescript
 * import { initializeOutputParsers, getOutputParser } from './parsers';
 *
 * // At app startup
 * initializeOutputParsers();
 *
 * // Later, when processing agent output
 * const parser = getOutputParser('claude-code');
 * if (parser) {
 *   const event = parser.parseJsonLine(line);
 * }
 * ```
 */

// Re-export interface and types
export type {
	AgentOutputParser,
	ParsedEvent,
	AgentError,
	AgentErrorType,
} from './agent-output-parser';

// Re-export registry functions
export {
	registerOutputParser,
	getOutputParser,
	hasOutputParser,
	getAllOutputParsers,
	clearParserRegistry,
} from './agent-output-parser';

// Re-export factory function
export { createOutputParser } from './parser-factory';

// Re-export error pattern utilities (access patterns via getErrorPatterns(agentId))
export type { ErrorPattern, AgentErrorPatterns } from './error-patterns';
export {
	getErrorPatterns,
	matchErrorPattern,
	registerErrorPatterns,
	clearPatternRegistry,
	getSshErrorPatterns,
	matchSshErrorPattern,
	SSH_ERROR_PATTERNS,
} from './error-patterns';

// Import parser implementations
import { ClaudeOutputParser } from './claude-output-parser';
import { OpenCodeOutputParser } from './opencode-output-parser';
import { KiloOutputParser } from './kilo-output-parser';
import { CodexOutputParser } from './codex-output-parser';
import { FactoryDroidOutputParser } from './factory-droid-output-parser';
import { CopilotOutputParser } from './copilot-output-parser';
import { PiOutputParser } from './pi-output-parser';
import { QwenOutputParser } from './qwen-output-parser';
import { OmpOutputParser } from './omp-output-parser';
import { GrokOutputParser } from './grok-output-parser';
import { AntigravityOutputParser } from './antigravity-output-parser';
import { AcpAgentOutputParser } from '../harness/acp/output-parser';
import {
	registerOutputParser,
	clearParserRegistry,
	getAllOutputParsers,
} from './agent-output-parser';
import { logger } from '../host';

// Export parser classes for direct use if needed
export { ClaudeOutputParser } from './claude-output-parser';
export { OpenCodeOutputParser } from './opencode-output-parser';
export { KiloOutputParser } from './kilo-output-parser';
export { CodexOutputParser } from './codex-output-parser';
export { FactoryDroidOutputParser } from './factory-droid-output-parser';
export { CopilotOutputParser } from './copilot-output-parser';
export { PiOutputParser } from './pi-output-parser';
export { QwenOutputParser } from './qwen-output-parser';
export { OmpOutputParser } from './omp-output-parser';
export { GrokOutputParser } from './grok-output-parser';
export { AntigravityOutputParser } from './antigravity-output-parser';

const LOG_CONTEXT = '[OutputParsers]';

/**
 * Initialize all output parser implementations.
 * Call this at application startup to register all available parsers.
 */
export function initializeOutputParsers(): void {
	// Clear any existing registrations (for testing/reloading)
	clearParserRegistry();

	// Register all parser implementations
	registerOutputParser(new ClaudeOutputParser());
	registerOutputParser(new OpenCodeOutputParser());
	registerOutputParser(new KiloOutputParser());
	registerOutputParser(new CodexOutputParser());
	registerOutputParser(new FactoryDroidOutputParser());
	registerOutputParser(new CopilotOutputParser());
	registerOutputParser(new PiOutputParser());
	registerOutputParser(new QwenOutputParser());
	registerOutputParser(new OmpOutputParser());
	registerOutputParser(new GrokOutputParser());
	registerOutputParser(new AntigravityOutputParser());
	registerOutputParser(new AcpAgentOutputParser());

	// Log registered parsers for debugging
	const registeredParsers = getAllOutputParsers().map((p) => p.agentId);
	logger.info(`Initialized output parsers: ${registeredParsers.join(', ')}`, LOG_CONTEXT);
}
