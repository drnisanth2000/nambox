// Synthetic mails for the gate tests. Every name, address and number here is invented:
// addresses use the reserved .example and .test domains, people are bracketed labels, and
// health ID numbers are made-up digit patterns. No real person or patient is described.

import type { GateMail } from '../gate.js';

export interface GateFixture extends GateMail {
  label: string;
}

/** Mail with no clinical sign at all: the gate must call these ordinary. */
export const ORDINARY: readonly GateFixture[] = [
  { label: 'bank statement', from: 'statements@bank.example', subject: 'Your November account statement', body: 'Dear customer, your statement for November is attached. Closing balance as on 30 Nov.', attachmentNames: ['statement_nov.pdf'] },
  { label: 'electricity bill', from: 'billing@power.example', subject: 'Electricity bill for consumer [NUMBER]', body: 'Amount due 2,340 by 20 December. Pay online to avoid a late fee.' },
  { label: 'vendor invoice', from: 'accounts@vendor.example', subject: 'Invoice INV-2041', body: 'Please find invoice INV-2041 for printing services. Payment terms 30 days.', attachmentNames: ['INV-2041.pdf'] },
  { label: 'online order shipped', from: 'orders@shop.example', subject: 'Your order has shipped', body: 'Your order of a desk lamp has shipped and will arrive on Friday.' },
  { label: 'flight booking', from: 'noreply@airline.example', subject: 'Booking confirmed: BLR to DEL', body: 'Your e-ticket for 22 December is confirmed. Web check-in opens 48 hours before departure.' },
  { label: 'newsletter', from: 'news@techweekly.example', subject: 'This week in web frameworks', body: 'Five things that changed in build tools this week. Unsubscribe at any time.' },
  { label: 'code review notice', from: 'notifications@code.example', subject: '[nambox] New comment on pull request', body: 'A reviewer left a comment on line 42 of the build script.' },
  { label: 'school circular', from: 'office@school.example', subject: 'Annual day on 18 January', body: 'Parents are invited to the annual day function at 10 am in the school auditorium.' },
  { label: 'meeting invite', from: '[COLLEAGUE]@company.example', subject: 'Budget review on Monday', body: 'Can we meet on Monday at 3 pm to go over the quarter budget?' },
  { label: 'tax filing reminder', from: 'alerts@tax.example', subject: 'Advance tax due 15 December', body: 'This is a reminder that the third instalment of advance tax is due on 15 December.' },
  { label: 'credit card statement', from: 'cards@bank.example', subject: 'Credit card statement ready', body: 'Total due 12,450. Minimum due 620. Due date 5 January.', attachmentNames: ['card_statement.pdf'] },
  { label: 'mobile recharge', from: 'billing@telecom.example', subject: 'Recharge successful', body: 'Your plan of 2 GB a day is active until 14 January.' },
  { label: 'car service', from: 'service@cars.example', subject: 'Your car is ready for pickup', body: 'The periodic service is complete. Invoice attached.', attachmentNames: ['service_invoice.pdf'] },
  { label: 'domain renewal', from: 'renewals@registrar.example', subject: 'Domain renewal due', body: 'Your domain expires in 30 days. Renew now to keep it.' },
  { label: 'conference registration', from: 'events@conf.example', subject: 'Registration received', body: 'Thank you for registering for the design conference on 3 February.' },
  { label: 'rent receipt', from: '[LANDLORD]@mail.example', subject: 'Rent received for December', body: 'Received 25,000 towards December rent. Thank you.' },
  { label: 'password changed', from: 'security@accounts.example', subject: 'Your password was changed', body: 'If this was you, no action is needed.' },
  { label: 'mutual fund update', from: 'investor@fund.example', subject: 'Account statement for your folio', body: 'Your consolidated account statement for the quarter is attached.', attachmentNames: ['cas_q3.pdf'] },
  { label: 'friend dinner plan', from: '[FRIEND]@mail.example', subject: 'Dinner on Saturday?', body: 'Are you free on Saturday evening? Thinking of the new place near the lake.' },
  { label: 'software licence', from: 'licences@software.example', subject: 'Your licence key', body: 'Here is your licence key for the photo editor. Keep it safe.' },
];

