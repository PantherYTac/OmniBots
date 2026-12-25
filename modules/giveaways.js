/**
 * Shared Giveaways Engine (/modules/giveaways.js)
 * Create, Edit, End Early, Reroll, live Discord message sync (edit-in-place w/ re-send fallback),
 * and restart-safe background expiry scheduler.
 * Zero "OmniBots" or "Powered by OmniBots" branding in any outgoing Discord output.
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { createRichEmbed } = require('../bot/utils/embedBuilder');
const { db } = require('../shared');
const logger = require('../shared/utils/logger');

let schedulerHandle = null;

function pickRandomWinners(entries, count = 1) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const pool = [...new Set(entries)];
  const winners = [];
  const numToPick = Math.min(Math.max(1, parseInt(count, 10) || 1), pool.length);
  for (let i = 0; i < numToPick; i++) {
    const idx = Math.floor(Math.random() * pool.length);
    winners.push(pool[idx]);
    pool.splice(idx, 1);
  }
  return winners;
}

function buildGiveawayEmbed(giveaway, { guild = null, client = null } = {}) {
  const ec = giveaway.embedConfig || {};
  const entriesCount = Array.isArray(giveaway.entries) ? giveaway.entries.length : 0;
  const endsAtUnix = Math.floor((Number(giveaway.endsAt) || Date.now()) / 1000);
  const winnersCount = Math.max(1, parseInt(giveaway.winnersCount, 10) || 1);
  const ended = Boolean(giveaway.ended);
  const winnersList = Array.isArray(giveaway.winners) ? giveaway.winners : [];
  const winnerMentions = winnersList.length > 0 ? winnersList.map(id => `<@${id}>`).join(', ') : 'No valid entries';

  const defaultDesc = ended
    ? `**Winner(s):** ${winnerMentions}\n**Hosted By:** <@${giveaway.hostId || '0'}>\n**Total Entries:** ${entriesCount}`
    : `Click **Join Giveaway** below to enter.\n\n` +
      `• **Winners:** ${winnersCount}\n` +
      `• **Ends:** <t:${endsAtUnix}:R> (<t:${endsAtUnix}:f>)\n` +
      `• **Hosted By:** ${giveaway.hostId ? `<@${giveaway.hostId}>` : 'Staff'}\n` +
      (giveaway.roleRequired ? `• **Required Role:** <@&${giveaway.roleRequired}>\n` : '') +
      `• **Entries:** ${entriesCount}`;

  const rawFields = Array.isArray(ec.fields) && ec.fields.length > 0
    ? ec.fields
    : [
        { name: 'Prize', value: giveaway.prize || 'Giveaway', inline: true },
        { name: 'Winners', value: String(winnersCount), inline: true },
        { name: 'Entries', value: String(entriesCount), inline: true }
      ];

  return createRichEmbed({
    guild,
    client,
    color: ec.color || (ended ? (winnersList.length > 0 ? '#10B981' : '#EF4444') : '#6366F1'),
    author: ec.authorName
      ? { name: ec.authorName, iconURL: ec.authorIconUrl || undefined, url: ec.authorUrl || undefined }
      : undefined,
    title: ec.title || (ended ? `Giveaway Ended: ${giveaway.prize}` : `Giveaway: ${giveaway.prize}`),
    url: ec.url || undefined,
    description: ec.description || defaultDesc,
    fields: rawFields,
    thumbnail: ec.thumbnailUrl || undefined,
    image: ec.imageUrl || undefined,
    footer: ec.footerText
      ? { text: ec.footerText, iconURL: ec.footerIconUrl || undefined }
      : { text: ended ? (guild?.name ? `${guild.name} • Ended` : 'Ended') : (guild?.name ? `${guild.name} • Entries: ${entriesCount}` : `Entries: ${entriesCount}`) },
    timestamp: ec.timestamp === false ? false : (Number(giveaway.endsAt) || Date.now())
  });
}

function buildGiveawayRow(messageId, ended = false) {
  if (ended) return [];
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`giveaway_join:${messageId}`)
        .setLabel('Join Giveaway')
        .setStyle(ButtonStyle.Primary)
    )
  ];
}

async function resolveChannel(client, channelId) {
  if (!client || !channelId) return null;
  let ch = client.channels.cache.get(String(channelId));
  if (!ch) ch = await client.channels.fetch(String(channelId)).catch(() => null);
  return ch && ch.isTextBased() ? ch : null;
}

/**
 * Sync giveaway message to Discord: edit-in-place when possible, re-send as fallback.
 */
async function syncGiveawayMessage(client, giveaway) {
  const channel = await resolveChannel(client, giveaway.channelId);
  if (!channel) {
    return { ok: false, error: 'Target channel not found or inaccessible by bot.' };
  }

  const embed = buildGiveawayEmbed(giveaway, { guild: channel.guild || null, client });
  const components = buildGiveawayRow(giveaway.messageId || giveaway.id, Boolean(giveaway.ended));

  if (giveaway.messageId) {
    const existing = await channel.messages.fetch(String(giveaway.messageId)).catch(() => null);
    if (existing) {
      await existing.edit({ embeds: [embed], components });
      return { ok: true, mode: 'edited', messageId: existing.id, channelId: channel.id };
    }
  }

  // Fallback: re-send message with updated customId pointing to new message ID
  const placeholderRow = giveaway.ended ? [] : [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('giveaway_pending').setLabel('Join Giveaway').setStyle(ButtonStyle.Primary)
    )
  ];
  const sent = await channel.send({ embeds: [embed], components: placeholderRow });
  if (!giveaway.ended) {
    await sent.edit({ components: buildGiveawayRow(sent.id, false) }).catch(() => {});
  }
  return { ok: true, mode: 'resent', messageId: sent.id, channelId: channel.id };
}

