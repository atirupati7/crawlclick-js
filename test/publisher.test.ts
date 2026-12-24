import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CRAWLER_PROBE_UA,
  HUMAN_PROBE_UA,
  IntegrationCheckError,
  integrationCheck,
  isValidCheckPath,
  normaliseHost,
  type FetchLike,
} from '../src/index.js';

type Answer = { status: number; headers?: Record<string, string> } | Error;

function edge(crawler: Answer, human: Answer) {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, init });
    const ua = (init?.headers as Record<string, string>)['user-agent'];
    const answer = ua === CRAWLER_PROBE_UA ? crawler : human;
    if (answer instanceof Error) throw answer;
    return new Response('<html></html>', { status: answer.status, headers: answer.headers ?? {} });
  };
  return { fetch, seen };
}

const SERVED = { 'x-crawlclick': 'served', 'cache-control': 'private, no-store' };

describe('integrationCheck', () => {
  it('is ready when only the crawler probe is routed and cache-safe', async () => {
    const { fetch, seen } = edge({ status: 200, headers: SERVED }, { status: 200, headers: { 'cache-control': 'public, max-age=60' } });
    const result = await integrationCheck('WWW.Example.com', { fetch, now: () => 1_796_342_400_000 });
    assert.deepEqual(result, {
      host: 'www.example.com',
      path: '/',
      ready: true,
      crawler: { status: 200, crawlclick_routed: true, cache_safe: true },
      human: { status: 200, crawlclick_routed: false, cache_safe: false },
      message: 'Worker routing and fail-safe human bypass are visible from the public Internet',
      checked_at: 1_796_342_400,
    });
    assert.deepEqual(
      seen.map((s) => (s.init?.headers as Record<string, string>)['user-agent']),
      [CRAWLER_PROBE_UA, HUMAN_PROBE_UA],
    );
    for (const s of seen) {
      assert.equal(s.url, 'https://www.example.com/');
      assert.equal(s.init?.redirect, 'manual');
      assert.equal((s.init?.headers as Record<string, string>).accept, 'text/html,application/xhtml+xml');
    }
  });

  it('is not ready when the crawler probe fell back to the origin', async () => {
    const { fetch } = edge({ status: 200 }, { status: 200 });
    const result = await integrationCheck('www.example.com', { fetch });
    assert.equal(result.ready, false);
    assert.equal(result.message, 'The public route is not ready; confirm the Worker route and current one-time credentials');
  });

  it('is not ready when the human probe is routed, or on a 5xx', async () => {
    assert.equal((await integrationCheck('a.example', { fetch: edge({ status: 200, headers: SERVED }, { status: 200, headers: SERVED }).fetch })).ready, false);
    assert.equal((await integrationCheck('a.example', { fetch: edge({ status: 502, headers: SERVED }, { status: 200 }).fetch })).ready, false);
    assert.equal((await integrationCheck('a.example', { fetch: edge({ status: 200, headers: SERVED }, { status: 500 }).fetch })).ready, false);
  });

  it('requires both private and no-store', async () => {
    const result = await integrationCheck('a.example', {
      fetch: edge({ status: 200, headers: { 'x-crawlclick': 'served', 'cache-control': 'no-store' } }, { status: 200 }).fetch,
    });
    assert.equal(result.crawler.cache_safe, false);
    assert.equal(result.ready, false);
  });

  it('treats a relayed redirect as a status below 500', async () => {
    const result = await integrationCheck('a.example', {
      path: '/old',
      fetch: edge({ status: 301, headers: { ...SERVED, location: '/new' } }, { status: 301, headers: { location: '/new' } }).fetch,
    });
    assert.equal(result.ready, true);
    assert.equal(result.path, '/old');
  });

  it('raises when a probe cannot complete', async () => {
    await assert.rejects(
      integrationCheck('a.example', { fetch: edge(new Error('certificate has expired'), { status: 200 }).fetch }),
      (e: unknown) => e instanceof IntegrationCheckError && /certificate/.test(e.message),
    );
  });

  it('validates the path like the console', async () => {
    assert.ok(isValidCheckPath('/'));
    assert.ok(isValidCheckPath('/a/b?c=d'));
    assert.ok(!isValidCheckPath('a'));
    assert.ok(!isValidCheckPath('//evil.example/'));
    assert.ok(!isValidCheckPath('/a#b'));
    assert.ok(!isValidCheckPath('/a\nb'));
    assert.ok(!isValidCheckPath('/' + 'a'.repeat(2048)));
    await assert.rejects(integrationCheck('a.example', { path: '//x', fetch: edge({ status: 200 }, { status: 200 }).fetch }), IntegrationCheckError);
  });

  it('normalises the host from a URL', () => {
    assert.equal(normaliseHost('https://WWW.Example.com/some/path?x'), 'www.example.com');
    assert.equal(normaliseHost(' example.com:8443 '), 'example.com:8443');
  });

  it('throws IntegrationCheckError for a site that is not a host', () => {
    for (const site of ['exa mple.com', 'https://', '  ']) {
      assert.throws(() => normaliseHost(site), IntegrationCheckError);
    }
  });

  it('rejects an invalid site in integrationCheck without calling fetch', async () => {
    let called = false;
    const fetch: FetchLike = async () => {
      called = true;
      return new Response('', { status: 200 });
    };
    await assert.rejects(() => integrationCheck('exa mple.com', { fetch }), IntegrationCheckError);
    assert.equal(called, false);
  });
});
