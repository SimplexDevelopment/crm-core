/**
 * @module middleware/session
 * @description Session validation and strict multi-tenancy enforcement.
 * 
 * Provides:
 * - sessionMiddleware: validates session on each request
 * - requireSession: rejects requests without valid session
 * - enforceOrganization: session/user org must match
 * - requireOrganization: CRITICAL multi-tenancy gate — sets req.organizationId
 * - validateResourceOrg: checks resource belongs to user's org
 * - getRLSContext / setupRLSContext: database-level tenant isolation helpers
 * 
 * The subscription/billing check in requireOrganization is pluggable via configure().
 */

import { get as dbGet } from '../core/db.js';

// ============================================================
// CONFIGURABLE STATE
// ============================================================

let _sessionService = null;
let _auditService = null;
let _skipPaths = ['/health', '/api/health', '/auth/login', '/auth/register'];
let _subscriptionCheck = null;  // async (req) => { allowed: boolean, reason?: string }

/**
 * Configure the session middleware layer.
 * @param {Object} config
 * @param {Object} config.sessionService - { validateSession(id, token, req, fp), extendSession(id) }
 * @param {Object} [config.auditService] - { logCrossOrgAccess(...), logSuperadminAction(...) }
 * @param {string[]} [config.skipPaths] - Paths to skip session validation
 * @param {Function} [config.subscriptionCheck] - async (req) => { allowed, reason? }
 */
export function configureSessionMiddleware({ sessionService, auditService = null, skipPaths, subscriptionCheck = null }) {
  _sessionService = sessionService;
  _auditService = auditService;
  if (skipPaths) _skipPaths = skipPaths;
  _subscriptionCheck = subscriptionCheck;
}

// ============================================================
// SESSION VALIDATION
// ============================================================

export async function sessionMiddleware(req, res, next) {
  if (_skipPaths.some(p => req.path.startsWith(p))) return next();

  const sessionId = req.headers['x-session-id'];
  const clientFingerprint = req.headers['x-device-fingerprint'];
  const accessToken = req.headers['authorization']?.replace('Bearer ', '');

  if (!sessionId || !_sessionService) {
    req.session = null;
    return next();
  }

  try {
    const session = await _sessionService.validateSession(sessionId, accessToken, req, clientFingerprint);
    if (session) {
      req.session = session;
      await _sessionService.extendSession(sessionId);
    } else {
      req.session = null;
      res.setHeader('X-Session-Status', 'invalid');
    }
  } catch {
    req.session = null;
  }

  next();
}

export function requireSession(req, res, next) {
  if (!req.session) {
    return res.status(401).json({ error: 'Session required', code: 'SESSION_REQUIRED' });
  }
  if (!req.session.is_active) {
    return res.status(401).json({ error: 'Session expired', code: 'SESSION_EXPIRED' });
  }
  next();
}

export function enforceOrganization(req, res, next) {
  if (req.user?.is_superadmin) return next();
  if (req.session?.organization_id && req.user?.organization_id) {
    if (req.session.organization_id !== req.user.organization_id) {
      return res.status(403).json({ error: 'Organization mismatch', code: 'ORG_MISMATCH' });
    }
  }
  req.organizationId = req.user?.organization_id || req.session?.organization_id;
  next();
}

/**
 * CRITICAL: Strict multi-tenancy enforcement.
 * Must be applied after requireAuth on ALL data access routes.
 */
export async function requireOrganization(req, res, next) {
  // Superadmins can specify target org
  if (req.user?.is_superadmin) {
    const targetOrg = req.query.organization_id || req.body?.organization_id;
    req.organizationId = targetOrg ? parseInt(targetOrg, 10) : null;

    if (targetOrg && _auditService?.logSuperadminAction) {
      _auditService.logSuperadminAction({
        userId: req.user.id, userEmail: req.user.email,
        action: req.method, targetOrgId: req.organizationId,
        resourceType: req.path.split('/')[2] || 'unknown',
        request: req, details: { path: req.originalUrl, method: req.method }
      }).catch(() => {});
    }

    req.rlsContext = {
      organizationId: req.organizationId, userId: req.user.id,
      userEmail: req.user.email, isSuperadmin: true,
      sessionId: req.headers['x-session-id']
    };
    return next();
  }

  // Regular users MUST have an organization
  if (!req.user?.organization_id) {
    return res.status(403).json({ error: 'Organization required', code: 'NO_ORGANIZATION' });
  }

  req.organizationId = req.user.organization_id;

  // Cross-org access attempt detection
  const requestedOrgId = req.body?.organization_id || req.query?.organization_id;
  if (requestedOrgId && parseInt(requestedOrgId, 10) !== req.organizationId) {
    const targetOrgId = parseInt(requestedOrgId, 10);
    if (_auditService?.logCrossOrgAccess) {
      _auditService.logCrossOrgAccess({
        userId: req.user.id, userEmail: req.user.email,
        sourceOrgId: req.organizationId, targetOrgId,
        action: req.method, resourceType: req.path.split('/')[2] || 'unknown',
        request: req, wasBlocked: true,
        details: { path: req.originalUrl, method: req.method, requestedOrgId: targetOrgId, userOrgId: req.organizationId }
      }).catch(() => {});
    }
    return res.status(403).json({ error: 'Access denied', code: 'ORG_ACCESS_DENIED' });
  }

  req.rlsContext = {
    organizationId: req.organizationId, userId: req.user.id,
    userEmail: req.user.email, isSuperadmin: false,
    sessionId: req.headers['x-session-id']
  };

  // Pluggable subscription/billing check
  if (_subscriptionCheck) {
    try {
      const result = await _subscriptionCheck(req);
      if (!result.allowed) {
        return res.status(403).json({
          error: 'Subscription required',
          code: 'SUBSCRIPTION_INACTIVE',
          message: result.reason || 'Subscription inactive'
        });
      }
      if (result.pastDue) req.subscriptionPastDue = true;
    } catch { /* allow access on check failure */ }
  }

  next();
}

export function getOrganizationId(req) {
  if (req.user?.is_superadmin && !req.organizationId) return null;
  if (!req.organizationId) throw new Error('Organization context not set — ensure requireOrganization middleware is applied');
  return req.organizationId;
}

export function validateResourceOrg(resourceOrgId, req) {
  if (req.user?.is_superadmin) return true;
  if (!resourceOrgId || resourceOrgId !== req.organizationId) {
    if (_auditService?.logCrossOrgAccess) {
      _auditService.logCrossOrgAccess({
        userId: req.user?.id, userEmail: req.user?.email,
        sourceOrgId: req.organizationId, targetOrgId: resourceOrgId,
        action: req.method, resourceType: 'resource_validation',
        request: req, wasBlocked: true,
        details: { path: req.originalUrl, method: req.method, resourceOrgId, userOrgId: req.organizationId }
      }).catch(() => {});
    }
    return false;
  }
  return true;
}

export function getRLSContext(req) {
  return req.rlsContext || {
    organizationId: req.organizationId,
    userId: req.user?.id,
    userEmail: req.user?.email,
    isSuperadmin: req.user?.is_superadmin || false,
    sessionId: req.headers?.['x-session-id']
  };
}
