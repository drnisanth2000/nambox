import { describe, expect, it } from 'vitest';
import { InMemoryBlockLog } from '../leak/index.js';
import {
  buildPatientCaseQuestion,
  CASE_QUESTION_PROMPT,
  CLINICAL_DISCLAIMER,
  NO_AI_HELP_REASON,
  sendPatientQuestionIfClean,
  toPhiRecordContent,
  type Deidentifier,
} from './index.js';
import {
  REF_DATE,
  SYNTHETIC_CLEAN_WITH_ENVELOPE,
  SYNTHETIC_ELDERLY_DOB_CASE,
  SYNTHETIC_FORWARDED_THREAD_ONLY,
  SYNTHETIC_INLINE_AGE_AND_DATES,
  SYNTHETIC_LEAKY_HOSPITAL_IN_CLINICAL,
  SYNTHETIC_LEAKY_NAME_IN_CLINICAL,
  SYNTHETIC_LEAKY_ODD_SPACED_NAME,
  SYNTHETIC_LEAKY_PHONE_IN_CLINICAL,
  SYNTHETIC_LEAKY_UHID_AND_DOCTOR_IN_CLINICAL,
  SYNTHETIC_LEAKY_UNPARSED_DATE_IN_CLINICAL,
  SYNTHETIC_NON_CLINICAL_BILLING,
  SYNTHETIC_PEDIATRIC_INFANT,
  SYNTHETIC_UNSPECIFIED_DEMOGRAPHICS,
  SYNTHETIC_VAGUE_UNCLEAR,
} from './fixtures/patientMails.js';

describe('ai/patient: builds generic case questions cleanly', () => {
  it('extracts age band, sex, relative dates, and strips greetings, metadata, signatures, and quoted threads', async () => {
    const result = await buildPatientCaseQuestion(SYNTHETIC_CLEAN_WITH_ENVELOPE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.sensitivity).toBe('phi');
    expect(result.question.ageBand).toBe('30s');
    expect(result.question.sex).toBe('female');
    expect(result.question.question).toBe(CASE_QUESTION_PROMPT);
    expect(result.question.label).toBe(CLINICAL_DISCLAIMER);

    const joined = result.question.clinicalSentences.join(' ');
    expect(joined).toContain('fever of 102F');
    expect(joined).toContain('dry cough');
    expect(joined).toContain('4 days ago');
    expect(joined).toContain('Paracetamol 500 mg.');

    // Stripped elements must never appear anywhere in the outgoing question.
    const serialized = JSON.stringify(result.question);
    expect(serialized).not.toMatch(/asha|verma|rao|sunrise|44712|98765|example\.test/i);
    expect(serialized).not.toMatch(/dear|warm regards|please confirm my slot|please share your current/i);
    expect(serialized).not.toMatch(/12 jan 2027|jan 13, 2027|\b34\b/i);
  });

  it('computes age band from DOB without leaking DOB or exact birth year, and strips mobile footers', async () => {
    const result = await buildPatientCaseQuestion(SYNTHETIC_ELDERLY_DOB_CASE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.question.ageBand).toBe('60s');
    expect(result.question.sex).toBe('male');
    const serialized = JSON.stringify(result.question);
    expect(serialized).toContain('2 weeks ago');
    expect(serialized).toContain('amlodipine 5 mg');
    expect(serialized).not.toMatch(/1962|2027-01-02|rohan|kulkarni|iphone|thanks/i);
  });

  it('defaults ageBand and sex to unspecified when absent', async () => {
    const result = await buildPatientCaseQuestion(SYNTHETIC_UNSPECIFIED_DEMOGRAPHICS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.question.ageBand).toBe('unspecified');
    expect(result.question.sex).toBe('unspecified');
    expect(result.question.clinicalSentences).toEqual([
      'I have had burning sensation during urination and mild lower abdominal pain since yesterday.',
      'No fever.',
    ]);
  });

  it('scrubs inline exact ages and converts numeric DD/MM/YYYY dates to relative dates', async () => {
    const result = await buildPatientCaseQuestion(SYNTHETIC_INLINE_AGE_AND_DATES);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.question.ageBand).toBe('40s');
    expect(result.question.sex).toBe('female');
    const serialized = JSON.stringify(result.question);
    expect(serialized).toContain('40s');
    expect(serialized).toContain('1 week ago');
    expect(serialized).not.toMatch(/\b46\b|09\/01\/2027|kavita|nair|menon|regards/i);
  });

  it('maps infant months-old expressions to infant band without exact age in months', async () => {
    const result = await buildPatientCaseQuestion(SYNTHETIC_PEDIATRIC_INFANT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.question.ageBand).toBe('infant');
    expect(result.question.sex).toBe('male');
    const serialized = JSON.stringify(result.question);
    expect(serialized).not.toMatch(/\b8\b/);
  });

  it('integrates with a Presidio de-identifier and normalizes placeholders cleanly', async () => {
    const fakePresidio: Deidentifier = {
      async deidentify(text) {
        return {
          text: text
            .replace(/Dr\.\s*Subramanian/g, 'Dr. <PERSON>')
            .replace(/Northwind Hospital/g, '<ORGANIZATION>')
            .replace(/Priya Sen/g, '<PERSON>'),
          detectedNames: ['Dr. Subramanian', 'Northwind Hospital', 'Priya Sen'],
        };
      },
    };

    const result = await buildPatientCaseQuestion(
      {
        referenceDate: REF_DATE,
        body: 'I visited Northwind Hospital yesterday for severe abdominal pain and Dr. Subramanian prescribed antacids.',
      },
      { deidentifier: fakePresidio },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const serialized = JSON.stringify(result.question);
    expect(serialized).not.toMatch(/apollo|subramanian|<person>|<organization>/i);
    expect(serialized).toContain('a clinic');
    expect(serialized).toContain('a clinician');
  });
});

