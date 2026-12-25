/**
 * Moderation Command: /slowmode
 */

const { SlashCommandBuilder, PermissionsBitField, ChannelType } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { db } = require('../../../shared');
const { dispatchLogEvent } = require('../../../modules/eventLogger');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Set slowmode cooldown for a text channel')
    .addIntegerOption(opt =>
      opt.setName('seconds')
        .setDescription('Cooldown duration in seconds (0 to disable, max 21600 / 6h)')
        .setMinValue(0)
        .setMaxValue(21600)
        .setRequired(true)
    )
    .addChannelOption(opt =>
      opt.setName('channel')
        .setDescription('The channel to configure (defaults to current)')
        .addChannelTypes(ChannelType.GuildText)
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageChannels),

  async execute(interaction) {
    const seconds = interaction.options.getInteger('seconds');
    const targetChannel = interaction.options.getChannel('channel') || interaction.channel;

    await targetChannel.setRateLimitPerUser(seconds);

    await db.auditLogs.log(interaction.guild.id, 'CHANNEL_SLOWMODE', `Slowmode set to ${seconds}s in #${targetChannel.name} by ${interaction.user.tag}`, {
      channelId: targetChannel.id,
      moderatorId: interaction.user.id,
      seconds
    });

    await dispatchLogEvent({
      guild: interaction.guild,
      eventKey: 'channel_update',
      title: 'Channel Slowmode Updated',
      fields: [
        { name: 'Channel', value: `${targetChannel} (\`${targetChannel.id}\`)`, inline: true },
        { name: 'Slowmode', value: seconds === 0 ? 'Disabled' : `${seconds}s`, inline: true },
        { name: 'Moderator', value: `<@${interaction.user.id}>`, inline: true }
      ],
      footer: `Channel ID: ${targetChannel.id}`
    }).catch(() => {});

    const embed = createRichEmbed({
      guild: interaction.guild,
      client: interaction.client,
      color: seconds === 0 ? '#10B981' : '#6366F1',
      title: 'Slowmode Updated',
      description: seconds === 0
        ? `Slowmode disabled in ${targetChannel}.`
        : `Slowmode set to **${seconds}s** per message in ${targetChannel}.`,
      module: 'Moderation'
    });
    return interaction.reply({ embeds: [embed] });
  }
};
