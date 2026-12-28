import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import yaml from 'js-yaml';
import { parse as parseToml } from 'smol-toml';
import type {
	OmpAccountBinding,
	OmpCustomAgentEntry,
	OmpModelPromptOverride,
	OmpModelRoleEntry,
	OmpScratchpadFolderCandidate,
	OmpSessionTreeNode,
	OmpSessionTreeResult,
	OmpSlashCommand,
	OmpStackConfig,
} from '../../shared/ompWorkbench';

const WORKSPACE_ROOT_NAMES = [
	'Software',
	'Projects',
	'Repos',
	'Code',
	'Dev',
	'src',
	'workspace',
	'workspaces',
];

const MAX_WORKSPACE_CHILDREN = 80;
const MAX_JSONL_TREE_NODES = 1_500;

export function resolveOmpAgentDir(): string {
	const envDir =
		process.env.OMP_CODING_AGENT_DIR ||
		process.env.PI_CODING_AGENT_DIR ||
		process.env.OMP_AGENT_DIR;
	if (envDir && envDir.trim()) {
		return path.resolve(envDir.trim());
	}
	return path.join(os.homedir(), '.omp', 'agent');
}

/**
 * Parse an OMP model role spec such as:
 * - `openai-codex/gpt-6.2-sol:high`
 * - `anthropic/claude-opus-5-5:xhigh`
 * - `nan/deepseek-v4-flash`
 */
export function parseOmpModelRoleSpec(role: string, spec: string): OmpModelRoleEntry {
	const trimmed = spec.trim();
	let effort: string | undefined;
	let modelPart = trimmed;

	const lastColon = trimmed.lastIndexOf(':');
	const lastSlash = trimmed.lastIndexOf('/');
	if (lastColon > lastSlash && lastColon > 0) {
		const candidateEffort = trimmed.slice(lastColon + 1).trim();
		if (/^[a-zA-Z0-9_-]{2,16}$/.test(candidateEffort)) {
			effort = candidateEffort;
			modelPart = trimmed.slice(0, lastColon).trim();
		}
	}

	const slashIdx = modelPart.indexOf('/');
	const provider = slashIdx > 0 ? modelPart.slice(0, slashIdx) : undefined;
	const modelId = slashIdx > 0 ? modelPart.slice(slashIdx + 1) : modelPart || undefined;

	return {
		role,
		spec: trimmed,
		provider,
		modelId,
		effort,
	};
}

function parseFrontmatter(content: string): { meta: Record<string, unknown>; body: string } {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return { meta: {}, body: content };
	try {
		const parsed = yaml.load(match[1]);
		return {
			meta: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
			body: match[2] ?? '',
		};
	} catch {
		return { meta: {}, body: match[2] ?? '' };
	}
}

