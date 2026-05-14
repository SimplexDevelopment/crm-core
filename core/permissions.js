/**
 * @module core/permissions
 * @description Configuration-driven permission engine with wildcard matching,
 * caching, and Express middleware factories.
 * 
 * Consumers register their own permission nodes and default roles via
 * configure(). The engine itself is domain-agnostic.
 * 
 * Usage:
 *   import { configure, P, requirePermission } from '@simplex/crm-core/core/permissions';
 *   configure({ nodes: { USERS_CREATE: 'users.create', ... }, defaultRoles: { ... } });
 */

import { get, all } from './db.js';

// ============================================================
// CONFIGURABLE STATE
// ============================================================

let _permissionNodes = {};
let _defaultRoles = {};
let _basePermissions = [];  // Permissions granted to every authenticated user

/**
 * Configure the permissions system.
 * 
 * @param {Object} config
 * @param {Object} config.nodes - Map of NODE_NAME → 'resource.action' strings
 * @param {Object} config.defaultRoles - Map of roleSlug → { name, slug, description, is_system, permissions[] }
 * @param {string[]} [config.basePermissions=[]] - Permissions every authenticated user receives
 */
export function configure({ nodes = {}, defaultRoles = {}, basePermissions = [] }) {
  _permissionNodes = { ...nodes };
  _defaultRoles = { ...defaultRoles };
  _basePermissions = [...basePermissions];
}

/**
 * Proxy object that returns permission node values by key.
 * Example: P.USERS_CREATE → 'users.create'
 */
export const P = new Proxy({}, {
  get(_, prop) {
    if (prop in _permissionNodes) return _permissionNodes[prop];
    return undefined;
  },
  ownKeys() {
    return Object.keys(_permissionNodes);
  },
  getOwnPropertyDescriptor(_, prop) {
    if (prop in _permissionNodes) {
      return { configurable: true, enumerable: true, value: _permissionNodes[prop] };
    }
  }
});

export function getPermissionNodes() { return { ..._permissionNodes }; }
export function getDefaultRoles() { return { ..._defaultRoles }; }

// ============================================================
// PERMISSION CACHE
// ============================================================

const rolePermissionCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;

function getCacheKey(roleId, userId, isSuperadmin, isSupport) {
  return { roleKey: `${roleId || 'null'}_${isSuperadmin}_${isSupport}`, userId };
}

function getFromCache(roleId, userId, isSuperadmin, isSupport) {
  const { roleKey, userId: uid } = getCacheKey(roleId, userId, isSuperadmin, isSupport);
  return rolePermissionCache.get(roleKey)?.get(uid) ?? null;
}

function setInCache(roleId, userId, isSuperadmin, isSupport, permissions) {
  const { roleKey, userId: uid } = getCacheKey(roleId, userId, isSuperadmin, isSupport);
  if (!rolePermissionCache.has(roleKey)) rolePermissionCache.set(roleKey, new Map());
  rolePermissionCache.get(roleKey).set(uid, { permissions, timestamp: Date.now() });
}

/**
 * Clear the permission cache.
 * @param {number|null} [roleId] - Clear only for a specific role, or all if null
 */
export function clearPermissionCache(roleId = null) {
  if (roleId) {
    for (const key of rolePermissionCache.keys()) {
      if (key.startsWith(`${roleId}_`)) rolePermissionCache.delete(key);
    }
  } else {
    rolePermissionCache.clear();
  }
}

// ============================================================
// PERMISSION MATCHING
// ============================================================

/**
 * Check if a granted permission covers a required one (supports wildcards).
 */
function permissionMatches(granted, required) {
  if (granted === '*') return true;
  if (granted === required) return true;
  if (granted.endsWith('.*')) {
    const prefix = granted.slice(0, -2);
    if (required.startsWith(prefix + '.')) return true;
    if (required === prefix) return true;
  }
  return false;
}

// ============================================================
// PERMISSION RESOLUTION
// ============================================================

/**
 * Get all permission nodes for a user based on their role(s).
 * Respects superadmin, subscription owner, support staff, and custom org roles.
 * 
 * @param {Object} user - User object (must have id, role, role_id, organization_id, is_superadmin, etc.)
 * @returns {Promise<string[]>}
 */
