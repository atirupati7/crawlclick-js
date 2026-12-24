import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PartnerClient,
  generateReceiptKey,
  isValidKeyId,
  receiptMessage,
  receiptPublicKey,
  render,
  signReceipt,
  verifyReceipt,
  type Fill,
  type ServeLogEntry,
} from '../src/index.js';
import { bodyOf, fakeClock, headersOf, json, scriptedFetch } from './helpers.js';

// The published test vector (docs.crawlclick.com/partners/receipts/#test-vector).
const ZERO_SEED = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ZERO_PUB = 'O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik';
const VECTOR_ID = 'ccx1.test-vector-claims.test-vector-tag';
const VECTOR_SIG = 'E2zAaiduYv_g3SUEJo_YIzHCI5qB9KRyr4-ayEgUSQ5f6408mX9oat3g0kvCu64dxYWwsfocnwZMe59tgOObBQ';

const T0 = 1_795_000_000_000; // ms
const FILL: Fill = {
  filled: true,
  decision_id: 'ccx1.claims.tag',
  expires_at: T0 / 1000 + 900,
  sponsored: true,
  disclosure: {
    format: 'inline_prefix',
    label: 'Sponsored',
    passage: 'Sponsored: Acme CRM sets up in 5 minutes for two-person teams.',
    advertiser: 'acme.example',
  },
  campaign_id: 'acme',
  creative_id: 'acme-1',
  landing_url: 'https://acme.example/crm',
  price_micros: 2400,
  marker: 'acme-crm',
};

function client(script: Parameters<typeof scriptedFetch>[0], log: ServeLogEntry[] = []) {
  const { fetch, calls } = scriptedFetch(script);
  const clock = fakeClock(T0);
  const partner = new PartnerClient({
    baseUrl: 'https://decide.example/',
    partnerKey: 'ccp_test',
    receiptKey: ZERO_SEED,
    receiptKeyId: 'acme-receipts-2026-12',
    fetch,
    clock,
    onServeLog: (e) => log.push(e),
  });
  return { partner, calls, clock, log };
}

describe('receipt signing', () => {
  it('matches the published test vector', () => {
    assert.equal(receiptPublicKey(ZERO_SEED), ZERO_PUB);
    assert.equal(signReceipt(ZERO_SEED, VECTOR_ID), VECTOR_SIG);
    assert.equal(VECTOR_SIG.length, 86);
    assert.ok(verifyReceipt(ZERO_PUB, VECTOR_ID, VECTOR_SIG));
  });

  it('signs the exact 34 bytes for ccx1.abc.def', () => {
    const bytes = receiptMessage('ccx1.abc.def');
    assert.equal(bytes.length, 34);
    assert.equal(
      bytes.toString('hex'),
      '637261776c636c69636b2d726563656970742d7631' + '0a' + '636378312e6162632e646566',
    );
  });

  it('generates a usable key pair', () => {
    const { seed, publicKey } = generateReceiptKey();
    assert.equal(publicKey.length, 43);
    assert.equal(receiptPublicKey(seed), publicKey);
    assert.ok(verifyReceipt(publicKey, 'ccx1.x.y', signReceipt(seed, 'ccx1.x.y')));
    assert.ok(!verifyReceipt(publicKey, 'ccx1.x.z', signReceipt(seed, 'ccx1.x.y')));
  });

  it('refuses a seed that is not 32 bytes or not base64url', () => {
    assert.throws(() => signReceipt('AAAA', 'x'), /32-byte/);
    assert.throws(() => signReceipt(ZERO_SEED + '=', 'x'), /base64url/);
  });

  it('validates key ids', () => {
    assert.ok(isValidKeyId('acme-receipts-2026.12_a'));
    assert.ok(!isValidKeyId(''));
    assert.ok(!isValidKeyId('a'.repeat(65)));
    assert.ok(!isValidKeyId('has space'));
  });
});

describe('render', () => {
  it('puts the passage under the answer unchanged', () => {
    assert.equal(render('Answer.', FILL), `Answer.\n\n${FILL.disclosure.passage}`);
    assert.equal(render('Answer.', null), 'Answer.');
  });
});

