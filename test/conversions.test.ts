import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ConversionNotDeliveredError,
  ConversionsClient,
  CrawlClickApiError,
  captureClickId,
  isClickId,
} from '../src/index.js';
import { bodyOf, fakeClock, headersOf, json, scriptedFetch } from './helpers.js';

const CLICK = '3f9a0c4e1b7d42a8966e05c3d1f8ab27';

function client(script: Parameters<typeof scriptedFetch>[0]) {
  const { fetch, calls } = scriptedFetch(script);
  const clock = fakeClock(0);
  const conversions = new ConversionsClient({ conversionKey: 'cck_test', fetch, clock, random: () => 0 });
  return { conversions, calls, clock };
}

describe('click ids', () => {
  it('accepts exactly 32 hex characters, either case', () => {
    assert.ok(isClickId(CLICK));
    assert.ok(isClickId(CLICK.toUpperCase()));
    assert.ok(isClickId(` ${CLICK}\n`));
    assert.ok(!isClickId(CLICK.slice(1)));
    assert.ok(!isClickId(CLICK + '0'));
    assert.ok(!isClickId('g'.repeat(32)));
    assert.ok(!isClickId(undefined));
  });

  it('captures cc_click from a URL, a path, a query string or params', () => {
    assert.equal(captureClickId(`https://shop.example/p?ref=ai&cc_click=${CLICK}#top`), CLICK);
    assert.equal(captureClickId(new URL(`https://shop.example/?cc_click=${CLICK}`)), CLICK);
    assert.equal(captureClickId(`/p?ref=ai&cc_click=${CLICK}#top`), CLICK);
    assert.equal(captureClickId(`?cc_click=${CLICK}`), CLICK);
    assert.equal(captureClickId(new URLSearchParams({ cc_click: CLICK })), CLICK);
    assert.equal(captureClickId('https://shop.example/p?ref=ai'), null);
    assert.equal(captureClickId('https://shop.example/p?cc_click=nope'), null);
  });
});

