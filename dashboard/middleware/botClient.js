/**
 * Discord REST / Bot Client Bridge
 * Works seamlessly whether Dashboard and Bot are in the same process or separate workers
 */

const { REST, Routes, ChannelType, ButtonStyle } = require('discord.js');
const logger = require('../../shared/utils/logger');
const { botManager } = require('../../bot/BotManager');

let inProcessClient = null;
let restGuildsCache = { items: null, expiresAt: 0 };
let restGuildsInFlight = null;

function setInProcessClient(client) {
  inProcessClient = client;
}

function getActiveClients() {
  const seen = new Set();
  const list = [];
  if (inProcessClient && !seen.has(inProcessClient)) {
    seen.add(inProcessClient);
    list.push(inProcessClient);
  }
  for (const client of botManager.clients.values()) {
    if (client && !seen.has(client)) {
      seen.add(client);
      list.push(client);
    }
  }
  return list;
}

function isClientReady(client) {
  if (!client) return false;
  if (typeof client.isReady === 'function') return Boolean(client.isReady());
  return Boolean(client.user && client.guilds?.cache);
}

function withFetchTimeout(promise, ms = 5000) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function getGuildFromClientCache(client, guildId) {
  if (!client?.guilds?.cache) return null;
  const gid = String(guildId ?? '').trim();
  if (!gid) return null;
  const direct = client.guilds.cache.get(gid);
  if (direct) return direct;
  if (typeof client.guilds.cache.values === 'function') {
    for (const g of client.guilds.cache.values()) {
      if (g && String(g.id) === gid) return g;
    }
  }
  return null;
}

function getBotConnectionState(configuredBots = []) {
  const clients = getActiveClients();
  const readyClients = clients.filter(isClientReady);
  const connectingClients = clients.filter(c => !isClientReady(c));
  const hasStartingMeta = Array.from(botManager.botMeta?.values?.() || []).some(m => m && m.status === 'starting');
  const hasEnabledConfigured = Array.isArray(configuredBots) && configuredBots.some(b => b && b.enabled !== false && b.status !== 'stopped');
  return {
    totalClients: clients.length,
    anyReady: readyClients.length > 0,
    anyConnecting: connectingClients.length > 0 || hasStartingMeta || (readyClients.length === 0 && hasEnabledConfigured),
    readyClients
  };
}

function getClientForGuild(guildId) {
  const gid = String(guildId ?? '').trim();
  const clients = getActiveClients();
  for (const client of clients) {
    if (gid && getGuildFromClientCache(client, gid)) {
      return client;
    }
  }
  return clients.find(isClientReady) || inProcessClient || botManager.getPrimaryClient();
}

function getRestClients() {
  const restOpts = { version: '10', timeout: 8000, retries: 1 };
  const tokens = new Set();
  const rests = [];
  const addToken = (tok) => {
    const clean = String(tok || '').trim();
    if (!clean || tokens.has(clean)) return;
    tokens.add(clean);
    rests.push(new REST(restOpts).setToken(clean));
  };

  for (const client of getActiveClients()) {
    if (client?.token) addToken(client.token);
  }
  const primary = botManager.getPrimaryClient();
  if (primary?.token) addToken(primary.token);
  if (process.env.DISCORD_TOKEN) addToken(process.env.DISCORD_TOKEN);
  return rests;
}

function getRest() {
  const rests = getRestClients();
  return rests[0] || null;
}

function discordSignal() {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(8000)
    : undefined;
}

/**
 * Check if any active managed bot is present in a guild.
 * Always normalizes guildId to string, scans every BotManager client,
 * and falls back to client.guilds.fetch(gid) with a 5-second timeout guard.
 */
async function isBotInGuild(guildId) {
  const gid = String(guildId ?? '').trim();
  if (!gid) return false;

  const clients = getActiveClients();

  // 1. Check in-memory cache across all managed clients
  for (const client of clients) {
    if (getGuildFromClientCache(client, gid)) {
      return true;
    }
  }

  // 2. Fallback fetch on ready gateway clients (5s timeout guard per client)
  for (const client of clients) {
    if (!isClientReady(client) || typeof client.guilds?.fetch !== 'function') continue;
    try {
      const fetched = await withFetchTimeout(client.guilds.fetch(gid).catch(() => null), 5000);
      if (fetched && String(fetched.id) === gid) return true;
    } catch {}
  }

  // 3. Fallback Discord REST check across all unique active tokens
  for (const rest of getRestClients()) {
    try {
      const g = await rest.get(Routes.guild(gid), { signal: discordSignal() });
      if (g && String(g.id) === gid) return true;
    } catch {}
  }

  return false;
}

/**
 * Fetch text channels for a guild
 */
