/**
 * General Command: /ping
 */

const { SlashCommandBuilder } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { db } = require('../../../shared');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check bot latency, gateway heartbeat, and system health'),

  async execute(interaction) {
    const sent = await interaction.deferReply({ fetchReply: true });

    const roundtrip = sent.createdTimestamp - interaction.createdTimestamp;
    const wsLatency = interaction.client.ws.ping;
    const memoryMB = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);

    const embed = createRichEmbed({ title: '🏓 Pong! System Health Status', color: '#5865F2', fields: [{ name: 'Gateway Latency', value: `\`${wsLatency}ms\``, inline: true },
        { name: 'API Roundtrip', value: `\`${roundtrip}ms\``, inline: true },
        { name: 'Database Engine', value: `\`${db.getDriver().toUpperCase()}\``, inline: true },
        { name: 'Memory Usage', value: `\`${memoryMB} MB\``, inline: true },
        { name: 'Node.js', value: `\`${process.version}\``, inline: true },
        { name: 'Uptime', value: `<t:${Math.floor(Date.now() / 1000 - process.uptime())}:R>`, inline: true }], module: "General" });

    return interaction.editReply({ embeds: [embed] });
  }
};
