/**
 * OmniBots - Resilient Welcome & Farewell Dispatcher (/modules/welcome.js)
 * Features:
 * - Guaranteed channel resolution (cache.get + fetch fallback)
 * - Explicit SendMessages, EmbedLinks, and AttachFiles permission checks with clear logs
 * - Full variable interpolation: {user}, {username}, {user.name}, {user.tag}, {server}, {server.name}, {memberCount}, {member.count}, {member_count}, {user_avatar}
 * - 3 output modes: 'embed' (inline Rich Embed Editor), 'plain_text', and 'display_card' (PNG/@napi-rs/canvas with SVG fallback)
 * - Dashboard Test Welcome / Test Farewell sender (Gateway client + REST fallback)
 */

const { EmbedBuilder, AttachmentBuilder, PermissionsBitField, REST, Routes } = require('discord.js');
const { db } = require('../shared');
const { decrypt } = require('../shared/config');
const logger = require('../shared/utils/logger');
const { generateDisplayCard } = require('./displayCard');

function isSafeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\/\S+$/i.test(url.trim());
}

/**
 * Interpolate all welcome/farewell placeholder variables
 */
function interpolateGreetingVars(template, ctx = {}) {
  if (!template) return '';
  const userMention = ctx.userMention || (ctx.userId ? `<@${ctx.userId}>` : '@Member');
  const username = ctx.username || 'Member';
  const userTag = ctx.userTag || username;
  const serverName = ctx.serverName || 'Discord Server';
  const memberCount = String(ctx.memberCount ?? 0);
  const userAvatar = ctx.userAvatar || 'https://cdn.discordapp.com/embed/avatars/0.png';
  const inviterMention = ctx.inviterMention || 'Direct / Unknown';
  const inviterTag = ctx.inviterTag || 'Direct / Unknown';
  const inviterCount = String(ctx.inviterCount ?? 0);
  const inviteCode = ctx.inviteCode || 'N/A';

  return String(template)
    .replace(/\{user_avatar\}/gi, userAvatar)
    .replace(/\{user\.avatar\}/gi, userAvatar)
    .replace(/\{username\}/gi, username)
    .replace(/\{user\.name\}/gi, username)
    .replace(/\{user\.tag\}/gi, userTag)
    .replace(/\{user\}/gi, userMention)
    .replace(/\{server\.name\}/gi, serverName)
    .replace(/\{server\}/gi, serverName)
    .replace(/\{memberCount\}/g, memberCount)
    .replace(/\{membercount\}/gi, memberCount)
    .replace(/\{member\.count\}/gi, memberCount)
    .replace(/\{member_count\}/gi, memberCount)
    .replace(/\{inviter\.tag\}/gi, inviterTag)
    .replace(/\{inviter\.invites\}/gi, inviterCount)
    .replace(/\{inviter\}/gi, inviterMention)
    .replace(/\{invite\.code\}/gi, inviteCode);
}

/**
 * Resolve channel from cache with guaranteed Discord REST fetch fallback
 */
async function resolveTargetChannel(guild, channelId) {
  if (!guild || !channelId) return null;
  let channel = guild.channels?.cache?.get(channelId) || null;
  if (!channel && typeof guild.channels?.fetch === 'function') {
    channel = await guild.channels.fetch(channelId).catch(() => null);
  }
  if (!channel || (typeof channel.isTextBased === 'function' && !channel.isTextBased())) {
    logger.warn(`Greeting channel ${channelId} in guild ${guild.id} could not be resolved or is not text-based.`, 'WELCOME');
    return null;
  }
  return channel;
}

/**
 * Check bot permissions before sending Welcome / Farewell messages
 */
function checkChannelPermissions(channel, guild, { needsEmbed = false, needsAttach = false } = {}) {
  const missing = [];
  try {
    const me = guild?.members?.me;
    if (me && typeof channel?.permissionsFor === 'function') {
      const perms = channel.permissionsFor(me);
      if (perms) {
        if (!perms.has(PermissionsBitField.Flags.SendMessages)) missing.push('SendMessages');
        if (needsEmbed && !perms.has(PermissionsBitField.Flags.EmbedLinks)) missing.push('EmbedLinks');
        if (needsAttach && !perms.has(PermissionsBitField.Flags.AttachFiles)) missing.push('AttachFiles');
      }
    }
  } catch {}

  if (missing.length > 0) {
    logger.warn(
      `Missing permissions [${missing.join(', ')}] in #${channel?.name || channel?.id} (${channel?.id}) on guild ${guild?.name || guild?.id}.`,
      'WELCOME'
    );
  }
  return { ok: missing.length === 0, missing };
}

