/**
 * OmniBots - Granular Audit & Event Logging System (Carl-bot / Dyno Style)
 * Supports 26 independent event keys stored in guild_log_configs across SQLite, MySQL & PostgreSQL,
 * safe timeout-guarded Audit Log lookups, ignored channels/roles filters, and inline Rich Embed templates.
 */

const { EmbedBuilder, PermissionsBitField, REST, Routes } = require('discord.js');
const { db } = require('../shared');
const { decrypt } = require('../shared/config');
const logger = require('../shared/utils/logger');

const LOG_EVENTS = [
  // Message Logs
  { key: 'message_delete', label: 'Message Deleted', category: 'Messages', legacyBucket: 'messageLogs', color: '#EF4444', icon: 'trash-2', desc: 'Logs deleted message content, author, and channel.' },
  { key: 'message_edit', label: 'Message Edited', category: 'Messages', legacyBucket: 'messageLogs', color: '#F59E0B', icon: 'pencil', desc: 'Logs before and after diff when a message is edited.' },
  { key: 'message_bulk_delete', label: 'Bulk Message Delete', category: 'Messages', legacyBucket: 'messageLogs', color: '#DC2626', icon: 'layers', desc: 'Logs purged/bulk-deleted message batches.' },

  // Member & Role Logs
  { key: 'member_join', label: 'Member Joined', category: 'Members & Roles', legacyBucket: 'memberLogs', color: '#10B981', icon: 'user-plus', desc: 'Logs joins, account age, and invite attribution.' },
  { key: 'member_leave', label: 'Member Left', category: 'Members & Roles', legacyBucket: 'memberLogs', color: '#EF4444', icon: 'user-minus', desc: 'Logs departures, join duration, and member count.' },
  { key: 'member_nickname', label: 'Nickname Changed', category: 'Members & Roles', legacyBucket: 'memberLogs', color: '#6366F1', icon: 'tag', desc: 'Logs member nickname updates.' },
  { key: 'member_role_add', label: 'Role Added to Member', category: 'Members & Roles', legacyBucket: 'memberLogs', color: '#10B981', icon: 'plus-circle', desc: 'Logs when a role is granted to a member.' },
  { key: 'member_role_remove', label: 'Role Removed from Member', category: 'Members & Roles', legacyBucket: 'memberLogs', color: '#F59E0B', icon: 'minus-circle', desc: 'Logs when a role is removed from a member.' },
  { key: 'member_ban', label: 'Member Banned', category: 'Members & Roles', legacyBucket: 'modLogs', color: '#DC2626', icon: 'ban', desc: 'Logs server bans with audit executor and reason.' },
  { key: 'member_unban', label: 'Member Unbanned', category: 'Members & Roles', legacyBucket: 'modLogs', color: '#10B981', icon: 'undo-2', desc: 'Logs when a ban is revoked.' },
  { key: 'member_timeout', label: 'Member Timed Out', category: 'Members & Roles', legacyBucket: 'modLogs', color: '#F59E0B', icon: 'clock', desc: 'Logs communication timeout grants and removals.' },

  // Voice Logs
  { key: 'voice_join', label: 'Voice Channel Joined', category: 'Voice', legacyBucket: 'voiceLogs', color: '#10B981', icon: 'mic', desc: 'Logs when a member joins a voice channel.' },
  { key: 'voice_leave', label: 'Voice Channel Left', category: 'Voice', legacyBucket: 'voiceLogs', color: '#EF4444', icon: 'mic-off', desc: 'Logs when a member disconnects from voice.' },
  { key: 'voice_move', label: 'Voice Channel Moved', category: 'Voice', legacyBucket: 'voiceLogs', color: '#F59E0B', icon: 'arrow-left-right', desc: 'Logs voice channel switches between rooms.' },
  { key: 'voice_mute_deafen', label: 'Voice Mute / Deafen', category: 'Voice', legacyBucket: 'voiceLogs', color: '#6366F1', icon: 'volume-x', desc: 'Logs server/self mute and deafen state changes.' },

  // Structure Logs
  { key: 'channel_create', label: 'Channel Created', category: 'Server Structure', legacyBucket: 'modLogs', color: '#10B981', icon: 'hash', desc: 'Logs newly created text, voice, or category channels.' },
  { key: 'channel_delete', label: 'Channel Deleted', category: 'Server Structure', legacyBucket: 'modLogs', color: '#EF4444', icon: 'folder-minus', desc: 'Logs deleted channels and categories.' },
  { key: 'channel_update', label: 'Channel Updated', category: 'Server Structure', legacyBucket: 'modLogs', color: '#6366F1', icon: 'settings-2', desc: 'Logs channel renames, topic changes, and slowmode edits.' },
  { key: 'role_create', label: 'Role Created', category: 'Server Structure', legacyBucket: 'modLogs', color: '#10B981', icon: 'shield-plus', desc: 'Logs newly created server roles.' },
  { key: 'role_delete', label: 'Role Deleted', category: 'Server Structure', legacyBucket: 'modLogs', color: '#EF4444', icon: 'shield-x', desc: 'Logs deleted server roles.' },
  { key: 'role_update', label: 'Role Updated', category: 'Server Structure', legacyBucket: 'modLogs', color: '#6366F1', icon: 'shield', desc: 'Logs role name, color, hoist, or permission updates.' },
  { key: 'server_update', label: 'Server Updated', category: 'Server Structure', legacyBucket: 'modLogs', color: '#6366F1', icon: 'building', desc: 'Logs server name, icon, vanity, or verification edits.' },

  // Moderation & App Logs
  { key: 'mod_kick', label: 'Member Kicked', category: 'Moderation & Apps', legacyBucket: 'modLogs', color: '#F97316', icon: 'user-x', desc: 'Logs kick actions triggered via moderation commands.' },
  { key: 'mod_warn', label: 'Member Warned', category: 'Moderation & Apps', legacyBucket: 'modLogs', color: '#F59E0B', icon: 'alert-triangle', desc: 'Logs warnings issued to members.' },
  { key: 'command_usage', label: 'Command Usage', category: 'Moderation & Apps', legacyBucket: 'modLogs', color: '#71717A', icon: 'terminal', desc: 'Logs slash and prefix command invocations.' },
  { key: 'form_application_event', label: 'Form & Application Event', category: 'Moderation & Apps', legacyBucket: 'modLogs', color: '#6366F1', icon: 'clipboard-check', desc: 'Logs new submissions, approvals, denials, and interviews.' }
];