function readCustomAgents(configDir: string): OmpCustomAgentEntry[] {
	const agentsDir = path.join(configDir, 'agents');
	if (!fs.existsSync(agentsDir)) return [];
	const results: OmpCustomAgentEntry[] = [];
	try {
		const entries = fs.readdirSync(agentsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
			const filePath = path.join(agentsDir, entry.name);
			try {
				const raw = fs.readFileSync(filePath, 'utf-8');
				const { meta, body } = parseFrontmatter(raw);
				const name =
					typeof meta.name === 'string' && meta.name.trim()
						? meta.name.trim()
						: path.basename(entry.name, '.md');
				const firstLine = body
					.split(/\r?\n/)
					.map((line) => line.replace(/^#+\s*/, '').trim())
					.find((line) => line.length > 0);
				const description =
					typeof meta.description === 'string' && meta.description.trim()
						? meta.description.trim()
						: (firstLine ?? 'Custom OMP specialist agent');
				const model = typeof meta.model === 'string' ? meta.model.trim() : undefined;
				const thinkingLevel =
					typeof meta['thinking-level'] === 'string'
						? meta['thinking-level'].trim()
						: typeof meta.thinkingLevel === 'string'
							? meta.thinkingLevel.trim()
							: undefined;
				const tools = Array.isArray(meta.tools)
					? meta.tools.filter((t): t is string => typeof t === 'string')
					: typeof meta.tools === 'string'
						? meta.tools
								.split(',')
								.map((t) => t.trim())
								.filter(Boolean)
						: undefined;
				results.push({
					name,
					description:
						description.length > 500
							? `${description.slice(0, 497).replace(/\s+\S*$/, '')}...`
							: description,
					model,
					thinkingLevel,
					tools,
					filePath,
				});
			} catch {
				// Skip unreadable agent markdown file
			}
		}
	} catch {
		return [];
	}
	return results.sort((a, b) => a.name.localeCompare(b.name));
}

function readAccountBindings(configDir: string): OmpAccountBinding[] {
	const routingPath = path.join(configDir, 'account-routing.json');
	if (!fs.existsSync(routingPath)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(routingPath, 'utf-8')) as unknown;
		if (!parsed || typeof parsed !== 'object') return [];
		const obj = parsed as Record<string, unknown>;
		const source =
			obj.routes && typeof obj.routes === 'object'
				? (obj.routes as Record<string, unknown>)
				: obj.bindings && typeof obj.bindings === 'object'
					? (obj.bindings as Record<string, unknown>)
					: obj;
		const bindings: OmpAccountBinding[] = [];
		for (const [pattern, val] of Object.entries(source)) {
			if (typeof val === 'string' && val.trim()) {
				bindings.push({ pattern, account: val.trim() });
			} else if (val && typeof val === 'object') {
				const nested = val as Record<string, unknown>;
				const account =
					typeof nested.account === 'string'
						? nested.account
						: typeof nested.label === 'string'
							? nested.label
							: typeof nested.email === 'string'
								? nested.email
								: typeof nested.id === 'string'
									? nested.id
									: undefined;
				if (account) {
					bindings.push({ pattern, account });
				}
			}
		}
		return bindings.slice(0, 40);
	} catch {
		return [];
	}
}

function readModelPrompts(configDir: string): OmpModelPromptOverride[] {
	const promptsPath = path.join(configDir, 'system-prompts', 'models.json');
	if (!fs.existsSync(promptsPath)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(promptsPath, 'utf-8')) as unknown;
		if (!parsed || typeof parsed !== 'object') return [];
		const overrides: OmpModelPromptOverride[] = [];
		for (const [pattern, val] of Object.entries(parsed as Record<string, unknown>)) {
			const text =
				typeof val === 'string'
					? val
					: val &&
						  typeof val === 'object' &&
						  typeof (val as Record<string, unknown>).prompt === 'string'
						? String((val as Record<string, unknown>).prompt)
						: val &&
							  typeof val === 'object' &&
							  typeof (val as Record<string, unknown>).file === 'string'
							? String((val as Record<string, unknown>).file)
							: '';
			if (text.trim()) {
				const oneLine = text.replace(/\s+/g, ' ').trim();
				overrides.push({
					pattern,
					preview: oneLine.length > 140 ? `${oneLine.slice(0, 137)}...` : oneLine,
				});
			}
		}
		return overrides.slice(0, 40);
	} catch {
		return [];
	}
}

/**
 * Read-only loader for the user's local OMP stack (`~/.omp/agent/`).
 * Never reads credentials or SQLite secrets; surfaces modelRoles, custom
 * specialist agents, account routing labels, and per-model prompt overrides.
 */
