/**
 * @module middleware/auth
 * @description Authentication and authorization middleware.
 * Validates bearer tokens, handles impersonation, and provides permission gates.
 */

import { getUserByToken } from '../core/userAuth.js';
import { get } from '../core/db.js';
import {
  hasPermission as checkPermission,
  hasAnyPermission,
  isSuperAdmin,
  isOrgAdmin,
  requirePermission as permissionMiddleware,
  requireAnyPermission,
  requireAllPermissions,
  requireSuperadmin,
  requireOrgAdmin,
  P
} from '../core/permissions.js';

/**
 * Basic authentication middleware — validates bearer token and attaches user to request.
 */
export async function requireAuth(req, res, next) {
  try {
    const header = req.headers['authorization'] || req.headers['Authorization'];
    const impToken = req.headers['x-impersonation-token'] || req.headers['X-Impersonation-Token'];

    if (impToken) {
      if (!header) return res.status(401).json({ error: 'missing admin auth for impersonation' });
      const adminToken = String(header).replace(/^Bearer\s+/i, '').trim();
      if (!adminToken) return res.status(401).json({ error: 'missing admin auth' });
      const adminUser = await getUserByToken(adminToken);
      if (!adminUser) return res.status(401).json({ error: 'invalid admin token' });

      const session = await get('SELECT * FROM impersonation_sessions WHERE session_token = ? AND ended_at IS NULL', [impToken]);
      if (!session) return res.status(404).json({ error: 'impersonation session not found' });

      if (session.admin_user_id !== adminUser.id && !isSuperAdmin(adminUser)) {
        return res.status(403).json({ error: 'admin user not authorized for this impersonation session' });
      }

      const impersonatedUser = await get('SELECT * FROM users WHERE id = ?', [session.impersonated_user_id]);
      if (!impersonatedUser) return res.status(404).json({ error: 'impersonated user not found' });
      req.user = impersonatedUser;
      req.impersonated_by = adminUser;
      req.impersonation_session = session;
      return next();
    }

    if (!header) return res.status(401).json({ error: 'missing auth' });
    const token = String(header).replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ error: 'missing auth' });
    const user = await getUserByToken(token);
    if (!user) return res.status(401).json({ error: 'invalid token' });
    req.user = user;
    next();
  } catch (err) {
    console.error('[requireAuth] Error:', err.message);
    res.status(500).json({ error: 'server error' });
  }
}

/**
 * Legacy role-based middleware.
 * @deprecated Prefer requirePermission()
 */
export function requireRole(role) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'missing auth' });
    const roles = Array.isArray(role) ? role : [role];
    if (isSuperAdmin(req.user)) return next();
    if (roles.includes('admin') && await isOrgAdmin(req.user)) return next();
    if (roles.includes(req.user.role)) return next();
    if (req.user.role_id) {
      try {
        const r = await get('SELECT slug, organization_id FROM public.roles WHERE id = ?', [req.user.role_id]);
        if (r && roles.includes(r.slug) && (r.organization_id === req.user.organization_id || isSuperAdmin(req.user))) {
          return next();
        }
      } catch { /* ignore */ }
    }
    return res.status(403).json({ error: 'forbidden' });
  };
}

export function requirePermission(permission) {
  return permissionMiddleware(permission);
}

export {
  checkPermission as hasPermission,
  hasAnyPermission,
  isSuperAdmin,
  isOrgAdmin,
  requireAnyPermission,
  requireAllPermissions,
  requireSuperadmin,
  requireOrgAdmin,
  P
};