describe('ConversionsClient.report', () => {
  for (const status of ['accepted', 'pending', 'duplicate'] as const) {
    it(`202 ${status} is final`, async () => {
      const { conversions, calls } = client([json(202, { status })]);
      assert.equal(await conversions.report(CLICK), status);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, 'https://api.crawlclick.com/v1/conversions');
      assert.equal(headersOf(calls[0]).authorization, 'Bearer cck_test');
      assert.deepEqual(bodyOf(calls[0]), { click_id: CLICK });
    });
  }

  for (const invalid of ['not-a-click', '', '   ', CLICK.slice(1), CLICK + '0', 'g'.repeat(32)]) {
    it(`rejects malformed click id ${JSON.stringify(invalid)} without a request`, async () => {
      const { conversions, calls, clock } = client([json(202, { status: 'accepted' })]);
      await assert.rejects(conversions.report(invalid), {
        name: 'TypeError',
        message: 'not a cc_click value: expected 32 hexadecimal characters',
      });
      assert.equal(calls.length, 0);
      assert.deepEqual(clock.sleeps, []);
    });
  }

  for (const clickId of [` ${CLICK}\n`, CLICK.toUpperCase()]) {
    it(`sends valid click id ${JSON.stringify(clickId)} trimmed`, async () => {
      const { conversions, calls } = client([json(202, { status: 'accepted' })]);
      assert.equal(await conversions.report(clickId), 'accepted');
      assert.deepEqual(bodyOf(calls[0]), { click_id: clickId.trim() });
      assert.equal(calls.length, 1);
    });
  }

  for (const [label, response] of [
    ['empty', new Response(null, { status: 202 })],
    ['unknown status', json(202, { status: 'queued' })],
    ['missing status', json(202, {})],
    ['non-object', json(202, ['accepted'])],
    ['invalid JSON', new Response('<html>proxy</html>', { status: 202 })],
  ] as const) {
    it(`202 with ${label} body is accepted without retrying`, async () => {
      const { conversions, calls, clock } = client([response]);
      assert.equal(await conversions.report(CLICK), 'accepted');
      assert.equal(calls.length, 1);
      assert.deepEqual(clock.sleeps, []);
    });
  }

  it('202 with a failed body read is accepted without retrying', async () => {
    class UnreadableResponse extends Response {
      override readonly text = async (): Promise<string> => {
        throw new Error('body disconnected');
      };
    }
    const response = new UnreadableResponse(null, { status: 202 });
    const { conversions, calls, clock } = client([response]);
    assert.equal(await conversions.report(CLICK), 'accepted');
    assert.equal(calls.length, 1);
    assert.deepEqual(clock.sleeps, []);
  });

  it('404 {"status":"unknown_click"} resolves unknown_click', async () => {
    const { conversions, calls } = client([json(404, { status: 'unknown_click' })]);
    assert.equal(await conversions.report(CLICK), 'unknown_click');
    assert.equal(calls.length, 1);
  });

  it('404 not_found (channel not enabled) is a refusal, not retried', async () => {
    const body = { error: 'the CrawlClick app is not enabled on this deployment', code: 'not_found' };
    const { conversions, calls } = client([json(404, body)]);
    await assert.rejects(conversions.report(CLICK), (e: unknown) => {
      assert.ok(e instanceof CrawlClickApiError);
      assert.equal(e.status, 404);
      assert.equal(e.code, 'not_found');
      return true;
    });
    assert.equal(calls.length, 1);
  });

  for (const [status, code] of [
    [400, 'bad_request'],
    [401, 'invalid_key'],
  ] as const) {
    it(`${status} ${code} throws without retrying`, async () => {
      const { conversions, calls } = client([json(status, { error: 'x', code })]);
      await assert.rejects(conversions.report(CLICK), { name: 'CrawlClickApiError', code });
      assert.equal(calls.length, 1);
    });
  }

  it('retries network errors, 429, 500 and 503 with exponential backoff', async () => {
    const { conversions, calls, clock } = client([
      new Error('ECONNRESET'),
      json(429, { error: 'x', code: 'rate_limited' }),
      json(500, { error: 'x', code: 'internal' }),
      new Response(null, { status: 503, headers: { 'retry-after': '1' } }),
      json(202, { status: 'duplicate' }),
    ]);
    assert.equal(await conversions.report(CLICK), 'duplicate');
    assert.equal(calls.length, 5);
    assert.deepEqual(clock.sleeps, [1000, 2000, 4000, 8000]);
  });

  it('waits at least as long as Retry-After before retrying', async () => {
    const { conversions, calls, clock } = client([
      json(429, { error: 'x', code: 'rate_limited' }, { 'retry-after': '7' }),
      json(202, { status: 'accepted' }),
    ]);
    assert.equal(await conversions.report(CLICK), 'accepted');
    assert.equal(calls.length, 2);
    assert.equal(clock.sleeps[0], 7000);
  });

  it('caps a large Retry-After at 60 seconds', async () => {
    const { conversions, clock } = client([
      json(429, { error: 'x', code: 'rate_limited' }, { 'retry-after': '99999' }),
      json(202, { status: 'accepted' }),
    ]);
    assert.equal(await conversions.report(CLICK), 'accepted');
    assert.equal(clock.sleeps[0], 60_000);
  });

  it('gives up after five attempts', async () => {
    const { conversions, clock } = client(Array.from({ length: 5 }, () => json(503, { code: 'unavailable' })));
    await assert.rejects(conversions.report(CLICK), (e: unknown) => {
      assert.ok(e instanceof ConversionNotDeliveredError);
      assert.equal(e.attempts, 5);
      assert.equal(e.lastStatus, 503);
      return true;
    });
    assert.equal(clock.sleeps.length, 4);
  });

  it('reads CRAWLCLICK_CONVERSION_KEY', () => {
    assert.throws(() => ConversionsClient.fromEnv({}, {}), /CRAWLCLICK_CONVERSION_KEY is not set/);
    assert.ok(ConversionsClient.fromEnv({ fetch: async () => json(202, {}) }, { CRAWLCLICK_CONVERSION_KEY: 'cck_x' }));
  });
});
