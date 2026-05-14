/**
 * @module services/sessions
 * @description Secure session lifecycle management.
 * Supports single-session enforcement, device fingerprinting, and session policies.
 * 
 * Tables required: user_sessions, session_audit_log (created via core migration).
 */

import crypto from 'crypto';
import { run, get, all } from '../core/db.js';
import { encrypt, decrypt } from '../core/crypto.js';

const SESSION_INACTIVITY_MINUTES = 15;
const SESSION_ABSOLUTE_HOURS = 24;
const DEFAULT_MAX_SESSIONS = 10;
const SESSION_ID_LENGTH = 32;
const SESSION_KEY_LENGTH = 32;

export const SESSION_POLICY = {
  MULTIPLE: 'multiple',
  SINGLE: 'single',
  SINGLE_PROMPT: 'single_prompt'
};

export function generateSessionId() {
  return crypto.randomBytes(SESSION_ID_LENGTH).toString('hex');
}

export function generateSessionKey() {
  return crypto.randomBytes(SESSION_KEY_LENGTH).toString('hex');
}

export function hashValue(value) {
  if (!value) return null;
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function generateDeviceFingerprint(req, clientFingerprint = null) {
  const components = [];
  if (clientFingerprint) components.push(clientFingerprint);
  components.push(
    req.headers['user-agent'] || '',
    req.headers['accept-language'] || '',
    req.headers['accept-encoding'] || '',
    req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.headers['x-real-ip'] || req.socket?.remoteAddress || ''
  );
  return hashValue(components.join('|'));
}

export async function getOrganizationSessionPolicy(organizationId) {
  try {
    const org = await get('SELECT session_policy, max_sessions_per_user FROM organizations WHERE id = ?', [organizationId]);
    return {
      policy: org?.session_policy || SESSION_POLICY.SINGLE,
      maxSessions: org?.max_sessions_per_user || 1
    };
  } catch {
    return { policy: SESSION_POLICY.SINGLE, maxSessions: 1 };
  }
}

export async function checkExistingSessions(userId) {
  return all(`
    SELECT session_id, ip_address, user_agent, last_activity, created_at
    FROM user_sessions WHERE user_id = ? AND is_active = TRUE
    ORDER BY last_activity DESC
  `, [userId]);
}

export async function createSession(userId, organizationId, accessToken, req, clientFingerprint = null, options = {}) {
  const sessionId = generateSessionId();
  const sessionKey = generateSessionKey();
  const deviceFingerprint = generateDeviceFingerprint(req, clientFingerprint);
  const accessTokenHash = hashValue(accessToken);
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.headers['x-real-ip'] || req.socket?.remoteAddress || null;
  const userAgent = req.headers['user-agent'] || null;
  const expiresAt = new Date(Date.now() + SESSION_INACTIVITY_MINUTES * 60 * 1000);

  const policy = await getOrganizationSessionPolicy(organizationId);

  if (policy.policy === SESSION_POLICY.SINGLE) {
    await revokeAllUserSessions(userId, null, 'new_login_single_session', sessionId);
  } else if (policy.policy === SESSION_POLICY.SINGLE_PROMPT && options.forceKickExisting) {
    await revokeAllUserSessions(userId, null, 'user_confirmed_single_session', sessionId);
  } else {
    await enforceSessionLimit(userId, policy.maxSessions);
  }

  await run(`
    INSERT INTO user_sessions (session_id, user_id, organization_id, device_fingerprint,
      ip_address, user_agent, access_token_hash, expires_at, session_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [sessionId, userId, organizationId, deviceFingerprint, ip, userAgent, accessTokenHash, expiresAt.toISOString(), sessionKey]);

  await run('UPDATE users SET current_session_key = ?, current_session_key_updated_at = CURRENT_TIMESTAMP WHERE id = ?', [sessionKey, userId]);

  await logSessionEvent(sessionId, userId, 'created', ip, userAgent, {
    organization_id: organizationId, device_fingerprint: deviceFingerprint,
    session_policy: policy.policy, session_key_set: true
  });

  return { sessionId, sessionKey, deviceFingerprint, expiresAt };
}

export async function validateSession(sessionId, accessToken, req, clientFingerprint = null) {
  if (!sessionId) return null;
  try {
    const session = await get(`
      SELECT us.*, u.current_session_key as user_current_key
      FROM user_sessions us JOIN users u ON us.user_id = u.id
      WHERE us.session_id = ? AND us.is_active = TRUE
    `, [sessionId]);
    if (!session) return null;

    if (session.session_key && session.user_current_key && session.session_key !== session.user_current_key) {
      session.is_superseded = true;
    }

    if (new Date(session.expires_at) < new Date()) { await revokeSession(sessionId, 'expired'); return null; }
    if (Date.now() - new Date(session.last_activity).getTime() > SESSION_INACTIVITY_MINUTES * 60 * 1000) {
      await revokeSession(sessionId, 'inactivity'); return null;
    }

    if (accessToken) {
      const tokenHash = hashValue(accessToken);
      if (session.access_token_hash && session.access_token_hash !== tokenHash) {
        await logSessionEvent(sessionId, session.user_id, 'suspicious_activity',
          req.headers['x-forwarded-for'] || req.socket?.remoteAddress, req.headers['user-agent'], { reason: 'token_mismatch' });
        return null;
      }
    }

    await run('UPDATE user_sessions SET last_activity = CURRENT_TIMESTAMP WHERE session_id = ?', [sessionId]);
    return session;
  } catch {
    return null;
  }
}

export async function revokeSession(sessionId, reason = 'manual') {
  const session = await get('SELECT * FROM user_sessions WHERE session_id = ?', [sessionId]);
  if (!session) return false;
  await run('UPDATE user_sessions SET is_active = FALSE, revoked_at = CURRENT_TIMESTAMP, revoked_reason = ? WHERE session_id = ?', [reason, sessionId]);
  await logSessionEvent(sessionId, session.user_id, 'revoked', null, null, { reason });
  return true;
}

export async function revokeAllUserSessions(userId, exceptSessionId = null, reason = 'logout_all') {
  let query = 'UPDATE user_sessions SET is_active = FALSE, revoked_at = CURRENT_TIMESTAMP, revoked_reason = $1 WHERE user_id = $2 AND is_active = TRUE';
  const params = [reason, userId];
  if (exceptSessionId) { query += ' AND session_id != $3'; params.push(exceptSessionId); }
  const result = await run(query, params);
  await logSessionEvent(null, userId, 'revoked_all', null, null, { reason, count: result.changes });
  return result.changes;
}

export async function getUserSessions(userId) {
  return all(`
    SELECT session_id, device_fingerprint, ip_address, user_agent, last_activity, created_at, expires_at
    FROM user_sessions WHERE user_id = ? AND is_active = TRUE ORDER BY last_activity DESC
  `, [userId]);
}

async function enforceSessionLimit(userId, maxSessions = DEFAULT_MAX_SESSIONS) {
  const sessions = await all('SELECT session_id FROM user_sessions WHERE user_id = ? AND is_active = TRUE ORDER BY last_activity ASC', [userId]);
  if (sessions.length >= maxSessions) {
    for (const s of sessions.slice(0, sessions.length - maxSessions + 1)) {
      await revokeSession(s.session_id, 'session_limit_exceeded');
    }
  }
}

async function logSessionEvent(sessionId, userId, action, ipAddress, userAgent, details = {}) {
  try {
    const safeIp = ipAddress ? String(ipAddress).substring(0, 128) : null;
    await run('INSERT INTO session_audit_log (session_id, user_id, action, ip_address, user_agent, details) VALUES (?, ?, ?, ?, ?, ?)',
      [sessionId, userId, action, safeIp, userAgent, JSON.stringify(details)]);
  } catch { /* audit log failure should not break session flow */ }
}

export async function cleanupExpiredSessions() {
  const result = await run(`
    UPDATE user_sessions SET is_active = FALSE, revoked_at = CURRENT_TIMESTAMP, revoked_reason = 'expired'
    WHERE is_active = TRUE AND expires_at < CURRENT_TIMESTAMP
  `);
  return result.changes;
}

export async function extendSession(sessionId) {
  const newExpiry = new Date(Date.now() + SESSION_INACTIVITY_MINUTES * 60 * 1000);
  await run('UPDATE user_sessions SET expires_at = ?, last_activity = CURRENT_TIMESTAMP WHERE session_id = ? AND is_active = TRUE',
    [newExpiry.toISOString(), sessionId]);
  return true;
}
