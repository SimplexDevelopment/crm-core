/**
 * @module core/db
 * @description PostgreSQL connection pool, query utilities, transactions,
 * row-level locking, advisory locks, and schema-per-tenant isolation.
 * 
 * This module is the foundation for multi-tenant SaaS data access.
 * Each organization gets its own PostgreSQL schema (configurable naming).
 * 
 * Usage:
 *   import { initDatabase } from '@simplex/crm-core/core/db';
 *   const db = await initDatabase({ connectionString: process.env.DATABASE_URL });
 */

import pg from 'pg';
import { createAdmissionController } from '../services/admissionController.js';
import { getCurrentTenantId } from './requestContext.js';

const { Pool, types: pgTypes } = pg;

// ============================================================
// CONFIGURE POSTGRES TYPE PARSERS
// ============================================================
pgTypes.setTypeParser(1082, val => val);           // DATE → YYYY-MM-DD string
pgTypes.setTypeParser(1114, val => val + 'Z');     // TIMESTAMP WITHOUT TZ → UTC

// ============================================================
// MODULE STATE
// ============================================================

let _pool = null;
let _cachePool = null;
let _admission = null;
let _config = {};
let _lockResources = {};
let _schemaPrefix = 'org_';
let _schemaCreateFn = 'create_organization_schema';

/**
 * Initialize the database connection pool.
 * Must be called before using any query functions.
 * 
 * @param {Object} config
 * @param {string} config.connectionString - PostgreSQL connection URL (DATABASE_URL)
 * @param {Object} [config.ssl] - SSL configuration (auto-detected from URL if omitted)
 * @param {string} [config.caCert] - CA certificate for SSL (base64, PEM, or escaped-newline)
 * @param {number} [config.maxConnections=50] - Main pool size
 * @param {number} [config.cachePoolMax=5] - Dedicated cache pool size (0 to skip)
 * @param {number} [config.idleTimeoutMs=30000] - Idle connection timeout
 * @param {number} [config.connectionTimeoutMs=10000] - Connection acquisition timeout
 * @param {string} [config.schemaPrefix='org_'] - Prefix for tenant schema names
 * @param {string} [config.schemaCreateFunction='create_organization_schema'] - DB function to create tenant schemas
 * @param {Object} [config.lockResources={}] - Map of lock resource names to numeric IDs for advisory locks
 * @param {Object} [config.admission] - Admission controller options { maxGlobalSlots, maxTenantSlots, queueTimeoutMs, shadowMode }
 * @returns {Pool} The initialized connection pool
 */
export function initDatabase(config = {}) {
  const {
    connectionString,
    ssl,
    caCert,
    maxConnections,
    cachePoolMax = 5,
    idleTimeoutMs = 30000,
    connectionTimeoutMs = 10000,
    schemaPrefix = 'org_',
    schemaCreateFunction = 'create_organization_schema',
    lockResources = {},
    admission = {},
  } = config;

  if (!connectionString) {
    throw new Error('DATABASE_URL / connectionString is required');
  }

  _config = config;
  _schemaPrefix = schemaPrefix;
  _schemaCreateFn = schemaCreateFunction;
  _lockResources = lockResources;

  const sslConfig = buildSslConfig(connectionString, ssl, caCert);
  const cleanUrl = stripSslModeParam(connectionString);

  const poolOptions = {
    connectionString: cleanUrl,
    ssl: sslConfig,
    max: maxConnections || 50,
    idleTimeoutMillis: idleTimeoutMs,
    connectionTimeoutMillis: connectionTimeoutMs,
  };

  _pool = new Pool(poolOptions);
  _pool.on('error', (err) => console.error('[crm-core/db] pool error:', err.message));

  // Dedicated cache pool — never competes with business queries
  if (cachePoolMax > 0) {
    _cachePool = new Pool({
      connectionString: cleanUrl,
      ssl: sslConfig,
      max: cachePoolMax,
      idleTimeoutMillis: 60000,
      connectionTimeoutMillis: 5000,
    });
    _cachePool.on('error', (err) => console.error('[crm-core/db] cache pool error:', err.message));
  }

  // Admission controller
  _admission = createAdmissionController({
    maxGlobalSlots : admission.maxGlobalSlots  ?? 50,
    maxTenantSlots : admission.maxTenantSlots  ?? 3,
    queueTimeoutMs : admission.queueTimeoutMs  ?? 5000,
    shadowMode     : admission.shadowMode      ?? true,
  });

  return _pool;
}

/**
 * Get the raw pg Pool instance.
 * @returns {Pool}
 */
export function getPool() {
  if (!_pool) throw new Error('Database not initialized. Call initDatabase() first.');
  return _pool;
}

