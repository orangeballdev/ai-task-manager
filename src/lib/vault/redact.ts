/**
 * Log redaction (docs/design/secrets-vault.md §7.3). Two layers:
 *
 *  - createRedactor(): a run-scoped set of the exact secret values handed to the run. Each
 *    value is matched raw and in the encodings it most often leaks in — base64 / base64url
 *    (at any byte alignment, so `user:pass` inside a Basic auth header is caught too),
 *    URL-encoded, JSON-escaped and hex — and replaced by `[secret:<name>]`.
 *  - redactKnownSecrets(): a pattern pass for well-known, high-confidence token shapes
 *    (GitHub/Slack/Stripe/OpenAI/Anthropic/AWS/Google/Meta tokens, JWTs, PEM private keys,
 *    Bearer/Basic auth headers, credentials in URLs), applied to every worker log line even
 *    when the run has no vault secrets. Deliberately no generic `password=…` rule: agent logs
 *    are full of code (`token = getToken()`), and mangling them would hurt more than help.
 *
 * Pure; unit-tested in vault-redact.test.ts.
 */

/** Values shorter than this aren't value-redacted (too many false positives) — and the store
 *  refuses to inject them. */
export const MIN_REDACTABLE_LENGTH = 8;
/** Encoded fragments shorter than this aren't matched. */
const MIN_FRAGMENT_LENGTH = 8;

export const REDACTED = "[redacted]";

export function secretPlaceholder(name: string): string {
  return `[secret:${name}]`;
}

/** The base64 fragments of `value` that appear whatever the bytes around it are. */
function base64Fragments(value: Buffer): string[] {
  const out: string[] = [];
  for (let shift = 0; shift < 3; shift++) {
    const total = shift + value.length;
    const encoded = Buffer.concat([Buffer.alloc(shift), value]).toString("base64").replace(/=+$/, "");
    // Characters fully inside the value's bits: from ceil(8*shift/6), up to floor(8*total/6).
    const start = Math.ceil((8 * shift) / 6);
    const end = Math.floor((8 * total) / 6);
    const core = encoded.slice(start, end);
    if (core.length >= MIN_FRAGMENT_LENGTH) out.push(core);
  }
  // The exact, padded encoding of the value alone (start of a blob).
  out.push(value.toString("base64"));
  return out;
}

/** Every form of `value` worth looking for. */
export function secretVariants(value: string): string[] {
  const variants = new Set<string>();
  variants.add(value);
  const bytes = Buffer.from(value, "utf8");
  for (const b64 of base64Fragments(bytes)) {
    variants.add(b64);
    variants.add(b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  }
  try {
    variants.add(encodeURIComponent(value));
    variants.add(encodeURIComponent(value).replace(/%20/g, "+"));
  } catch {
    // Lone surrogates can't be URL-encoded; nothing to add.
  }
  variants.add(JSON.stringify(value).slice(1, -1));
  // A JSON string embedded in another JSON string (double-escaped).
  variants.add(JSON.stringify(JSON.stringify(value).slice(1, -1)).slice(1, -1));
  const hex = bytes.toString("hex");
  variants.add(hex);
  variants.add(hex.toUpperCase());
  return [...variants].filter((v) => v.length >= MIN_FRAGMENT_LENGTH);
}

export interface Redactor {
  /** Registers a secret value. Returns false when it's too short to redact safely. */
  add(name: string, value: string): boolean;
  /** Replaces every registered value (and its encodings), then well-known token shapes. */
  redact(text: string): string;
  /** How many values are registered. */
  readonly size: number;
}

export function createRedactor(opts: { patterns?: boolean } = {}): Redactor {
  const patterns = opts.patterns !== false;
  // needle → placeholder, kept sorted longest first so a secret containing another is
  // replaced whole.
  const needles = new Map<string, string>();
  let sorted: [string, string][] = [];
  let names = 0;
  return {
    add(name, value) {
      if (typeof value !== "string" || value.length < MIN_REDACTABLE_LENGTH) return false;
      const placeholder = secretPlaceholder(name);
      for (const v of secretVariants(value)) if (!needles.has(v)) needles.set(v, placeholder);
      // Each line of a multi-line value (a PEM key, a JSON credentials file) on its own too.
      for (const line of value.split(/\r?\n/)) {
        const t = line.trim();
        if (t.length >= 16 && !needles.has(t)) needles.set(t, placeholder);
      }
      sorted = [...needles.entries()].sort((a, b) => b[0].length - a[0].length);
      names++;
      return true;
    },
    redact(text) {
      if (typeof text !== "string" || text.length === 0) return text;
      let out = text;
      for (const [needle, placeholder] of sorted) {
        if (out.includes(needle)) out = out.split(needle).join(placeholder);
      }
      return patterns ? redactKnownSecrets(out) : out;
    },
    get size() {
      return names;
    },
  };
}

const KNOWN_SECRET_RULES: Array<[RegExp, string]> = [
  // PEM private keys (whole block, or to the end of the text when it's cut off).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, `-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`],
  // Authorization headers: Bearer / Basic / Token / Bot <credential>.
  [/\b(Authorization\s*["']?\s*[:=]\s*["']?\s*(?:Bearer|Basic|Token|Bot)\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`],
  [/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/-]{12,}=*/g, `$1${REDACTED}`],
  // Other credential headers.
  [/\b((?:X-Api-Key|Api-Key|X-Auth-Token|Private-Token|X-Goog-Api-Key)\s*["']?\s*:\s*["']?)[^\s"',]+/gi, `$1${REDACTED}`],
  // user:password@host in URLs (the scheme is bounded: unbounded, a long run of "a.a.a." takes quadratic time).
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/:@'"]+:[^\s/@'"]+@/gi, `$1${REDACTED}@`],
  // Credentials in query strings.
  [/([?&](?:access_token|refresh_token|id_token|client_secret|api_?key|apikey|password|passwd)=)[^&\s"'#]+/gi, `$1${REDACTED}`],
  // Provider token formats.
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,})/g, REDACTED],
  [/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, REDACTED],
  [/\bwhsec_[A-Za-z0-9+/=]{16,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\b(aws_secret_access_key\s*["']?\s*[:=]\s*["']?)[A-Za-z0-9/+=]{40}/gi, `$1${REDACTED}`],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [/\bya29\.[0-9A-Za-z._-]{20,}/g, REDACTED],
  [/\bEAA[A-Za-z0-9]{40,}/g, REDACTED],
  [/\b(?:npm_|hf_|tm_live_|tm_mcp_|ntn_|secret_)[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, REDACTED],
  // JWTs.
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
];

/** Masks well-known credential shapes in `text`. Best effort; see the module comment. */
export function redactKnownSecrets(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;
  for (const [pattern, replacement] of KNOWN_SECRET_RULES) out = out.replace(pattern, replacement);
  return out;
}

/** Whether `text` contains any of `values` (raw) — used to warn about secrets pasted into task text. */
export function containsSecretValue(text: string | null | undefined, values: string[]): boolean {
  if (!text) return false;
  return values.some((v) => v.length >= MIN_REDACTABLE_LENGTH && text.includes(v));
}
