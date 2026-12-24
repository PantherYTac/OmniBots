/**
 * OmniBots First-Time Setup State & Persistence Engine (/shared/setupState.js)
 * Tracks explicit database choice & initialization in persistent db-config.json
 * (outside the Git build directory in production), builds/masks DB URLs,
 * and handles automatic ENV-based provisioning for Docker/PaaS deployments.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { encrypt, decrypt, updateConfig } = require('./config');

const rootDir = path.resolve(__dirname, '..');

/**
 * Resolve persistent data directory strictly OUTSIDE the Git build directory on hosted deployments.
 * Priority:
 *  1. process.env.PERSISTENT_DATA_DIR
 *  2. process.env.DATA_DIR
 *  3. process.env.OMNIBOTS_STATE_DIR
 *  4. In production / Hostinger: ../persistent-data -> ~/.omnibots -> ./data
 *  5. Local dev fallback: ./data
 */
function getPersistentDataDir() {
  const candidates = [];

  if (process.env.PERSISTENT_DATA_DIR && String(process.env.PERSISTENT_DATA_DIR).trim()) {
    candidates.push(path.resolve(String(process.env.PERSISTENT_DATA_DIR).trim()));
  } else if (process.env.DATA_DIR && String(process.env.DATA_DIR).trim()) {
    candidates.push(path.resolve(String(process.env.DATA_DIR).trim()));
  } else if (process.env.OMNIBOTS_STATE_DIR && String(process.env.OMNIBOTS_STATE_DIR).trim()) {
    candidates.push(path.resolve(String(process.env.OMNIBOTS_STATE_DIR).trim()));
  } else {
    const isHosted =
      process.env.NODE_ENV === 'production' ||
      Boolean(process.env.HOME && process.env.HOME.includes('/home/u')) ||
      rootDir.includes('/domains/');

    if (isHosted) {
      candidates.push(path.resolve(rootDir, '..', 'persistent-data'));
      try {
        const home = os.homedir();
        if (home && home !== '/' && home !== rootDir) {
          candidates.push(path.join(home, '.omnibots'));
        }
      } catch {}
    }
    candidates.push(path.join(rootDir, 'data'));
  }

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      return dir;
    } catch {}
  }

  const fallback = path.join(rootDir, 'data');
  try {
    if (!fs.existsSync(fallback)) fs.mkdirSync(fallback, { recursive: true });
  } catch {}
  return fallback;
}

function getSetupDataDir() {
  return getPersistentDataDir();
}

function getDbConfigFilePath() {
  return path.join(getPersistentDataDir(), 'db-config.json');
}

function getLegacySetupFilePath() {
  return path.join(getPersistentDataDir(), 'setup.json');
}

function getSetupFilePath() {
  return getDbConfigFilePath();
}

