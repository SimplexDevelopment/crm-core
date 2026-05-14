/**
 * @module middleware/sensitiveData
 * @description Middleware for enforcing encryption on sensitive data routes,
 * audit logging for compliance, and response scrubbing.
 * 
 * Requires an encryption service adapter injected via configure().
 */

let _encryptionService = null;

/**
 * Configure the sensitive data middleware.
 * @param {Object} config
 * @param {Object} config.encryptionService - { ensureOrganizationEncryption(orgId, userId), verifyOrganizationEncryption(orgId), logSensitiveDataAccess(params) }
 */
export function configureSensitiveDataMiddleware({ encryptionService }) {
  _encryptionService = encryptionService;
}

function getEncSvc() {
  if (!_encryptionService) throw new Error('sensitiveData middleware not configured. Call configureSensitiveDataMiddleware() first.');
  return _encryptionService;
}

export function requireEncryption() {
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return next();
    try {
      await getEncSvc().ensureOrganizationEncryption(orgId, req.user?.id);
      next();
    } catch (err) {
      console.error(`[SECURITY] Encryption enforcement failed for org ${orgId}:`, err);
      return res.status(500).json({ error: 'Encryption service unavailable', code: 'ENCRYPTION_UNAVAILABLE' });
    }
  };
}

export function requireValidEncryption() {
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return res.status(403).json({ error: 'Organization context required', code: 'NO_ORGANIZATION' });
    try {
      let { valid, health } = await getEncSvc().verifyOrganizationEncryption(orgId);
      if (!valid) {
        await getEncSvc().ensureOrganizationEncryption(orgId, req.user?.id);
        const recheck = await getEncSvc().verifyOrganizationEncryption(orgId);
        if (!recheck.valid) {
          return res.status(500).json({ error: 'Failed to initialize encryption', code: 'ENCRYPTION_INIT_FAILED' });
        }
        health = recheck.health;
      }
      req.encryptionHealth = health;
      next();
    } catch (err) {
      console.error(`[SECURITY] Encryption verification failed for org ${orgId}:`, err);
      return res.status(500).json({ error: 'Encryption verification failed', code: 'ENCRYPTION_ERROR' });
    }
  };
}

export function auditSensitiveAccess(tableName, action, getRecordId = null) {
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    try {
      await getEncSvc().logSensitiveDataAccess({
        organizationId: orgId, userId: req.user?.id, action, tableName,
        recordId: getRecordId ? getRecordId(req) : req.params?.id,
        reason: req.headers['x-audit-reason'] || 'API request'
      });
    } catch { /* log failure should not block request */ }
    next();
  };
}

export function warnKeyRotation() {
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return next();
    try {
      const { health } = await getEncSvc().verifyOrganizationEncryption(orgId);
      if (health?.status === 'rotation_recommended') {
        res.setHeader('X-Encryption-Warning', 'Key rotation recommended');
        res.setHeader('X-Key-Age-Days', health.daysSinceRotation || 'unknown');
      }
    } catch { /* non-fatal */ }
    next();
  };
}

export function blockPlaintextSensitive(sensitiveFieldNames = []) {
  const defaults = ['ssn', 'social_security_number', 'routing_number', 'account_number', 'credit_card', 'cvv', 'cvc'];
  const fields = sensitiveFieldNames.length ? sensitiveFieldNames : defaults;
  return function (req, _res, next) {
    const body = req.body || {};
    for (const field of fields) {
      if (body[field] !== undefined) {
        const value = body[field];
        if (typeof value === 'string' && !value.startsWith('{') && /^\d+$/.test(value) && value.length >= 4) {
          console.warn(`[SECURITY] Plaintext sensitive data detected: ${field}`);
        }
      }
    }
    next();
  };
}

export function stripSensitiveResponse(fieldsToStrip = []) {
  const defaults = [
    'password_hash', 'ssn_encrypted', 'routing_number_encrypted', 'account_number_encrypted',
    'encryption_key_ciphertext', 'encryption_key_iv', 'encryption_key_tag',
    'api_key_encrypted', 'api_secret_encrypted', 'access_token_encrypted', 'refresh_token_encrypted'
  ];
  const fields = fieldsToStrip.length ? fieldsToStrip : defaults;

  function strip(obj) {
    if (obj == null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(i => strip(i));
    const result = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!fields.includes(k)) result[k] = strip(v);
    }
    return result;
  }

  return function (req, res, next) {
    const origJson = res.json.bind(res);
    res.json = (data) => origJson(strip(data));
    next();
  };
}

export function withEncryption(handler) {
  return async (req, res, next) => {
    const orgId = req.organizationId || req.user?.organization_id;
    if (orgId) {
      try { await getEncSvc().ensureOrganizationEncryption(orgId, req.user?.id); }
      catch (err) { return res.status(500).json({ error: 'Encryption service unavailable' }); }
    }
    try { await handler(req, res, next); }
    catch (err) { next(err); }
  };
}

export function rateLimitSensitive(maxRequests = 10, windowMs = 60000) {
  const counts = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, d] of counts.entries()) { if (now - d.windowStart > windowMs) counts.delete(k); }
  }, 60000).unref();

  return function (req, res, next) {
    const userId = req.user?.id;
    if (!userId) return next();
    const key = `${userId}:sensitive`;
    const now = Date.now();
    let data = counts.get(key);
    if (!data || now - data.windowStart > windowMs) {
      counts.set(key, { windowStart: now, count: 1 });
      return next();
    }
    data.count++;
    if (data.count > maxRequests) {
      return res.status(429).json({
        error: 'Too many requests for sensitive operations', code: 'RATE_LIMIT_SENSITIVE',
        retryAfter: Math.ceil((data.windowStart + windowMs - now) / 1000)
      });
    }
    next();
  };
}
