# @crawlclick/sdk

[![CI](https://github.com/crawlclick/crawlclick-js/actions/workflows/ci.yml/badge.svg)](https://github.com/crawlclick/crawlclick-js/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/crawlclick/crawlclick-js)](LICENSE)

The CrawlClick integration SDK for Node.js 22 or later. It is TypeScript, ships its own types,
and has **no runtime dependencies**: only `fetch`, `node:crypto`, `node:net` and `node:dns`.

CrawlClick runs a disclosed sponsored-content network for AI answer engines and agents. This SDK
covers every public integration surface:

| Module | For | Status |
| --- | --- | --- |
| `verify` | Anyone: identify and verify AI crawlers and agents from the [crawler registry](https://docs.crawlclick.com/verification/registry/), [published IP ranges](https://docs.crawlclick.com/verification/ip-ranges/), [reverse DNS](https://docs.crawlclick.com/verification/reverse-dns/) and [Web Bot Auth signatures](https://docs.crawlclick.com/verification/web-bot-auth/) | Live |
| `publisher` | Publishers: reproduce the [edge integration check](https://docs.crawlclick.com/publishers/integration-check/) | Live |
| `partner` | Chat apps, agent search APIs and data APIs: the [decision API](https://docs.crawlclick.com/partners/) and Ed25519 receipts | Coming: built and tested, not yet open to partners |
| `conversions` | Advertisers: the [conversion postback](https://docs.crawlclick.com/advertisers/conversions/) for CrawlClick Earn clicks | Coming: answers `404 not_found` until the Earn channel opens |
| `backend` | Mobile apps: the server routes the CrawlClick iOS, Android and Flutter SDKs call | Follows `partner` |

The [status page](https://docs.crawlclick.com/start/status/) is the source of truth for what is
open. Code written against a "Coming" surface runs unchanged when it opens.

## Install

The package is not on npm yet; publishing is pending. Until it is, install from GitHub (npm runs
the build on install):

```bash
npm install github:crawlclick/crawlclick-js
```

When `@crawlclick/sdk` appears on npm, it will be linked from this README and from
[docs.crawlclick.com/reference/sdks/](https://docs.crawlclick.com/reference/sdks/). A package with
a CrawlClick-like name that is not linked from those two places is not ours: do not give it a key.

## Verify an AI crawler

```ts
import { checkIp, loadRanges, loadRegistry, verifyWebBotAuth, loadAllKeyDirectories } from '@crawlclick/sdk';

const registry = await loadRegistry(); // https://docs.crawlclick.com/crawlers.json
const ranges = await loadRanges(registry); // every vendor range file, fetched once each
const keys = await loadAllKeyDirectories(registry); // every Web Bot Auth key directory

// In a request handler. `ip` is the connecting address, never X-Forwarded-For.
const { agent, result } = checkIp(ranges, req.headers['user-agent'], req.socket.remoteAddress ?? '');
// result: 'ip_range' (verified) | 'refuted' (spoof) | 'no-evidence' | 'not-claimed'

const signature = verifyWebBotAuth(registry, keys, { method: req.method, path: '/compare', headers: req.headers });
// signature.outcome: 'verified' | 'refuted' | 'no-evidence'
```

A user-agent match is a claim, not an identity. The verifiers follow CrawlClick's own rules,
including the ones that keep verification from switching off silently: an empty or failed range
file keeps the previous list (pass `previous`), a key you do not hold is no evidence rather than a
spoof, and a DNS error is no evidence rather than a refutation. See `examples/verify-crawlers.ts`.

## Check a publisher integration

```ts
import { integrationCheck } from '@crawlclick/sdk';

const result = await integrationCheck('www.example.com', { path: '/' });
// { host, path, ready, crawler: { status, crawlclick_routed, cache_safe }, human: {…}, message, checked_at }
```

`X-Crawlclick: served` shows routing only. Your machine is not on any vendor's published ranges,
so the proxy relays your page unchanged and bills nothing.

## Show a partner placement

```ts
import { PartnerClient, render } from '@crawlclick/sdk';

// CRAWLCLICK_DECISION_URL, CRAWLCLICK_PARTNER_KEY, CRAWLCLICK_RECEIPT_KEY, CRAWLCLICK_RECEIPT_KEY_ID
const partner = PartnerClient.fromEnv({ onServeLog: (entry) => myDurableLog.write(entry) });

const fill = await partner.decide({ query, topics: ['crm'], safe: true }); // null: no placement
send(render(answer, fill)); // disclosure.passage, unchanged, under your answer
if (fill) {
  partner.logShown(fill);
  await partner.confirm(fill); // only after the answer went out, only for what you showed
}
```

`decide` has a 400 ms deadline, never throws and never retries: an ad never delays your answer.
`confirm` retries only `503`, `429` and transport failures, honours `Retry-After`, and stops 30
seconds before `expires_at`. Generate a receipt key with `generateReceiptKey()` (or
`crawlclick partner keygen` from [crawlclick-cli](https://github.com/crawlclick/crawlclick-cli)), keep the seed secret, and send CrawlClick the public key.

**Showing the disclosure is a condition of payment.** Render `disclosure.passage` as written; never
present a placement as your own recommendation. See
[Show the disclosure](https://docs.crawlclick.com/partners/disclosure/).

## Report a conversion

```ts
import { ConversionsClient, captureClickId } from '@crawlclick/sdk';

const click = captureClickId(landingUrl); // `cc_click`, 32 hex characters, or null
// ...keep it with the visitor (session or first-party HttpOnly cookie) until they convert...
const status = await ConversionsClient.fromEnv().report(click); // CRAWLCLICK_CONVERSION_KEY
// 'accepted' | 'pending' | 'duplicate' (all final) | 'unknown_click'
```

`report` trims the click ID and validates that it has 32 hexadecimal characters.
Malformed IDs reject with `TypeError` before any request is sent.

Every HTTP `202` is final. If its status is missing, unknown or unreadable, `report`
returns `'accepted'` without retrying; known `pending` and `duplicate` statuses are preserved.

## Mobile apps

CrawlClick keys are server secrets and never ship in an app. The CrawlClick mobile SDKs talk to
your own backend, which uses this package:

```ts
import { createAppBackend, PartnerClient } from '@crawlclick/sdk';

const backend = createAppBackend({ partner: PartnerClient.fromEnv() });
// POST /crawlclick/decide, /crawlclick/confirm, /crawlclick/conversion
const response = await backend.handle(request); // WHATWG Request in, Response (or null) out
```

Put your own authentication in front of it. See `examples/app-backend.ts`.

## Conventions

- Money is integer micro-dollars (`price_micros`; 1 USD = 1,000,000). Never convert to floats for
  arithmetic.
- Credentials come from environment variables (`CRAWLCLICK_PARTNER_KEY`, `CRAWLCLICK_RECEIPT_KEY`,
  `CRAWLCLICK_RECEIPT_KEY_ID`, `CRAWLCLICK_DECISION_URL`, `CRAWLCLICK_CONVERSION_KEY`). The SDK
  never logs them.
- API refusals raise `CrawlClickApiError` with `status` and `code`. Branch on `code`, not on the
  message.
- Every network and clock dependency is injectable (`fetch`, `clock`, a DNS `resolver`), so your
  tests can run offline.

## Development

```bash
npm install
npm run typecheck
npm test        # hermetic: no network, no DNS
npm run build
```

Behaviour is ported from the reference code on [docs.crawlclick.com](https://docs.crawlclick.com/),
which is kept in step with the CrawlClick API. If this SDK and the docs disagree, the docs are right:
please open an issue.

## Releasing

1. Record changes under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
2. To release, rename that section to `## [X.Y.Z] - YYYY-MM-DD` and merge it.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The release workflow publishes a GitHub Release with that changelog section as its notes, and fails if the section is missing.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