/**
 * Get the dedicated cache pool (or main pool if no cache pool was created).
 * @returns {Pool}
 */
export function getCachePool() {
  return _cachePool || getPool();
}

/**
 * Get the admission controller instance.
 * @returns {import('../services/admissionController.js').FairAdmissionController}
 */
export function getAdmissionController() {
  return _admission;
}

/**
 * Gracefully close the pool.
 */
export async function closeDatabase() {
  if (_cachePool) { await _cachePool.end(); _cachePool = null; }
  if (_pool) { await _pool.end(); _pool = null; }
}

/**
 * Test that the database is reachable.
 * @returns {Promise<null|Error>} null on success, Error on failure
 */
export async function testDbConnection() {
  try {
    const client = await getPool().connect();
    client.release();
    return null;
  } catch (err) {
    return err;
  }
}

// ============================================================
// SSL HELPERS
// ============================================================

function decodeCaCert(certValue) {
  if (!certValue) return null;
  if (!certValue.startsWith('-----BEGIN')) {
    try {
      const decoded = Buffer.from(certValue, 'base64').toString('utf-8');
      if (decoded.startsWith('-----BEGIN')) return decoded;
    } catch { /* not base64 */ }
  }
  if (certValue.includes('\\n')) return certValue.replace(/\\n/g, '\n');
  return certValue;
}

function buildSslConfig(connectionString, explicitSsl, caCert) {
  if (explicitSsl !== undefined) return explicitSsl;
  if (connectionString.includes('localhost')) return false;
  if (caCert) {
    const decoded = decodeCaCert(caCert);
    return { rejectUnauthorized: true, ca: Buffer.from(decoded) };
  }
  return { rejectUnauthorized: false };
}

function stripSslModeParam(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.has('sslmode')) {
      u.searchParams.delete('sslmode');
      return u.toString();
    }
  } catch { /* fallback regex */ }
  return url.replace(/[?&]sslmode=[^&]*/, '');
}

// ============================================================
// PLACEHOLDER CONVERSION
// ============================================================

function convertPlaceholders(sql) {
  let idx = 1;
  return sql.replace(/\?/g, () => `$${idx++}`);
}

// ============================================================
// PUBLIC QUERY HELPERS
// ============================================================

/**
 * Execute an INSERT, UPDATE, or DELETE statement.
 * Converts ? placeholders to $1, $2, etc. Appends RETURNING id to INSERTs.
 * @param {string} sql
 * @param {any[]} [params=[]]
 * @returns {Promise<{lastID: number|undefined, changes: number}>}
 */
export async function run(sql, params = []) {
  const pool = getPool();
  const releaseSlot = _admission ? await _admission.acquire(getCurrentTenantId()) : null;
  try {
    const converted = convertPlaceholders(sql);
    let finalSql = converted;
    if (converted.toUpperCase().includes('INSERT') && !converted.toUpperCase().includes('RETURNING')) {
      finalSql += ' RETURNING id';
    }
    const result = await pool.query(finalSql, params);
    return { lastID: result.rows[0]?.id, changes: result.rowCount };
  } finally {
    releaseSlot?.();
  }
}

/**
 * Execute a SELECT and return the first row.
 * @param {string} sql
 * @param {any[]} [params=[]]
 * @returns {Promise<Object|undefined>}
 */
export async function get(sql, params = []) {
  const pool = getPool();
  const releaseSlot = _admission ? await _admission.acquire(getCurrentTenantId()) : null;
  try {
    const result = await pool.query(convertPlaceholders(sql), params);
    return result.rows[0];
  } finally {
    releaseSlot?.();
  }
}

/**
 * Execute a SELECT and return all rows.
 * @param {string} sql
 * @param {any[]} [params=[]]
 * @returns {Promise<Object[]>}
 */
export async function all(sql, params = []) {
  const pool = getPool();
  const releaseSlot = _admission ? await _admission.acquire(getCurrentTenantId()) : null;
  try {
    const result = await pool.query(convertPlaceholders(sql), params);
    return result.rows;
  } finally {
    releaseSlot?.();
  }
}

/**
 * Execute raw SQL (DDL, migrations, etc.).
 * @param {string} sql
 */
export async function exec(sql) {
  await getPool().query(sql);
}

// ============================================================
// TRANSACTIONS
// ============================================================

/**
 * Execute a function within a database transaction.
 * Automatically commits on success, rolls back on error.
 * @param {Function} fn - Receives { run, get, all, client }
 * @returns {Promise<*>}
 */
