// Synthetic mails for the encoder tests. Every name, address and number is invented: addresses use
// reserved .example domains, and the ID numbers are made-up patterns (the Aadhaar one is random
// digits that happen to pass the check digit). The fake Presidio below finds exactly the strings
// listed, the way the real service would, so the tests check the encoder and not the model.

import type { Finding, PresidioClient } from '../presidio.js';
import type { KnownParty } from '../encoder.js';

export interface EncodeFixture {
  label: string;
  parties: KnownParty[];
  fields: Record<string, string>;
  /** What the fake Presidio reports, by the exact text it would find. */
  presidio: Array<[string, string]>;
  /** Every string that must not appear in the encoded request. */
  secrets: string[];
}

export const FIXTURES: readonly EncodeFixture[] = [
  {
    label: 'vendor invoice',
    parties: [
      { kind: 'org', names: ['Sunrise Traders Pvt Ltd', 'Sunrise Traders'], addresses: ['accounts@sunrise.example'], role: 'vendor' },
      { kind: 'person', names: ['Meera Iyer', 'Meera'], role: 'vendor contact' },
    ],
    fields: {
      subject: 'Invoice INV-2041 from Sunrise Traders',
      firstLines: 'Dear Sir, please find our invoice for ₹42,500 due on 12 Jan 2027. GSTIN 29ABCDE1234F1Z5. Regards, Meera, accounts@sunrise.example, 98765 43210',
    },
    presidio: [['Sunrise Traders', 'ORGANIZATION'], ['Meera', 'PERSON'], ['29ABCDE1234F1Z5', 'IN_GSTIN'], ['98765 43210', 'IN_PHONE'], ['12 Jan 2027', 'DATE_TIME']],
    secrets: ['Sunrise', 'Meera', 'Iyer', 'accounts@sunrise.example', '29ABCDE1234F1Z5', '98765', '43210', '42,500', '42500'],
  },
  {
    label: 'bank statement with account and Aadhaar',
    parties: [{ kind: 'org', names: ['Axis Bank'], addresses: ['statements@bank.example'], role: 'bank' }],
    fields: {
      subject: 'Statement for a/c 918020041122334',
      firstLines: 'Your Axis Bank statement for November. Aadhaar linked: 2345 6789 0124. Closing balance Rs. 1.2 lakh. Visit https://bank.example/login',
    },
    presidio: [['Axis Bank', 'ORGANIZATION'], ['918020041122334', 'IN_BANK_ACCOUNT'], ['2345 6789 0124', 'IN_AADHAAR'], ['https://bank.example/login', 'URL']],
    secrets: ['Axis', '918020041122334', '2345 6789 0124', '1.2 lakh', 'bank.example'],
  },
  {
    label: 'director with a name only in the body',
    parties: [{ kind: 'person', names: ['Arjun Rao'], addresses: ['arjun@company.example'], role: 'director' }],
    fields: {
      subject: 'Board meeting on 2027-01-05',
      firstLines: 'Arjun asked me to share the agenda. Kavya Nair from Lotus Enterprises will join us in Indiranagar. PAN ABCPK1234F for the form.',
    },
    presidio: [['Arjun', 'PERSON'], ['Kavya Nair', 'PERSON'], ['Lotus Enterprises', 'ORGANIZATION'], ['Indiranagar', 'LOCATION'], ['ABCPK1234F', 'IN_PAN']],
    secrets: ['Arjun', 'Rao', 'Kavya', 'Nair', 'Lotus', 'Indiranagar', 'ABCPK1234F', '2027-01-05'],
  },
  {
    label: 'a number Presidio missed',
    parties: [{ kind: 'org', names: ['City Power'], role: 'utility' }],
    fields: { subject: 'Bill for consumer 7700112233', firstLines: 'City Power bill of ₹2,340 for consumer 7700112233, due 20/12/2026.' },
    presidio: [['City Power', 'ORGANIZATION']],
    secrets: ['City Power', '7700112233', '2,340'],
  },
];

/** Finds every occurrence of the listed strings, as the real Presidio would report them. */
export class FakePresidio implements PresidioClient {
  calls = 0;
  constructor(private readonly finds: ReadonlyArray<[string, string]>) {}
  async analyze(text: string): Promise<Finding[]> {
    this.calls++;
    const findings: Finding[] = [];
    for (const [needle, type] of this.finds) {
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
        findings.push({ type, start: at, end: at + needle.length, score: 0.85 });
      }
    }
    return findings;
  }
}
