/**
 * @module services/cache
 * @description PostgreSQL-backed cache, rate limiter, and session store.
 * Provides a Redis-compatible API backed by PostgreSQL for simpler deployments.
 * 
 * Tables required: cache_store, rate_limit_entries (created via core migration).
 */

import { getCachePool } from '../core/db.js';

// Bounded in-memory cache with LRU-style eviction for hot reads.
const MEMORY_CACHE_MAX_ENTRIES = 2000;
const MEMORY_CACHE_DEFAULT_TTL = 30_000;
const memoryCache = new Map();

function memoryCacheSet(key, value, ttlMs = MEMORY_CACHE_DEFAULT_TTL) {
  if (memoryCache.size >= MEMORY_CACHE_MAX_ENTRIES && !memoryCache.has(key)) {
    const oldest = memoryCache.keys().next().value;
    memoryCache.delete(oldest);
  }
  memoryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function memoryCacheGet(key) {
  const entry = memoryCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) { memoryCache.delete(key); return undefined; }
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.value;
}

function db() { return getCachePool(); }

// ============================================================
// CORE CACHE OPERATIONS
// ============================================================

export async function get(key) {
  const memHit = memoryCacheGet(key);
  if (memHit !== undefined) return memHit;
  try {
    const result = await db().query(
      `SELECT value FROM cache_store WHERE key = $1 AND (expires_at IS NULL OR expires_at > NOW())`, [key]
    );
    if (!result.rows.length) return null;
    const value = result.rows[0].value;
    memoryCacheSet(key, value);
    return value;
  } catch (err) {
    console.error('[Cache] get error:', err.message);
    throw err;
  }
}

export async function set(key, value, ttlSeconds = null) {
  const expiresAt = ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000) : null;
  await db().query(
    `INSERT INTO cache_store (key, value, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at, updated_at = NOW()`,
    [key, JSON.stringify(value), expiresAt]
  );
  memoryCacheSet(key, value);
}

export async function del(key) {
  await db().query(`DELETE FROM cache_store WHERE key = $1`, [key]);
  memoryCache.delete(key);
}

export async function delPattern(pattern) {
  const sqlPattern = pattern.replace(/\*/g, '%');
  await db().query(`DELETE FROM cache_store WHERE key LIKE $1`, [sqlPattern]);
  const prefix = pattern.replace('*', '');
  for (const k of memoryCache.keys()) { if (k.startsWith(prefix)) memoryCache.delete(k); }
}

export async function getJSON(key) {
  const v = await get(key);
  if (v === null) return null;
  try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; }
}

export async function setJSON(key, value, ttlSeconds = null) {
  await set(key, value, ttlSeconds);
}

export async function getOrSet(key, fetchFn, ttlSeconds = 300, options = {}) {
  const { cacheNull = false } = options;
  const cached = await get(key);
  if (cached !== null) {
    return typeof cached === 'string' ? JSON.parse(cached) : cached;
  }
  const value = await fetchFn();
  if (value !== null || cacheNull) await set(key, value, ttlSeconds);
  return value;
}

// ============================================================
// SPECIALIZED CACHES
// ============================================================

export const userCache = {
  async get(userId) { return getJSON(`user:${userId}`); },
  async set(userId, data, ttl = 300) { await setJSON(`user:${userId}`, data, ttl); },
  async invalidate(userId) { await del(`user:${userId}`); }
};

export const orgCache = {
  async get(orgId) { return getJSON(`org:${orgId}`); },
  async set(orgId, data, ttl = 300) { await setJSON(`org:${orgId}`, data, ttl); },
  async invalidate(orgId) { await del(`org:${orgId}`); }
};

export const rolesCache = {
  async get(orgId) { return getJSON(`roles:${orgId}`); },
  async set(orgId, data, ttl = 600) { await setJSON(`roles:${orgId}`, data, ttl); },
  async invalidate(orgId) { await del(`roles:${orgId}`); }
};

export const queryCache = {
  async get(qk) { return getJSON(`query:${qk}`); },
  async set(qk, data, ttl = 60) { await setJSON(`query:${qk}`, data, ttl); },
  async invalidate(qk) { await del(`query:${qk}`); },
  async invalidatePattern(p) { await delPattern(`query:${p}*`); }
};

// ============================================================
// RATE LIMITING
// ============================================================

export async function rateLimit(key, limit, windowSeconds) {
  const fullKey = `ratelimit:${key}`;
  const now = new Date();
  const windowStart = new Date(now.getTime() - windowSeconds * 1000);
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM rate_limit_entries WHERE key = $1 AND created_at < $2`, [fullKey, windowStart]);
    const cnt = parseInt((await client.query(`SELECT COUNT(*) as count FROM rate_limit_entries WHERE key = $1`, [fullKey])).rows[0].count, 10);
    if (cnt >= limit) {
      await client.query('COMMIT');
      const oldest = await client.query(`SELECT created_at FROM rate_limit_entries WHERE key = $1 ORDER BY created_at ASC LIMIT 1`, [fullKey]);
      const resetAt = oldest.rows[0] ? new Date(oldest.rows[0].created_at.getTime() + windowSeconds * 1000) : new Date(now.getTime() + windowSeconds * 1000);
      return { allowed: false, remaining: 0, resetAt };
    }
    await client.query(`INSERT INTO rate_limit_entries (key, created_at) VALUES ($1, $2)`, [fullKey, now]);
    await client.query('COMMIT');
    return { allowed: true, remaining: limit - cnt - 1, resetAt: new Date(now.getTime() + windowSeconds * 1000) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================
// CLEANUP & INIT
// ============================================================

export async function cleanupExpired() {
  const r1 = await db().query(`DELETE FROM cache_store WHERE expires_at IS NOT NULL AND expires_at < NOW()`);
  const r2 = await db().query(`DELETE FROM rate_limit_entries WHERE created_at < NOW() - INTERVAL '1 hour'`);
  return { cacheEntriesRemoved: r1.rowCount, rateLimitEntriesRemoved: r2.rowCount };
}

export function clearMemoryCache() { memoryCache.clear(); }

export async function initCache() {
  try {
    await db().query(`SELECT 1 FROM cache_store LIMIT 1`);
    await db().query(`SELECT 1 FROM rate_limit_entries LIMIT 1`);
  } catch { /* tables created via migration */ }
}