function buildContextFromMember(member, extra = {}) {
  const user = member?.user || member || {};
  const guild = member?.guild || {};
  const avatarUrl = typeof user.displayAvatarURL === 'function'
    ? user.displayAvatarURL({ extension: 'png', size: 256 })
    : (user.avatarUrl || 'https://cdn.discordapp.com/embed/avatars/0.png');
  const serverIconUrl = typeof guild.iconURL === 'function'
    ? guild.iconURL({ extension: 'png', size: 256 }) || ''
    : (guild.iconUrl || '');
  const serverBannerUrl = typeof guild.bannerURL === 'function'
    ? guild.bannerURL({ extension: 'png', size: 1024 }) || ''
    : (guild.bannerUrl || '');

  return {
    userId: user.id || '',
    userCreatedTimestamp: user.createdTimestamp || null,
    userMention: extra.isFarewell ? `**${user.tag || user.username || 'Member'}**` : (user.id ? `<@${user.id}>` : '@Member'),
    username: user.username || 'Member',
    userTag: user.tag || user.username || 'Member',
    userAvatar: avatarUrl,
    serverName: guild.name || 'Discord Server',
    serverIconUrl,
    serverBannerUrl,
    memberCount: guild.memberCount ?? 0,
    inviterMention: extra.inviterMention || 'Direct / Unknown',
    inviterTag: extra.inviterTag || 'Direct / Unknown',
    inviterCount: extra.inviterCount ?? 0,
    inviteCode: extra.inviteCode || 'N/A'
  };
}

/**
 * Build Discord message payload for 'plain_text' | 'embed' | 'display_card'
 */
