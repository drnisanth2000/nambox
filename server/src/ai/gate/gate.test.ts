// C1 acceptance: at least 60 synthetic mails, 20 of each kind. Every patient mail is caught, every
// unsure mail is treated as patient, and the owner's one-click correction is recorded and used.
import { describe, expect, it } from 'vitest';
import { ORDINARY, PATIENT, UNSURE } from './fixtures/mails.js';
import { classify, correctGate, gate, InMemoryGateMemory, shapeOf } from './index.js';

describe('ai/gate: the fixtures', () => {
  it('has at least 20 synthetic mails of each kind', () => {
    expect(ORDINARY.length).toBeGreaterThanOrEqual(20);
    expect(PATIENT.length).toBeGreaterThanOrEqual(20);
    expect(UNSURE.length).toBeGreaterThanOrEqual(20);
  });

  it('uses only reserved example domains', () => {
    for (const mail of [...ORDINARY, ...PATIENT, ...UNSURE]) {
      expect(mail.from, mail.label).toMatch(/@[\w.-]+\.(example|test)$/);
    }
  });
});

describe('ai/gate: sorting', () => {
  it.each(PATIENT.map((m) => [m.label, m] as const))('catches patient mail: %s', (_label, mail) => {
    const result = classify(mail);
    expect(result.verdict).toBe('patient');
    expect(result.treatAsPatient).toBe(true);
  });

  it.each(UNSURE.map((m) => [m.label, m] as const))('treats unsure mail as patient: %s', (_label, mail) => {
    const result = classify(mail);
    expect(result.verdict).not.toBe('ordinary');
    expect(result.treatAsPatient).toBe(true);
  });

  it.each(ORDINARY.map((m) => [m.label, m] as const))('lets ordinary mail through: %s', (_label, mail) => {
    const result = classify(mail);
    expect(result.verdict).toBe('ordinary');
    expect(result.treatAsPatient).toBe(false);
  });

  it('gives reasons in plain words, never quoting the mail', () => {
    for (const mail of [...PATIENT, ...UNSURE]) {
      for (const reason of classify(mail).reasons) {
        expect(reason).not.toContain(mail.subject || '\u0000');
        expect(reason).toMatch(/^[a-z][a-z ,'"()-]+$/i);
      }
    }
  });
});

describe('ai/gate: the owner corrects a wrong guess (decision 210)', () => {
  const journal = UNSURE.find((m) => m.label === 'journal newsletter')!;
  const quietPatient = ORDINARY.find((m) => m.label === 'friend dinner plan')!;

  it('records the correction by shape, holding no address or text', async () => {
    const memory = new InMemoryGateMemory();
    const correction = await correctGate(journal, 'unsure', 'ordinary', 'owner-1', memory, new Date('2026-12-15T05:00:00Z'));
    expect(memory.corrections).toEqual([correction]);
    expect(correction).toMatchObject({ was: 'unsure', now: 'ordinary', by: 'owner-1', at: '2026-12-15T05:00:00.000Z' });
    expect(correction.shape).toMatch(/^sender:[0-9a-f]{64}$/);
    expect(JSON.stringify(correction)).not.toContain('journal');
  });

  it('gates the same shape the owner\'s way next time: unsure to ordinary', async () => {
    const memory = new InMemoryGateMemory();
    expect((await gate(journal, memory)).treatAsPatient).toBe(true);
    await correctGate(journal, 'unsure', 'ordinary', 'owner-1', memory);
    const next = { ...journal, subject: 'New guidelines on asthma treatment' };
    const result = await gate(next, memory);
    expect(result).toMatchObject({ verdict: 'ordinary', treatAsPatient: false, fromOwnerCorrection: true });
  });

  it('gates the same shape the owner\'s way next time: ordinary to patient', async () => {
    const memory = new InMemoryGateMemory();
    expect((await gate(quietPatient, memory)).treatAsPatient).toBe(false);
    await correctGate(quietPatient, 'ordinary', 'patient', 'owner-1', memory);
    const result = await gate({ ...quietPatient, subject: 'Lunch on Sunday?' }, memory);
    expect(result).toMatchObject({ verdict: 'patient', treatAsPatient: true, fromOwnerCorrection: true });
  });

  it('matches the shape whatever the letter case of the address', async () => {
    expect(await shapeOf({ from: ' Alerts@Journal.example ' })).toBe(await shapeOf({ from: 'alerts@journal.example' }));
  });

  it('leaves other senders alone', async () => {
    const memory = new InMemoryGateMemory();
    await correctGate(journal, 'unsure', 'ordinary', 'owner-1', memory);
    const other = UNSURE.find((m) => m.label === 'medical conference')!;
    expect((await gate(other, memory)).treatAsPatient).toBe(true);
  });

  it('uses the latest correction when the owner changes their mind', async () => {
    const memory = new InMemoryGateMemory();
    await correctGate(journal, 'unsure', 'ordinary', 'owner-1', memory);
    await correctGate(journal, 'ordinary', 'patient', 'owner-1', memory);
    expect((await gate(journal, memory)).verdict).toBe('patient');
  });

  it('never lets an "ordinary" correction pass a mail that carries a health ID', async () => {
    const memory = new InMemoryGateMemory();
    await correctGate(journal, 'unsure', 'ordinary', 'owner-1', memory);
    const withId = { ...journal, body: 'Reader ID 91-0000-1111-2222 attached to your subscription.' };
    const result = await gate(withId, memory);
    expect(result).toMatchObject({ verdict: 'patient', treatAsPatient: true, fromOwnerCorrection: false });
  });
});

describe('ai/gate: review fixes', () => {
  const mail = (body: string, extra: Partial<{ from: string; subject: string; attachmentNames: string[] }> = {}) => ({
    from: 'someone@sample.example', subject: 'Hello', body, ...extra,
  });

  it('catches an ABHA number written with spaces, dashes, dots or nothing between the groups', () => {
    for (const id of ['91 0000 1111 2222', '91–0000–1111–2222', '91.0000.1111.2222', '91000011112222']) {
      expect(classify(mail(`Number ${id} attached`)).verdict, id).toBe('patient');
    }
  });

  it('is not fooled by an invisible character or a lookalike letter', () => {
    expect(classify(mail('Please send the dis​charge summary')).verdict).toBe('patient');
    expect(classify(mail('Please send the ｄｉｓｃｈａｒｇｅ summary')).verdict).toBe('patient');
  });

  it('treats a scan named without "report" or "scan" as patient', () => {
    expect(classify(mail('Had an MRI yesterday')).treatAsPatient).toBe(true);
    expect(classify(mail('CT tomorrow at ten')).treatAsPatient).toBe(true);
    expect(classify(mail('See attached', { attachmentNames: ['ct.pdf'] })).treatAsPatient).toBe(true);
    expect(classify(mail('See attached', { attachmentNames: ['contract.pdf'] })).treatAsPatient).toBe(false);
  });

  it('a health ID with spaces still overrides an earlier "ordinary"', async () => {
    const memory = new InMemoryGateMemory();
    const m = mail('Quarterly newsletter', { from: 'news@sample.example' });
    await correctGate(m, 'unsure', 'ordinary', 'owner', memory);
    expect((await gate({ ...m, body: 'ID 91 0000 1111 2222' }, memory)).treatAsPatient).toBe(true);
  });

  it('a sender with a display name has the same shape as the bare address', async () => {
    expect(await shapeOf({ from: 'Journal <Alerts@Journal.example>' })).toBe(await shapeOf({ from: 'alerts@journal.example' }));
    await expect(shapeOf({ from: 'odd\ud800@sample.example' })).resolves.toMatch(/^sender:[0-9a-f]{64}$/);
  });

  it('clinical words alone make a mail unsure, not ordinary', () => {
    const r = classify(mail('Should I increase the dose?', { subject: 'Question' }));
    expect([r.verdict, r.treatAsPatient]).toEqual(['unsure', true]);
  });

  it('reads a family illness in linear time, and still catches it', () => {
    expect(classify(mail('my mother is unwell since Monday')).treatAsPatient).toBe(true);
    const t = Date.now();
    classify(mail('my mother '.repeat(16_000)));
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('recognises a case sheet or discharge summary by its file name alone', () => {
    for (const name of ['case_sheet_bed12.pdf', 'Discharge-Summary.pdf']) {
      expect(classify(mail('', { subject: 'See attached', attachmentNames: [name] })).treatAsPatient, name).toBe(true);
    }
  });

  it('keeps words apart across Unicode line separators', () => {
    expect(classify(mail('discharge\u2028summary', { subject: '' })).verdict).toBe('patient');
    expect(classify(mail('discharge\u2029summary', { subject: '' })).verdict).toBe('patient');
  });

  it('a mail of only invisible characters counts as having no text', () => {
    for (const body of ['\u200b', '\u2060']) {
      expect(classify(mail(body, { subject: '' })).verdict).toBe('unsure');
    }
  });
});
