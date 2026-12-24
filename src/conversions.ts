/**
 * Conversion postback: `POST https://api.crawlclick.com/v1/conversions` with a `cck_…` key.
 *
 * Applies to clicks from the CrawlClick Earn app, which arrive on your landing page with a
 * `cc_click` query parameter (32 hexadecimal characters). Keep it with the visitor, and when they
 * convert, report it from your server. The route is idempotent per click id, so retries are safe:
 * this client retries network errors, `429`, `500` and `503` with exponential backoff (five attempts
 * by default) and never retries `400`, `401` or `404`. Every `202` is final; a missing,
 * unknown or unreadable status resolves as `accepted`.
 *
 * Status: built, not yet open. Until the Earn channel is enabled, the route answers
 * `404 {"code": "not_found"}` for every request, which this client raises as `CrawlClickApiError`.
 * See https://docs.crawlclick.com/advertisers/conversions/.
 */
import { CrawlClickApiError } from './errors.js';
import { defaultFetch, isRecord, parseJson, requireEnv, systemClock, trimTrailingSlashes, type Clock, type FetchLike } from './internal.js';

/** The query parameter CrawlClick adds to the landing URL. */
export const CLICK_PARAM = 'cc_click';
export const CONVERSION_KEY_ENV = 'CRAWLCLICK_CONVERSION_KEY';
export const DEFAULT_API_BASE_URL = 'https://api.crawlclick.com';

const CLICK = /^[0-9a-fA-F]{32}$/;

/** Whether a value is a CrawlClick click id: 32 hexadecimal characters (surrounding space ignored). */
export function isClickId(value: unknown): value is string {
  return typeof value === 'string' && CLICK.test(value.trim());
}

/**
 * Read `cc_click` from a landing URL, its query string or its search params. Returns the click id,
 * trimmed, or null when it is absent or malformed. Clicks without it did not come from the Earn app.
 */
export function captureClickId(from: string | URL | URLSearchParams): string | null {
  let params: URLSearchParams;
  if (from instanceof URLSearchParams) params = from;
  else if (from instanceof URL) params = from.searchParams;
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(from)) params = new URL(from).searchParams;
  else {
    // A path with a query (`/p?cc_click=…#top`) or a bare query string (`?cc_click=…`, `cc_click=…`).
    const noFragment = from.split('#')[0] ?? '';
    const at = noFragment.indexOf('?');
    params = new URLSearchParams(at >= 0 ? noFragment.slice(at + 1) : noFragment);
  }
  const value = params.get(CLICK_PARAM);
  return isClickId(value) ? value.trim() : null;
}

/**
 * The answer for a reported click. `accepted`, `pending` and `duplicate` are all `202` and all
 * final: you are done with that click (a pending conversion is retried by CrawlClick for 30 days).
 * `unknown_click` is `404 {"status": "unknown_click"}`: not a click id, or another advertiser's.
 */
export type ConversionStatus = 'accepted' | 'pending' | 'duplicate' | 'unknown_click';

export class ConversionNotDeliveredError extends Error {
  override readonly name = 'ConversionNotDeliveredError';
  constructor(
    readonly attempts: number,
    readonly lastStatus: number,
  ) {
    super(`conversion not delivered after ${attempts} attempts (last status ${lastStatus || 'network error'})`);
  }
}

export interface ConversionsClientOptions {
  /** Your `cck_…` conversion key. Keep it server-side. */
  conversionKey: string;
  /** Default `https://api.crawlclick.com`. */
  baseUrl?: string;
  /** Default 5. */
  maxAttempts?: number;
  /** Per-attempt timeout. Default 10 000 ms. */
  timeoutMs?: number;
  fetch?: FetchLike;
  clock?: Clock;
  /** Jitter source in [0, 1). Default `Math.random`. */
  random?: () => number;
}

export class ConversionsClient {
  readonly baseUrl: string;
  readonly #key: string;
  readonly #maxAttempts: number;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;
  readonly #random: () => number;

  constructor(options: ConversionsClientOptions) {
    if (!options.conversionKey) throw new Error('conversionKey is required');
    this.#key = options.conversionKey.trim();
    this.baseUrl = trimTrailingSlashes((options.baseUrl ?? DEFAULT_API_BASE_URL).trim());
    this.#maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#fetch = options.fetch ?? defaultFetch();
    this.#clock = options.clock ?? systemClock;
    this.#random = options.random ?? Math.random;
  }

  /** Build a client from `CRAWLCLICK_CONVERSION_KEY`. */
  static fromEnv(
    options: Omit<ConversionsClientOptions, 'conversionKey'> = {},
    env: Record<string, string | undefined> = process.env,
  ): ConversionsClient {
    return new ConversionsClient({ ...options, conversionKey: requireEnv(CONVERSION_KEY_ENV, env) });
  }

  /**
   * Report a conversion for a click id. Trims the id and rejects malformed values with
   * `TypeError` before any request. Resolves with the final status; rejects with
   * `CrawlClickApiError` for `400`, `401` and any other refusal, and with
   * `ConversionNotDeliveredError` when every attempt hit a retryable failure.
   */
  async report(clickId: string): Promise<ConversionStatus> {
    if (!isClickId(clickId)) {
      throw new TypeError('not a cc_click value: expected 32 hexadecimal characters');
    }
    const body = JSON.stringify({ click_id: clickId.trim() });
    let lastStatus = 0;
    for (let attempt = 0; attempt < this.#maxAttempts; attempt++) {
      let status = 0;
      let retryAfterMs = 0;
      let parsed: unknown;
      try {
        const response = await this.#fetch(`${this.baseUrl}/v1/conversions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.#key}`, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        status = response.status;
        const retryAfterS = Number(response.headers.get('retry-after'));
        if (Number.isFinite(retryAfterS) && retryAfterS > 0) retryAfterMs = retryAfterS * 1_000;
        parsed = parseJson(await response.text());
      } catch {
        // Receiving 202 is final even if reading the response body failed.
        if (status === 202) return 'accepted';
        status = 0; // network error or timeout: the route is idempotent, so resend
      }
      lastStatus = status;
      if (status === 202) {
        const s = isRecord(parsed) ? parsed.status : undefined;
        if (s === 'accepted' || s === 'pending' || s === 'duplicate') return s;
        return 'accepted';
      }
      if (status === 404 && isRecord(parsed) && parsed.status === 'unknown_click') return 'unknown_click';
      if (status !== 0 && status !== 429 && status !== 500 && status !== 503) {
        const record = isRecord(parsed) ? parsed : {};
        const code = typeof record.code === 'string' ? record.code : undefined;
        const message = typeof record.error === 'string' ? record.error : `conversion refused: HTTP ${status}`;
        throw new CrawlClickApiError(status, code, message, parsed);
      }
      if (attempt + 1 < this.#maxAttempts) {
        const backoffMs = 1_000 * 2 ** attempt + this.#random() * 250;
        const waitMs = Math.min(Math.max(backoffMs, retryAfterMs), 60_000);
        await this.#clock.sleep(waitMs);
      }
    }
    throw new ConversionNotDeliveredError(this.#maxAttempts, lastStatus);
  }
}
