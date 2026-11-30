import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scryptCallback);

const AES_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;
const SCRYPT_KEYLEN = 64;
const CIPHERTEXT_PREFIX = 'enc:v1:';

export class VaultDecryptionError extends Error {
  constructor(message = 'Failed to decrypt secret or authentication tag mismatch') {
    super(message);
    this.name = 'VaultDecryptionError';
  }
}

/**
 * Resolves a 32-byte AES-256 master key from FOXROUTER_MASTER_KEY or persists
 * a newly generated 0600-permissioned master.key file inside dataDir.
 */
export function loadOrCreateMasterKey(dataDir: string, envKey?: string): Buffer {
  const rawEnv = envKey ?? process.env.FOXROUTER_MASTER_KEY;
  if (rawEnv && rawEnv.trim().length > 0) {
    const trimmed = rawEnv.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    return createHash('sha256').update(trimmed, 'utf8').digest();
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyFilePath = path.join(dataDir, 'master.key');

  if (fs.existsSync(keyFilePath)) {
    const hex = fs.readFileSync(keyFilePath, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      return Buffer.from(hex, 'hex');
    }
    throw new Error(`Corrupted master.key file at ${keyFilePath}; expected 64 hex chars`);
  }

  const generated = randomBytes(KEY_LENGTH_BYTES);
  fs.writeFileSync(keyFilePath, `${generated.toString('hex')}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return generated;
}

/**
 * Encrypts sensitive credentials at rest using AES-256-GCM with a random 96-bit IV.
 * Output format: `enc:v1:<ivHex>:<authTagHex>:<ciphertextHex>`
 */
export function encryptSecret(plaintext: string, masterKey: Buffer): string {
  if (masterKey.length !== KEY_LENGTH_BYTES) {
    throw new Error(`Master key must be ${KEY_LENGTH_BYTES} bytes`);
  }
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(AES_ALGORITHM, masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${CIPHERTEXT_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a secret produced by encryptSecret and verifies its 128-bit GCM authTag.
 */
export function decryptSecret(payload: string, masterKey: Buffer): string {
  if (masterKey.length !== KEY_LENGTH_BYTES) {
    throw new Error(`Master key must be ${KEY_LENGTH_BYTES} bytes`);
  }
  if (!payload.startsWith(CIPHERTEXT_PREFIX)) {
    throw new VaultDecryptionError('Unsupported or unencrypted secret payload prefix');
  }

  const body = payload.slice(CIPHERTEXT_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    throw new VaultDecryptionError('Malformed encrypted secret envelope');
  }

  const [ivHex, tagHex, ciphertextHex] = parts;
  if (!ivHex || !tagHex || ciphertextHex === undefined) {
    throw new VaultDecryptionError('Incomplete encrypted secret segments');
  }

  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const ciphertext = Buffer.from(ciphertextHex, 'hex');

    if (iv.length !== IV_LENGTH_BYTES || authTag.length !== 16) {
      throw new VaultDecryptionError('Invalid IV or GCM tag byte length');
    }

    const decipher = createDecipheriv(AES_ALGORITHM, masterKey, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    if (err instanceof VaultDecryptionError) {
      throw err;
    }
    throw new VaultDecryptionError('Authentication tag verification failed (tampered or wrong key)');
  }
}

/**
 * Hashes an admin password using Node's native crypto.scrypt with a 16-byte random salt.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derivedKey = (await scryptAsync(password, salt, SCRYPT_KEYLEN)) as Buffer;
  return `scrypt:v1:${salt.toString('hex')}:${derivedKey.toString('hex')}`;
}

/**
 * Verifies a password against a scrypt hash using constant-time comparison.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 4 || parts[0] !== 'scrypt' || parts[1] !== 'v1') {
    return false;
  }

  const saltHex = parts[2];
  const keyHex = parts[3];
  if (!saltHex || !keyHex) {
    return false;
  }

  const salt = Buffer.from(saltHex, 'hex');
  const expectedKey = Buffer.from(keyHex, 'hex');
  const derivedKey = (await scryptAsync(password, salt, expectedKey.length)) as Buffer;

  if (derivedKey.length !== expectedKey.length) {
    return false;
  }
  return timingSafeEqual(derivedKey, expectedKey);
}

/**
 * Hashes session tokens with SHA-256 before storing in SQLite so leaked DB rows cannot replay sessions.
 */
export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateSecureToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
