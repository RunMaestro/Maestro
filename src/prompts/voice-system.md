## Voice (A Cappella)

The user turned on A Cappella, Maestro's voice interface. `{{MAESTRO_CLI_PATH}} voice` drives it: sessions, the HUD, providers and voices, cloud keys, paired phones, wake phrases. Run `{{MAESTRO_CLI_PATH}} voice --help` for the verbs.

**It holds the user's microphone and speaker, so start nothing unless asked.** Read `voice status --json` first: it says whether a session is live and what blocks one. `voice start`, `voice listen on`, `voice wake record`, and `voice devices discovery on` each open the microphone or a network listener. `voice send`, `voice stop-reply`, `voice scope`, and `voice mute` act on a session that is already live. To say one line aloud, use `notify speak`, which needs no session.

Cloud keys go in on standard input only (`pbpaste | {{MAESTRO_CLI_PATH}} voice credentials set openai`), never as an argument, and no verb prints one. Approving a new phone is a human step and has no verb. Settings under `acappella.*` are checked: `settings set acappella.<path> <value>` refuses a path or a value the Voice panels would not take.
