// Shared pure helpers for unified actionable record rows and RecordActionPanel across
// Inbox, Outbox, MyBox, and Workspaces/Tags (Staging QA P0 #3).
import type { CSSProperties } from 'react'
import type { RecordView, Rule } from '../../api/contract'
import type { EngineProposalOption, GmailDisposition } from '../ProposalCenter'

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

export function isCaptureRecord(r: RecordView): boolean {
  return r.kind === 'note' && r.current.fields.record_kind === 'capture'
}

export function isRecordHeld(r: RecordView): boolean {
  const f = r.current.fields
  if (typeof f.held === 'string' && f.held.trim().length > 0) return true
  const sens = text(f.sensitivity).trim().toLowerCase()
  return sens === 'vault'
}

export function isRecordPhi(r: RecordView): boolean {
  const f = r.current.fields
  const sens = text(f.sensitivity).trim().toLowerCase()
  return sens === 'phi' || f.patient_classified === true
}

export function recordTimestampIso(r: RecordView): string {
  return text(r.current.fields.sent_at) || text(r.current.fields.received_at) || r.current.created_at
}

export function bodySnippetOf(body: string, maxLen = 120): string {
  const clean = body.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

export function workspacesOfRecord(r: RecordView): string[] {
  const f = r.current.fields
  const wsTags = Array.isArray(f.workspace_tags) ? f.workspace_tags : []
  const wsList = Array.isArray(f.workspaces) ? f.workspaces : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of [...wsTags, ...wsList]) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export interface SafeRecordDisplay {
  title: string
  sender: string
  body: string
  masked: boolean
  isHeld: boolean
  isPhi: boolean
  isCapture: boolean
}

/**
 * Strictly masks held, vault, and un-decrypted PHI records so raw fields, bodies,
 * or attachment metadata can never leak into UI rows or the action panel.
 */
export function resolveSafeRecordDisplay(r: RecordView): SafeRecordDisplay {
  const held = isRecordHeld(r)
  const phi = isRecordPhi(r)
  const capture = isCaptureRecord(r)

  if (held) {
    return {
      title: 'Held: possible patient mail',
      sender: '',
      body: '',
      masked: true,
      isHeld: true,
      isPhi: phi,
      isCapture: capture,
    }
  }

  if (phi) {
    return {
      title: 'Patient / Classified (encrypted)',
      sender: 'Patient / Classified (encrypted)',
      body: '',
      masked: true,
      isHeld: false,
      isPhi: true,
      isCapture: capture,
    }
  }

  const f = r.current.fields
  const title =
    text(f.title).trim()
    || text(f.subject).trim()
    || text(f.upi_display_label).trim()
    || text(f.subscription_service).trim()
    || text(f.expected_merchant).trim()
    || (capture ? 'Quick Capture' : '(no subject)')

  const capSource = text(f.source_channel) === 'iphone_shortcut' ? 'iPhone Shortcut' : 'Quick Capture'
  const sender = capture
    ? capSource
    : (text(f.sender).trim() || text(f.from).trim() || (r.kind === 'mail' ? 'Unknown sender' : r.kind))

  const summary =
    text(f.kept_summary).trim()
    || text(f.upi_note).trim()
    || text(f.summary).trim()
    || text(f.next_step).trim()

  const body = r.current.body.trim() || summary

  return {
    title,
    sender,
    body,
    masked: false,
    isHeld: false,
    isPhi: false,
    isCapture: capture,
  }
}

const WORKSPACE_PILL_TINTS: Readonly<Record<string, string>> = {
  personal: '#7c3aed',
  company: '#16a34a',
  clinic: '#0d9488',
  college: '#ea580c',
  education: '#ea580c',
  practice: '#4f46e5',
  family: '#0d9488',
  'home-bills': '#2563eb',
}

export function workspaceSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'default'
}

export function workspacePillStyle(workspace: string): CSSProperties {
  const slug = workspaceSlug(workspace)
  const tint = WORKSPACE_PILL_TINTS[slug] ?? 'var(--accent, #1e63e9)'
  return {
    background: `var(--pill-ws-${slug}-bg, color-mix(in srgb, ${tint} 16%, var(--surface, var(--window, transparent))))`,
    color: `var(--pill-ws-${slug}-fg, var(--text))`,
  }
}

export function emailPillStyle(): CSSProperties {
  return {
    background: 'var(--pill-email-bg, color-mix(in srgb, #0284c7 15%, var(--surface, var(--window, transparent))))',
    color: 'var(--pill-email-fg, var(--text))',
  }
}

export function capturePillStyle(): CSSProperties {
  return {
    background: 'var(--pill-capture-bg, color-mix(in srgb, #d97706 16%, var(--surface, var(--window, transparent))))',
    color: 'var(--pill-capture-fg, var(--text))',
  }
}

