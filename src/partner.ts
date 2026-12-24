/**
 * Partner decision API client: `POST /v1/decide` and `POST /v1/decide/receipts`.
 *
 * This is the docs' reference client (https://docs.crawlclick.com/partners/reference-client/) as a
 * library, with the same behaviour:
 *
 * - `decide` has a short deadline (400 ms by default), never throws and never retries. A slow,
 *   failed or non-200 call means "answer without a placement": your answer must never wait on an ad.
 * - `render` puts `disclosure.passage` under your answer, unchanged. Showing the disclosure is a
 *   condition of payment.
 * - `confirm` signs `crawlclick-receipt-v1\n<decision_id>` with your Ed25519 key and posts the
 *   receipt. It retries only `503`, `429` and transport failures, with exponential backoff from one
 *   second, honours `Retry-After`, and stops 30 seconds before `expires_at`. It never retries `400`,
 *   `401`, `403` or `410`. Call it only after the answer has gone out.
 *
 * The serve log is a callback (`onServeLog`), not a file: write it to your own durable store. It is
 * your side of reconciliation.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { fromBase64Url, toBase64Url } from './base64url.js';
import {
  defaultFetch,
  isRecord,
  parseJson,
  requireEnv,
  systemClock,
  trimTrailingSlashes,
  type Clock,
  type FetchLike,
} from './internal.js';

/** The request body for `/v1/decide`. Every field is optional. */
export interface DecideRequest {
  /** The question you are answering. The service cuts it to 500 characters. */
  query?: string;
  /** Up to 30 topics; each is trimmed and lower-cased, and entries over 60 characters are dropped. */
  topics?: string[];
  /** Your own reference to where the answer appears; stored with the confirmed serve. */
  url?: string;
  /** Defaults to `true`. Send `false` when the conversation is not brand-safe. */
  safe?: boolean;
}

/** What to show. `passage` starts with "Sponsored:" and must be shown as written. */
export interface Disclosure {
  format: 'inline_prefix';
  label: string;
  passage: string;
  /** The advertiser's landing domain. */
  advertiser: string;
}

/** A filled decision, exactly as `/v1/decide` returns it. */
export interface Fill {
  filled: true;
  /** The token you sign in the receipt. Treat it as opaque and store it exactly as returned. */
  decision_id: string;
  /** Unix seconds; a receipt must arrive before it (900 s after the decision). */
  expires_at: number;
  sponsored: true;
  disclosure: Disclosure;
  campaign_id: string;
  creative_id: string;
  landing_url: string;
  /** The advertiser's price for a confirmed serve, in integer micro-dollars. Not your earnings. */
  price_micros: number;
  marker: string;
}

/** The final result of confirming one decision. */
export type ReceiptOutcome =
  /** `202 {"recorded": true}`: a billable serve. */
  | 'recorded'
  /** `200 {"duplicate": true}`: already confirmed. */
  | 'duplicate'
  /** `202 {"code": "budget_exhausted"}`: the campaign ran out of budget; not billed. */
  | 'budget_exhausted'
  /** `410 decision_expired`. */
  | 'expired'
  /** `400`, `401` or `403`: fix the cause; resending fails the same way. */
  | 'refused'
  /** Retries ran into the `expires_at` margin. */
  | 'gave_up';

export type ServeLogEntry =
  | { event: 'decide_failed'; ts: string; status?: number; body?: string; error?: string }
  | {
      event: 'shown';
      ts: string;
      decision_id: string;
      campaign_id: string;
      creative_id: string;
      advertiser: string;
      price_micros: number;
      expires_at: number;
    }
  | { event: 'receipt_attempt'; ts: string; decision_id: string; attempt: number; status: number; body: string }
  | { event: 'receipt_outcome'; ts: string; decision_id: string; outcome: ReceiptOutcome };

/** Distributes `Omit` over each member of a union, so the `event` discriminant is kept. */
type WithoutTs<T> = T extends unknown ? Omit<T, 'ts'> : never;

