/**
 * wizardPrompts.test.ts
 *
 * Unit tests for the structured output parser and utility functions in wizardPrompts.ts.
 * Tests parsing strategies, fallback handling, validation, color generation, and edge cases.
 */

import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	parseStructuredOutput,
	generateSystemPrompt,
	formatUserMessage,
	isReadyToProceed,
	getConfidenceColor,
	getInitialQuestion,
	loadWizardPrompts,
	STRUCTURED_OUTPUT_SCHEMA,
	STRUCTURED_OUTPUT_SUFFIX,
	READY_CONFIDENCE_THRESHOLD,
	wizardReadableDirectories,
	resolveWizardReadableDirectories,
	type StructuredAgentResponse,
	type ParsedResponse,
	type SystemPromptConfig,
} from '../../../../../renderer/components/Wizard/services/wizardPrompts';
import { getAllInitialQuestions } from '../../../../../renderer/components/Wizard/services/fillerPhrases';
import { resolveHomeDir } from '../../../../../renderer/utils/homeDir';

// The real module reads the home directory over IPC. A stand-in that resolves
// late, the way a cold cache does, proves the wizard waits for it.
vi.mock('../../../../../renderer/utils/homeDir', () => ({
	resolveHomeDir: vi.fn(async () => '/Users/test'),
}));

// Load actual prompt files from disk so generateSystemPrompt tests work with real content.
// Mirror the {{INCLUDE:name}} and {{REF:name}} resolution that src/main/prompt-manager.ts
// performs in production - without it, directives in wizard-system.md remain unresolved
// and the assertions below would never see their resolved content.
const promptsDir = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'src', 'prompts');
const INCLUDE_PATTERN = /\{\{INCLUDE:([a-zA-Z0-9_-]+)\}\}/g;
const REF_PATTERN = /\{\{REF:([a-zA-Z0-9_-]+)\}\}/g;
function resolveRefs(content: string): string {
	return content.replace(REF_PATTERN, (_match, name: string) =>
		path.resolve(promptsDir, `${name}.md`)
	);
}
function resolveIncludes(content: string, depth = 0): string {
	if (depth >= 3) return content;
	return content.replace(INCLUDE_PATTERN, (match, name: string) => {
		try {
			const included = fs.readFileSync(path.join(promptsDir, `${name}.md`), 'utf-8');
			return resolveIncludes(included, depth + 1);
		} catch {
			return match;
		}
	});
}
function resolveDirectives(content: string): string {
	return resolveIncludes(resolveRefs(content));
}
const wizardSystemContent = resolveDirectives(
	fs.readFileSync(path.join(promptsDir, 'wizard-system.md'), 'utf-8')
);
const wizardContinuationContent = resolveDirectives(
	fs.readFileSync(path.join(promptsDir, 'wizard-system-continuation.md'), 'utf-8')
);

