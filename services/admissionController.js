/**
 * @module services/admissionController
 * @description Fair-queuing admission controller for database access.
 *
 * Sits at the data-access boundary (wrapping db.query / db.connect) to
 * control how many concurrent database operations are in flight, both
 * globally and per tenant.
 *
 * Design:
 *  - Each tenant gets a flat concurrency budget (default 3 slots).
 *  - A global cap (default 50) bounds total in-flight operations.
 *  - When a request exceeds either limit it enters a per-tenant FIFO queue.
 *  - The next freed slot goes to whichever tenant's oldest waiter has been
 *    waiting the longest ("weighted fair queuing").
 *  - If a waiter exceeds the queue timeout (default 5 s) it receives an
 *    AdmissionTimeoutError (caller converts to HTTP 503).
 *  - Shadow mode (default) tracks everything but never blocks.
 *
 * This module exports a *factory* so each consuming app can create its own
 * instance with its own configuration:
 *
 *   import { createAdmissionController } from '@simplex/crm-core/services/admissionController';
 *   const ac = createAdmissionController({ maxGlobalSlots: 50, shadowMode: true });
 *
 * It also exports a default singleton configured from env vars for simple usage.
 */

// ---------------------------------------------------------------------------
// Custom error
// ---------------------------------------------------------------------------

export class AdmissionTimeoutError extends Error {
  constructor(message, tenantId) {
    super(message);
    this.name = 'AdmissionTimeoutError';
    this.tenantId = tenantId;
  }
}

// ---------------------------------------------------------------------------
// Controller class
// ---------------------------------------------------------------------------

export class FairAdmissionController {
  constructor(options = {}) {
    this.maxGlobalSlots  = options.maxGlobalSlots  ?? 50;
    this.maxTenantSlots  = options.maxTenantSlots  ?? 3;
    this.queueTimeoutMs  = options.queueTimeoutMs  ?? 5000;
    this.shadowMode      = options.shadowMode      ?? true;

    this.globalSlotsInUse = 0;
    this.tenantSlots      = new Map();
    this.tenantQueues     = new Map();

    this._metrics = {
      totalAdmissions   : 0,
      totalQueued       : 0,
      totalTimeouts     : 0,
      shadowWouldQueue  : 0,
      peakGlobalSlots   : 0,
      peakTenantSlots   : new Map(),
      waitTimesMs       : [],
    };
  }

  /**
   * Acquire an admission slot. Returns a release function the caller
   * MUST invoke in a `finally` block.
   *
   * @param {string|number|null} tenantId
   * @returns {Promise<Function>} release function
   */
  async acquire(tenantId = null) {
    const tid = tenantId ?? '__system__';
    const currentTenantSlots = this.tenantSlots.get(tid) || 0;
    const wouldQueue =
      this.globalSlotsInUse >= this.maxGlobalSlots ||
      currentTenantSlots   >= this.maxTenantSlots;

    if (this.shadowMode) {
      if (wouldQueue) this._metrics.shadowWouldQueue++;
      this._acquireSlot(tid);
      this._metrics.totalAdmissions++;
      return () => this._releaseSlot(tid);
    }

    if (!wouldQueue) {
      this._acquireSlot(tid);
      this._metrics.totalAdmissions++;
      return () => this._releaseSlot(tid);
    }

    this._metrics.totalQueued++;
    return this._enqueue(tid);
  }

  /** Return a snapshot of all metrics. */
  getStats() {
    const sorted = [...this._metrics.waitTimesMs].sort((a, b) => a - b);
    const len    = sorted.length;

    let queueDepth = 0;
    const perTenantQueue = {};
    for (const [tid, q] of this.tenantQueues) {
      perTenantQueue[tid] = q.length;
      queueDepth += q.length;
    }
    const perTenantSlots = {};
    for (const [tid, n] of this.tenantSlots) {
      perTenantSlots[tid] = n;
    }

    return {
      mode: this.shadowMode ? 'shadow' : 'enforcing',
      config: {
        maxGlobalSlots : this.maxGlobalSlots,
        maxTenantSlots : this.maxTenantSlots,
        queueTimeoutMs : this.queueTimeoutMs,
      },
      current: {
        globalSlotsInUse : this.globalSlotsInUse,
        queueDepth,
        tenantSlots      : perTenantSlots,
        tenantQueueDepths: perTenantQueue,
      },
      counters: {
        totalAdmissions : this._metrics.totalAdmissions,
        totalQueued     : this._metrics.totalQueued,
        totalTimeouts   : this._metrics.totalTimeouts,
        shadowWouldQueue: this._metrics.shadowWouldQueue,
      },
      waitTime: len > 0 ? {
        p50     : sorted[Math.floor(len * 0.50)] || 0,
        p95     : sorted[Math.floor(len * 0.95)] || 0,
        p99     : sorted[Math.floor(len * 0.99)] || 0,
        max     : sorted[len - 1] || 0,
        samples : len,
      } : { p50: 0, p95: 0, p99: 0, max: 0, samples: 0 },
      peaks: {
        globalSlots : this._metrics.peakGlobalSlots,
        tenantSlots : Object.fromEntries(this._metrics.peakTenantSlots),
      },
    };
  }

