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

function getClientForGuild(guildId) {
  if (inProcessClient && inProcessClient.guilds?.cache?.has(guildId)) {
    return inProcessClient;
  }
  for (const client of botManager.clients.values()) {
    if (client.guilds?.cache?.has(guildId)) {
      return client;
    }
  }
  return inProcessClient || botManager.getPrimaryClient();
}

function getRest() {
  const restOpts = { version: '10', timeout: 8000, retries: 1 };
  const primary = botManager.getPrimaryClient();
  if (primary?.token) {
    return new REST(restOpts).setToken(primary.token);
  }
  for (const client of botManager.clients.values()) {
    if (client?.token) return new REST(restOpts).setToken(client.token);
  }
  const token = process.env.DISCORD_TOKEN;
  if (!token) return null;
  return new REST(restOpts).setToken(token);
}

function discordSignal() {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(8000)
    : undefined;
}

/**
 * Check if any managed bot is present in a guild
 */
async function isBotInGuild(guildId) {
  if (!guildId) return false;

  // 1. Check in-memory cache
  if (inProcessClient && inProcessClient.guilds?.cache?.has(guildId)) {
    return true;
  }
  for (const client of botManager.clients.values()) {
    if (client.guilds?.cache?.has(guildId)) {
      return true;
    }
  }

  // 2. Try fetching from live gateway clients
  for (const client of botManager.clients.values()) {
    try {
      const fetched = await client.guilds.fetch(guildId).catch(() => null);
      if (fetched) return true;
    } catch {}
  }

  // 3. Try Discord REST with available tokens
  try {
    const rest = getRest();
    if (rest) {
      await rest.get(Routes.guild(guildId), { signal: discordSignal() });
      return true;
    }
  } catch {}

  // 4. Check if guild is already saved in database
  try {
    const { db } = require('../../shared');
    const saved = await db.guilds.get(guildId);
    if (saved) return true;
  } catch {}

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

/**
 * Publish a reaction / button role panel to Discord
 */
async function publishReactionPanel(guildId, channelId, title, description, buttons, mode) {
  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');

  const embed = {
    title,
    description,
    color: 0x5865F2,
    footer: { text: `Mode: ${mode.toUpperCase()} • Click to assign` }
  };

  const actionComponents = buttons.map(b => ({
    type: 2, // BUTTON
    style: 2, // Secondary (Gray)
    label: b.label,
    emoji: b.emoji ? { name: b.emoji } : undefined,
    custom_id: `rr:${b.roleId}:${mode}:panel`
  }));

  const components = [
    {
      type: 1, // ACTION_ROW
      components: actionComponents
    }
  ];

  return rest.post(Routes.channelMessages(channelId), {
    body: {
      embeds: [embed],
      components
    }
  });
}

/**
 * Send an embed announcement to a channel
 */
async function sendEmbedAnnouncement(channelId, embedData) {
  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');

  const colorInt = embedData.color ? parseInt(embedData.color.replace('#', ''), 16) : 0x5865F2;

  const embed = {
    title: embedData.title,
    description: embedData.description,
    color: isNaN(colorInt) ? 0x5865F2 : colorInt,
    thumbnail: embedData.thumbnailUrl ? { url: embedData.thumbnailUrl } : undefined,
    image: embedData.imageUrl ? { url: embedData.imageUrl } : undefined,
    footer: embedData.footerText ? { text: embedData.footerText } : undefined,
    timestamp: new Date().toISOString()
  };

  return rest.post(Routes.channelMessages(channelId), {
    body: { embeds: [embed] }
  });
}

/**
 * Fetch all guilds where any managed bot is a member
 */
async function getBotGuilds() {
  const guildMap = new Map();

  if (inProcessClient?.guilds?.cache) {
    for (const g of inProcessClient.guilds.cache.values()) {
      guildMap.set(g.id, {
        id: g.id,
        name: g.name,
        icon: g.icon,
        memberCount: g.memberCount,
        botInGuild: true
      });
    }
  }

  for (const client of botManager.clients.values()) {
    if (client.guilds?.cache) {
      for (const g of client.guilds.cache.values()) {
        if (!guildMap.has(g.id)) {
          guildMap.set(g.id, {
            id: g.id,
            name: g.name,
            icon: g.icon,
            memberCount: g.memberCount,
            botInGuild: true
          });
        }
      }
    }
  }

  if (guildMap.size > 0) {
    return Array.from(guildMap.values());
  }

  if (restGuildsCache.items && Date.now() < restGuildsCache.expiresAt) {
    return restGuildsCache.items;
  }

  if (restGuildsInFlight) {
    return restGuildsInFlight;
  }

  restGuildsInFlight = (async () => {
    try {
      const rest = getRest();
      if (!rest) return [];
      const guilds = await rest.get(Routes.userGuilds(), { signal: discordSignal() });
      const mapped = guilds.map(g => ({
        id: g.id,
        name: g.name,
        icon: g.icon,
        botInGuild: true
      }));
      restGuildsCache = { items: mapped, expiresAt: Date.now() + 15000 };
      return mapped;
    } catch (err) {
      logger.error('Error fetching bot guilds via REST', err, 'BOT_CLIENT');
      restGuildsCache = { items: [], expiresAt: Date.now() + 15000 };
      return [];
    } finally {
      restGuildsInFlight = null;
    }
  })();

  return restGuildsInFlight;
}

/**
 * Publish an interactive Ticket Panel to Discord
 */
async function publishTicketPanel(guildId, channelId, panelData, categories = []) {
  const client = getClientForGuild(guildId);
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder } = require('discord.js');

  const colorInt = panelData.panelEmbed?.color ? parseInt(panelData.panelEmbed.color.replace('#', ''), 16) : 0x5865F2;
  const embed = new EmbedBuilder()
    .setTitle(panelData.panelEmbed?.title || 'Server Support Desk')
    .setDescription(panelData.panelEmbed?.description || 'Select a department below to open a ticket.')
    .setColor(isNaN(colorInt) ? 0x5865F2 : colorInt)
    .setFooter({ text: panelData.panelEmbed?.footer || 'Tickets are handled privately with staff' })
    .setTimestamp();

  if (panelData.panelEmbed?.bannerUrl) embed.setImage(panelData.panelEmbed.bannerUrl);

  const components = [];
  const styleMap = {
    'Primary': ButtonStyle.Primary,
    'Secondary': ButtonStyle.Secondary,
    'Success': ButtonStyle.Success,
    'Danger': ButtonStyle.Danger
  };

  if (panelData.selectorStyle === 'dropdown' || categories.length > 5) {
    const select = new StringSelectMenuBuilder()
      .setCustomId('ticket_select_category')
      .setPlaceholder('Choose a department to open a ticket...')
      .addOptions(
        categories.slice(0, 25).map(c => ({
          label: c.name.substring(0, 100),
          description: (c.description || `Open a ${c.name} ticket`).substring(0, 100),
          value: c.id,
          emoji: c.emoji || undefined
        }))
      );
    components.push(new ActionRowBuilder().addComponents(select));
  } else {
    const buttons = categories.slice(0, 5).map(cat => {
      const btn = new ButtonBuilder()
        .setCustomId(`ticket_create:${cat.id}`)
        .setLabel(cat.name)
        .setStyle(styleMap[cat.buttonColor] || ButtonStyle.Primary);
      if (cat.emoji) btn.setEmoji(cat.emoji);
      return btn;
    });
    components.push(new ActionRowBuilder().addComponents(buttons));
  }

  if (client?.guilds?.cache) {
    const guild = client.guilds.cache.get(guildId);
    const channel = guild?.channels.cache.get(channelId);
    if (channel && channel.isTextBased()) {
      const msg = await channel.send({ embeds: [embed], components });
      return { id: msg.id, channelId: channel.id };
    }
  }

  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');
  const rawMsg = await rest.post(Routes.channelMessages(channelId), {
    body: {
      embeds: [embed.toJSON()],
      components: components.map(c => c.toJSON())
    }
  });
  return { id: rawMsg.id, channelId };
}

