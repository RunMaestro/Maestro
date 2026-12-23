/**
 * Secret redaction - the ONE implementation (pure, bundle-safe).
 *
 * Several surfaces persist or display text that may carry a credential: the
 * agent-run ledger stores prompts, Send Feedback echoes a failed provider's
 * output, and Computer History stores whatever text was on screen. Each used to
 * carry its own regex list, and each list had holes the others had closed
 * (one knew `github_pat_`, another knew `AKIA`, none knew card numbers). This
 * module is the union, and every caller routes through it.
 *
 * Output shape: each match becomes a typed placeholder so a reader can tell
 * WHAT was removed without seeing it:
 *
 * - `[REDACTED_API_KEY]`        provider keys and tokens (sk-, xai-, ghp_, github_pat_, xox*-;
 *                               GitHub tokens are their own kind so a caller can relabel them)
 * - `[REDACTED_AWS_ACCESS_KEY]` AWS access key ids (AKIA..., ASIA...)
 * - `[REDACTED_BEARER_TOKEN]`   the token after `Bearer `
 * - `[REDACTED_CREDIT_CARD]`    13-19 digit runs that pass the Luhn check
 * - `[REDACTED_SECRET]`         key=value secrets, private key blocks, JWTs,
 *                               and (opt-in) long hex blobs
 * - `[REDACTED_CARD_DETAIL]`    (opt-in) a card's security code, expiry or PIN
 * - `[REDACTED_SHARE_LINK]`     (opt-in) a link that opens a shared secret
 *
 * For key=value and Bearer matches the key / `Bearer ` prefix is kept, so the
 * text still reads (`password: [REDACTED_SECRET]`). A caller that needs one
 * opaque placeholder for every match (the agent-run ledger) passes
 * `placeholder`, which replaces the WHOLE match, key included.
 */

/** Which family a redacted span belonged to. */
export type SecretKind =
	| 'api_key'
	| 'github_token'
	| 'aws_access_key'
	| 'bearer'
	| 'credit_card'
	| 'one_time_code'
	| 'card_detail'
	| 'share_link'
	| 'secret';

export const SECRET_PLACEHOLDERS: Readonly<Record<SecretKind, string>> = {
	api_key: '[REDACTED_API_KEY]',
	// GitHub tokens are API keys by default; a caller can label them apart.
	github_token: '[REDACTED_API_KEY]',
	aws_access_key: '[REDACTED_AWS_ACCESS_KEY]',
	bearer: '[REDACTED_BEARER_TOKEN]',
	credit_card: '[REDACTED_CREDIT_CARD]',
	one_time_code: '[REDACTED_CODE]',
	card_detail: '[REDACTED_CARD_DETAIL]',
	share_link: '[REDACTED_SHARE_LINK]',
	secret: '[REDACTED_SECRET]',
};

export interface RedactSecretsOptions {
	/**
	 * Replace every match (including a key=value key and the `Bearer ` prefix)
	 * with this one string. Overrides `labels`.
	 */
	placeholder?: string;
	/** Per-kind placeholder overrides; the kept prefix behavior is unchanged. */
	labels?: Partial<Record<SecretKind, string>>;
	/**
	 * Also redact bare hex runs of 40+ characters. Off by default: a git SHA is
	 * exactly 40 hex characters, and a recall store full of `[REDACTED_SECRET]`
	 * where commit ids used to be is worse than useless. The agent-run ledger,
	 * which stores prompts rather than screens, opts in.
	 */
	hexBlobs?: boolean;
	/**
	 * Also redact one-time codes in prose ("Your code is 123456", "123456 is
	 * your login code", "G-123456"). Off by default: a 4-8 digit number near
	 * the word "code" is common in ordinary text. Computer History opts in,
	 * because a screen full of SMS and email is exactly where they appear.
	 */
	oneTimeCodes?: boolean;
	/**
	 * Also redact passwords given in prose ("The password for the files is:
	 * juniper-meadow-59", "my passphrase was 'x'"). The key=value rule only sees
	 * `password: X`. Off by default for the same reason as `oneTimeCodes`;
	 * Computer History opts in, because chat and email are where people hand
	 * each other passwords.
	 */
	prosePasswords?: boolean;
	/**
	 * Also redact what goes with a card number: the security code, the expiry
	 * date, a PIN. Off by default: "exp 12/27" is ordinary text in most places.
	 */
	cardDetails?: boolean;
	/**
	 * Also redact links that open a shared secret (1Password, Bitwarden Send,
	 * One-Time Secret, Password Pusher). Holding the link is holding the secret.
	 */
	shareLinks?: boolean;
}

