/**
 * Community Command: /giveaway (Start, Edit, End, Reroll)
 */

const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const { db } = require('../../../shared');
const { parseDuration } = require('../../../shared/utils/helpers');
const {
  publishGiveaway,
  syncGiveawayMessage,
  endGiveaway,
  rerollGiveaway
} = require('../../../modules/giveaways');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Start, edit, end, or reroll giveaways')
    .addSubcommand(sub =>
      sub
        .setName('start')
        .setDescription('Start a new interactive giveaway')
        .addStringOption(opt => opt.setName('prize').setDescription('What are you giving away?').setRequired(true))
        .addStringOption(opt => opt.setName('duration').setDescription('Duration (e.g. 10m, 1h, 1d)').setRequired(true))
        .addIntegerOption(opt => opt.setName('winners').setDescription('Number of winners (default 1)').setMinValue(1).setMaxValue(20))
        .addRoleOption(opt => opt.setName('role_requirement').setDescription('Required role to enter'))
    )
    .addSubcommand(sub =>
      sub
        .setName('edit')
        .setDescription('Edit an active giveaway')
        .addStringOption(opt => opt.setName('message_id').setDescription('ID of the giveaway message').setRequired(true))
        .addStringOption(opt => opt.setName('prize').setDescription('Updated prize name'))
        .addIntegerOption(opt => opt.setName('winners').setDescription('Updated number of winners').setMinValue(1).setMaxValue(20))
        .addStringOption(opt => opt.setName('duration').setDescription('New remaining duration from now (e.g. 30m, 2h)'))
        .addRoleOption(opt => opt.setName('role_requirement').setDescription('Updated required role'))
    )
    .addSubcommand(sub =>
      sub
        .setName('end')
        .setDescription('End an active giveaway early')
        .addStringOption(opt => opt.setName('message_id').setDescription('ID of the giveaway message').setRequired(true))
    )
    .addSubcommand(sub =>
      sub
        .setName('reroll')
        .setDescription('Pick new winner(s) for an ended giveaway')
        .addStringOption(opt => opt.setName('message_id').setDescription('ID of the giveaway message').setRequired(true))
        .addIntegerOption(opt => opt.setName('winners').setDescription('Override number of winners').setMinValue(1).setMaxValue(20))
    )
    .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageGuild),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    if (sub === 'start') {
      const prize = interaction.options.getString('prize').trim();
      const durationStr = interaction.options.getString('duration').trim();
      const winnersCount = interaction.options.getInteger('winners') || 1;
      const roleReq = interaction.options.getRole('role_requirement');

      const ms = parseDuration(durationStr);
      if (!ms || ms < 5000) {
        return interaction.reply({ content: 'Invalid duration. Please provide a duration like `10m`, `1h`, or `1d`.', ephemeral: true });
      }

      const endsAt = Date.now() + ms;
      const saved = await publishGiveaway(interaction.client, {
        guildId: interaction.guild.id,
        channelId: interaction.channel.id,
        prize,
        winnersCount,
        roleRequired: roleReq ? roleReq.id : null,
        hostId: interaction.user.id,
        endsAt
      });

      setTimeout(() => {
        endGiveaway(interaction.client, saved.messageId).catch(() => {});
      }, Math.min(ms, 2147483647));

      return interaction.reply({ content: `Giveaway started! Message ID: \`${saved.messageId}\``, ephemeral: true });
    }

    if (sub === 'edit') {
      const messageId = interaction.options.getString('message_id').trim();
      const existing = await db.giveaways.get(messageId);
      if (!existing || existing.guildId !== interaction.guild.id) {
        return interaction.reply({ content: `Giveaway \`${messageId}\` was not found in this server.`, ephemeral: true });
      }

      const prize = interaction.options.getString('prize');
      const winners = interaction.options.getInteger('winners');
      const durationStr = interaction.options.getString('duration');
      const roleReq = interaction.options.getRole('role_requirement');

      const patch = {};
      if (prize) patch.prize = prize.trim();
      if (winners) patch.winnersCount = winners;
      if (roleReq) patch.roleRequired = roleReq.id;
      if (durationStr) {
        const ms = parseDuration(durationStr.trim());
        if (!ms || ms < 5000) {
          return interaction.reply({ content: 'Invalid duration format. Use values like `15m`, `1h`, or `2d`.', ephemeral: true });
        }
        patch.endsAt = Date.now() + ms;
      }

      const updated = await db.giveaways.update(messageId, patch);
      const syncRes = await syncGiveawayMessage(interaction.client, updated);
      if (syncRes.ok && syncRes.messageId && syncRes.messageId !== messageId) {
        await db.giveaways.delete(messageId);
        await db.giveaways.create({ ...updated, id: syncRes.messageId, messageId: syncRes.messageId });
      }

      return interaction.reply({
        content: syncRes.ok
          ? `Giveaway updated (${syncRes.mode === 'resent' ? 're-posted to channel' : 'edited in place'}).`
          : `Giveaway saved in database, but could not sync to Discord: ${syncRes.error}`,
        ephemeral: true
      });
    }

    if (sub === 'end') {
      const messageId = interaction.options.getString('message_id').trim();
      const result = await endGiveaway(interaction.client, messageId);
      if (!result.ok) {
        return interaction.reply({ content: result.error || 'Could not end giveaway.', ephemeral: true });
      }
      if (result.alreadyEnded) {
        return interaction.reply({ content: 'This giveaway has already ended.', ephemeral: true });
      }
      const winnerMentions = (result.winners || []).length > 0
        ? result.winners.map(id => `<@${id}>`).join(', ')
        : 'no valid entries';
      return interaction.reply({ content: `Giveaway ended early. Winner(s): ${winnerMentions}.`, ephemeral: true });
    }

    if (sub === 'reroll') {
      const messageId = interaction.options.getString('message_id').trim();
      const winnersOverride = interaction.options.getInteger('winners') || null;
      const result = await rerollGiveaway(interaction.client, messageId, winnersOverride);
      if (!result.ok) {
        return interaction.reply({ content: result.error || 'Could not reroll giveaway.', ephemeral: true });
      }
      const winnerMentions = result.winners.map(id => `<@${id}>`).join(', ');
      return interaction.reply({ content: `Giveaway rerolled. New winner(s): ${winnerMentions}.`, ephemeral: true });
    }
  }
};