  // -- internals -----------------------------------------------------------

  _acquireSlot(tid) {
    this.globalSlotsInUse++;
    this.tenantSlots.set(tid, (this.tenantSlots.get(tid) || 0) + 1);
    if (this.globalSlotsInUse > this._metrics.peakGlobalSlots) {
      this._metrics.peakGlobalSlots = this.globalSlotsInUse;
    }
    const ts = this.tenantSlots.get(tid);
    const peak = this._metrics.peakTenantSlots.get(tid) || 0;
    if (ts > peak) this._metrics.peakTenantSlots.set(tid, ts);
  }

  _releaseSlot(tid) {
    this.globalSlotsInUse = Math.max(0, this.globalSlotsInUse - 1);
    const cur = this.tenantSlots.get(tid) || 0;
    if (cur <= 1) this.tenantSlots.delete(tid);
    else           this.tenantSlots.set(tid, cur - 1);
    this._processQueue();
  }

  _enqueue(tid) {
    return new Promise((resolve, reject) => {
      const waiter = { tid, enqueuedAt: Date.now(), resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const q = this.tenantQueues.get(tid);
        if (q) {
          const idx = q.indexOf(waiter);
          if (idx >= 0) q.splice(idx, 1);
          if (q.length === 0) this.tenantQueues.delete(tid);
        }
        this._metrics.totalTimeouts++;
        reject(new AdmissionTimeoutError(
          `Request queued for ${this.queueTimeoutMs}ms — server is busy, please retry`,
          tid
        ));
      }, this.queueTimeoutMs);

      if (!this.tenantQueues.has(tid)) this.tenantQueues.set(tid, []);
      this.tenantQueues.get(tid).push(waiter);
    });
  }

  _processQueue() {
    if (this.globalSlotsInUse >= this.maxGlobalSlots) return;

    let bestWaiter = null;
    let bestTenantId = null;

    for (const [tid, q] of this.tenantQueues) {
      if (q.length === 0) continue;
      const tSlots = this.tenantSlots.get(tid) || 0;
      if (tSlots >= this.maxTenantSlots) continue;
      const head = q[0];
      if (!bestWaiter || head.enqueuedAt < bestWaiter.enqueuedAt) {
        bestWaiter = head;
        bestTenantId = tid;
      }
    }

    if (!bestWaiter) return;

    const q = this.tenantQueues.get(bestTenantId);
    q.shift();
    if (q.length === 0) this.tenantQueues.delete(bestTenantId);

    clearTimeout(bestWaiter.timer);
    const waitMs = Date.now() - bestWaiter.enqueuedAt;
    this._recordWaitTime(waitMs);

    this._acquireSlot(bestTenantId);
    this._metrics.totalAdmissions++;
    bestWaiter.resolve(() => this._releaseSlot(bestTenantId));

    this._processQueue();
  }

  _recordWaitTime(ms) {
    this._metrics.waitTimesMs.push(ms);
    if (this._metrics.waitTimesMs.length > 2000) {
      this._metrics.waitTimesMs = this._metrics.waitTimesMs.slice(-1000);
    }
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a new admission controller instance.
 * @param {Object} options
 * @param {number} [options.maxGlobalSlots=50]
 * @param {number} [options.maxTenantSlots=3]
 * @param {number} [options.queueTimeoutMs=5000]
 * @param {boolean} [options.shadowMode=true]
 * @returns {FairAdmissionController}
 */
export function createAdmissionController(options = {}) {
  return new FairAdmissionController(options);
}

// ---------------------------------------------------------------------------
// Default singleton (env-configured, for apps that want zero setup)
// ---------------------------------------------------------------------------

const mode = (process.env.ADMISSION_CONTROL_MODE || 'shadow').toLowerCase();

const defaultController = new FairAdmissionController({
  maxGlobalSlots : parseInt(process.env.ADMISSION_MAX_GLOBAL, 10) || 50,
  maxTenantSlots : parseInt(process.env.ADMISSION_MAX_TENANT, 10) || 3,
  queueTimeoutMs : parseInt(process.env.ADMISSION_QUEUE_TIMEOUT, 10) || 5000,
  shadowMode     : mode !== 'enforce',
});

export default defaultController;
