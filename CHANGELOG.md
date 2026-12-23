# Changelog

All notable changes to `@crawlclick/sdk`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the package follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- `ReverseDnsCache` holds at most `maxEntries` verdicts (new optional fourth constructor argument, default 10,000). Expired entries are swept when the cache is full, then the oldest are evicted. A `size` getter reports the current count.
- Use Node.js to clean build and test output so installing the SDK from GitHub works on Windows without Unix tools (#6).

## [0.1.0] — 2026-12-13

First public release, ported from the reference code on docs.crawlclick.com.

### Added

- `PartnerClient` for the partner decision API: `decide` (400 ms deadline, never throws, never
  retries), `render`, `logShown`, `confirm` (Ed25519 receipt, retries only `503`, `429` and
  transport failures, honours `Retry-After`, stops 30 s before `expires_at`), `fromEnv`.
- Receipt helpers: `generateReceiptKey`, `receiptPublicKey`, `receiptMessage`, `signReceipt`,
  `verifyReceipt`, `isValidKeyId`; checked against the published test vector.
- `ConversionsClient` for the conversion postback, with `captureClickId` and `isClickId`.
- Crawler verification: `loadRegistry`, `matchUserAgent`, `claimedAgent`, `IpRanges`,
  `loadRanges`, `checkIp`, `verifyReverseDns`, `ReverseDnsCache`, `loadKeyDirectory`,
  `loadAllKeyDirectories`, `verifySignedRequest`, `verifyWebBotAuth`.
- `integrationCheck` for the publisher edge.
- `createAppBackend` for the app-backend routes the CrawlClick mobile SDKs call.