/**
 * Publish an interactive Application Panel to Discord (supports Embed | Plain Text | Display Card + Bottom Image)
 */
async function publishApplicationPanel(guildId, channelId, form) {
  const client = getClientForGuild(guildId);
  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');
  const { generateDisplayCard } = require('../../modules/displayCard');

  const embedCfg = form.panelEmbed || {};
  const mode = ['embed', 'plain_text', 'display_card'].includes(form.outputMode) ? form.outputMode : 'embed';
  const colorStr = /^#[0-9A-Fa-f]{6}$/.test(embedCfg.color || '') ? embedCfg.color : '#6366F1';
  const colorInt = parseInt(colorStr.replace('#', ''), 16);
  const titleText = embedCfg.title || form.name || 'Server Application';
  const descText = embedCfg.description || form.description || 'Click the button below to submit your application.';
  const bottomImageUrl = embedCfg.imageUrl || embedCfg.bannerUrl || '';

  const button = new ButtonBuilder()
    .setCustomId(`app_apply:${form.id}`)
    .setLabel(embedCfg.buttonText || 'Apply Now')
    .setStyle(ButtonStyle.Primary)
    .setDisabled(!form.isOpen);
  const components = [new ActionRowBuilder().addComponents(button)];

  const liveGuild = client?.guilds?.cache?.get(guildId) || null;
  const serverName = liveGuild?.name || 'Discord Server';
  const serverIcon = liveGuild && typeof liveGuild.iconURL === 'function' ? (liveGuild.iconURL({ extension: 'png', size: 256 }) || '') : '';

  const payload = { components };
  if (mode === 'plain_text') {
    const rawTpl = form.plainTextTemplate || '**{title}**\n{description}\nStatus: {status}';
    payload.content = rawTpl
      .replace(/\{title\}/gi, titleText)
      .replace(/\{description\}/gi, descText)
      .replace(/\{server\}/gi, serverName)
      .replace(/\{status\}/gi, form.isOpen ? 'OPEN' : 'CLOSED');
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
    payload.files = [new AttachmentBuilder(card.buffer, { name: card.filename })];
  } else {
    const embed = new EmbedBuilder()
      .setTitle(titleText.slice(0, 256))
      .setDescription(descText.slice(0, 4096))
      .setColor(Number.isNaN(colorInt) ? 0x6366F1 : colorInt)
      .setFooter({ text: embedCfg.footerText || 'Applications are reviewed privately by server leadership' })
      .setTimestamp();

    if (embedCfg.authorName) {
      embed.setAuthor({
        name: embedCfg.authorName.replace(/\{server\}/gi, serverName).slice(0, 256),
        ...(embedCfg.authorIconUrl && /^https?:\/\//i.test(embedCfg.authorIconUrl) ? { iconURL: embedCfg.authorIconUrl } : (serverIcon ? { iconURL: serverIcon } : {}))
      });
    }
    if (embedCfg.thumbnailUrl && /^https?:\/\//i.test(embedCfg.thumbnailUrl)) {
      embed.setThumbnail(embedCfg.thumbnailUrl);
    }
    if (bottomImageUrl && /^https?:\/\//i.test(bottomImageUrl)) {
      embed.setImage(bottomImageUrl);
    }
    if (Array.isArray(embedCfg.fields) && embedCfg.fields.length > 0) {
      const flds = embedCfg.fields.filter(f => f && f.name && f.value).slice(0, 25);
      if (flds.length > 0) embed.addFields(flds.map(f => ({ name: String(f.name), value: String(f.value), inline: Boolean(f.inline) })));
    }
    payload.embeds = [embed];
  }

  if (liveGuild) {
    const channel = liveGuild.channels.cache.get(channelId) ||
      (typeof liveGuild.channels.fetch === 'function' ? await liveGuild.channels.fetch(channelId).catch(() => null) : null);
    if (channel && channel.isTextBased()) {
      const msg = await channel.send(payload);
      return { id: msg.id, channelId: channel.id };
    }
  }

  const rest = getRest();
  if (!rest) throw new Error('Bot token is not configured.');
  const rawMsg = await rest.post(Routes.channelMessages(channelId), {
    body: {
      ...(payload.content ? { content: payload.content } : {}),
      ...(payload.embeds ? { embeds: payload.embeds.map(e => e.toJSON()) } : {}),
      components: components.map(c => c.toJSON())
    }
  });
  return { id: rawMsg.id, channelId };
}

/**
 * Update published Application Panel button when isOpen toggles
 */
async function updateApplicationPanelMessage(guildId, channelId, messageId, form) {
  try {
    const client = getClientForGuild(guildId);
    const { ButtonBuilder, ActionRowBuilder, ButtonStyle } = require('discord.js');
    const embedCfg = form.panelEmbed || {};

    const button = new ButtonBuilder()
      .setCustomId(`app_apply:${form.id}`)
      .setLabel(form.isOpen ? (embedCfg.buttonText || 'Apply Now') : 'Applications Closed')
      .setStyle(form.isOpen ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(!form.isOpen);

    const components = [new ActionRowBuilder().addComponents(button)];

    if (client?.guilds?.cache) {
      const guild = client.guilds.cache.get(guildId);
      const channel = guild?.channels.cache.get(channelId);
      if (channel && channel.isTextBased()) {
        const msg = await channel.messages.fetch(messageId).catch(() => null);
        if (msg) {
          await msg.edit({ components }).catch(() => {});
          return;
        }
      }
    }

    const rest = getRest();
    if (rest) {
      await rest.patch(Routes.channelMessage(channelId, messageId), {
        body: { components: components.map(c => c.toJSON()) }
      }).catch(() => {});
    }
  } catch {}
}

module.exports = {
  setInProcessClient,
  getInProcessClient: () => inProcessClient,
  getClientForGuild,
  isBotInGuild,
  getBotGuilds,
  getGuildChannels,
  getGuildCategories,
  getGuildRoles,
  getGuildDetails,
  publishReactionPanel,
  sendEmbedAnnouncement,
  publishTicketPanel,
  publishApplicationPanel,
  updateApplicationPanelMessage
};