async function getGuildChannels(guildId) {
  const client = getClientForGuild(guildId);
  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(guildId);
    if (guild) {
      return guild.channels.cache
        .filter(c => c.isTextBased())
        .map(c => ({ id: c.id, name: c.name, type: c.type }));
    }
  }

  try {
    const rest = getRest();
    if (!rest) return [];
    const channels = await rest.get(Routes.guildChannels(guildId), { signal: discordSignal() });
    return channels
      .filter(c => c.type === ChannelType.GuildText || c.type === 0)
      .map(c => ({ id: c.id, name: c.name, type: c.type }));
  } catch (err) {
    logger.error(`Error fetching channels for guild ${guildId}`, err, 'DASHBOARD_API');
    return [];
  }
}

/**
 * Fetch categories for a guild
 */
async function getGuildCategories(guildId) {
  const client = getClientForGuild(guildId);
  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(guildId);
    if (guild) {
      return guild.channels.cache
        .filter(c => c.type === ChannelType.GuildCategory)
        .map(c => ({ id: c.id, name: c.name }));
    }
  }

  try {
    const rest = getRest();
    if (!rest) return [];
    const channels = await rest.get(Routes.guildChannels(guildId), { signal: discordSignal() });
    return channels
      .filter(c => c.type === ChannelType.GuildCategory || c.type === 4)
      .map(c => ({ id: c.id, name: c.name }));
  } catch (err) {
    return [];
  }
}

/**
 * Fetch roles for a guild
 */
async function getGuildRoles(guildId) {
  const client = getClientForGuild(guildId);
  const toHex = (c) => (c && Number(c) > 0 ? `#${Number(c).toString(16).padStart(6, '0')}` : '#71717A');

  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(guildId);
    if (guild) {
      return guild.roles.cache
        .filter(r => r.id !== guild.id && !r.managed)
        .sort((a, b) => b.position - a.position)
        .map(r => ({
          id: r.id,
          name: r.name,
          color: r.color,
          colorHex: toHex(r.color),
          position: r.position,
          managed: Boolean(r.managed)
        }));
    }
  }

  try {
    const rest = getRest();
    if (!rest) return [];
    const roles = await rest.get(Routes.guildRoles(guildId), { signal: discordSignal() });
    return roles
      .filter(r => r.id !== guildId && !r.managed)
      .sort((a, b) => b.position - a.position)
      .map(r => ({
        id: r.id,
        name: r.name,
        color: r.color,
        colorHex: toHex(r.color),
        position: r.position,
        managed: Boolean(r.managed)
      }));
  } catch (err) {
    logger.error(`Error fetching roles for guild ${guildId}`, err, 'DASHBOARD_API');
    return [];
  }
}

/**
 * Fetch custom static & animated emojis for a guild from the active bot instance
 * (with REST fallback if gateway cache isn't ready).
 */
