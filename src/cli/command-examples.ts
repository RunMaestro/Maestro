// Command examples - one registry of runnable invocations, keyed by command path.
//
// `--help` prints them under "Examples:" and `maestro-cli reference` lists them
// under each command, so an agent that asks a verb for help sees how to call it.
// src/__tests__/cli/command-tree.test.ts walks the live Commander tree and fails
// when a runnable command has no entry here, when an entry names a command that
// does not exist, and when an example uses a flag its command does not declare.
// A verb added without an example, or renamed without its example, fails there.
//
// The key is the command path without the program name ("models server start").
// Keep an example short and real: placeholders in angle brackets, one line each.

import type { Command } from 'commander';
import { formatStdinPipeExamples } from './services/stdin';

export const COMMAND_EXAMPLES: Readonly<Record<string, readonly string[]>> = {
	'list models': ['maestro-cli list models'],
	'tab pins list': ['maestro-cli tab pins list --agent <agent-id>'],
	'tab pins add': ['maestro-cli tab pins add <message-id> --agent <agent-id>'],
	'tab pins remove': ['maestro-cli tab pins remove <pin-id> --agent <agent-id>'],
	'tab pins rename': ['maestro-cli tab pins rename <pin-id> Investigation --agent <agent-id>'],
	'tab pins show': ['maestro-cli tab pins show --agent <agent-id>'],
	'pianola memory': ['maestro-cli pianola memory status'],
	'pianola program apply': ['maestro-cli pianola program apply --file ./program.yaml'],
	'pianola program list': ['maestro-cli pianola program list --json'],
	'pianola program show': ['maestro-cli pianola program show <program-id> --json'],
	'pianola program pause': ['maestro-cli pianola program pause <program-id>'],
	'pianola program resume': ['maestro-cli pianola program resume <program-id>'],
	'pianola escalate': [
		'maestro-cli pianola escalate --title "Review needed" --detail "Confirm the proposed change"',
	],
	'pianola needs-me': ['maestro-cli pianola needs-me --json'],
	'pianola dismiss': ['maestro-cli pianola dismiss <ask-id>'],
	'pianola brief': ['maestro-cli pianola brief --json'],
	'pianola plan revise': [
		'maestro-cli pianola plan revise <plan-id> <task-id> --prompt "Correct the implementation"',
	],
	'pianola plan skip': ['maestro-cli pianola plan skip <plan-id> <task-id>'],
	'pianola validate': ['maestro-cli pianola validate <plan-id> <task-id>'],
	'pianola program-loop': ['maestro-cli pianola program-loop <program-id> --once'],
	'pianola supervise program': ['maestro-cli pianola supervise program <program-id>'],
	// RC surfaces and the detached runtime host
	'throughput-gauge show': ['maestro-cli throughput-gauge show'],
	'throughput-gauge hide': ['maestro-cli throughput-gauge hide'],
	'throughput-gauge toggle': ['maestro-cli throughput-gauge toggle'],
	'throughput-gauge set': ['maestro-cli throughput-gauge set --metric out --style vu --window 10'],
	'throughput-gauge reset-peak': ['maestro-cli throughput-gauge reset-peak'],
	'throughput-gauge status': ['maestro-cli throughput-gauge status --json'],
	'host start': ['maestro-cli host start --dev'],
	'host status': ['maestro-cli host status --dev --json'],
	'host stop': ['maestro-cli host stop --dev --wait'],
	'host endpoint': ['maestro-cli host endpoint --json'],
	'remote-host status': ['maestro-cli remote-host status <ssh-remote> --json'],
	'remote-host start': ['maestro-cli remote-host start <ssh-remote> --timeout 120'],
	'remote-host install': ['maestro-cli remote-host install <ssh-remote> --start --json'],
	'remote-host stop': [
		'maestro-cli remote-host stop <ssh-remote>',
		'maestro-cli remote-host stop <ssh-remote> --force --json',
	],
	'remote-host uninstall': ['maestro-cli remote-host uninstall <ssh-remote> --json'],
	lift: ['maestro-cli lift <agent-id> --dry-run'],
	unlift: ['maestro-cli unlift <agent-id>', 'maestro-cli unlift <agent-id> --offline --json'],
	'federation peers': ['maestro-cli federation peers --json'],
	'federation reconnect': ['maestro-cli federation reconnect <peer>'],
	'federation auto': ['maestro-cli federation auto --json'],
	'federation auto run': ['maestro-cli federation auto run --json'],
	'federation conflicts': ['maestro-cli federation conflicts --json'],
	'federation resolve': [
		'maestro-cli federation resolve <peer>:<agent> nudgeMessage --take host',
		'maestro-cli federation resolve <peer>:<agent> nudgeMessage --value "<merged text>"',
	],
	'federation agents': [
		'maestro-cli federation agents --not-added',
		'maestro-cli federation agents --peer <peer> --json',
	],
	'federation add': [
		'maestro-cli federation add <peer>:<agent>',
		'maestro-cli federation add <peer>:<agent> --group <group> --background --json',
	],
	// Federation stations, introduced by RC.
	'federation station list': ['maestro-cli federation station list --json'],
	'federation station link': ['maestro-cli federation station link <remote-id>'],
	'federation station unlink': ['maestro-cli federation station unlink <remote-id>'],
	'federation station collapse': ['maestro-cli federation station collapse <remote-id>'],
	'federation station expand': ['maestro-cli federation station expand <remote-id> --json'],
	'git status': ['maestro-cli git status <agent> --json'],
	'git stage': ['maestro-cli git stage <agent> src/index.ts docs/readme.md'],
	'git unstage': ['maestro-cli git unstage <agent> src/index.ts'],
	'git revert': ['maestro-cli git revert <agent> src/scratch.ts --yes'],
	'git commit': ['maestro-cli git commit <agent> -m "Fix the login test"'],
	// Prompt Links and the Claude TUI canary, also introduced by RC.
	'prompt-link create': [
		'maestro-cli prompt-link create <agent-id> "Summarize what changed today"',
		'maestro-cli prompt-link create <agent-id> --prompt-file prompt.md --uses 3 --expires 7d --label "Daily summary"',
	],
	'prompt-link list': ['maestro-cli prompt-link list', 'maestro-cli prompt-link list --all --json'],
	'prompt-link revoke': ['maestro-cli prompt-link revoke <id>'],
	'recall search': [
		'maestro-cli recall search "token proxy"',
		'maestro-cli recall search "ENOENT|EACCES" --regex --filter speaker=error --limit 20',
		'maestro-cli recall search migration --agent <agent-id> --filter when=week --json',
	],
	'recall open': [
		'maestro-cli recall open <agent-id> <tab-id> <log-id>',
		'maestro-cli recall open <agent-id> <tab-id> <log-id> --query "token proxy"',
	],
	'claude-canary': ['maestro-cli claude-canary', 'maestro-cli claude-canary --run --json'],
	'harness-rules': [
		'maestro-cli harness-rules',
		'maestro-cli harness-rules check --json',
		'maestro-cli harness-rules disable',
	],
	'install-command': [
		'maestro-cli install-command codex',
		'maestro-cli install-command claude-code --platform linux --json',
	],
	rollback: ['maestro-cli rollback', 'maestro-cli rollback 1.0.3 --json'],
	// Dataview commands introduced by RC also participate in the CLI help audit.
	'dataview query': ['maestro-cli dataview query <file> --agent <agent-id> --json'],
	'dataview eval': ['maestro-cli dataview eval <file> "LIST FROM #meeting" --json'],
	'dataview index status': ['maestro-cli dataview index status --json'],
	'dataview index rebuild': ['maestro-cli dataview index rebuild <vault-root>'],
	'dataview trust': ['maestro-cli dataview trust <vault-root>'],
	'dataview untrust': ['maestro-cli dataview untrust <vault-root>'],
	'dataview trusted': ['maestro-cli dataview trusted --json'],
	'sketch new': ['maestro-cli sketch new --agent <agent-id> --name "Architecture" --json'],
	'sketch list': ['maestro-cli sketch list --agent <agent-id> --json'],
	'sketch open': ['maestro-cli sketch open <sketch-id> --background'],
	'sketch rename': ['maestro-cli sketch rename <sketch-id> "Release plan"'],
	'sketch delete': [
		'maestro-cli sketch delete <sketch-id>',
		'maestro-cli sketch delete <sketch-id> --yes --json',
	],
	'sketch read': [
		'maestro-cli sketch read <sketch-id>',
		'maestro-cli sketch read <sketch-id> --format elements --json',
	],
	'sketch export': ['maestro-cli sketch export <sketch-id> --format png --output board.png'],
	'sketch screening-consent': [
		'maestro-cli sketch screening-consent status',
		'maestro-cli sketch screening-consent grant --engine jev',
		'maestro-cli sketch screening-consent revoke --engine openjev --json',
	],
	'sketch share': [
		'maestro-cli sketch share <sketch-id>',
		'maestro-cli sketch share <sketch-id> --role ro --expires-days 3 --label "Review" --json',
	],
	'sketch unshare': ['maestro-cli sketch unshare <sketch-id>'],
	'sketch revoke-link': ['maestro-cli sketch revoke-link <sketch-id> <link-id>'],
	'sketch chat': [
		'maestro-cli sketch chat <sketch-id> --last 10',
		'maestro-cli sketch chat <sketch-id> "Looks good, shipping it"',
		'maestro-cli sketch chat <sketch-id> "@bot label every box" --json',
	],
	'sketch link': ['maestro-cli sketch link <sketch-id> <link-id> --json'],
	'sketch reset-link': ['maestro-cli sketch reset-link <sketch-id> <link-id>'],
	'sketch rotate': ['maestro-cli sketch rotate <sketch-id> --json'],
	'sketch owner': [
		'maestro-cli sketch owner status',
		'maestro-cli sketch owner register --email you@example.com --wait',
		'maestro-cli sketch owner sign-out',
	],
	'sketch requests': ['maestro-cli sketch requests', 'maestro-cli sketch requests --json'],
	'sketch approve': ['maestro-cli sketch approve <reply-to>'],
	'sketch deny': ['maestro-cli sketch deny <reply-to> --json'],
	'sketch escalate': ['maestro-cli sketch escalate <reply-to>'],
	'sketch publish': ['maestro-cli sketch publish <reply-to>'],
	'sketch discard': ['maestro-cli sketch discard <reply-to>'],
	'sketch bot-policy': [
		'maestro-cli sketch bot-policy <sketch-id>',
		'maestro-cli sketch bot-policy <sketch-id> writers',
		'maestro-cli sketch bot-policy <sketch-id> conductor --json',
	],
	'sketch stats': [
		'maestro-cli sketch stats <sketch-id>',
		'maestro-cli sketch stats <sketch-id> --json',
	],
	'sketch kick': ['maestro-cli sketch kick <sketch-id> <actor-id> --minutes 30'],
	'sketch unlock': ['maestro-cli sketch unlock <sketch-id> <actor-id>'],
	'sketch unsuspend': ['maestro-cli sketch unsuspend <sketch-id> <link-id> --json'],
	'sketch audit': [
		'maestro-cli sketch audit <sketch-id>',
		'maestro-cli sketch audit <sketch-id> --flagged --json',
	],
	// RC queue steering, notifications and Quick Chat controls
	'queue hold': ['maestro-cli queue hold <item-id> --agent <agent-id>'],
	'queue resume': ['maestro-cli queue resume <item-id> --agent <agent-id>'],
	'queue merge': ['maestro-cli queue merge <item-id> --agent <agent-id>'],
	'queue edit': ['maestro-cli queue edit <item-id> --agent <agent-id> --text "Run the tests too"'],
	'queue move': ['maestro-cli queue move <item-id> --agent <agent-id> --to 0'],
	'queue send-now': ['maestro-cli queue send-now <item-id> --agent <agent-id>'],
	'stats-project-tokens': [
		'maestro-cli stats-project-tokens --provider claude-code --project /srv/app --json',
	],
	'group-chat steer': ['maestro-cli group-chat steer <chat> "Focus on the failing test"'],
	'group-chat edit': [
		'maestro-cli group-chat edit <chat> --item <queued-id> "Also cover the Windows path"',
	],
	'steer-auto-run send': [
		'maestro-cli steer-auto-run send "Keep the public API unchanged" --agent <agent-id>',
	],
	'steer-auto-run list': ['maestro-cli steer-auto-run list --agent <agent-id>'],
	'steer-auto-run cancel': ['maestro-cli steer-auto-run cancel <note-id> --agent <agent-id>'],
	'steer-auto-run dismiss': ['maestro-cli steer-auto-run dismiss <delivery-id> --agent <agent-id>'],
	'quick-chat tab': ['maestro-cli quick-chat tab new'],
	'quick-chat thinking': ['maestro-cli quick-chat thinking sticky'],
	'quick-chat steer': ['maestro-cli quick-chat steer <message-id>'],
	'group-chat workflow': [
		'maestro-cli group-chat workflow <chat> --json',
		'maestro-cli group-chat workflow <chat> --approve',
		'maestro-cli group-chat workflow <chat> --cancel',
	],
	'group-chat archive': [
		'maestro-cli group-chat archive <chat>',
		'maestro-cli group-chat archive <chat> --restore',
	],
	'group-chat unread': ['maestro-cli group-chat unread <chat>'],
	'group-chat read': ['maestro-cli group-chat read <chat> --json'],
	'quick-chat history': ['maestro-cli quick-chat history'],
	'quick-chat recall': ['maestro-cli quick-chat recall <chat>'],
	'notify inbox list': ['maestro-cli notify inbox list'],
	'notify inbox open': ['maestro-cli notify inbox open'],
	'notify inbox close': ['maestro-cli notify inbox close'],
	'notify inbox read-all': ['maestro-cli notify inbox read-all'],
	'notify inbox clear': ['maestro-cli notify inbox clear'],
	'notify inbox collapse': ['maestro-cli notify inbox collapse'],
	'notify inbox dismiss': ['maestro-cli notify inbox dismiss <id>'],
	'notify inbox read': ['maestro-cli notify inbox read <id>'],
	'notify inbox activate': ['maestro-cli notify inbox activate <id>'],
	'notify inbox link': ['maestro-cli notify inbox link <id>'],
	'notify inbox detail': ['maestro-cli notify inbox detail <id>'],

	// Agent runs and campaigns
	'agent-run record': ['maestro-cli agent-run record --file run.json'],
	'agent-run append-event': [
		'maestro-cli agent-run append-event <run-id> --type progress --message "Tests passed"',
	],
	'agent-run list': ['maestro-cli agent-run list --status running --limit 10 --json'],
	'agent-run show': ['maestro-cli agent-run show <run-id> --json'],
	'campaign record': ['maestro-cli campaign record --file campaign.json'],
	'campaign list': ['maestro-cli campaign list --limit 10 --json'],
	'campaign show': ['maestro-cli campaign show <campaign-id> --json'],

	// Read agents, groups, playbooks, sessions
	'list groups': ['maestro-cli list groups --json'],
	'list agents': [
		'maestro-cli list agents --group <group-id> --json',
		'maestro-cli list agents --visible-only -d',
		'maestro-cli list agents --reachable -d',
	],
	'list playbooks': ['maestro-cli list playbooks --agent <agent-id>'],
	'list sessions': ['maestro-cli list sessions <agent-id> --limit 10 --search "auth"'],
	'list ssh-remotes': ['maestro-cli list ssh-remotes --json'],
	'list terminals': ['maestro-cli list terminals --agent <agent-id>'],
	journey: ['maestro-cli journey --agent <agent-id> --kind file.save --tail 10'],
	timeline: [
		'maestro-cli timeline',
		'maestro-cli timeline --agent <agent-id> --since 1w',
		'maestro-cli timeline --global --since 1h',
	],
	'timeline show': ['maestro-cli timeline show <entry-id> --agent <agent-id>'],
	'show agent': [
		'maestro-cli show agent <agent-id> --json',
		'maestro-cli show agent <agent-id> --show-secrets',
	],
	'show playbook': ['maestro-cli show playbook <playbook-id>'],
	'duplicate-agent': ['maestro-cli duplicate-agent <agent-id> --background'],
	interrupt: ['maestro-cli interrupt <agent-id> --tab active'],
	'live status': ['maestro-cli live status --json'],
	'live on': ['maestro-cli live on --background'],
	'live off': ['maestro-cli live off --background'],
	'live tunnel': ['maestro-cli live tunnel off'],

	// Run work
	playbook: [
		'maestro-cli playbook <playbook-id> --dry-run',
		'maestro-cli playbook <playbook-id> --wait --json',
	],
	'goal-run': [
		'maestro-cli goal-run <agent-id> "Make the build pass" --exit-criteria "npm test exits 0" --max-iterations 5',
	],
	'run-doc': ['maestro-cli run-doc ./tasks.md --agent <agent-id> --wait'],
	'clean playbooks': ['maestro-cli clean playbooks --dry-run'],
	send: [
		'maestro-cli send <agent-id> "Summarize the open TODOs" --json',
		'maestro-cli send <agent-id> "Now fix the first one" --session <session-id>',
		'maestro-cli send <agent-id> "Review the diff" --read-only',
	],
	dispatch: [
		'maestro-cli dispatch <agent-id> "Run the tests"',
		'maestro-cli dispatch <agent-id> "Start a review pass" --new-tab',
	],
	ask: ['maestro-cli ask <agent-id> "Which module owns retries?" --from <your-agent-id>'],

	// Execution queue
	'queue list': ['maestro-cli queue list --agent <agent-id>'],
	'queue remove': ['maestro-cli queue remove <item-id> --agent <agent-id>'],
	'queue steer': ['maestro-cli queue steer <item-id> --agent <agent-id>'],

	// Windows, snoozes, sessions
	'nav where': ['maestro-cli nav where --json'],
	'nav unread': ['maestro-cli nav unread', 'maestro-cli nav unread previous'],
	'nav agent': [
		'maestro-cli nav agent next',
		'maestro-cli nav agent 3',
		'maestro-cli nav agent last',
	],
	'nav tab': ['maestro-cli nav tab previous', 'maestro-cli nav tab 2', 'maestro-cli nav tab first'],
	'nav unread-filter': ['maestro-cli nav unread-filter both on'],
	'nav panel': [
		'maestro-cli nav panel left close',
		'maestro-cli nav panel right open --tab history',
	],
	'nav commands': ['maestro-cli nav commands --search graph --json'],
	'nav run': ['maestro-cli nav run <command-id>'],
	'nav file': ['maestro-cli nav file README.md'],
	'nav browse': ['maestro-cli nav browse github.com'],
	'nav dismiss': ['maestro-cli nav dismiss'],
	'nav type': [
		'maestro-cli nav type "fix the flaky login test"',
		'maestro-cli nav type "release notes" --submit',
		'maestro-cli nav type "first line " --exact',
	],
	'nav erase': ['maestro-cli nav erase "first line "'],
	'nav scroll': [
		'maestro-cli nav scroll history down 10',
		'maestro-cli nav scroll chat up half --json',
		'maestro-cli nav scroll modal bottom',
	],
	'nav press': [
		'maestro-cli nav press Anthropic Usage --in modal',
		'maestro-cli nav press --nth 3 --in history',
		'maestro-cli nav press src --expand --in files',
		'maestro-cli nav press Search --focus --in modal',
	],
	'nav look': ['maestro-cli nav look modal --json'],
	'nav stream': ['echo "scroll history down 10" | maestro-cli nav stream'],
	'window list': ['maestro-cli window list'],
	'window move-agent': ['maestro-cli window move-agent <agent-id> --to new'],
	'window move-group': ['maestro-cli window move-group <group-id> --to main'],
	'account list': ['maestro-cli account list --agent <agent-id>'],
	'account switch': ['maestro-cli account switch --agent <agent-id> --to <account-key>'],
	'snooze tab': [
		'maestro-cli snooze tab <tab-id> 2h --note "Check the deploy"',
		'maestro-cli snooze tab <tab-id> "tomorrow 9am" --wake-prompt "Continue where you left off"',
	],
	'snooze list': ['maestro-cli snooze list --agent <agent-id>'],
	'snooze wake': ['maestro-cli snooze wake <snooze-id>'],
	'snooze dismiss': ['maestro-cli snooze dismiss <snooze-id>'],
	'snooze reschedule': ['maestro-cli snooze reschedule <snooze-id> "next fri 3pm"'],
	'snooze history': ['maestro-cli snooze history --limit 20'],
	unsnooze: ['maestro-cli unsnooze <snooze-id>'],
	'session list': ['maestro-cli session list --json'],
	'session show': ['maestro-cli session show <tab-id> --tail 20'],

	// Group chat
	'group-chat start': [
		'maestro-cli group-chat start "API review" --participant <agent-id> --participant <agent-id> --message "Review the new endpoint"',
	],
	'group-chat send': ['maestro-cli group-chat send <chat> "Summarize where you landed"'],
	'group-chat status': ['maestro-cli group-chat status <chat> --tail 10'],
	'group-chat list': ['maestro-cli group-chat list --json'],
	'group-chat stop': ['maestro-cli group-chat stop <chat>'],
	'group-chat add': ['maestro-cli group-chat add <chat> <agent-id>'],

	// Open things in the desktop app
	'open-file': ['maestro-cli open-file ./README.md --agent <agent-id> --background'],
	'open-graph': ['maestro-cli open-graph ./docs --agent <agent-id>'],
	'open-visualization': ['maestro-cli open-visualization <path> --agent <agent-id>'],
	'open-browser': ['maestro-cli open-browser https://example.com --agent <agent-id> --background'],
	'close-browser': ['maestro-cli close-browser <tab-id>'],
	open: [
		'maestro-cli open --list',
		'maestro-cli open settings --tab models --sub-tab library',
		'maestro-cli open delegation-graph --group <group-id>',
		'maestro-cli open agent-settings --agent <agent-id> --tab peers',
		'maestro-cli open sketch-books --agent <agent-id>',
		'maestro-cli open group-settings --group <group-id> --tab lifecycle',
	],
	'image list': ['maestro-cli image list --agent <agent-id> --limit 10'],
	'image save': ['maestro-cli image save latest --output ./screenshot.png'],
	'open-terminal': [
		'maestro-cli open-terminal --agent <agent-id> --name "Dev server" --command "npm run dev" --background',
	],
	'send-terminal': [
		'maestro-cli send-terminal --tab "Dev server" "npm run build"',
		'maestro-cli send-terminal --tab "Dev server" --control C',
	],
	'read-terminal': ['maestro-cli read-terminal --tab "Dev server" --tail 50'],
	'refresh-files': ['maestro-cli refresh-files --agent <agent-id>'],
	'files-root': [
		'maestro-cli files-root --agent <agent-id>',
		'maestro-cli files-root ~/Projects/shared-lib --agent <agent-id>',
		'maestro-cli files-root --main --agent <agent-id>',
	],
	'refresh-auto-run': ['maestro-cli refresh-auto-run --agent <agent-id>'],

	// Auto Run
	'auto-run': [
		'maestro-cli auto-run ./phase-01.md ./phase-02.md --agent <agent-id> --launch',
		'maestro-cli auto-run ./phase-01.md --agent <agent-id> --save-as "Release prep"',
		'maestro-cli auto-run ./phase-01.md --agent <agent-id> --launch --model-source <source-id>:<model>',
	],
	'stop-auto-run': ['maestro-cli stop-auto-run --agent <agent-id>'],
	'resume-auto-run': ['maestro-cli resume-auto-run --agent <agent-id>'],
	'skip-auto-run': ['maestro-cli skip-auto-run --agent <agent-id>'],
	'abort-auto-run': ['maestro-cli abort-auto-run --agent <agent-id>'],
	'reset-auto-run-tasks': ['maestro-cli reset-auto-run-tasks phase-01.md --agent <agent-id>'],
	'auto-run-status': ['maestro-cli auto-run-status --agent <agent-id> --json'],
	'auto-run-folder': ['maestro-cli auto-run-folder ~/playbooks --agent <agent-id>'],
	'autorun programme': [
		'maestro-cli autorun programme --agent <agent-id> --json',
		'maestro-cli autorun programme <run-id> --output ~/Desktop/programme.png',
	],

	// Playbook Exchange
	'marketplace list': ['maestro-cli marketplace list --category testing --search "e2e"'],
	'marketplace show': ['maestro-cli marketplace show <playbook-id>'],
	'marketplace import': ['maestro-cli marketplace import <playbook-id> --agent <agent-id>'],
	'remove-playbook': ['maestro-cli remove-playbook <agent-id> <playbook-id>'],

	// Cue
	'cue trigger': ['maestro-cli cue trigger "Nightly review" --prompt "Focus on the auth module"'],
	'cue list': ['maestro-cli cue list --json'],
	'cue status': ['maestro-cli cue status --json'],
	'cue model': [
		'maestro-cli cue model "Nightly review" --tier high --effort low',
		'maestro-cli cue model "Nightly review" --clear-model',
	],
	'cue enable': ['maestro-cli cue enable "Nightly review" --agent <agent-id>'],
	'cue disable': ['maestro-cli cue disable "Nightly review" --agent <agent-id>'],
	'cue gate': [
		'maestro-cli cue gate "PR opened" --set "The PR touches the auth module" --on-unavailable skip',
		'maestro-cli cue gate "PR opened" --clear',
	],
	'cue screen': ['maestro-cli cue screen "PR opened" --mode on --threshold 0.8'],
	'cue pipelines': ['maestro-cli cue pipelines --group <group-id>'],
	'cue suspend': [
		'maestro-cli cue suspend "Nightly review" "PR triage"',
		'maestro-cli cue suspend --agent <agent-id> --dry-run',
	],
	'cue resume': ['maestro-cli cue resume --group <group-id>'],
	'cue activity': ['maestro-cli cue activity --agent <agent-id> --limit 20'],
	'cue fleet': ['maestro-cli cue fleet', 'maestro-cli cue fleet --hour 14 --heartbeats --json'],
	'cue schedule': [
		'maestro-cli cue schedule --in 20m --agent <agent-id> --prompt "Check the deploy status"',
		'maestro-cli cue schedule --daily-at 09:00 --days mon,tue,wed,thu,fri --agent <agent-id> --prompt "Draft the standup"',
		'maestro-cli cue schedule --list --kind daily',
	],
	'cue pipeline list': ['maestro-cli cue pipeline list --json'],
	'cue pipeline get': ['maestro-cli cue pipeline get "Nightly review" --json'],
	'cue pipeline export': ['maestro-cli cue pipeline export "Nightly review" > pipeline.json'],
	'cue pipeline add': ['maestro-cli cue pipeline add "Nightly review" --from pipeline.json'],
	'cue pipeline replace': [
		'maestro-cli cue pipeline replace "Nightly review" --from pipeline.json',
	],
	'cue pipeline remove': ['maestro-cli cue pipeline remove "Nightly review" --force'],
	'cue pipeline rename': [
		'maestro-cli cue pipeline rename "Nightly review" "Weekly review" --json',
	],
	'cue engine start': ['maestro-cli cue engine start'],
	'cue engine check': ['maestro-cli cue engine check --json'],
	'cue engine stop': ['maestro-cli cue engine stop --wait-ms 5000'],
	'cue engine status': ['maestro-cli cue engine status --json'],
	'cue engine inspect': ['maestro-cli cue engine inspect --json'],
	'cue engine enable': ['maestro-cli cue engine enable --json'],
	'cue engine disable': ['maestro-cli cue engine disable --json'],
	'cue policy list': ['maestro-cli cue policy list --tier 1 --json'],
	'cue policy preset': ['maestro-cli cue policy preset set balanced --json'],
	'cue policy waivers': ['maestro-cli cue policy waivers --active --json'],
	'cue policy waive': [
		'maestro-cli cue policy waive CUE-T1-001 --scope subscription --subscription "PR review" --reason "Approved for repo"',
	],
	'cue policy revoke': ['maestro-cli cue policy revoke <waiver-id> --reason "No longer needed"'],
	'cue policy escalations': ['maestro-cli cue policy escalations --json'],
	'cue policy resolve': [
		'maestro-cli cue policy resolve <escalation-id> --approve --token <token>',
	],
	'cue policy audit': ['maestro-cli cue policy audit --limit 20 --json'],
	'cue susfactor list': ['maestro-cli cue susfactor list --subscription "PR review" --json'],
	'cue susfactor allow': [
		'maestro-cli cue susfactor allow <subscription-id> <content-hash> --reason "Verified safe"',
	],
	'cue susfactor dismiss': [
		'maestro-cli cue susfactor dismiss <subscription-id> <content-hash> --reason "False positive"',
	],
	'cue settings get': ['maestro-cli cue settings get --json'],
	'cue settings set': ['maestro-cli cue settings set --max-concurrent 2 --timeout-minutes 15'],
	'cue run list': ['maestro-cli cue run list --json'],
	'cue run stop': ['maestro-cli cue run stop <run-id> --json'],
	'cue run stop-all': ['maestro-cli cue run stop-all --json'],
	'cue backup create': ['maestro-cli cue backup create --json'],
	'cue backup list': ['maestro-cli cue backup list --json'],
	'cue backup inspect': ['maestro-cli cue backup inspect <backup-id> --json'],
	'cue backup diff': ['maestro-cli cue backup diff <backup-id> --json'],
	'cue backup restore': ['maestro-cli cue backup restore <backup-id> --file cue.yaml'],
	'cue backup delete': ['maestro-cli cue backup delete <backup-id> --json'],
	'cue config show': ['maestro-cli cue config show --agent <agent-id>'],
	'cue config validate': ['maestro-cli cue config validate --agent <agent-id> --json'],
	'bundle export': [
		'maestro-cli bundle export --agent <agent-id> --output agent.maestro-bundle.zip',
		'maestro-cli bundle export --agent <agent-id> --exact --output exact-agent.maestro-bundle.zip',
	],
	'bundle validate': ['maestro-cli bundle validate agent.maestro-bundle.zip'],
	'bundle inspect': ['maestro-cli bundle inspect agent.maestro-bundle.zip --json'],
	'bundle import': ['maestro-cli bundle import agent.maestro-bundle.zip --dry-run'],

	// Director's Notes
	'director-notes history': [
		'maestro-cli director-notes history --days 7 --filter agent --limit 50',
	],
	'director-notes synopsis': ['maestro-cli director-notes synopsis --days 7 --format markdown'],

	// CLI itself
	status: ['maestro-cli status --json'],
	version: ['maestro-cli version --json'],
	doctor: ['maestro-cli doctor --json'],
	completions: ['maestro-cli completions zsh > ~/.zfunc/_maestro-cli'],
	reference: ['maestro-cli reference --format json'],

	// Agents and groups
	'create-agent': [
		'maestro-cli create-agent "API Worker" --cwd ~/code/api --type claude-code --group <group-id>',
		'maestro-cli create-agent "Local Coder" --cwd . --model-source maestro-server:<model-id>',
	],
	'create-group': ['maestro-cli create-group "Backend" --emoji "🛠️" --color "#9146FF"'],
	'remove-group': ['maestro-cli remove-group <group-id> --force'],
	'rename-group': ['maestro-cli rename-group <group-id> "Platform"'],
	'update-group': ['maestro-cli update-group <group-id> --name "Platform" --hide'],
	'delegation graph': [
		'maestro-cli delegation graph',
		'maestro-cli delegation graph --group <group-id> --json',
	],
	'group-settings': ['maestro-cli group-settings <group-id> --json'],
	'update-group-settings': [
		'maestro-cli update-group-settings <group-id> --provider claude-code --model opus',
		'maestro-cli update-group-settings <group-id> --short-label "API" --publish --yes',
		'maestro-cli update-group-settings <group-id> --onboarding on --onboarding-prompt @onboard.md --onboarding-tier low',
		'maestro-cli update-group-settings <group-id> --offboarding on --offboarding-prompt "Stop the servers you started" --offboarding-timeout 10',
	],
	'run-group-lifecycle': [
		'maestro-cli run-group-lifecycle <group-id> onboarding --agent <agent-id>',
	],
	'create-worktree': [
		'maestro-cli create-worktree --agent <agent-id> --branch feat/search --base-branch main',
	],
	'remove-agent': ['maestro-cli remove-agent <agent-id>'],
	'update-agent': [
		'maestro-cli update-agent <agent-id> --model opus --effort high',
		'maestro-cli update-agent <agent-id> --provider codex --convert --accept-translation-limitations',
		'maestro-cli update-agent <agent-id> --model-source maestro-server:<model-id> --model-source-context 65536',
		'maestro-cli update-agent <agent-id> --peer docs-agent:r --remove-peer legacy-agent',
	],
	'agent test-run-on': ['maestro-cli agent test-run-on <agent-id> --json'],
	'agent footprint': [
		'maestro-cli agent footprint <agent-id>',
		'maestro-cli agent footprint --json',
	],
	'rename-agent': ['maestro-cli rename-agent <agent-id> "API Worker"'],
	bookmark: ['maestro-cli bookmark <agent-id>'],
	unbookmark: ['maestro-cli unbookmark <agent-id>'],
	'focus-agent': ['maestro-cli focus-agent <agent-id> --tab <tab-id>'],
	'switch-mode': ['maestro-cli switch-mode <agent-id> terminal --background'],

	// Tabs
	'tab new': [
		'maestro-cli tab new --agent <agent-id> --prompt "Review the API layer" --background',
	],
	'tab close': ['maestro-cli tab close <tab-id>'],
	'tab rename': ['maestro-cli tab rename <tab-id> "Docs"'],
	'tab delete-message': ['maestro-cli tab delete-message <tab-id> <message-id>'],
	'curtains close': ['maestro-cli curtains close'],
	'curtains open': ['maestro-cli curtains open'],
	'curtains status': ['maestro-cli curtains status --json'],
	'tab star': ['maestro-cli tab star <tab-id>'],
	'tab unstar': ['maestro-cli tab unstar <tab-id>'],
	'tab unread': ['maestro-cli tab unread <tab-id>'],
	'tab read': ['maestro-cli tab read <tab-id>'],
	'tab save-to-history': ['maestro-cli tab save-to-history <tab-id> false'],
	'tab show': ['maestro-cli tab show active --agent <agent-id>'],
	'tab thinking': ['maestro-cli tab thinking <tab-id> sticky'],
	'tab read-only': ['maestro-cli tab read-only <tab-id> true'],
	'tab model': ['maestro-cli tab model <tab-id> opus', 'maestro-cli tab model <tab-id> inherit'],
	'tab model-source': [
		'maestro-cli tab model-source <tab-id> <source-id>:qwen3:latest',
		'maestro-cli tab model-source <tab-id> provider',
		'maestro-cli tab model-source <tab-id> inherit',
	],
	'tab effort': ['maestro-cli tab effort <tab-id> high'],
	'tab enter-to-send': ['maestro-cli tab enter-to-send <tab-id> false'],
	'tab move': ['maestro-cli tab move <tab-id> first'],
	'tab suggest-cleanup': ['maestro-cli tab suggest-cleanup --json'],
	'tab closed': ['maestro-cli tab closed --agent <agent-id> --json'],
	'tab reopen': ['maestro-cli tab reopen --agent <agent-id> --index 0 --background'],
	'tab compact': ['maestro-cli tab compact active --agent <agent-id> --background'],
	'tab continuity': [
		'maestro-cli tab continuity active --agent <agent-id>',
		'maestro-cli tab continuity <tab-id> --json',
	],
	'tab translate': [
		'maestro-cli tab translate <tab-id>',
		'maestro-cli tab translate <tab-id> --apply --migration-plan <plan-id> --accept-translation-limitations',
	],
	'tab merge': ['maestro-cli tab merge <tab-id> --into <agent-id> --background'],
	'tab transfer': ['maestro-cli tab transfer <tab-id> --to <agent-id> --background'],

	// SSH remotes
	'create-ssh-remote': [
		'maestro-cli create-ssh-remote "Build box" --host build.example.com --username deploy --key ~/.ssh/id_ed25519',
	],
	'update-ssh-remote': ['maestro-cli update-ssh-remote <remote-id> --port 2222 --set-default'],
	'remove-ssh-remote': ['maestro-cli remove-ssh-remote <remote-id>'],
	'test-ssh-remote': ['maestro-cli test-ssh-remote <remote-id> --timeout 30'],
	'ssh-remote-status': [
		'maestro-cli ssh-remote-status --json',
		'maestro-cli ssh-remote-status --check <remote-id>',
	],

	// Display, settings, theme, Encore
	'display font': [
		'maestro-cli display font',
		'maestro-cli display font terminal "JetBrains Mono"',
	],
	'display size': ['maestro-cli display size chat 15'],
	'display zoom': ['maestro-cli display zoom 125%'],
	'display preset': ['maestro-cli display preset default'],
	'display heading': [
		'maestro-cli display heading h1 --size 28',
		'maestro-cli display heading --reset',
	],
	'display fonts': ['maestro-cli display fonts --json'],
	'settings list': ['maestro-cli settings list --category appearance --defaults'],
	'settings get': ['maestro-cli settings get encoreFeatures.directorNotes --verbose'],
	'settings set': [
		'maestro-cli settings set fontSize 16',
		'maestro-cli settings set localIgnorePatterns --raw \'["node_modules",".git"]\'',
	],
	'settings reset': ['maestro-cli settings reset fontSize'],
	'settings media-status': ['maestro-cli settings media-status --json'],
	'settings agent list': ['maestro-cli settings agent list <agent-id> --verbose'],
	'settings agent get': ['maestro-cli settings agent get <agent-id> model'],
	'settings agent set': ['maestro-cli settings agent set <agent-id> model opus'],
	'settings agent reset': ['maestro-cli settings agent reset <agent-id> model'],
	'set-theme': ['maestro-cli set-theme --list', 'maestro-cli set-theme monokai'],
	gloss: ['maestro-cli gloss sheen'],
	'theme show': ['maestro-cli theme show --json'],
	'theme export': ['maestro-cli theme export --file ./my-theme.json'],
	'theme import': ['maestro-cli theme import ./my-theme.json'],
	'theme set': ['maestro-cli theme set accent=#ff0000 --base dracula --activate'],
	'encore list': ['maestro-cli encore list'],
	'encore enable': ['maestro-cli encore enable aCappella'],
	'encore disable': ['maestro-cli encore disable pianola'],

	// Computer History
	'computer-history status': ['maestro-cli computer-history status'],
	'computer-history list': ['maestro-cli computer-history list --since 2h --app Slack'],
	'computer-history query': [
		'maestro-cli computer-history query --since 30m --kind text --grep "invoice"',
	],
	'computer-history apps': ['maestro-cli computer-history apps --since 1d'],
	'computer-history digests': ['maestro-cli computer-history digests --since 1d --kind 6h'],
	'computer-history pause': ['maestro-cli computer-history pause --for 2h'],
	'computer-history resume': ['maestro-cli computer-history resume'],
	'computer-history rules list': ['maestro-cli computer-history rules list'],
	'computer-history rules mode': ['maestro-cli computer-history rules mode exclude'],
	'computer-history rules add': [
		'maestro-cli computer-history rules add --app com.apple.Passwords',
		'maestro-cli computer-history rules add --domain bank.example.com',
	],
	'computer-history rules remove': ['maestro-cli computer-history rules remove <rule-id>'],
	'computer-history clear': ['maestro-cli computer-history clear --since 1h'],
	'computer-history redact': ['maestro-cli computer-history redact --dry-run'],
	'computer-history enable-accessibility': ['maestro-cli computer-history enable-accessibility'],
	'computer-history config': [
		'maestro-cli computer-history config --retention-days 30 --digests on',
		'maestro-cli computer-history config --digest-source local',
	],

	// Pianola
	'pianola resolve': [
		'maestro-cli pianola resolve <decision-id> --answer "Continue with the proposed fix" --background',
	],
	'pianola watch-scope': ['maestro-cli pianola watch-scope <scope-id> --dry-run --once'],
	'pianola watch': ['maestro-cli pianola watch <tab-id> --agent <agent-id> --dry-run --once'],
	'pianola rules': ['maestro-cli pianola rules --json'],
	'pianola add-rule': [
		'maestro-cli pianola add-rule --action auto_answer --answer "Yes, continue" --max-risk low --kinds question',
	],
	'pianola learn': [
		'maestro-cli pianola learn --agent claude-code --since 2026-06-01 --out corpus.json',
	],
	'pianola profile': ['maestro-cli pianola profile --project ~/code/api'],
	'pianola set-profile': [
		'maestro-cli pianola set-profile --project ~/code/api --file profile.md --pair-count 120',
	],
	'pianola log': ['maestro-cli pianola log --limit 20'],
	'pianola plan set': ['maestro-cli pianola plan set --file plan.json'],
	'pianola plan list': ['maestro-cli pianola plan list'],
	'pianola plan show': ['maestro-cli pianola plan show <plan-id>'],
	'pianola orchestrate': ['maestro-cli pianola orchestrate <plan-id> --concurrency 2 --once'],
	'pianola supervise scope': [
		'maestro-cli pianola supervise scope --manager <agent-id> --label "Project agents" --agents <agent-id>',
	],
	'pianola supervise watch': ['maestro-cli pianola supervise watch <tab-id> --agent <agent-id>'],
	'pianola supervise orchestrate': [
		'maestro-cli pianola supervise orchestrate <plan-id> --concurrency 2',
	],
	'pianola supervise list': ['maestro-cli pianola supervise list'],
	'pianola supervise remove': ['maestro-cli pianola supervise remove <id>'],
	'pianola supervise enable': ['maestro-cli pianola supervise enable <id>'],
	'pianola supervise disable': ['maestro-cli pianola supervise disable <id>'],

	// Prompts, gist, notify, search
	'prompts list': ['maestro-cli prompts list --json'],
	'prompts get': ['maestro-cli prompts get _maestro-cli'],
	'gist create': ['maestro-cli gist create <agent-id> --description "Auth bug investigation"'],
	'notify toast': [
		'maestro-cli notify toast "Build" "Compiled in 3.2s" --color green --timeout 10',
		'maestro-cli notify toast "Review ready" "Open the diff" --agent <agent-id> --open-file ./diff.md',
	],
	'notify flash': ['maestro-cli notify flash "Tests passed" --color green'],
	'notify speak': ['maestro-cli notify speak "The deploy finished and the smoke tests pass."'],
	search: [
		'maestro-cli search "retry backoff" --source history',
		'maestro-cli search "how we handled rate limits" --semantic',
	],

	// A Cappella voice
	'voice status': ['maestro-cli voice status --json'],
	'voice say': [
		'maestro-cli voice say "collapse the left panel"',
		'maestro-cli voice say "open the usage dashboard" --dry-run --json',
		'maestro-cli voice say "run npm test in the terminal" --yes',
	],
	'voice start': [
		'maestro-cli voice start --conductor',
		'maestro-cli voice start --agent <agent-id> --paused',
		'maestro-cli voice start --quick-chat',
	],
	'voice stop': ['maestro-cli voice stop'],
	'voice listen': ['maestro-cli voice listen on', 'maestro-cli voice listen off --send'],
	'voice listen-mode': [
		'maestro-cli voice listen-mode wake-word',
		'maestro-cli voice listen-mode open',
	],
	'voice dictate': ['maestro-cli voice dictate on', 'maestro-cli voice dictate off --json'],
	'voice send': ['maestro-cli voice send'],
	'voice stop-reply': ['maestro-cli voice stop-reply'],
	'voice scope': ['maestro-cli voice scope agent --agent <agent-id>'],
	'voice wait': ['maestro-cli voice wait 1500', 'maestro-cli voice wait default'],
	'voice volume': ['maestro-cli voice volume 0.6'],
	'voice mute': ['maestro-cli voice mute'],
	'voice unmute': ['maestro-cli voice unmute'],
	'voice latency': ['maestro-cli voice latency --json'],
	'voice self-test': ['maestro-cli voice self-test'],
	'voice setup': ['maestro-cli voice setup --download'],
	'voice input list': ['maestro-cli voice input list'],
	'voice input set': ['maestro-cli voice input set default'],
	'voice providers list': ['maestro-cli voice providers list'],
	'voice providers set': ['maestro-cli voice providers set stt <provider-id>'],
	'voice voices list': ['maestro-cli voice voices list'],
	'voice voices set': ['maestro-cli voice voices set <voice-id>'],
	'voice voices preview': ['maestro-cli voice voices preview <voice-id> --text "Build finished."'],
	'voice credentials list': ['maestro-cli voice credentials list'],
	'voice credentials set': formatStdinPipeExamples('voice credentials set openai'),
	'voice credentials test': ['maestro-cli voice credentials test openai'],
	'voice credentials clear': ['maestro-cli voice credentials clear openai'],
	'voice devices list': ['maestro-cli voice devices list --json'],
	'voice devices rename': ['maestro-cli voice devices rename <device> "Pedram iPhone"'],
	'voice devices revoke': ['maestro-cli voice devices revoke <device> --yes'],
	'voice devices forget': ['maestro-cli voice devices forget <device> --yes'],
	'voice devices revoke-all': ['maestro-cli voice devices revoke-all --yes'],
	'voice devices disconnect': ['maestro-cli voice devices disconnect'],
	'voice devices discovery': ['maestro-cli voice devices discovery on'],
	'voice devices test-connection': ['maestro-cli voice devices test-connection'],
	'voice devices turn-credential status': ['maestro-cli voice devices turn-credential status'],
	'voice devices turn-credential set': formatStdinPipeExamples('voice devices turn-credential set'),
	'voice devices turn-credential clear': ['maestro-cli voice devices turn-credential clear'],
	'voice wake-phrase list': ['maestro-cli voice wake-phrase list'],
	'voice wake-phrase set': ['maestro-cli voice wake-phrase set <agent-id> "hey scout"'],
	'voice wake-phrase clear': ['maestro-cli voice wake-phrase clear <agent-id>'],
	'voice default-agent show': ['maestro-cli voice default-agent show --json'],
	'voice default-agent set': ['maestro-cli voice default-agent set <agent-id>'],
	'voice default-agent clear': ['maestro-cli voice default-agent clear'],
	'voice wake test': ['maestro-cli voice wake test "hey scout" --seconds 10 --sensitivity 0.6'],
	'voice wake list': ['maestro-cli voice wake list'],
	'voice wake status': ['maestro-cli voice wake status "hey scout"'],
	'voice wake record': [
		'maestro-cli voice wake record "hey scout"',
		'maestro-cli voice wake record --other-speech',
	],
	'voice wake stop': ['maestro-cli voice wake stop'],
	'voice wake add': [
		'maestro-cli voice wake add "hey scout" take1.wav take2.wav',
		'maestro-cli voice wake add "hey scout" talking.wav --other-speech',
	],
	'voice wake undo': ['maestro-cli voice wake undo "hey scout"'],
	'voice wake clear-background': ['maestro-cli voice wake clear-background "hey scout"'],
	'voice wake train': ['maestro-cli voice wake train "hey scout"'],
	'voice wake remove': ['maestro-cli voice wake remove "hey scout"'],

	// Local Models
	'models list': ['maestro-cli models list --kind text-gen --fit'],
	'models add-hf': [
		'maestro-cli models add-hf <repo> <file>.gguf --dry-run',
		'maestro-cli models add-hf <repo> <file>.gguf',
	],
	'models remove-hf': ['maestro-cli models remove-hf <model-id> --force'],
	'models install': ['maestro-cli models install <model-id>'],
	'models runtimes list': ['maestro-cli models runtimes list --json'],
	'models runtimes install': ['maestro-cli models runtimes install onnx'],
	'models pause': ['maestro-cli models pause <model-id>'],
	'models cancel': ['maestro-cli models cancel <model-id>'],
	'models remove': ['maestro-cli models remove <model-id> --force'],
	'models verify': ['maestro-cli models verify <model-id>'],
	'models assign': [
		'maestro-cli models assign tab-naming local:<model-id>',
		'maestro-cli models assign model-routing endpoint:<endpoint>:<model>',
		'maestro-cli models assign git-drafts agent-model',
		'maestro-cli models assign cue-gate off',
	],
	'models tasks': ['maestro-cli models tasks --json'],
	'models map': [
		'maestro-cli models map',
		'maestro-cli models map housekeeping local:<model-id>',
		'maestro-cli models map agent provider:claude-code:sonnet',
		'maestro-cli models map refusal provider:codex',
	],
	'models run': [
		'maestro-cli models run <task-id> --input "Name this tab: fix the login redirect"',
		'maestro-cli models run git-drafts --cwd ~/code/api --base main',
		'maestro-cli models run dictation --audio note.wav',
	],
	'models status': ['maestro-cli models status model-routing'],
	'models index': ['maestro-cli models index --json'],
	'models proxy status': ['maestro-cli models proxy status --json'],
	'models proxy block': [
		'maestro-cli models proxy block <hash> --original',
		'maestro-cli models proxy block <hash> --original --lines 10:30',
		'maestro-cli models proxy block <hash> --original --lines 10:30 --json',
	],
	'models proxy cache': ['maestro-cli models proxy cache --json'],
	'models proxy cache prune': [
		'maestro-cli models proxy cache prune',
		'maestro-cli models proxy cache prune --older-than 7d --json',
	],
	'models server status': ['maestro-cli models server status --json'],
	'models server start': ['maestro-cli models server start'],
	'models server stop': ['maestro-cli models server stop'],
	'models server set': [
		'maestro-cli models server set --bind local --max-models 2',
		'maestro-cli models server set --start-on-launch off',
	],
	'models server key': ['maestro-cli models server key'],
	'models tiers list': ['maestro-cli models tiers list --harness claude-code'],
	'models tiers options': ['maestro-cli models tiers options claude-code --refresh'],
	'models tiers suggest': ['maestro-cli models tiers suggest claude-code --apply'],
	'models tiers set': ['maestro-cli models tiers set claude-code high provider:opus'],
	'models tiers reset': ['maestro-cli models tiers reset claude-code --tier low'],
	'models config show': ['maestro-cli models config show'],
	'models config set': [
		'maestro-cli models config set download-base https://hf-mirror.example.com',
	],
	'models endpoints list': ['maestro-cli models endpoints list --json'],
	'models endpoints add': [
		'maestro-cli models endpoints add --kind ollama',
		'maestro-cli models endpoints add --kind openai-compatible --url https://llm.example.com/v1 --name "Team LLM" --api-key-env TEAM_LLM_KEY',
	],
	'models endpoints update': [
		'maestro-cli models endpoints update <endpoint> --name "Studio Ollama" --disable',
	],
	'models endpoints remove': ['maestro-cli models endpoints remove <endpoint>'],
	'models endpoints models': ['maestro-cli models endpoints models <endpoint>'],
	'models endpoints test': ['maestro-cli models endpoints test <endpoint> --model <model>'],
	'models endpoints detect': ['maestro-cli models endpoints detect'],

	// System One
	's1 status': ['maestro-cli s1 status --json'],
	's1 set engine': [
		'maestro-cli s1 set engine local-judge --model local:<model-id>',
		'maestro-cli s1 set engine openjev --url https://jev.example.com',
	],
	's1 set timeout': ['maestro-cli s1 set timeout 2000'],
	's1 set fail-policy': ['maestro-cli s1 set fail-policy cue-gate open'],
	's1 set keep-inputs': ['maestro-cli s1 set keep-inputs on'],
	's1 set agents': ['maestro-cli s1 set agents off'],
	's1 set budget': ['maestro-cli s1 set budget 2 --per-agent 0.5'],
	's1 key set': formatStdinPipeExamples('s1 key set --engine jev-cloud'),
	's1 key clear': ['maestro-cli s1 key clear --engine jev-cloud'],
	's1 test': ['maestro-cli s1 test --json'],
	's1 ledger': ['maestro-cli s1 ledger --task model-routing --since 2h --limit 20'],
	's1 route': [
		'maestro-cli s1 route "Rename the config key across the repo"',
		'maestro-cli s1 route "Rename the config key" --correct low',
	],
	's1 yes': ['maestro-cli s1 yes "Does this diff change public API?" --state-file change.diff'],
	's1 pick': [
		'maestro-cli s1 pick "Which team owns this?" "backend=API or database,frontend=UI,infra=build and deploy" --state "Login page returns 500"',
	],
	's1 rate': [
		'maestro-cli s1 rate "How severe is this?" "cosmetic,annoying,blocks a user,data loss" --state-file report.md',
	],
	's1 ask': [
		'maestro-cli s1 ask --state-file report.md --noul urgent "Is it urgent?" --choice team "Which team?" backend frontend infra',
	],
	's1 rank': [
		'maestro-cli s1 rank --query "token refresh bug" --candidates-file commits.txt --top 5',
	],
	's1 batch': [
		'maestro-cli s1 batch --input notes.jsonl --state-key text --noul spam "Is this spam?" --out answers.jsonl',
	],
	's1 usage': ['maestro-cli s1 usage --agent <agent-id> --since 7d'],
	's1 cost': ['maestro-cli s1 cost --state-file report.md --questions 3'],
	's1 guide': ['maestro-cli s1 guide --list', 'maestro-cli s1 guide batch'],
	's1 examples': ['maestro-cli s1 examples'],

	// Profiling, MaestroRun, Quick Chat
	'profiling start': ['maestro-cli profiling start'],
	'profiling stop': ['maestro-cli profiling stop --output ./trace.json'],
	'profiling status': ['maestro-cli profiling status'],
	'app-stats': ['maestro-cli app-stats', 'maestro-cli app-stats --json'],
	'logs show': [
		'maestro-cli logs show --source model-server --level warn,error',
		'maestro-cli logs show --search load_model --limit 50',
		'maestro-cli logs show --output ~/Desktop/maestro-logs.txt',
	],
	'logs clear': ['maestro-cli logs clear', 'maestro-cli logs clear --json'],
	'maestro-run status': ['maestro-cli maestro-run status --check-latest'],
	'maestro-run install': ['maestro-cli maestro-run install'],
	'maestro-run grant': ['maestro-cli maestro-run grant --reveal'],
	'quick-chat show': ['maestro-cli quick-chat show'],
	'quick-chat hide': ['maestro-cli quick-chat hide'],
	'quick-chat return': ['maestro-cli quick-chat return'],
	'quick-chat toggle': ['maestro-cli quick-chat toggle'],
	'quick-chat status': ['maestro-cli quick-chat status --json'],
	'quick-chat send': ['maestro-cli quick-chat send "What changed on main today?"'],
	'quick-chat new': ['maestro-cli quick-chat new'],
	'quick-chat keep': ['maestro-cli quick-chat keep on'],
	'quick-chat pin': ['maestro-cli quick-chat pin on'],
	'quick-chat font': ['maestro-cli quick-chat font 120%', 'maestro-cli quick-chat font reset'],
	'quick-chat agent': ['maestro-cli quick-chat agent <agent-id>'],
	'quick-chat reveal': ['maestro-cli quick-chat reveal'],
	'quick-chat new-tab': ['maestro-cli quick-chat new-tab <message-id>'],
	'quick-chat stop': ['maestro-cli quick-chat stop'],
	'quick-chat bounds': ['maestro-cli quick-chat bounds --x 200 --y 120 --width 640'],

	// Cadenza and Movement
	'cadenza open': [
		'maestro-cli cadenza open build --type tracker --title "Build" --body "Compiling..." --color orange',
	],
	'cadenza update': ['maestro-cli cadenza update build --body "Compiled in 3.2s" --color green'],
	'cadenza close': ['maestro-cli cadenza close build'],
	'movement begin': ['maestro-cli movement begin release --title "Release board"'],
	'movement add': [
		'maestro-cli movement add status --type view --body-file status.json --x 0 --y 0',
	],
	'movement update': ['maestro-cli movement update status --title "Status (live)"'],
	'movement move': ['maestro-cli movement move status --x 520 --y 0'],
	'movement remove': ['maestro-cli movement remove status'],
	'movement clear': ['maestro-cli movement clear'],
	'movement progress': [
		'maestro-cli movement progress track-1 --title "Auth rewrite" --phase refining --step 2 --steps 4',
	],
	'movement state': ['maestro-cli movement state --json'],
	'movement inspect': ['maestro-cli movement inspect mockup --output ./mockup.png'],
	'movement interact': ['maestro-cli movement interact mockup --click "#save"'],

	// Support, feedback, stats, plugins, MCP
	'support-package': ['maestro-cli support-package --output ~/Desktop --no-sessions'],
	'feedback auth': ['maestro-cli feedback auth --json'],
	'feedback login': ['maestro-cli feedback login'],
	'feedback accounts': ['maestro-cli feedback accounts --json'],
	'feedback diagnose': ['maestro-cli feedback diagnose --json'],
	'feedback search': ['maestro-cli feedback search "queue drops a message"'],
	'feedback submit': [
		'maestro-cli feedback submit --category bug --summary "Queue drops a message" --expected "It runs" --actual "It vanishes"',
	],
	'feedback subscribe': ['maestro-cli feedback subscribe 1234 --comment "Also seen on 1.4"'],
	stats: ['maestro-cli stats --range month --json'],
	'stats-indexing': [
		'maestro-cli stats-indexing --json',
		'maestro-cli stats-indexing --wait --timeout 300',
	],
	'stats-tokens': ['maestro-cli stats-tokens --range week --json'],
	'stats-lifetime': ['maestro-cli stats-lifetime --json'],
	'stats models': ['maestro-cli stats models --range week --json'],
	'stats-query': [
		'maestro-cli stats-query "SELECT agent_id, COUNT(*) FROM query_events WHERE start_time > ? GROUP BY agent_id" --param 1760000000000',
	],
	'stats-delegation': ['maestro-cli stats-delegation --range month --json'],
	'stats-cue': ['maestro-cli stats-cue --range week --json'],
	'stats-plan-usage': ['maestro-cli stats-plan-usage --provider claude --json'],
	'stats-agents': ['maestro-cli stats-agents --range month --json'],
	'stats-activity': ['maestro-cli stats-activity --range week --json'],
	'stats-export': ['maestro-cli stats-export --format csv --output ./usage.zip --range all'],
	'browser-pick': [
		'maestro-cli browser-pick browser:1 --selector "main h1" --note "Make this larger"',
	],
	'browser-picks': [
		'maestro-cli browser-picks --agent <agent-id> --json',
		'maestro-cli browser-picks --agent <agent-id> --edit <pick-id> --note "Make this larger"',
		'maestro-cli browser-picks --agent <agent-id> --remove <pick-id>',
	],
	'browser-viewport': [
		'maestro-cli browser-viewport browser:1 phone --agent <agent-id>',
		'maestro-cli browser-viewport browser:1 --json',
	],
	'file-review list': ['maestro-cli file-review list src/app.ts --agent <agent-id> --json'],
	'file-review add': [
		'maestro-cli file-review add src/app.ts 12-14 "Handle the empty case" --agent <agent-id>',
	],
	'file-review edit': [
		'maestro-cli file-review edit src/app.ts <comment-id> "Handle the empty list too" --agent <agent-id>',
	],
	'file-review remove': [
		'maestro-cli file-review remove src/app.ts <comment-id> --agent <agent-id>',
	],
	'file-review clear': ['maestro-cli file-review clear src/app.ts --agent <agent-id>'],
	'file-review send': ['maestro-cli file-review send src/app.ts --agent <agent-id>'],
	'diff-review list': ['maestro-cli diff-review list --agent <agent-id> --json'],
	'diff-review add': [
		'maestro-cli diff-review add src/app.ts 12-18 "Handle the empty case" --agent <agent-id>',
	],
	'diff-review edit': [
		'maestro-cli diff-review edit <comment-id> "Handle the empty list too" --agent <agent-id>',
	],
	'diff-review remove': ['maestro-cli diff-review remove <comment-id> --agent <agent-id>'],
	'diff-review clear': ['maestro-cli diff-review clear --agent <agent-id>'],
	'diff-review send': ['maestro-cli diff-review send --agent <agent-id>'],
	'plugin list': ['maestro-cli plugin list --json'],
	'plugin update': ['maestro-cli plugin update ./my-plugin'],
	'plugin init': ['maestro-cli plugin init ./my-plugin --tier 1 --id my-plugin'],
	'plugin validate': ['maestro-cli plugin validate ./my-plugin'],
	'plugin sign': ['maestro-cli plugin sign ./my-plugin --key ./signing.pem'],
	'plugin pack': ['maestro-cli plugin pack ./my-plugin --out my-plugin-1.0.0.tgz'],
	'mcp serve': ['maestro-cli mcp serve'],

	// Maestro Lite (a remote client of another computer's Maestro)
	'lite status': ['maestro-cli lite status --json'],
	'lite connect': ['maestro-cli lite connect <profile-id>'],
	'lite reconnect': ['maestro-cli lite reconnect'],
	'lite disconnect': ['maestro-cli lite disconnect'],
	'lite connections': ['maestro-cli lite connections'],
	'lite commands': ['maestro-cli lite commands'],
	'lite dismiss': ['maestro-cli lite dismiss'],
	'lite close': ['maestro-cli lite close --yes'],
	'lite profile list': ['maestro-cli lite profile list --json'],
	'lite profile read': ['maestro-cli lite profile read <profile-id> --json'],
	'lite profile save': ['maestro-cli lite profile save --file profile.json'],
	'lite profile remove': ['maestro-cli lite profile remove <profile-id> --yes'],
	'lite profile reset-identity': ['maestro-cli lite profile reset-identity <profile-id> --yes'],
	'lite discovery show': ['maestro-cli lite discovery show'],
	'lite discovery start': [
		'maestro-cli lite discovery start',
		'maestro-cli lite discovery start --no-tailscale',
	],
	'lite discovery status': ['maestro-cli lite discovery status'],
	'lite discovery stop': ['maestro-cli lite discovery stop'],
	'lite discovery import': ['maestro-cli lite discovery import < invitation.txt'],
	'lite pair request': [
		'maestro-cli lite pair request <host-key> --generation 3 --name "Work laptop"',
	],
	'lite pair submit': ['maestro-cli lite pair submit --pin-stdin < pin.txt'],
	'lite pair read': ['maestro-cli lite pair read'],
	'lite pair cancel': ['maestro-cli lite pair cancel'],
	'sqlite info': ['maestro-cli sqlite info ./data.db --json'],
	'sqlite tables': ['maestro-cli sqlite tables ./data.db'],
	'sqlite schema': ['maestro-cli sqlite schema ./data.db users'],
	'sqlite rows': ['maestro-cli sqlite rows ./data.db users --limit 20 --json'],
	'sqlite count': ['maestro-cli sqlite count ./data.db users'],
	'sqlite blob': ['maestro-cli sqlite blob ./data.db files body --rowid 7 --output ./body.bin'],
	'sqlite query': ['maestro-cli sqlite query ./data.db "SELECT id, name FROM users" --json'],
	'sqlite history': ['maestro-cli sqlite history ./data.db'],
	'sqlite log': ['maestro-cli sqlite log ./data.db --limit 10'],
	'sqlite set': [
		'maestro-cli sqlite set ./data.db users name --rowid 7 --value "Ada" --enable-editing',
	],
	'sqlite insert': [
		'maestro-cli sqlite insert ./data.db users --value name=Ada --value-number age=36 --enable-editing',
	],
	'sqlite delete': ['maestro-cli sqlite delete ./data.db users --rowid 7 --enable-editing'],
	'sqlite undo': ['maestro-cli sqlite undo ./data.db --enable-editing'],
	'sqlite transaction': [
		'maestro-cli sqlite transaction ./data.db "UPDATE users SET name = \'Ada\' WHERE id = 7" --commit --enable-editing',
	],
	'list providers': [
		'maestro-cli list providers --json',
		'maestro-cli list providers codex --recheck',
	],
	'shell read': ['maestro-cli shell read <agent-id> <run-id> --wait --tail 50'],
	'shell stop': ['maestro-cli shell stop <agent-id> <run-id>'],
	'drafts list': ['maestro-cli drafts list --json'],
	'drafts edit': ['maestro-cli drafts edit <tab-id> "Rerun the failing test" --agent <agent-id>'],
	'drafts send': [
		'maestro-cli drafts send <tab-id>',
		'maestro-cli drafts send --all --agent <agent-id>',
	],
	'drafts delete': ['maestro-cli drafts delete <tab-id>', 'maestro-cli drafts delete --all'],
	'crew status': ['maestro-cli crew status --json'],
	'crew roster': ['maestro-cli crew roster --installed-only'],
	'crew highlight': ['maestro-cli crew highlight <persona> --horizon week'],
	'crew pin-highlight': ['maestro-cli crew pin-highlight <persona> week <candidate-id>'],
	'crew tasks': ['maestro-cli crew tasks --active-only --limit 10'],
	'crew diagram': [
		'maestro-cli crew diagram <task-id> --view sequence --format svg --output <path>',
	],
	'crew hire': ['maestro-cli crew hire <persona>'],
	'crew bench': ['maestro-cli crew bench <persona>'],
	'crew alter-ego': ['maestro-cli crew alter-ego <persona> <variant>'],
	'crew nickname': ['maestro-cli crew nickname <persona> "Ace"'],
	'crew kudos': ['maestro-cli crew kudos <persona> "Clean fix on the parser" --stamp mvp'],
	'crew banter': ['maestro-cli crew banter <persona> --target <persona>'],
	'crew watercooler': ['maestro-cli crew watercooler --limit 20'],
	'crew banter-level': ['maestro-cli crew banter-level', 'maestro-cli crew banter-level <level>'],
	'crew chaos-drill': ['maestro-cli crew chaos-drill'],
	'crew refresh': ['maestro-cli crew refresh --json'],
	'crew draft': ['maestro-cli crew draft --preset <id> --autonomy strategic'],
	'crew meter': ['maestro-cli crew meter --watch --interval 5000'],
	'crew diff-attribution': ['maestro-cli crew diff-attribution --ref HEAD~1'],
	'crew trophies': ['maestro-cli crew trophies <persona> --json'],
	'crew standup': ['maestro-cli crew standup --days 1'],
	'crew export-playbook': ['maestro-cli crew export-playbook <task-id> --output <path> --dry-run'],
	'crew dossier': ['maestro-cli crew dossier <persona> --horizon 1m'],
	'crew dossier export': ['maestro-cli crew dossier export <persona> --output <path> --format md'],
	'crew settings get': ['maestro-cli crew settings get --json'],
	'crew settings set': ['maestro-cli crew settings set <key> <value>'],
	'crew flashmob-config get': ['maestro-cli crew flashmob-config get --json'],
	'crew flashmob-config set': ['maestro-cli crew flashmob-config set <key> <value>'],
	'crew setup status': ['maestro-cli crew setup status --json'],
	'crew setup install': [
		'maestro-cli crew setup install --preset <preset> --harness claude-code,codex --dry-run',
	],
	'crew setup update': ['maestro-cli crew setup update --all-harnesses'],
	'crew setup validate': ['maestro-cli crew setup validate'],
	'crew setup cancel': ['maestro-cli crew setup cancel'],
	'crew pushback list': ['maestro-cli crew pushback list --include-resolved'],
	'crew pushback approve': ['maestro-cli crew pushback approve <id> --reason "Agreed, ship it"'],
	'crew pushback override': ['maestro-cli crew pushback override <id> --reason "Deadline wins"'],
	'crew pushback guidance': [
		'maestro-cli crew pushback guidance <id> --reason "Split it into two PRs"',
	],
	'crew posture get': ['maestro-cli crew posture get --json'],
	'crew posture set': [
		'maestro-cli crew posture set --rigor full --autonomy strategic',
		'maestro-cli crew posture set --persona <slug> --clear',
	],
	'crew watchdog ack': ['maestro-cli crew watchdog ack <alert-id>'],
	'crew federation peers': ['maestro-cli crew federation peers --json'],
	'crew analytics quadrant': ['maestro-cli crew analytics quadrant --horizon 1q'],
	'crew analytics chemistry': ['maestro-cli crew analytics chemistry --horizon 1m --json'],
	'crew export review': ['maestro-cli crew export review --horizon 1q --output <path> --format md'],
	'crew export yearbook': [
		'maestro-cli crew export yearbook --horizon 1y --output <path> --format svg --theme light',
	],
	'crew packs list': ['maestro-cli crew packs list'],
	'crew packs opt-in': ['maestro-cli crew packs opt-in <pack-id>'],
	'crew packs opt-out': ['maestro-cli crew packs opt-out <pack-id>'],
	'crew models summary': ['maestro-cli crew models summary --lens taskShape --horizon 1m'],
	'crew models profile-set': [
		'maestro-cli crew models profile-set <model-key> --effort high --max-slices 4',
	],
	'crew models profile-reset': ['maestro-cli crew models profile-reset <model-key>'],
	'leaderboard-standing': ['maestro-cli leaderboard-standing --json'],
	'achievement-card': ['maestro-cli achievement-card --output ~/Desktop/achievements.png'],
	'federation paired': ['maestro-cli federation paired --json'],
	'federation unpair': ['maestro-cli federation unpair <station-id>'],
	'federation providers': ['maestro-cli federation providers <peer>'],
	'federation models': ['maestro-cli federation models <peer> claude-code'],
	'federation pair status': ['maestro-cli federation pair status --json'],
	'federation pair start': ['maestro-cli federation pair start --lan'],
	'federation pair stop': ['maestro-cli federation pair stop'],
	'federation pair import': ['maestro-cli federation pair import <invitation>'],
	'federation pair request': [
		'maestro-cli federation pair request <candidate-key> --name "Office Mac"',
	],
	'federation pair submit': ['maestro-cli federation pair submit <pin>'],
	'federation pair cancel': ['maestro-cli federation pair cancel'],
	'live tunnel-config': [
		'maestro-cli live tunnel-config --hostname maestro.example.com --token-file ./tunnel-token',
		'maestro-cli live tunnel-config --clear',
	],
	'live stable-link': ['maestro-cli live stable-link on'],
};

/** The command's path without the program name: `models server start`. */
export function commandPath(cmd: Command): string {
	const names: string[] = [];
	for (let node: Command | null = cmd; node && node.parent; node = node.parent) {
		names.unshift(node.name());
	}
	return names.join(' ');
}

/** The examples registered for one command path (empty when there are none). */
export function examplesFor(path: string): readonly string[] {
	return COMMAND_EXAMPLES[path] ?? [];
}

/** The block `--help` prints after a command's options. */
export function formatExamplesHelp(examples: readonly string[]): string {
	return `\nExamples:\n${examples.map((example) => `  ${example}`).join('\n')}\n`;
}

/** Attach each registered example to its command's `--help`, walking the whole tree. */
export function applyCommandExamples(program: Command): void {
	const visit = (cmd: Command): void => {
		const examples = examplesFor(commandPath(cmd));
		if (examples.length > 0) {
			cmd.addHelpText('after', formatExamplesHelp(examples));
		}
		for (const sub of cmd.commands) visit(sub as Command);
	};
	for (const sub of program.commands) visit(sub as Command);
}
