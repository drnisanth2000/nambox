import type { MailChoice, Proposal, StudyOutcome } from '../../api/contract'

const ACTIONS: Record<NonNullable<MailChoice['action']>, string> = {
  keep: 'Keep in the inbox', archive: 'Archive', reply: 'Reply', trash: 'Move to Trash',
}
export const ACTION_KEYS = Object.keys(ACTIONS) as NonNullable<MailChoice['action']>[]
export const actionLabel = (a: NonNullable<MailChoice['action']>): string => ACTIONS[a]

/** One line for a choice, e.g. "College · Reply". */
export function describeChoice(c: MailChoice): string {
  const tags = c.tags.length ? c.tags.join(', ') : 'No workspace'
  return c.action ? `${tags} · ${ACTIONS[c.action]}` : tags
}

export const SOURCE_LABEL = { rules: 'From your rules', ai: 'From the AI' } as const

/** Where an ordinary suggestion came from, in words a person reads. */
export function proposalSource(p: Proposal): string {
  if (p.origin === 'rule') return p.on_behalf_of ? `From the rule "${p.on_behalf_of}"` : 'From a rule'
  if (p.origin === 'agent') return p.on_behalf_of ? `From the AI (${p.on_behalf_of})` : 'From the AI'
  if (p.origin === 'revert') return 'An undo'
  return 'Your own edit'
}

export const OUTCOME_LABEL: Record<StudyOutcome, string> = {
  both_agreed: 'Both suggestions matched your choice.',
  only_rules: 'Only the rules matched your choice.',
  only_ai: 'Only the AI matched your choice.',
  neither: 'Neither suggestion matched your choice.',
}

export function newKey(): string {
  return globalThis.crypto.randomUUID()
}