export interface PartnerClientOptions {
  /** The decision service base URL CrawlClick issues with your key (`CRAWLCLICK_DECISION_URL`). */
  baseUrl: string;
  /** Your `ccp_…` key with the `decide` and `receipts` scopes (`CRAWLCLICK_PARTNER_KEY`). */
  partnerKey: string;
  /** Your Ed25519 private key: the 32-byte seed as unpadded base64url, or a `KeyObject`. */
  receiptKey: string | KeyObject;
  /** The key id you registered the matching public key under (`CRAWLCLICK_RECEIPT_KEY_ID`). */
  receiptKeyId: string;
  /** Your latency budget for an ad. Default 400 ms. */
  decideTimeoutMs?: number;
  /** Per-attempt timeout for a receipt. Default 5 000 ms. */
  receiptTimeoutMs?: number;
  /** Stop retrying a receipt this many seconds before `expires_at`. Default 30. */
  receiptMarginS?: number;
  /** Called with every serve-log entry. Default: discard. See `jsonlServeLog`. */
  onServeLog?: (entry: ServeLogEntry) => void;
  fetch?: FetchLike;
  clock?: Clock;
}

/** The environment variables `PartnerClient.fromEnv` reads. */
export const PARTNER_ENV = {
  baseUrl: 'CRAWLCLICK_DECISION_URL',
  partnerKey: 'CRAWLCLICK_PARTNER_KEY',
  receiptKey: 'CRAWLCLICK_RECEIPT_KEY',
  receiptKeyId: 'CRAWLCLICK_RECEIPT_KEY_ID',
} as const;

const RECEIPT_LABEL = 'crawlclick-receipt-v1';
// RFC 8410 PKCS#8 wrapper for an Ed25519 private key; the 32-byte seed follows it.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** Whether a key id has the shape CrawlClick accepts: 1–64 of `A–Z a–z 0–9 . _ -`. */
export function isValidKeyId(keyId: string): boolean {
  return KEY_ID.test(keyId);
}

/** Load a receipt signing key from its 32-byte seed in unpadded base64url. */
export function receiptKeyFromSeed(seedB64url: string): KeyObject {
  const seed = fromBase64Url(seedB64url);
  if (seed.length !== 32) throw new Error('the receipt key must be a 32-byte Ed25519 seed in base64url');
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

/** The raw 32-byte public key, unpadded base64url: what you send CrawlClick to register. */
export function receiptPublicKey(receiptKey: string | KeyObject): string {
  const key = typeof receiptKey === 'string' ? receiptKeyFromSeed(receiptKey) : receiptKey;
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('not an Ed25519 key');
  return jwk.x;
}

/** Generate a new receipt key pair. Keep `seed` secret; register `publicKey` with CrawlClick. */
export function generateReceiptKey(): { seed: string; publicKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'jwk' }).d;
  const pub = publicKey.export({ format: 'jwk' }).x;
  if (typeof seed !== 'string' || typeof pub !== 'string') throw new Error('Ed25519 JWK export failed');
  return { seed, publicKey: pub };
}

/** The exact bytes a receipt signs: `crawlclick-receipt-v1`, a line feed, then the decision id. */
export function receiptMessage(decisionId: string): Buffer {
  return Buffer.from(`${RECEIPT_LABEL}\n${decisionId}`, 'utf8');
}

/** Sign a receipt. Returns the 64-byte Ed25519 signature as unpadded base64url (86 characters). */
export function signReceipt(receiptKey: string | KeyObject, decisionId: string): string {
  const key = typeof receiptKey === 'string' ? receiptKeyFromSeed(receiptKey) : receiptKey;
  return toBase64Url(sign(null, receiptMessage(decisionId), key));
}