export async function withTransaction(fn) {
  const releaseSlot = _admission ? await _admission.acquire(getCurrentTenantId()) : null;
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');

    const txRun = async (sql, params = []) => {
      const converted = convertPlaceholders(sql);
      let finalSql = converted;
      if (converted.toUpperCase().includes('INSERT') && !converted.toUpperCase().includes('RETURNING')) {
        finalSql += ' RETURNING id';
      }
      const result = await client.query(finalSql, params);
      return { lastID: result.rows[0]?.id, changes: result.rowCount, rows: result.rows };
    };
    const txGet = async (sql, params = []) => {
      const result = await client.query(convertPlaceholders(sql), params);
      return result.rows[0];
    };
    const txAll = async (sql, params = []) => {
      const result = await client.query(convertPlaceholders(sql), params);
      return result.rows;
    };

    const result = await fn({ run: txRun, get: txGet, all: txAll, client });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    releaseSlot?.();
  }
}

// ============================================================
// ROW-LEVEL LOCKING
// ============================================================

/**
 * Acquire a row-level lock (SELECT ... FOR UPDATE). Must be inside a transaction.
 */
export async function lockRow(client, table, idColumn, idValue) {
  const sql = `SELECT * FROM ${table} WHERE ${idColumn} = $1 FOR UPDATE`;
  const result = await client.query(sql, [idValue]);
  return result.rows[0] || null;
}

/**
 * Acquire a row-level lock with NOWAIT. Throws if lock unavailable.
 */
export async function lockRowNowait(client, table, idColumn, idValue) {
  const sql = `SELECT * FROM ${table} WHERE ${idColumn} = $1 FOR UPDATE NOWAIT`;
  const result = await client.query(sql, [idValue]);
  return result.rows[0] || null;
}

// ============================================================
// ADVISORY LOCKS
// ============================================================

/**
 * Get the registered lock resources map.
 * Consumers register their own resource types via initDatabase({ lockResources }).
 * @returns {Object}
 */
export function getLockResources() {
  return _lockResources;
}

function generateLockKey(resourceType, resourceId) {
  const key = BigInt(resourceType) << 48n | BigInt(resourceId);
  return key.toString();
}

export async function acquireAdvisoryLock(resourceType, resourceId) {
  await get(`SELECT pg_advisory_lock($1::bigint) as locked`, [generateLockKey(resourceType, resourceId)]);
  return true;
}

export async function tryAcquireAdvisoryLock(resourceType, resourceId) {
  const result = await get(`SELECT pg_try_advisory_lock($1::bigint) as locked`, [generateLockKey(resourceType, resourceId)]);
  return result?.locked === true;
}

export async function releaseAdvisoryLock(resourceType, resourceId) {
  const result = await get(`SELECT pg_advisory_unlock($1::bigint) as unlocked`, [generateLockKey(resourceType, resourceId)]);
  return result?.unlocked === true;
}

export async function acquireTransactionLock(client, resourceType, resourceId) {
  await client.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [generateLockKey(resourceType, resourceId)]);
  return true;
}

export async function tryAcquireTransactionLock(client, resourceType, resourceId) {
  const result = await client.query(`SELECT pg_try_advisory_xact_lock($1::bigint) as locked`, [generateLockKey(resourceType, resourceId)]);
  return result.rows[0]?.locked === true;
}

/**
 * Execute a function while holding an advisory lock.
 * @param {number} resourceType - Numeric resource type from lockResources config
 * @param {number} resourceId - The specific resource ID
 * @param {Function} fn - Async function to run under lock
 * @param {{blocking?: boolean}} options
 */
export async function withAdvisoryLock(resourceType, resourceId, fn, options = {}) {
  const { blocking = true } = options;
  let locked = false;
  try {
    if (blocking) {
      await acquireAdvisoryLock(resourceType, resourceId);
      locked = true;
    } else {
      locked = await tryAcquireAdvisoryLock(resourceType, resourceId);
      if (!locked) {
        const name = Object.keys(_lockResources).find(k => _lockResources[k] === resourceType) || 'UNKNOWN';
        throw new Error(`Resource ${name}:${resourceId} is locked by another process`);
      }
    }
    return await fn();
  } finally {
    if (locked) await releaseAdvisoryLock(resourceType, resourceId);
  }
}

/**
 * Execute a function within a transaction while holding an advisory lock.
 * The lock is transaction-scoped (auto-releases on commit/rollback).
 */
export async function withLockedTransaction(resourceType, resourceId, fn, options = {}) {
  const { blocking = true } = options;
  return withTransaction(async (txHelpers) => {
    const { client } = txHelpers;
    if (blocking) {
      await acquireTransactionLock(client, resourceType, resourceId);
    } else {
      const locked = await tryAcquireTransactionLock(client, resourceType, resourceId);
      if (!locked) {
        const name = Object.keys(_lockResources).find(k => _lockResources[k] === resourceType) || 'UNKNOWN';
        throw new Error(`Resource ${name}:${resourceId} is locked by another process`);
      }
    }
    return fn(txHelpers);
  });
}