async function buildGreetingPayload({ type = 'welcome', cfg = {}, ctx = {}, isTest = false }) {
  const isWelcome = type === 'welcome';
  const mode = ['embed', 'plain_text', 'display_card'].includes(cfg.outputMode)
    ? cfg.outputMode
    : (cfg.sendCard === false ? 'plain_text' : 'embed');

  const rawText = cfg.message || (isWelcome
    ? 'Welcome {user} to **{server}**! You are member #{memberCount}.'
    : '**{username}** has left **{server}**. Remaining members: {memberCount}.');
  const textContent = interpolateGreetingVars(rawText, ctx);
  const testPrefix = isTest ? '**[Test]** ' : '';

  if (mode === 'plain_text') {
    return {
      mode,
      needsEmbed: false,
      needsAttach: false,
      payload: { content: `${testPrefix}${textContent}` }
    };
  }

  if (mode === 'display_card') {
    const dc = cfg.displayCardConfig || {};
    const accent = /^#[0-9A-Fa-f]{6}$/.test(dc.accentColor || '')
      ? dc.accentColor
      : (cfg.embed?.color || (isWelcome ? '#6366F1' : '#EF4444'));
    const cardTitle = isWelcome ? `Welcome, ${ctx.username}` : `Farewell, ${ctx.username}`;
    const cardDesc = interpolateGreetingVars(dc.subtitle || textContent.replace(/[*_`]/g, ''), ctx);
    const card = await generateDisplayCard({
      title: cardTitle,
      description: cardDesc,
      serverName: ctx.serverName,
      serverIconUrl: ctx.serverIconUrl,
      avatarUrl: ctx.userAvatar,
      statusLabel: dc.statusLabel || (isWelcome ? 'JOINED' : 'DEPARTED'),
      footerText: `Member #${ctx.memberCount}${isTest ? ' • Test Preview' : ''}`,
      accentColor: accent
    });

    const attachment = new AttachmentBuilder(card.buffer, { name: card.filename });
    return {
      mode,
      needsEmbed: false,
      needsAttach: true,
      payload: {
        content: `${testPrefix}${textContent}`,
        files: [attachment]
      },
      cardMeta: { filename: card.filename, renderer: card.renderer }
    };
  }

  // Rich Embed Mode (Inline Rich Embed Editor config routed through centralized embedBuilder)
  const { createRichEmbed } = require('../bot/utils/embedBuilder');
  const eb = cfg.embed || {};
  const color = /^#[0-9A-Fa-f]{6}$/.test(eb.color || '') ? eb.color : (isWelcome ? '#6366F1' : '#EF4444');
  const title = interpolateGreetingVars(eb.title || (isWelcome ? 'Welcome to {server}' : 'Member Departed — {server}'), ctx);
  const desc = interpolateGreetingVars(eb.description || textContent, ctx);

  const authorName = eb.authorName ? interpolateGreetingVars(eb.authorName, ctx) : ctx.serverName;
  const authorIcon = eb.authorIconUrl ? interpolateGreetingVars(eb.authorIconUrl, ctx) : ctx.serverIconUrl;
  const rawThumb = eb.thumbnailUrl !== undefined ? eb.thumbnailUrl : '{user_avatar}';
  const thumbUrl = interpolateGreetingVars(rawThumb, ctx);
  const imgUrl = eb.imageUrl ? interpolateGreetingVars(eb.imageUrl, ctx) : '';
  const builtFields = Array.isArray(eb.fields) && eb.fields.length > 0
    ? eb.fields
        .filter(f => f && f.name && f.value)
        .map(f => ({
          name: interpolateGreetingVars(f.name, ctx),
          value: interpolateGreetingVars(f.value, ctx),
          inline: Boolean(f.inline)
        }))
    : [
        { name: 'Member Count', value: `#${ctx.memberCount}`, inline: true },
        ...(ctx.userCreatedTimestamp
          ? [{ name: 'Account Age', value: `<t:${Math.floor(ctx.userCreatedTimestamp / 1000)}:R>`, inline: true }]
          : [])
      ];

  const footerText = eb.footerText
    ? interpolateGreetingVars(eb.footerText, ctx)
    : `${ctx.serverName} • Powered by OmniBots`;

  const tsOpt = eb.timestamp === false || eb.timestamp === 'false' ? false : undefined;

  const embed = createRichEmbed({
    color,
    authorName,
    authorIconURL: isSafeHttpUrl(authorIcon) ? authorIcon : undefined,
    authorURL: isSafeHttpUrl(eb.authorUrl) ? eb.authorUrl : undefined,
    title: isTest ? `[Test] ${title}` : title,
    url: isSafeHttpUrl(eb.titleUrl || eb.url) ? (eb.titleUrl || eb.url) : undefined,
    description: desc,
    thumbnail: isSafeHttpUrl(thumbUrl) ? thumbUrl : undefined,
    image: isSafeHttpUrl(imgUrl) ? imgUrl : undefined,
    fields: builtFields,
    footerText,
    footerIconURL: isSafeHttpUrl(eb.footerIconUrl) ? eb.footerIconUrl : undefined,
    timestamp: tsOpt,
    user: { id: ctx.userId, username: ctx.username, tag: ctx.userTag, avatarUrl: ctx.userAvatar },
    guild: { name: ctx.serverName, iconUrl: ctx.serverIconUrl, bannerUrl: ctx.serverBannerUrl || '' },
    module: isWelcome ? 'Welcome' : 'Farewell',
    status: isWelcome ? 'Joined' : 'Departed'
  });

  return {
    mode: 'embed',
    needsEmbed: true,
    needsAttach: false,
    payload: {
      content: isWelcome && ctx.userId ? `${testPrefix}<@${ctx.userId}>` : (testPrefix || undefined),
      embeds: [embed]
    }
  };
}

/**
 * Send live Welcome message for guildMemberAdd
 */
async function sendWelcomeMessage({ member, guildSettings, inviteData = null, skipIfMatchesChannelId = null }) {
  const cfg = guildSettings?.welcome || {};
  if (!cfg.enabled || !cfg.channelId) return { sent: false, reason: 'disabled' };
  if (skipIfMatchesChannelId && cfg.channelId === skipIfMatchesChannelId) {
    return { sent: false, reason: 'same_as_invite_channel' };
  }

  const channel = await resolveTargetChannel(member.guild, cfg.channelId);
  if (!channel) return { sent: false, reason: 'channel_not_found' };

  const ctx = buildContextFromMember(member, {
    inviterMention: inviteData?.inviterUser ? `<@${inviteData.inviterUser.id}>` : (inviteData?.isVanity ? 'Vanity URL' : 'Direct / Unknown'),
    inviterTag: inviteData?.inviterUser ? inviteData.inviterUser.tag : (inviteData?.isVanity ? 'Vanity URL' : 'Direct / Unknown'),
    inviterCount: inviteData?.netInvites ?? 0,
    inviteCode: inviteData?.code || 'N/A'
  });

  const built = await buildGreetingPayload({ type: 'welcome', cfg, ctx, isTest: false });
  const perm = checkChannelPermissions(channel, member.guild, {
    needsEmbed: built.needsEmbed,
    needsAttach: built.needsAttach
  });
  if (!perm.ok) return { sent: false, reason: `missing_permissions:${perm.missing.join(',')}` };

  await channel.send(built.payload);
  return { sent: true, channelId: cfg.channelId, mode: built.mode };
}

/**
 * Send live Farewell message for guildMemberRemove
 */
async function sendFarewellMessage({ member, guildSettings, leaveData = null, skipIfMatchesChannelId = null }) {
  if (guildSettings?.modules?.farewell === false) return { sent: false, reason: 'module_disabled' };
  const cfg = guildSettings?.farewell || {};
  if (!cfg.enabled || !cfg.channelId) return { sent: false, reason: 'disabled' };
  if (skipIfMatchesChannelId && cfg.channelId === skipIfMatchesChannelId) {
    return { sent: false, reason: 'same_as_invite_channel' };
  }

  const channel = await resolveTargetChannel(member.guild, cfg.channelId);
  if (!channel) return { sent: false, reason: 'channel_not_found' };

  const ctx = buildContextFromMember(member, {
    isFarewell: true,
    inviterTag: leaveData?.inviterUser ? leaveData.inviterUser.tag : 'Direct / Unknown',
    inviterCount: leaveData?.updatedRecord?.total ?? 0
  });

  const built = await buildGreetingPayload({ type: 'farewell', cfg, ctx, isTest: false });
  const perm = checkChannelPermissions(channel, member.guild, {
    needsEmbed: built.needsEmbed,
    needsAttach: built.needsAttach
  });
  if (!perm.ok) return { sent: false, reason: `missing_permissions:${perm.missing.join(',')}` };

  await channel.send(built.payload);
  return { sent: true, channelId: cfg.channelId, mode: built.mode };
}

/**
 * Send Test Welcome or Test Farewell from the dashboard (supports Gateway client & REST fallback)
 */
async function sendTestGreeting({ guildId, type = 'welcome', channelId = '', settings = null, sampleUser = null }) {
  const guildSettings = settings || (await db.guilds.get(guildId).catch(() => ({})));
  const isWelcome = type !== 'farewell';
  const cfg = isWelcome ? (guildSettings?.welcome || {}) : (guildSettings?.farewell || {});
  const targetChannelId = channelId || cfg.channelId;

  if (!targetChannelId) {
    throw new Error(`Please select a ${isWelcome ? 'Welcome' : 'Farewell'} destination channel before testing.`);
  }

  let botManager = null;
  try {
    botManager = require('../bot/BotManager').botManager;
  } catch {}

  let liveGuild = null;
  if (botManager?.clients) {
    for (const [, client] of botManager.clients.entries()) {
      if (client?.isReady?.() && client.guilds.cache.has(guildId)) {
        liveGuild = client.guilds.cache.get(guildId);
        break;
      }
    }
  }

  const ctx = {
    userId: sampleUser?.id || '',
    userMention: sampleUser?.id ? `<@${sampleUser.id}>` : '@SampleMember',
    username: sampleUser?.username || 'SampleMember',
    userTag: sampleUser?.tag || sampleUser?.username || 'SampleMember',
    userAvatar: sampleUser?.avatarUrl || 'https://cdn.discordapp.com/embed/avatars/0.png',
    serverName: liveGuild?.name || guildSettings?.name || 'Discord Server',
    serverIconUrl: liveGuild && typeof liveGuild.iconURL === 'function' ? (liveGuild.iconURL({ extension: 'png', size: 256 }) || '') : '',
    memberCount: liveGuild?.memberCount ?? 128,
    inviterMention: '@Admin',
    inviterTag: 'Admin',
    inviterCount: 12,
    inviteCode: 'omnibots'
  };

  const built = await buildGreetingPayload({ type: isWelcome ? 'welcome' : 'farewell', cfg, ctx, isTest: true });

  if (liveGuild) {
    const channel = await resolveTargetChannel(liveGuild, targetChannelId);
    if (channel) {
      const perm = checkChannelPermissions(channel, liveGuild, {
        needsEmbed: built.needsEmbed,
        needsAttach: built.needsAttach
      });
      if (!perm.ok) {
        throw new Error(`Missing permissions [${perm.missing.join(', ')}] in #${channel.name || targetChannelId}`);
      }
      await channel.send(built.payload);
      return { delivered: true, transport: 'gateway', mode: built.mode, channelId: targetChannelId };
    }
  }

  // REST Fallback (text / embed)
  let token = (process.env.DISCORD_TOKEN || '').trim();
  if (!token) {
    const bots = await db.managedBots.list().catch(() => []);
    for (const b of bots) {
      if (b.tokenEncrypted) {
        token = decrypt(b.tokenEncrypted) || '';
        if (token) break;
      }
    }
  }
  if (!token) {
    throw new Error('No online bot client or token available to deliver the test greeting.');
  }

  const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(token);
  const body = {
    ...(built.payload.content ? { content: built.payload.content } : {}),
    ...(built.payload.embeds ? { embeds: built.payload.embeds.map(e => (typeof e.toJSON === 'function' ? e.toJSON() : e)) } : {})
  };
  await rest.post(Routes.channelMessages(targetChannelId), { body });
  return { delivered: true, transport: 'rest', mode: built.mode, channelId: targetChannelId };
}

module.exports = {
  interpolateGreetingVars,
  resolveTargetChannel,
  checkChannelPermissions,
  buildGreetingPayload,
  sendWelcomeMessage,
  sendFarewellMessage,
  sendTestGreeting
};