export function readOmpStackConfig(configDir = resolveOmpAgentDir()): OmpStackConfig {
	const modelRoles: OmpModelRoleEntry[] = [];
	let steeringMode: string | undefined;
	let interruptMode: string | undefined;
	let compactionThresholdPercent: number | undefined;

	const configYmlPath = path.join(configDir, 'config.yml');
	if (fs.existsSync(configYmlPath)) {
		try {
			const parsed = yaml.load(fs.readFileSync(configYmlPath, 'utf-8'));
			if (parsed && typeof parsed === 'object') {
				const cfg = parsed as Record<string, unknown>;
				if (cfg.modelRoles && typeof cfg.modelRoles === 'object') {
					for (const [role, spec] of Object.entries(cfg.modelRoles as Record<string, unknown>)) {
						if (typeof spec === 'string' && spec.trim()) {
							modelRoles.push(parseOmpModelRoleSpec(role, spec));
						}
					}
				}
				if (typeof cfg.steeringMode === 'string') {
					steeringMode = cfg.steeringMode;
				}
				if (typeof cfg.interruptMode === 'string') {
					interruptMode = cfg.interruptMode;
				}
				if (cfg.compaction && typeof cfg.compaction === 'object') {
					const threshold = (cfg.compaction as Record<string, unknown>).thresholdPercent;
					if (typeof threshold === 'number' && Number.isFinite(threshold)) {
						compactionThresholdPercent = threshold;
					}
				}
			}
		} catch {
			// Safe fallback if config.yml has syntax issues
		}
	}

	return {
		provider: 'omp',
		providerLabel: 'OMP',
		ompConfigDir: configDir,
		modelRoles,
		agents: readCustomAgents(configDir),
		accountBindings: readAccountBindings(configDir),
		modelPrompts: readModelPrompts(configDir),
		steeringMode,
		interruptMode,
		compactionThresholdPercent,
	};
}

