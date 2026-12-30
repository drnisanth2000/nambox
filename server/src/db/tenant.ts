import type { Sql, TransactionSql } from 'postgres';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface WithTenantOptions {
  isolationLevel?: 'REPEATABLE READ';
  readOnly?: boolean;
}

/**
 * The one way to open a transaction for a tenant (§11.5). The tenant is set
 * with set_config(..., true), which is SET LOCAL: it dies with the
 * transaction, so a pooled connection never carries it to the next request.
 * When `opts.isolationLevel` or `opts.readOnly` is provided, `SET TRANSACTION`
 * runs as the very first statement before `set_config` as required by Postgres.
 */
export async function withTenant<T>(
  sql: Sql,
  tenantId: string,
  work: (tx: TransactionSql) => Promise<T>,
  opts?: WithTenantOptions,
): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('a tenant id must be a lowercase uuid');
  return (await sql.begin(async (tx) => {
    if (opts?.isolationLevel === 'REPEATABLE READ') {
      if (opts.readOnly) {
        await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      } else {
        await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
      }
    } else if (opts?.readOnly) {
      await tx`SET TRANSACTION READ ONLY`;
    }
    await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return work(tx);
  })) as T;
}

/**
 * Creates a tenant and its empty audit head. Run with an owner-level
 * connection (nambox_migrate) at install or first-run setup; the app role has
 * no right to create tenants.
 */
export async function createTenant(owner: Sql, tenantId: string, name: string): Promise<void> {
  await withTenant(owner, tenantId, async (tx) => {
    await tx`INSERT INTO tenants (id, name) VALUES (${tenantId}, ${name})`;
    await tx`INSERT INTO audit_heads (tenant_id) VALUES (${tenantId})`;
  });
}