async function getGuildEmojis(guildId) {
  const { getEmojiImageUrl } = require('../../bot/utils/emojiHelper');
  const gid = String(guildId ?? '').trim();
  const client = getClientForGuild(gid);

  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(gid) ||
      (typeof client.guilds.fetch === 'function' ? await withFetchTimeout(client.guilds.fetch(gid).catch(() => null), 5000) : null);
    if (guild && guild.emojis) {
      let collection = guild.emojis.cache;
      if (!collection || collection.size === 0) {
        if (typeof guild.emojis.fetch === 'function') {
          const fetched = await withFetchTimeout(guild.emojis.fetch().catch(() => null), 5000);
          if (fetched) collection = fetched;
          else collection = guild.emojis.cache;
        }
      }
      if (collection && typeof collection.values === 'function') {
        const list = [];
        for (const e of collection.values()) {
          if (!e || e.available === false) continue;
          const animated = Boolean(e.animated);
          const id = String(e.id);
          const name = String(e.name || 'emoji');
          list.push({
            id,
            name,
            animated,
            url: typeof e.imageURL === 'function' ? e.imageURL({ size: 48 }) : getEmojiImageUrl(id, animated, 48),
            formatted: typeof e.toString === 'function' ? e.toString() : `<${animated ? 'a' : ''}:${name}:${id}>`
          });
        }
        return list.sort((a, b) => a.name.localeCompare(b.name));
      }
    }
  }

  try {
    const rest = getRest();
    if (!rest) return [];
    const emojis = await rest.get(Routes.guildEmojis(gid), { signal: discordSignal() });
    if (!Array.isArray(emojis)) return [];
    return emojis
      .filter(e => e && e.available !== false && e.id)
      .map(e => {
        const animated = Boolean(e.animated);
        const id = String(e.id);
        const name = String(e.name || 'emoji');
        return {
          id,
          name,
          animated,
          url: getEmojiImageUrl(id, animated, 48),
          formatted: `<${animated ? 'a' : ''}:${name}:${id}>`
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    logger.warn(`Error fetching emojis for guild ${gid}: ${err.message}`, 'DASHBOARD_API');
    return [];
  }
}

/**
 * Return bot role hierarchy & ManageRoles permission status for a guild
 */
function getBotRoleInfo(guildId) {
  const client = getClientForGuild(guildId);
  if (!client?.guilds?.cache) {
    return { ready: false, botHighestPosition: null, canManageRoles: null };
  }
  const guild = client.guilds.cache.get(String(guildId));
  const me = guild?.members?.me;
  if (!me) {
    return { ready: false, botHighestPosition: null, canManageRoles: null };
  }
  const highest = typeof me.roles?.highest?.position === 'number' ? me.roles.highest.position : null;
  let canManageRoles = null;
  try {
    const { PermissionsBitField } = require('discord.js');
    if (me.permissions && typeof me.permissions.has === 'function') {
      canManageRoles = me.permissions.has(PermissionsBitField.Flags.ManageRoles);
    }
  } catch {}
  return { ready: true, botHighestPosition: highest, canManageRoles };
}

/**
 * Fetch guild member count and details (including high-res iconUrl)
 */
async function getGuildDetails(guildId) {
  const client = getClientForGuild(guildId);
  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(guildId);
    if (guild) {
      return {
        id: guild.id,
        name: guild.name,
        icon: guild.icon,
        iconUrl: guild.iconURL ? guild.iconURL({ extension: 'png', size: 256 }) : (guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=256` : null),
        memberCount: guild.memberCount
      };
    }
  }

  try {
    const rest = getRest();
    if (!rest) return null;
    const g = await rest.get(Routes.guild(guildId), {
      query: new URLSearchParams({ with_counts: 'true' }),
      signal: discordSignal()
    });
    return {
      id: g.id,
      name: g.name,
      icon: g.icon,
      iconUrl: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=256` : null,
      memberCount: g.approximate_member_count || 0
    };
  } catch {
    return null;
  }
}

function isMessageMissingError(err) {
  if (!err) return false;
  const code = Number(err.code || err.rawError?.code || 0);
  const status = Number(err.status || err.httpStatus || 0);
  const msg = String(err.message || err.rawError?.message || '');
  return code === 10008 || status === 404 || /unknown message/i.test(msg);
}

/**
 * Safely edit a live Discord message via Gateway (preferred) or REST API.
 * When the original message was deleted (10008 / 404) and resendFn is provided,
 * automatically posts a fresh copy so the caller can persist the new message ID.
 */
async function editDiscordMessage({ guildId, channelId, messageId, gatewayPayload, restBody, resendFn = null }) {
  if (!channelId || !messageId) {
    return { updated: false, messageDeleted: false, warning: 'No published Discord message linked yet.' };
  }

  const tryAutoResend = async () => {
    if (typeof resendFn !== 'function') {
      return {
        updated: false,
        messageDeleted: true,
        warning: 'Original Discord message was deleted or no longer exists. Use Publish / Re-send to post a fresh copy.'
      };
    }
    try {
      const fresh = await resendFn();
      if (fresh && fresh.id) {
        return {
          updated: true,
          resent: true,
          messageDeleted: true,
          newMessageId: String(fresh.id),
          messageId: String(fresh.id),
          channelId: String(fresh.channelId || channelId),
          warning: 'Original Discord message was deleted; posted a fresh updated copy and saved the new message ID.'
        };
      }
      return {
        updated: false,
        messageDeleted: true,
        warning: 'Original Discord message was deleted and auto re-send did not return a message ID.'
      };
    } catch (resendErr) {
      return {
        updated: false,
        messageDeleted: true,
        warning: `Original Discord message was deleted and auto re-send failed: ${resendErr.message}`
      };
    }
  };

  const client = guildId ? getClientForGuild(guildId) : null;
  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(String(guildId));
    const channel = guild?.channels.cache.get(String(channelId)) ||
      (guild && typeof guild.channels.fetch === 'function' ? await guild.channels.fetch(String(channelId)).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      try {
        const msg = await channel.messages.fetch(String(messageId));
        await msg.edit(gatewayPayload);
        return { updated: true, messageDeleted: false, transport: 'gateway', messageId: msg.id };
      } catch (err) {
        if (isMessageMissingError(err)) {
          return tryAutoResend();
        }
        return {
          updated: false,
          messageDeleted: false,
          warning: `Could not update live Discord message: ${err.message}`
        };
      }
    }
  }

  const rest = getRest();
  if (!rest) {
    return {
      updated: false,
      messageDeleted: false,
      warning: 'Changes saved to database, but bot token is not connected to update the live Discord message.'
    };
  }

  try {
    await rest.patch(Routes.channelMessage(String(channelId), String(messageId)), {
      body: restBody,
      signal: discordSignal()
    });
    return { updated: true, messageDeleted: false, transport: 'rest', messageId: String(messageId) };
  } catch (err) {
    if (isMessageMissingError(err)) {
      return tryAutoResend();
    }
    return {
      updated: false,
      messageDeleted: false,
      warning: `Could not update live Discord message: ${err.message}`
    };
  }
}

function buildReactionPanelPayload(guildId, title, description, buttons, mode, { guildSettings = null, isPremium = false, liveGuild = null } = {}) {
  const { createRichEmbed } = require('../../bot/utils/embedBuilder');
  const { parseDiscordEmoji, toComponentEmoji } = require('../../bot/utils/emojiHelper');
  const client = getClientForGuild(guildId);
  const resolvedGuild = liveGuild || client?.guilds?.cache?.get(String(guildId)) || null;
  const resolvedMode = String(mode || 'normal');
  const isClassicReaction = resolvedMode === 'reaction';

  let embedDesc = String(description || '').trim();
  if (isClassicReaction && Array.isArray(buttons) && buttons.length > 0) {
    const lines = buttons.slice(0, 20).map(b => {
      const parsed = b.emoji ? parseDiscordEmoji(b.emoji, resolvedGuild) : null;
      const prefix = parsed ? `${parsed.formatted} ` : '';
      return `${prefix}<@&${b.roleId}> — ${String(b.label || 'Role').slice(0, 80)}`;
    });
    embedDesc = `${embedDesc ? `${embedDesc}\n\n` : ''}${lines.join('\n')}`;
  }

  const embed = createRichEmbed({
    guild: resolvedGuild,
    client,
    guildSettings,
    isPremium,
    title,
    description: embedDesc,
    color: '#5865F2',
    module: 'Reaction Roles',
    action: 'Role Panel',
    footer: isClassicReaction
      ? 'React below to assign or remove roles'
      : `Mode: ${resolvedMode.toUpperCase()} • Click to assign`
  });

  const actionComponents = isClassicReaction
    ? []
    : (buttons || []).slice(0, 5).map(b => {
        const comp = {
          type: 2, // BUTTON
          style: 2, // Secondary (Gray)
          label: String(b.label || 'Role').slice(0, 80),
          custom_id: `rr:${b.roleId}:${resolvedMode}:panel`
        };
        const safeEmoji = b.emoji ? toComponentEmoji(b.emoji, resolvedGuild) : undefined;
        if (safeEmoji) comp.emoji = safeEmoji;
        return comp;
      });

  const components = actionComponents.length > 0 ? [{ type: 1, components: actionComponents }] : [];
  return {
    embeds: [embed.toJSON()],
    components
  };
}

async function applyClassicReactions(msg, buttons, liveGuild) {
  if (!msg || typeof msg.react !== 'function' || !Array.isArray(buttons)) return;
  const { parseDiscordEmoji } = require('../../bot/utils/emojiHelper');
  for (const b of buttons.slice(0, 20)) {
    const parsed = b?.emoji ? parseDiscordEmoji(b.emoji, liveGuild) : null;
    if (!parsed || !parsed.reactionKey) continue;
    try {
      await msg.react(parsed.reactionKey);
    } catch (err) {
      logger.warn(`Skipped reaction emoji "${b.emoji}" on message ${msg.id}: ${err.message}`, 'REACTION_ROLE');
    }
  }
}

/**
 * Publish a reaction / button role panel to Discord
 */
async function publishReactionPanel(guildId, channelId, title, description, buttons, mode, options = {}) {
  const { ensureGuildEmojisFetched } = require('../../bot/utils/emojiHelper');
  const client = guildId ? getClientForGuild(guildId) : null;
  const liveGuild = client?.guilds?.cache?.get(String(guildId)) || null;
  if (liveGuild) {
    await ensureGuildEmojisFetched(liveGuild, buttons);
  }
  const body = buildReactionPanelPayload(guildId, title, description, buttons, mode, { ...options, liveGuild });
  if (liveGuild) {
    const channel = liveGuild.channels.cache.get(String(channelId)) ||
      (typeof liveGuild.channels.fetch === 'function' ? await liveGuild.channels.fetch(String(channelId)).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      const msg = await channel.send(body);
      if (String(mode || 'normal') === 'reaction') {
        await applyClassicReactions(msg, buttons, liveGuild);
      }
      return { id: msg.id, channelId: channel.id };
    }
  }
  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');
  const sent = await rest.post(Routes.channelMessages(channelId), { body, signal: discordSignal() });
  if (String(mode || 'normal') === 'reaction' && sent?.id) {
    const { parseDiscordEmoji } = require('../../bot/utils/emojiHelper');
    for (const b of (buttons || []).slice(0, 20)) {
      const parsed = b?.emoji ? parseDiscordEmoji(b.emoji, null) : null;
      if (!parsed) continue;
      const reactionStr = parsed.isCustom ? `${parsed.name}:${parsed.id}` : parsed.unicode;
      await rest.put(Routes.channelMessageOwnReaction(channelId, sent.id, reactionStr), { signal: discordSignal() }).catch(() => {});
    }
  }
  return sent;
}

/**
 * Update an existing live reaction / button role panel in Discord (with deleted-message auto re-send fallback)
 */
async function updateReactionPanelMessage(guildId, channelId, messageId, title, description, buttons, mode, options = {}) {
  const { ensureGuildEmojisFetched } = require('../../bot/utils/emojiHelper');
  const client = guildId ? getClientForGuild(guildId) : null;
  const liveGuild = client?.guilds?.cache?.get(String(guildId)) || null;
  if (liveGuild) {
    await ensureGuildEmojisFetched(liveGuild, buttons);
  }
  const body = buildReactionPanelPayload(guildId, title, description, buttons, mode, { ...options, liveGuild });
  const result = await editDiscordMessage({
    guildId,
    channelId,
    messageId,
    gatewayPayload: body,
    restBody: body,
    resendFn: () => publishReactionPanel(guildId, channelId, title, description, buttons, mode, options)
  });
  if (result?.updated && !result?.resent && String(mode || 'normal') === 'reaction' && liveGuild) {
    const channel = liveGuild.channels.cache.get(String(channelId)) ||
      (typeof liveGuild.channels.fetch === 'function' ? await liveGuild.channels.fetch(String(channelId)).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      const existingMsg = await channel.messages.fetch(String(messageId)).catch(() => null);
      if (existingMsg) await applyClassicReactions(existingMsg, buttons, liveGuild);
    }
  }
  return result;
}

function buildEmbedAnnouncementPayload(guildId, embedData, { guildSettings = null, isPremium = false } = {}) {
  const { createRichEmbed } = require('../../bot/utils/embedBuilder');
  const client = guildId ? getClientForGuild(guildId) : null;
  const liveGuild = client?.guilds?.cache?.get(String(guildId)) || null;

  let parsedFields = [];
  if (Array.isArray(embedData.fields)) parsedFields = embedData.fields;
  else if (typeof embedData.fieldsJson === 'string' && embedData.fieldsJson.trim()) {
    try { parsedFields = JSON.parse(embedData.fieldsJson) || []; } catch { parsedFields = []; }
  }

  const embed = createRichEmbed({
    guild: liveGuild,
    client,
    guildSettings,
    isPremium,
    authorName: embedData.authorName || undefined,
    authorIconURL: embedData.authorIconUrl || undefined,
    authorURL: embedData.authorUrl || undefined,
    title: embedData.title,
    url: embedData.titleUrl || embedData.url || undefined,
    description: embedData.description,
    color: embedData.color || '#6366F1',
    fields: parsedFields,
    thumbnail: embedData.thumbnailUrl || undefined,
    image: embedData.imageUrl || embedData.bannerUrl || undefined,
    footerText: embedData.footerText || undefined,
    footerIconURL: embedData.footerIconUrl || undefined,
    timestamp: embedData.timestamp === false || embedData.timestamp === 'false' ? false : undefined,
    module: 'Announcements',
    action: 'Embed Studio'
  });

  return { embeds: [embed.toJSON()] };
}

/**
 * Send an embed announcement to a channel
 */
async function sendEmbedAnnouncement(channelId, embedData, options = {}) {
  const guildId = options.guildId || null;
  const client = guildId ? getClientForGuild(guildId) : null;
  const body = buildEmbedAnnouncementPayload(guildId, embedData, options);
  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(String(guildId));
    const channel = guild?.channels.cache.get(String(channelId)) ||
      (guild && typeof guild.channels.fetch === 'function' ? await guild.channels.fetch(String(channelId)).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      const msg = await channel.send(body);
      return { id: msg.id, channelId: channel.id };
    }
  }
  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');
  return rest.post(Routes.channelMessages(channelId), { body, signal: discordSignal() });
}

/**
 * Update an existing custom embed announcement message in Discord (with deleted-message auto re-send fallback)
 */
async function updateEmbedAnnouncementMessage(guildId, channelId, messageId, embedData, options = {}) {
  const body = buildEmbedAnnouncementPayload(guildId, embedData, options);
  return editDiscordMessage({
    guildId,
    channelId,
    messageId,
    gatewayPayload: body,
    restBody: body,
    resendFn: () => sendEmbedAnnouncement(channelId, embedData, { ...options, guildId })
  });
}

/**
 * Fetch all guilds where any managed bot is a member
 */
async function getBotGuilds() {
  const guildMap = new Map();

  for (const client of getActiveClients()) {
    if (!client.guilds?.cache) continue;
    for (const g of client.guilds.cache.values()) {
      const gid = String(g.id);
      if (!guildMap.has(gid)) {
        guildMap.set(gid, {
          id: gid,
          name: g.name,
          icon: g.icon,
          memberCount: g.memberCount,
          botInGuild: true
        });
      }
    }
  }

  if (guildMap.size > 0) {
    return Array.from(guildMap.values());
  }

  if (restGuildsCache.items && restGuildsCache.items.length > 0 && Date.now() < restGuildsCache.expiresAt) {
    return restGuildsCache.items;
  }

  if (restGuildsInFlight) {
    return restGuildsInFlight;
  }

  restGuildsInFlight = (async () => {
    try {
      const rests = getRestClients();
      if (rests.length === 0) return [];
      const fetchedMap = new Map();
      let anySuccess = false;
      for (const rest of rests) {
        try {
          const guilds = await rest.get(Routes.userGuilds(), { signal: discordSignal() });
          if (Array.isArray(guilds)) {
            anySuccess = true;
            for (const g of guilds) {
              const gid = String(g.id);
              if (!fetchedMap.has(gid)) {
                fetchedMap.set(gid, {
                  id: gid,
                  name: g.name,
                  icon: g.icon,
                  botInGuild: true
                });
              }
            }
          }
        } catch (err) {
          logger.error('Error fetching bot guilds via REST', err, 'BOT_CLIENT');
        }
      }
      const mapped = Array.from(fetchedMap.values());
      if (anySuccess && mapped.length > 0) {
        restGuildsCache = { items: mapped, expiresAt: Date.now() + 15000 };
      } else {
        // Short TTL on empty/error so dashboard recovers promptly once bot finishes connecting
        restGuildsCache = { items: [], expiresAt: Date.now() + 2000 };
      }
      return mapped;
    } finally {
      restGuildsInFlight = null;
    }
  })();

  return restGuildsInFlight;
}

async function buildTicketPanelPayload(guildId, panelData, categories = [], { guildSettings = null, isPremium = false } = {}) {
  const client = getClientForGuild(guildId);
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, AttachmentBuilder } = require('discord.js');
  const { createRichEmbed } = require('../../bot/utils/embedBuilder');
  const { generateDisplayCard } = require('../../modules/displayCard');
  const liveGuild = client?.guilds?.cache?.get(String(guildId)) || null;
  const serverName = liveGuild?.name || 'Discord Server';
  const serverIcon = liveGuild && typeof liveGuild.iconURL === 'function' ? (liveGuild.iconURL({ extension: 'png', size: 256 }) || '') : '';

  const pe = panelData.panelEmbed || {};
  const mode = ['embed', 'plain_text', 'display_card'].includes(panelData.outputMode) ? panelData.outputMode : 'embed';
  const titleText = pe.title || 'Server Support Desk';
  const descText = pe.description || 'Select a department below to open a ticket.';
  const colorHex = /^#[0-9A-Fa-f]{6}$/.test(pe.color || '') ? pe.color : '#5865F2';

  const components = [];
  const styleMap = {
    Primary: ButtonStyle.Primary,
    Secondary: ButtonStyle.Secondary,
    Success: ButtonStyle.Success,
    Danger: ButtonStyle.Danger
  };

  if (categories.length > 0) {
    if (panelData.selectorStyle === 'dropdown' || categories.length > 5) {
      const select = new StringSelectMenuBuilder()
        .setCustomId('ticket_select_category')
        .setPlaceholder('Choose a department to open a ticket...')
        .addOptions(
          categories.slice(0, 25).map(c => ({
            label: String(c.name || 'Support').substring(0, 100),
            description: (c.description || `Open a ${c.name} ticket`).substring(0, 100),
            value: c.id,
            emoji: require('../../bot/utils/emojiHelper').toBuilderEmoji(c.emoji, getClientForGuild(guildId)?.guilds?.cache?.get(String(guildId)) || null) || undefined
          }))
        );
      components.push(new ActionRowBuilder().addComponents(select));
    } else {
      const { toBuilderEmoji } = require('../../bot/utils/emojiHelper');
      const liveGuild = getClientForGuild(guildId)?.guilds?.cache?.get(String(guildId)) || null;
      const buttons = categories.slice(0, 5).map(cat => {
        const btn = new ButtonBuilder()
          .setCustomId(`ticket_create:${cat.id}`)
          .setLabel(String(cat.name || 'Support').slice(0, 80))
          .setStyle(styleMap[cat.buttonColor] || ButtonStyle.Primary);
        const safeEmoji = cat.emoji ? toBuilderEmoji(cat.emoji, liveGuild) : undefined;
        if (safeEmoji) btn.setEmoji(safeEmoji);
        return btn;
      });
      components.push(new ActionRowBuilder().addComponents(buttons));
    }
  }

  const gatewayPayload = { components };
  const restBody = { components: components.map(c => c.toJSON()) };

  if (mode === 'plain_text') {
    const rawTpl = panelData.plainTextTemplate || '**{title}**\n{description}';
    const content = rawTpl
      .replace(/\{title\}/gi, titleText)
      .replace(/\{description\}/gi, descText)
      .replace(/\{server\}/gi, serverName);
    gatewayPayload.content = content;
    gatewayPayload.embeds = [];
    restBody.content = content;
    restBody.embeds = [];
    return { embed: null, components, gatewayPayload, restBody };
  }

  if (mode === 'display_card') {
    const card = await generateDisplayCard({
      title: titleText,
      description: descText,
      serverName,
      serverIconUrl: serverIcon,
      statusLabel: 'SUPPORT',
      footerText: pe.footer || pe.footerText || 'Tickets are handled privately with staff',
      accentColor: colorHex
    });
    gatewayPayload.files = [new AttachmentBuilder(card.buffer, { name: card.filename })];
    gatewayPayload.attachments = [];
    gatewayPayload.embeds = [];
    gatewayPayload.content = '';
    restBody.content = '';
    return { embed: null, components, gatewayPayload, restBody };
  }

  const embed = createRichEmbed({
    guild: liveGuild,
    client,
    guildSettings,
    isPremium,
    authorName: pe.authorName || undefined,
    authorIconURL: pe.authorIconUrl || undefined,
    authorURL: pe.authorUrl || undefined,
    title: titleText,
    url: pe.titleUrl || pe.url || undefined,
    description: descText,
    color: colorHex,
    fields: Array.isArray(pe.fields) ? pe.fields : [],
    thumbnail: pe.thumbnailUrl || undefined,
    image: pe.bannerUrl || pe.imageUrl || undefined,
    footer: pe.footer || pe.footerText || undefined,
    footerIconURL: pe.footerIconUrl || undefined,
    timestamp: pe.timestamp === false || pe.timestamp === 'false' ? false : undefined,
    module: 'Support Tickets',
    action: 'Ticket Panel'
  });

  gatewayPayload.embeds = [embed];
  gatewayPayload.content = '';
  restBody.embeds = [embed.toJSON()];
  restBody.content = '';

  return { embed, components, gatewayPayload, restBody };
}