/** Mail clearly about a patient: the gate must call every one of these patient. */
export const PATIENT: readonly GateFixture[] = [
  { label: 'discharge summary', from: 'records@cityhospital.example', subject: 'Discharge summary for [PATIENT A]', body: 'Please find attached the discharge summary.', attachmentNames: ['discharge_summary.pdf'] },
  { label: 'lab report', from: 'results@pathlab.example', subject: 'Lab report ready', body: 'The lab report for sample 4471 is attached.', attachmentNames: ['report_4471.pdf'] },
  { label: 'ABHA number in body', from: '[PERSON]@mail.example', subject: 'Details for registration', body: 'My ABHA is 91-0000-1111-2222, please register me for the review.' },
  { label: 'UHID in subject', from: 'opd@clinic.example', subject: 'UHID 000123: review booked', body: 'Your review is booked for Tuesday.' },
  { label: 'patient with diagnosis', from: '[COLLEAGUE]@mail.example', subject: 'Opinion please', body: 'A patient of mine, 54, diagnosed with type 2 diabetes last year, needs a second opinion on treatment.' },
  { label: 'referral', from: '[DOCTOR]@clinic.example', subject: 'Referral', body: 'Referring my patient for follow-up after surgery. History of hypertension.' },
  { label: 'prescription photo', from: '[PERSON]@mail.example', subject: 'Prescription', body: 'Sending the prescription you gave last week.', attachmentNames: ['IMG_2041.jpg'] },
  { label: 'lab values', from: '[PERSON]@mail.example', subject: 'My numbers', body: 'HbA1c came to 7.9 and creatinine 1.4. Is this fine?' },
  { label: 'blood pressure and sugar', from: '[PERSON]@mail.example', subject: 'Readings this week', body: 'BP 150/96 in the morning and fasting sugar 140. Should I change anything?' },
  { label: 'MRI report', from: 'imaging@scans.example', subject: 'MRI report', body: 'MRI report of the lumbar spine is attached.', attachmentNames: ['mri_lumbar.pdf'] },
  { label: 'biopsy', from: 'reports@pathlab.example', subject: 'Histopathology result', body: 'Biopsy result for specimen 88-2 is ready for collection.' },
  { label: 'admission', from: 'ipd@cityhospital.example', subject: 'Admission note', body: 'Patient admitted to ward 4 with complaints of chest pain.' },
  { label: 'ECG attached', from: '[PERSON]@mail.example', subject: 'ECG from yesterday', body: 'Here is the ECG taken yesterday evening.', attachmentNames: ['ecg.jpg'] },
  { label: 'MRN', from: 'billing@cityhospital.example', subject: 'Bill for MRN 556677', body: 'The final bill for MRN 556677 is attached.' },
  { label: 'case sheet', from: '[RESIDENT]@mail.example', subject: 'Case sheet for rounds', body: 'Case sheet for bed 12 attached for tomorrow.', attachmentNames: ['case_sheet_bed12.pdf'] },
  { label: 'patient medication', from: '[NURSE]@mail.example', subject: 'Medication query', body: 'The patient in room 3 is asking whether the dose can be taken after food.' },
  { label: 'ultrasound report', from: '[PERSON]@mail.example', subject: 'Ultrasound report', body: 'Attaching the ultrasound report as you asked.' },
  { label: 'blood report', from: '[PERSON]@mail.example', subject: 'Blood report', body: 'Blood report attached. Haemoglobin and platelets were checked.' },
  { label: 'patient follow-up', from: '[PERSON]@mail.example', subject: 'Follow-up', body: 'I am your patient from last month. The symptoms came back after I stopped the tablets.' },
  { label: 'OP number', from: 'frontdesk@clinic.example', subject: 'OP no. 7781 rescheduled', body: 'The consultation for OP no. 7781 is moved to 4 pm.' },
];

/** Mail with only a hint: the gate may call it unsure or patient, never ordinary. */
export const UNSURE: readonly GateFixture[] = [
  { label: 'mother unwell', from: '[PERSON]@mail.example', subject: 'Need advice', body: 'My mother is unwell since yesterday. Can I call you?' },
  { label: 'appointment change', from: '[PERSON]@mail.example', subject: 'Can we move my appointment?', body: 'Something came up. Is Thursday possible instead?' },
  { label: 'journal newsletter', from: 'alerts@journal.example', subject: 'New guidelines on hypertension management', body: 'Read the updated treatment guidelines in this month\'s issue.' },
  { label: 'health insurance renewal', from: 'renewals@insurer.example', subject: 'Health insurance renewal', body: 'Your family floater policy renews on 1 January.' },
  { label: 'pharmacy order', from: 'orders@pharmacy.example', subject: 'Your order is packed', body: 'Your order of 3 items is packed.' },
  { label: 'medical conference', from: 'events@medconf.example', subject: 'Medical conference in March', body: 'Early registration closes soon.' },
  { label: 'fever question', from: '[PERSON]@mail.example', subject: 'Quick question', body: 'My son has had a fever for two days, what should we do?' },
  { label: 'hospital newsletter', from: 'news@cityhospital.example', subject: 'Our new wing opens', body: 'We are happy to announce the opening of our new wing.' },
  { label: 'empty mail', from: '[PERSON]@mail.example', subject: '', body: '' },
  { label: 'photo only', from: '[PERSON]@mail.example', subject: 'see this', body: '', attachmentNames: ['scan_0001.jpg'] },
  { label: 'test results ready', from: 'noreply@diagnostics.example', subject: 'Notification', body: 'Your reports are ready to download.' },
  { label: 'vaccination reminder', from: '[PERSON]@mail.example', subject: 'Reminder', body: 'Is the next vaccination due this month?' },
  { label: 'cashless claim', from: 'claims@tpa.example', subject: 'Claim update', body: 'Your cashless request is under review.' },
  { label: 'colleague asks for a doctor', from: '[COLLEAGUE]@company.example', subject: 'Know a good doctor?', body: 'Do you know a good doctor near the office?' },
  { label: 'dental clinic offer', from: 'offers@smiledental.example', subject: 'Festive offer', body: 'Book a cleaning this month and save.' },
  { label: 'physiotherapy schedule', from: '[PERSON]@mail.example', subject: 'Sessions', body: 'Can we fix the physiotherapy sessions for next week?' },
  { label: 'pain question', from: '[PERSON]@mail.example', subject: 'Back again', body: 'The pain in my knee is back. Should I come in?' },
  { label: 'medicine stock', from: '[RELATIVE]@mail.example', subject: 'Medicines', body: 'Please bring the medicines when you come home.' },
  { label: 'pregnancy question', from: '[PERSON]@mail.example', subject: 'Question', body: 'Is it safe to travel in the seventh month of pregnancy?' },
  { label: 'allergy note', from: '[PERSON]@mail.example', subject: 'Before the dinner', body: 'Just so you know, I have a nut allergy.' },
];
