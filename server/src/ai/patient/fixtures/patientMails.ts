// Strictly synthetic patient mail fixtures for C4 tests.
// No real patients, real names, real phone numbers, real email addresses, or real cases.

import type { PatientMailInput } from '../types.js';

export const REF_DATE = '2027-01-16T09:00:00Z';

export const SYNTHETIC_CLEAN_WITH_ENVELOPE: PatientMailInput = {
  subject: 'Fever and cough update - Asha Verma',
  from: { name: 'Asha Verma', address: 'asha.verma@example.test' },
  to: [{ name: 'Dr. Rao', address: 'clinic@example.test' }],
  referenceDate: REF_DATE,
  receivedAt: REF_DATE,
  body: [
    'Dear Dr. Rao,',
    '',
    'Patient: Asha Verma (34F)',
    'UHID: 44712',
    'Phone: +91 98765 00001',
    'Email: asha.verma@example.test',
    'Hospital: Sunrise Care Clinic',
    '',
    'I have had high fever of 102F and a dry cough since 12 Jan 2027. No shortness of breath or chest pain. Paracetamol 500 mg. reduced the fever for a few hours.',
    'Please confirm my slot for Monday.',
    '',
    'Warm regards,',
    'Asha Verma',
    '+91 98765 00001',
    '',
    'On Wed, Jan 13, 2027 at 10:15 AM, Sunrise Care Clinic <clinic@example.test> wrote:',
    '> Please share your current symptoms and temperature.',
  ].join('\n'),
};

export const SYNTHETIC_ELDERLY_DOB_CASE: PatientMailInput = {
  from: { name: 'Rohan Kulkarni', address: 'rohan.k@example.test' },
  referenceDate: REF_DATE,
  receivedAt: REF_DATE,
  body: [
    'Hello Doctor,',
    '',
    'My father has knee swelling and morning stiffness since 2027-01-02.',
    'DOB: 1962-05-10',
    'Sex: Male',
    'He takes amlodipine 5 mg daily for blood pressure.',
    '',
    'Thanks & regards,',
    'Rohan Kulkarni',
    'Sent from my iPhone',
  ].join('\n'),
};

export const SYNTHETIC_UNSPECIFIED_DEMOGRAPHICS: PatientMailInput = {
  referenceDate: REF_DATE,
  body: [
    'Hi,',
    'I have had burning sensation during urination and mild lower abdominal pain since yesterday. No fever.',
    'Thanks,',
  ].join('\n'),
};

export const SYNTHETIC_INLINE_AGE_AND_DATES: PatientMailInput = {
  from: { name: 'Kavita Nair', address: 'kavita.nair@example.test' },
  referenceDate: REF_DATE,
  body: [
    'Dear Dr. Menon, I am a 46-year-old female with recurrent migraine and nausea since 09/01/2027. Ibuprofen 400 mg helped slightly.',
    'Regards, Kavita Nair',
  ].join('\n'),
};

export const SYNTHETIC_PEDIATRIC_INFANT: PatientMailInput = {
  referenceDate: REF_DATE,
  body: [
    'Hello,',
    'My 8 months old son has had mild cough and nasal congestion for 3 days, no fever.',
    'Thank you',
  ].join('\n'),
};

export const SYNTHETIC_FORWARDED_THREAD_ONLY: PatientMailInput = {
  from: { name: 'Vikram Das', address: 'vikram.das@example.test' },
  referenceDate: REF_DATE,
  body: [
    'Dear Doctor,',
    '',
    '---------- Forwarded message ---------',
    'From: Lab Desk <lab@example.test>',
    'Date: 2027-01-14',
    'Subject: Report',
    'Please see attached report for fever.',
  ].join('\n'),
};

export const SYNTHETIC_NON_CLINICAL_BILLING: PatientMailInput = {
  from: { name: 'Meera Iyer', address: 'meera.iyer@example.test' },
  referenceDate: REF_DATE,
  body: [
    'Dear Clinic Team,',
    'Please send my consultation invoice and receipt for the visit on 10 Jan 2027. Also confirm if my Tuesday slot is booked.',
    'Regards,',
    'Meera Iyer',
  ].join('\n'),
};

export const SYNTHETIC_VAGUE_UNCLEAR: PatientMailInput = {
  from: { name: 'Suresh Babu', address: 'suresh.b@example.test' },
  referenceDate: REF_DATE,
  body: [
    'Hi Doctor,',
    'Not feeling right since last week, please help and call me.',
    'Thanks,',
    'Suresh Babu',
  ].join('\n'),
};

export const SYNTHETIC_LEAKY_NAME_IN_CLINICAL: PatientMailInput = {
  from: { name: 'Ananya Deshmukh', address: 'ananya.d@example.test' },
  knownNames: ['Ananya Deshmukh', 'Priya Sen'],
  referenceDate: REF_DATE,
  body: [
    'Dear Doctor,',
    'Ananya Deshmukh and her sister Priya Sen both developed a skin rash and fever 2 days ago.',
    'Regards,',
    'Ananya Deshmukh',
  ].join('\n'),
};

export const SYNTHETIC_LEAKY_ODD_SPACED_NAME: PatientMailInput = {
  from: { name: 'Meera Iyer', address: 'meera.iyer@example.test' },
  referenceDate: REF_DATE,
  body: 'I have persistent headache since yesterday and M e e r a  I y e r noted dizziness.',
};

export const SYNTHETIC_LEAKY_PHONE_IN_CLINICAL: PatientMailInput = {
  referenceDate: REF_DATE,
  body: 'I have chest pain since yesterday, please call 9876543210 immediately.',
};

export const SYNTHETIC_LEAKY_UHID_AND_DOCTOR_IN_CLINICAL: PatientMailInput = {
  referenceDate: REF_DATE,
  body: 'My UHID 44712 shows high blood sugar and Dr. Subramanian advised insulin yesterday.',
};

export const SYNTHETIC_LEAKY_HOSPITAL_IN_CLINICAL: PatientMailInput = {
  referenceDate: REF_DATE,
  body: 'I visited Northwind Hospital yesterday for severe abdominal pain and vomiting.',
};

export const SYNTHETIC_LEAKY_UNPARSED_DATE_IN_CLINICAL: PatientMailInput = {
  referenceDate: REF_DATE,
  body: 'I have had fever and cough since 99/99/2027.',
};