/**
 * Create & publish a new giveaway from either bot command or dashboard.
 */
async function publishGiveaway(client, payload) {
  const channel = await resolveChannel(client, payload.channelId);
  if (!channel) {
    throw new Error('Selected Discord channel could not be found or is not text-based.');
  }

  const now = Date.now();
  const endsAt = Number(payload.endsAt) || (now + 60 * 60 * 1000);
  const draft = {
    guildId: String(payload.guildId),
    channelId: String(channel.id),
    prize: String(payload.prize || '').trim(),
    winnersCount: Math.max(1, Math.min(20, parseInt(payload.winnersCount, 10) || 1)),
    roleRequired: payload.roleRequired ? String(payload.roleRequired) : null,
    hostId: payload.hostId ? String(payload.hostId) : (client.user?.id || '0'),
    endsAt,
    entries: [],
    winners: [],
    ended: false,
    embedConfig: payload.embedConfig || {},
    createdAt: now
  };

  const embed = buildGiveawayEmbed(draft, { guild: channel.guild || null, client });
  const placeholderRow = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('giveaway_pending').setLabel('Join Giveaway').setStyle(ButtonStyle.Primary)
    )
  ];

  const msg = await channel.send({ embeds: [embed], components: placeholderRow });
  await msg.edit({ components: buildGiveawayRow(msg.id, false) }).catch(() => {});

  const saved = await db.giveaways.create({
    ...draft,
    id: msg.id,
    messageId: msg.id
  });

  return saved;
}

/**
 * End an active giveaway (scheduled or early), pick winners, update DB & Discord.
 */
async function endGiveaway(client, messageId) {
  const giveaway = await db.giveaways.get(String(messageId));
  if (!giveaway) return { ok: false, error: 'Giveaway not found.' };
  if (giveaway.ended) return { ok: true, alreadyEnded: true, giveaway };

  const entries = Array.isArray(giveaway.entries) ? giveaway.entries : [];
  const winners = pickRandomWinners(entries, giveaway.winnersCount || 1);
  const updated = await db.giveaways.update(String(messageId), {
    ended: true,
    endedAt: Date.now(),
    winners
  });

  if (client) {
    const channel = await resolveChannel(client, updated.channelId);
    if (channel) {
      const embed = buildGiveawayEmbed(updated, { guild: channel.guild || null, client });
      const msg = await channel.messages.fetch(String(messageId)).catch(() => null);
      if (msg) {
        await msg.edit({ embeds: [embed], components: [] }).catch(() => {});
      }
      const winnerMentions = winners.length > 0 ? winners.map(id => `<@${id}>`).join(', ') : null;
      if (winnerMentions) {
        await channel.send({
          content: `Congratulations ${winnerMentions} — you won **${updated.prize}**.`
        }).catch(() => {});
      } else {
        await channel.send({
          content: `Giveaway **${updated.prize}** ended with no valid entries.`
        }).catch(() => {});
      }
    }
  }

  return { ok: true, giveaway: updated, winners };
}

/**
 * Reroll fresh winner(s) for an ended giveaway.
 */
async function rerollGiveaway(client, messageId, customCount = null) {
  const giveaway = await db.giveaways.get(String(messageId));
  if (!giveaway) return { ok: false, error: 'Giveaway not found.' };

  const count = customCount ? Math.max(1, parseInt(customCount, 10) || 1) : (giveaway.winnersCount || 1);
  const winners = pickRandomWinners(giveaway.entries || [], count);
  if (winners.length === 0) {
    return { ok: false, error: 'Not enough entries to pick a winner.' };
  }

  const updated = await db.giveaways.update(String(messageId), {
    ended: true,
    winners,
    rerolledAt: Date.now()
  });

  if (client) {
    const channel = await resolveChannel(client, updated.channelId);
    if (channel) {
      const msg = await channel.messages.fetch(String(messageId)).catch(() => null);
      if (msg) {
        const embed = buildGiveawayEmbed(updated, { guild: channel.guild || null, client });
        await msg.edit({ embeds: [embed], components: [] }).catch(() => {});
      }
      const winnerMentions = winners.map(id => `<@${id}>`).join(', ');
      await channel.send({
        content: `Giveaway reroll for **${updated.prize}** — new winner(s): ${winnerMentions}.`
      }).catch(() => {});
    }
  }

  return { ok: true, giveaway: updated, winners };
}

/**
 * Restart-safe background scheduler polling every 30s for due giveaways.
 */
function startGiveawayScheduler(client) {
  if (schedulerHandle) return schedulerHandle;
  const tick = async () => {
    try {
      const active = await db.giveaways.getActive();
      const now = Date.now();
      for (const gw of active) {
        if (!gw || gw.ended) continue;
        if (!client.guilds.cache.has(String(gw.guildId))) continue;
        if (Number(gw.endsAt) > 0 && now >= Number(gw.endsAt)) {
          await endGiveaway(client, gw.messageId || gw.id).catch(err => {
            logger.warn(`Failed ending giveaway ${gw.id}: ${err.message}`, 'GIVEAWAYS');
          });
        }
      }
    } catch (err) {
      logger.warn(`Giveaway scheduler warning: ${err.message}`, 'GIVEAWAYS');
    }
  };
  schedulerHandle = setInterval(tick, 30 * 1000);
  if (schedulerHandle.unref) schedulerHandle.unref();
  return schedulerHandle;
}

module.exports = {
  pickRandomWinners,
  buildGiveawayEmbed,
  buildGiveawayRow,
  syncGiveawayMessage,
  publishGiveaway,
  endGiveaway,
  rerollGiveaway,
  startGiveawayScheduler
};
