/**
 * The publisher integration check, reproduced from your own machine
 * (https://docs.crawlclick.com/publishers/integration-check/). It requests one path on your public
 * host twice, as GPTBot and as a browser, and reports `ready` when the crawler probe came through
 * CrawlClick (`X-Crawlclick: served`, `Cache-Control` with `private` and `no-store`) and the browser
 * probe did not, both with a status below 500.
 *
 * It tests routing only. `X-Crawlclick: served` does not mean a crawler was verified or a block was
 * inserted: your machine is not on OpenAI's published ranges, so the proxy treats this probe as a
 * spoof suspect, relays the page unchanged and bills nothing.
 */
import { defaultFetch, type FetchLike } from './internal.js';

export const CRAWLER_PROBE_UA = 'GPTBot/1.2 (+https://openai.com/gptbot)';
export const HUMAN_PROBE_UA = 'Mozilla/5.0 (crawlclick integration check)';
const ACCEPT = 'text/html,application/xhtml+xml';
const READY_MESSAGE = 'Worker routing and fail-safe human bypass are visible from the public Internet';
const NOT_READY_MESSAGE =
  'The public route is not ready; confirm the Worker route and current one-time credentials';

export interface ProbeResult {
  status: number;
  /** `X-Crawlclick` is exactly `served`. */
  crawlclick_routed: boolean;
  /** `Cache-Control`, lower-cased, contains both `private` and `no-store`. */
  cache_safe: boolean;
}

/** The same shape the console's check returns. */
export interface IntegrationCheckResult {
  host: string;
  path: string;
  ready: boolean;
  crawler: ProbeResult;
  human: ProbeResult;
  message: string;
  /** Unix seconds. */
  checked_at: number;
}

export class IntegrationCheckError extends Error {
  override readonly name = 'IntegrationCheckError';
}

/** The path rules the console applies: starts with `/`, not `//`, no `#` or controls, ≤ 2 048. */
export function isValidCheckPath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.includes('#') &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(path) &&
    path.length <= 2048
  );
}

/** Accepts `www.example.com` or a URL; returns the lower-cased host (with port, if any). */
export function normaliseHost(site: string): string {
  const trimmed = site.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new IntegrationCheckError(`not a host: ${site}`);
  }
  if (!url.host) throw new IntegrationCheckError(`not a host: ${site}`);
  return url.host.toLowerCase();
}

export interface IntegrationCheckOptions {
  /** Default `/`. Choose a path your origin answers with 200. */
  path?: string;
  /** Per-probe timeout. Default 12 000 ms. */
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Unix milliseconds. Default `Date.now`. */
  now?: () => number;
}

export function readProbe(response: Pick<Response, 'status' | 'headers'>): ProbeResult {
  const cacheControl = (response.headers.get('cache-control') ?? '').toLowerCase();
  return {
    status: response.status,
    crawlclick_routed: response.headers.get('x-crawlclick') === 'served',
    cache_safe: cacheControl.includes('private') && cacheControl.includes('no-store'),
  };
}

/**
 * Run the check. Rejects with `IntegrationCheckError` for an invalid path or when a probe cannot
 * complete (TLS failure, timeout, malformed response), where the console would answer `502`.
 */
export async function integrationCheck(site: string, options: IntegrationCheckOptions = {}): Promise<IntegrationCheckResult> {
  const host = normaliseHost(site);
  const path = options.path ?? '/';
  if (!isValidCheckPath(path)) throw new IntegrationCheckError(`invalid path: ${JSON.stringify(path)}`);
  const fetchImpl = options.fetch ?? defaultFetch();
  const url = `https://${host}${path}`;

  const probe = async (userAgent: string): Promise<ProbeResult> => {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { 'user-agent': userAgent, accept: ACCEPT },
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
      });
      const result = readProbe(response);
      await response.body?.cancel().catch(() => {});
      return result;
    } catch (error) {
      throw new IntegrationCheckError(`probe as ${userAgent} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const crawler = await probe(CRAWLER_PROBE_UA);
  const human = await probe(HUMAN_PROBE_UA);
  const ready =
    crawler.crawlclick_routed && crawler.cache_safe && crawler.status < 500 && !human.crawlclick_routed && human.status < 500;
  return {
    host,
    path,
    ready,
    crawler,
    human,
    message: ready ? READY_MESSAGE : NOT_READY_MESSAGE,
    checked_at: Math.floor((options.now ?? Date.now)() / 1000),
  };
}