function mapRuleActionToDisposition(action: Rule['then']['action']): GmailDisposition | null {
  if (action === 'archive') return 'archive'
  if (action === 'trash') return 'bin'
  if (action === 'keep' || action === 'reply') return 'keep'
  return null
}

function parseFieldEngineSuggestion(
  raw: unknown,
  engine: EngineProposalOption['engine'],
  label: string,
): EngineProposalOption | null {
  let resolved: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      resolved = JSON.parse(trimmed)
    } catch {
      return null
    }
  }
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) return null
  const obj = resolved as Record<string, unknown>
  const workspaces = Array.isArray(obj.workspaces)
    ? obj.workspaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : typeof obj.workspace === 'string' && obj.workspace.trim()
      ? [obj.workspace.trim()]
      : []
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : []
  const rawDisp = typeof obj.disposition === 'string' ? obj.disposition.toLowerCase() : ''
  const disposition: GmailDisposition | null = rawDisp === 'keep' || rawDisp === 'archive' || rawDisp === 'bin'
    ? rawDisp
    : rawDisp === 'trash'
      ? 'bin'
      : null
  const rationale = typeof obj.rationale === 'string' ? obj.rationale : undefined
  const confidence = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
    ? obj.confidence
    : undefined
  const redactedPrompt = typeof obj.redactedPrompt === 'string' ? obj.redactedPrompt : undefined
  const rawResponse = typeof obj.rawResponse === 'string' ? obj.rawResponse : undefined
  if (workspaces.length === 0 && tags.length === 0 && !disposition && !rationale) return null
  return {
    engine,
    label,
    status: 'ready',
    workspaces,
    tags,
    disposition,
    ...(rationale ? { rationale } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(redactedPrompt ? { redactedPrompt } : {}),
    ...(rawResponse ? { rawResponse } : {}),
  }
}

export function buildEngineProposals(
  record: RecordView,
  rules: readonly Rule[],
  masked: boolean,
): EngineProposalOption[] {
  if (masked) {
    return [
      { engine: 'ai', label: 'Generative AI', status: 'not_run', workspaces: [], tags: [], disposition: null },
      { engine: 'ml', label: 'Decision Model / Local ML', status: 'not_run', workspaces: [], tags: [], disposition: null },
      { engine: 'rules', label: 'Plain Code / Rules', status: 'not_run', workspaces: [], tags: [], disposition: null },
    ]
  }
  const fields = record.current.fields
  const aiOption: EngineProposalOption = parseFieldEngineSuggestion(fields.ai_suggestion, 'ai', 'Generative AI') ?? {
    engine: 'ai',
    label: 'Generative AI',
    status: 'not_run',
    workspaces: [],
    tags: [],
    disposition: null,
  }
  const mlOption: EngineProposalOption = parseFieldEngineSuggestion(
    fields.ml_suggestion ?? fields.decision_model,
    'ml',
    'Decision Model / Local ML',
  ) ?? {
    engine: 'ml',
    label: 'Decision Model / Local ML',
    status: 'not_run',
    workspaces: [],
    tags: [],
    disposition: null,
  }
  const ruleFromField = parseFieldEngineSuggestion(fields.rule_suggestion, 'rules', 'Plain Code / Rules')
  const senderLower = text(fields.sender).toLowerCase()
  const titleLower = text(fields.title).toLowerCase()
  const matchedRule = rules.find((r) => {
    if (!r.enabled) return false
    const senderMatch = r.when.sender ? senderLower.includes(r.when.sender.toLowerCase()) : true
    const subjectMatch = r.when.subject_has ? titleLower.includes(r.when.subject_has.toLowerCase()) : true
    return Boolean(r.when.sender || r.when.subject_has) && senderMatch && subjectMatch
  })
  const rulesOption: EngineProposalOption = ruleFromField ?? (matchedRule
    ? {
      engine: 'rules',
      label: 'Plain Code / Rules',
      status: 'ready',
      workspaces: matchedRule.then.add_tags,
      tags: [],
      disposition: mapRuleActionToDisposition(matchedRule.then.action),
      rationale: matchedRule.name,
    }
    : {
      engine: 'rules',
      label: 'Plain Code / Rules',
      status: 'not_run',
      workspaces: [],
      tags: [],
      disposition: null,
    })

  return [aiOption, mlOption, rulesOption]
}

export function shortKeyHash(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function boundedKey(prefix: string, parts: readonly string[], nonce: number): string {
  const digest = shortKeyHash(parts.join('|'))
  return `${prefix}-${digest}-n${nonce}`.slice(0, 180)
}
