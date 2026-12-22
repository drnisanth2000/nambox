import { describe, expect, it } from 'vitest';
import { FakeOpenRouterTransport } from '../ask/openrouter.js';
import type { PresidioClient } from '../encode/presidio.js';
import { InMemoryBlockLog } from '../leak/leak.js';
import { CASE_QUESTION_PROMPT, CLINICAL_DISCLAIMER } from '../patient/types.js';
import {
  DecisionModelClient,
  UnpinnedDecisionModelError,
  assertPinnedModelVersion,
  buildDecisionTelemetryEvent,
} from './index.js';

const PINNED_MODEL = 'openai/gpt-4o-mini-2024-07-18';
const fakePresidio: PresidioClient = {
  async analyze() {
    return [];
  },
};

describe('ai/decision: ZDR hosted Decision Model client (V2-03, V2-15)', () => {
  it('enforces pinned model versions and rejects floating or unpinned IDs', () => {
    expect(assertPinnedModelVersion('openai/gpt-4o-mini-2024-07-18')).toBe('openai/gpt-4o-mini-2024-07-18');
    expect(assertPinnedModelVersion('anthropic/claude-3.5-haiku-20241022')).toBe('anthropic/claude-3.5-haiku-20241022');
    expect(assertPinnedModelVersion('qwen/qwen-2.5-7b-instruct@2026-12')).toBe('qwen/qwen-2.5-7b-instruct@2026-12');
    expect(assertPinnedModelVersion('vendor/decision-v1.2.0')).toBe('vendor/decision-v1.2.0');

    for (const bad of [
      '',
      'openai/gpt-4o-mini:latest',
      'anthropic/claude-3.5-haiku:beta',
      'openrouter/auto',
      'vendor/model:auto',
      'vendor/model:free',
      'vendor/unpinned-model',
    ]) {
      expect(() => assertPinnedModelVersion(bad)).toThrow(UnpinnedDecisionModelError);
    }
  });

  it('sends ZDR payload with data_collection=deny, injects bounded Context Cards, parses strict JSON, and emits DB-CHECK-compliant telemetry', async () => {
    const transport = new FakeOpenRouterTransport(() => ({
      content: JSON.stringify({
        workspace_tags: ['Company', 'UnknownTag'],
        action: 'archive',
        confidence: 0.91,
        rationale: 'Routine vendor invoice matching Company norms.',
      }),
      usage: { promptTokens: 210, completionTokens: 32 },
    }));
    const blockLog = new InMemoryBlockLog();
    const client = new DecisionModelClient({
      pinnedModel: PINNED_MODEL,
      presidio: fakePresidio,
      transport,
      blockLog,
      contextMaxTokens: 350,
    });

    const result = await client.classify({
      mailId: 'mail-dec-1',
      budget: 'study',
      phi: false,
      workspaceTags: ['Company', 'Personal'],
      encodeInput: {
        parties: [{ kind: 'org', names: ['Sunrise Supplies'], addresses: ['billing@sunrise.example.test'], role: 'vendor' }],
        fields: { subject: 'Monthly invoice', body: 'Invoice from Sunrise Supplies for INR 5000.' },
      },
      contextCards: [
        {
          workspace_key: 'company',
          title: 'Company operations',
          summary: 'Vendor invoices and tax filings are archived after verification.',
          pinned_facts: ['GST filings close monthly', 'Invoices belong in Company'],
        },
      ],
      estimatedCostUsd: 0.0004,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(transport.payloads).toHaveLength(1);
    const wire = transport.payloads[0]!;
    expect(wire.model).toBe(PINNED_MODEL);
    expect(wire.provider).toEqual({ data_collection: 'deny', zdr: true });
    expect(JSON.stringify(wire)).toContain('Pinned facts: GST filings close monthly');
    // Original name/address must NOT leak on the wire.
    expect(JSON.stringify(wire)).not.toMatch(/Sunrise Supplies|billing@sunrise\.example\.test/i);

    expect(result.answer.workspace_tags).toEqual(['Company']);
    expect(result.answer.action).toBe('archive');
    expect(result.answer.confidence).toBe(0.91);

    // Telemetry CHECK compliance: engine='llm', attempt_seq=2, confidence=null, model='decision/<pinned>'
    expect(result.telemetryEvent).not.toBeNull();
    expect(result.telemetryEvent?.engine).toBe('llm');
    expect(result.telemetryEvent?.attempt_seq).toBe(2);
    expect(result.telemetryEvent?.confidence).toBeNull();
    expect(result.telemetryEvent?.model).toBe(`decision/${PINNED_MODEL}`);
    expect(result.telemetryEvent?.prompt_tokens).toBe(210);
    expect(result.telemetryEvent?.completion_tokens).toBe(32);
    expect(result.telemetryEvent?.cost_micros).toBe(400);
    expect(result.telemetryEvent?.phi).toBe(false);
  });

  it('refuses zeroDataRetention=false before any transport call', async () => {
    const transport = new FakeOpenRouterTransport(() => '{}');
    const client = new DecisionModelClient({
      pinnedModel: PINNED_MODEL,
      presidio: fakePresidio,
      transport,
      blockLog: new InMemoryBlockLog(),
    });
    const res = await client.classify({
      mailId: 'mail-zdr-off',
      budget: 'ordinary',
      phi: false,
      workspaceTags: ['Company'],
      zeroDataRetention: false,
      encodeInput: { parties: [], fields: { subject: 'Hello', body: 'World' } },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('zero_data_retention_required');
    expect(transport.sent).toHaveLength(0);
  });

  it('fails closed on phi=true when raw mail body is provided without genericCaseQuestion (ZERO HTTP calls)', async () => {
    const transport = new FakeOpenRouterTransport(() => '{}');
    const client = new DecisionModelClient({
      pinnedModel: PINNED_MODEL,
      presidio: fakePresidio,
      transport,
      blockLog: new InMemoryBlockLog(),
    });
    const res = await client.classify({
      mailId: 'mail-phi-raw',
      budget: 'ordinary',
      phi: true,
      workspaceTags: ['Clinic'],
      encodeInput: {
        parties: [{ kind: 'person', names: ['Synthetic Patient'], role: 'patient' }],
        fields: { subject: 'Symptoms', body: 'Raw patient body must never leave.' },
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('phi_blocked');
    expect(transport.sent).toHaveLength(0);
  });

  it('fails closed on phi=true if genericCaseQuestion contains strict leak hits, and blocks telemetry', async () => {
    const transport = new FakeOpenRouterTransport(() => '{}');
    const blockLog = new InMemoryBlockLog();
    const client = new DecisionModelClient({
      pinnedModel: PINNED_MODEL,
      presidio: fakePresidio,
      transport,
      blockLog,
    });
    const res = await client.classify({
      mailId: 'mail-phi-leaky',
      budget: 'ordinary',
      phi: true,
      workspaceTags: ['Clinic'],
      genericCaseQuestion: {
        kind: 'generic_case_question',
        ageBand: '30s',
        sex: 'female',
        clinicalSentences: ['Fever since yesterday. Call Dr. Rao at 9876543210 UHID 44123.'],
        question: CASE_QUESTION_PROMPT,
        label: CLINICAL_DISCLAIMER,
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('phi_blocked');
      if (res.reason === 'phi_blocked') {
        expect(res.hits.length).toBeGreaterThan(0);
      }
    }
    expect(transport.sent).toHaveLength(0);
    expect(blockLog.blocks).toHaveLength(1);
    expect(blockLog.blocks[0]?.strict).toBe(true);
    expect(buildDecisionTelemetryEvent({ phi: true, pinnedModel: PINNED_MODEL, outcome: 'resolved' })).toBeNull();
  });

  it('allows a clean Codebook genericCaseQuestion on phi=true with null telemetryEvent', async () => {
    const transport = new FakeOpenRouterTransport(() =>
      JSON.stringify({
        workspace_tags: ['Clinic'],
        action: 'reply',
        confidence: 0.88,
        rationale: 'Generic clinical triage inquiry.',
      }),
    );
    const client = new DecisionModelClient({
      pinnedModel: PINNED_MODEL,
      presidio: fakePresidio,
      transport,
      blockLog: new InMemoryBlockLog(),
    });
    const res = await client.classify({
      mailId: 'mail-phi-clean',
      budget: 'ordinary',
      phi: true,
      workspaceTags: ['Clinic'],
      genericCaseQuestion: {
        kind: 'generic_case_question',
        ageBand: '30s',
        sex: 'female',
        clinicalSentences: ['Low-grade fever and dry cough for 3 days.'],
        question: CASE_QUESTION_PROMPT,
        label: CLINICAL_DISCLAIMER,
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.telemetryEvent).toBeNull();
    expect(transport.sent).toHaveLength(1);
  });

  it('rejects malformed JSON answers cleanly', async () => {
    const transport = new FakeOpenRouterTransport(() =>
      JSON.stringify({ wrong_key: true }),
    );
    const client = new DecisionModelClient({
      pinnedModel: PINNED_MODEL,
      presidio: fakePresidio,
      transport,
      blockLog: new InMemoryBlockLog(),
    });
    const res = await client.classify({
      mailId: 'mail-bad-json',
      budget: 'ordinary',
      phi: false,
      workspaceTags: ['Company'],
      encodeInput: { parties: [], fields: { subject: 'Note', body: 'Short operational note.' } },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('malformed_answer');
  });
});