export async function isResourceLocked(resourceType, resourceId) {
  const result = await get(`SELECT pg_try_advisory_lock($1::bigint) as acquired`, [generateLockKey(resourceType, resourceId)]);
  if (result?.acquired) {
    await get(`SELECT pg_advisory_unlock($1::bigint)`, [generateLockKey(resourceType, resourceId)]);
    return false;
  }
  return true;
}

export async function getHeldLocks() {
  return all(`
    SELECT classid, objid, objsubid, pid, mode, granted
    FROM pg_locks WHERE locktype = 'advisory' AND granted = true
  `);
}

// ============================================================
// SCHEMA-PER-TENANT
// ============================================================

/**
 * Get the schema name for an organization.
 * @param {number} organizationId
 * @returns {string}
 */
export function getOrgSchemaName(organizationId) {
  return `${_schemaPrefix}${organizationId}`;
}

async function setSchemaSearchPath(client, organizationId) {
  if (!organizationId) {
    await client.query('SET search_path TO public');
    return;
  }
  const schemaName = getOrgSchemaName(organizationId);
  const check = await client.query(
    'SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1',
    [schemaName]
  );
  if (check.rows.length === 0) {
    await client.query(`SELECT ${_schemaCreateFn}($1)`, [organizationId]);
  }
  await client.query(`SET search_path TO ${schemaName}, public`);
}

export async function ensureOrgSchema(organizationId) {
  if (!organizationId) return null;
  const pool = getPool();
  const schemaName = getOrgSchemaName(organizationId);
  const result = await pool.query(
    'SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1',
    [schemaName]
  );
  if (result.rows.length === 0) {
    await pool.query(`SELECT ${_schemaCreateFn}($1)`, [organizationId]);
  }
  return schemaName;
}

/**
 * Schema-aware INSERT/UPDATE/DELETE.
 */
export async function runWithSchema(sql, params = [], organizationId = null) {
  const releaseSlot = _admission ? await _admission.acquire(organizationId) : null;
  const client = await getPool().connect();
  try {
    await setSchemaSearchPath(client, organizationId);
    const converted = convertPlaceholders(sql);
    let finalSql = converted;
    if (converted.toUpperCase().includes('INSERT') && !converted.toUpperCase().includes('RETURNING')) {
      finalSql += ' RETURNING id';
    }
    const result = await client.query(finalSql, params);
    return { lastID: result.rows[0]?.id, changes: result.rowCount };
  } finally {
    await client.query('SET search_path TO public');
    client.release();
    releaseSlot?.();
  }
}

/**
 * Schema-aware SELECT (first row).
 */
export async function getWithSchema(sql, params = [], organizationId = null) {
  const releaseSlot = _admission ? await _admission.acquire(organizationId) : null;
  const client = await getPool().connect();
  try {
    await setSchemaSearchPath(client, organizationId);
    const result = await client.query(convertPlaceholders(sql), params);
    return result.rows[0];
  } finally {
    await client.query('SET search_path TO public');
    client.release();
    releaseSlot?.();
  }
}

/**
 * Schema-aware SELECT (all rows).
 */
export async function allWithSchema(sql, params = [], organizationId = null) {
  const releaseSlot = _admission ? await _admission.acquire(organizationId) : null;
  const client = await getPool().connect();
  try {
    await setSchemaSearchPath(client, organizationId);
    const result = await client.query(convertPlaceholders(sql), params);
    return result.rows;
  } finally {
    await client.query('SET search_path TO public');
    client.release();
    releaseSlot?.();
  }
}

/**
 * Schema-aware transaction.
 */
export async function withSchemaTransaction(fn, organizationId = null) {
  const releaseSlot = _admission ? await _admission.acquire(organizationId) : null;
  const client = await getPool().connect();
  try {
    await setSchemaSearchPath(client, organizationId);
    await client.query('BEGIN');

    const txRun = async (sql, params = []) => {
      const converted = convertPlaceholders(sql);
      let finalSql = converted;
      if (converted.toUpperCase().includes('INSERT') && !converted.toUpperCase().includes('RETURNING')) {
        finalSql += ' RETURNING id';
      }
      const result = await client.query(finalSql, params);
      return { lastID: result.rows[0]?.id, changes: result.rowCount, rows: result.rows };
    };
    const txGet = async (sql, params = []) => {
      const result = await client.query(convertPlaceholders(sql), params);
      return result.rows[0];
    };
    const txAll = async (sql, params = []) => {
      const result = await client.query(convertPlaceholders(sql), params);
      return result.rows;
    };

    const result = await fn({ run: txRun, get: txGet, all: txAll, client });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.query('SET search_path TO public');
    client.release();
    releaseSlot?.();
  }
}