function readSkillsAsAgents(skillsDirs: string[]): OmpCustomAgentEntry[] {
	const results: OmpCustomAgentEntry[] = [];
	const seen = new Set<string>();
	for (const dir of skillsDirs) {
		if (!fs.existsSync(dir)) continue;
		try {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const skillFile = path.join(dir, entry.name, 'SKILL.md');
				if (!fs.existsSync(skillFile)) continue;
				try {
					const raw = fs.readFileSync(skillFile, 'utf-8');
					const { meta, body } = parseFrontmatter(raw);
					const name =
						typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : entry.name;
					if (seen.has(name.toLowerCase())) continue;
					seen.add(name.toLowerCase());
					const firstLine = body
						.split(/\r?\n/)
						.map((l) => l.replace(/^#+\s*/, '').trim())
						.find((l) => l.length > 0);
					const description =
						typeof meta.description === 'string' && meta.description.trim()
							? meta.description.trim()
							: (firstLine ?? 'Skill');
					results.push({
						name,
						description: description.slice(0, 200),
						filePath: skillFile,
					});
				} catch {
					// Skip unreadable SKILL.md
				}
			}
		} catch {
			// Skip unreadable dir
		}
	}
	return results.sort((a, b) => a.name.localeCompare(b.name));
}

function readMarkdownCommands(commandsDir: string): OmpSlashCommand[] {
	if (!fs.existsSync(commandsDir)) return [];
	const commands: OmpSlashCommand[] = [];
	try {
		for (const entry of fs.readdirSync(commandsDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
			const filePath = path.join(commandsDir, entry.name);
			const base = path.basename(entry.name, '.md');
			try {
				const raw = fs.readFileSync(filePath, 'utf-8');
				const { meta, body } = parseFrontmatter(raw);
				const firstLine = body
					.split(/\r?\n/)
					.map((l) => l.replace(/^#+\s*/, '').trim())
					.find((l) => l.length > 0);
				commands.push({
					name: `/${base}`,
					description:
						typeof meta.description === 'string' && meta.description.trim()
							? meta.description.trim().slice(0, 140)
							: (firstLine?.slice(0, 140) ?? 'Custom slash command'),
					source: 'user',
				});
			} catch {
				// Skip unreadable command
			}
		}
	} catch {
		return [];
	}
	return commands;
}

/** Read local disk slash commands for harnesses that define commands as markdown files (e.g. Claude Code). */
export function readHarnessDiskCommands(toolType: string): OmpSlashCommand[] {
	const home = os.homedir();
	if (toolType === 'claude-code') {
		return readMarkdownCommands(path.join(home, '.claude', 'commands'));
	}
	return [];
}

/**
 * Multi-harness read-only stack loader. Returns each provider's native
 * configured roles/profiles, custom specialist agents/skills, and runtime
 * metadata without ever reading credential databases or tokens.
 */
export function readHarnessStackConfig(toolType = 'omp'): OmpStackConfig {
	const home = os.homedir();

	if (toolType === 'omp') {
		return readOmpStackConfig();
	}

	if (toolType === 'pi') {
		const piDir = process.env.PI_CODING_AGENT_DIR
			? path.resolve(process.env.PI_CODING_AGENT_DIR)
			: path.join(home, '.pi', 'agent');
		const cfg = readOmpStackConfig(piDir);
		return { ...cfg, provider: 'pi', providerLabel: 'Pi' };
	}

	if (toolType === 'antigravity') {
		const agyDir = path.join(home, '.gemini', 'antigravity-cli');
		const modelRoles: OmpModelRoleEntry[] = [];
		let steeringMode: string | undefined;
		const settingsPath = path.join(agyDir, 'settings.json');
		if (fs.existsSync(settingsPath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<
					string,
					unknown
				>;
				if (typeof parsed.model === 'string' && parsed.model.trim()) {
					modelRoles.push(parseOmpModelRoleSpec('default', parsed.model));
				}
				if (typeof parsed.mode === 'string') {
					steeringMode = parsed.mode;
				}
			} catch {
				// Ignore malformed settings.json
			}
		}
		const customAgents = readCustomAgents(agyDir);
		const skills = readSkillsAsAgents([
			path.join(agyDir, 'skills'),
			path.join(home, '.agents', 'skills'),
		]);
		const mergedAgents = [...customAgents];
		const existingNames = new Set(customAgents.map((a) => a.name.toLowerCase()));
		for (const s of skills) {
			if (!existingNames.has(s.name.toLowerCase())) {
				mergedAgents.push(s);
			}
		}
		return {
			provider: 'antigravity',
			providerLabel: 'Antigravity (ACP)',
			ompConfigDir: agyDir,
			modelRoles,
			agents: mergedAgents,
			accountBindings: [],
			modelPrompts: [],
			steeringMode,
		};
	}

	if (toolType === 'claude-code') {
		const claudeDir = path.join(home, '.claude');
		const modelRoles: OmpModelRoleEntry[] = [];
		const settingsPath = path.join(claudeDir, 'settings.json');
		if (fs.existsSync(settingsPath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<
					string,
					unknown
				>;
				if (typeof parsed.model === 'string' && parsed.model.trim()) {
					modelRoles.push(parseOmpModelRoleSpec('default', parsed.model));
				}
			} catch {
				// Ignore malformed settings.json
			}
		}
		return {
			provider: 'claude-code',
			providerLabel: 'Claude Code',
			ompConfigDir: claudeDir,
			modelRoles,
			agents: readCustomAgents(claudeDir),
			accountBindings: [],
			modelPrompts: [],
		};
	}

	if (toolType === 'codex') {
		const codexDir = path.join(home, '.codex');
		const modelRoles: OmpModelRoleEntry[] = [];
		const configToml = path.join(codexDir, 'config.toml');
		if (fs.existsSync(configToml)) {
			try {
				const parsed = parseToml(fs.readFileSync(configToml, 'utf-8')) as Record<string, unknown>;
				if (typeof parsed.model === 'string' && parsed.model.trim()) {
					const effort =
						typeof parsed.model_reasoning_effort === 'string'
							? parsed.model_reasoning_effort
							: undefined;
					modelRoles.push(
						parseOmpModelRoleSpec('default', effort ? `${parsed.model}:${effort}` : parsed.model)
					);
				}
				if (parsed.profiles && typeof parsed.profiles === 'object') {
					for (const [profileName, profileVal] of Object.entries(
						parsed.profiles as Record<string, unknown>
					)) {
						if (profileVal && typeof profileVal === 'object') {
							const p = profileVal as Record<string, unknown>;
							if (typeof p.model === 'string' && p.model.trim()) {
								const effort =
									typeof p.model_reasoning_effort === 'string'
										? p.model_reasoning_effort
										: undefined;
								modelRoles.push(
									parseOmpModelRoleSpec(profileName, effort ? `${p.model}:${effort}` : p.model)
								);
							}
						}
					}
				}
			} catch {
				// Ignore malformed config.toml
			}
		}
		return {
			provider: 'codex',
			providerLabel: 'Codex',
			ompConfigDir: codexDir,
			modelRoles,
			agents: readCustomAgents(codexDir),
			accountBindings: [],
			modelPrompts: [],
		};
	}

	return {
		provider: toolType,
		providerLabel: toolType,
		ompConfigDir: home,
		modelRoles: [],
		agents: [],
		accountBindings: [],
		modelPrompts: [],
	};
}

/**
 * List fast, zero-typing candidate folders for the fuzzy Scratchpad Launcher.
 */
export function listScratchpadFolderCandidates(options: {
	currentCwd?: string;
	recentPaths?: string[];
}): OmpScratchpadFolderCandidate[] {
	const candidates: OmpScratchpadFolderCandidate[] = [];
	const seen = new Set<string>();
	const isWin = process.platform === 'win32';

	const addCandidate = (
		rawPath: string | undefined,
		category: OmpScratchpadFolderCandidate['category'],
		customLabel?: string
	) => {
		if (!rawPath || !rawPath.trim()) return;
		const resolved = path.resolve(rawPath.trim());
		const key = isWin ? resolved.toLowerCase() : resolved;
		if (seen.has(key)) return;
		try {
			const stat = fs.statSync(resolved);
			if (!stat.isDirectory()) return;
		} catch {
			return;
		}
		seen.add(key);
		let isGitRepo = false;
		try {
			isGitRepo = fs.existsSync(path.join(resolved, '.git'));
		} catch {
			isGitRepo = false;
		}
		candidates.push({
			path: resolved,
			label: customLabel ?? (path.basename(resolved) || resolved),
			category,
			isGitRepo,
		});
	};

	addCandidate(options.currentCwd, 'current');

	for (const recent of (options.recentPaths ?? []).slice(0, 20)) {
		addCandidate(recent, 'recent');
	}

	const homeDir = os.homedir();
	let addedWorkspaceChildren = 0;
	for (const rootName of WORKSPACE_ROOT_NAMES) {
		const rootPath = path.join(homeDir, rootName);
		if (!fs.existsSync(rootPath)) continue;
		addCandidate(rootPath, 'workspace', `~/${rootName}`);
		try {
			const children = fs.readdirSync(rootPath, { withFileTypes: true });
			for (const child of children) {
				if (addedWorkspaceChildren >= MAX_WORKSPACE_CHILDREN) break;
				if (!child.isDirectory() || child.name.startsWith('.')) continue;
				const childPath = path.join(rootPath, child.name);
				addCandidate(childPath, 'workspace', `${rootName}/${child.name}`);
				addedWorkspaceChildren += 1;
			}
		} catch {
			// Ignore unreadable directory
		}
	}

	addCandidate(homeDir, 'home', 'Home (~)');
	addCandidate(os.tmpdir(), 'temp', 'Temp');

	return candidates;
}

// ============================================================================
// OMP Session Tree normalization (warm RPC `get_tree` + JSONL fallback)
// ============================================================================

function summarizeEntryText(entry: Record<string, unknown>): {
	label: string;
	role?: string;
	preview?: string;
} {
	const type = typeof entry.type === 'string' ? entry.type : 'entry';
	if (type === 'message' && entry.message && typeof entry.message === 'object') {
		const msg = entry.message as Record<string, unknown>;
		const role = typeof msg.role === 'string' ? msg.role : 'message';
		let text = '';
		if (typeof msg.content === 'string') {
			text = msg.content;
		} else if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block && typeof block === 'object') {
					const b = block as Record<string, unknown>;
					if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
						text = b.text;
						break;
					}
					if (b.type === 'toolCall' && typeof b.name === 'string') {
						text = `[tool: ${b.name}]`;
						break;
					}
				}
			}
		}
		const clean = text.replace(/\s+/g, ' ').trim();
		return {
			label: role === 'user' ? 'User' : role === 'assistant' ? 'Assistant' : role,
			role,
			preview: clean.slice(0, 140) || undefined,
		};
	}
	if (type === 'model_change') {
		const model = typeof entry.model === 'string' ? entry.model : 'model';
		return { label: `Model: ${model}` };
	}
	if (type === 'thinking_level_change') {
		const level =
			typeof entry.thinkingLevel === 'string'
				? entry.thinkingLevel
				: typeof entry.level === 'string'
					? entry.level
					: '';
		return { label: `Thinking: ${level || 'changed'}` };
	}
	if (type === 'compaction') {
		return {
			label: 'Compaction checkpoint',
			preview:
				typeof entry.summary === 'string'
					? entry.summary.replace(/\s+/g, ' ').slice(0, 140)
					: undefined,
		};
	}
	if (type === 'branch_summary') {
		return {
			label: 'Branch summary',
			preview:
				typeof entry.summary === 'string'
					? entry.summary.replace(/\s+/g, ' ').slice(0, 140)
					: undefined,
		};
	}
	return { label: type.replace(/_/g, ' ') };
}

