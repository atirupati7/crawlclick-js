/**
 * Forward-confirmed reverse DNS with the rules of CrawlClick's verifier
 * (https://docs.crawlclick.com/verification/reverse-dns/):
 *
 * 1. Reverse: PTR names for the connecting address (IPv4-mapped IPv6 is unmapped).
 * 2. Suffix: lower-case, drop a trailing dot, keep the FIRST name ending with an allowed suffix.
 *    Registry suffixes start with a dot, so `crawl.evilgooglebot.com` does not match `.googlebot.com`.
 * 3. Forward: that name's A and AAAA records must include the address.
 *
 * No PTR, no suffix match, or a forward answer without the address refutes the claim. A lookup
 * error is no evidence: a resolver timeout must never turn a genuine crawler into a spoof.
 */
import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { unmapIp } from './ipranges.js';

/** The three lookups FCrDNS needs. `node:dns`'s `Resolver` satisfies it. */
export interface DnsResolver {
  reverse(ip: string): Promise<string[]>;
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
}

export type ReverseDnsResult = 'rdns' | 'refuted' | 'no-evidence';

export interface ReverseDnsVerdict {
  result: ReverseDnsResult;
  /** The confirmed hostname, or why the check refuted or failed. */
  detail: string;
}

const NOT_FOUND = new Set(['ENOTFOUND', 'ENODATA']);

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : 'ERROR';
}

/** A resolver that queries DNS servers directly (so `/etc/hosts` cannot answer). */
export function defaultResolver(): DnsResolver {
  return new dns.Resolver({ timeout: 2000, tries: 2 });
}

export async function verifyReverseDns(
  ip: string,
  suffixes: readonly string[],
  resolver: DnsResolver = defaultResolver(),
): Promise<ReverseDnsVerdict> {
  const addr = unmapIp(ip);
  const family = isIP(addr);
  if (family === 0) return { result: 'refuted', detail: `not an IP address: ${ip}` };
  if (suffixes.length === 0) return { result: 'no-evidence', detail: 'the agent publishes no hostname suffixes' };

  let names: string[] = [];
  try {
    names = await resolver.reverse(addr);
  } catch (error) {
    const code = errorCode(error);
    if (!NOT_FOUND.has(code)) return { result: 'no-evidence', detail: `reverse DNS failed: ${code}` };
  }
  if (names.length === 0) return { result: 'refuted', detail: `no PTR record for ${addr}` };

  // Only the first name with an allowed suffix is forward-checked.
  const host = names
    .map((n) => n.toLowerCase().replace(/\.$/, ''))
    .find((h) => suffixes.some((s) => h.endsWith(s.toLowerCase())));
  if (!host) return { result: 'refuted', detail: `PTR ${names.join(', ')} matched no suffix` };

  const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  const failed = answers.filter(
    (a): a is PromiseRejectedResult => a.status === 'rejected' && !NOT_FOUND.has(errorCode(a.reason)),
  );
  if (failed.length === answers.length) {
    return { result: 'no-evidence', detail: `forward DNS failed for ${host}: ${errorCode(failed[0]?.reason)}` };
  }
  const forward = new BlockList();
  for (const a of answers) {
    if (a.status !== 'fulfilled') continue;
    for (const address of a.value) {
      const f = isIP(unmapIp(address));
      if (f !== 0) forward.addAddress(unmapIp(address), f === 6 ? 'ipv6' : 'ipv4');
    }
  }
  return forward.check(addr, family === 6 ? 'ipv6' : 'ipv4')
    ? { result: 'rdns', detail: host }
    : { result: 'refuted', detail: `forward lookup for ${host} does not return ${addr}` };
}

/**
 * Caches verdicts per address and suffix set. Failed lookups are not cached.
 * Holds at most `maxEntries` verdicts: expired entries are swept when the cache
 * is full, then the oldest entries are evicted.
 */
export class ReverseDnsCache {
  readonly #cache = new Map<string, { verdict: ReverseDnsVerdict; expires: number }>();
  constructor(
    readonly resolver: DnsResolver = defaultResolver(),
    readonly ttlMs = 60 * 60 * 1000,
    readonly now: () => number = Date.now,
    readonly maxEntries = 10_000,
  ) {}

  /** Number of cached verdicts (including any not yet swept). */
  get size(): number {
    return this.#cache.size;
  }

  async verify(ip: string, suffixes: readonly string[]): Promise<ReverseDnsVerdict> {
    const key = `${ip}|${suffixes.join(',')}`;
    const hit = this.#cache.get(key);
    if (hit) {
      if (hit.expires > this.now()) return hit.verdict;
      this.#cache.delete(key);
    }
    const verdict = await verifyReverseDns(ip, suffixes, this.resolver);
    if (verdict.result !== 'no-evidence') this.#store(key, verdict);
    return verdict;
  }

  #store(key: string, verdict: ReverseDnsVerdict): void {
    const max = Math.max(1, this.maxEntries);
    this.#cache.delete(key);
    if (this.#cache.size >= max) this.#sweepExpired();
    // Map iteration order is insertion order, so the first keys are the oldest.
    for (const oldest of this.#cache.keys()) {
      if (this.#cache.size < max) break;
      this.#cache.delete(oldest);
    }
    this.#cache.set(key, { verdict, expires: this.now() + this.ttlMs });
  }

  #sweepExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.#cache) {
      if (entry.expires <= now) this.#cache.delete(key);
    }
  }
}
