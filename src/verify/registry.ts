/**
 * The CrawlClick crawler registry (https://docs.crawlclick.com/crawlers.json): every AI agent the
 * CrawlClick API identifies, with its user-agent tokens, crawl phase, ad eligibility and the
 * sources that can verify it. Matching follows the API's `match_user_agent` and
 * `match_signature_agent` exactly. A match is a claim, not an identity: verify it with published
 * IP ranges, reverse DNS or a Web Bot Auth signature.
 */
import { defaultFetch, isRecord, type FetchLike } from '../internal.js';

export const REGISTRY_URL = 'https://docs.crawlclick.com/crawlers.json';

export type Phase = 'training' | 'search_index' | 'user_live' | 'agentic' | 'unknown';

/** The phases in which CrawlClick's policy allows a placement at all. Training never is. */
export const AD_ELIGIBLE_PHASES: readonly Phase[] = ['search_index', 'user_live', 'agentic'];

export interface RegistryAgent {
  id: string;
  /** The API's internal vendor name, e.g. `OpenAi`. Compare case-insensitively. */
  vendor: string;
  product: string;
  phase: Phase;
  /** Necessary, never sufficient, for a placement. */
  ad_eligible: boolean;
  /** Lower-case substrings of the User-Agent; any one matching is enough. */
  ua_match: string[];
  /** Hostname suffixes, each starting with a dot, for forward-confirmed reverse DNS. */
  rdns_suffixes: string[];
  ip_range_source: string | null;
  supports_signature: boolean;
  signature_agent: string | null;
  key_directory: string | null;
  docs: string;
}

export interface Registry {
  /** `YYYY-MM-DD`: when the registry was last checked against vendor documentation. */
  last_reviewed: string;
  /** In registry order, most specific first. Never sort before matching. */
  agents: RegistryAgent[];
}

/** Validate a parsed `crawlers.json` document. Throws on a shape the SDK cannot use. */
export function parseRegistry(doc: unknown): Registry {
  if (!isRecord(doc) || !Array.isArray(doc.agents) || typeof doc.last_reviewed !== 'string') {
    throw new Error('not a CrawlClick crawler registry: expected {"last_reviewed", "agents": [...]}');
  }
  for (const agent of doc.agents as unknown[]) {
    if (!isRecord(agent) || typeof agent.id !== 'string' || !Array.isArray(agent.ua_match)) {
      throw new Error('registry agent entry is malformed');
    }
    if (typeof agent.signature_agent !== 'string') agent.signature_agent = null;
    if (typeof agent.key_directory !== 'string') agent.key_directory = null;
    if (typeof agent.ip_range_source !== 'string') agent.ip_range_source = null;
    if (!Array.isArray(agent.rdns_suffixes)) agent.rdns_suffixes = [];
    if (typeof agent.supports_signature !== 'boolean') agent.supports_signature = false;
  }
  return doc as unknown as Registry;
}

/** Fetch the registry. Cache it and refresh daily or weekly; it changes rarely. */
export async function loadRegistry(options: { url?: string; fetch?: FetchLike } = {}): Promise<Registry> {
  const fetchImpl = options.fetch ?? defaultFetch();
  const response = await fetchImpl(options.url ?? REGISTRY_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`registry: HTTP ${response.status}`);
  return parseRegistry(await response.json());
}

export function findAgent(registry: Registry, id: string): RegistryAgent | undefined {
  return registry.agents.find((agent) => agent.id === id);
}

/** First agent, in registry order, with a `ua_match` token anywhere in the lower-cased User-Agent. */
export function matchUserAgent(registry: Registry, userAgent: string | null | undefined): RegistryAgent | undefined {
  const hay = (userAgent ?? '').toLowerCase();
  if (!hay) return undefined;
  return registry.agents.find((agent) => agent.ua_match.some((token) => hay.includes(token)));
}

/**
 * The URL in a `Signature-Agent` header, unquoted, without trailing slashes, lower-cased. Reads the
 * first member of either spelling: the plain quoted URL (`"https://chatgpt.com"`) or the labelled
 * dictionary form (`g="https://agent.bot.goog"`).
 */
export function parseSignatureAgent(header: string | null | undefined): string {
  const first = (header ?? '').split(',')[0]?.trim() ?? '';
  const eq = first.indexOf('=');
  let value = eq >= 0 && !/[":]/.test(first.slice(0, eq)) ? first.slice(eq + 1).trim() : first;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

/** The agent whose `signature_agent` equals a `Signature-Agent` value, case-insensitively. */
export function matchSignatureAgent(registry: Registry, header: string | null | undefined): RegistryAgent | undefined {
  const named = parseSignatureAgent(header);
  if (!named) return undefined;
  return registry.agents.find(
    (agent) => agent.signature_agent !== null && agent.signature_agent.replace(/\/+$/, '').toLowerCase() === named,
  );
}

/** Request headers, as a WHATWG `Headers` or a plain object (any key case). */
export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

export function headerValue(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() !== lower || value === undefined) continue;
    return Array.isArray(value) ? value.join(', ') : value;
  }
  return undefined;
}

/**
 * The agent a request claims to be: the User-Agent first, in registry order; then, only when the
 * User-Agent names no agent and both `Signature` and `Signature-Input` are present, the
 * `Signature-Agent` header.
 */
export function claimedAgent(registry: Registry, headers: HeaderSource): RegistryAgent | undefined {
  const byUa = matchUserAgent(registry, headerValue(headers, 'user-agent'));
  if (byUa) return byUa;
  if (!headerValue(headers, 'signature') || !headerValue(headers, 'signature-input')) return undefined;
  return matchSignatureAgent(registry, headerValue(headers, 'signature-agent'));
}
