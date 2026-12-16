// C2 acceptance: two requests about the same sender get different codes, and no fixture's name,
// address or number appears in the encoded request.
import { describe, expect, it } from 'vitest';
import { FakePresidio, FIXTURES } from './fixtures/mails.js';
import { amountBand, encode, HttpPresidio, PresidioUnavailable, relativeDate } from './index.js';

const NOW = new Date('2026-12-15T05:00:00Z');
const run = (i: number) => {
  const f = FIXTURES[i]!;
  return encode({ parties: f.parties, fields: f.fields }, new FakePresidio(f.presidio), { now: NOW });
};

describe('ai/encode: nothing identifying leaves', () => {
  it.each(FIXTURES.map((f, i) => [f.label, i] as const))('hides every name, address and number: %s', async (_label, i) => {
    const { request } = await run(i);
    const sent = JSON.stringify(request);
    for (const secret of FIXTURES[i]!.secrets) expect(sent, secret).not.toContain(secret);
  });

  it('keeps the codebook out of the request, and it maps codes back to names', async () => {
    const { request, codebook } = await run(0);
    const org = request.parties.find((p) => p.role === 'vendor')!;
    expect(codebook.get(org.code)).toBe('Sunrise Traders Pvt Ltd');
    expect(JSON.stringify(request)).not.toContain('codebook');
  });

  it('fails closed when Presidio cannot be reached', async () => {
    const down = { analyze: async () => { throw new Error('connection refused'); } };
    await expect(encode({ parties: [], fields: { subject: 'Hello Meera' } }, down, { now: NOW })).rejects.toBeInstanceOf(PresidioUnavailable);
  });
});

describe('ai/encode: codes', () => {
  it('gives the same sender different codes in two requests', async () => {
    const first = await run(0);
    const second = await run(0);
    const firstCodes = first.request.parties.map((p) => p.code);
    const secondCodes = second.request.parties.map((p) => p.code);
    for (const code of firstCodes) expect(secondCodes).not.toContain(code);
  });

  it('uses one code per party within a request, for every name they go by', async () => {
    const { request } = await run(0);
    const org = request.parties.find((p) => p.role === 'vendor')!.code;
    const person = request.parties.find((p) => p.role === 'vendor contact')!.code;
    expect(request.fields.subject).toContain(org);
    expect(request.fields.firstLines).toContain(person);
    expect(request.parties.filter((p) => p.role === 'vendor')).toHaveLength(1);
    expect(org).toMatch(/^ORG_[A-Z2-9]{5}$/);
    expect(person).toMatch(/^PERSON_[A-Z2-9]{5}$/);
  });

  it('codes people and organisations found only in the text, with a neutral role', async () => {
    const { request } = await run(2);
    expect(request.parties.map((p) => [p.kind, p.role]).sort()).toEqual([
      ['org', 'organisation mentioned'], ['person', 'director'], ['person', 'person mentioned'],
    ]);
    // "Arjun" alone is the known director "Arjun Rao": one code, not a second person.
    const director = request.parties.find((p) => p.role === 'director')!.code;
    expect(request.fields.firstLines?.startsWith(`${director} asked`)).toBe(true);
  });

  it('refuses a role that could carry a name', async () => {
    const bad = [{ kind: 'person' as const, names: ['Meera'], role: 'Meera Iyer' }];
    await expect(encode({ parties: bad, fields: {} }, new FakePresidio([]), { now: NOW })).rejects.toThrow(/role/);
  });
});

describe('ai/encode: facts instead of text', () => {
  it('turns amounts into bands', async () => {
    expect((await run(0)).request.fields.firstLines).toContain('[amount ₹10k–1 lakh]');
    expect((await run(1)).request.fields.firstLines).toContain('[amount ₹1–10 lakh]');
    expect(amountBand(999)).toBe('under ₹1k');
    expect(amountBand(5_00_00_000)).toBe('over ₹1 crore');
  });

  it('turns dates into distances from now', async () => {
    expect((await run(0)).request.fields.firstLines).toContain('[date: in 4 weeks]');
    expect((await run(2)).request.fields.subject).toBe('Board meeting on [date: in 3 weeks]');
    expect((await run(3)).request.fields.firstLines).toContain('[date: in 5 days]');
    expect(relativeDate(new Date('2026-12-15T00:00:00Z'), NOW)).toBe('today');
    expect(relativeDate(new Date('2026-12-14T00:00:00Z'), NOW)).toBe('1 day ago');
  });

  it('drops quasi-identifiers as plain placeholders', async () => {
    const third = (await run(2)).request.fields.firstLines;
    expect(third).toContain('[place]');
    expect(third).toContain('[id number]');
    const first = (await run(0)).request.fields.firstLines;
    expect(first).toContain('[email]');
    expect(first).toContain('[phone]');
    expect((await run(3)).request.fields.subject).toBe(`Bill for consumer [number]`);
  });
});