describe('ai/patient: fails closed on unclear, non-clinical, or leaky mails', () => {
  it('fails closed when only a forwarded thread or non-clinical text remains', async () => {
    for (const mail of [
      SYNTHETIC_FORWARDED_THREAD_ONLY,
      SYNTHETIC_NON_CLINICAL_BILLING,
      SYNTHETIC_VAGUE_UNCLEAR,
      { body: '   \n  ' },
    ]) {
      const result = await buildPatientCaseQuestion(mail);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.reason).toBe(NO_AI_HELP_REASON);
    }
  });

  it('fails closed when Presidio errors or throws', async () => {
    const brokenPresidio: Deidentifier = {
      async deidentify() {
        throw new Error('presidio container unavailable');
      },
    };
    const result = await buildPatientCaseQuestion(SYNTHETIC_UNSPECIFIED_DEMOGRAPHICS, {
      deidentifier: brokenPresidio,
    });
    expect(result).toEqual({
      ok: false,
      reason: NO_AI_HELP_REASON,
      causes: ['presidio_error'],
    });
  });

  it('fails closed via strict c3-leak-check when names, odd-spaced names, phones, health IDs, doctor names, or unparsed dates leak', async () => {
    const cases = [
      [SYNTHETIC_LEAKY_NAME_IN_CLINICAL, 'name'],
      [SYNTHETIC_LEAKY_ODD_SPACED_NAME, 'name'],
      [SYNTHETIC_LEAKY_PHONE_IN_CLINICAL, 'phone'],
      [SYNTHETIC_LEAKY_UHID_AND_DOCTOR_IN_CLINICAL, 'health_id'],
      [SYNTHETIC_LEAKY_UNPARSED_DATE_IN_CLINICAL, 'date'],
    ] as const;

    for (const [mail, expectedHit] of cases) {
      const result = await buildPatientCaseQuestion(mail);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.reason).toBe(NO_AI_HELP_REASON);
      expect(result.leakHits).toContain(expectedHit);
      expect(JSON.stringify(result)).not.toMatch(/ananya|priya|meera|98765|44712|subramanian/i);
    }
  });

  it('fails closed when an unredacted hospital/clinic name remains in clinical prose', async () => {
    const result = await buildPatientCaseQuestion(SYNTHETIC_LEAKY_HOSPITAL_IN_CLINICAL);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe(NO_AI_HELP_REASON);
    expect(result.causes).toContain('residual_identifier');
  });

  it('fails closed on Indian IDs (Aadhaar/PAN) or email addresses inside clinical sentences', async () => {
    const withAadhaar = await buildPatientCaseQuestion({
      referenceDate: REF_DATE,
      body: 'I have knee pain and my Aadhaar 2345 6789 0124 is linked.',
    });
    expect(withAadhaar.ok).toBe(false);
    if (!withAadhaar.ok) expect(withAadhaar.leakHits).toContain('aadhaar');

    const withEmail = await buildPatientCaseQuestion({
      referenceDate: REF_DATE,
      body: 'I have persistent cough, please reply to patient.alt@example.test soon.',
    });
    expect(withEmail.ok).toBe(false);
    if (!withEmail.ok) expect(withEmail.leakHits).toContain('email');
  });

  it('never calls send when blocked, and records strict blocks in BlockLog', async () => {
    const log = new InMemoryBlockLog();
    let sends = 0;
    const now = () => new Date('2027-01-16T10:00:00Z');
    const passthroughDeid = { deidentify: async (text: string) => ({ text }) };

    // Fails closed if deidentifier is omitted.
    const noDeid = await sendPatientQuestionIfClean(
      SYNTHETIC_CLEAN_WITH_ENVELOPE,
      async () => {
        sends++;
        return 'should-not-send';
      },
      log,
      { now },
    );
    expect(noDeid.sent).toBe(false);
    if (!noDeid.sent) {
      expect(noDeid.causes).toContain('presidio_error');
    }
    expect(sends).toBe(0);

    const blocked = await sendPatientQuestionIfClean(
      SYNTHETIC_LEAKY_PHONE_IN_CLINICAL,
      async () => {
        sends++;
        return 'should-not-send';
      },
      log,
      { now, deidentifier: passthroughDeid },
    );

    expect(blocked.sent).toBe(false);
    if (!blocked.sent) {
      expect(blocked.reason).toBe(NO_AI_HELP_REASON);
      expect(blocked.leakHits).toContain('phone');
    }
    expect(sends).toBe(0);
    expect(log.blocks).toEqual([
      { at: '2027-01-16T10:00:00.000Z', strict: true, hits: ['account_number', 'long_number', 'phone'] },
    ]);

    const clean = await sendPatientQuestionIfClean(
      SYNTHETIC_CLEAN_WITH_ENVELOPE,
      async (q) => {
        sends++;
        return q.ageBand;
      },
      log,
      { now, deidentifier: passthroughDeid },
    );

    expect(clean.sent).toBe(true);
    if (clean.sent) expect(clean.answer).toBe('30s');
    expect(sends).toBe(1);
    expect(log.blocks).toHaveLength(1);
  });

  it('catches hospital acronyms, lowercase, punctuation, plurals, stripped UHIDs, numbered placeholders, and Unicode names', async () => {
    for (const badFacility of [
      'I visited AIIMS Hospital yesterday for chest pain and fever.',
      'I visited northwind hospital yesterday for chest pain and fever.',
      "I visited St. John's Hospital yesterday for chest pain and fever.",
      'I visited Northwind Hospitals yesterday for chest pain and fever.',
    ]) {
      const res = await buildPatientCaseQuestion({ body: badFacility, referenceDate: '2027-01-16T00:00:00Z' });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.causes).toContain('residual_identifier');
    }

    const genericClinic = await buildPatientCaseQuestion({
      body: 'I visited a local clinic yesterday for chest pain and fever.',
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(genericClinic.ok).toBe(true);

    const uhidLeak = await buildPatientCaseQuestion({
      body: 'UHID: 44712\n\nMy report 44712 shows high blood sugar and fever since yesterday.',
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(uhidLeak.ok).toBe(false);
    if (!uhidLeak.ok) expect(uhidLeak.causes).toContain('residual_identifier');

    const numberedPlaceholder = await buildPatientCaseQuestion({
      body: 'Patient <PERSON_1> has persistent fever and cough for 3 days.',
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(numberedPlaceholder.ok).toBe(false);
    if (!numberedPlaceholder.ok) expect(numberedPlaceholder.causes).toContain('residual_identifier');

    const unicodeName = await buildPatientCaseQuestion({
      body: 'Patient: José García\n\nJosé García has fever and headache since yesterday.',
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(unicodeName.ok).toBe(false);
    if (!unicodeName.ok) expect(unicodeName.leakHits).toContain('name');
  });

  it('preserves lowercase clinical prose on self-intro, scrubs 34-years-old and born in YYYY, and avoids sign-off ReDoS', async () => {
    const prose = await buildPatientCaseQuestion({
      body: 'I am vomiting blood since morning.\nI have had a rash since yesterday, this is very itchy and spreading.',
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(prose.ok).toBe(true);
    if (prose.ok) {
      expect(prose.question.clinicalSentences.join(' ')).toContain('vomiting blood');
      expect(prose.question.clinicalSentences.join(' ')).toContain('very itchy and spreading');
    }

    const hyphenAge = await buildPatientCaseQuestion({
      body: 'I am a 34-years-old female born in 1992 with persistent fever and cough.',
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(hyphenAge.ok).toBe(true);
    if (hyphenAge.ok) {
      expect(hyphenAge.question.ageBand).toBe('30s');
      expect(hyphenAge.question.clinicalSentences.join(' ')).not.toContain('34');
      expect(hyphenAge.question.clinicalSentences.join(' ')).not.toContain('1992');
    }

    const t0 = performance.now();
    await buildPatientCaseQuestion({
      body: `Persistent fever and cough for 2 days.\nRegards${' '.repeat(50_000)}x\nRegards, A${' '.repeat(50_000)}x`,
      referenceDate: '2027-01-16T00:00:00Z',
    });
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('ai/patient: records are typed and stored as phi', () => {
  it('stores patient mail only inside phi facets, keeps plaintext body empty, and excludes telemetry', async () => {
    const ready = await buildPatientCaseQuestion(SYNTHETIC_CLEAN_WITH_ENVELOPE);
    const readyRecord = toPhiRecordContent(SYNTHETIC_CLEAN_WITH_ENVELOPE, ready);

    expect(readyRecord.body).toBe('');
    expect(readyRecord.fields).toEqual({
      sensitivity: 'phi',
      ai_help_status: 'case_question_ready',
      ai_help_notice: null,
      telemetry_excluded: true,
      case_question_built: true,
    });
    expect(readyRecord.phi.sensitivity).toBe('phi');
    expect(readyRecord.phi.body).toBe(SYNTHETIC_CLEAN_WITH_ENVELOPE.body);
    expect(readyRecord.phi.sender_name).toBe('Asha Verma');
    expect(readyRecord.phi.case_question?.ageBand).toBe('30s');

    const failed = await buildPatientCaseQuestion(SYNTHETIC_VAGUE_UNCLEAR);
    const failedRecord = toPhiRecordContent(SYNTHETIC_VAGUE_UNCLEAR, failed);

    expect(failedRecord.body).toBe('');
    expect(failedRecord.fields).toEqual({
      sensitivity: 'phi',
      ai_help_status: 'no_ai_help',
      ai_help_notice: NO_AI_HELP_REASON,
      telemetry_excluded: true,
      case_question_built: false,
    });
    expect(failedRecord.phi.case_question).toBeNull();
  });

  it('handles exact-age variants, infant months metadata, inline greetings, Month-the-DD dates, and clinical/billing isolation', async () => {
    const ref = '2027-01-16T00:00:00Z';

    const ageSex = await buildPatientCaseQuestion({ body: 'I am 34 female with fever.', referenceDate: ref });
    expect(ageSex.ok).toBe(true);
    if (ageSex.ok) {
      expect(ageSex.question.ageBand).toBe('30s');
      expect(ageSex.question.sex).toBe('female');
      expect(ageSex.question.clinicalSentences.join(' ')).not.toContain('34');
    }

    const yearsOfAge = await buildPatientCaseQuestion({ body: 'I am 34 years of age and have persistent cough.', referenceDate: ref });
    expect(yearsOfAge.ok).toBe(true);
    if (yearsOfAge.ok) {
      expect(yearsOfAge.question.ageBand).toBe('30s');
      expect(yearsOfAge.question.clinicalSentences.join(' ')).not.toContain('34');
    }

    const infant = await buildPatientCaseQuestion({ body: 'Age: 8 months\nPersistent fever and cough since yesterday.', referenceDate: ref });
    expect(infant.ok).toBe(true);
    if (infant.ok) expect(infant.question.ageBand).toBe('infant');

    const hiChest = await buildPatientCaseQuestion({ body: 'Hi, I have chest pain.', referenceDate: ref });
    expect(hiChest.ok).toBe(true);
    if (hiChest.ok) expect(hiChest.question.clinicalSentences[0]).toContain('chest pain');

    const dearChest = await buildPatientCaseQuestion({ body: 'Dear Dr Smith, I have chest pain.', referenceDate: ref });
    expect(dearChest.ok).toBe(true);
    if (dearChest.ok) expect(dearChest.question.clinicalSentences[0]).toContain('chest pain');

    const monthTheDay = await buildPatientCaseQuestion({ body: 'I had pain on January the 2nd, 2027.', referenceDate: ref });
    expect(monthTheDay.ok).toBe(true);
    if (monthTheDay.ok) expect(monthTheDay.question.clinicalSentences.join(' ')).not.toMatch(/January|2027/);

    const genericHospital = await buildPatientCaseQuestion({ body: 'Patient was admitted to hospital for fever.', referenceDate: ref });
    expect(genericHospital.ok).toBe(true);

    const billing = await buildPatientCaseQuestion({ body: 'The blood test invoice is 500 rupees.', referenceDate: ref });
    expect(billing.ok).toBe(false);

    const allergy = await buildPatientCaseQuestion({ body: 'I have fever and a rash. Penicillin causes anaphylaxis.', referenceDate: ref });
    expect(allergy.ok).toBe(true);
    if (allergy.ok) expect(allergy.question.clinicalSentences.join(' ')).toContain('anaphylaxis');

    const adviseWorsening = await buildPatientCaseQuestion({ body: 'Please advise, the chest pain is worsening.', referenceDate: ref });
    expect(adviseWorsening.ok).toBe(true);

    const attachedHistory = await buildPatientCaseQuestion({ body: 'Please find attached my fever history.', referenceDate: ref });
    expect(attachedHistory.ok).toBe(true);
  });

  it('fails closed on mid-sentence proper names, locations, short case codes, and records residual_identifier blocks in BlockLog', async () => {
    const ref = '2027-01-16T00:00:00Z';

    const nameLeak = await buildPatientCaseQuestion({ body: 'My wife Priya Sen has high fever and severe headache since yesterday.', referenceDate: ref });
    expect(nameLeak.ok).toBe(false);

    const locationLeak = await buildPatientCaseQuestion({ body: 'I live in London and have fever.', referenceDate: ref });
    expect(locationLeak.ok).toBe(false);

    const caseCodeLeak = await buildPatientCaseQuestion({ body: 'I have fever and my case code is 1234.', referenceDate: ref });
    expect(caseCodeLeak.ok).toBe(false);

    const blockLog = new InMemoryBlockLog();
    const res = await sendPatientQuestionIfClean(
      { body: 'I live in London and have fever.', referenceDate: ref },
      async () => 'never',
      blockLog,
      { deidentifier: { deidentify: async (t) => ({ text: t }) } },
    );
    expect(res.sent).toBe(false);
    expect(blockLog.blocks.length).toBeGreaterThanOrEqual(1);
  });
});
