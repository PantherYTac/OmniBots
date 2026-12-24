/**
 * Centralized Discord Rich Embed Builder (/bot/utils/embedBuilder.js)
 * Single source of truth for EVERY Discord embed across OmniBots Free,
 * OmniBots Premium, and Aim Setu deployments.
 *
 * Guarantees every standard discord.js v14 EmbedBuilder slot is populated
 * safely within Discord's character and field limits:
 *   color, author, title, url, description, thumbnail, fields (<= 25),
 *   image (banner), footer (text + iconURL), and timestamp.
 */

const { EmbedBuilder } = require('discord.js');
const { getBrandingConfig, normalizeHex, extractPremiumOverrides } = require('../../config/branding');

const LIMITS = {
  TITLE: 256,
  AUTHOR_NAME: 256,
  DESCRIPTION: 4096,
  FIELD_NAME: 256,
  FIELD_VALUE: 1024,
  FIELDS_MAX: 25,
  FOOTER_TEXT: 2048,
  TOTAL_CHARS: 6000
};

/**
 * Validate a URL for Discord embed fields using strict URL parsing.
 * Only permits http://, https://, and optionally attachment:// URLs.
 */
function sanitizeEmbedUrl(raw, { allowAttachment = true } = {}) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (allowAttachment && /^attachment:\/\/[^\s/]+$/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {}
  return null;
}

/**
 * Safely clamp text to Discord max length without throwing.
 */
function clampText(raw, maxLen, fallback = '') {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const clean = str.trim() ? str : fallback;
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, maxLen);
  return `${clean.slice(0, maxLen - 3)}...`;
}

/**
 * Safely extract a readable display name / mention for a user or member.
 */
function formatUserLabel(userLike) {
  if (!userLike) return null;
  if (typeof userLike === 'string') return userLike.trim() || null;
  const u = userLike.user || userLike;
  if (userLike.displayName && u.username && userLike.displayName !== u.username) {
    return `${userLike.displayName} (@${u.username})`;
  }
  return u.tag || u.globalName || u.username || (u.id ? `<@${u.id}>` : null);
}

/**
 * Safely resolve avatar URL for a User / GuildMember / ClientUser.
 */
function getAvatarUrl(entity) {
  if (!entity) return null;
  try {
    const target = entity.user || entity;
    if (typeof target.displayAvatarURL === 'function') {
      return sanitizeEmbedUrl(target.displayAvatarURL({ extension: 'png', size: 256 }), { allowAttachment: false });
    }
    if (typeof target.avatarURL === 'function') {
      return sanitizeEmbedUrl(target.avatarURL({ extension: 'png', size: 256 }), { allowAttachment: false });
    }
    if (target.avatarUrl) return sanitizeEmbedUrl(target.avatarUrl, { allowAttachment: false });
    if (target.avatar && target.id) {
      return `https://cdn.discordapp.com/avatars/${target.id}/${target.avatar}.png?size=256`;
    }
  } catch {}
  return null;
}

/**
 * Safely resolve icon URL for a Guild.
 */
function getGuildIconUrl(guild) {
  if (!guild) return null;
  try {
    if (typeof guild.iconURL === 'function') {
      return sanitizeEmbedUrl(guild.iconURL({ extension: 'png', size: 256 }), { allowAttachment: false });
    }
    if (guild.iconUrl) return sanitizeEmbedUrl(guild.iconUrl, { allowAttachment: false });
    if (guild.icon && guild.id) {
      return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=256`;
    }
  } catch {}
  return null;
}

/**
 * Safely resolve banner URL for a Guild (1024px PNG).
 */
function getGuildBannerUrl(guild) {
  if (!guild) return null;
  try {
    if (typeof guild.bannerURL === 'function') {
      return sanitizeEmbedUrl(guild.bannerURL({ extension: 'png', size: 1024 }), { allowAttachment: false });
    }
    if (guild.bannerUrl) return sanitizeEmbedUrl(guild.bannerUrl, { allowAttachment: false });
    if (guild.banner && guild.id) {
      return `https://cdn.discordapp.com/banners/${guild.id}/${guild.banner}.png?size=1024`;
    }
  } catch {}
  return null;
}