function normalizeRpcTreeNode(raw: unknown): OmpSessionTreeNode | null {
	if (!raw || typeof raw !== 'object') return null;
	const obj = raw as Record<string, unknown>;
	const entry =
		obj.entry && typeof obj.entry === 'object' ? (obj.entry as Record<string, unknown>) : obj;
	const id = typeof entry.id === 'string' ? entry.id : undefined;
	if (!id) return null;
	const parentId = typeof entry.parentId === 'string' ? entry.parentId : null;
	const type = typeof entry.type === 'string' ? entry.type : 'entry';
	const summary = summarizeEntryText(entry);
	const rawChildren = Array.isArray(obj.children) ? obj.children : [];
	const children: OmpSessionTreeNode[] = [];
	for (const child of rawChildren) {
		const parsedChild = normalizeRpcTreeNode(child);
		if (parsedChild) children.push(parsedChild);
	}
	return {
		id,
		parentId,
		type,
		timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : undefined,
		label: summary.label,
		role: summary.role,
		preview: summary.preview,
		children,
	};
}

export function normalizeRpcTreeResponse(raw: unknown): OmpSessionTreeResult {
	if (!raw || typeof raw !== 'object') {
		return { source: 'rpc', leafId: null, roots: [] };
	}
	const obj = raw as Record<string, unknown>;
	const rawTree = Array.isArray(obj.tree) ? obj.tree : [];
	const roots: OmpSessionTreeNode[] = [];
	for (const item of rawTree) {
		const node = normalizeRpcTreeNode(item);
		if (node) roots.push(node);
	}
	return {
		source: 'rpc',
		leafId: typeof obj.leafId === 'string' ? obj.leafId : null,
		roots,
	};
}

