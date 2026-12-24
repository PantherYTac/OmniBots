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
  { key: 'form_application_event', label: 'Form & Application Event', category: 'Moderation & Apps', legacyBucket: 'modLogs', color: '#6366F1', icon: 'clipboard-check', desc: 'Logs new submissions, approvals, denials, and interviews.' },
  { key: 'autorole_assign', label: 'AutoRole Assigned', category: 'Members & Roles', legacyBucket: 'memberLogs', color: '#10B981', icon: 'user-check', desc: 'Logs automatic role assignments when members join.' }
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
 * Timeout-guarded Audit Log executor lookup (8s default, never throws or hangs)
 */
async function fetchAuditExecutor(guild, auditActionType, targetId = null, timeoutMs = 8000) {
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

  const footerText = footer || (tpl.footerText ? replaceTpl(tpl.footerText) : `${serverName} • ${eventKey}`);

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
    description: `This is a test audit event for \`${meta.key}\`.`,
    fields: [
      { name: 'Event Key', value: `\`${meta.key}\``, inline: true },
      { name: 'Category', value: meta.category, inline: true }
    ],
    footer: `Test Log (${meta.key})`,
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

const VERIFICATION_LEVEL_NAMES = {
  0: 'None',
  1: 'Low',
  2: 'Medium',
  3: 'High',
  4: 'Very High'
};

function clampField(str, max = 1024) {
  const s = String(str ?? '').trim();
  if (!s) return '—';
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

function formatVerificationLevel(lvl) {
  if (lvl === undefined || lvl === null) return '*Unknown*';
  return VERIFICATION_LEVEL_NAMES[lvl] || String(lvl);
}

function toPermissionNames(perms) {
  try {
    if (!perms) return [];
    if (typeof perms.toArray === 'function') return perms.toArray();
    const bitfield = typeof perms === 'bigint' || typeof perms === 'number' || typeof perms === 'string'
      ? new PermissionsBitField(BigInt(perms))
      : new PermissionsBitField(perms.bitfield || 0n);
    return bitfield.toArray();
  } catch {
    return [];
  }
}

function diffPermissionBitfields(oldPerms, newPerms) {
  const oldSet = new Set(toPermissionNames(oldPerms));
  const newSet = new Set(toPermissionNames(newPerms));
  const added = [...newSet].filter(p => !oldSet.has(p)).sort();
  const removed = [...oldSet].filter(p => !newSet.has(p)).sort();
  return { added, removed };
}

function formatOverwriteTarget(id, overwrite, guild) {
  const isRole = overwrite?.type === 0 || (guild?.roles?.cache && guild.roles.cache.has(id));
  return isRole ? `<@&${id}>` : `<@${id}>`;
}

function diffPermissionOverwrites(oldChannel, newChannel) {
  const oldMap = oldChannel?.permissionOverwrites?.cache;
  const newMap = newChannel?.permissionOverwrites?.cache;
  if (!oldMap || !newMap) return [];

  const allIds = new Set([...oldMap.keys(), ...newMap.keys()]);
  const lines = [];
  const guild = newChannel.guild || oldChannel.guild;

  for (const id of allIds) {
    const oldOw = oldMap.get(id);
    const newOw = newMap.get(id);
    const target = formatOverwriteTarget(id, newOw || oldOw, guild);

    if (!oldOw && newOw) {
      const allowNames = toPermissionNames(newOw.allow);
      const denyNames = toPermissionNames(newOw.deny);
      const parts = [];
      if (allowNames.length) parts.push(`Allow +${allowNames.join(', ')}`);
      if (denyNames.length) parts.push(`Deny +${denyNames.join(', ')}`);
      lines.push(`${target} *(added)*: ${parts.length ? parts.join(' | ') : 'Default'}`);
    } else if (oldOw && !newOw) {
      lines.push(`${target} *(removed)*`);
    } else if (oldOw && newOw) {
      const allowDiff = diffPermissionBitfields(oldOw.allow, newOw.allow);
      const denyDiff = diffPermissionBitfields(oldOw.deny, newOw.deny);
      const parts = [];
      if (allowDiff.added.length) parts.push(`Allow +${allowDiff.added.join(', ')}`);
      if (allowDiff.removed.length) parts.push(`Allow -${allowDiff.removed.join(', ')}`);
      if (denyDiff.added.length) parts.push(`Deny +${denyDiff.added.join(', ')}`);
      if (denyDiff.removed.length) parts.push(`Deny -${denyDiff.removed.join(', ')}`);
      if (parts.length > 0) {
        lines.push(`${target}: ${parts.join(' | ')}`);
      }
    }
  }
  return lines;
}

function buildMessageEditDiff(oldMessage, newMessage) {
  const oldContent = oldMessage?.content ?? '';
  const newContent = newMessage?.content ?? '';
  const contentChanged = oldContent !== newContent;

  const oldAttMap = new Map();
  if (oldMessage?.attachments?.values) {
    for (const a of oldMessage.attachments.values()) {
      oldAttMap.set(String(a.id || a.url), a.name || a.url || 'attachment');
    }
  }
  const newAttMap = new Map();
  if (newMessage?.attachments?.values) {
    for (const a of newMessage.attachments.values()) {
      newAttMap.set(String(a.id || a.url), a.name || a.url || 'attachment');
    }
  }
  const addedAtt = [...newAttMap.entries()].filter(([k]) => !oldAttMap.has(k)).map(([, v]) => v);
  const removedAtt = [...oldAttMap.entries()].filter(([k]) => !newAttMap.has(k)).map(([, v]) => v);
  const attChanged = addedAtt.length > 0 || removedAtt.length > 0;

  if (!contentChanged && !attChanged) return null;

  const fields = [];
  if (contentChanged) {
    fields.push({ name: 'Before', value: clampField(oldContent || '*[Not cached / Empty]*'), inline: false });
    fields.push({ name: 'After', value: clampField(newContent || '*[Empty]*'), inline: false });
  }
  if (attChanged) {
    const parts = [];
    if (addedAtt.length) parts.push(`Added: ${addedAtt.join(', ')}`);
    if (removedAtt.length) parts.push(`Removed: ${removedAtt.join(', ')}`);
    fields.push({ name: 'Attachments', value: clampField(parts.join('\n')), inline: false });
  }
  return fields;
}

function buildChannelUpdateDiff(oldChannel, newChannel) {
  const changes = [];
  if (oldChannel.name !== newChannel.name) {
    changes.push({ name: 'Name', value: clampField(`\`${oldChannel.name}\` -> \`${newChannel.name}\``), inline: true });
  }
  if ((oldChannel.topic || '') !== (newChannel.topic || '')) {
    changes.push({ name: 'Topic', value: clampField(`**Before:** ${oldChannel.topic || '*None*'}\n**After:** ${newChannel.topic || '*None*'}`), inline: false });
  }
  if ((oldChannel.rateLimitPerUser || 0) !== (newChannel.rateLimitPerUser || 0)) {
    changes.push({ name: 'Slowmode', value: `${oldChannel.rateLimitPerUser || 0}s -> ${newChannel.rateLimitPerUser || 0}s`, inline: true });
  }
  if (Boolean(oldChannel.nsfw) !== Boolean(newChannel.nsfw)) {
    changes.push({ name: 'NSFW', value: `${oldChannel.nsfw ? 'Yes' : 'No'} -> ${newChannel.nsfw ? 'Yes' : 'No'}`, inline: true });
  }
  if ((oldChannel.parentId || '') !== (newChannel.parentId || '')) {
    const oldParent = oldChannel.parent?.name || (oldChannel.parentId ? `<#${oldChannel.parentId}>` : '*None*');
    const newParent = newChannel.parent?.name || (newChannel.parentId ? `<#${newChannel.parentId}>` : '*None*');
    changes.push({ name: 'Category', value: clampField(`${oldParent} -> ${newParent}`), inline: true });
  }
  if (oldChannel.bitrate !== newChannel.bitrate && (oldChannel.bitrate || newChannel.bitrate)) {
    const ob = oldChannel.bitrate ? `${Math.round(oldChannel.bitrate / 1000)}kbps` : '*Default*';
    const nb = newChannel.bitrate ? `${Math.round(newChannel.bitrate / 1000)}kbps` : '*Default*';
    changes.push({ name: 'Bitrate', value: `${ob} -> ${nb}`, inline: true });
  }
  if ((oldChannel.userLimit ?? 0) !== (newChannel.userLimit ?? 0)) {
    changes.push({ name: 'User Limit', value: `${oldChannel.userLimit || 'Unlimited'} -> ${newChannel.userLimit || 'Unlimited'}`, inline: true });
  }
  const owLines = diffPermissionOverwrites(oldChannel, newChannel);
  if (owLines.length > 0) {
    changes.push({ name: 'Permission Overwrites', value: clampField(owLines.join('\n')), inline: false });
  }
  return changes;
}

function buildRoleUpdateDiff(oldRole, newRole) {
  const changes = [];
  if (oldRole.name !== newRole.name) {
    changes.push({ name: 'Name', value: clampField(`\`${oldRole.name}\` -> \`${newRole.name}\``), inline: true });
  }
  if (oldRole.hexColor !== newRole.hexColor) {
    changes.push({ name: 'Color', value: `\`${oldRole.hexColor}\` -> \`${newRole.hexColor}\``, inline: true });
  }
  if (Boolean(oldRole.hoist) !== Boolean(newRole.hoist)) {
    changes.push({ name: 'Hoisted', value: `${oldRole.hoist ? 'Yes' : 'No'} -> ${newRole.hoist ? 'Yes' : 'No'}`, inline: true });
  }
  if (Boolean(oldRole.mentionable) !== Boolean(newRole.mentionable)) {
    changes.push({ name: 'Mentionable', value: `${oldRole.mentionable ? 'Yes' : 'No'} -> ${newRole.mentionable ? 'Yes' : 'No'}`, inline: true });
  }
  if (oldRole.position !== newRole.position) {
    changes.push({ name: 'Position', value: `${oldRole.position ?? '—'} -> ${newRole.position ?? '—'}`, inline: true });
  }
  if (oldRole.permissions?.bitfield !== newRole.permissions?.bitfield) {
    const { added, removed } = diffPermissionBitfields(oldRole.permissions, newRole.permissions);
    if (added.length > 0) {
      changes.push({ name: 'Permissions Added', value: clampField(added.join(', ')), inline: false });
    }
    if (removed.length > 0) {
      changes.push({ name: 'Permissions Removed', value: clampField(removed.join(', ')), inline: false });
    }
  }
  return changes;
}

function buildServerUpdateDiff(oldGuild, newGuild) {
  const changes = [];
  if (oldGuild.name !== newGuild.name) {
    changes.push({ name: 'Server Name', value: clampField(`\`${oldGuild.name}\` -> \`${newGuild.name}\``), inline: false });
  }
  if ((oldGuild.description || '') !== (newGuild.description || '')) {
    changes.push({ name: 'Description', value: clampField(`**Before:** ${oldGuild.description || '*None*'}\n**After:** ${newGuild.description || '*None*'}`), inline: false });
  }
  if (oldGuild.verificationLevel !== newGuild.verificationLevel) {
    changes.push({
      name: 'Verification Level',
      value: `${formatVerificationLevel(oldGuild.verificationLevel)} -> ${formatVerificationLevel(newGuild.verificationLevel)}`,
      inline: true
    });
  }
  if ((oldGuild.afkChannelId || '') !== (newGuild.afkChannelId || '')) {
    const o = oldGuild.afkChannelId ? `<#${oldGuild.afkChannelId}>` : '*None*';
    const n = newGuild.afkChannelId ? `<#${newGuild.afkChannelId}>` : '*None*';
    changes.push({ name: 'AFK Channel', value: `${o} -> ${n}`, inline: true });
  }
  if ((oldGuild.afkTimeout || 0) !== (newGuild.afkTimeout || 0)) {
    changes.push({ name: 'AFK Timeout', value: `${oldGuild.afkTimeout || 0}s -> ${newGuild.afkTimeout || 0}s`, inline: true });
  }
  if ((oldGuild.systemChannelId || '') !== (newGuild.systemChannelId || '')) {
    const o = oldGuild.systemChannelId ? `<#${oldGuild.systemChannelId}>` : '*None*';
    const n = newGuild.systemChannelId ? `<#${newGuild.systemChannelId}>` : '*None*';
    changes.push({ name: 'System Channel', value: `${o} -> ${n}`, inline: true });
  }
  if (oldGuild.vanityURLCode !== newGuild.vanityURLCode) {
    changes.push({ name: 'Vanity URL', value: `${oldGuild.vanityURLCode || '*None*'} -> ${newGuild.vanityURLCode || '*None*'}`, inline: true });
  }
  if (oldGuild.icon !== newGuild.icon) {
    changes.push({ name: 'Server Icon', value: `${oldGuild.icon ? 'Previous Icon' : '*None*'} -> ${newGuild.icon ? 'Updated Icon' : '*Removed*'}`, inline: true });
  }
  if (oldGuild.banner !== newGuild.banner) {
    changes.push({ name: 'Server Banner', value: `${oldGuild.banner ? 'Previous Banner' : '*None*'} -> ${newGuild.banner ? 'Updated Banner' : '*Removed*'}`, inline: true });
  }
  return changes;
}

function buildVoiceUpdateDiff(oldState, newState) {
  const move = oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId
    ? { from: oldState.channel || `<#${oldState.channelId}>`, to: newState.channel || `<#${newState.channelId}>` }
    : null;
  const audioChanges = [];
  if (oldState.serverMute !== newState.serverMute) {
    audioChanges.push({ name: 'Server Mute', value: `${oldState.serverMute ? 'On' : 'Off'} -> ${newState.serverMute ? 'On' : 'Off'}`, inline: true });
  }
  if (oldState.serverDeaf !== newState.serverDeaf) {
    audioChanges.push({ name: 'Server Deafen', value: `${oldState.serverDeaf ? 'On' : 'Off'} -> ${newState.serverDeaf ? 'On' : 'Off'}`, inline: true });
  }
  if (oldState.selfMute !== newState.selfMute) {
    audioChanges.push({ name: 'Self Mute', value: `${oldState.selfMute ? 'On' : 'Off'} -> ${newState.selfMute ? 'On' : 'Off'}`, inline: true });
  }
  if (oldState.selfDeaf !== newState.selfDeaf) {
    audioChanges.push({ name: 'Self Deafen', value: `${oldState.selfDeaf ? 'On' : 'Off'} -> ${newState.selfDeaf ? 'On' : 'Off'}`, inline: true });
  }
  return { move, audioChanges, hasServerMod: oldState.serverMute !== newState.serverMute || oldState.serverDeaf !== newState.serverDeaf };
}

module.exports = {
  LOG_EVENTS,
  LOG_EVENT_MAP,
  LOG_EVENT_KEYS,
  LOG_CATEGORIES,
  isLogIgnored,
  resolveLogChannel,
  fetchAuditExecutor,
  clampField,
  diffPermissionBitfields,
  diffPermissionOverwrites,
  buildMessageEditDiff,
  buildChannelUpdateDiff,
  buildRoleUpdateDiff,
  buildServerUpdateDiff,
  buildVoiceUpdateDiff,
  buildLogEmbed,
  resolveEventRoute,
  dispatchLogEvent,
  sendTestLogEvent
};
