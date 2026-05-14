/**
 * @module core/userAuth
 * @description User authentication: password hashing, token issuance, MFA gating,
 * password policy, and password expiry. Generalized for any multi-tenant SaaS.
 * 
 * Consumers can configure password policy, expiry, and default credentials.
 */

import { run, get, all } from './db.js';
import argon2 from 'argon2';
import { encrypt, decrypt } from './crypto.js';
import { randomUUID, createHash } from 'crypto';

// ============================================================
// CONFIGURABLE STATE
// ============================================================

let _config = {
  passwordMinLength: 12,
  requireLowercase: true,
  requireUppercase: true,
  requireDigit: true,
  requireSpecial: true,
  passwordExpiryDays: 90,
  defaultPassword: null,                  // If set, users with this password are forced to change
  mfaSessionMinutes: 5,
  mfaEnrollMinutes: 10,
  /** @type {(roleSlug: string, orgId: number|null) => Promise<boolean>} */
  doesRoleRequireMfa: async () => false,
  /** @type {(user: Object) => boolean} */
  isMfaExempt: () => false,
};

/**
 * Configure the auth system.
 * @param {Partial<typeof _config>} config
 */
export function configureAuth(config) {
  Object.assign(_config, config);
}

// ============================================================
// TOKEN CACHE (pluggable)
// ============================================================

let _cache = null;

/**
 * Provide a cache implementation for token lookups.
 * Expected shape: { getOrSet(key, fn, ttl), get(key), del(key) }
 * @param {Object} cacheImpl
 */
export function setAuthCache(cacheImpl) {
  _cache = cacheImpl;
}

// ============================================================
// HELPERS
// ============================================================

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validatePassword(password) {
  if (!password || typeof password !== 'string') return { ok: false, error: 'password required' };
  if (password.length < _config.passwordMinLength)
    return { ok: false, error: `password must be at least ${_config.passwordMinLength} characters` };
  if (_config.requireLowercase && !/[a-z]/.test(password))
    return { ok: false, error: 'password must include a lowercase letter' };
  if (_config.requireUppercase && !/[A-Z]/.test(password))
    return { ok: false, error: 'password must include an uppercase letter' };
  if (_config.requireDigit && !/[0-9]/.test(password))
    return { ok: false, error: 'password must include a digit' };
  if (_config.requireSpecial && !/[^A-Za-z0-9]/.test(password))
    return { ok: false, error: 'password must include a special character' };
  return { ok: true };
}

// ============================================================
// USER CREATION
// ============================================================

/**
 * Create a new user account.
 * 
 * @param {Object} params
 * @param {string} params.email
 * @param {string} params.password
 * @param {string} [params.role='employee']
 * @param {number|null} [params.roleId]
 * @param {boolean} [params.skipValidation=false]
 * @param {string} [params.full_name='']
 * @param {string} [params.phone='']
 * @param {string} [params.job_title='']
 * @param {number|null} [params.organizationId]
 * @param {string} [params.accountClass='subscriber']
 * @param {boolean} [params.mfa_enabled=false]
 * @param {string|null} [params.oauth_provider=null]
 * @param {boolean} [params.isSubscriptionOwner=false]
 * @returns {Promise<Object>}
 */