/**
 * Publish an interactive Ticket Panel to Discord
 */
async function publishTicketPanel(guildId, channelId, panelData, categories = [], options = {}) {
  const client = getClientForGuild(guildId);
  const { gatewayPayload, restBody } = await buildTicketPanelPayload(guildId, panelData, categories, options);

  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(String(guildId));
    const channel = guild?.channels.cache.get(String(channelId)) ||
      (guild && typeof guild.channels.fetch === 'function' ? await guild.channels.fetch(String(channelId)).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      const msg = await channel.send(gatewayPayload);
      return { id: msg.id, channelId: channel.id };
    }
  }

  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');
  const rawMsg = await rest.post(Routes.channelMessages(channelId), { body: restBody, signal: discordSignal() });
  return { id: rawMsg.id, channelId };
}

/**
 * Update a published Ticket Panel message in place on Discord (with deleted-message auto re-send fallback)
 */
async function updateTicketPanelMessage(guildId, channelId, messageId, panelData, categories = [], options = {}) {
  const { gatewayPayload, restBody } = await buildTicketPanelPayload(guildId, panelData, categories, options);
  return editDiscordMessage({
    guildId,
    channelId,
    messageId,
    gatewayPayload,
    restBody,
    resendFn: () => publishTicketPanel(guildId, channelId, panelData, categories, options)
  });
}

