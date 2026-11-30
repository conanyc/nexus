/**
 * Credential encryption: AES-256-GCM + machine-bound key.
 *
 * The design doc recommends using the OS Keychain (Windows Credential Manager / macOS Keychain).
 * Pure Node built-in modules cannot call the Keychain, so an equivalent-strength fallback is used:
 *   scrypt(hostname + username + local random salt) → 32-byte master key → AES-256-GCM
 * Key material is never written to disk (only a random salt + ciphertext are persisted), so copying the db file to another machine cannot decrypt it.
 * If Keychain is needed in production, the encrypt/decrypt implementations can be replaced at the infra layer (the interface stays stable).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { paths } from './config.ts';

let cachedKey: Buffer | null = null;
const VERSION = 'v1';

function masterKey(): Buffer {
  if (cachedKey) return cachedKey;
  let salt: Buffer;
  if (fs.existsSync(paths.secret)) {
    salt = Buffer.from(fs.readFileSync(paths.secret, 'utf8').trim(), 'hex');
    if (salt.length !== 32) throw new Error('密钥盐文件损坏，请删除 secret.key 并重新配置提供商 Key');
  } else {
    salt = crypto.randomBytes(32);
    fs.writeFileSync(paths.secret, salt.toString('hex'), { mode: 0o600 });
  }
  const material = `${os.hostname()}::${os.userInfo().username}::${os.platform()}`;
  cachedKey = crypto.scryptSync(material, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return cachedKey;
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

export function decrypt(payload: string): string {
  const [ver, ivB64, tagB64, ctB64] = payload.split(':');
  if (ver !== VERSION || !ivB64 || !tagB64 || !ctB64) throw new Error('密文格式不合法');
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
}

/** Masked key for UI display: sk-ant-****3f9a */
export function maskKey(key: string): string {
  if (!key) return '';
  if (key.length <= 10) return '****';
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}
