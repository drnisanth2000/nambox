import { describe, expect, it } from 'vitest';
import { assertStagingEnv, buildSyntheticEmails, DEFAULT_SYNTHETIC_COUNT } from './seed-staging.js';

describe('seed-staging (V2-23)', () => {
  it('refuses to run unless NAMBOX_STAGING=true and DATABASE_URL targets a staging database', () => {
    expect(() => assertStagingEnv({})).toThrow(/NAMBOX_STAGING/);
    expect(() => assertStagingEnv({ NAMBOX_STAGING: 'false' })).toThrow(/NAMBOX_STAGING/);
    expect(() => assertStagingEnv({
      NAMBOX_STAGING: 'true',
      DATABASE_URL: 'postgres://nambox_app:pass@postgres:5432/nambox',
    })).toThrow(/staging/);
    expect(() => assertStagingEnv({
      NAMBOX_STAGING: 'true',
      DATABASE_URL: 'postgres://nambox_app:pass@postgres:5432/nambox_staging?dbname=nambox',
    })).toThrow(/staging/);
    expect(() => assertStagingEnv({
      NAMBOX_STAGING: 'true',
      DATABASE_URL: 'postgres://nambox_app:pass@postgres:5432/nambox_staging?service=prod',
    })).toThrow(/service/);
    expect(() => assertStagingEnv({
      NAMBOX_STAGING: 'true',
      DATABASE_URL: 'postgres://nambox_app:pass@postgres_staging:5432/nambox_staging',
    })).not.toThrow();
  });

  it('generates 1,000 strictly synthetic @example.test emails across Personal, Company, and Clinic', () => {
    const rows = buildSyntheticEmails(DEFAULT_SYNTHETIC_COUNT);
    expect(rows).toHaveLength(1000);

    const workspaces = new Set<string>();
    for (const row of rows) {
      const sender = String(row.content.fields.sender);
      expect(sender.endsWith('.example.test') || sender.endsWith('@example.test')).toBe(true);
      const recipients = row.content.fields.to as string[];
      for (const r of recipients) {
        expect(r.endsWith('@example.test')).toBe(true);
      }
      workspaces.add(String(row.content.fields.workspace));
      expect(row.content.fields.workspace_tags).toEqual([row.content.fields.workspace]);
      expect(row.content.fields.synthetic).toBe(true);
    }
    expect(workspaces).toEqual(new Set(['Personal', 'Company', 'Clinic']));
  });
});