/**
 * Enforce Discord's 6,000 total character budget across all text slots.
 */
function enforceTotalBudget({ authorName, title, description, fields, footerText }) {
  let desc = description;
  let finalFields = fields.slice(0, LIMITS.FIELDS_MAX).map(f => ({ ...f }));

  const calcTotal = () => {
    let sum = (authorName || '').length + (title || '').length + (desc || '').length + (footerText || '').length;
    for (const f of finalFields) {
      sum += (f.name || '').length + (f.value || '').length;
    }
    return sum;
  };

  let overflow = calcTotal() - LIMITS.TOTAL_CHARS;
  if (overflow > 0 && desc.length > 0) {
    const targetLen = Math.max(3, desc.length - overflow);
    desc = desc.length > targetLen ? `${desc.slice(0, Math.max(0, targetLen - 3))}...` : desc;
    overflow = calcTotal() - LIMITS.TOTAL_CHARS;
  }

  // Trim from the end of fields if still exceeding 6000 chars
  for (let i = finalFields.length - 1; i >= 0 && overflow > 0; i--) {
    const val = finalFields[i].value || '';
    if (val.length > 4) {
      const shrink = Math.min(val.length - 4, overflow);
      const nextLen = val.length - shrink;
      finalFields[i].value = nextLen > 3 ? `${val.slice(0, nextLen - 3)}...` : val.slice(0, nextLen);
      overflow = calcTotal() - LIMITS.TOTAL_CHARS;
    }
  }

  // If even minimal field values still exceed 6000 chars, pop trailing fields cleanly
  while (overflow > 0 && finalFields.length > 1) {
    finalFields.pop();
    overflow = calcTotal() - LIMITS.TOTAL_CHARS;
  }

  return { description: desc || '—', fields: finalFields };
}

/**
 * Build a standardized discord.js v14 EmbedBuilder with every visual slot populated.
 *
 * @param {Object} [options]
 * @returns {EmbedBuilder}
 */