export interface RedactSecretsResult {
	text: string;
	/** True when at least one span was replaced. */
	redacted: boolean;
}

interface Rule {
	kind: SecretKind;
	pattern: RegExp;
	/**
	 * Index of the capture group holding a prefix to keep (key + separator, or
	 * `Bearer `). Absent = the whole match is the secret.
	 */
	keepGroup?: number;
	/**
	 * Extra check on the match; false = leave it alone. `groups` are the
	 * rule's capture groups, so a rule can judge the value apart from its key.
	 */
	accept?: (match: string, groups: readonly unknown[]) => boolean;
}

/** Luhn checksum over a digit string. */
export function passesLuhn(digits: string): boolean {
	let sum = 0;
	let double = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let d = digits.charCodeAt(i) - 48;
		if (d < 0 || d > 9) return false;
		if (double) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
		double = !double;
	}
	return sum % 10 === 0;
}

function isCardNumber(match: string): boolean {
	const digits = match.replace(/[ -]/g, '');
	if (digits.length < 13 || digits.length > 19) return false;
	// A run of one repeated digit (0000 0000 0000 0) passes Luhn trivially.
	if (/^(\d)\1+$/.test(digits)) return false;
	return passesLuhn(digits);
}

/**
 * Ordered: wider shapes first so a narrower rule never splits a span a wider
 * one owns (a JWT contains dots a key=value value would stop at; a key=value
 * value may itself look like an `sk-` key).
 */