describe('ai/encode: the Presidio client', () => {
  it('sends the text and reads the findings', async () => {
    const seen: string[] = [];
    const client = new HttpPresidio('http://presidio:3000', async (url, init) => {
      seen.push(url, init.body);
      return { ok: true, status: 200, json: async () => ({ findings: [{ type: 'PERSON', start: 0, end: 5, score: 0.9 }] }) };
    });
    expect(await client.analyze('Meera wrote')).toEqual([{ type: 'PERSON', start: 0, end: 5, score: 0.9 }]);
    expect(seen).toEqual(['http://presidio:3000/analyze', JSON.stringify({ text: 'Meera wrote' })]);
  });

  it('treats an error or a finding outside the text as unavailable', async () => {
    const failing = new HttpPresidio('http://p', async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await expect(failing.analyze('x')).rejects.toBeInstanceOf(PresidioUnavailable);
    const wild = new HttpPresidio('http://p', async () => ({ ok: true, status: 200, json: async () => ({ findings: [{ type: 'PERSON', start: 0, end: 99, score: 1 }] }) }));
    await expect(wild.analyze('short')).rejects.toBeInstanceOf(PresidioUnavailable);
  });
});

describe('ai/encode: review fixes', () => {
  it('drops a long number written with commas, and bands an amount with spaces or commas', async () => {
    const none = { analyze: async () => [] };
    const { request } = await encode({ parties: [], fields: { body: 'Ref 1,20,000 and 123,456,789. Pay ₹  4,200 or 1,500 lakhs' } }, none, { now: NOW });
    const sent = request.fields.body!;
    expect(sent).not.toMatch(/1,20,000|123,456,789|4,200|1,500/);
    expect(sent).toContain('[amount ₹1k–10k]');
    expect(sent).toContain('[amount over ₹1 crore]');
  });

  it('refuses a text too long for Presidio without calling it', async () => {
    let called = false;
    const client = new HttpPresidio('http://presidio.test', async () => { called = true; return { ok: true, status: 200, json: async () => ({ findings: [] }) }; });
    await expect(client.analyze('x'.repeat(70_000))).rejects.toBeInstanceOf(PresidioUnavailable);
    expect(called).toBe(false);
  });

  it('gives up on a call that hangs, failing closed', async () => {
    const hang = (_url: string, init: { signal?: unknown }) => new Promise<never>((_resolve, reject) => {
      (init.signal as AbortSignal).addEventListener('abort', () => reject(new Error('aborted')));
    });
    const client = new HttpPresidio('http://presidio.test', hang, 50);
    await expect(client.analyze('Hello')).rejects.toBeInstanceOf(PresidioUnavailable);
  });

  it('does not mint an extra person when a known name appears inside an email or link', async () => {
    const none = { analyze: async () => [] };
    const { request, codebook } = await encode({
      parties: [{ kind: 'person', names: ['Meera Iyer', 'Meera'], addresses: ['meera@example.com'], role: 'vendor contact' }],
      fields: { body: 'Meera Iyer <meera@example.com> sent https://example.com/meera' },
    }, none, { now: NOW });
    expect(request.parties).toHaveLength(1);
    expect(codebook.size).toBe(1);
    const code = request.parties[0]!.code;
    expect(request.fields.body).toBe(`${code} <[email]> sent [link]`);
  });

  it('handles long repeated tokens without backtracking delays', async () => {
    const none = { analyze: async () => [] };
    const start = performance.now();
    await encode({
      parties: [],
      fields: {
        letters: 'a'.repeat(32_000),
        commas: `${'1,'.repeat(16_000)}x`,
      },
    }, none, { now: NOW });
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
