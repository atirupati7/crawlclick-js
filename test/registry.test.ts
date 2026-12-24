import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AD_ELIGIBLE_PHASES,
  claimedAgent,
  findAgent,
  loadRegistry,
  matchSignatureAgent,
  matchUserAgent,
  parseRegistry,
  parseSignatureAgent,
} from '../src/index.js';
import { json, registryFixture, scriptedFetch } from './helpers.js';

const registry = registryFixture();
const id = (ua: string) => matchUserAgent(registry, ua)?.id;

describe('registry fixture', () => {
  it('is the published shape', () => {
    assert.match(registry.last_reviewed, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(registry.agents.length > 20);
    for (const a of registry.agents) {
      assert.ok(['training', 'search_index', 'user_live', 'agentic', 'unknown'].includes(a.phase), a.id);
      for (const token of a.ua_match) assert.equal(token, token.toLowerCase(), a.id);
      for (const s of a.rdns_suffixes) assert.ok(s.startsWith('.'), `${a.id} ${s}`);
      // Training crawls are never ad-eligible.
      if (a.phase === 'training') assert.equal(a.ad_eligible, false, a.id);
    }
    assert.deepEqual(AD_ELIGIBLE_PHASES, ['search_index', 'user_live', 'agentic']);
  });
});

describe('matchUserAgent', () => {
  it('matches vendor user agents case-insensitively', () => {
    assert.equal(id('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)'), 'gptbot');
    assert.equal(id('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot'), 'chatgpt-user');
    assert.equal(id('Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)'), 'oai-searchbot');
    assert.equal(id('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)'), 'claudebot');
    assert.equal(id('anthropic-ai'), 'claudebot');
    assert.equal(id('Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)'), 'perplexitybot');
    assert.equal(id('Perplexity-User/1.0'), 'perplexity-user');
  });

  it('respects registry order: specific Google agents before Googlebot', () => {
    assert.equal(id('Mozilla/5.0 (compatible; GoogleOther)'), 'googleother');
    assert.equal(id('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'googlebot');
    assert.equal(id('Google-CloudVertexBot'), 'google-cloudvertexbot');
  });

  it('returns undefined for browsers and empty values', () => {
    assert.equal(id('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36'), undefined);
    assert.equal(matchUserAgent(registry, ''), undefined);
    assert.equal(matchUserAgent(registry, undefined), undefined);
  });

  it('marks Googlebot and Bingbot as identified but never monetised', () => {
    assert.equal(findAgent(registry, 'googlebot')?.ad_eligible, false);
    assert.equal(findAgent(registry, 'bingbot')?.ad_eligible, false);
  });
});

describe('Signature-Agent', () => {
  it('parses both spellings', () => {
    assert.equal(parseSignatureAgent('"https://chatgpt.com"'), 'https://chatgpt.com');
    assert.equal(parseSignatureAgent('g="https://agent.bot.goog/"'), 'https://agent.bot.goog');
    assert.equal(parseSignatureAgent('"HTTPS://ChatGPT.com/", x="other"'), 'https://chatgpt.com');
    assert.equal(parseSignatureAgent(undefined), '');
  });

  it('identifies a browser-UA agent only when the request is signed', () => {
    const browser = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36';
    const signed = {
      'User-Agent': browser,
      'Signature-Agent': '"https://chatgpt.com"',
      Signature: 'sig1=:AAAA:',
      'Signature-Input': 'sig1=("@method");keyid="k"',
    };
    assert.equal(claimedAgent(registry, signed)?.id, 'chatgpt-agent');
    assert.equal(claimedAgent(registry, new Headers(signed))?.id, 'chatgpt-agent');
    const { Signature: _omit, ...unsigned } = signed;
    assert.equal(claimedAgent(registry, unsigned), undefined);
    assert.equal(matchSignatureAgent(registry, 'g="https://agent.bot.goog"')?.id, 'google-agent');
  });

  it('prefers the user agent over Signature-Agent', () => {
    const headers = {
      'user-agent': 'Google-Agent',
      'signature-agent': '"https://chatgpt.com"',
      signature: 'x',
      'signature-input': 'y',
    };
    assert.equal(claimedAgent(registry, headers)?.id, 'google-agent');
  });
});

describe('parseRegistry optional fields', () => {
  it('fills in missing optional agent fields', () => {
    const parsed = parseRegistry({
      last_reviewed: '2026-12-20',
      agents: [
        {
          id: 'minimal',
          vendor: 'Acme',
          product: 'Bot',
          phase: 'user_live',
          ad_eligible: true,
          ua_match: ['minimalbot'],
        },
      ],
    });
    assert.deepEqual(parsed.agents[0], {
      id: 'minimal',
      vendor: 'Acme',
      product: 'Bot',
      phase: 'user_live',
      ad_eligible: true,
      ua_match: ['minimalbot'],
      signature_agent: null,
      key_directory: null,
      ip_range_source: null,
      rdns_suffixes: [],
      supports_signature: false,
    });
    const browser = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36';
    const headers = {
      'User-Agent': browser,
      'Signature-Agent': '"https://example.com"',
      Signature: 'sig1=:AAAA:',
      'Signature-Input': 'sig1=("@method");keyid="k"',
    };
    assert.equal(claimedAgent(parsed, headers), undefined);
  });
});

describe('loadRegistry', () => {
  it('fetches and validates', async () => {
    const { fetch, calls } = scriptedFetch([json(200, registry)]);
    const loaded = await loadRegistry({ fetch });
    assert.equal(calls[0]?.url, 'https://docs.crawlclick.com/crawlers.json');
    assert.equal(loaded.agents.length, registry.agents.length);
  });

  it('rejects a wrong shape and a failed fetch', async () => {
    assert.throws(() => parseRegistry({ agents: 'no' }), /not a CrawlClick crawler registry/);
    const { fetch } = scriptedFetch([json(503, {})]);
    await assert.rejects(loadRegistry({ fetch }), /HTTP 503/);
  });
});