const LOG_EVENT_MAP = Object.fromEntries(LOG_EVENTS.map(e => [e.key, e]));
const LOG_EVENT_KEYS = LOG_EVENTS.map(e => e.key);
const LOG_CATEGORIES = ['Messages', 'Members & Roles', 'Voice', 'Server Structure', 'Moderation & Apps'];

function isSafeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\/\S+$/i.test(url.trim());
}

/**
 * Safely resolve text channel with fetch fallback and SendMessages/EmbedLinks permission verification
 */
async function resolveLogChannel(guild, channelId) {
  if (!guild || !channelId) return null;
  const channel = guild.channels?.cache?.get(channelId) ||
    (typeof guild.channels?.fetch === 'function'
      ? await guild.channels.fetch(channelId).catch(() => null)
      : null);

  if (!channel || (typeof channel.isTextBased === 'function' && !channel.isTextBased())) {
    return null;
  }

  try {
    const me = guild.members?.me;
    if (me && typeof channel.permissionsFor === 'function') {
      const perms = channel.permissionsFor(me);
      if (perms) {
        const missing = [];
        if (!perms.has(PermissionsBitField.Flags.SendMessages)) missing.push('SendMessages');
        if (!perms.has(PermissionsBitField.Flags.EmbedLinks)) missing.push('EmbedLinks');
        if (missing.length > 0) {
          logger.warn(`Missing [${missing.join(', ')}] in log channel #${channel.name || channelId} (${channelId})`, 'EVENT_LOGGER');
          return null;
        }
      }
    }
  } catch {}

  return channel;
}

/**
 * Check Ignored Channels & Ignored Roles filters
 */
function isLogIgnored({ guildSettings, channelId = null, member = null }) {
  const logging = guildSettings?.logging || {};
  const ignoredChannels = Array.isArray(logging.ignoredChannels) ? logging.ignoredChannels : [];
  const ignoredRoles = Array.isArray(logging.ignoredRoles) ? logging.ignoredRoles : [];

  if (channelId && ignoredChannels.includes(String(channelId))) {
    return true;
  }
  if (member && ignoredRoles.length > 0 && member.roles?.cache) {
    for (const rid of ignoredRoles) {
      if (member.roles.cache.has(rid)) return true;
    }
  }
  return false;
}

/**
 * Timeout-guarded Audit Log executor lookup (never throws or hangs)
 */
