/**
 * @module core/sms
 * @description Provider-agnostic SMS sending with pluggable templates.
 * Supports Twilio and AWS SNS out of the box.
 * 
 * Usage:
 *   import { initSMSService, sendSMS, registerSmsTemplates } from '@simplex/crm-core/core/sms';
 *   initSMSService({ provider: 'twilio', accountSid: '...', authToken: '...', from: '+1...' });
 */

let _provider = null;
let _sendFn = null;
let _templates = {};

/**
 * Initialize the SMS service.
 * @param {Object} config
 * @param {string} config.provider - 'twilio' | 'aws-sns' | 'custom'
 * @param {string} [config.accountSid] - Twilio Account SID
 * @param {string} [config.authToken] - Twilio Auth Token
 * @param {string} [config.from] - Twilio From number
 * @param {string} [config.region] - AWS region (for SNS)
 * @param {Function} [config.sendFn] - Custom send function: async (to, body) => { ok, messageId? }
 */
export async function initSMSService(config) {
  _provider = config.provider;

  if (config.provider === 'twilio') {
    const twilio = await import('twilio');
    const client = twilio.default(config.accountSid, config.authToken);
    const fromNumber = config.from;
    _sendFn = async (to, body) => {
      const msg = await client.messages.create({ body, from: fromNumber, to });
      return { ok: true, messageId: msg.sid };
    };
  } else if (config.provider === 'aws-sns') {
    const { SNSClient, PublishCommand } = await import('@aws-sdk/client-sns');
    const sns = new SNSClient({ region: config.region || 'us-east-1' });
    _sendFn = async (to, body) => {
      const result = await sns.send(new PublishCommand({ PhoneNumber: to, Message: body }));
      return { ok: true, messageId: result.MessageId };
    };
  } else if (config.provider === 'custom' && config.sendFn) {
    _sendFn = config.sendFn;
  }
}

/**
 * Register SMS templates.
 * @param {Object.<string, Function>} templates - Map of name → (data) => string (message body)
 */
export function registerSmsTemplates(templates) {
  Object.assign(_templates, templates);
}

/**
 * Send an SMS.
 * @param {Object} params
 * @param {string} params.to - Phone number
 * @param {string} [params.body] - Message body (required if no template)
 * @param {string} [params.template] - Template name
 * @param {Object} [params.data] - Data passed to template function
 * @returns {Promise<{ok: boolean, messageId?: string, error?: string}>}
 */
export async function sendSMS({ to, body, template, data }) {
  let finalBody = body;
  if (template && _templates[template]) {
    finalBody = _templates[template](data || {});
  }
  if (!finalBody) return { ok: false, error: 'body is required (or use a template)' };
  if (!_sendFn) return { ok: false, error: 'SMS service not configured' };

  try {
    return await _sendFn(to, finalBody);
  } catch (err) {
    console.error('[SMS] Send failed:', err.message);
    return { ok: false, error: err.message };
  }
}