function createRichEmbed(options = {}, extraContext = null) {
  const opts = options && typeof options === 'object' ? { ...options } : {};
  if (extraContext && typeof extraContext === 'object') {
    if (!opts.guild && extraContext.guild) opts.guild = extraContext.guild;
    if (!opts.client && extraContext.client) opts.client = extraContext.client;
    if (!opts.user && extraContext.user) opts.user = extraContext.user;
    if (!opts.ctx && extraContext.ctx) opts.ctx = extraContext.ctx;
    if (!opts.guildSettings && extraContext.guildSettings) opts.guildSettings = extraContext.guildSettings;
    if (opts.isPremium === undefined && extraContext.isPremium !== undefined) opts.isPremium = extraContext.isPremium;
  }
  const brand = getBrandingConfig();

  // Resolve guild, user, actor & client context from explicit fields or Discord interaction/ctx
  const ctx = opts.ctx || opts.interaction || null;
  const guild = opts.guild || ctx?.guild || null;
  const user = opts.user || opts.member || opts.targetUser || ctx?.user || ctx?.author || null;
  const actor = opts.actor || ctx?.user || ctx?.author || null;
  const client = opts.client || guild?.client || ctx?.client || null;

  // Premium guild overrides (allowed only when running as Premium or explicitly flagged)
  const isPremium = opts.isPremium !== undefined ? Boolean(opts.isPremium) : brand.isPremium;
  const guildOverrides = opts.overrides || extractPremiumOverrides(opts.guildSettings, { isPremium });

  const guildName = guild?.name ? String(guild.name).trim() : '';
  const guildIcon = getGuildIconUrl(guild);
  const guildBanner = getGuildBannerUrl(guild);
  const botName = client?.user?.username ? String(client.user.username).trim() : '';
  const botAvatar = getAvatarUrl(client?.user) || (guildIcon ? null : undefined);
  const userAvatar = getAvatarUrl(user);

  const moduleName = String(opts.module || opts.category || '').trim() || 'General';
  const actionLabel = String(opts.action || '').trim();
  const statusLabel = String(opts.status || '').trim();

  // 1. Color (semantic variant -> explicit color -> Premium override -> brand accent)
  const variantColor = opts.variant && brand.colors[opts.variant] ? brand.colors[opts.variant] : null;
  const resolvedColorHex = normalizeHex(
    opts.color ?? variantColor ?? guildOverrides.color ?? brand.accentColor,
    brand.accentColor
  );

  // 2. Dashboard / module link URL (http/https only via strict URL parse; omit if invalid)
  const baseUrl = sanitizeEmbedUrl(brand.dashboardUrl, { allowAttachment: false });
  const defaultModuleUrl = baseUrl && guild?.id
    ? `${baseUrl.replace(/\/+$/, '')}/dashboard/${guild.id}`
    : baseUrl;
  const explicitUrl = opts.url !== undefined ? opts.url : opts.titleUrl;
  const finalUrl = explicitUrl === '' || explicitUrl === false
    ? null
    : (sanitizeEmbedUrl(explicitUrl, { allowAttachment: false }) || defaultModuleUrl);

  // 3. Author ({ name, iconURL, url }) — defaults to server name or bot's own Discord username
  let authorObj;
  const defaultAuthorName = guildName || botName || (brand.isAimSetu ? brand.name : moduleName);
  if (opts.author && typeof opts.author === 'object') {
    authorObj = {
      name: clampText(opts.author.name, LIMITS.AUTHOR_NAME, defaultAuthorName),
      iconURL: sanitizeEmbedUrl(opts.author.iconURL || opts.author.iconUrl, { allowAttachment: true }) || guildIcon || botAvatar,
      url: sanitizeEmbedUrl(opts.author.url, { allowAttachment: false }) || finalUrl
    };
  } else if (typeof opts.author === 'string' && opts.author.trim()) {
    authorObj = {
      name: clampText(opts.author, LIMITS.AUTHOR_NAME, defaultAuthorName),
      iconURL: sanitizeEmbedUrl(opts.authorIconURL || opts.authorIconUrl, { allowAttachment: true }) || guildIcon || botAvatar,
      url: sanitizeEmbedUrl(opts.authorURL || opts.authorUrl, { allowAttachment: false }) || finalUrl
    };
  } else {
    authorObj = {
      name: clampText(opts.authorName || defaultAuthorName, LIMITS.AUTHOR_NAME, defaultAuthorName),
      iconURL: sanitizeEmbedUrl(opts.authorIconURL || opts.authorIconUrl, { allowAttachment: true }) || guildIcon || botAvatar,
      url: sanitizeEmbedUrl(opts.authorURL || opts.authorUrl, { allowAttachment: false }) || finalUrl
    };
  }

  // 4. Title & Description (never hardcode platform branding)
  const titleText = clampText(opts.title, LIMITS.TITLE, guildName ? `${guildName} • ${moduleName}` : moduleName);
  const descText = clampText(
    opts.description,
    LIMITS.DESCRIPTION,
    guildName ? `Activity recorded in **${guildName}** (${moduleName}).` : `${moduleName} update.`
  );

  // 5. Thumbnail (explicit -> Premium override -> target user avatar -> guild icon -> bot avatar -> brand fallback)
  const rawThumb = typeof opts.thumbnail === 'object' && opts.thumbnail ? opts.thumbnail.url : opts.thumbnail;
  const thumbUrl =
    sanitizeEmbedUrl(rawThumb, { allowAttachment: true }) ||
    sanitizeEmbedUrl(opts.thumbnailUrl, { allowAttachment: true }) ||
    sanitizeEmbedUrl(guildOverrides.thumbnail, { allowAttachment: true }) ||
    userAvatar ||
    guildIcon ||
    botAvatar ||
    brand.thumbnailUrl;

  // 6. Fields (command-specific + contextual metadata fields, <= 25)
  const rawFields = Array.isArray(opts.fields) ? opts.fields : [];
  const normalizedFields = [];
  for (const f of rawFields) {
    if (!f) continue;
    const fName = clampText(f.name, LIMITS.FIELD_NAME, 'Details');
    const fVal = clampText(f.value, LIMITS.FIELD_VALUE, '—');
    if (fName && fVal) {
      normalizedFields.push({ name: fName, value: fVal, inline: Boolean(f.inline) });
    }
  }

  const shouldIncludeMeta = opts.includeMetaFields !== false;
  if (shouldIncludeMeta && normalizedFields.length < LIMITS.FIELDS_MAX) {
    const existingNames = new Set(normalizedFields.map(f => f.name.toLowerCase()));
    const maybePush = (name, value, inline = true) => {
      if (!value) return;
      if (normalizedFields.length >= LIMITS.FIELDS_MAX) return;
      const lower = name.toLowerCase();
      if (existingNames.has(lower)) return;
      normalizedFields.push({
        name: clampText(name, LIMITS.FIELD_NAME),
        value: clampText(value, LIMITS.FIELD_VALUE),
        inline
      });
      existingNames.add(lower);
    };

    const actorLabel = formatUserLabel(actor);
    const userLabel = formatUserLabel(user);
    if (actorLabel) maybePush('Actor', actorLabel, true);
    else if (userLabel) maybePush('User', userLabel, true);
    if (guildName) maybePush('Server', guildName, true);
    if (moduleName) maybePush(actionLabel ? 'Action' : 'Module', actionLabel ? `${moduleName} • ${actionLabel}` : moduleName, true);
    if (statusLabel) maybePush('Status', statusLabel, true);
  }

  // Fallback guarantee: always at least 1 field
  if (normalizedFields.length === 0) {
    normalizedFields.push({
      name: 'Module',
      value: clampText(moduleName || brand.name, LIMITS.FIELD_VALUE, 'System'),
      inline: true
    });
  }

  // 7. Image / Banner (unless explicitly suppressed via suppressBanner: true / banner: false / image: false)
  const bannerExplicitlySuppressed =
    opts.suppressBanner === true ||
    opts.banner === false ||
    opts.image === false;

  const rawImage = typeof opts.image === 'object' && opts.image ? opts.image.url : opts.image;
  const rawBanner = typeof opts.banner === 'object' && opts.banner ? opts.banner.url : opts.banner;
  const explicitEnvBanner = sanitizeEmbedUrl(
    process.env.BRAND_BANNER_URL || process.env.EMBED_BANNER_URL || '',
    { allowAttachment: false }
  );
  const publicDashBanner = baseUrl && !/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|bot\.aimsetu\.com)(:|\/|$)/i.test(baseUrl)
    ? `${baseUrl.replace(/\/+$/, '')}/images/default-embed-banner.png`
    : null;
  const imageUrl = bannerExplicitlySuppressed
    ? null
    : (
        sanitizeEmbedUrl(rawImage, { allowAttachment: true }) ||
        sanitizeEmbedUrl(rawBanner, { allowAttachment: true }) ||
        sanitizeEmbedUrl(opts.imageUrl, { allowAttachment: true }) ||
        sanitizeEmbedUrl(opts.bannerUrl, { allowAttachment: true }) ||
        sanitizeEmbedUrl(guildOverrides.banner, { allowAttachment: true }) ||
        guildBanner ||
        explicitEnvBanner ||
        publicDashBanner ||
        null
      );

  // 8. Footer ({ text, iconURL }) — defaults to Server Name (or omitted when no guild context)
  const defaultFooterText = guildName || '';

  let footerText = '';
  let footerIcon = null;
  if (opts.footer && typeof opts.footer === 'object') {
    footerText = opts.footer.text ? clampText(opts.footer.text, LIMITS.FOOTER_TEXT, defaultFooterText) : defaultFooterText;
    footerIcon = sanitizeEmbedUrl(opts.footer.iconURL || opts.footer.iconUrl, { allowAttachment: true });
  } else if (typeof opts.footer === 'string') {
    footerText = opts.footer.trim() ? clampText(opts.footer, LIMITS.FOOTER_TEXT, defaultFooterText) : defaultFooterText;
  } else {
    const candidate = opts.footerText || guildOverrides.footerText || defaultFooterText;
    footerText = candidate ? clampText(candidate, LIMITS.FOOTER_TEXT, '') : '';
  }
  const finalFooterIcon =
    footerIcon ||
    sanitizeEmbedUrl(opts.footerIcon || opts.footerIconURL || opts.footerIconUrl, { allowAttachment: true }) ||
    sanitizeEmbedUrl(guildOverrides.footerIcon, { allowAttachment: true }) ||
    guildIcon ||
    botAvatar ||
    undefined;

  // Enforce Discord 6,000 total character budget
  const budgeted = enforceTotalBudget({
    authorName: authorObj.name,
    title: titleText,
    description: descText,
    fields: normalizedFields,
    footerText
  });

  // 9. Construct discord.js v14 EmbedBuilder with every valid slot populated
  const embed = new EmbedBuilder()
    .setColor(resolvedColorHex)
    .setAuthor({
      name: authorObj.name,
      ...(authorObj.iconURL ? { iconURL: authorObj.iconURL } : {}),
      ...(authorObj.url ? { url: authorObj.url } : {})
    })
    .setTitle(titleText)
    .setDescription(budgeted.description || '—');

  if (footerText) {
    embed.setFooter({
      text: footerText,
      ...(finalFooterIcon ? { iconURL: finalFooterIcon } : {})
    });
  }

  if (finalUrl) embed.setURL(finalUrl);
  if (opts.timestamp !== false) {
    const rawTs = opts.timestamp instanceof Date || typeof opts.timestamp === 'number' || typeof opts.timestamp === 'string'
      ? new Date(opts.timestamp)
      : new Date();
    embed.setTimestamp(Number.isNaN(rawTs.getTime()) ? new Date() : rawTs);
  }

  if (thumbUrl) embed.setThumbnail(thumbUrl);
  if (budgeted.fields.length > 0) embed.addFields(budgeted.fields);
  if (imageUrl) embed.setImage(imageUrl);

  return embed;
}

/**
 * Convenience helper to apply OmniBots rich defaults onto a partial EmbedBuilder
 * (useful when upgrading existing chained builders without dropping any field).
 */
function ensureRichEmbed(existingEmbed, defaults = {}) {
  const json = existingEmbed && typeof existingEmbed.toJSON === 'function'
    ? existingEmbed.toJSON()
    : (existingEmbed && typeof existingEmbed === 'object' ? existingEmbed : {});
  return createRichEmbed({
    ...defaults,
    color: json.color !== undefined ? json.color : defaults.color,
    author: json.author || defaults.author,
    title: json.title || defaults.title,
    url: json.url || defaults.url,
    description: json.description || defaults.description,
    thumbnail: json.thumbnail?.url || defaults.thumbnail,
    fields: Array.isArray(json.fields) && json.fields.length > 0 ? json.fields : (defaults.fields || []),
    image: json.image?.url || defaults.image,
    footer: json.footer || defaults.footer,
    timestamp: json.timestamp || defaults.timestamp
  });
}

module.exports = {
  createRichEmbed,
  ensureRichEmbed,
  sanitizeEmbedUrl,
  getGuildBannerUrl,
  clampText,
  LIMITS
};
