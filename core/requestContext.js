/**
 * @module core/requestContext
 * @description AsyncLocalStorage-based request context for threading tenant
 * identity into the data-access layer without explicit parameter passing.
 *
 * Usage in consuming app:
 *   import { runWithContext } from '@simplex/crm-core/core/requestContext';
 *   app.use((req, res, next) => runWithContext({ req }, () => next()));
 *
 * The DB admission controller reads getCurrentTenantId() automatically.
 * Non-HTTP callers (cron jobs, migrations) have no context and fall into
 * the "__system__" tenant bucket.
 */

import { AsyncLocalStorage } from 'async_hooks';

const asyncLocalStorage = new AsyncLocalStorage();

/**
 * Run a function inside a request context.
 * @param {Object} context — must include `{ req }` at minimum
 * @param {Function} fn — typically Express `next()`
 */
export function runWithContext(context, fn) {
  return asyncLocalStorage.run(context, fn);
}

/**
 * Retrieve the current request context (or empty object).
 */
export function getRequestContext() {
  return asyncLocalStorage.getStore() || {};
}

/**
 * Return the current tenant's organization ID, or null for system callers.
 */
export function getCurrentTenantId() {
  const ctx = getRequestContext();
  if (!ctx.req) return null;
  return ctx.req.organizationId || ctx.req.user?.organization_id || null;
}
