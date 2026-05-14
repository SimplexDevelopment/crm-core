/**
 * @module middleware/quota
 * @description Storage and seat quota enforcement middleware.
 * Requires a quotaService adapter injected via configure().
 */

let _quotaService = null;

/**
 * @param {Object} config
 * @param {Object} config.quotaService - { checkUploadAllowed(orgId, bytes), checkSeatAvailable(orgId), getOrganizationQuotas(orgId), calculateStorageUsage(orgId), logStorageUsage(orgId, type, used, quota) }
 * @param {Object} [config.QuotaStatus] - Status enum with WARNING, CRITICAL, BLOCKED, etc.
 */
export function configureQuotaMiddleware({ quotaService, QuotaStatus: qs }) {
  _quotaService = quotaService;
  if (qs) _QuotaStatus = qs;
}

let _QuotaStatus = { WARNING: 'warning', CRITICAL: 'critical', BLOCKED: 'blocked' };

function svc() {
  if (!_quotaService) throw new Error('Quota middleware not configured. Call configureQuotaMiddleware() first.');
  return _quotaService;
}

export function checkStorageQuota(options = {}) {
  const { strict = false } = options;
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return next();
    try {
      let fileSizeBytes = 0;
      if (req.file) fileSizeBytes = req.file.size || req.file.buffer?.length || 0;
      else if (req.files && Array.isArray(req.files)) fileSizeBytes = req.files.reduce((s, f) => s + (f.size || f.buffer?.length || 0), 0);
      else if (req.headers['content-length']) fileSizeBytes = parseInt(req.headers['content-length']) || 0;

      const check = await svc().checkUploadAllowed(orgId, fileSizeBytes);
      res.setHeader('X-Storage-Used-GB', check.usage.usedGb);
      res.setHeader('X-Storage-Quota-GB', check.usage.quotaGb);
      res.setHeader('X-Storage-Percentage', check.usage.percentageUsed);
      res.setHeader('X-Storage-Status', check.usage.status);
      if (!check.allowed) {
        return res.status(507).json({ error: 'Storage quota exceeded', code: check.reason, message: check.message, storage: check.usage });
      }
      if (check.warning) {
        res.setHeader('X-Storage-Warning', check.warning);
        if (strict && check.usage.status === _QuotaStatus.CRITICAL) {
          return res.status(507).json({ error: 'Storage quota critical', code: 'STORAGE_QUOTA_CRITICAL', message: check.warning, storage: check.usage });
        }
      }
      req.storageUsage = check.usage;
      next();
    } catch (err) {
      console.error('[QuotaMiddleware] Storage check failed:', err);
      next();
    }
  };
}

export function checkSeatQuota() {
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return next();
    try {
      const check = await svc().checkSeatAvailable(orgId);
      res.setHeader('X-Seats-Used', check.usage.usedSeats);
      res.setHeader('X-Seats-Total', check.usage.totalSeats);
      res.setHeader('X-Seats-Available', check.usage.availableSeats);
      res.setHeader('X-Seats-Status', check.usage.status);
      if (!check.allowed) {
        return res.status(403).json({ error: 'Seat limit exceeded', code: check.reason, message: check.message, seats: check.usage });
      }
      if (check.warning) res.setHeader('X-Seats-Warning', check.warning);
      req.seatUsage = check.usage;
      next();
    } catch (err) {
      console.error('[QuotaMiddleware] Seat check failed:', err);
      next();
    }
  };
}

export function addQuotaHeaders() {
  return async function (req, res, next) {
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return next();
    try {
      const q = await svc().getOrganizationQuotas(orgId);
      res.setHeader('X-Storage-Used-GB', q.storage.usedGb);
      res.setHeader('X-Storage-Quota-GB', q.storage.quotaGb);
      res.setHeader('X-Seats-Used', q.seats.usedSeats);
      res.setHeader('X-Seats-Total', q.seats.totalSeats);
      res.setHeader('X-Quota-Status', q.overallStatus);
      req.quotas = q;
      next();
    } catch (err) {
      console.error('[QuotaMiddleware] Failed to get quotas:', err);
      next();
    }
  };
}

export function enforceStorageLimit() {
  return async function (req, res, next) {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
    const orgId = req.organizationId || req.user?.organization_id;
    if (!orgId) return next();
    try {
      const check = await svc().checkUploadAllowed(orgId, 0);
      if (check.usage.status === _QuotaStatus.BLOCKED) {
        return res.status(507).json({ error: 'Storage quota exceeded', code: 'STORAGE_BLOCKED', message: 'Storage quota exceeded. Delete unused files or upgrade.', storage: check.usage });
      }
      next();
    } catch (err) {
      console.error('[QuotaMiddleware] Enforce storage limit failed:', err);
      next();
    }
  };
}