async function fetchAuditExecutor(guild, auditActionType, targetId = null, timeoutMs = 2500) {
  if (!guild || typeof guild.fetchAuditLogs !== 'function') return null;
  try {
    const me = guild.members?.me;
    if (me && me.permissions && !me.permissions.has(PermissionsBitField.Flags.ViewAuditLog)) {
      return null;
    }
  } catch {}

  let timer;
  try {
    const logs = await Promise.race([
      guild.fetchAuditLogs({ type: auditActionType, limit: 5 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('audit_log_timeout')), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      })
    ]);
    if (!logs?.entries) return null;
    const now = Date.now();
    const matched = logs.entries.find(entry => {
      if (now - entry.createdTimestamp > 15000) return false;
      if (targetId && entry.target?.id && String(entry.target.id) !== String(targetId)) return false;
      return true;
    });
    return matched ? { executor: matched.executor || null, reason: matched.reason || '' } : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Build a clean Discord Embed using the inline Rich Embed Editor template when configured
 */
function buildLogEmbed({
  eventKey,
  guild = null,
  title = '',
  description = '',
  fields = [],
  author = null,
  color = null,
  footer = '',
  thumbnail = '',
  image = '',
  template = null
}) {
  const meta = LOG_EVENT_MAP[eventKey] || { label: eventKey, color: '#6366F1' };
  const tpl = template && typeof template === 'object' ? template : {};

  const serverName = guild?.name || 'Discord Server';
  const replaceTpl = (val) => String(val || '')
    .replace(/\{event_title\}/g, title || meta.label)
    .replace(/\{event_key\}/g, eventKey)
    .replace(/\{description\}/g, description || '')
    .replace(/\{server\}/g, serverName);

  const finalColor = /^#[0-9A-Fa-f]{6}$/.test(color || '')
    ? color
    : (/^#[0-9A-Fa-f]{6}$/.test(tpl.color || '') ? tpl.color : meta.color);

  const { createRichEmbed } = require('../bot/utils/embedBuilder');

  const finalTitle = tpl.title && tpl.title !== '{event_title}' ? replaceTpl(tpl.title) : (title || meta.label);
  const finalDesc = tpl.description && tpl.description !== '{description}'
    ? replaceTpl(tpl.description)
    : description;

  const resolvedAuthor = (author && author.name)
    ? {
        name: String(author.name),
        ...(isSafeHttpUrl(author.iconURL) ? { iconURL: author.iconURL } : {}),
        ...(isSafeHttpUrl(author.url || tpl.authorUrl) ? { url: author.url || tpl.authorUrl } : {})
      }
    : (tpl.authorName
        ? {
            name: replaceTpl(tpl.authorName),
            ...(isSafeHttpUrl(tpl.authorIconUrl) ? { iconURL: tpl.authorIconUrl } : {}),
            ...(isSafeHttpUrl(tpl.authorUrl) ? { url: tpl.authorUrl } : {})
          }
        : undefined);

  const finalThumb = isSafeHttpUrl(thumbnail) ? thumbnail : (isSafeHttpUrl(tpl.thumbnailUrl) ? tpl.thumbnailUrl : undefined);
  const finalImage = isSafeHttpUrl(image) ? image : (isSafeHttpUrl(tpl.imageUrl) ? tpl.imageUrl : undefined);

  const allFields = [];
  if (Array.isArray(fields)) {
    for (const f of fields) {
      if (f && f.name && f.value !== undefined) {
        allFields.push({
          name: String(f.name),
          value: String(f.value || '—'),
          inline: Boolean(f.inline)
        });
      }
    }
  }
  if (Array.isArray(tpl.fields)) {
    for (const tf of tpl.fields) {
      if (tf && tf.name && tf.value) {
        allFields.push({
          name: replaceTpl(tf.name),
          value: replaceTpl(tf.value),
          inline: Boolean(tf.inline)
        });
      }
    }
  }

  const footerText = footer || (tpl.footerText ? replaceTpl(tpl.footerText) : `${serverName} • Powered by OmniBots • ${eventKey}`);

  return createRichEmbed({
    guild,
    color: finalColor,
    author: resolvedAuthor,
    title: finalTitle,
    url: isSafeHttpUrl(tpl.titleUrl || tpl.url) ? (tpl.titleUrl || tpl.url) : undefined,
    description: finalDesc,
    thumbnail: finalThumb,
    image: finalImage,
    fields: allFields,
    footerText,
    footerIconURL: isSafeHttpUrl(tpl.footerIconUrl) ? tpl.footerIconUrl : undefined,
    timestamp: tpl.timestamp === false || tpl.timestamp === 'false' ? false : undefined,
    module: meta.category || 'Audit Logs',
    action: eventKey
  });
}

/**
 * Determine whether an eventKey is enabled and which channelId it routes to
 */
async function resolveEventRoute(guildId, eventKey, guildSettings = null) {
  const settings = guildSettings || (await db.guilds.get(guildId).catch(() => ({})));
  if (settings?.modules?.logging === false) {
    return { enabled: false, channelId: '' };
  }

  const meta = LOG_EVENT_MAP[eventKey];
  const cfg = await db.logConfigs.get(guildId, eventKey).catch(() => null);
  const logging = settings?.logging || {};
  const defaultChan = logging.defaultChannelId || logging.logChannelId || '';
  const legacyChan = meta?.legacyBucket ? (logging.splitChannels?.[meta.legacyBucket] || '') : '';

  if (cfg) {
    const channelId = cfg.channelId || legacyChan || defaultChan;
    return { enabled: Boolean(cfg.enabled && channelId), channelId, explicitRow: true };
  }

  // Legacy backward-compatibility when guild_log_configs has no explicit row yet
  if (logging.enabled !== false && (legacyChan || defaultChan)) {
    return { enabled: true, channelId: legacyChan || defaultChan, explicitRow: false };
  }

  return { enabled: false, channelId: '' };
}

/**
 * Main non-throwing log dispatcher used by all Discord gateway events and commands
 */
async function dispatchLogEvent({
  guild,
  eventKey,
  title = '',
  description = '',
  fields = [],
  author = null,
  color = null,
  footer = '',
  thumbnail = '',
  image = '',
  sourceChannelId = null,
  member = null,
  auditSummary = '',
  auditMeta = {}
}) {
  if (!guild || !eventKey) return { sent: false, reason: 'missing_context' };

  try {
    const guildSettings = await db.guilds.get(guild.id).catch(() => null);
    if (!guildSettings) return { sent: false, reason: 'no_settings' };

    if (isLogIgnored({ guildSettings, channelId: sourceChannelId, member })) {
      return { sent: false, reason: 'ignored' };
    }

    const route = await resolveEventRoute(guild.id, eventKey, guildSettings);
    if (!route.enabled || !route.channelId) {
      return { sent: false, reason: 'disabled_or_no_channel' };
    }

    const logChannel = await resolveLogChannel(guild, route.channelId);
    if (!logChannel) {
      return { sent: false, reason: 'channel_unreachable' };
    }

    const embed = buildLogEmbed({
      eventKey,
      guild,
      title,
      description,
      fields,
      author,
      color,
      footer,
      thumbnail,
      image,
      template: guildSettings.logging?.embedTemplate
    });

    await logChannel.send({ embeds: [embed] });

    if (auditSummary || title || description) {
      await db.auditLogs.log(
        guild.id,
        eventKey.toUpperCase(),
        (auditSummary || title || description).slice(0, 240),
        auditMeta
      ).catch(() => {});
    }

    return { sent: true, channelId: route.channelId };
  } catch (err) {
    logger.warn(`Failed dispatching log event [${eventKey}] in guild ${guild.id}: ${err.message}`, 'EVENT_LOGGER');
    return { sent: false, reason: err.message };
  }
}

/**
 * Send a test log embed directly from the dashboard (Gateway client or REST fallback)
 */
async function sendTestLogEvent({ guildId, eventKey = 'member_join', channelId = '', settings = null }) {
  const guildSettings = settings || (await db.guilds.get(guildId).catch(() => ({})));
  const meta = LOG_EVENT_MAP[eventKey] || LOG_EVENTS[0];
  const cfg = await db.logConfigs.get(guildId, meta.key).catch(() => null);
  const targetChannelId = channelId || cfg?.channelId || guildSettings?.logging?.defaultChannelId || guildSettings?.logging?.logChannelId;

  if (!targetChannelId) {
    throw new Error('Select a target log channel or Default Log Channel first.');
  }

  const embed = buildLogEmbed({
    eventKey: meta.key,
    title: `Test Log: ${meta.label}`,
    description: `This is a test audit event triggered from the OmniBots dashboard for \`${meta.key}\`.`,
    fields: [
      { name: 'Event Key', value: `\`${meta.key}\``, inline: true },
      { name: 'Category', value: meta.category, inline: true }
    ],
    footer: `OmniBots • Test Log (${meta.key})`,
    template: guildSettings?.logging?.embedTemplate
  });

  // Try live gateway client first
  let botManager = null;
  try {
    botManager = require('../bot/BotManager').botManager;
  } catch {}

  if (botManager?.clients) {
    for (const [, client] of botManager.clients.entries()) {
      if (!client?.isReady?.() || !client.guilds.cache.has(guildId)) continue;
      const guild = client.guilds.cache.get(guildId);
      const ch = await resolveLogChannel(guild, targetChannelId);
      if (ch) {
        await ch.send({ embeds: [embed] });
        return { delivered: true, transport: 'gateway', channelId: targetChannelId };
      }
    }
  }

  // REST Fallback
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
  if (!token) throw new Error('No online bot client or token available to deliver the test log.');

  const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(token);
  await rest.post(Routes.channelMessages(targetChannelId), { body: { embeds: [embed.toJSON()] } });
  return { delivered: true, transport: 'rest', channelId: targetChannelId };
}

module.exports = {
  LOG_EVENTS,
  LOG_EVENT_MAP,
  LOG_EVENT_KEYS,
  LOG_CATEGORIES,
  isLogIgnored,
  resolveLogChannel,
  fetchAuditExecutor,
  buildLogEmbed,
  resolveEventRoute,
  dispatchLogEvent,
  sendTestLogEvent
};
