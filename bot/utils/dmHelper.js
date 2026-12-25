/**
 * Welcome & Farewell Direct Message (DM) Helper
 * Supports Plain Text and Custom Embeds with up to 2 quick-link buttons.
 * Silently traps Discord API Error 50007 (closed DMs) and increments dm_blocked_count.
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { createRichEmbed } = require('./embedBuilder');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

/**
 * Format template variables consistently across Welcome and Farewell DMs
 */
function formatGreetingPlaceholders(template, member) {
  if (!template || typeof template !== 'string') return '';
  const username = member?.user?.username || 'Member';
  const tag = member?.user?.tag || username;
  const serverName = member?.guild?.name || 'this server';
  const memberCount = member?.guild?.memberCount != null ? String(member.guild.memberCount) : '0';

  return template
    .replace(/\{user\.name\}/g, username)
    .replace(/\{user\.tag\}/g, tag)
    .replace(/\{user\}/g, username)
    .replace(/\{server\.name\}/g, serverName)
    .replace(/\{server\}/g, serverName)
    .replace(/\{member\.count\}/g, memberCount)
    .replace(/\{member_count\}/g, memberCount);
}

const LEGACY_THIRD_PARTY_HOST_RE = /aim\s*setu|aimsetu\.com/i;
const LEGACY_THIRD_PARTY_URL_RE = /https?:\/\/(?:[a-z0-9-]+\.)*aimsetu\.com[^\s)"]*/gi;

function sanitizeLegacyExternalText(text) {
  if (!text || typeof text !== 'string') return '';
  if (!LEGACY_THIRD_PARTY_HOST_RE.test(text)) return text;
  return text
    .replace(LEGACY_THIRD_PARTY_URL_RE, '')
    .replace(/aim\s*setu/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isLegacyBlockedButtonUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return true;
  return /aimsetu\.com/i.test(trimmed);
}

/**
 * Build DM message payload (text or custom embed + optional quick-link buttons)
 */
function buildGreetingDmPayload(cfg, member) {
  if (!cfg || !cfg.dmEnabled) return null;

  const dmType = cfg.dmType === 'embed' ? 'embed' : 'text';
  if (dmType === 'text') {
    const content = sanitizeLegacyExternalText(
      formatGreetingPlaceholders(cfg.dmText || 'Welcome {user.name} to {server.name}.', member)
    ).trim();
    if (!content) return null;
    return { content };
  }

  const embedCfg = cfg.dmEmbed || {};
  const title = sanitizeLegacyExternalText(formatGreetingPlaceholders(embedCfg.title || 'Welcome to {server.name}', member)).trim();
  const description = sanitizeLegacyExternalText(formatGreetingPlaceholders(embedCfg.description || 'Glad to have you here, {user.name}.', member)).trim();
  const footerText = sanitizeLegacyExternalText(formatGreetingPlaceholders(embedCfg.footer || '', member)).trim();

  let colorInt = 0x6366F1;
  if (embedCfg.color && typeof embedCfg.color === 'string') {
    const parsed = parseInt(embedCfg.color.replace('#', ''), 16);
    if (!Number.isNaN(parsed)) colorInt = parsed;
  }

  const icon = member?.guild?.iconURL ? member.guild.iconURL({ size: 128 }) : null;
  const embed = createRichEmbed({
    guild: member?.guild || null,
    user: member || null,
    color: colorInt,
    title: title || undefined,
    description: description || undefined,
    thumbnail: icon || undefined,
    footerText: footerText || undefined,
    module: 'Direct Messages'
  });

  const payload = { embeds: [embed] };

  // Up to 2 quick-link buttons (strips any legacy third-party URLs automatically)
  const rawButtons = Array.isArray(embedCfg.buttons) ? embedCfg.buttons : [];
  const validButtons = rawButtons
    .filter(b => b && b.label && b.url && !isLegacyBlockedButtonUrl(b.url))
    .slice(0, 2)
    .map(b =>
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel(sanitizeLegacyExternalText(String(b.label)).slice(0, 80) || 'Link')
        .setURL(String(b.url).trim())
    );

  if (validButtons.length > 0) {
    payload.components = [new ActionRowBuilder().addComponents(validButtons)];
  }

  return payload;
}

/**
 * Send Welcome or Farewell DM safely.
 * Silently ignores Discord API Error 50007 and tracks dm_blocked_count.
 */
async function sendMemberGreetingDM(member, guildSettings, kind = 'welcome') {
  try {
    if (!member || !member.user || member.user.bot || !guildSettings) {
      return { sent: false, skipped: true };
    }

    const section = kind === 'farewell' ? guildSettings.farewell : guildSettings.welcome;
    if (!section || !section.dmEnabled) {
      return { sent: false, skipped: true };
    }

    const payload = buildGreetingDmPayload(section, member);
    if (!payload) {
      return { sent: false, skipped: true };
    }

    await member.send(payload);
    return { sent: true, blocked: false };
  } catch (err) {
    // Discord API error 50007: Cannot send messages to this user (closed DMs)
    if (err && (err.code === 50007 || err.status === 403 || String(err.message || '').includes('50007'))) {
      if (member?.guild?.id) {
        await db.guilds.incrementDmBlocked(member.guild.id, kind).catch(() => {});
      }
      return { sent: false, blocked: true, code: 50007 };
    }
    logger.warn(`Unexpected non-fatal DM delivery error for user ${member?.id}: ${err?.message || 'unknown'}`, 'DM_GREETING');
    return { sent: false, blocked: false, error: err?.message };
  }
}

module.exports = {
  formatGreetingPlaceholders,
  buildGreetingDmPayload,
  sendMemberGreetingDM
};