describe('wizardPrompts', () => {
	beforeAll(async () => {
		// Mock window.maestro.prompts.get to return actual prompt file content
		(window as any).maestro = {
			...(window as any).maestro,
			prompts: {
				get: vi.fn((id: string) => {
					if (id === 'wizard-system') {
						return Promise.resolve({ success: true, content: wizardSystemContent });
					}
					if (id === 'wizard-system-continuation') {
						return Promise.resolve({ success: true, content: wizardContinuationContent });
					}
					return Promise.resolve({ success: false, error: `Unknown prompt: ${id}` });
				}),
			},
		};
		await loadWizardPrompts(true);
	});

	describe('Constants', () => {
		describe('READY_CONFIDENCE_THRESHOLD', () => {
			it('should be 80', () => {
				expect(READY_CONFIDENCE_THRESHOLD).toBe(80);
			});
		});

		describe('STRUCTURED_OUTPUT_SCHEMA', () => {
			it('should define confidence as number 0-100', () => {
				expect(STRUCTURED_OUTPUT_SCHEMA.properties.confidence.type).toBe('number');
				expect(STRUCTURED_OUTPUT_SCHEMA.properties.confidence.minimum).toBe(0);
				expect(STRUCTURED_OUTPUT_SCHEMA.properties.confidence.maximum).toBe(100);
			});

			it('should define ready as boolean', () => {
				expect(STRUCTURED_OUTPUT_SCHEMA.properties.ready.type).toBe('boolean');
			});

			it('should define message as string', () => {
				expect(STRUCTURED_OUTPUT_SCHEMA.properties.message.type).toBe('string');
			});

			it('should define projectName as an optional string', () => {
				expect(STRUCTURED_OUTPUT_SCHEMA.properties.projectName.type).toBe('string');
			});

			it('should require confidence, ready, and message (projectName is optional)', () => {
				expect(STRUCTURED_OUTPUT_SCHEMA.required).toEqual(['confidence', 'ready', 'message']);
			});
		});

		describe('STRUCTURED_OUTPUT_SUFFIX', () => {
			it('should contain JSON format instructions', () => {
				expect(STRUCTURED_OUTPUT_SUFFIX).toContain('JSON');
				expect(STRUCTURED_OUTPUT_SUFFIX).toContain('confidence');
				expect(STRUCTURED_OUTPUT_SUFFIX).toContain('ready');
				expect(STRUCTURED_OUTPUT_SUFFIX).toContain('message');
				expect(STRUCTURED_OUTPUT_SUFFIX).toContain('projectName');
			});
		});
	});

	describe('parseStructuredOutput', () => {
		describe('Strategy 1: Direct JSON parse', () => {
			it('should parse valid JSON with all required fields', () => {
				const input = '{"confidence": 75, "ready": false, "message": "Hello!"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured).toEqual({
					confidence: 75,
					ready: false,
					message: 'Hello!',
				});
				expect(result.rawText).toBe(input);
			});

			it('should parse JSON with extra whitespace', () => {
				const input = '  {"confidence": 50, "ready": false, "message": "Test"}  ';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(50);
			});

			it('should parse JSON with newlines in message', () => {
				const input = '{"confidence": 60, "ready": false, "message": "Line 1\\nLine 2\\nLine 3"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toBe('Line 1\nLine 2\nLine 3');
			});

			it('should handle JSON with unicode characters in message', () => {
				const input =
					'{"confidence": 45, "ready": false, "message": "Hello 🎼 Maestro! こんにちは"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toBe('Hello 🎼 Maestro! こんにちは');
			});

			it('should parse JSON with decimal confidence', () => {
				const input = '{"confidence": 75.7, "ready": false, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				// Confidence should be rounded
				expect(result.structured?.confidence).toBe(76);
			});

			it('should extract optional projectName when present', () => {
				const input =
					'{"confidence": 90, "ready": true, "message": "Ready!", "projectName": "Dark Mode Toggle"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.projectName).toBe('Dark Mode Toggle');
			});

			it('should leave projectName undefined when omitted', () => {
				const input = '{"confidence": 60, "ready": false, "message": "More info please"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.projectName).toBeUndefined();
			});

			it('should treat whitespace-only projectName as missing', () => {
				const input =
					'{"confidence": 90, "ready": true, "message": "Ready!", "projectName": "   "}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.projectName).toBeUndefined();
			});
		});

		describe('Strategy 2: Extract from markdown code blocks', () => {
			it('should extract JSON from ```json code block', () => {
				const input =
					'Here is my response:\n```json\n{"confidence": 65, "ready": false, "message": "What type of project?"}\n```';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(65);
				expect(result.structured?.message).toBe('What type of project?');
			});

			it('should parse a fenced JSON envelope whose message carries its own mermaid fence', () => {
				const message = 'Mockup:\n\n```mermaid\nflowchart LR\n  A --> B\n```';
				const input = `\`\`\`json\n${JSON.stringify({ confidence: 50, ready: false, message })}\n\`\`\``;
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toBe(message);
			});

			it('should extract JSON from ``` code block without language', () => {
				const input = '```\n{"confidence": 40, "ready": false, "message": "Tell me more"}\n```';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(40);
			});

			it('should handle code block with surrounding text', () => {
				const input =
					'I understand. Here is my response:\n\n```json\n{"confidence": 55, "ready": false, "message": "Got it!"}\n```\n\nLet me know if you need more.';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(55);
			});

			it('should handle multiline JSON in code block', () => {
				const input =
					'```json\n{\n  "confidence": 70,\n  "ready": false,\n  "message": "Multiline works"\n}\n```';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(70);
			});
		});

		describe('Strategy 3: Find JSON with required fields pattern', () => {
			it('should find JSON object with all required fields in mixed text', () => {
				const input =
					'Here is some text before {"confidence": 80, "ready": true, "message": "Ready to go!"} and some text after';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(80);
				expect(result.structured?.ready).toBe(true);
			});

			it('should handle JSON object with fields in different order', () => {
				const input = '{"message": "Different order", "ready": false, "confidence": 30}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(30);
				expect(result.structured?.message).toBe('Different order');
			});
		});

		describe('Strategy 4: Find any JSON object', () => {
			it('should find simple JSON object as last resort', () => {
				const input = 'Some text {"confidence": 25, "ready": false, "message": "Basic"} more text';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(25);
			});
		});

		describe('Fallback response creation', () => {
			it('should create fallback when no valid JSON found', () => {
				const input = 'This is just plain text with no JSON at all';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.parseError).toContain('fallback');
				expect(result.structured).not.toBeNull();
				expect(result.structured?.confidence).toBe(20); // Default confidence
				expect(result.structured?.ready).toBe(false);
				expect(result.structured?.message).toBe(input);
			});

			it('should extract confidence from "confidence: N" pattern', () => {
				const input = 'My confidence: 45 in this response';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.confidence).toBe(45);
			});

			it('should extract confidence from "N% confident" pattern', () => {
				const input = 'I am 60% confident that this will work';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.confidence).toBe(60);
			});

			it('should detect ready status from "ready to proceed" text', () => {
				const input = 'I am ready to proceed with confidence: 85';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.confidence).toBe(85);
				expect(result.structured?.ready).toBe(true);
			});

			it('should detect ready status from "ready to create" text', () => {
				const input = 'I am ready to create your Playbook. confidence: 90';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.ready).toBe(true);
			});

			it('should detect ready status from "lets proceed" text', () => {
				const input = "Let's proceed! I have enough information. confidence: 82";
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.ready).toBe(true);
			});

			it('should detect not ready from "need more" text', () => {
				const input = 'I need more information about your project. confidence: 85';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.ready).toBe(false); // Even with high confidence, "need more" indicates not ready
			});

			it('should detect not ready from "clarify" text', () => {
				const input = 'Could you clarify what you mean? confidence: 90';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.ready).toBe(false);
			});

			it('should detect not ready from "question" text', () => {
				const input = 'I have a question about the scope. confidence: 85';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.ready).toBe(false);
			});

			it('should clean markdown code block artifacts from message', () => {
				const input = '```json\ninvalid json here\n```';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				// Should have removed the code block markers
				expect(result.structured?.message).not.toContain('```');
			});

			it('should keep fences inside the reply so a mockup diagram still renders', () => {
				const input =
					'Here is a rough flow:\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nDoes this match? confidence: 40';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.message).toContain('```mermaid\nflowchart LR\n  A --> B\n```');
			});

			it('should use raw text as message when cleanup results in empty string', () => {
				const input = '{}'; // Invalid JSON (missing required fields), cleanup might empty it
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.message.length).toBeGreaterThan(0);
			});

			it('should not set ready=true when confidence is below threshold', () => {
				const input = 'I am ready to proceed with confidence: 50';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				expect(result.structured?.confidence).toBe(50);
				expect(result.structured?.ready).toBe(false); // Below 80 threshold
			});
		});

		describe('Normalization', () => {
			it('should clamp confidence to 0 minimum', () => {
				const input = '{"confidence": -10, "ready": false, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(0);
			});

			it('should clamp confidence to 100 maximum', () => {
				const input = '{"confidence": 150, "ready": true, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(100);
			});

			it('should round confidence to integer', () => {
				const input = '{"confidence": 67.4, "ready": false, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(67);
			});

			it('should force ready=false when confidence < threshold even if ready=true', () => {
				const input = '{"confidence": 50, "ready": true, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.ready).toBe(false);
			});

			it('should allow ready=true when confidence >= threshold', () => {
				const input = '{"confidence": 85, "ready": true, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.ready).toBe(true);
			});

			it('should trim whitespace from message', () => {
				const input = '{"confidence": 50, "ready": false, "message": "  Lots of space  "}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toBe('Lots of space');
			});
		});

		describe('Invalid JSON handling', () => {
			it('should handle JSON missing confidence field', () => {
				const input = '{"ready": false, "message": "Missing confidence"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
				// Falls back to text extraction
			});

			it('should handle JSON missing ready field', () => {
				const input = '{"confidence": 50, "message": "Missing ready"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});

			it('should handle JSON missing message field', () => {
				const input = '{"confidence": 50, "ready": false}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});

			it('should handle JSON with wrong type for confidence', () => {
				const input = '{"confidence": "high", "ready": false, "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});

			it('should handle JSON with wrong type for ready', () => {
				const input = '{"confidence": 50, "ready": "yes", "message": "Test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});

			it('should handle JSON with wrong type for message', () => {
				const input = '{"confidence": 50, "ready": false, "message": 123}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});

			it('should throw on null input (type safety boundary)', () => {
				// TypeScript prevents null at compile time, but runtime may pass invalid values
				// The function throws rather than masking the bug - this is intentional
				expect(() => parseStructuredOutput(null as unknown as string)).toThrow();
			});

			it('should handle empty string input', () => {
				const result = parseStructuredOutput('');

				expect(result.parseSuccess).toBe(false);
				expect(result.rawText).toBe('');
			});

			it('should handle malformed JSON', () => {
				const input = '{"confidence": 50, "ready": false, "message": "unclosed';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});

			it('should handle JSON array instead of object', () => {
				const input = '[50, false, "message"]';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(false);
			});
		});

		describe('Edge cases', () => {
			it('should handle very long messages', () => {
				const longMessage = 'A'.repeat(10000);
				const input = `{"confidence": 50, "ready": false, "message": "${longMessage}"}`;
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message.length).toBe(10000);
			});

			it('should handle message with escaped quotes', () => {
				const input = '{"confidence": 50, "ready": false, "message": "He said \\"Hello\\""}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toBe('He said "Hello"');
			});

			it('should handle message with backslashes', () => {
				const input = '{"confidence": 50, "ready": false, "message": "Path: C:\\\\Users\\\\test"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toBe('Path: C:\\Users\\test');
			});

			it('should handle nested JSON in message (as string)', () => {
				const input =
					'{"confidence": 50, "ready": false, "message": "Config: {\\"key\\": \\"value\\"}"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.message).toContain('Config:');
			});

			it('should prefer first valid JSON when multiple present', () => {
				const input =
					'{"confidence": 40, "ready": false, "message": "First"} {"confidence": 90, "ready": true, "message": "Second"}';
				const result = parseStructuredOutput(input);

				// Strategy 3 or 4 should find the first valid JSON
				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(40); // First one wins
			});

			it('should handle confidence exactly at threshold (80)', () => {
				const input = '{"confidence": 80, "ready": true, "message": "Exactly at threshold"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(80);
				expect(result.structured?.ready).toBe(true);
			});

			it('should handle confidence just below threshold (79)', () => {
				const input = '{"confidence": 79, "ready": true, "message": "Just below threshold"}';
				const result = parseStructuredOutput(input);

				expect(result.parseSuccess).toBe(true);
				expect(result.structured?.confidence).toBe(79);
				expect(result.structured?.ready).toBe(false); // Forced to false
			});
		});
	});

	describe('generateSystemPrompt', () => {
		it('lists folders granted via Add Different Folder as read-only (#2037)', () => {
			const prompt = generateSystemPrompt({
				agentName: 'New Project',
				agentPath: '/Users/test/Projects/new-project',
				additionalDirectories: [
					{ path: '/Users/test/Projects/einy-Law', read: true, write: false },
					{ path: '/Users/test/Projects/shared', read: true, write: true },
					{ path: '/Users/test/Projects/drop-box', read: false, write: true },
				],
			});

			expect(prompt).toContain('## Additional Directories');
			expect(prompt).toContain('| `/Users/test/Projects/einy-Law` | Read only |');
			// The wizard writes only to the Auto Run folder, so a read+write grant is read-only here.
			expect(prompt).toContain('| `/Users/test/Projects/shared` | Read only |');
			expect(prompt).not.toContain('| Read + Write |');
			// A write-only grant gives the wizard nothing it can use.
			expect(prompt).not.toContain('/Users/test/Projects/drop-box');
		});

		it('omits the Additional Directories block when no folder was granted', () => {
			const prompt = generateSystemPrompt({ agentName: 'Test', agentPath: '/path' });

			expect(prompt).not.toContain('## Additional Directories');
		});

		it('should include agent name in prompt', () => {
			const config: SystemPromptConfig = {
				agentName: 'My Cool Project',
				agentPath: '/path/to/project',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain('My Cool Project');
		});

		it('should include agent path in prompt', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/Users/test/Projects/MyApp',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain('/Users/test/Projects/MyApp');
		});

		it('should use "this project" when agent name is empty', () => {
			const config: SystemPromptConfig = {
				agentName: '',
				agentPath: '/path',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain('this project');
		});

		it('should include JSON format instructions', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/path',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain('JSON');
			expect(prompt).toContain('confidence');
			expect(prompt).toContain('ready');
			expect(prompt).toContain('message');
		});

		it('should include confidence threshold', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/path',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain(String(READY_CONFIDENCE_THRESHOLD));
		});

		it('should include Maestro branding', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/path',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain('Maestro');
		});

		it('should include file access restriction instructions', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/specific/path',
			};
			const prompt = generateSystemPrompt(config);

			// Inline summary names the wizard write boundary; the full rules live in
			// _file-access-wizard.md and are referenced by absolute path (REF directive).
			expect(prompt).toContain('writes are limited to the Auto Run folder');
			expect(prompt).toContain('_file-access-wizard.md');
			expect(prompt).toContain('/specific/path');
		});

		it('should use default Auto Run folder path when not provided', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/Users/test/project',
			};
			const prompt = generateSystemPrompt(config);

			// Should contain default Auto Run folder path: agentPath/.maestro/playbooks
			expect(prompt).toContain('/Users/test/project/.maestro/playbooks');
		});

		it('should use custom Auto Run folder path when provided', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/Users/test/project',
				autoRunFolderPath: '/Users/test/shared-autorun',
			};
			const prompt = generateSystemPrompt(config);

			// Should contain the custom path, not the default
			expect(prompt).toContain('/Users/test/shared-autorun');
		});

		it('should include example responses', () => {
			const config: SystemPromptConfig = {
				agentName: 'Test',
				agentPath: '/path',
			};
			const prompt = generateSystemPrompt(config);

			expect(prompt).toContain('Example Responses');
		});
	});

	describe('formatUserMessage', () => {
		it('should append structured output suffix', () => {
			const message = 'Hello, I want to build a web app';
			const formatted = formatUserMessage(message);

			expect(formatted).toContain(message);
			expect(formatted).toContain(STRUCTURED_OUTPUT_SUFFIX);
		});

		it('should preserve original message', () => {
			const message = 'Test message with special chars: <>&"\'';
			const formatted = formatUserMessage(message);

			expect(formatted.startsWith(message)).toBe(true);
		});

		it('should work with empty message', () => {
			const formatted = formatUserMessage('');

			expect(formatted).toBe(STRUCTURED_OUTPUT_SUFFIX);
		});

		it('should work with multiline message', () => {
			const message = 'Line 1\nLine 2\nLine 3';
			const formatted = formatUserMessage(message);

			expect(formatted).toContain('Line 1\nLine 2\nLine 3');
			expect(formatted).toContain('JSON');
		});
	});

	describe('isReadyToProceed', () => {
		it('should return true when ready=true and confidence >= 80', () => {
			const response: StructuredAgentResponse = {
				confidence: 85,
				ready: true,
				message: 'Ready!',
			};

			expect(isReadyToProceed(response)).toBe(true);
		});

		it('should return false when ready=false even with high confidence', () => {
			const response: StructuredAgentResponse = {
				confidence: 95,
				ready: false,
				message: 'Not ready yet',
			};

			expect(isReadyToProceed(response)).toBe(false);
		});

		it('should return false when confidence < 80 even if ready=true', () => {
			const response: StructuredAgentResponse = {
				confidence: 75,
				ready: true,
				message: 'Should not be ready',
			};

			expect(isReadyToProceed(response)).toBe(false);
		});

		it('should return true when confidence exactly 80 and ready=true', () => {
			const response: StructuredAgentResponse = {
				confidence: 80,
				ready: true,
				message: 'Exactly at threshold',
			};

			expect(isReadyToProceed(response)).toBe(true);
		});

		it('should return false when confidence exactly 79 and ready=true', () => {
			const response: StructuredAgentResponse = {
				confidence: 79,
				ready: true,
				message: 'Just below threshold',
			};

			expect(isReadyToProceed(response)).toBe(false);
		});

		it('should return false when both conditions are false', () => {
			const response: StructuredAgentResponse = {
				confidence: 30,
				ready: false,
				message: 'Not ready',
			};

			expect(isReadyToProceed(response)).toBe(false);
		});

		it('should return true at maximum confidence', () => {
			const response: StructuredAgentResponse = {
				confidence: 100,
				ready: true,
				message: 'Maximum confidence',
			};

			expect(isReadyToProceed(response)).toBe(true);
		});
	});

	describe('getConfidenceColor', () => {
		// Color mapping: green only at/above threshold (80)
		// 0-39: red (0) -> orange (30)
		// 40-79: orange (30) -> yellow (60)
		// 80-100: green (120)

		it('should return red for confidence 0', () => {
			const color = getConfidenceColor(0);
			// Hue 0 is red
			expect(color).toContain('hsl(0');
		});

		it('should return orange for confidence 40', () => {
			const color = getConfidenceColor(40);
			// Hue 30 is orange (start of orange->yellow range)
			expect(color).toContain('hsl(30');
		});

		it('should return yellow for confidence 79 (just below threshold)', () => {
			const color = getConfidenceColor(79);
			// Should be close to yellow (hue ~59), still not green
			expect(color).toMatch(/hsl\(5\d\.?\d*, 80%, 45%\)/);
		});

		it('should return green for confidence 80 (at threshold)', () => {
			const color = getConfidenceColor(80);
			// At threshold: green (hue 120)
			expect(color).toContain('hsl(120');
		});

		it('should return green for confidence 100', () => {
			const color = getConfidenceColor(100);
			// Hue 120 is green
			expect(color).toContain('hsl(120');
		});

		it('should return orange-ish for confidence 20', () => {
			const color = getConfidenceColor(20);
			// 20/40 * 30 = 15 (between red and orange)
			expect(color).toContain('hsl(15');
		});

		it('should return yellow-ish for confidence 60', () => {
			const color = getConfidenceColor(60);
			// 30 + (20/40)*30 = 45 (between orange and yellow)
			expect(color).toContain('hsl(45');
		});

		it('should clamp negative values to 0', () => {
			const color = getConfidenceColor(-10);
			expect(color).toContain('hsl(0');
		});

		it('should clamp values above 100 to 100 (green)', () => {
			const color = getConfidenceColor(150);
			expect(color).toContain('hsl(120');
		});

		it('should have consistent saturation and lightness', () => {
			const colors = [0, 25, 50, 75, 100].map(getConfidenceColor);
			colors.forEach((color) => {
				expect(color).toContain('80%'); // Saturation
				expect(color).toContain('45%'); // Lightness
			});
		});

		it('should produce valid HSL format', () => {
			const color = getConfidenceColor(50);
			expect(color).toMatch(/^hsl\(\d+(\.\d+)?, \d+%, \d+%\)$/);
		});

		it('should never show green below threshold', () => {
			// Test all values from 0-79, none should be green (hue 120)
			for (let confidence = 0; confidence < 80; confidence += 10) {
				const color = getConfidenceColor(confidence);
				expect(color).not.toContain('hsl(120');
			}
		});

		it('should always show green at or above threshold', () => {
			// Test all values from 80-100, all should be green (hue 120)
			for (let confidence = 80; confidence <= 100; confidence += 5) {
				const color = getConfidenceColor(confidence);
				expect(color).toContain('hsl(120');
			}
		});
	});

	describe('getInitialQuestion', () => {
		it('should return a non-empty string', () => {
			const question = getInitialQuestion();

			expect(typeof question).toBe('string');
			expect(question.length).toBeGreaterThan(0);
		});

		it('should ask about building or projects', () => {
			// Test ALL initial questions to ensure they all contain project-related keywords
			// This makes the test deterministic instead of relying on random selection
			const allQuestions = getAllInitialQuestions();

			// The initial question should ask about what to build/create/work on
			// It may use various phrasings - check for common project-related words
			const projectKeywords = [
				'build',
				'project',
				'create',
				'creating',
				'working',
				'making',
				'vision',
				'idea',
				'code',
				'develop',
				'design',
				'construct',
				'craft',
				'architect',
				'engineer',
				'endeavor',
				'initiative',
				'mission',
				'goal',
				'plan',
				'concept',
				'dream',
				'agenda',
				'mind',
				'tackle',
				'conjuring',
				'manifest',
				'fabricating',
				'creation',
				'existence', // "bring into existence"
				'life', // "bring to life"
				'cooking', // "cooking up"
				'brewing', // "brewing"
				'assembling', // "assembling"
				'piece', // "piece together"
				'energy', // "putting our energy into"
				'magic', // "project magic"
				'journey', // "project journey"
				'diving', // "diving into"
				'focus', // "focus on"
				'embarking', // "embarking on"
				'passionate', // "passionate about building"
				'ready', // "ready to come to life"
				'happen', // "make happen"
			];

			for (const question of allQuestions) {
				const lowerQuestion = question.toLowerCase();
				const asksBuildQuestion = projectKeywords.some((kw) => lowerQuestion.includes(kw));
				expect(
					asksBuildQuestion,
					`Question "${question}" should contain a project-related keyword`
				).toBe(true);
			}
		});

		it('should be a question or engaging prompt', () => {
			// Check all questions contain either a question mark or end with proper punctuation
			// Some phrases are imperatives (e.g., "Tell me what you're passionate about building.")
			// which are valid conversational prompts even without a question mark
			const allQuestions = getAllInitialQuestions();

			for (const question of allQuestions) {
				const hasQuestionMark = question.includes('?');
				const endsWithPunctuation = /[.!]$/.test(question);
				expect(
					hasQuestionMark || endsWithPunctuation,
					`Question "${question}" should contain '?' or end with '.' or '!'`
				).toBe(true);
			}
		});
	});

	describe('Integration scenarios', () => {
		it('should handle realistic early conversation response', () => {
			const input = `{"confidence": 25, "ready": false, "message": "Nice to meet you! Let's figure out what you'd like to build.\\n\\nTo get started: What type of project is this? For example:\\n- A coding project (web app, CLI tool, library)?\\n- Research or documentation?\\n- Something else entirely?"}`;

			const result = parseStructuredOutput(input);

			expect(result.parseSuccess).toBe(true);
			expect(result.structured?.confidence).toBe(25);
			expect(result.structured?.ready).toBe(false);
			expect(isReadyToProceed(result.structured!)).toBe(false);
		});

		it('should handle realistic ready-to-proceed response', () => {
			const input = `{"confidence": 92, "ready": true, "message": "I have a clear picture now!\\n\\nYou want to build a React dashboard that:\\n- Connects to a fitness tracker API\\n- Displays daily steps, calories, and workout history\\n- Uses a clean, minimal design with dark mode support\\n- Includes charts for weekly/monthly trends\\n\\nI'm ready to create your Playbook. Shall we proceed?"}`;

			const result = parseStructuredOutput(input);

			expect(result.parseSuccess).toBe(true);
			expect(result.structured?.confidence).toBe(92);
			expect(result.structured?.ready).toBe(true);
			expect(isReadyToProceed(result.structured!)).toBe(true);
		});

		it('should handle response wrapped in markdown by mistake', () => {
			const input = `Here's my response:

\`\`\`json
{
  "confidence": 55,
  "ready": false,
  "message": "A React dashboard for tracking fitness metrics - that sounds useful!\\n\\nA couple quick questions:\\n1. What data sources will it pull from? (API, manual entry, fitness tracker?)\\n2. Do you have a specific design or UI style in mind?"
}
\`\`\``;

			const result = parseStructuredOutput(input);

			expect(result.parseSuccess).toBe(true);
			expect(result.structured?.confidence).toBe(55);
			expect(result.structured?.ready).toBe(false);
		});

		it('should handle agent completely ignoring JSON format', () => {
			const input = `I understand you want to build a web application. Let me ask a few questions:

1. What technology stack do you prefer?
2. Is this for personal use or a business?
3. Do you have any design mockups?

I'm about 45% confident I understand your needs so far.`;

			const result = parseStructuredOutput(input);

			expect(result.parseSuccess).toBe(false);
			expect(result.structured?.confidence).toBe(45); // Extracted from text
			expect(result.structured?.ready).toBe(false); // Has questions
			expect(result.structured?.message).toContain('web application');
		});
	});
	describe('wizardReadableDirectories', () => {
		it('keeps readable grants as read-only and drops the rest', () => {
			expect(
				wizardReadableDirectories([
					{ path: ' /a ', read: true, write: true, description: 'ref' },
					{ path: '/b', read: false, write: true },
					{ path: '/c', read: false, write: false },
				])
			).toEqual([{ path: '/a', read: true, write: false, description: 'ref' }]);
		});

		it('returns undefined when nothing is readable', () => {
			expect(wizardReadableDirectories(undefined)).toBeUndefined();
			expect(wizardReadableDirectories([{ path: '/b', read: false, write: true }])).toBeUndefined();
		});

		it('expands ~ only when given a home directory', () => {
			const dirs = [{ path: '~/reference', read: true, write: false }];
			expect(wizardReadableDirectories(dirs)?.[0].path).toBe('~/reference');
			expect(wizardReadableDirectories(dirs, '/Users/test')?.[0].path).toBe(
				'/Users/test/reference'
			);
		});
	});

	describe('resolveWizardReadableDirectories', () => {
		const dirs = [
			{ path: '~/reference', read: true, write: true },
			{ path: '/drop-box', read: false, write: true },
		];

		it('waits for the local home directory before expanding ~ (#2045)', async () => {
			await expect(resolveWizardReadableDirectories(dirs)).resolves.toEqual([
				{ path: '/Users/test/reference', read: true, write: false },
			]);
			await expect(resolveWizardReadableDirectories(dirs, { enabled: false })).resolves.toEqual([
				{ path: '/Users/test/reference', read: true, write: false },
			]);
		});

		it('leaves ~ for the remote to read on an SSH run, never the local home', async () => {
			vi.mocked(resolveHomeDir).mockClear();
			await expect(resolveWizardReadableDirectories(dirs, { enabled: true })).resolves.toEqual([
				{ path: '~/reference', read: true, write: false },
			]);
			expect(resolveHomeDir).not.toHaveBeenCalled();
		});

		it('skips the home lookup when no folder was granted', async () => {
			vi.mocked(resolveHomeDir).mockClear();
			await expect(resolveWizardReadableDirectories(undefined)).resolves.toBeUndefined();
			expect(resolveHomeDir).not.toHaveBeenCalled();
		});
	});

	describe('generateSystemPrompt crewCompatible option', () => {
		it('omits Crew discovery addendum by default and appends it when crewCompatible is true', () => {
			const baseConfig: SystemPromptConfig = {
				agentName: 'Demo Project',
				agentPath: '/project',
			};

			const defaultPrompt = generateSystemPrompt(baseConfig);
			const falsePrompt = generateSystemPrompt({ ...baseConfig, crewCompatible: false });
			const crewPrompt = generateSystemPrompt({ ...baseConfig, crewCompatible: true });

			expect(defaultPrompt).not.toContain('Crew-Compatible Auto Run Playbook Mode');
			expect(falsePrompt).toBe(defaultPrompt);
			expect(crewPrompt).toContain('Crew-Compatible Auto Run Playbook Mode');
		});
	});
});
