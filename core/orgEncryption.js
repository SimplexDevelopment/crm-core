/**
 * @module core/orgEncryption
 * @description Per-organization envelope encryption using AES-256-GCM.
 * Each tenant has its own key, encrypted with the platform master key.
 * 
 * Key hierarchy:
 *   Platform Master Key → encrypts Organization Keys → encrypt Organization Data
 * 
 * Organization key columns on the `organizations` table:
 *   encryption_key_ciphertext, encryption_key_iv, encryption_key_tag,
 *   encryption_key_version, encryption_key_created_at, encryption_key_rotated_at
 * 
 * Historical keys stored in `organization_encryption_key_history`.
 */

import crypto from 'crypto';
import { get, run, all, withTransaction } from './db.js';
import { encrypt as masterEncrypt, decrypt as masterDecrypt } from './crypto.js';

const KEY_LENGTH = 32;
const IV_LENGTH = 12;

// In-memory cache for decrypted org keys (never persisted)
const orgKeyCache = new Map();
const ORG_KEY_CACHE_TTL = 5 * 60 * 1000;

// ============================================================
// KEY MANAGEMENT
// ============================================================

function generateOrgKey() {
  return crypto.randomBytes(KEY_LENGTH);
}

export function generateOrgKeyBase64() {
  return generateOrgKey().toString('base64');
}

export async function createOrganizationKey(organizationId, createdByUserId = null) {
  const orgKey = generateOrgKey();
  const encryptedKey = masterEncrypt(orgKey.toString('base64'));

  await withTransaction(async ({ run: txRun, get: txGet }) => {
    const existing = await txGet('SELECT encryption_key_version FROM organizations WHERE id = $1', [organizationId]);

    if (existing?.encryption_key_version) {
      const org = await txGet(
        `SELECT encryption_key_ciphertext, encryption_key_iv, encryption_key_tag, encryption_key_version
         FROM organizations WHERE id = $1`, [organizationId]
      );
      if (org?.encryption_key_ciphertext) {
        await txRun(
          `INSERT INTO organization_encryption_key_history
           (organization_id, key_version, key_ciphertext, key_iv, key_tag, rotated_by_user_id, retired_at, reason)
           VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP, $7)`,
          [organizationId, org.encryption_key_version, org.encryption_key_ciphertext,
           org.encryption_key_iv, org.encryption_key_tag, createdByUserId, 'key_rotation']
        );
      }
    }

    const newVersion = (existing?.encryption_key_version || 0) + 1;
    await txRun(
      `UPDATE organizations SET
        encryption_key_ciphertext = $1, encryption_key_iv = $2, encryption_key_tag = $3,
        encryption_key_version = $4,
        encryption_key_created_at = COALESCE(encryption_key_created_at, CURRENT_TIMESTAMP),
        encryption_key_rotated_at = CURRENT_TIMESTAMP
       WHERE id = $5`,
      [encryptedKey.ciphertext, encryptedKey.iv, encryptedKey.tag, newVersion, organizationId]
    );
  });

  orgKeyCache.delete(organizationId);
  return true;
}

export async function getOrganizationKey(organizationId) {
  const cached = orgKeyCache.get(organizationId);
  if (cached && Date.now() - cached.timestamp < ORG_KEY_CACHE_TTL) return cached.key;

  const org = await get(
    `SELECT encryption_key_ciphertext, encryption_key_iv, encryption_key_tag, encryption_key_version
     FROM organizations WHERE id = $1`, [organizationId]
  );

  if (!org?.encryption_key_ciphertext) {
    await createOrganizationKey(organizationId);
    return getOrganizationKey(organizationId);
  }

  const decryptedBase64 = masterDecrypt({
    ciphertext: org.encryption_key_ciphertext,
    iv: org.encryption_key_iv,
    tag: org.encryption_key_tag
  });
  const key = Buffer.from(decryptedBase64, 'base64');

  orgKeyCache.set(organizationId, { key, version: org.encryption_key_version, timestamp: Date.now() });
  return key;
}

export async function getOrganizationKeyVersion(organizationId, version) {
  const org = await get('SELECT encryption_key_version FROM organizations WHERE id = $1', [organizationId]);
  if (org?.encryption_key_version === version) return getOrganizationKey(organizationId);

  const history = await get(
    `SELECT key_ciphertext, key_iv, key_tag
     FROM organization_encryption_key_history
     WHERE organization_id = $1 AND key_version = $2`, [organizationId, version]
  );
  if (!history) throw new Error(`Key version ${version} not found for organization ${organizationId}`);

  return Buffer.from(masterDecrypt({
    ciphertext: history.key_ciphertext, iv: history.key_iv, tag: history.key_tag
  }), 'base64');
}

