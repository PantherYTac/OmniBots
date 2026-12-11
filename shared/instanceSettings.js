/**
 * OmniBots Persistent Instance Settings Store
 * Persists branding, dynamic theme/accent palette, Discord credentials metadata,
 * and active storage configuration in config/instance.json (+ .env & DB mirror).
 */

const fs = require('fs');
const path = require('path');
const { encrypt, decrypt, updateConfig } = require('./config');

const rootDir = path.resolve(__dirname, '..');

const ACCENT_PRESETS = {
  indigo: '#6366F1',
  emerald: '#10B981',
  violet: '#8B5CF6',
  cyan: '#06B6D4',
  amber: '#F59E0B',
  rose: '#F43F5E'
};

function getInstanceFilePath() {
  if (process.env.DATA_DIR) {
    return path.join(process.env.DATA_DIR, 'instance.json');
  }
  return path.join(rootDir, 'config', 'instance.json');
}

function normalizeHexColor(input, fallback = '#6366F1') {
  if (!input || typeof input !== 'string') return fallback;
  let hex = input.trim();
  if (!hex.startsWith('#')) hex = `#${hex}`;
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    return hex.toUpperCase();
  }
  return fallback;
}

function hexToRgb(hex) {
  const clean = normalizeHexColor(hex).slice(1);
  const num = parseInt(clean, 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255
  };
}

