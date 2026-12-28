// R3-17 (#14, D7, D15, M1): RFC 5545 .ics calendar generator with CRLF endings,
// 75-octet UTF-8-safe line folding, proper text escaping, and PHI-safe redaction.

export interface CalendarIcsEvent {
  id: string;
  title: string;
  event_start_at: string;
  event_end_at?: string | null;
  event_location?: string | null;
  event_notes?: string | null;
  is_phi?: boolean;
  created_at?: string;
}

const DEFAULT_DURATION_MS = 60 * 60 * 1000; // 1 hour
const MAX_LINE_OCTETS = 75;

/** Formats a Date or ISO string as RFC 5545 UTC timestamp: YYYYMMDDTHHMMSSZ */
export function formatIcsUtcTimestamp(input: Date | string): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid calendar event timestamp');
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${String(date.getUTCFullYear()).padStart(4, '0')}`
    + `${pad(date.getUTCMonth() + 1)}`
    + `${pad(date.getUTCDate())}T`
    + `${pad(date.getUTCHours())}`
    + `${pad(date.getUTCMinutes())}`
    + `${pad(date.getUTCSeconds())}Z`
  );
}

/** Escapes RFC 5545 TEXT values (\, ;, ,, newlines) and strips unsafe control chars. */
export function escapeIcsText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // Strip ASCII control chars other than \n
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/**
 * Folds a single RFC 5545 content line so no line exceeds 75 octets (UTF-8 bytes),
 * continuing folded lines with CRLF + single SPACE without splitting multi-byte characters.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= MAX_LINE_OCTETS) {
    return line;
  }
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = MAX_LINE_OCTETS;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      limit = MAX_LINE_OCTETS;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.join('\r\n');
}

/**
 * Builds an RFC 5545 VCALENDAR / VEVENT string for a NamBox calendar event.
 * When `event.is_phi === true`, emits generic `SUMMARY:Private Appointment`, empty `DESCRIPTION:`,
 * and omits `LOCATION` so zero PHI ever leaves in `.ics` exports.
 */
export function buildCalendarIcs(event: CalendarIcsEvent, now: Date = new Date()): string {
  const startDate = new Date(event.event_start_at);
  if (Number.isNaN(startDate.getTime())) {
    throw new Error('Invalid event_start_at timestamp');
  }
  const endDate = event.event_end_at
    ? new Date(event.event_end_at)
    : new Date(startDate.getTime() + DEFAULT_DURATION_MS);
  if (Number.isNaN(endDate.getTime()) || endDate.getTime() < startDate.getTime()) {
    throw new Error('Invalid event_end_at timestamp');
  }
  const stampDate = event.created_at ? new Date(event.created_at) : now;
  const dtstamp = formatIcsUtcTimestamp(Number.isNaN(stampDate.getTime()) ? now : stampDate);

  const isPhi = event.is_phi === true;
  const summary = isPhi ? 'Private Appointment' : escapeIcsText(event.title.trim() || 'NamBox Event');
  const description = isPhi ? '' : escapeIcsText(event.event_notes ?? '');
  const location = isPhi ? '' : escapeIcsText(event.event_location ?? '');
  const safeUid = event.id.replace(/[^a-zA-Z0-9._-]/g, '') || 'nambox-event';

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//NamBox//Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${safeUid}@nambox.local`,
    `DTSTAMP:${dtstamp}`,
    `DTSTART:${formatIcsUtcTimestamp(startDate)}`,
    `DTEND:${formatIcsUtcTimestamp(endDate)}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:${description}`,
  ];
  if (location) {
    lines.push(`LOCATION:${location}`);
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');

  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}