/** Check a receipt signature against a base64url public key, for testing your own signer. */
export function verifyReceipt(publicKeyB64url: string, decisionId: string, signatureB64url: string): boolean {
  const x = publicKeyB64url.trim();
  if (fromBase64Url(x).length !== 32) return false;
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  let signature: Buffer;
  try {
    signature = fromBase64Url(signatureB64url);
  } catch {
    return false;
  }
  return signature.length === 64 && verify(null, receiptMessage(decisionId), key, signature);
}

/** Put the placement under the answer, exactly as CrawlClick wrote it. No fill: the answer alone. */
export function render(answer: string, fill: Fill | null | undefined): string {
  if (!fill) return answer;
  return `${answer}\n\n${fill.disclosure.passage}`;
}

/** A serve-log sink that appends one JSON line per entry to a local file. Fine for development. */
export function jsonlServeLog(path = 'crawlclick-serves.jsonl'): (entry: ServeLogEntry) => void {
  return (entry) => appendFileSync(path, JSON.stringify(entry) + '\n');
}

function isFill(value: unknown): value is Fill {
  return (
    isRecord(value) &&
    value.filled === true &&
    typeof value.decision_id === 'string' &&
    typeof value.expires_at === 'number' &&
    isRecord(value.disclosure) &&
    typeof value.disclosure.passage === 'string'
  );
}

export class PartnerClient {
  readonly baseUrl: string;
  readonly receiptKeyId: string;
  readonly #partnerKey: string;
  readonly #receiptKey: KeyObject;
  readonly #decideTimeoutMs: number;
  readonly #receiptTimeoutMs: number;
  readonly #receiptMarginS: number;
  readonly #onServeLog: (entry: ServeLogEntry) => void;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;

  constructor(options: PartnerClientOptions) {
    if (!options.baseUrl) throw new Error('baseUrl is required');
    if (!options.partnerKey) throw new Error('partnerKey is required');
    if (!options.receiptKeyId) throw new Error('receiptKeyId is required');
    this.baseUrl = trimTrailingSlashes(options.baseUrl.trim());
    this.#partnerKey = options.partnerKey.trim();
    this.receiptKeyId = options.receiptKeyId.trim();
    if (!isValidKeyId(this.receiptKeyId)) {
      throw new Error('receiptKeyId must be 1-64 of A-Z a-z 0-9 . _ -');
    }
    this.#receiptKey =
      typeof options.receiptKey === 'string' ? receiptKeyFromSeed(options.receiptKey) : options.receiptKey;
    this.#decideTimeoutMs = options.decideTimeoutMs ?? 400;
    this.#receiptTimeoutMs = options.receiptTimeoutMs ?? 5_000;
    this.#receiptMarginS = options.receiptMarginS ?? 30;
    this.#onServeLog = options.onServeLog ?? (() => {});
    this.#fetch = options.fetch ?? defaultFetch();
    this.#clock = options.clock ?? systemClock;
  }

  /**
   * Build a client from `CRAWLCLICK_DECISION_URL`, `CRAWLCLICK_PARTNER_KEY`,
   * `CRAWLCLICK_RECEIPT_KEY` and `CRAWLCLICK_RECEIPT_KEY_ID`. Other options may be passed.
   */
  static fromEnv(
    options: Omit<PartnerClientOptions, 'baseUrl' | 'partnerKey' | 'receiptKey' | 'receiptKeyId'> = {},
    env: Record<string, string | undefined> = process.env,
  ): PartnerClient {
    return new PartnerClient({
      ...options,
      baseUrl: requireEnv(PARTNER_ENV.baseUrl, env),
      partnerKey: requireEnv(PARTNER_ENV.partnerKey, env),
      receiptKey: requireEnv(PARTNER_ENV.receiptKey, env),
      receiptKeyId: requireEnv(PARTNER_ENV.receiptKeyId, env),
    });
  }