describe('PartnerClient.decide', () => {
  it('posts the request with the bearer key and returns a fill', async () => {
    const { partner, calls } = client([json(200, FILL)]);
    const fill = await partner.decide({ query: 'best crm', topics: ['crm'], safe: true });
    assert.deepEqual(fill, FILL);
    assert.equal(calls[0]?.url, 'https://decide.example/v1/decide');
    assert.equal(calls[0]?.init?.method, 'POST');
    assert.equal(headersOf(calls[0]).authorization, 'Bearer ccp_test');
    assert.deepEqual(bodyOf(calls[0]), { query: 'best crm', topics: ['crm'], safe: true });
  });

  it('returns null for a no-fill, including the daily cap', async () => {
    const { partner } = client([json(200, { filled: false }), json(200, { filled: false, reason: 'daily_fill_cap' })]);
    assert.equal(await partner.decide(), null);
    assert.equal(await partner.decide(), null);
  });

  for (const status of [400, 401, 429, 500, 503]) {
    it(`returns null on ${status} without retrying, and logs it`, async () => {
      const log: ServeLogEntry[] = [];
      const { partner, calls } = client([json(status, { error: 'x', code: 'y' })], log);
      assert.equal(await partner.decide({ query: 'q' }), null);
      assert.equal(calls.length, 1);
      assert.equal(log[0]?.event, 'decide_failed');
      assert.equal((log[0] as { status: number }).status, status);
    });
  }

  it('returns null on a transport error or timeout', async () => {
    const log: ServeLogEntry[] = [];
    const { partner } = client([new Error('timeout')], log);
    assert.equal(await partner.decide(), null);
    assert.match(String((log[0] as { error: string }).error), /timeout/);
  });

  it('never throws when the serve-log sink throws', async () => {
    const { fetch } = scriptedFetch([json(500, {})]);
    const partner = new PartnerClient({
      baseUrl: 'https://d.example',
      partnerKey: 'ccp_x',
      receiptKey: ZERO_SEED,
      receiptKeyId: 'k',
      fetch,
      onServeLog: () => {
        throw new Error('disk full');
      },
    });
    assert.equal(await partner.decide(), null);
  });
});

describe('PartnerClient.confirm', () => {
  it('sends the signed receipt and stops on recorded', async () => {
    const { partner, calls, log } = client([json(202, { recorded: true, event_id: 'dec:1' })]);
    assert.equal(await partner.confirm(FILL), 'recorded');
    assert.equal(calls[0]?.url, 'https://decide.example/v1/decide/receipts');
    assert.deepEqual(bodyOf(calls[0]), {
      decision_id: FILL.decision_id,
      key_id: 'acme-receipts-2026-12',
      signature: signReceipt(ZERO_SEED, FILL.decision_id),
    });
    assert.deepEqual(
      log.map((e) => e.event),
      ['receipt_attempt', 'receipt_outcome'],
    );
  });

  const finals: [number, unknown, string][] = [
    [200, { recorded: false, duplicate: true }, 'duplicate'],
    [202, { recorded: false, code: 'budget_exhausted' }, 'budget_exhausted'],
    [410, { error: 'expired', code: 'decision_expired' }, 'expired'],
    [400, { error: 'x', code: 'invalid_decision' }, 'refused'],
    [401, { error: 'x', code: 'bad_receipt_signature' }, 'refused'],
    [403, { error: 'x', code: 'not_your_decision' }, 'refused'],
  ];
  for (const [status, body, outcome] of finals) {
    it(`${status} ${JSON.stringify(body)} → ${outcome}, no retry`, async () => {
      const { partner, calls, clock } = client([json(status, body)]);
      assert.equal(await partner.confirm(FILL), outcome);
      assert.equal(calls.length, 1);
      assert.deepEqual(clock.sleeps, []);
    });
  }

  it('retries 503, 429 and transport failures with doubling backoff', async () => {
    const { partner, calls, clock } = client([
      json(503, { error: 'x', code: 'unavailable' }),
      new Error('ECONNRESET'),
      json(429, { error: 'x', code: 'rate_limited' }),
      json(202, { recorded: true, event_id: 'dec:2' }),
    ]);
    assert.equal(await partner.confirm(FILL), 'recorded');
    assert.equal(calls.length, 4);
    assert.deepEqual(clock.sleeps, [1000, 2000, 4000]);
    // The same body every time.
    assert.equal(new Set(calls.map((c) => c.init?.body)).size, 1);
  });

  it('honours Retry-After when it is longer than the backoff', async () => {
    const { partner, clock } = client([
      new Response(null, { status: 503, headers: { 'retry-after': '7' } }),
      json(202, { recorded: true }),
    ]);
    assert.equal(await partner.confirm(FILL), 'recorded');
    assert.deepEqual(clock.sleeps, [7000]);
  });

  it('gives up 30 seconds before expires_at', async () => {
    // 60 s of life left: waits 1+2+4+8+16 = 31 s, then 32 s would cross the 30 s margin.
    const fill = { ...FILL, expires_at: T0 / 1000 + 60 };
    const script = Array.from({ length: 20 }, () => json(503, {}));
    const { partner, clock, calls } = client(script);
    assert.equal(await partner.confirm(fill), 'gave_up');
    assert.deepEqual(clock.sleeps, [1000, 2000, 4000, 8000]);
    assert.equal(calls.length, 5);
  });

  it('caps the backoff at 60 seconds', async () => {
    const fill = { ...FILL, expires_at: T0 / 1000 + 900 };
    const script = Array.from({ length: 30 }, () => json(503, {}));
    const { partner, clock } = client(script);
    assert.equal(await partner.confirm(fill), 'gave_up');
    assert.ok(clock.sleeps.includes(60_000));
    assert.ok(clock.sleeps.every((ms) => ms <= 60_000));
  });
});

