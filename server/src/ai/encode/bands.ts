// Facts instead of text (decision 209): amounts become bands and dates become distances from now.

const BANDS: ReadonlyArray<[number, string]> = [
  [1_000, 'under ₹1k'], [10_000, '₹1k–10k'], [1_00_000, '₹10k–1 lakh'], [10_00_000, '₹1–10 lakh'],
  [1_00_00_000, '₹10 lakh–1 crore'],
];

/** An amount in rupees as a band, never the figure itself. */
export function amountBand(rupees: number): string {
  for (const [limit, label] of BANDS) if (rupees < limit) return label;
  return 'over ₹1 crore';
}

/** Rupee amounts written in a mail: ₹4,200 / Rs. 4200 / INR 4,200.50 / 1.5 lakh. */
export const AMOUNT = /(?:₹|\brs\.?|\binr)\s*(\d[\d,]*(?:\.\d+)?)(?:\s*(lakhs?|lacs?|crores?|cr|k)\b)?|(?<![\w,])(\d[\d,]*(?:\.\d+)?)\s*(lakhs?|lacs?|crores?)\b/gi;

export function amountOf(match: RegExpExecArray): number | undefined {
  const figure = Number((match[1] ?? match[3] ?? '').replace(/,/g, ''));
  if (!Number.isFinite(figure)) return undefined;
  const unit = (match[2] ?? match[4] ?? '').toLowerCase();
  if (unit.startsWith('lakh') || unit.startsWith('lac')) return figure * 1_00_000;
  if (unit.startsWith('cr')) return figure * 1_00_00_000;
  if (unit === 'k') return figure * 1_000;
  return figure;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Dates written in a mail: 12 Jan 2027, Jan 12, 2027, 12/01/2027 (day first, as in India), 2027-01-12. */
export const DATE = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b|\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b|\b(\d{4})-(\d{2})-(\d{2})\b/gi;

export function dateOf(match: RegExpExecArray): Date | undefined {
  let y: number, m: number, d: number;
  if (match[1]) [d, m, y] = [Number(match[1]), MONTHS.indexOf(match[2]!.toLowerCase().slice(0, 3)), Number(match[3])];
  else if (match[4]) [m, d, y] = [MONTHS.indexOf(match[4].toLowerCase().slice(0, 3)), Number(match[5]), Number(match[6])];
  else if (match[7]) [d, m, y] = [Number(match[7]), Number(match[8]) - 1, Number(match[9])];
  else [y, m, d] = [Number(match[10]), Number(match[11]) - 1, Number(match[12])];
  const date = new Date(Date.UTC(y, m, d));
  return date.getUTCMonth() === m && date.getUTCDate() === d ? date : undefined;
}

/** A date as its distance from now, in whole days or weeks or months. */
export function relativeDate(date: Date, now: Date): string {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round((date.getTime() - today) / 86_400_000);
  if (days === 0) return 'today';
  const n = Math.abs(days);
  const span = n < 14 ? `${n} day${n === 1 ? '' : 's'}` : n < 60 ? `${Math.round(n / 7)} weeks` : `${Math.round(n / 30)} months`;
  return days > 0 ? `in ${span}` : `${span} ago`;
}