export async function getUserPermissions(user) {
  if (!user) return [];

  const cached = getFromCache(user.role_id, user.id, user.is_superadmin, user.is_support_staff);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) return cached.permissions;

  const permissions = new Set();

  // Superadmins get wildcard
  if (user.is_superadmin || user.role === 'superadmin') {
    const result = ['*'];
    setInCache(user.role_id, user.id, user.is_superadmin, user.is_support_staff, result);
    return result;
  }

  // Subscription owners get wildcard within their org
  if (user.is_subscription_owner) {
    const result = ['*'];
    setInCache(user.role_id, user.id, user.is_superadmin, user.is_support_staff, result);
    return result;
  }

  // Support staff
  if (user.is_support_staff || user.role === 'support') {
    try {
      const staff = await get('SELECT permissions FROM support_staff WHERE user_id = ? AND is_active = TRUE', [user.id]);
      if (staff?.permissions) {
        const perms = typeof staff.permissions === 'string' ? JSON.parse(staff.permissions) : staff.permissions;
        if (Array.isArray(perms)) {
          perms.forEach(p => permissions.add(p));
        } else if (typeof perms === 'object') {
          // Support boolean flag → node mapping is consumer-defined; add raw flags
          Object.entries(perms).forEach(([k, v]) => { if (v) permissions.add(k); });
        }
      }
      (_defaultRoles.support?.permissions || []).forEach(p => permissions.add(p));
    } catch { /* table may not exist */ }
  }

  // Custom role from roles table
  if (user.role_id) {
    try {
      const role = await get(
        'SELECT permissions, slug FROM public.roles WHERE id = ? AND (organization_id = ? OR organization_id IS NULL)',
        [user.role_id, user.organization_id]
      );
      if (role?.permissions) {
        const perms = typeof role.permissions === 'string' ? JSON.parse(role.permissions) : role.permissions;
        if (Array.isArray(perms)) perms.forEach(p => permissions.add(p));
      }
    } catch { /* ignore errors loading role */ }
  }

  // Fall back to default role definition
  if (user.role && _defaultRoles[user.role]) {
    (_defaultRoles[user.role].permissions || []).forEach(p => permissions.add(p));
  }

  // Base permissions for all authenticated users
  _basePermissions.forEach(p => permissions.add(p));

  const result = Array.from(permissions);
  setInCache(user.role_id, user.id, user.is_superadmin, user.is_support_staff, result);
  return result;
}

// ============================================================
// PERMISSION CHECK FUNCTIONS
// ============================================================

export async function hasPermission(user, permission) {
  if (!user || !permission) return false;
  const perms = await getUserPermissions(user);
  if (perms.includes('*')) return true;
  return perms.some(g => permissionMatches(g, permission));
}

export async function hasAnyPermission(user, permissions) {
  if (!user || !permissions?.length) return false;
  const userPerms = await getUserPermissions(user);
  if (userPerms.includes('*')) return true;
  return permissions.some(req => userPerms.some(g => permissionMatches(g, req)));
}

export async function hasAllPermissions(user, permissions) {
  if (!user || !permissions?.length) return false;
  const userPerms = await getUserPermissions(user);
  if (userPerms.includes('*')) return true;
  return permissions.every(req => userPerms.some(g => permissionMatches(g, req)));
}

// ============================================================
// ROLE HELPER FUNCTIONS
// ============================================================

export function isSuperAdmin(user) {
  return !!user?.is_superadmin || user?.role === 'superadmin';
}

export function isSupportStaff(user) {
  return !!user?.is_support_staff || user?.role === 'support';
}

export async function isOrgAdmin(user) {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  return hasAnyPermission(user, ['*', 'users.*', 'users.create', 'roles.*', 'org.*']);
}

// ============================================================
// EXPRESS MIDDLEWARE FACTORIES
// ============================================================

export function requirePermission(permission) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (await hasPermission(req.user, permission)) return next();
    return res.status(403).json({ error: 'Permission denied', required: permission });
  };
}

export function requireAnyPermission(permissions) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (await hasAnyPermission(req.user, permissions)) return next();
    return res.status(403).json({ error: 'Permission denied', required_any: permissions });
  };
}

export function requireAllPermissions(permissions) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (await hasAllPermissions(req.user, permissions)) return next();
    return res.status(403).json({ error: 'Permission denied', required_all: permissions });
  };
}

export async function requireSuperadmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (isSuperAdmin(req.user)) return next();
  return res.status(403).json({ error: 'Superadmin access required' });
}

export async function requireOrgAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (await isOrgAdmin(req.user)) return next();
  return res.status(403).json({ error: 'Organization admin access required' });
}
