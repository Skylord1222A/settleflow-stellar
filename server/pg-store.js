'use strict';
// Durable snapshot storage in Postgres (works with Neon Free). The store is
// persisted as one JSONB row; writes are serialized by Store.flush() before
// HTTP responses finish. Connection strings are secrets and never logged.

const TABLE = 'settleflow_store';
const KEY = 'default';

class PostgresSnapshotStore {
  constructor({ connectionString = '', pool = null } = {}) {
    this.pool = pool;
    this._ownsPool = !pool;
    this._schemaReady = null;
    if (!this.pool) {
      if (!connectionString) throw new Error('DATABASE_URL is required for Postgres persistence');
      const { Pool } = require('pg');
      this.pool = new Pool({ connectionString });
    }
  }

  async ensureSchema() {
    if (!this._schemaReady) {
      this._schemaReady = this.pool.query(
        `CREATE TABLE IF NOT EXISTS ${TABLE} (`
        + 'id TEXT PRIMARY KEY, '
        + 'data JSONB NOT NULL, '
        + 'updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())'
      ).catch((err) => {
        this._schemaReady = null;
        throw err;
      });
    }
    await this._schemaReady;
  }

  async load() {
    await this.ensureSchema();
    const result = await this.pool.query(`SELECT data FROM ${TABLE} WHERE id = $1`, [KEY]);
    if (!result || !Array.isArray(result.rows) || result.rows.length === 0) return null;
    return result.rows[0].data;
  }

  async save(data) {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO ${TABLE} (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) `
      + 'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()',
      [KEY, JSON.stringify(data)]
    );
  }

  async close() {
    if (this._ownsPool && this.pool && typeof this.pool.end === 'function') {
      await this.pool.end();
    }
  }
}

module.exports = { PostgresSnapshotStore };