export async function createUser({
  email, password, role = 'employee', roleId = null, skipValidation = false,
  full_name = '', phone = '', job_title = '', organizationId = null,
  accountClass = 'subscriber', mfa_enabled = false, oauth_provider = null,
  isSubscriptionOwner = false
}) {
  if (!skipValidation) {
    const vp = validatePassword(password);
    if (!vp.ok) throw new Error(vp.error);
  }
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) throw new Error('email required');

  const hash = await argon2.hash(password, { type: argon2.argon2id });

  const isDefault = _config.defaultPassword && password === _config.defaultPassword;
  const mustChangePassword = (isDefault || skipValidation) ? 1 : 0;

  const finalAccountClass = accountClass || 'subscriber';
  if (finalAccountClass === 'platform' && organizationId !== null) {
    throw new Error('Platform accounts cannot be associated with an organization');
  }

  const finalMfa = mfa_enabled ? 1 : 0;
  const finalOwner = isSubscriptionOwner ? 1 : 0;

  const res = await run(
    `INSERT INTO users (email, password_hash, must_change_password, role, role_id, full_name, phone, job_title,
     organization_id, account_class, mfa_enabled, oauth_provider, is_subscription_owner)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [normalizedEmail, hash, mustChangePassword, role, roleId, full_name, phone, job_title,
     organizationId, finalAccountClass, finalMfa, oauth_provider, finalOwner]
  );

  return get(
    `SELECT id, email, created_at, must_change_password, role, full_name, phone, job_title,
     organization_id, account_class, mfa_enabled, oauth_provider FROM users WHERE id = ?`,
    [res.lastID]
  );
}

// ============================================================
// VERIFICATION
// ============================================================

/**
 * Verify user credentials. Supports multi-org disambiguation.
 * 
 * @param {Object} params
 * @param {string} [params.email] - Email to look up
 * @param {string} params.password
 * @param {number|null} [params.organizationId] - Optionally pin to an org
 * @returns {Promise<Object>} Verification result
 */
export async function verifyUser({ email, password, organizationId }) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return { ok: false };

  let candidates;
  if (organizationId) {
    candidates = await all(
      'SELECT * FROM users WHERE LOWER(email) = LOWER(?) AND organization_id = ?',
      [normalizedEmail, organizationId]
    );
  } else {
    candidates = await all('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [normalizedEmail]);
  }
  if (!candidates?.length) return { ok: false };

  const verified = [];
  for (const c of candidates) {
    try {
      if (await argon2.verify(c.password_hash, password)) verified.push(c);
    } catch { /* skip bad hashes */ }
  }
  if (!verified.length) return { ok: false };

  // Multi-org disambiguation
  if (verified.length > 1 && !organizationId) {
    const orgs = await all(
      `SELECT o.id, o.name FROM organizations o WHERE o.id = ANY($1) AND o.deleted_at IS NULL`,
      [verified.filter(u => u.organization_id).map(u => u.organization_id)]
    );
    return {
      ok: true,
      org_selection_required: true,
      organizations: verified.map(u => {
        const org = orgs.find(o => o.id === u.organization_id);
        return {
          organization_id: u.organization_id,
          organization_name: org?.name || (u.organization_id ? 'Unknown Organization' : 'Platform Account'),
          is_platform: !u.organization_id
        };
      })
    };
  }

  return _completeVerification(verified[0], password);
}

async function _completeVerification(user, password) {
  const isDefault = _config.defaultPassword && password === _config.defaultPassword;

  // Password expiry check
  let expired = false;
  if (!user.must_change_password && user.password_changed_at && _config.passwordExpiryDays) {
    const age = Date.now() - new Date(user.password_changed_at).getTime();
    expired = age > _config.passwordExpiryDays * 86400000;
  }

  if (isDefault || expired) {
    if (!user.must_change_password) {
      await run('UPDATE users SET must_change_password = TRUE WHERE id = ?', [user.id]);
      user.must_change_password = true;
    }
  }

  // MFA enforcement
  let roleRequiresMfa = false;
  try {
    roleRequiresMfa = await _config.doesRoleRequireMfa(user.role, user.organization_id);
  } catch { /* safe default */ }

  const exempt = _config.isMfaExempt(user);

  if (user.mfa_enabled && roleRequiresMfa && !exempt) {
    const mfaToken = randomUUID();
    const expiresAt = new Date(Date.now() + _config.mfaSessionMinutes * 60 * 1000);
    await run('INSERT INTO mfa_sessions (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
      [user.id, mfaToken, 'login', expiresAt.toISOString()]);
    return { ok: true, mfa_required: true, mfa_token: mfaToken, userId: user.id };
  }

  if (roleRequiresMfa && !user.mfa_enabled && !exempt) {
    const enrollToken = randomUUID();
    const enrollExpires = new Date(Date.now() + _config.mfaEnrollMinutes * 60 * 1000);
    await run('INSERT INTO mfa_sessions (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
      [user.id, enrollToken, 'enroll', enrollExpires.toISOString()]);
    return { ok: true, mfa_enroll_required: true, enroll_token: enrollToken, userId: user.id };
  }

  if (user.must_change_password) {
    return { ok: true, must_change_password: true, userId: user.id };
  }

  // Issue token
  const token = { access_token: randomUUID(), created_at: new Date().toISOString() };
  const enc = encrypt(JSON.stringify(token));
  await run('UPDATE users SET token_ciphertext = ?, token_iv = ?, token_tag = ? WHERE id = ?',
    [enc.ciphertext, enc.iv, enc.tag, user.id]);
  return { ok: true, token, userId: user.id };
}

// ============================================================
// PASSWORD CHANGE
// ============================================================

export async function changePassword({ email, oldPassword, newPassword, userId }) {
  let user;
  if (userId) {
    user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  } else {
    const normalized = normalizeEmail(email);
    if (!normalized) return { ok: false, error: 'user not found' };
    user = await get('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [normalized]);
  }
  if (!user) return { ok: false, error: 'user not found' };

  if (!(await argon2.verify(user.password_hash, oldPassword)))
    return { ok: false, error: 'invalid current password' };
  if (oldPassword === newPassword)
    return { ok: false, error: 'new password must be different' };

  const vp = validatePassword(newPassword);
  if (!vp.ok) return { ok: false, error: vp.error };

  const newHash = await argon2.hash(newPassword, { type: argon2.argon2id });
  await run('UPDATE users SET password_hash = ?, must_change_password = FALSE, password_changed_at = CURRENT_TIMESTAMP WHERE id = ?',
    [newHash, user.id]);

  const token = { access_token: randomUUID(), created_at: new Date().toISOString() };
  const enc = encrypt(JSON.stringify(token));
  await run('UPDATE users SET token_ciphertext = ?, token_iv = ?, token_tag = ? WHERE id = ?',
    [enc.ciphertext, enc.iv, enc.tag, user.id]);
  return { ok: true, token, userId: user.id };
}

// ============================================================
// TOKEN LOOKUP
// ============================================================

/**
 * Get user by access token.
 * Scans all users and decrypts tokens; caches results if cache is configured.
 */
export async function getUserByToken(token) {
  if (!token) return null;

  const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 16);
  const cacheKey = `session:token:${tokenHash}`;

  const lookup = async () => {
    const rows = await all('SELECT * FROM users');
    for (const row of rows) {
      if (!row.token_ciphertext) continue;
      try {
        const decrypted = decrypt({ ciphertext: row.token_ciphertext, iv: row.token_iv, tag: row.token_tag });
        const obj = JSON.parse(decrypted);
        if (obj.access_token === token) {
          const { password_hash, token_ciphertext, token_iv, token_tag, ...safeUser } = row;
          return safeUser;
        }
      } catch { /* stale token */ }
    }
    return null;
  };

  if (_cache) {
    try {
      return await _cache.getOrSet(cacheKey, lookup, 3600);
    } catch {
      return lookup();
    }
  }

  return lookup();
}

/**
 * Invalidate the token cache entry for a token.
 */
export async function invalidateTokenCache(token) {
  if (!token || !_cache) return;
  const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 16);
  await _cache.del(`session:token:${tokenHash}`);
}

/**
 * Reset a user's password to the configured default and flag must_change_password.
 */
export async function resetPasswordToDefault(userId) {
  if (!_config.defaultPassword) throw new Error('No default password configured');
  const user = await get('SELECT id FROM users WHERE id = ?', [userId]);
  if (!user) return { ok: false, error: 'user not found' };
  const hash = await argon2.hash(_config.defaultPassword, { type: argon2.argon2id });
  await run('UPDATE users SET password_hash = $1, must_change_password = TRUE, password_changed_at = NULL WHERE id = $2',
    [hash, userId]);
  return { ok: true };
}

export { validatePassword, normalizeEmail };
