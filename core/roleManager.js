/**
 * @module core/roleManager
 * @description Role management service with per-organization customization,
 * local + shared caching, and MFA enforcement checks.
 * 
 * Requires a roleStore adapter injected at init to decouple from any
 * specific config storage mechanism.
 */

import { clearPermissionCache } from './permissions.js';

const localCache = new Map();
let _roleStore = null;
let _sharedCache = null;
let _defaultRolesConfig = null;

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Initialize the Role Manager.
 * 
 * @param {Object} config
 * @param {Object} config.roleStore - Adapter with: getOrgRolesConfig(orgId), createOrgRoleConfig(...), updateOrgRoleConfig(...), deleteOrgRoleConfig(...), getDefaultRolesConfig(), ensureDefaultPermissions()
 * @param {Object} [config.sharedCache] - Optional shared cache with get(key)/set(key,val,ttl)/invalidate(key) (e.g., Redis-backed)
 * @param {Object} [config.defaultRolesConfig] - Override default roles config (otherwise loaded from roleStore)
 */
export async function initRoleManager({ roleStore, sharedCache = null, defaultRolesConfig = null } = {}) {
  if (!roleStore) throw new Error('roleStore adapter is required');
  _roleStore = roleStore;
  _sharedCache = sharedCache;
  _defaultRolesConfig = defaultRolesConfig || roleStore.getDefaultRolesConfig?.() || {};

  if (roleStore.ensureDefaultPermissions) {
    await roleStore.ensureDefaultPermissions();
  }
}

/**
 * Get roles for an organization. Creates from defaults if none exist.
 */
export async function getOrgRoles(orgId) {
  const key = String(orgId);

  const cached = localCache.get(key);
  if (cached && Date.now() - cached.timestamp < 30000) return deepClone(cached.roles);

  if (_sharedCache) {
    try {
      const shared = await _sharedCache.get(key);
      if (shared) {
        localCache.set(key, { roles: shared, timestamp: Date.now() });
        return deepClone(shared);
      }
    } catch { /* shared cache miss */ }
  }

  const roles = await _roleStore.getOrgRolesConfig(orgId);
  localCache.set(key, { roles, timestamp: Date.now() });
  return deepClone(roles);
}

export async function getOrgRole(orgId, roleSlug) {
  const orgRoles = await getOrgRoles(orgId);
  return orgRoles.roles?.[roleSlug] || null;
}

export function getSystemRoles() {
  return _defaultRolesConfig?.systemRoles || {};
}

export function getPermissionNodes() {
  return _defaultRolesConfig?.permissionNodes || {};
}

export async function createOrgRole(orgId, roleData, userId = null) {
  const result = await _roleStore.createOrgRoleConfig(orgId, roleData, userId);
  localCache.delete(String(orgId));
  return deepClone(result);
}

export async function updateOrgRole(orgId, roleSlug, roleData, userId = null) {
  const result = await _roleStore.updateOrgRoleConfig(orgId, roleSlug, roleData, userId);
  localCache.delete(String(orgId));
  clearPermissionCache();
  return deepClone(result);
}

export async function deleteOrgRole(orgId, roleSlug, userId = null) {
  await _roleStore.deleteOrgRoleConfig(orgId, roleSlug, userId);
  localCache.delete(String(orgId));
  return true;
}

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

export function roleHasPermission(role, requiredPermission) {
  if (!role?.permissions) return false;
  return role.permissions.some(g => permissionMatches(g, requiredPermission));
}

export async function getUserPermissions(orgId, roleSlug, isSuper = false, isSupport = false) {
  if (isSuper) return ['*'];
  if (isSupport) {
    const supportRole = getSystemRoles().support;
    return supportRole?.permissions || ['support.*'];
  }
  const role = await getOrgRole(orgId, roleSlug);
  return role?.permissions || [];
}

export async function invalidateOrgCache(orgId) {
  localCache.delete(String(orgId));
  if (_sharedCache) {
    try { await _sharedCache.invalidate(String(orgId)); } catch { /* ignore */ }
  }
}

export function shutdownRoleManager() {
  localCache.clear();
}

/**
 * Check if a role requires MFA.
 */
export async function doesRoleRequireMfa(roleSlug, orgId = null) {
  const systemRoles = _defaultRolesConfig?.systemRoles || {};
  if (systemRoles[roleSlug]) {
    return systemRoles[roleSlug].mfa_required !== false;
  }

  if (orgId != null) {
    try {
      const orgRoles = await getOrgRoles(orgId);
      const role = orgRoles?.roles?.[roleSlug];
      if (role) return role.mfa_required !== false;
    } catch { /* fallthrough */ }
  }

  const defaults = _defaultRolesConfig?.defaultOrgRoles || {};
  if (defaults[roleSlug]) return defaults[roleSlug].mfa_required !== false;

  return (_defaultRolesConfig?.settings?.mfa_required_by_default !== false);
}

export default {
  initRoleManager, getOrgRoles, getOrgRole, getSystemRoles, getPermissionNodes,
  createOrgRole, updateOrgRole, deleteOrgRole, roleHasPermission,
  getUserPermissions, invalidateOrgCache, shutdownRoleManager, doesRoleRequireMfa
};