async function buildApplicationPanelPayload(guildId, form, { guildSettings = null, isPremium = false } = {}) {
  const client = getClientForGuild(guildId);
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');
  const { createRichEmbed } = require('../../bot/utils/embedBuilder');
  const { generateDisplayCard } = require('../../modules/displayCard');

  const embedCfg = form.panelEmbed || {};
  const mode = ['embed', 'plain_text', 'display_card'].includes(form.outputMode) ? form.outputMode : 'embed';
  const colorStr = /^#[0-9A-Fa-f]{6}$/.test(embedCfg.color || '') ? embedCfg.color : '#6366F1';
  const titleText = embedCfg.title || form.name || 'Server Application';
  const descText = embedCfg.description || form.description || 'Click the button below to submit your application.';
  const bottomImageUrl = embedCfg.imageUrl || embedCfg.bannerUrl || '';

  const button = new ButtonBuilder()
    .setCustomId(`app_apply:${form.id}`)
    .setLabel(form.isOpen ? (embedCfg.buttonText || 'Apply Now') : 'Applications Closed')
    .setStyle(form.isOpen ? ButtonStyle.Primary : ButtonStyle.Secondary)
    .setDisabled(!form.isOpen);
  const components = [new ActionRowBuilder().addComponents(button)];

  const liveGuild = client?.guilds?.cache?.get(String(guildId)) || null;
  const serverName = liveGuild?.name || 'Discord Server';
  const serverIcon = liveGuild && typeof liveGuild.iconURL === 'function' ? (liveGuild.iconURL({ extension: 'png', size: 256 }) || '') : '';

  const gatewayPayload = { components };
  const restBody = { components: components.map(c => c.toJSON()) };

  if (mode === 'plain_text') {
    const rawTpl = form.plainTextTemplate || '**{title}**\n{description}\nStatus: {status}';
    const content = rawTpl
      .replace(/\{title\}/gi, titleText)
      .replace(/\{description\}/gi, descText)
      .replace(/\{server\}/gi, serverName)
      .replace(/\{status\}/gi, form.isOpen ? 'OPEN' : 'CLOSED');
    gatewayPayload.content = content;
    gatewayPayload.embeds = [];
    restBody.content = content;
    restBody.embeds = [];
  } else if (mode === 'display_card') {
    const card = await generateDisplayCard({
      title: titleText,
      description: descText,
      serverName,
      serverIconUrl: serverIcon,
      statusLabel: form.isOpen ? (form.displayCardConfig?.statusLabel || 'OPEN') : 'CLOSED',
      footerText: embedCfg.footerText || 'Click Apply Now below to start your application',
      accentColor: form.displayCardConfig?.accentColor || colorStr
    });
    gatewayPayload.files = [new AttachmentBuilder(card.buffer, { name: card.filename })];
    gatewayPayload.attachments = [];
    gatewayPayload.embeds = [];
    gatewayPayload.content = '';
    restBody.content = '';
  } else {
    const embed = createRichEmbed({
      guild: liveGuild,
      client,
      guildSettings,
      isPremium,
      authorName: embedCfg.authorName ? embedCfg.authorName.replace(/\{server\}/gi, serverName) : undefined,
      authorIconURL: embedCfg.authorIconUrl || serverIcon || undefined,
      authorURL: embedCfg.authorUrl || undefined,
      title: titleText,
      url: embedCfg.titleUrl || embedCfg.url || undefined,
      description: descText,
      color: colorStr,
      thumbnail: embedCfg.thumbnailUrl,
      image: bottomImageUrl,
      fields: Array.isArray(embedCfg.fields)
        ? embedCfg.fields.filter(f => f && f.name && f.value).slice(0, 25).map(f => ({ name: String(f.name), value: String(f.value), inline: Boolean(f.inline) }))
        : [],
      footer: embedCfg.footerText || serverName,
      footerIconURL: embedCfg.footerIconUrl || undefined,
      timestamp: embedCfg.timestamp === false || embedCfg.timestamp === 'false' ? false : undefined,
      module: form.category === 'custom' ? 'Custom Applications' : 'Staff Applications',
      status: form.isOpen ? 'OPEN' : 'CLOSED'
    });
    gatewayPayload.embeds = [embed];
    gatewayPayload.content = '';
    restBody.embeds = [embed.toJSON()];
    restBody.content = '';
  }

  return { gatewayPayload, restBody };
}

