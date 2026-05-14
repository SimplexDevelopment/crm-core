/**
 * @module core/notifications
 * @description Multi-channel notification orchestrator.
 * Routes notification events to email, SMS, and push channels.
 * 
 * Usage:
 *   import { registerNotifier, notify } from '@simplex/crm-core/core/notifications';
 *   registerNotifier('password_changed', async (data) => {
 *     await sendEmail({ to: data.email, template: 'password_changed', data });
 *     await sendSMS({ to: data.phone, template: 'password_changed', data });
 *   });
 *   await notify('password_changed', { email: '...', phone: '...' });
 */

const _notifiers = {};

/**
 * Register a notification handler for an event type.
 * @param {string} event - Event name (e.g., 'password_changed', 'account_created')
 * @param {Function} handler - async (data) => { email?: result, sms?: result, push?: result }
 */
export function registerNotifier(event, handler) {
  _notifiers[event] = handler;
}

/**
 * Register multiple notifiers at once.
 * @param {Object.<string, Function>} notifiers - Map of event → handler
 */
export function registerNotifiers(notifiers) {
  Object.assign(_notifiers, notifiers);
}

/**
 * Send a notification for a registered event.
 * @param {string} event - Event name
 * @param {Object} data - Data passed to the handler
 * @returns {Promise<{ok: boolean, results?: Object, error?: string}>}
 */
export async function notify(event, data) {
  const handler = _notifiers[event];
  if (!handler) {
    return { ok: false, error: `No notifier registered for event: ${event}` };
  }
  try {
    const results = await handler(data);
    return { ok: true, results };
  } catch (err) {
    console.error(`[Notifications] Error in ${event}:`, err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Get list of registered notification events.
 * @returns {string[]}
 */
export function getRegisteredEvents() {
  return Object.keys(_notifiers);
}