export async function rotateOrganizationKey(organizationId, rotatedByUserId) {
  return createOrganizationKey(organizationId, rotatedByUserId);
}

export function clearOrgKeyCache(organizationId = null) {
  if (organizationId) orgKeyCache.delete(organizationId);
  else orgKeyCache.clear();
}

// ============================================================
// DATA ENCRYPTION / DECRYPTION
// ============================================================

export async function encryptWithOrgKey(plaintext, organizationId) {
  const orgKey = await getOrganizationKey(organizationId);
  const cached = orgKeyCache.get(organizationId);
  const keyVersion = cached?.version || 1;
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', orgKey, iv);
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    keyVersion
  };
}

export async function decryptWithOrgKey(encrypted, organizationId) {
  const { ciphertext, iv, tag, keyVersion } = encrypted;
  const orgKey = keyVersion
    ? await getOrganizationKeyVersion(organizationId, keyVersion)
    : await getOrganizationKey(organizationId);
  const decipher = crypto.createDecipheriv('aes-256-gcm', orgKey, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

export async function encryptBinaryWithOrgKey(data, organizationId) {
  const orgKey = await getOrganizationKey(organizationId);
  const cached = orgKeyCache.get(organizationId);
  const keyVersion = cached?.version || 1;
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', orgKey, iv);
  const encryptedData = Buffer.concat([cipher.update(data), cipher.final()]);
  return { encryptedData, iv, tag: cipher.getAuthTag(), keyVersion };
}

export async function decryptBinaryWithOrgKey(encryptedData, iv, tag, organizationId, keyVersion = null) {
  const orgKey = keyVersion
    ? await getOrganizationKeyVersion(organizationId, keyVersion)
    : await getOrganizationKey(organizationId);
  const decipher = crypto.createDecipheriv('aes-256-gcm', orgKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encryptedData), decipher.final()]);
}

// ============================================================
// FIELD-LEVEL HELPERS
// ============================================================

export async function encryptField(value, organizationId) {
  if (!value) return null;
  return JSON.stringify(await encryptWithOrgKey(value, organizationId));
}

export async function decryptField(encryptedJson, organizationId) {
  if (!encryptedJson) return null;
  try {
    return await decryptWithOrgKey(JSON.parse(encryptedJson), organizationId);
  } catch {
    return encryptedJson; // legacy unencrypted data
  }
}

export async function encryptFields(fields, organizationId, fieldsToEncrypt) {
  const result = { ...fields };
  for (const name of fieldsToEncrypt) {
    if (fields[name] != null) result[name] = await encryptField(fields[name], organizationId);
  }
  return result;
}

export async function decryptFields(record, organizationId, fieldsToDecrypt) {
  if (!record) return record;
  const result = { ...record };
  for (const name of fieldsToDecrypt) {
    if (record[name]) result[name] = await decryptField(record[name], organizationId);
  }
  return result;
}

// ============================================================
// KEY HEALTH & AUDIT
// ============================================================

export async function checkKeyHealth(organizationId) {
  const org = await get(
    `SELECT encryption_key_version, encryption_key_created_at, encryption_key_rotated_at
     FROM organizations WHERE id = $1`, [organizationId]
  );
  if (!org?.encryption_key_version) {
    return { status: 'missing', hasKey: false, message: 'Organization does not have an encryption key' };
  }
  const days = (Date.now() - new Date(org.encryption_key_rotated_at).getTime()) / 86400000;
  const needsRotation = days > 90;
  return {
    status: needsRotation ? 'rotation_recommended' : 'healthy',
    hasKey: true,
    version: org.encryption_key_version,
    createdAt: org.encryption_key_created_at,
    rotatedAt: org.encryption_key_rotated_at,
    daysSinceRotation: Math.floor(days),
    message: needsRotation
      ? `Key has not been rotated in ${Math.floor(days)} days. Consider rotation.`
      : 'Encryption key is healthy'
  };
}

export async function getKeyRotationHistory(organizationId) {
  return all(
    `SELECT key_version, created_at, retired_at, reason, u.email as rotated_by_email
     FROM organization_encryption_key_history h
     LEFT JOIN users u ON h.rotated_by_user_id = u.id
     WHERE h.organization_id = $1 ORDER BY key_version DESC`, [organizationId]
  );
}

export default {
  generateOrgKeyBase64, createOrganizationKey, getOrganizationKey, getOrganizationKeyVersion,
  rotateOrganizationKey, clearOrgKeyCache, encryptWithOrgKey, decryptWithOrgKey,
  encryptBinaryWithOrgKey, decryptBinaryWithOrgKey, encryptField, decryptField,
  encryptFields, decryptFields, checkKeyHealth, getKeyRotationHistory
};
