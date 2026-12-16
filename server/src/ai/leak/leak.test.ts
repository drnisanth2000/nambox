// C3 acceptance: a planted name, a planted phone and a name with odd spacing all block, and an
// error inside the checker blocks too. Synthetic names and numbers only.
import { describe, expect, it } from 'vitest';
import { checkLeak, InMemoryBlockLog, sendIfClean, type LeakContext } from './index.js';

const CONTEXT: LeakContext = {
  names: ['Meera Iyer', 'Sunrise Traders Pvt Ltd', 'Ram'],
  addresses: ['accounts@sunrise.example'],
  strict: false,
};

/** A clean request, shaped like the encoder's output. */
const clean = (firstLines = 'Please find our invoice for [amount ₹10k–1 lakh] due [date: in 4 weeks]. Regards, PERSON_7U7PX, [email], [phone]') => ({
  parties: [{ code: 'ORG_4M9NM', kind: 'org', role: 'vendor' }, { code: 'PERSON_7U7PX', kind: 'person', role: 'vendor contact' }],
  fields: { subject: 'Invoice INV-2041 from ORG_4M9NM', firstLines },
});

describe('ai/leak: what passes', () => {
  it('passes a properly encoded request', () => {
    expect(checkLeak(clean(), CONTEXT)).toEqual({ ok: true });
  });

  it('does not mistake a code, band or placeholder for a leak', () => {
    const request = clean('ORG_4M9NM sent [amount ₹1–10 lakh]; PERSON_7U7PX replies [date: in 12 days]. Invoice INV-2041.');
    expect(checkLeak(request, { ...CONTEXT, strict: true })).toEqual({ ok: true });
  });
});

describe('ai/leak: what blocks', () => {
  const blocks = (firstLines: string, context: LeakContext = CONTEXT) => {
    const result = checkLeak(clean(firstLines), context);
    return result.ok ? [] : result.hits;
  };

  it('blocks a planted name', () => {
    expect(blocks('Regards, Meera Iyer')).toContain('name');
    expect(blocks('Regards, Iyer')).toContain('name');
    expect(blocks('Sent by Sunrise Traders')).toContain('name');
    expect(blocks('Thanks,\nRam')).toContain('name');
  });

  it('blocks a name with odd spacing, punctuation, case or hidden characters', () => {
    for (const odd of ['M e e r a  I y e r', 'MEERA-IYER', 'meera.iyer', 'Mee\u200bra Iyer', 'Ｍｅｅｒａ Iyer', 'm.e.e.r.a', 'SunriseTraders']) {
      expect(blocks(`Regards, ${odd}`), odd).toContain('name');
    }
  });

  it('blocks a planted phone, however it is written', () => {
    for (const phone of ['9876543210', '+91 98765 43210', '098765-43210', '98765.43210', '(98765) 43210']) {
      expect(blocks(`Call ${phone}`), phone).toContain('phone');
    }
  });

  it('blocks addresses and the ID patterns', () => {
    expect(blocks('write to accounts@sunrise.example')).toEqual(expect.arrayContaining(['address', 'email']));
    expect(blocks('or someone@else.example')).toContain('email');
    expect(blocks('PAN ABCPK1234F')).toContain('pan');
    expect(blocks('GSTIN 29ABCDE1234F1Z5')).toContain('gstin');
    expect(blocks('Aadhaar 2345 6789 0124')).toContain('aadhaar');
    expect(blocks('a/c 918020041122334')).toContain('account_number');
    expect(blocks('IFSC UTIB0001234')).toContain('ifsc');
  });

  it('checks every field, keys included', () => {
    const request = { ...clean(), extra: { 'Meera Iyer': 'x' } };
    expect(checkLeak(request, CONTEXT)).toEqual({ ok: false, hits: ['name'] });
  });

  it('uses the stricter set for patient requests', () => {
    const strict = { ...CONTEXT, strict: true };
    for (const [text, kind] of [
      ['UHID 000123 follow-up', 'health_id'], ['seen on 12 Jan 2027', 'date'], ['on 12/01/2027', 'date'],
      ['referred by Dr. Rao', 'doctor_name'], ['sample 44712', 'long_number'],
    ] as const) {
      expect(blocks(text), text).toEqual([]);
      expect(blocks(text, strict), text).toContain(kind);
    }
  });

  it('names only the kinds of hit, never the text it found', () => {
    const result = checkLeak(clean('Regards, Meera Iyer, 9876543210'), CONTEXT);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.hits).toEqual(expect.arrayContaining(['name', 'phone']));
    expect(JSON.stringify(result)).not.toMatch(/meera|9876/i);
  });
});

