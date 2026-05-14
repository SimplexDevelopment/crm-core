/**
 * @module core/emailSender
 * @description SMTP email transport with pluggable templates.
 * Supports per-organization SMTP config and fallback transport.
 * 
 * Usage:
 *   import { initEmailService, sendEmail, registerTemplates } from '@simplex/crm-core/core/emailSender';
 *   initEmailService({ host, port, user, pass, from });
 *   registerTemplates({ welcome: (data) => ({ subject: '...', html: '...' }) });
 *   await sendEmail({ to, template: 'welcome', data: { name: 'John' } });
 */

import nodemailer from 'nodemailer';

let _transporter = null;
let _defaultFrom = null;
let _templates = {};
let _orgTransporterFactory = null;

/**
 * Initialize the email service.
 * @param {Object} config
 * @param {string} config.host - SMTP host
 * @param {number} config.port - SMTP port
 * @param {string} config.user - SMTP username
 * @param {string} config.pass - SMTP password
 * @param {string} config.from - Default From address
 * @param {boolean} [config.secure] - Use TLS
 */
export async function initEmailService(config) {
  const { host, port, user, pass, from, secure } = config;
  _defaultFrom = from;

  if (!host) return;

  _transporter = nodemailer.createTransport({
    host, port,
    secure: secure ?? (port === 465),
    auth: user ? { user, pass } : undefined,
  });

  try {
    await _transporter.verify();
  } catch (err) {
    console.error('[EmailSender] SMTP verification failed:', err.message);
  }
}

/**
 * Register email templates.
 * @param {Object.<string, Function>} templates - Map of name → (data) => { subject, html, text? }
 */
export function registerTemplates(templates) {
  Object.assign(_templates, templates);
}

/**
 * Set factory for per-org SMTP transporters.
 * @param {Function} factory - async (orgId) => nodemailer.Transporter | null
 */
export function setOrgTransporterFactory(factory) {
  _orgTransporterFactory = factory;
}

/**
 * Send an email.
 * @param {Object} params
 * @param {string} params.to - Recipient(s)
 * @param {string} [params.from] - Override From address
 * @param {string} [params.subject] - Subject line (required if no template)
 * @param {string} [params.html] - HTML body (required if no template)
 * @param {string} [params.text] - Plain text body
 * @param {string} [params.template] - Template name (registered via registerTemplates)
 * @param {Object} [params.data] - Data passed to template function
 * @param {number} [params.organizationId] - Use org-specific SMTP if available
 * @returns {Promise<{ok: boolean, messageId?: string, error?: string}>}
 */
export async function sendEmail({ to, from, subject, html, text, template, data, organizationId }) {
  let finalSubject = subject;
  let finalHtml = html;
  let finalText = text;

  if (template && _templates[template]) {
    const rendered = _templates[template](data || {});
    finalSubject = rendered.subject || finalSubject;
    finalHtml = rendered.html || finalHtml;
    finalText = rendered.text || finalText;
  }

  if (!finalSubject || !finalHtml) {
    return { ok: false, error: 'subject and html are required (or use a template)' };
  }

  // Resolve transporter: org-specific → default
  let transporter = _transporter;
  if (organizationId && _orgTransporterFactory) {
    try {
      const orgTransporter = await _orgTransporterFactory(organizationId);
      if (orgTransporter) transporter = orgTransporter;
    } catch { /* fallback to default */ }
  }

  if (!transporter) {
    return { ok: false, error: 'No email transporter configured' };
  }

  try {
    const info = await transporter.sendMail({
      from: from || _defaultFrom,
      to,
      subject: finalSubject,
      html: finalHtml,
      text: finalText || finalHtml.replace(/<[^>]*>/g, ''),
    });
    return { ok: true, messageId: info.messageId };
  } catch (err) {
    console.error('[EmailSender] Send failed:', err.message);
    return { ok: false, error: err.message };
  }
}
