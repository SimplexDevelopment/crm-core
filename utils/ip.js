/**
 * @module utils/ip
 * @description Client IP extraction from Express requests.
 * Handles proxy chains (Cloudflare, nginx, etc.) and IPv4-mapped IPv6 addresses.
 */

/**
 * Extract the original client IP address from a request object.
 * @param {Object} req - Express request or request-like object
 * @returns {string|null} Single client IP address, or null if unavailable
 */
export function getClientIp(req) {
  if (!req) return null;

  const forwarded = req.headers?.['x-forwarded-for'];
  if (forwarded) {
    const firstIp = forwarded.split(',')[0].trim();
    if (firstIp) return stripIpv4Mapped(firstIp);
  }

  const realIp = req.headers?.['x-real-ip'];
  if (realIp) return stripIpv4Mapped(realIp.trim());

  const socketIp = req.socket?.remoteAddress || req.connection?.remoteAddress;
  if (socketIp) return stripIpv4Mapped(socketIp);

  return null;
}

function stripIpv4Mapped(ip) {
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip;
}
