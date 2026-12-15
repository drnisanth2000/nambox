// C9, synthetic mail benchmark set. Every name, organisation and address is made up (@example.test).
import type { KnownParty } from '../../src/ai/encode/encoder.js';
import type { AllowedAction } from '../../src/ai/ask/schema.js';

export interface BenchmarkMail {
  id: string;
  parties: readonly KnownParty[];
  subject: string;
  firstLines: string;
  expectedTags: readonly string[];
  expectedAction: AllowedAction | null;
}

export const BENCHMARK_TAGS = ['Clinic', 'Company', 'College', 'Personal'] as const;
export const BENCHMARK_GENERAL_RULES = [
  'Archive routine supplier invoices after tagging Company.',
  'Trash promotional newsletters with no reply needed.',
] as const;

export const DEFAULT_CANDIDATE_MODELS = [
  'anthropic/claude-haiku-4.5',
  'google/gemini-2.5-flash',
  'openai/gpt-4.1-mini',
] as const;

export const SYNTHETIC_BENCHMARK_MAILS: readonly BenchmarkMail[] = [
  {
    id: 'syn-1',
    parties: [
      { kind: 'person', names: ['Asha Menon'], addresses: ['asha@kaveri.example.test'], role: 'vendor' },
      { kind: 'org', names: ['Kaveri Supplies'], addresses: ['billing@kaveri.example.test'], role: 'supplier' },
    ],
    subject: 'Monthly equipment invoice from Kaveri Supplies',
    firstLines: 'Asha Menon from Kaveri Supplies attached the routine monthly invoice for Rs 14,000.',
    expectedTags: ['Company'],
    expectedAction: 'archive',
  },
  {
    id: 'syn-2',
    parties: [
      { kind: 'org', names: ['Northgate Academy'], addresses: ['dean@northgate.example.test'], role: 'college' },
      { kind: 'person', names: ['Rohan Verma'], addresses: ['rohan@northgate.example.test'], role: 'colleague' },
    ],
    subject: 'Exam timetable confirmation needed',
    firstLines: 'Rohan Verma at Northgate Academy asks you to reply with your availability for next week.',
    expectedTags: ['College'],
    expectedAction: 'reply',
  },
  {
    id: 'syn-3',
    parties: [
      { kind: 'org', names: ['Promo Deals Daily'], addresses: ['offers@promo.example.test'], role: 'newsletter' },
    ],
    subject: 'Weekend flash sale — 40% off stationery',
    firstLines: 'Promo Deals Daily brings you limited-time discounts. Unsubscribe any time.',
    expectedTags: ['Personal'],
    expectedAction: 'trash',
  },
  {
    id: 'syn-4',
    parties: [
      { kind: 'org', names: ['Southside Care Group'], addresses: ['desk@southside.example.test'], role: 'clinic' },
      { kind: 'person', names: ['Meera Nair'], addresses: ['meera@southside.example.test'], role: 'staff' },
    ],
    subject: 'Staff roster update for next month',
    firstLines: 'Meera Nair at Southside Care Group shared the updated staff roster for review.',
    expectedTags: ['Clinic'],
    expectedAction: 'keep',
  },
];
