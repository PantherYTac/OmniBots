/**
 * Moderation Command: /unlock
 */

const { SlashCommandBuilder, PermissionsBitField, ChannelType } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { unlockChannel } = require('../../utils/securityEngine');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('unlock')
    .setDescription('Unlock a channel so regular members can send messages again')
    .addChannelOption(opt =>
      opt.setName('target')
        .setDescription('Channel to unlock (defaults to current)')
        .addChannelTypes(ChannelType.GuildText)
    )
    .addStringOption(opt => opt.setName('reason').setDescription('Reason for unlocking'))
    .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageChannels),

  async execute(interaction) {
    const targetChannel = interaction.options.getChannel('target') || interaction.channel;
    const reason = interaction.options.getString('reason') || 'Lockdown lifted by staff';

    await unlockChannel(targetChannel, reason);
    const embed = createRichEmbed({
      guild: interaction.guild,
      title: 'Channel Unlocked',
      color: '#10B981',
      description: `The lockdown has been lifted. Normal chat activity may resume.\n**Reason:** ${reason}`,
      module: 'Moderation'
    });

    await targetChannel.send({ embeds: [embed] }).catch(() => {});
    return interaction.reply({ content: `Unlocked ${targetChannel}.`, ephemeral: true });
  }
};