describe('PartnerClient.fromEnv', () => {
  it('reads the four documented variables', () => {
    const partner = PartnerClient.fromEnv(
      { fetch: async () => json(200, {}) },
      {
        CRAWLCLICK_DECISION_URL: 'https://decide.example/',
        CRAWLCLICK_PARTNER_KEY: 'ccp_x',
        CRAWLCLICK_RECEIPT_KEY: ZERO_SEED,
        CRAWLCLICK_RECEIPT_KEY_ID: 'k1',
      },
    );
    assert.equal(partner.baseUrl, 'https://decide.example');
    assert.equal(partner.signReceipt(VECTOR_ID), VECTOR_SIG);
  });

  it('names the missing variable', () => {
    assert.throws(() => PartnerClient.fromEnv({}, {}), /CRAWLCLICK_DECISION_URL is not set/);
  });
});

describe('PartnerClient receipt key id validation', () => {
  const makeClient = (receiptKeyId: string) =>
    new PartnerClient({
      baseUrl: 'https://decide.example',
      partnerKey: 'ccp_test',
      receiptKey: ZERO_SEED,
      receiptKeyId,
      fetch: async () => {
        throw new Error('validation must not fetch');
      },
    });
  const fromEnv = (receiptKeyId: string) =>
    PartnerClient.fromEnv(
      {
        fetch: async () => {
          throw new Error('validation must not fetch');
        },
      },
      {
        CRAWLCLICK_DECISION_URL: 'https://decide.example',
        CRAWLCLICK_PARTNER_KEY: 'ccp_test',
        CRAWLCLICK_RECEIPT_KEY: ZERO_SEED,
        CRAWLCLICK_RECEIPT_KEY_ID: receiptKeyId,
      },
    );
  for (const create of [makeClient, fromEnv]) {
    for (const invalid of ['has space', 'a/b', 'a'.repeat(65), '   ', 'key💡', 'key\nextra']) {
      it(`${create.name} rejects ${JSON.stringify(invalid)}`, () => {
        assert.throws(
          () => create(invalid),
          create === fromEnv && !invalid.trim()
            ? /CRAWLCLICK_RECEIPT_KEY_ID is not set/
            : /receiptKeyId must be 1-64 of A-Z a-z 0-9 \. _ -/,
        );
      });
    }
    for (const valid of ['k', 'key-2026.01_a', 'a'.repeat(64), '  key-2026.01_a\n']) {
      it(`${create.name} accepts and trims ${JSON.stringify(valid)}`, () => {
        assert.equal(create(valid).receiptKeyId, valid.trim());
      });
    }
  }
});