describe('ai/leak: fails closed', () => {
  it('blocks when the check itself errors', () => {
    const loop: Record<string, unknown> = { fields: { subject: 'x' } };
    loop.self = loop;
    expect(checkLeak(loop, CONTEXT)).toEqual({ ok: false, hits: ['checker_error'] });
    const throwing = { get fields(): string { throw new Error('boom'); } };
    expect(checkLeak(throwing, CONTEXT)).toEqual({ ok: false, hits: ['checker_error'] });
    expect(checkLeak({ f: () => 1 }, CONTEXT)).toEqual({ ok: false, hits: ['checker_error'] });
    expect(checkLeak(clean(), { ...CONTEXT, names: null as unknown as string[] })).toEqual({ ok: false, hits: ['checker_error'] });
  });

  it('sends only a clean request, and records a block without sending', async () => {
    const log = new InMemoryBlockLog();
    let sends = 0;
    const send = async () => { sends++; return 'answer'; };
    const now = () => new Date('2026-12-15T05:30:00Z');

    expect(await sendIfClean(clean(), CONTEXT, send, log, now)).toEqual({ sent: true, answer: 'answer' });
    expect(await sendIfClean(clean('Regards, Meera'), CONTEXT, send, log, now)).toEqual({ sent: false, hits: ['name'] });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(await sendIfClean(loop, CONTEXT, send, log, now)).toEqual({ sent: false, hits: ['checker_error'] });

    expect(sends).toBe(1);
    expect(log.blocks).toEqual([
      { at: '2026-12-15T05:30:00.000Z', strict: false, hits: ['name'] },
      { at: '2026-12-15T05:30:00.000Z', strict: false, hits: ['checker_error'] },
    ]);
  });
});

