import { Pool } from 'pg';

type DurableValue = unknown;

/**
 * Small JSONB persistence layer used by RedisStorage for durable records.
 * Redis remains the realtime/dispatch store; this table is the recovery copy
 * for users, rides, events, finance records, and platform configuration.
 */
export class PostgresDurableStore {
  private readonly pool: Pool | null;
  private ready = false;

  constructor(connectionString = process.env.DATABASE_URL) {
    this.pool = connectionString
      ? new Pool({ connectionString, max: Number(process.env.PGPOOL_MAX || 10) })
      : null;
  }

  get enabled(): boolean {
    return this.pool !== null;
  }

  async initialize(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS rideflow_records (
        namespace TEXT NOT NULL,
        record_key TEXT NOT NULL,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (namespace, record_key)
      )
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS rideflow_records_namespace_updated_idx
      ON rideflow_records (namespace, updated_at DESC)
    `);
    this.ready = true;
  }

  async healthCheck(): Promise<boolean> {
    if (!this.pool || !this.ready) return false;
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async get<T extends DurableValue>(namespace: string, key: string): Promise<T | undefined> {
    if (!this.pool || !this.ready) return undefined;
    const result = await this.pool.query<{ value: T }>(
      'SELECT value FROM rideflow_records WHERE namespace = $1 AND record_key = $2',
      [namespace, key],
    );
    return result.rows[0]?.value;
  }

  async set(namespace: string, key: string, value: DurableValue): Promise<void> {
    if (!this.pool || !this.ready) return;
    await this.pool.query(
      `INSERT INTO rideflow_records (namespace, record_key, value, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (namespace, record_key)
       DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [namespace, key, JSON.stringify(value)],
    );
  }

  async setMany(namespace: string, records: Record<string, DurableValue>): Promise<void> {
    if (!this.pool || !this.ready || !Object.keys(records).length) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const [key, value] of Object.entries(records)) {
        await client.query(
          `INSERT INTO rideflow_records (namespace, record_key, value, updated_at)
           VALUES ($1, $2, $3::jsonb, NOW())
           ON CONFLICT (namespace, record_key) DO NOTHING`,
          [namespace, key, JSON.stringify(value)],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async delete(namespace: string, key: string): Promise<void> {
    if (!this.pool || !this.ready) return;
    await this.pool.query(
      'DELETE FROM rideflow_records WHERE namespace = $1 AND record_key = $2',
      [namespace, key],
    );
  }

  async claim(namespace: string, key: string, value: DurableValue): Promise<boolean> {
    if (!this.pool || !this.ready) return false;
    const result = await this.pool.query(
      `INSERT INTO rideflow_records (namespace, record_key, value, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (namespace, record_key) DO NOTHING`,
      [namespace, key, JSON.stringify(value)],
    );
    return result.rowCount === 1;
  }

  async list<T extends DurableValue>(namespace: string): Promise<T[]> {
    if (!this.pool || !this.ready) return [];
    const result = await this.pool.query<{ value: T }>(
      'SELECT value FROM rideflow_records WHERE namespace = $1 ORDER BY updated_at DESC',
      [namespace],
    );
    return result.rows.map(row => row.value);
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }
}