function adjustChannel(c, delta) {
  return Math.max(0, Math.min(255, Math.round(c + delta)));
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function computeAccentPalette(hexInput) {
  const hex = normalizeHexColor(hexInput, ACCENT_PRESETS.indigo);
  const { r, g, b } = hexToRgb(hex);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  // For bright colors (emerald/cyan/amber), use dark ink; for deep colors (indigo/violet/rose), use white.
  const contrast = yiq >= 150 ? '#07130E' : '#FFFFFF';
  // Hover shifts slightly brighter in dark UI (and works cleanly across presets)
  const hover = rgbToHex(adjustChannel(r, 22), adjustChannel(g, 22), adjustChannel(b, 22));
  return {
    hex,
    r,
    g,
    b,
    hover,
    soft: `rgba(${r}, ${g}, ${b}, 0.14)`,
    softHover: `rgba(${r}, ${g}, ${b}, 0.22)`,
    ring: `rgba(${r}, ${g}, ${b}, 0.38)`,
    contrast
  };
}

function maskSecretValue(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
}

function defaultInstanceSettings() {
  const defaultHex = ACCENT_PRESETS.indigo;
  return {
    branding: {
      botDisplayName: 'OmniBots',
      dashboardTitle: 'OmniBots',
      logoUrl: ''
    },
    theme: {
      mode: 'dark', // 'dark' | 'light' | 'system'
      density: 'comfortable', // 'comfortable' | 'compact'
      accentPreset: 'indigo',
      accentColor: defaultHex
    },
    discord: {
      clientId: (process.env.CLIENT_ID || '').trim(),
      clientSecretEncrypted: process.env.CLIENT_SECRET ? encrypt(process.env.CLIENT_SECRET.trim()) : null,
      callbackUrl: (process.env.CALLBACK_URL || '').trim(),
      primaryBotId: ''
    },
    updatedAt: null
  };
}

function readInstanceFile() {
  const filePath = getInstanceFilePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeInstanceFile(doc) {
  const filePath = getInstanceFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return doc;
}

function getInstanceSettings() {
  const base = defaultInstanceSettings();
  const saved = readInstanceFile();
  if (!saved) return base;

  const mode = ['dark', 'light', 'system'].includes(saved.theme?.mode) ? saved.theme.mode : base.theme.mode;
  const density = ['comfortable', 'compact'].includes(saved.theme?.density) ? saved.theme.density : base.theme.density;
  const preset = saved.theme?.accentPreset || 'indigo';
  const color = normalizeHexColor(
    saved.theme?.accentColor || ACCENT_PRESETS[preset] || base.theme.accentColor,
    base.theme.accentColor
  );

  return {
    branding: {
      botDisplayName: String(saved.branding?.botDisplayName || base.branding.botDisplayName).trim() || 'OmniBots',
      dashboardTitle: String(saved.branding?.dashboardTitle || base.branding.dashboardTitle).trim() || 'OmniBots',
      logoUrl: String(saved.branding?.logoUrl || '').trim()
    },
    theme: {
      mode,
      density,
      accentPreset: preset,
      accentColor: color
    },
    discord: {
      clientId: String(saved.discord?.clientId ?? base.discord.clientId).trim(),
      clientSecretEncrypted: saved.discord?.clientSecretEncrypted ?? base.discord.clientSecretEncrypted,
      callbackUrl: String(saved.discord?.callbackUrl ?? base.discord.callbackUrl).trim(),
      primaryBotId: String(saved.discord?.primaryBotId || '').trim()
    },
    updatedAt: saved.updatedAt || null
  };
}

function saveInstanceSettings(partial = {}) {
  const current = getInstanceSettings();

  const nextThemeMode = partial.theme?.mode && ['dark', 'light', 'system'].includes(partial.theme.mode)
    ? partial.theme.mode
    : current.theme.mode;

  const nextDensity = partial.theme?.density && ['comfortable', 'compact'].includes(partial.theme.density)
    ? partial.theme.density
    : (current.theme.density || 'comfortable');

  let nextPreset = partial.theme?.accentPreset !== undefined ? String(partial.theme.accentPreset).toLowerCase() : current.theme.accentPreset;
  let nextColor = partial.theme?.accentColor !== undefined
    ? normalizeHexColor(partial.theme.accentColor, current.theme.accentColor)
    : current.theme.accentColor;

  if (partial.theme?.accentPreset && ACCENT_PRESETS[nextPreset] && !partial.theme?.accentColor) {
    nextColor = ACCENT_PRESETS[nextPreset];
  } else if (partial.theme?.accentColor) {
    const matchedPreset = Object.entries(ACCENT_PRESETS).find(([, hex]) => hex === nextColor);
    nextPreset = matchedPreset ? matchedPreset[0] : 'custom';
  }

  const next = {
    branding: {
      botDisplayName: partial.branding?.botDisplayName !== undefined
        ? (String(partial.branding.botDisplayName).trim() || 'OmniBots')
        : current.branding.botDisplayName,
      dashboardTitle: partial.branding?.dashboardTitle !== undefined
        ? (String(partial.branding.dashboardTitle).trim() || 'OmniBots')
        : current.branding.dashboardTitle,
      logoUrl: partial.branding?.logoUrl !== undefined
        ? String(partial.branding.logoUrl).trim()
        : current.branding.logoUrl
    },
    theme: {
      mode: nextThemeMode,
      density: nextDensity,
      accentPreset: nextPreset,
      accentColor: nextColor
    },
    discord: {
      clientId: partial.discord?.clientId !== undefined ? String(partial.discord.clientId).trim() : current.discord.clientId,
      clientSecretEncrypted: partial.discord?.clientSecret !== undefined
        ? (partial.discord.clientSecret ? encrypt(String(partial.discord.clientSecret).trim()) : null)
        : (partial.discord?.clientSecretEncrypted !== undefined ? partial.discord.clientSecretEncrypted : current.discord.clientSecretEncrypted),
      callbackUrl: partial.discord?.callbackUrl !== undefined ? String(partial.discord.callbackUrl).trim() : current.discord.callbackUrl,
      primaryBotId: partial.discord?.primaryBotId !== undefined ? String(partial.discord.primaryBotId).trim() : current.discord.primaryBotId
    },
    updatedAt: new Date().toISOString()
  };

  writeInstanceFile(next);
  updateConfig({ APP_NAME: next.branding.dashboardTitle });
  return next;
}

/**
 * Persist non-empty key/value pairs into root .env when writable (skip when DATA_DIR isolated for tests)
 */
function updateDotEnv(pairs = {}) {
  if (process.env.DATA_DIR) return false;
  try {
    const envPath = path.join(rootDir, '.env');
    let envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    for (const [k, v] of Object.entries(pairs)) {
      if (v === undefined || v === null) continue;
      const strVal = String(v).replace(/[\r\n]/g, '');
      process.env[k] = strVal;
      const lineRegex = new RegExp(`^${k}=.*$`, 'm');
      if (lineRegex.test(envText)) {
        envText = envText.replace(lineRegex, `${k}=${strVal}`);
      } else {
        envText += `${envText && !envText.endsWith('\n') ? '\n' : ''}${k}=${strVal}\n`;
      }
    }
    fs.writeFileSync(envPath, envText, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function getThemeViewContext() {
  const settings = getInstanceSettings();
  const palette = computeAccentPalette(settings.theme.accentColor);
  return {
    mode: settings.theme.mode,
    density: settings.theme.density || 'comfortable',
    accentPreset: settings.theme.accentPreset,
    accentColor: palette.hex,
    palette,
    presets: ACCENT_PRESETS
  };
}

function getPublicInstanceSettings({ botToken = '', oauth = null } = {}) {
  const s = getInstanceSettings();
  const palette = computeAccentPalette(s.theme.accentColor);
  const rawSecret = s.discord.clientSecretEncrypted ? decrypt(s.discord.clientSecretEncrypted) : '';
  const effectiveClientId = (oauth?.clientId || s.discord.clientId || process.env.CLIENT_ID || '').trim();
  const effectiveCallback = (oauth?.redirectUri || s.discord.callbackUrl || process.env.CALLBACK_URL || '').trim();
  const hasSecret = Boolean(rawSecret || oauth?.hasSecret || process.env.CLIENT_SECRET);

  return {
    branding: s.branding,
    theme: {
      ...s.theme,
      palette,
      presets: ACCENT_PRESETS
    },
    discord: {
      clientId: effectiveClientId,
      hasSecret,
      maskedSecret: rawSecret ? maskSecretValue(rawSecret) : (oauth?.hasSecret ? '••••••••••••' : ''),
      callbackUrl: effectiveCallback,
      primaryBotId: s.discord.primaryBotId,
      hasBotToken: Boolean(botToken || (process.env.DISCORD_TOKEN || '').trim()),
      maskedBotToken: maskSecretValue(botToken || (process.env.DISCORD_TOKEN || '').trim())
    },
    updatedAt: s.updatedAt
  };
}

module.exports = {
  ACCENT_PRESETS,
  getInstanceFilePath,
  normalizeHexColor,
  computeAccentPalette,
  maskSecretValue,
  getInstanceSettings,
  saveInstanceSettings,
  updateDotEnv,
  getThemeViewContext,
  getPublicInstanceSettings
};