function getDefaultSqlitePath() {
  return path.join(getPersistentDataDir(), 'omnibots.db');
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readSetupFile() {
  const primary = readJsonSafe(getDbConfigFilePath());
  if (primary) return primary;

  const legacy = readJsonSafe(getLegacySetupFilePath());
  if (legacy) return legacy;

  // Backward compatibility if an older install stored setup.json inside repo ./data
  const repoLegacy = path.join(rootDir, 'data', 'setup.json');
  if (repoLegacy !== getLegacySetupFilePath() && !process.env.PERSISTENT_DATA_DIR && !process.env.DATA_DIR) {
    return readJsonSafe(repoLegacy);
  }
  return null;
}

function writeSetupFile(payload) {
  const filePath = getDbConfigFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return payload;
}

function normalizeSslFlag(val) {
  return val === true || val === 'true' || val === '1' || val === 1;
}

/**
 * Append or preserve ssl=true query flag on external SQL URIs
 */
function applySslToUrl(urlStr, sslEnabled) {
  if (!urlStr || urlStr.startsWith('sqlite:') || !sslEnabled) return urlStr;
  if (/[?&](ssl|sslmode)=/i.test(urlStr)) return urlStr;
  const sep = urlStr.includes('?') ? '&' : '?';
  return `${urlStr}${sep}ssl=true`;
}

/**
 * Construct a normalized database URL from wizard fields
 */
function buildDatabaseUrl(opts = {}) {
  const driver = (opts.driver || 'sqlite').toLowerCase();
  const sslEnabled = normalizeSslFlag(opts.ssl ?? opts.dbSsl);

  if (driver === 'sqlite' || driver === 'local') {
    const sqliteFile = opts.sqlitePath || getDefaultSqlitePath();
    return `sqlite:${sqliteFile}`;
  }

  const mode = opts.connectionMode === 'fields' ? 'fields' : 'uri';
  if (mode === 'uri') {
    const rawUri = String(opts.connectionUri || '').trim();
    return applySslToUrl(rawUri, sslEnabled);
  }

  const host = String(opts.host || '127.0.0.1').trim();
  const defaultPort = driver === 'mysql' ? '3306' : '5432';
  const port = String(opts.port || defaultPort).trim();
  const database = String(opts.database || 'omnibots').trim();
  const user = encodeURIComponent(String(opts.user || '').trim());
  const password = encodeURIComponent(String(opts.password || ''));
  const scheme = driver === 'mysql' ? 'mysql' : 'postgresql';
  const auth = password ? `${user}:${password}` : user;
  const base = `${scheme}://${auth}@${host}:${port}/${encodeURIComponent(database)}`;
  return applySslToUrl(base, sslEnabled);
}

/**
 * Extract SSL preference from a DB URI and return a clean URI without custom ssl= query param for mysql2
 */
function parseSslFromUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return { url: urlStr || '', ssl: null };
  const match = urlStr.match(/[?&](?:ssl|sslmode)=([^&]+)/i);
  let ssl = null;
  if (match) {
    const val = String(match[1]).toLowerCase();
    ssl = val === 'true' || val === '1' || val === 'require' || val === 'required' || val === 'verify-ca' || val === 'verify-full';
  }
  const cleanUrl = urlStr
    .replace(/([?&])ssl=[^&]*&?/i, '$1')
    .replace(/([?&])sslmode=[^&]*&?/i, '$1')
    .replace(/[?&]$/, '');
  return { url: cleanUrl, ssl };
}

/**
 * Mask password inside a DB URI for safe UI display
 */
function maskDatabaseUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  if (urlStr.startsWith('sqlite:')) return urlStr;
  return urlStr.replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:••••••••@');
}

/**
 * Resolve configured DATABASE_URL (ENV takes priority over db-config.json)
 */
function getConfiguredDatabaseUrl() {
  const envUrl = (process.env.DATABASE_URL || '').trim();
  if (envUrl) return envUrl;
  const setup = readSetupFile();
  if (setup?.database?.urlEncrypted) {
    const decrypted = decrypt(setup.database.urlEncrypted);
    if (decrypted) return decrypted;
  }
  if (setup?.database?.driver === 'sqlite') {
    return `sqlite:${setup.database.sqlitePath || getDefaultSqlitePath()}`;
  }
  return '';
}

function getConfiguredDatabaseSsl() {
  const setup = readSetupFile();
  if (setup?.database?.ssl === true) return true;
  if (setup?.database?.ssl === false) return false;
  return null;
}

function hasEnvAdminOverride() {
  const envUser = (process.env.ADMIN_USERNAME || '').trim();
  const envPass = process.env.ADMIN_PASSWORD;
  const envHash = (process.env.ADMIN_PASSWORD_HASH || '').trim();
  if (!envUser) return false;
  if (envHash) return true;
  if (envPass && envPass !== 'change_this_master_password_immediately') return true;
  return false;
}

function isSetupCompletedSync() {
  const setup = readSetupFile();
  if (setup && setup.setupCompleted === true) return true;
  if (hasEnvAdminOverride()) return true;
  return false;
}

function getPanelName() {
  const setup = readSetupFile();
  if (setup && setup.panelName && String(setup.panelName).trim()) {
    return String(setup.panelName).trim();
  }
  const { config } = require('./config');
  return config.APP_NAME || 'OmniBots';
}

