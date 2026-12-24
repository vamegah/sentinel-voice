// Tenant-scoped database access (T-020). The only way to run a query as the service is withTenant, which
// opens a transaction and sets app.tenant_id for that transaction only (set_config(..., true)), so the
// row-level security policies in db/migrations/0001_init.sql apply to every statement. A pooled
// connection never carries one tenant's setting into another tenant's work.
import type pg from "pg";
import type { TenantContext } from "../tenancy/context.js";

export interface TenantClient {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<R>>;
}

export class TenantDatabase {
  constructor(private readonly servicePool: pg.Pool) {}

  async withTenant<T>(context: TenantContext, work: (client: TenantClient) => Promise<T>): Promise<T> {
    const client = await this.servicePool.connect();
    try {
      await client.query("BEGIN");
      // Transaction-local settings: they end with the transaction, so a pooled connection cannot carry
      // them into other work. row_security is forced on in case an earlier session changed it.
      await client.query("SET LOCAL row_security = on");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.tenantId]);
      const result = await work({ query: (text, values) => client.query(text, values === undefined ? undefined : [...values]) });
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Runs a function that is safe before a tenant is known (tenant resolution only). */
  async withoutTenant<T>(work: (client: TenantClient) => Promise<T>): Promise<T> {
    const client = await this.servicePool.connect();
    try {
      return await work({ query: (text, values) => client.query(text, values === undefined ? undefined : [...values]) });
    } finally {
      client.release();
    }
  }
}
