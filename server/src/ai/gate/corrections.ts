// The owner's one-click correction of a wrong gate guess (decision 210), and how it is used next
// time. A correction is remembered by the mail's shape, never by its content: the shape is a
// one-way hash of the sender's address, so the memory holds no name, subject or body text.

import { createHash } from 'node:crypto';
import { carriesHealthId, classify, type GateMail, type GateResult } from './gate.js';

/** What the owner says a mail really is. */
export type OwnerGate = 'ordinary' | 'patient';

export interface GateCorrection {
  shape: string;
  /** What the gate had said. */
  was: GateResult['verdict'];
  /** What the owner says it is. */
  now: OwnerGate;
  /** Who corrected it: the owner's user id. */
  by: string;
  at: string;
}

/** Where corrections are kept. The server's database version comes with C6 (rules); tests use memory. */
export interface GateMemory {
  record(correction: GateCorrection): Promise<void>;
  /** The latest correction for this shape, if any. */
  latest(shape: string): Promise<GateCorrection | undefined>;
}

export class InMemoryGateMemory implements GateMemory {
  readonly corrections: GateCorrection[] = [];
  async record(correction: GateCorrection): Promise<void> {
    this.corrections.push(correction);
  }
  async latest(shape: string): Promise<GateCorrection | undefined> {
    return this.corrections.filter((c) => c.shape === shape).at(-1);
  }
}

/**
 * The mail's shape: a SHA-256 of the sender's address, lower-cased and trimmed. "Journal
 * <alerts@journal.example>" and "alerts@journal.example" are the same sender.
 */
export async function shapeOf(mail: Pick<GateMail, 'from'>): Promise<string> {
  const from = mail.from.trim();
  const inBrackets = /<([^<>]+)>\s*$/.exec(from);
  const address = (inBrackets ? inBrackets[1]! : from).trim().toLowerCase();
  return `sender:${createHash('sha256').update(address, 'utf8').digest('hex')}`;
}

/**
 * Gates a mail, letting the owner's last correction for its shape decide.
 * One limit holds whatever the owner said: a mail carrying a health ID is patient mail.
 */
export async function gate(mail: GateMail, memory: GateMemory): Promise<GateResult> {
  const own = classify(mail);
  const correction = await memory.latest(await shapeOf(mail));
  if (!correction) return own;
  if (correction.now === 'ordinary' && carriesHealthId(mail)) {
    return { ...own, reasons: [...own.reasons, 'a health ID overrides your earlier "ordinary" for this sender'] };
  }
  return correction.now === 'patient'
    ? { verdict: 'patient', treatAsPatient: true, reasons: ['you marked this sender\'s mail as patient mail'], fromOwnerCorrection: true }
    : { verdict: 'ordinary', treatAsPatient: false, reasons: ['you marked this sender\'s mail as ordinary'], fromOwnerCorrection: true };
}

/** The owner's one click: records the correction for the mail's shape. */
export async function correctGate(
  mail: GateMail,
  was: GateResult['verdict'],
  now: OwnerGate,
  by: string,
  memory: GateMemory,
  at: Date = new Date(),
): Promise<GateCorrection> {
  const correction: GateCorrection = { shape: await shapeOf(mail), was, now, by, at: at.toISOString() };
  await memory.record(correction);
  return correction;
}
