/**
 * jq filter syntax examples for the FilePreview JSON/JSONL filter help popup.
 * Kept in a zero-dependency module so `FilePreview` can render the help list
 * while lazy-loading `JsonlViewer` and its jq runtime on demand.
 */
export const SYNTAX_EXAMPLES = [
	{ expr: '.', desc: 'Identity (show full object)' },
	{ expr: '.fieldName', desc: 'Extract a field' },
	{ expr: '.foo.bar', desc: 'Nested field access' },
	{ expr: '.[0]', desc: 'Array index' },
	{ expr: '.[]', desc: 'Iterate all elements' },
	{ expr: 'select(.type == "error")', desc: 'Filter by field value' },
	{ expr: 'select(.msg | contains("fail"))', desc: 'Filter by substring' },
	{ expr: 'select(.status >= 400)', desc: 'Numeric comparison' },
	{ expr: 'select(.a and .b)', desc: 'Boolean AND' },
	{ expr: '.timestamp, .message', desc: 'Multiple fields' },
	{ expr: 'keys', desc: 'Show object keys' },
	{ expr: 'length', desc: 'Object/array/string length' },
	{ expr: 'has("field")', desc: 'Check field existence' },
	{ expr: '.msg | test("err.*")', desc: 'Regex match' },
	{ expr: '.items | sort_by(.name)', desc: 'Sort array by key' },
	{ expr: '.tags | unique', desc: 'Deduplicate array' },
] as const;
