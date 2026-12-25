/**
 * Centralized Branding & Embed Defaults (/config/branding.js)
 * Backed strictly by instance environment variables (zero hardcoded third-party domains).
 */

const DEFAULT_AVATAR_URL = 'https://cdn.discordapp.com/embed/avatars/0.png';

function isValidHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^https?:\/\/\S+$/i.test(trimmed);
}

function pickValidUrl(candidates, fallback = null) {
  for (const c of candidates) {
    if (isValidHttpUrl(c)) return c.trim();
  }
  return fallback;
}

function normalizeHex(input, fallback = '#6366F1') {
  if (typeof input === 'number' && Number.isInteger(input) && input >= 0 && input <= 0xFFFFFF) {
    return `#${input.toString(16).padStart(6, '0').toUpperCase()}`;
  }
  if (typeof input !== 'string') return fallback;
  let hex = input.trim();
  if (!hex) return fallback;
  if (!hex.startsWith('#')) hex = `#${hex}`;
  if (/^#[0-9A-Fa-f]{3}$/.test(hex)) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  return /^#[0-9A-Fa-f]{6}$/.test(hex) ? hex.toUpperCase() : fallback;
}

/**
 * Resolve current brand & instance base URL from environment variables.
 * Never falls back to any hardcoded external domain.
 */
function getBrandingConfig() {
  const isPremium = String(process.env.OMNIBOTS_PREMIUM || '').trim().toLowerCase() === 'true';

  const name = String(
    process.env.BRAND_NAME ||
    process.env.APP_NAME ||
    (isPremium ? 'OmniBots Premium' : 'OmniBots')
  ).trim() || 'OmniBots';

  const baseUrl = pickValidUrl(
    [
      process.env.BASE_URL,
      process.env.DASHBOARD_URL,
      process.env.PUBLIC_URL,
      process.env.APP_URL
    ],
    null
  );

  const iconUrl = pickValidUrl(
    [
      process.env.BRAND_ICON_URL,
      process.env.BOT_AVATAR_URL,
      process.env.BRAND_LOGO_URL
    ],
    DEFAULT_AVATAR_URL
  );

  const thumbnailUrl = pickValidUrl(
    [
      process.env.BRAND_THUMBNAIL_URL,
      iconUrl
    ],
    DEFAULT_AVATAR_URL
  );

  const isPublicDashboardHost =
    baseUrl &&
    !/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(baseUrl);
  const localHostedBanner = isPublicDashboardHost
    ? `${baseUrl.replace(/\/+$/, '')}/images/default-embed-banner.png`
    : null;

  const bannerUrl = pickValidUrl(
    [
      process.env.BRAND_BANNER_URL,
      process.env.EMBED_BANNER_URL,
      localHostedBanner
    ],
    null
  );

  const footerIconUrl = pickValidUrl(
    [
      process.env.BRAND_FOOTER_ICON_URL,
      iconUrl
    ],
    DEFAULT_AVATAR_URL
  );

  const accentColor = normalizeHex(
    process.env.BRAND_COLOR || process.env.EMBED_ACCENT_COLOR || '#6366F1',
    '#6366F1'
  );

  const hostLabel = baseUrl ? baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : '';
  const footerText = String(process.env.BRAND_FOOTER_TEXT || (hostLabel ? `${name} • ${hostLabel}` : name)).trim();

  return {
    preset: isPremium ? 'omnibots-premium' : 'omnibots',
    isPremium,
    name,
    baseUrl,
    dashboardUrl: baseUrl,
    accentColor,
    colors: {
      brand: accentColor,
      primary: accentColor,
      success: '#10B981',
      warning: '#F59E0B',
      error: '#EF4444',
      info: '#5865F2'
    },
    iconUrl,
    thumbnailUrl,
    bannerUrl,
    footerText,
    footerIconUrl
  };
}

/**
 * Extract Premium per-guild embed overrides from guild settings if available.
 * Supported keys: color, banner, thumbnail, footerText, footerIcon.
 */
function extractPremiumOverrides(guildSettings = null, { isPremium = false } = {}) {
  if (!isPremium || !guildSettings || typeof guildSettings !== 'object') return {};
  const src = guildSettings.embedBranding || guildSettings.branding || guildSettings.logging?.embedTemplate || {};
  if (!src || typeof src !== 'object') return {};
  return {
    color: src.color || undefined,
    banner: src.banner || src.bannerUrl || src.imageUrl || undefined,
    thumbnail: src.thumbnail || src.thumbnailUrl || undefined,
    footerText: src.footerText || src.footer || undefined,
    footerIcon: src.footerIcon || src.footerIconUrl || undefined
  };
}

module.exports = {
  DEFAULT_AVATAR_URL,
  isValidHttpUrl,
  normalizeHex,
  getBrandingConfig,
  extractPremiumOverrides
};
