/**
 * OmniBots - Zero-Env Configuration & Cryptographic Security Engine
 * Auto-generates local secrets and AES-256-GCM keys on first boot in /data/config.json.
 * Zero required environment variables at deployment time.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Resolve /data directory at project root or custom DATA_DIR
const rootDir = path.resolve(__dirname, '..');
const hasExplicitDataDir = Boolean(process.env.DATA_DIR && String(process.env.DATA_DIR).trim());
const dataDir = hasExplicitDataDir ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data');
const configFilePath = path.join(dataDir, 'config.json');
const fallbackConfigPath = path.join(rootDir, 'shared', 'data', 'config.json');

// Ensure data directory exists
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

/**
 * Resolve a persistent state directory OUTSIDE the Git build folder (unless DATA_DIR is explicitly set)
 * so Hostinger/Git redeploys never wipe SESSION_SECRET or persistent sessions.
 */
function getPersistentStateDir() {
  const candidates = [];
  if (process.env.PERSISTENT_DATA_DIR && String(process.env.PERSISTENT_DATA_DIR).trim()) {
    candidates.push(path.resolve(process.env.PERSISTENT_DATA_DIR));
  }
  if (process.env.OMNIBOTS_STATE_DIR && String(process.env.OMNIBOTS_STATE_DIR).trim()) {
    candidates.push(path.resolve(process.env.OMNIBOTS_STATE_DIR));
  }
  if (hasExplicitDataDir) {
    candidates.push(dataDir);
  } else {
    try {
      const home = os.homedir();
      if (home && home !== '/' && home !== rootDir) {
        candidates.push(path.join(home, '.omnibots'));
      }
    } catch {}
    candidates.push(dataDir);
  }

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      return dir;
    } catch {}
  }
  return dataDir;
}

const persistentStateDir = getPersistentStateDir();
const persistentSecretsPath = path.join(persistentStateDir, 'secrets.json');

let cachedConfig = null;

/**
 * Initialize or load runtime config from /data/config.json and persistent state directory
 */