/**
 * Streaming JSONL fallback for inspecting an OMP session's branch tree when no
 * warm RPC process is resident yet. Skips bulky toolResult payloads so even
 * 100 MB+ transcripts parse quickly.
 */
export async function readOmpSessionTreeFromJsonl(
	sessionFilePath: string
): Promise<OmpSessionTreeResult> {
	if (!sessionFilePath || !fs.existsSync(sessionFilePath)) {
		return { source: 'jsonl', leafId: null, roots: [] };
	}
	const byId = new Map<string, OmpSessionTreeNode>();
	const order: OmpSessionTreeNode[] = [];
	let leafId: string | null = null;

	const stream = fs.createReadStream(sessionFilePath, { encoding: 'utf-8' });
	const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			if (!line || line.length > 260_000) continue;
			if (line.includes('"role":"toolResult"')) continue;
			let entry: Record<string, unknown>;
			try {
				entry = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (typeof entry.id !== 'string') continue;
			if (entry.type === 'session') continue;
			const parentId = typeof entry.parentId === 'string' ? entry.parentId : null;
			const summary = summarizeEntryText(entry);
			const node: OmpSessionTreeNode = {
				id: entry.id,
				parentId,
				type: typeof entry.type === 'string' ? entry.type : 'entry',
				timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : undefined,
				label: summary.label,
				role: summary.role,
				preview: summary.preview,
				children: [],
			};
			byId.set(node.id, node);
			order.push(node);
			leafId = node.id;
			if (order.length >= MAX_JSONL_TREE_NODES) break;
		}
	} finally {
		rl.close();
		stream.destroy();
	}

	const roots: OmpSessionTreeNode[] = [];
	for (const node of order) {
		if (node.parentId && byId.has(node.parentId)) {
			byId.get(node.parentId)!.children.push(node);
		} else {
			roots.push(node);
		}
	}
	return { source: 'jsonl', leafId, roots };
}
