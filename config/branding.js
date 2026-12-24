/**
 * Centralized Branding & Embed Defaults (/config/branding.js)
 * Backed by environment variables and shared across OmniBots Free,
 * OmniBots Premium (with per-guild dashboard/DB overrides), and Aim Setu.
 */

const AIM_SETU_DEFAULT_URL = 'https://bot.aimsetu.com';
const DEFAULT_AVATAR_URL = 'https://cdn.discordapp.com/embed/avatars/0.png';
const DEFAULT_OMNIBOTS_BANNER_URL = 'https://bot.aimsetu.com/images/omnibots-banner.png';
const DEFAULT_AIMSETU_BANNER_URL = 'https://bot.aimsetu.com/images/aimsetu-banner.png';

function isValidHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^https?:\/\/\S+$/i.test(trimmed);
}

function pickValidUrl(candidates, fallback) {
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
 * Resolve current brand configuration from environment variables.
 * Set BRAND_PRESET=aimsetu to default branding and URLs directly to Aim Setu.
 */
function getBrandingConfig() {
  const preset = String(process.env.BRAND_PRESET || '').trim().toLowerCase();
  const isAimSetu = preset === 'aimsetu';
  const isPremium = String(process.env.OMNIBOTS_PREMIUM || '').trim().toLowerCase() === 'true';

  const name = String(
    process.env.BRAND_NAME ||
    process.env.APP_NAME ||
    (isAimSetu ? 'Aim Setu' : (isPremium ? 'OmniBots Premium' : 'OmniBots'))
  ).trim() || 'OmniBots';

  const dashboardUrl = pickValidUrl(
    [
      isAimSetu ? (process.env.AIM_SETU_URL || AIM_SETU_DEFAULT_URL) : null,
      process.env.DASHBOARD_URL,
      process.env.PUBLIC_URL,
      process.env.APP_URL
    ],
    AIM_SETU_DEFAULT_URL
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
    dashboardUrl &&
    !/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(dashboardUrl);
  const localHostedBanner = isPublicDashboardHost
    ? `${dashboardUrl.replace(/\/+$/, '')}/images/default-embed-banner.png`
    : null;

  const bannerUrl = pickValidUrl(
    [
      process.env.BRAND_BANNER_URL,
      process.env.EMBED_BANNER_URL,
      localHostedBanner,
      isAimSetu ? DEFAULT_AIMSETU_BANNER_URL : DEFAULT_OMNIBOTS_BANNER_URL
    ],
    DEFAULT_OMNIBOTS_BANNER_URL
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

  const hostLabel = dashboardUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const footerText = String(process.env.BRAND_FOOTER_TEXT || `${name} • ${hostLabel}`).trim();

  return {
    preset: isAimSetu ? 'aimsetu' : (isPremium ? 'omnibots-premium' : 'omnibots'),
    isAimSetu,
    isPremium,
    name,
    dashboardUrl,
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
    footerIconUrl,
    aimSetuUrl: AIM_SETU_DEFAULT_URL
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
  AIM_SETU_DEFAULT_URL,
  DEFAULT_AVATAR_URL,
  DEFAULT_OMNIBOTS_BANNER_URL,
  DEFAULT_AIMSETU_BANNER_URL,
  isValidHttpUrl,
  normalizeHex,
  getBrandingConfig,
  extractPremiumOverrides
};