function loadOrCreateConfig() {
  if (cachedConfig) return cachedConfig;

  let loaded = {};
  if (fs.existsSync(configFilePath)) {
    try {
      loaded = JSON.parse(fs.readFileSync(configFilePath, 'utf8')) || {};
    } catch {
      loaded = {};
    }
  } else if (fs.existsSync(fallbackConfigPath)) {
    try {
      loaded = JSON.parse(fs.readFileSync(fallbackConfigPath, 'utf8')) || {};
    } catch {
      loaded = {};
    }
  }

  // Load persistent secrets stored outside the Git build directory if config.json was wiped
  let extSecrets = {};
  if (fs.existsSync(persistentSecretsPath)) {
    try {
      extSecrets = JSON.parse(fs.readFileSync(persistentSecretsPath, 'utf8')) || {};
    } catch {
      extSecrets = {};
    }
  }

  let needsSave = false;
  let needsExtSave = false;

  // Environment variables always take precedence for reproducible deployments
  if (process.env.SESSION_SECRET && String(process.env.SESSION_SECRET).trim()) {
    loaded.SESSION_SECRET = String(process.env.SESSION_SECRET).trim();
  } else if (!loaded.SESSION_SECRET && extSecrets.SESSION_SECRET) {
    loaded.SESSION_SECRET = extSecrets.SESSION_SECRET;
    needsSave = true;
  }

  if (process.env.ENCRYPTION_KEY && String(process.env.ENCRYPTION_KEY).trim()) {
    loaded.ENCRYPTION_KEY = String(process.env.ENCRYPTION_KEY).trim();
  } else if (!loaded.ENCRYPTION_KEY && extSecrets.ENCRYPTION_KEY) {
    loaded.ENCRYPTION_KEY = extSecrets.ENCRYPTION_KEY;
    needsSave = true;
  }

  // Generate cryptographic keys once if truly absent everywhere
  if (!loaded.SESSION_SECRET) {
    loaded.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
    needsSave = true;
    needsExtSave = true;
  } else if (extSecrets.SESSION_SECRET !== loaded.SESSION_SECRET && !process.env.SESSION_SECRET) {
    needsExtSave = true;
  }

  if (!loaded.ENCRYPTION_KEY) {
    loaded.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    needsSave = true;
    needsExtSave = true;
  } else if (extSecrets.ENCRYPTION_KEY !== loaded.ENCRYPTION_KEY && !process.env.ENCRYPTION_KEY) {
    needsExtSave = true;
  }

  if (!loaded.PORT) {
    loaded.PORT = parseInt(process.env.PORT, 10) || 3000;
  }
  if (!loaded.APP_NAME) {
    loaded.APP_NAME = 'OmniBots';
    needsSave = true;
  }

  if (needsSave || !fs.existsSync(configFilePath)) {
    try {
      fs.writeFileSync(configFilePath, JSON.stringify(loaded, null, 2), 'utf8');
      // Keep a redundant backup copy
      fs.writeFileSync(path.join(dataDir, 'config.backup.json'), JSON.stringify(loaded, null, 2), 'utf8');
    } catch (err) {
      console.error('[CONFIG] Warning: Could not persist /data/config.json:', err.message);
    }
  }

  if (needsExtSave || (!hasExplicitDataDir && !fs.existsSync(persistentSecretsPath))) {
    try {
      const secretsPayload = {
        SESSION_SECRET: loaded.SESSION_SECRET,
        ENCRYPTION_KEY: loaded.ENCRYPTION_KEY
      };
      const tmpPath = `${persistentSecretsPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(secretsPayload, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, persistentSecretsPath);
    } catch (err) {
      console.error('[CONFIG] Warning: Could not persist external secrets.json:', err.message);
    }
  }

  cachedConfig = loaded;
  return loaded;
}

const config = loadOrCreateConfig();

/**
 * Encrypt sensitive bot tokens with AES-256-GCM
 */
function encrypt(text) {
  if (!text) return null;
  const iv = crypto.randomBytes(12);
  const key = Buffer.from(config.ENCRYPTION_KEY, 'hex');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag();

  return `enc_v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted}`;
}

/**
 * Decrypt AES-256-GCM encrypted tokens
 */
function decrypt(encryptedInput) {
  if (!encryptedInput) return null;
  try {
    let ivHex, tagHex, dataHex;

    if (typeof encryptedInput === 'string' && encryptedInput.startsWith('enc_v1:')) {
      const parts = encryptedInput.split(':');
      if (parts.length !== 4) return null;
      ivHex = parts[1];
      tagHex = parts[2];
      dataHex = parts[3];
    } else if (typeof encryptedInput === 'object' && encryptedInput.iv && encryptedInput.tag && encryptedInput.data) {
      ivHex = encryptedInput.iv;
      tagHex = encryptedInput.tag;
      dataHex = encryptedInput.data;
    } else {
      return null;
    }

    const key = Buffer.from(config.ENCRYPTION_KEY, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));

    let decrypted = decipher.update(dataHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.error('[CRYPTO] Failed to decrypt token:', err.message);
    return null;
  }
}

/**
 * Update config in /data/config.json
 */
function updateConfig(partial) {
  cachedConfig = { ...cachedConfig, ...partial };
  try {
    fs.writeFileSync(configFilePath, JSON.stringify(cachedConfig, null, 2), 'utf8');
  } catch (err) {
    console.error('[CONFIG] Error updating /data/config.json:', err.message);
  }
  return cachedConfig;
}

/**
 * Resolve one-time Premium checkout configuration
 */
const DEFAULT_PREMIUM_BUY_URL = 'https://topmate.io/your-link';

function getPremiumBuyUrl() {
  const raw = String(process.env.PREMIUM_BUY_URL || (cachedConfig && cachedConfig.PREMIUM_BUY_URL) || DEFAULT_PREMIUM_BUY_URL).trim();
  return /^https?:\/\/\S+$/i.test(raw) ? raw : DEFAULT_PREMIUM_BUY_URL;
}

function getPremiumPriceInr() {
  const raw = String(process.env.PREMIUM_PRICE_INR || (cachedConfig && cachedConfig.PREMIUM_PRICE_INR) || '99').trim().replace(/[^0-9.]/g, '');
  return raw || '99';
}

function getPremiumPriceUsd() {
  const raw = String(process.env.PREMIUM_PRICE_USD || (cachedConfig && cachedConfig.PREMIUM_PRICE_USD) || '1').trim().replace(/[^0-9.]/g, '');
  return raw || '1';
}

function getPremiumConfig() {
  return {
    purchaseModel: 'ONE_TIME_PURCHASE',
    buyUrl: getPremiumBuyUrl(),
    priceInr: getPremiumPriceInr(),
    priceUsd: getPremiumPriceUsd(),
    isActive: String(process.env.OMNIBOTS_PREMIUM || '').toLowerCase() === 'true'
  };
}

module.exports = {
  config,
  SESSION_SECRET: config.SESSION_SECRET,
  ENCRYPTION_KEY: config.ENCRYPTION_KEY,
  DEFAULT_PREMIUM_BUY_URL,
  getPremiumBuyUrl,
  getPremiumPriceInr,
  getPremiumPriceUsd,
  getPremiumConfig,
  dataDir,
  getPersistentStateDir,
  encrypt,
  decrypt,
  updateConfig
};