const RULES: readonly Rule[] = [
	// PEM private key blocks. A block cut off by a capture cap (no END line)
	// is redacted through the end of the text.
	{
		kind: 'secret',
		pattern:
			/-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY-----|$)/g,
	},
	// JSON Web Tokens: three base64url segments, the first a JSON header.
	// Each segment is matched ATOMICALLY (`(?=(x+))\1`: a lookahead never gives
	// characters back) and bounded, because the segment class contains `-`,
	// which is also a word boundary: on `eyJ-eyJ-eyJ-...` a backtracking
	// `[...]{8,}\.` restarted at every `eyJ` and rescanned to the end (O(n^2)).
	{
		kind: 'secret',
		pattern:
			/\beyJ(?=([A-Za-z0-9_-]{8,512}))\1\.(?=([A-Za-z0-9_-]{8,16384}))\2\.(?=([A-Za-z0-9_-]{8,4096}))\3/g,
	},
	// `Bearer <token>`, with or without an `Authorization:` header in front.
	{
		kind: 'bearer',
		pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
		keepGroup: 1,
	},
	// key=value / key: value secrets, including prefixed env names
	// (OPENAI_API_KEY, access_token, aws_secret_access_key) and quoted values.
	// An unquoted value stops at `&` so a query string keeps its other params.
	// The name prefix is BOUNDED (4 parts of up to 32 chars): unbounded, it
	// matched the whole of `a-a-a-...` from every word boundary and then
	// backtracked, which is quadratic on a 64 KB snapshot.
	{
		kind: 'secret',
		pattern:
			/\b((?:[A-Za-z][A-Za-z0-9]{0,31}[_-]){0,4}(?:api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|token|password|passwd|pwd)["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;&]+)/gi,
		keepGroup: 1,
	},
	// Provider key prefixes.
	{ kind: 'api_key', pattern: /\b(?:sk|rk)-[A-Za-z0-9][A-Za-z0-9_-]{15,}/g },
	// xAI (Grok) keys: `xai-` and an alphanumeric run of 20 or more.
	// Alphanumeric only, so a kebab word such as `xai-sdk` or `xai-grok-cli`
	// stays readable.
	{ kind: 'api_key', pattern: /\bxai-[A-Za-z0-9]{20,}\b/g },
	{ kind: 'github_token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g },
	{ kind: 'github_token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
	{ kind: 'api_key', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
	// AWS access key ids (long-term AKIA, temporary ASIA).
	{ kind: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
	// Card numbers: 13-19 digits, optionally grouped by spaces or dashes.
	{
		kind: 'credit_card',
		pattern: /\b\d(?:[ -]?\d){12,18}\b/g,
		accept: isCardNumber,
	},
];

const HEX_BLOB_RULE: Rule = { kind: 'secret', pattern: /\b[A-Fa-f0-9]{40,}\b/g };

/** "your status code", "your zip code": codes that are data, not credentials. */
const NOT_AUTH_CODE_WORD =
	'(?!(?:status|exit|error|zip|postal|area|country|promo|coupon|discount|source|response|return|tracking|reference|qr|bar)\\b)';
/**
 * Up to three words between "your" and "code": "your Uber code", "your one-time
 * code", "your Luma sign-in code", "your Amex SafeKey Verification Code". A
 * word may carry one hyphen, each part bounded, so the rule stays linear.
 */
const CODE_FILLER = `(?:\\s{1,3}${NOT_AUTH_CODE_WORD}[A-Za-z]{1,20}(?:-[A-Za-z]{1,20})?){0,3}`;
const CODE_KEYWORD = `(?:(?:verification|security|login|sign[- ]?in|confirmation|access|auth(?:entication)?|one[- ]time|2fa|mfa|device|user|activation|pairing|your${CODE_FILLER})\\s{1,3}code|(?:one[- ]time|temporary|verification|security|login)\\s{1,3}(?:password|pin)|passcode|otp)`;

/** A device-login code ("WDJB-MJHT"): upper case, checked case-sensitively. */
const DEVICE_CODE = /[A-Z0-9]{3,6}-[A-Z0-9]{3,6}$/;

/** Every gap is bounded, so each rule is linear on any input. */
const ONE_TIME_CODE_RULES: readonly Rule[] = [
	// "verification code: 123-456", "Your Uber code is 1234", "passcode 1234".
	// A bare "code" needs a qualifier, so "exit code 1234" and "status code
	// 4040" in a terminal or log stay readable. The gap never crosses a
	// sentence end, so "sign-in code. Your zip code is 78701" keeps the zip,
	// and that bound lets it reach "one-time code to use your Amex is 123456".
	{
		kind: 'one_time_code',
		pattern: new RegExp(
			`\\b(${CODE_KEYWORD}\\b[^\\d\\n.!?]{0,30}?)\\b(\\d{3}[- ]?\\d{3}|\\d{4,8})\\b`,
			'gi'
		),
		keepGroup: 1,
	},
	// "Your device code is WDJB-MJHT". Same sentence-bounded gap.
	{
		kind: 'one_time_code',
		pattern: new RegExp(
			`\\b(${CODE_KEYWORD}\\b[^\\n.!?]{0,20}?)\\b([A-Z0-9]{3,6}-[A-Z0-9]{3,6})\\b`,
			'gi'
		),
		keepGroup: 1,
		accept: (match) => DEVICE_CODE.test(match),
	},
	// "123456 is your Instagram code".
	{
		kind: 'one_time_code',
		pattern: new RegExp(
			`\\b\\d{4,8}(?=\\s{1,3}is\\s{1,3}your${CODE_FILLER}\\s{1,3}(?:code|passcode|otp|pin)\\b)`,
			'gi'
		),
	},
	// Google's "G-123456".
	{ kind: 'one_time_code', pattern: /\bG-\d{6}\b/g },
];

const PLACEHOLDER_PREFIX = '[REDACTED_';

/**
 * Whether the word after "password ... is" is a password rather than prose
 * ("your password is incorrect", "is case-sensitive"). A quoted value always
 * counts; a bare one needs a digit or a symbol other than a hyphen, so plain
 * words and hyphenated words stay readable. A link is never the password.
 */
function looksLikePasswordValue(raw: string): boolean {
	if (raw.startsWith(PLACEHOLDER_PREFIX)) return false;
	if (/^["'].*["']$/.test(raw)) return raw.length > 2;
	if (raw.length < 6 || /^https?:/i.test(raw)) return false;
	return /\d/.test(raw) || /[^A-Za-z0-9-]/.test(raw);
}

/**
 * "The password for all three files is: X", "passphrase was 'x'", "PW = x".
 * The gap between the keyword and "is" stays inside one clause (no newline,
 * sentence end, `:` or `=`) and is bounded, so the rule is linear.
 */
const PROSE_PASSWORD_RULE: Rule = {
	kind: 'secret',
	pattern:
		/\b((?:pass(?:word|phrase)|passwd|pw)\b[^\n.!?:=]{0,40}?(?:\s(?:is|was)\b\s{0,3}:?|[:=])\s{0,3})("[^"\r\n]{1,128}"|'[^'\r\n]{1,128}'|[^\s"',;]{0,127}[^\s"',;.!?)\]])/gi,
	keepGroup: 1,
	accept: (_match, groups) => typeof groups[1] === 'string' && looksLikePasswordValue(groups[1]),
};

/** Labels and gaps are bounded and stay on one line, so each rule is linear. */
const CARD_DETAIL_RULES: readonly Rule[] = [
	{
		kind: 'card_detail',
		pattern:
			/\b((?:cvv2?|cvc2?|csc|cid|(?:card )?security code|card verification (?:code|value|number))\b[^\d\n]{0,20})\d{3,4}\b/gi,
		keepGroup: 1,
	},
	{
		kind: 'card_detail',
		pattern:
			/\b((?:exp|expires|expiry|expiration|valid (?:thru|through|until))\b[^\d\n]{0,20})(?:0?[1-9]|1[0-2])\s?[/-]\s?(?:20)?\d{2}\b/gi,
		keepGroup: 1,
	},
	{ kind: 'card_detail', pattern: /\b(PIN\b[^\d\n]{0,15})\d{4,8}\b/g, keepGroup: 1 },
];

const SHARE_LINK_RULE: Rule = {
	kind: 'share_link',
	pattern:
		/\bhttps?:\/\/(?:share\.1password\.(?:com|ca|eu)|send\.bitwarden\.com|vault\.bitwarden\.(?:com|eu)\/#\/send|(?:[a-z]{2}\.)?onetimesecret\.com\/secret|(?:[a-z]{2}\.)?pwpush\.com)\/[^\s"'<>)\]]*/gi,
};

/**
 * Text about to leave for another model or machine: everything the screen rules
 * catch, plus card details and secret share links. A password given as plain
 * words ("the password is swordfish") still passes: no rule can tell it from prose.
 */
export const OUTBOUND_REDACTION_OPTIONS: Readonly<RedactSecretsOptions> = {
	oneTimeCodes: true,
	prosePasswords: true,
	cardDetails: true,
	shareLinks: true,
};

/**
 * The options a screen recorder uses: everything on by default, plus the
 * prose rules that are too eager for prompts and logs but right for SMS,
 * chat, and email. Computer History redacts captured text and its digests
 * with this.
 */
export const SCREEN_REDACTION_OPTIONS: Readonly<RedactSecretsOptions> = {
	oneTimeCodes: true,
	prosePasswords: true,
};

/**
 * Version of the screen rules. Bump it when a rule change should reach text
 * Computer History already stored: the store is re-redacted once per version
 * (`redactStoredSegments` in `src/shared/computer-history/reredact.ts`).
 */
export const SCREEN_REDACTION_VERSION = 2;

// ReDoS audit (every rule is exercised on 64 KB adversarial inputs in
// redactSecrets.test.ts): the remaining unbounded quantifiers either start at
// a fixed literal and succeed by consuming their run (`sk-`, `xai-`, `ghp_`,
// `xox*-`, `Bearer`, hex), or are bounded (`{12,18}` card digits, PEM name parts).

/**
 * Replace secret-shaped spans in `text`. Pure; never throws on any string.
 * Empty input returns unchanged with `redacted: false`.
 */
export function redactSecrets(
	text: string,
	options: RedactSecretsOptions = {}
): RedactSecretsResult {
	if (!text) return { text, redacted: false };
	const rules = [
		// First: a link's own token must not be half-eaten by a narrower rule.
		...(options.shareLinks ? [SHARE_LINK_RULE] : []),
		...RULES,
		...(options.hexBlobs ? [HEX_BLOB_RULE] : []),
		...(options.prosePasswords ? [PROSE_PASSWORD_RULE] : []),
		...(options.cardDetails ? CARD_DETAIL_RULES : []),
		...(options.oneTimeCodes ? ONE_TIME_CODE_RULES : []),
	];
	let out = text;
	let redacted = false;
	for (const rule of rules) {
		out = out.replace(rule.pattern, (match: string, ...groups: unknown[]) => {
			if (rule.accept && !rule.accept(match, groups)) return match;
			redacted = true;
			if (options.placeholder !== undefined) return options.placeholder;
			const label = options.labels?.[rule.kind] ?? SECRET_PLACEHOLDERS[rule.kind];
			if (rule.keepGroup !== undefined) {
				const kept = groups[rule.keepGroup - 1];
				return `${typeof kept === 'string' ? kept : ''}${label}`;
			}
			return label;
		});
	}
	return { text: out, redacted };
}