/**
 * Publish an interactive Application Panel to Discord (supports Embed | Plain Text | Display Card + Bottom Image)
 */
async function publishApplicationPanel(guildId, channelId, form, options = {}) {
  const client = getClientForGuild(guildId);
  const { gatewayPayload, restBody } = await buildApplicationPanelPayload(guildId, form, options);
  const liveGuild = client?.guilds?.cache?.get(String(guildId)) || null;

  if (liveGuild) {
    const channel = liveGuild.channels.cache.get(String(channelId)) ||
      (typeof liveGuild.channels.fetch === 'function' ? await liveGuild.channels.fetch(String(channelId)).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      const msg = await channel.send(gatewayPayload);
      return { id: msg.id, channelId: channel.id };
    }
  }

  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');
  const rawMsg = await rest.post(Routes.channelMessages(channelId), { body: restBody });
  return { id: rawMsg.id, channelId };
}

/**
 * Update published Application Panel (embed/content + button state) in place on Discord
 */
async function updateApplicationPanelMessage(guildId, channelId, messageId, form, options = {}) {
  try {
    const { gatewayPayload, restBody } = await buildApplicationPanelPayload(guildId, form, options);
    return await editDiscordMessage({
      guildId,
      channelId,
      messageId,
      gatewayPayload,
      restBody,
      resendFn: () => publishApplicationPanel(guildId, channelId, form, options)
    });
  } catch (err) {
    return {
      updated: false,
      messageDeleted: isMessageMissingError(err),
      warning: `Could not update live application panel: ${err.message}`
    };
  }
}

module.exports = {
  setInProcessClient,
  getInProcessClient: () => inProcessClient,
  getActiveClients,
  getBotConnectionState,
  getClientForGuild,
  getRest,
  isBotInGuild,
  withFetchTimeout,
  getBotGuilds,
  getGuildChannels,
  getGuildCategories,
  getGuildRoles,
  getGuildEmojis,
  getBotRoleInfo,
  getGuildDetails,
  publishReactionPanel,
  updateReactionPanelMessage,
  sendEmbedAnnouncement,
  updateEmbedAnnouncementMessage,
  publishTicketPanel,
  updateTicketPanelMessage,
  publishApplicationPanel,
  updateApplicationPanelMessage
};