describe('ai/leak: review fixes', () => {
  const blocks = (firstLines: string, strict = false) => {
    const result = checkLeak(clean(firstLines), { ...CONTEXT, strict });
    return result.ok ? [] : result.hits;
  };

  it('blocks an IFSC code in any case', () => {
    expect(blocks('Branch utib0001234')).toContain('ifsc');
    expect(blocks('Branch UTIB0001234')).toContain('ifsc');
  });

  it('blocks a PAN broken up by spaces or an invisible character', () => {
    expect(blocks('Tax id ABCPK\u200b1234F')).toContain('pan');
    expect(blocks('Tax id ABCPK 1234 F')).toContain('pan');
    expect(blocks('Tax id abcpk-1234-f')).toContain('pan');
  });

  it('refuses a Date, URL or class instance instead of reading nothing from it', () => {
    for (const odd of [new Date('2027-01-12T10:30:00Z'), new URL('https://example.test/x'), new (class Box { a = 1 })()]) {
      expect(checkLeak({ fields: { sent: odd } }, CONTEXT)).toEqual({ ok: false, hits: ['checker_error'] });
    }
    expect(checkLeak(Object.assign(Object.create(null) as object, { a: 'fine' }), CONTEXT)).toEqual({ ok: true });
  });

  it('in strict mode, blocks a doctor with an initial or in capitals, and an ISO timestamp', () => {
    expect(blocks('Seen by Dr. A. Rao', true)).toContain('doctor_name');
    expect(blocks('Seen by DR RAO', true)).toContain('doctor_name');
    expect(blocks('Please draft a reply', true)).not.toContain('doctor_name');
    expect(blocks('Visit at 2027-01-12T10:30:00Z', true)).toContain('date');
  });

  it('blocks two phone numbers separated by a slash without merging them into one 20-digit run', () => {
    expect(blocks('Call 9876543210 / 9123456789')).toContain('phone');
    expect(blocks('Call 98765 43210')).toContain('phone');
  });

  it('blocks PAN, GSTIN and IFSC preceded by an underscore', () => {
    expect(blocks('PAN_ABCPK1234F')).toContain('pan');
    expect(blocks('GSTIN_29ABCDE1234F1Z5')).toContain('gstin');
    expect(blocks('IFSC_UTIB0001234')).toContain('ifsc');
  });

  it('handles a long run of letters without @ quickly (no ReDoS)', () => {
    const start = Date.now();
    expect(blocks('a'.repeat(32_000))).toEqual([]);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('rejects custom toJSON, non-index array properties, and accessor getters', () => {
    const arrayWithToJson = Object.assign(['fine'], { toJSON: () => 'Meera Iyer' });
    const objWithToJson = { a: 'fine', toJSON: () => 'Meera Iyer' };
    const arrayWithExtra = Object.assign(['fine'], { extra: 'hidden' });
    const objWithGetter = Object.defineProperty({}, 'a', { enumerable: true, get: () => 'Meera Iyer' });
    for (const bad of [arrayWithToJson, objWithToJson, arrayWithExtra, objWithGetter]) {
      expect(checkLeak(bad, CONTEXT)).toEqual({ ok: false, hits: ['checker_error'] });
    }
  });

  it('blocks partially spaced short names without false-matching inside longer words', () => {
    const ctx = { names: ['Ram'], addresses: [], strict: false };
    expect(checkLeak(clean('Regards, R am'), ctx)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak(clean('Regards, Ra m'), ctx)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak(clean('Regards, R a m'), ctx)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak(clean('The program is ready'), ctx)).toEqual({ ok: true });
  });

  it('catches adjacent space-grouped phone numbers and multiline Aadhaar/phone within a field without merging separate fields', () => {
    const emptyCtx = { names: [], addresses: [], strict: false };
    // Adjacent space-separated phones must still report phone in non-strict mode.
    const adjacent = checkLeak({ text: 'Call 98765 43210 91234 56789' }, emptyCtx);
    expect(adjacent.ok).toBe(false);
    if (!adjacent.ok) expect(adjacent.hits).toContain('phone');

    // Multiline Aadhaar and phone within one field must be caught.
    const multiAadhaar = checkLeak({ text: '2345\n6789\n0124' }, { names: [], addresses: [], strict: true });
    expect(multiAadhaar.ok).toBe(false);
    if (!multiAadhaar.ok) expect(multiAadhaar.hits).toContain('aadhaar');

    const multiPhone = checkLeak({ text: '98765\n43210' }, emptyCtx);
    expect(multiPhone.ok).toBe(false);
    if (!multiPhone.ok) expect(multiPhone.hits).toContain('phone');

    // Separate fields with short digit groups must NOT merge into an Aadhaar/phone.
    expect(checkLeak({ a: '2345', b: '6789', c: '0124' }, emptyCtx)).toEqual({ ok: true });
  });

  it('catches non-ASCII Unicode decimal digits (e.g. Devanagari) and month-first written dates with two-digit years', () => {
    const strictCtx = { names: [], addresses: [], strict: true };
    // Unlabeled 5+ digit ID written in Devanagari digits must hit long_number in strict mode.
    const devanagariId = checkLeak({ text: 'Case ref १२३४५' }, strictCtx);
    expect(devanagariId.ok).toBe(false);
    if (!devanagariId.ok) expect(devanagariId.hits).toContain('long_number');

    // Devanagari phone number must hit phone even in non-strict mode.
    const devanagariPhone = checkLeak({ text: 'Call ९८७६५ ४३२१०' }, { names: [], addresses: [], strict: false });
    expect(devanagariPhone.ok).toBe(false);
    if (!devanagariPhone.ok) expect(devanagariPhone.hits).toContain('phone');

    // Month-first written dates with two-digit years must hit date in strict mode.
    for (const sample of ['Seen on Mar 14, 24', "Seen on March 14 '24", 'Seen on Jan 5th, 24']) {
      const res = checkLeak({ text: sample }, strictCtx);
      expect(res.ok, sample).toBe(false);
      if (!res.ok) expect(res.hits, sample).toContain('date');
    }
  });

  it('blocks Unicode invisibles/marks, clinical ID/date/doctor variants, grouped IFSC/PAN/GSTIN, DAG/sparse DoS, and nullish context', async () => {
    const empty = { names: [], addresses: [], strict: false };
    const strict = { names: [], addresses: [], strict: true };

    // Unicode invisibles, combining marks, and literal FIELD_SEP cannot split phones/IDs.
    for (const t of ['Call 98765\u034f43210', 'Call 98765\u061c43210', 'Call 98765\ufe0f43210', 'Call 98765\u030143210', 'Call 98765\u001e43210']) {
      const r = checkLeak({ t }, empty);
      expect(r.ok, t).toBe(false);
      if (!r.ok) expect(r.hits, t).toContain('phone');
    }

    // Clinical health_id variants with underscore/digit/punctuation boundaries.
    for (const t of ['Patient UHID_1234', 'Chart MRN_42', 'Patient UHID1234', 'IP#1234', 'CR No 1234', 'Ward 4 Bed 12']) {
      const r = checkLeak({ t }, strict);
      expect(r.ok, t).toBe(false);
      if (!r.ok) expect(r.hits, t).toContain('health_id');
    }

    // Clinical & ISO date variants without false positives on normal clinical text.
    for (const t of ['Admitted 14-Mar-2024', 'Admitted 14/Mar/2024', 'Admitted 2024/03/14', 'Date: 14 / 03 / 2024', 'DOB_14/03/2024', 'Admitted on March 14', 'Visit in Mar 2024']) {
      const r = checkLeak({ t }, strict);
      expect(r.ok, t).toBe(false);
      if (!r.ok) expect(r.hits, t).toContain('date');
    }
    expect(checkLeak({ t: 'Adult in fifties with chronic cough for two weeks. BP 120/80. May need spirometry.' }, strict)).toEqual({ ok: true });

    // Doctor name variants.
    for (const t of ['Seen by Dr.(Mrs.) Rao', 'Seen by Doctor Rao', 'Dr_Rao reviewed', 'Signed Rao, M.D.']) {
      const r = checkLeak({ t }, strict);
      expect(r.ok, t).toBe(false);
      if (!r.ok) expect(r.hits, t).toContain('doctor_name');
    }

    // Grouped IFSC, PAN, GSTIN, and 19+-digit account numbers.
    expect(checkLeak({ t: 'IFSC UTIB 000 1234' }, empty)).toEqual({ ok: false, hits: ['ifsc'] });
    expect(checkLeak({ t: 'PAN ABCPK 12 34 F' }, empty)).toEqual({ ok: false, hits: ['pan'] });
    expect(checkLeak({ t: 'GSTIN 29/ABCDE/1234/F/1Z5' }, empty)).toEqual({ ok: false, hits: ['gstin'] });
    expect(checkLeak({ t: 'Ref 1234567890123456789' }, empty)).toEqual({ ok: false, hits: ['account_number'] });

    // Name diacritics, @-splitting, and reversed short names.
    expect(checkLeak({ t: 'Regards, Renee' }, { names: ['Renée'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'Regards, M@e@e@r@a' }, { names: ['Meera Iyer'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'Regards, Wu Li' }, { names: ['Li Wu'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });

    // Exponential DAG and sparse array fail closed quickly with checker_error.
    let dag: Record<string, unknown> = { a: 'clean' };
    for (let i = 0; i < 18; i++) dag = { l: dag, r: dag };
    expect(checkLeak(dag, empty)).toEqual({ ok: false, hits: ['checker_error'] });
    // eslint-disable-next-line no-sparse-arrays
    expect(checkLeak([1, , 3], empty)).toEqual({ ok: false, hits: ['checker_error'] });

    // sendIfClean handles nullish context without throwing.
    const log = new InMemoryBlockLog();
    let called = false;
    const out = await sendIfClean({ t: 'clean' }, null as unknown as LeakContext, async () => { called = true; return 'ok'; }, log);
    expect(out).toEqual({ sent: false, hits: ['checker_error'] });
    expect(called).toBe(false);
    expect(log.blocks).toHaveLength(1);
  });

  it('bounds repeated Dr.( scans, catches month + apostrophe 2-digit year, and catches split 2-letter known names', () => {
    const strict: LeakContext = { names: [], addresses: [], strict: true };

    // Bounded doctor_name parenthetical scan: repeated "Dr.(" finishes fast and still catches multiline/long qualifiers
    const start = Date.now();
    expect(checkLeak({ t: 'Dr.('.repeat(32_000) }, strict)).toEqual({ ok: true });
    expect(checkLeak({ t: 'Dr.   ('.repeat(16_000) }, strict)).toEqual({ ok: true });
    expect(Date.now() - start).toBeLessThan(200);
    expect(checkLeak({ t: 'Seen by Dr.(Mrs.) Rao' }, strict)).toEqual({ ok: false, hits: ['doctor_name'] });
    expect(checkLeak({ t: 'Seen by Dr.(Mrs.\n) Qex' }, strict)).toEqual({ ok: false, hits: ['doctor_name'] });
    expect(checkLeak({ t: 'Seen by Dr.(Consultant Senior Cardiologist Fellow) Rao' }, strict)).toEqual({ ok: false, hits: ['doctor_name'] });

    // Month + apostrophe-prefixed 2-digit year (with or without space) without matching relative durations
    expect(checkLeak({ t: "Visit in Mar '25" }, strict)).toEqual({ ok: false, hits: ['date'] });
    expect(checkLeak({ t: "Visit in Mar'25" }, strict)).toEqual({ ok: false, hits: ['date'] });
    expect(checkLeak({ t: 'Visit in March ’25' }, strict)).toEqual({ ok: false, hits: ['date'] });
    expect(checkLeak({ t: 'Visit in March’25' }, strict)).toEqual({ ok: false, hits: ['date'] });
    expect(checkLeak({ t: 'Symptoms for 3 months, follow up in 25 days' }, strict)).toEqual({ ok: true });

    // Separator-split 2-letter known name caught without matching inside unrelated words
    const shortCtx: LeakContext = { names: ['Li'], addresses: [], strict: false };
    expect(checkLeak({ t: 'Patient L.i reported cough' }, shortCtx)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'Patient L i reported cough' }, shortCtx)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'Clinical lipid profile normal' }, shortCtx)).toEqual({ ok: true });
  });

  it('catches homoglyphs/leet/digit-split names, obfuscated addresses, IP_No/OP-No, skips substring false positives, and passes checked snapshot to send', async () => {
    const strict: LeakContext = {
      names: ['Meera Iyer', 'Anil'],
      addresses: ['accounts@sunrise.example'],
      strict: true,
    };

    // Cyrillic/Greek lookalikes in names and IDs.
    expect(checkLeak({ t: 'Patient M\u0435era Iy\u0435r' }, strict)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'U\u0422IB0001234' }, { ...strict, strict: false })).toEqual({ ok: false, hits: ['ifsc'] });

    // Leet-digit and digit-interleaved names, without matching pure numbers or substrings inside unrelated words.
    expect(checkLeak({ t: 'M33ra Iy3r' }, strict)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'M1e2e3r4a' }, { names: ['Meera'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'Use vanilla settings' }, { names: ['Anil'], addresses: [], strict: false })).toEqual({ ok: true });

    // Glued/affixed names and multi-word runs (without spaces) still trigger a leak hit.
    expect(checkLeak({ t: 'xMeeraIyerx' }, strict)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'MeeraIyerReport' }, strict)).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'qM33raq' }, { names: ['Meera'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'XSunriseTradersY' }, { names: ['Sunrise Traders'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });
    expect(checkLeak({ t: 'aSunriseTradersb' }, { names: ['Sunrise Traders Pvt Ltd'], addresses: [], strict: false })).toEqual({ ok: false, hits: ['name'] });

    // Obfuscated addresses with [at]/[dot] or (at)/(dot), with or without known addresses.
    const obfAddr = checkLeak({ t: 'Write to accounts [at] sunrise [dot] example' }, strict);
    expect(obfAddr.ok).toBe(false);
    if (!obfAddr.ok) expect(obfAddr.hits).toEqual(expect.arrayContaining(['address', 'email']));
    expect(checkLeak({ t: 'Write to someone (at) else (dot) example' }, { names: [], addresses: [], strict: false })).toEqual({ ok: false, hits: ['email'] });

    // Short hospital IDs with underscore or hyphen before No.
    expect(checkLeak({ t: 'IP_No: 1234' }, strict)).toEqual({ ok: false, hits: ['health_id'] });
    expect(checkLeak({ t: 'OP-No: 42' }, strict)).toEqual({ ok: false, hits: ['health_id'] });

    // sendIfClean passes a frozen checked snapshot to send so later caller mutation cannot alter what leaves.
    const log = new InMemoryBlockLog();
    const mutable = { fields: { subject: 'Clean subject' } };
    let sentSubject = '';
    const out = await sendIfClean(
      mutable,
      { names: ['Meera'], addresses: [], strict: false },
      async (checked) => {
        mutable.fields.subject = 'Meera';
        sentSubject = checked.fields.subject;
        return 'ok';
      },
      log,
    );
    expect(out).toEqual({ sent: true, answer: 'ok' });
    expect(sentSubject).toBe('Clean subject');
  });
});