  #log(entry: WithoutTs<ServeLogEntry>): void {
    try {
      this.#onServeLog({ ts: new Date(this.#clock.now()).toISOString(), ...entry } as ServeLogEntry);
    } catch {
      // A failing log sink must not break the answer path.
    }
  }

  #headers(): Record<string, string> {
    return { authorization: `Bearer ${this.#partnerKey}`, 'content-type': 'application/json' };
  }

  /** Ask for a placement. Returns null on no fill, on any error, and on timeout. Never throws. */
  async decide(request: DecideRequest = {}): Promise<Fill | null> {
    try {
      const response = await this.#fetch(`${this.baseUrl}/v1/decide`, {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.#decideTimeoutMs),
      });
      const text = await response.text();
      if (response.status !== 200) {
        // 401, 429, 400 and 5xx: answer without a placement. Never retry inside the answer path.
        this.#log({ event: 'decide_failed', status: response.status, body: text });
        return null;
      }
      const body = parseJson(text);
      return isFill(body) ? body : null;
    } catch (error) {
      this.#log({ event: 'decide_failed', error: String(error) });
      return null;
    }
  }

  /** Record that a placement went out with your answer. Call it when you show the fill. */
  logShown(fill: Fill): void {
    this.#log({
      event: 'shown',
      decision_id: fill.decision_id,
      campaign_id: fill.campaign_id,
      creative_id: fill.creative_id,
      advertiser: fill.disclosure.advertiser,
      price_micros: fill.price_micros,
      expires_at: fill.expires_at,
    });
  }

  /** The receipt signature for a decision id, with this client's key. */
  signReceipt(decisionId: string): string {
    return signReceipt(this.#receiptKey, decisionId);
  }

  /**
   * Confirm a placement you showed. Call it after the answer has gone out, never before, and never
   * for a decision you did not show. Only `decision_id` and `expires_at` are read from the fill.
   */
  async confirm(fill: Pick<Fill, 'decision_id' | 'expires_at'>): Promise<ReceiptOutcome> {
    const outcome = await this.#confirm(fill);
    this.#log({ event: 'receipt_outcome', decision_id: fill.decision_id, outcome });
    return outcome;
  }

  async #confirm(fill: Pick<Fill, 'decision_id' | 'expires_at'>): Promise<ReceiptOutcome> {
    const body = JSON.stringify({
      decision_id: fill.decision_id,
      key_id: this.receiptKeyId,
      signature: this.signReceipt(fill.decision_id),
    });
    let delayMs = 1_000;
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      let retryAfterS = 0;
      let text = '';
      try {
        const response = await this.#fetch(`${this.baseUrl}/v1/decide/receipts`, {
          method: 'POST',
          headers: this.#headers(),
          body,
          signal: AbortSignal.timeout(this.#receiptTimeoutMs),
        });
        status = response.status;
        retryAfterS = Number(response.headers.get('retry-after')) || 0;
        text = await response.text();
      } catch (error) {
        status = 0;
        text = String(error); // the request may not have arrived: the same receipt is safe to resend
      }
      this.#log({ event: 'receipt_attempt', decision_id: fill.decision_id, attempt, status, body: text });

      if (status === 200 || status === 202) {
        const result = parseJson(text);
        if (!isRecord(result)) return 'refused';
        if (result.recorded === true) return 'recorded';
        if (result.duplicate === true) return 'duplicate';
        if (result.code === 'budget_exhausted') return 'budget_exhausted';
        return 'refused';
      }
      if (status === 410) return 'expired';
      if (status !== 0 && status !== 429 && status !== 503) {
        // 400, 401 and 403 fail the same way every time. Fix the cause; do not resend.
        return 'refused';
      }
      const waitMs = Math.max(delayMs, retryAfterS * 1_000);
      if (this.#clock.now() + waitMs > (fill.expires_at - this.#receiptMarginS) * 1_000) return 'gave_up';
      await this.#clock.sleep(waitMs);
      delayMs = Math.min(delayMs * 2, 60_000);
    }
  }
}
