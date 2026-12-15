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