function getPublicSetupMeta() {
  const setup = readSetupFile();
  const envUrl = (process.env.DATABASE_URL || '').trim();
  let dbUrlDisplay = envUrl || '';
  if (!dbUrlDisplay && setup?.database?.urlEncrypted) {
    dbUrlDisplay = decrypt(setup.database.urlEncrypted) || '';
  }
  return {
    setupCompleted: isSetupCompletedSync(),
    panelName: getPanelName(),
    createdBy: setup?.createdBy || null,
    completedAt: setup?.completedAt || null,
    configFilePath: getDbConfigFilePath(),
    persistentDataDir: getPersistentDataDir(),
    database: {
      driver: setup?.database?.driver || (envUrl ? 'external' : 'sqlite'),
      sqlitePath: setup?.database?.sqlitePath || getDefaultSqlitePath(),
      ssl: Boolean(setup?.database?.ssl),
      maskedUrl: maskDatabaseUrl(dbUrlDisplay || `sqlite:${getDefaultSqlitePath()}`)
    }
  };
}

/**
 * Persist completed setup configuration to persistent db-config.json (and optionally .env if writable)
 */
function markSetupCompleted({ username, panelName = 'OmniBots', databaseUrl = '', driver = 'sqlite', sqlitePath = '', ssl = false }) {
  const cleanPanel = (panelName || 'OmniBots').trim() || 'OmniBots';
  const cleanDriver = (driver || 'sqlite').toLowerCase();
  const resolvedSqlitePath = cleanDriver === 'sqlite' ? (sqlitePath || getDefaultSqlitePath()) : null;
  const sslBool = cleanDriver === 'sqlite' ? false : normalizeSslFlag(ssl);
  const effectiveUrl = cleanDriver === 'sqlite'
    ? `sqlite:${resolvedSqlitePath}`
    : applySslToUrl(databaseUrl, sslBool);

  const doc = {
    setupCompleted: true,
    panelName: cleanPanel,
    createdBy: (username || 'admin').trim().toLowerCase(),
    completedAt: new Date().toISOString(),
    database: {
      driver: cleanDriver,
      sqlitePath: resolvedSqlitePath,
      ssl: sslBool,
      urlEncrypted: effectiveUrl ? encrypt(effectiveUrl) : null
    }
  };

  writeSetupFile(doc);
  updateConfig({ APP_NAME: cleanPanel });

  // Update process environment cleanly for current runtime
  if (effectiveUrl) {
    process.env.DATABASE_URL = effectiveUrl;
  }

  // Optionally persist DATABASE_URL into .env if writable, not isolated in test dir, and external DB was chosen
  if (cleanDriver !== 'sqlite' && effectiveUrl && !process.env.PERSISTENT_DATA_DIR && !process.env.DATA_DIR) {
    try {
      const envPath = path.join(rootDir, '.env');
      let envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      if (/^DATABASE_URL=/m.test(envText)) {
        envText = envText.replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${effectiveUrl}`);
      } else {
        envText += `${envText && !envText.endsWith('\n') ? '\n' : ''}DATABASE_URL=${effectiveUrl}\n`;
      }
      fs.writeFileSync(envPath, envText, 'utf8');
    } catch {
      // Non-fatal on read-only containers
    }
  }

  return doc;
}

module.exports = {
  getPersistentDataDir,
  getSetupDataDir,
  getDbConfigFilePath,
  getSetupFilePath,
  getDefaultSqlitePath,
  readSetupFile,
  writeSetupFile,
  buildDatabaseUrl,
  parseSslFromUrl,
  applySslToUrl,
  normalizeSslFlag,
  maskDatabaseUrl,
  getConfiguredDatabaseUrl,
  getConfiguredDatabaseSsl,
  hasEnvAdminOverride,
  isSetupCompletedSync,
  getPanelName,
  getPublicSetupMeta,
  markSetupCompleted
};
