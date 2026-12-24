/**
 * Community Command: /snipe
 * View the most recently deleted message in this channel
 */

const { SlashCommandBuilder } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');

// Global in-memory Snipe store: Map<channelId, { content, authorTag, authorAvatar, timestamp, attachments }>
const snipeStore = new Map();

module.exports = {
  module: 'community',
  snipeStore,
  data: new SlashCommandBuilder()
    .setName('snipe')
    .setDescription('Reveal the most recently deleted message in this channel'),

  async execute(ctx) {
    const channelId = ctx.channel.id;
    const lastDeleted = snipeStore.get(channelId);

    if (!lastDeleted) {
      return ctx.reply({ content: '🔍 There are no recently deleted messages to snipe in this channel!', ephemeral: true });
    }

    const embed = createRichEmbed({ author: { name: lastDeleted.authorTag, iconURL: lastDeleted.authorAvatar }, color: '#5865F2', description: lastDeleted.content || '*[Message contained no text or only attachments]*', footer: { text: `Deleted in #${ctx.channel.name}` }, timestamp: lastDeleted.timestamp, module: "Community" });

    if (lastDeleted.imageUrl) {
      embed.setImage(lastDeleted.imageUrl);
    }

    return ctx.reply({ embeds: [embed] });
  }
};