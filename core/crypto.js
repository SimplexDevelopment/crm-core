/**
 * @module core/crypto
 * @description AES-256-GCM symmetric encryption utilities.
 * 
 * Provides authenticated encryption using AES-256-GCM with a platform master key.
 * The master key must be set via the MASTER_KEY environment variable.
 * 
 * Key formats accepted: base64 (recommended), base64url, hex, raw UTF-8 (32 bytes).
 */

import crypto from 'crypto';

let _masterKey = null;
let _keyResolved = false;

/**
 * Configure the master key programmatically (alternative to env var).
 * Call this before any encrypt/decrypt operations if not using MASTER_KEY env var.
 * @param {string} key - Master key in base64, hex, or raw format
 */
export function setMasterKey(key) {
  _masterKey = key;
  _keyResolved = false;
}

function getRawKey() {
  const source = _masterKey || process.env.MASTER_KEY || null;
  return source;
}

function tryDecodeBase64(str) {
  try {
    const buf = Buffer.from(str, 'base64');
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

function tryDecodeHex(str) {
  try {
    const buf = Buffer.from(str, 'hex');
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

let _resolvedBuffer = null;

function getKey() {
  if (_keyResolved && _resolvedBuffer) return _resolvedBuffer;

  const raw = getRawKey();
  if (!raw) return null;

  let buf = tryDecodeBase64(raw);

  if (!buf) {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    buf = tryDecodeBase64(normalized);
  }

  if (!buf) buf = tryDecodeHex(raw);

  if (!buf) {
    const rawBuf = Buffer.from(String(raw), 'utf8');
    if (rawBuf.length === 32) {
      buf = rawBuf;
    }
  }

  if (!buf) {
    throw new Error('MASTER_KEY is invalid or could not be decoded. Provide as base64 (recommended) or hex.');
  }
  if (buf.length !== 32) {
    throw new Error(`MASTER_KEY must be 32 bytes (256 bits); current key has ${buf.length} bytes.`);
  }

  _resolvedBuffer = buf;
  _keyResolved = true;
  return buf;
}

/**
 * Encrypt plaintext using AES-256-GCM.
 * @param {string} plaintext - UTF-8 string to encrypt
 * @returns {{ciphertext: string, iv: string, tag: string}} Base64-encoded components
 */
export function encrypt(plaintext) {
  const key = getKey();
  if (!key) throw new Error('MASTER_KEY missing');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  };
}

/**
 * Decrypt AES-256-GCM encrypted data.
 * @param {{ciphertext: string, iv: string, tag: string}} encrypted - Base64-encoded components
 * @returns {string} Decrypted UTF-8 string
 */
export function decrypt({ ciphertext, iv, tag }) {
  const key = getKey();
  if (!key) throw new Error('MASTER_KEY missing');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]);
  return pt.toString('utf8');
}

/**
 * Get the resolved master key as a Buffer.
 * @returns {Buffer|null}
 */
export function getMasterKeyBuffer() {
  return getKey();
}

/**
 * Validate that the master key is configured and decodable.
 * @returns {boolean}
 */
export function validateMasterKey() {
  try {
    getKey();
    return true;
  } catch {
    return false;
  }
}
