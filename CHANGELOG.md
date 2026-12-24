# Changelog

All notable changes to `@crawlclick/sdk`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the package follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- `ConversionsClient.report` trims the click id and rejects malformed ids without calling the API (#16).

- `PartnerClient` rejects a receipt key id that does not match the accepted shape when it is created, not at confirm time (#13).

- `ConversionsClient.report` waits at least as long as `Retry-After` before retrying, like the Python SDK (#15).
- `parseRegistry` fills in missing optional agent fields, so `matchSignatureAgent` no longer throws on a registry entry without `signature_agent` (#19).
- `integrationCheck` and `normaliseHost` throw `IntegrationCheckError` for an invalid site instead of a bare `TypeError` (#18).

- A `202` conversion answer with an empty or unknown body is no longer reported as "conversion refused" (#17).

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
