/**
 * REST API Endpoints for Dashboard UI Actions
 */

const express = require('express');
const router = express.Router();
const { requireAdminAuth, canManageGuild, verifyAdminCredentials } = require('../middleware/auth');
const fs = require('fs');
const path = require('path');
const { REST, Routes } = require('discord.js');
const { db, setupState, instanceSettings } = require('../../shared');
const { encrypt, decrypt } = require('../../shared/config');
const bcrypt = require('bcryptjs');
const {
  publishReactionPanel,
  sendEmbedAnnouncement,
  getInProcessClient,
  publishTicketPanel,
  publishApplicationPanel,
  updateApplicationPanelMessage,
  getClientForGuild
} = require('../middleware/botClient');
const { applySettings } = require('../../bot/utils/presenceManager');
const { botManager } = require('../../bot/BotManager');
const { reviewLeaveRequest } = require('../../bot/utils/staffManager');
const { releaseQuarantine } = require('../../bot/utils/probationGate');
const logger = require('../../shared/utils/logger');

// 1. General & Module Settings Save
router.post('/guilds/:guildId/general', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const current = await db.guilds.get(guildId);

  const prefix = req.body.prefix || current.prefix;
  const language = req.body.language || current.language;
  const embedColor = req.body.embedColor || current.embedColor;

  // Rebuild modules map from form data
  const modules = { ...current.modules };
  if (req.body.modules) {
    Object.keys(modules).forEach(k => {
      modules[k] = req.body.modules[k] === true || req.body.modules[k] === 'true';
    });
  }

  await db.guilds.update(guildId, { prefix, language, embedColor, modules });
  return res.json({ success: true, message: 'General settings updated successfully!' });
});

// 2. Auto-Mod Settings Save
router.post('/guilds/:guildId/automod', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const current = await db.guilds.get(guildId);

  let bannedWords = [];
  if (typeof req.body.bannedWords === 'string') {
    bannedWords = req.body.bannedWords.split(/[,\n]/).map(w => w.trim()).filter(Boolean);
  }

  const automod = {
    ...current.automod,
    antiInvites: Boolean(req.body.antiInvites),
    antiLinks: Boolean(req.body.antiLinks),
    antiSpam: Boolean(req.body.antiSpam),
    mentionThreshold: parseInt(req.body.mentionThreshold, 10) || 5,
    emojiThreshold: parseInt(req.body.emojiThreshold, 10) || 8,
    bannedWords
  };

  const stickyRoles = {
    ...current.stickyRoles,
    enabled: Boolean(req.body.stickyRolesEnabled)
  };

  await db.guilds.update(guildId, { automod, stickyRoles });
  return res.json({ success: true, message: 'Auto-Moderation rules updated successfully!' });
});

// 3. Welcomer & Farewell Save (Channel + Direct Message Text/Embeds)
router.post('/guilds/:guildId/welcomer', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const current = await db.guilds.get(guildId);
  const parseBool = (v) => v === true || v === 'true' || v === 'on';

  const buildButtons = (label1, url1, label2, url2) => {
    const btns = [];
    if (label1 && url1) btns.push({ label: String(label1).trim(), url: String(url1).trim() });
    if (label2 && url2) btns.push({ label: String(label2).trim(), url: String(url2).trim() });
    return btns;
  };

  const parseEmbedObj = (raw, fallback = {}) => {
    if (!raw || typeof raw !== 'object') return fallback;
    let fields = [];
    if (Array.isArray(raw.fields)) fields = raw.fields;
    else if (raw.fieldsJson) {
      try { fields = JSON.parse(raw.fieldsJson) || []; } catch { fields = []; }
    }
    return {
      ...fallback,
      authorName: raw.authorName ?? fallback.authorName ?? '',
      authorIconUrl: raw.authorIconUrl ?? fallback.authorIconUrl ?? '',
      title: raw.title ?? fallback.title ?? '',
      description: raw.description ?? fallback.description ?? '',
      color: raw.color || fallback.color || '#6366F1',
      thumbnailUrl: raw.thumbnailUrl ?? fallback.thumbnailUrl ?? '',
      imageUrl: raw.imageUrl ?? raw.bannerUrl ?? fallback.imageUrl ?? '',
      footerText: raw.footerText ?? fallback.footerText ?? '',
      footerIconUrl: raw.footerIconUrl ?? fallback.footerIconUrl ?? '',
      fields
    };
  };

  const welcome = {
    ...current.welcome,
    enabled: parseBool(req.body.welcomeEnabled),
    channelId: req.body.welcomeChannelId || '',
    message: req.body.welcomeMessage ?? current.welcome?.message ?? '',
    outputMode: ['embed', 'plain_text', 'display_card'].includes(req.body.welcomeOutputMode)
      ? req.body.welcomeOutputMode
      : (current.welcome?.outputMode || 'embed'),
    sendCard: parseBool(req.body.welcomeSendCard),
    embed: parseEmbedObj(req.body.welcomeEmbed, current.welcome?.embed || {}),
    displayCardConfig: {
      ...(current.welcome?.displayCardConfig || {}),
      ...(req.body.welcomeDisplayCardConfig || {})
    },
    dmEnabled: parseBool(req.body.welcomeDmEnabled),
    dmType: req.body.welcomeDmType === 'embed' ? 'embed' : 'text',
    dmText: req.body.welcomeDmText ?? current.welcome?.dmText ?? '',
    dmEmbed: {
      title: req.body.welcomeDmTitle ?? current.welcome?.dmEmbed?.title ?? '',
      description: req.body.welcomeDmDescription ?? current.welcome?.dmEmbed?.description ?? '',
      color: req.body.welcomeDmColor || current.welcome?.dmEmbed?.color || '#6366F1',
      footer: req.body.welcomeDmFooter ?? current.welcome?.dmEmbed?.footer ?? '',
      buttons: buildButtons(
        req.body.welcomeDmBtn1Label,
        req.body.welcomeDmBtn1Url,
        req.body.welcomeDmBtn2Label,
        req.body.welcomeDmBtn2Url
      )
    }
  };

  const farewell = {
    ...current.farewell,
    enabled: parseBool(req.body.farewellEnabled),
    channelId: req.body.farewellChannelId || '',
    message: req.body.farewellMessage ?? current.farewell?.message ?? '',
    outputMode: ['embed', 'plain_text', 'display_card'].includes(req.body.farewellOutputMode)
      ? req.body.farewellOutputMode
      : (current.farewell?.outputMode || 'embed'),
    sendCard: parseBool(req.body.farewellSendCard),
    embed: parseEmbedObj(req.body.farewellEmbed, current.farewell?.embed || {}),
    displayCardConfig: {
      ...(current.farewell?.displayCardConfig || {}),
      ...(req.body.farewellDisplayCardConfig || {})
    },
    dmEnabled: parseBool(req.body.farewellDmEnabled),
    dmType: req.body.farewellDmType === 'embed' ? 'embed' : 'text',
    dmText: req.body.farewellDmText ?? current.farewell?.dmText ?? '',
    dmEmbed: {
      title: req.body.farewellDmTitle ?? current.farewell?.dmEmbed?.title ?? '',
      description: req.body.farewellDmDescription ?? current.farewell?.dmEmbed?.description ?? '',
      color: req.body.farewellDmColor || current.farewell?.dmEmbed?.color || '#EF4444',
      footer: req.body.farewellDmFooter ?? current.farewell?.dmEmbed?.footer ?? '',
      buttons: buildButtons(
        req.body.farewellDmBtn1Label,
        req.body.farewellDmBtn1Url,
        req.body.farewellDmBtn2Label,
        req.body.farewellDmBtn2Url
      )
    }
  };

  await db.guilds.update(guildId, { welcome, farewell });
  return res.json({ success: true, message: 'Welcome & Farewell channel and DM settings updated!' });
});

// 3b. Test Welcome / Test Farewell Sender
router.post('/guilds/:guildId/welcomer/test', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { sendTestGreeting } = require('../../modules/welcome');
    const guildId = req.params.guildId;
    const type = req.body?.type === 'farewell' ? 'farewell' : 'welcome';
    const channelId = String(req.body?.channelId || '').trim();
    const settings = await db.guilds.get(guildId);
    const result = await sendTestGreeting({
      guildId,
      type,
      channelId,
      settings,
      sampleUser: {
        id: req.session?.discordUser?.id || '',
        username: req.session?.username || 'SampleMember',
        tag: req.session?.discordUser?.username || req.session?.username || 'SampleMember'
      }
    });
    return res.json({
      success: true,
      transport: result.transport,
      mode: result.mode,
      message: `Test ${type} sent to <#${result.channelId}> (${result.mode}, ${result.transport}).`
    });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message || 'Could not send test greeting.' });
  }
});

// 4. Leveling Settings Save
router.post('/guilds/:guildId/leveling', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const current = await db.guilds.get(guildId);

  const leveling = {
    ...current.leveling,
    xpRate: parseFloat(req.body.xpRate) || 1.0,
    announcementChannelId: req.body.announcementChannelId || '',
    message: req.body.levelMessage || ''
  };

  await db.guilds.update(guildId, { leveling });
  return res.json({ success: true, message: 'Leveling settings updated successfully!' });
});

// 5. Ticket Configuration Save
router.post('/guilds/:guildId/tickets', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const current = await db.guilds.get(guildId);

  const tickets = {
    ...current.tickets,
    supportRoleId: req.body.supportRoleId || '',
    categoryId: req.body.categoryId || '',
    logChannelId: req.body.logChannelId || ''
  };

  await db.guilds.update(guildId, { tickets });
  return res.json({ success: true, message: 'Support ticket settings saved!' });
});

// 5b. Ticket Categories CRUD
router.post('/guilds/:guildId/tickets/categories', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const {
      id,
      name,
      emoji,
      description,
      buttonColor,
      discordCategoryId,
      closedCategoryId,
      channelNamePattern,
      supportRoleIds,
      modalQuestions,
      welcomeEmbed,
      maxOpenPerUser,
      autoCloseInactiveHours
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Category name is required.' });
    }

    const catId = id || `cat_${Date.now()}`;
    const saved = await db.ticketCategories.save(catId, {
      guildId,
      name: name.trim(),
      emoji: emoji || '',
      description: description || '',
      buttonColor: buttonColor || 'Primary',
      discordCategoryId: discordCategoryId || '',
      closedCategoryId: closedCategoryId || '',
      channelNamePattern: channelNamePattern || 'ticket-{category}-{username}-{count}',
      supportRoleIds: Array.isArray(supportRoleIds) ? supportRoleIds : (supportRoleIds ? [supportRoleIds] : []),
      modalQuestions: typeof modalQuestions === 'string' ? JSON.parse(modalQuestions) : (modalQuestions || []),
      welcomeEmbed: typeof welcomeEmbed === 'string' ? JSON.parse(welcomeEmbed) : (welcomeEmbed || {}),
      maxOpenPerUser: parseInt(maxOpenPerUser, 10) || 1,
      autoCloseInactiveHours: parseInt(autoCloseInactiveHours, 10) || 0
    });

    return res.json({ success: true, message: 'Category saved successfully!', category: saved });
  } catch (err) {
    logger.error('Failed to save ticket category', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save ticket category.' });
  }
});

router.delete('/guilds/:guildId/tickets/categories/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    await db.ticketCategories.delete(req.params.id);
    return res.json({ success: true, message: 'Category deleted successfully!' });
  } catch (err) {
    logger.error('Failed to delete ticket category', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to delete category.' });
  }
});

// 5c. Ticket Panels CRUD & Discord Publisher
router.post('/guilds/:guildId/tickets/panels', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const { id, title, description, color, bannerUrl, selectorStyle, categoryIds } = req.body;

    const panelId = id || `panel_${Date.now()}`;
    const saved = await db.ticketPanels.save(panelId, {
      guildId,
      selectorStyle: selectorStyle || 'buttons',
      panelEmbed: {
        title: title || 'Server Support Desk',
        description: description || 'Select a department below to open a ticket.',
        color: color || '#5865F2',
        bannerUrl: bannerUrl || '',
        footer: 'Tickets are handled privately with staff'
      },
      categoryIds: Array.isArray(categoryIds) ? categoryIds : (categoryIds ? [categoryIds] : [])
    });

    return res.json({ success: true, message: 'Ticket panel configuration saved!', panel: saved });
  } catch (err) {
    logger.error('Failed to save ticket panel', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save panel.' });
  }
});

router.delete('/guilds/:guildId/tickets/panels/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    await db.ticketPanels.delete(req.params.id);
    return res.json({ success: true, message: 'Ticket panel deleted successfully!' });
  } catch (err) {
    logger.error('Failed to delete ticket panel', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to delete panel.' });
  }
});

router.post('/guilds/:guildId/tickets/publish-panel', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const { panelId, channelId } = req.body;

    if (!panelId || !channelId) {
      return res.status(400).json({ success: false, error: 'Panel ID and target Channel ID are required.' });
    }

    const panel = await db.ticketPanels.get(panelId);
    if (!panel) return res.status(404).json({ success: false, error: 'Panel configuration not found.' });

    const allCategories = await db.ticketCategories.list(guildId);
    const categoriesToPublish = Array.isArray(panel.categoryIds) && panel.categoryIds.length > 0
      ? allCategories.filter(c => panel.categoryIds.includes(c.id))
      : allCategories;

    if (categoriesToPublish.length === 0) {
      return res.status(400).json({ success: false, error: 'No ticket categories assigned to this panel.' });
    }

    const published = await publishTicketPanel(guildId, channelId, panel, categoriesToPublish);

    await db.ticketPanels.save(panelId, {
      channelId,
      messageId: published.id
    });

    return res.json({ success: true, message: 'Ticket panel published live to Discord!', messageId: published.id });
  } catch (err) {
    logger.error('Failed to publish ticket panel to Discord', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to post ticket panel to Discord.' });
  }
});

// 6. Publish Reaction & Button Role Panel to Discord
router.post('/guilds/:guildId/publish-reaction-panel', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const { channelId, title, description, mode } = req.body;

  const labels = Array.isArray(req.body['roleLabel[]']) ? req.body['roleLabel[]'] : [req.body['roleLabel[]'] || 'Role'];
  const emojis = Array.isArray(req.body['roleEmoji[]']) ? req.body['roleEmoji[]'] : [req.body['roleEmoji[]'] || ''];
  const roleIds = Array.isArray(req.body['roleId[]']) ? req.body['roleId[]'] : [req.body['roleId[]']];

  const buttons = [];
  for (let i = 0; i < roleIds.length; i++) {
    if (roleIds[i]) {
      buttons.push({
        label: labels[i] || 'Role',
        emoji: emojis[i] || undefined,
        roleId: roleIds[i]
      });
    }
  }

  if (buttons.length === 0) {
    return res.status(400).json({ success: false, error: 'Please specify at least one role button.' });
  }

  try {
    const publishedMsg = await publishReactionPanel(guildId, channelId, title, description, buttons, mode || 'normal');

    // Register panel in DB
    const current = await db.guilds.get(guildId);
    const reactionRoles = current.reactionRoles || [];
    reactionRoles.push({
      panelId: `panel_${Date.now()}`,
      channelId,
      messageId: publishedMsg.id,
      title,
      description,
      mode: mode || 'normal',
      roles: buttons
    });
    await db.guilds.update(guildId, { reactionRoles });

    return res.json({ success: true, message: 'Reaction Role Panel published successfully to Discord!' });
  } catch (err) {
    logger.error('Failed to publish reaction panel to Discord', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to post message to Discord.' });
  }
});

// 7. Send Embed Announcement to Discord Channel
router.post('/guilds/:guildId/send-embed', requireAdminAuth, canManageGuild, async (req, res) => {
  const { channelId, title, description, color, thumbnailUrl, imageUrl, footerText } = req.body;

  if (!channelId || !title || !description) {
    return res.status(400).json({ success: false, error: 'Channel, Title, and Description are required.' });
  }

  try {
    await sendEmbedAnnouncement(channelId, { title, description, color, thumbnailUrl, imageUrl, footerText });
    return res.json({ success: true, message: 'Embed announcement sent successfully!' });
  } catch (err) {
    logger.error('Failed to send embed announcement', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to send embed.' });
  }
});

// 8. Custom Commands CRUD
router.post('/guilds/:guildId/custom-commands', requireAdminAuth, canManageGuild, async (req, res) => {
  const { trigger, response } = req.body;
  if (!trigger || !response) {
    return res.status(400).json({ success: false, error: 'Trigger and Response are required.' });
  }

  await db.customCommands.set(req.params.guildId, trigger, response, req.session.user.username);
  return res.json({ success: true, message: 'Command saved!' });
});

router.delete('/guilds/:guildId/custom-commands/:trigger', requireAdminAuth, canManageGuild, async (req, res) => {
  await db.customCommands.remove(req.params.guildId, req.params.trigger);
  return res.json({ success: true, message: 'Command deleted.' });
});

// 9. Level Role Rewards CRUD
router.post('/guilds/:guildId/level-roles', requireAdminAuth, canManageGuild, async (req, res) => {
  const level = parseInt(req.body.level, 10);
  const roleId = req.body.roleId;

  if (isNaN(level) || !roleId) {
    return res.status(400).json({ success: false, error: 'Valid Level and Role are required.' });
  }

  const current = await db.guilds.get(req.params.guildId);
  const leveling = current.leveling || {};
  let levelRoles = leveling.levelRoles || [];

  levelRoles = levelRoles.filter(r => r.level !== level);
  levelRoles.push({ level, roleId });
  levelRoles.sort((a, b) => a.level - b.level);

  leveling.levelRoles = levelRoles;
  await db.guilds.update(req.params.guildId, { leveling });

  return res.json({ success: true, message: 'Level role reward added!' });
});

router.delete('/guilds/:guildId/level-roles/:level', requireAdminAuth, canManageGuild, async (req, res) => {
  const level = parseInt(req.params.level, 10);
  const current = await db.guilds.get(req.params.guildId);
  const leveling = current.leveling || {};
  leveling.levelRoles = (leveling.levelRoles || []).filter(r => r.level !== level);

  await db.guilds.update(req.params.guildId, { leveling });
  return res.json({ success: true, message: 'Level role removed.' });
});

// 10. Server Shop CRUD
router.post('/guilds/:guildId/shop-items', requireAdminAuth, canManageGuild, async (req, res) => {
  const { name, price, roleId, description } = req.body;
  if (!name || isNaN(price)) {
    return res.status(400).json({ success: false, error: 'Item Name and Price are required.' });
  }

  await db.shop.add({
    guildId: req.params.guildId,
    name,
    price: parseInt(price, 10),
    roleId: roleId || null,
    description: description || ''
  });

  return res.json({ success: true, message: 'Shop item created!' });
});

router.delete('/guilds/:guildId/shop-items/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  await db.shop.remove(req.params.guildId, req.params.id);
  return res.json({ success: true, message: 'Shop item deleted.' });
});

// 11. Global Bot Presence & Status API
router.post('/bot/presence', requireAdminAuth, async (req, res) => {
  try {
    const { status, rotationEnabled, rotationIntervalSeconds } = req.body;
    let activities = req.body.activities;

    if (typeof activities === 'string') {
      try {
        activities = JSON.parse(activities);
      } catch {
        activities = [];
      }
    }

    if (!Array.isArray(activities) || activities.length === 0) {
      activities = [{ type: 'CUSTOM', text: 'Protecting {servers} servers with {users} users', url: '' }];
    }

    const payload = {
      status: ['online', 'idle', 'dnd', 'invisible'].includes(status) ? status : 'online',
      rotationEnabled: rotationEnabled === true || rotationEnabled === 'true' || rotationEnabled === 'on',
      rotationIntervalSeconds: Math.max(15, Math.min(300, parseInt(rotationIntervalSeconds, 10) || 30)),
      activities: activities.map(a => ({
        type: (a.type || 'CUSTOM').toUpperCase(),
        text: (a.text || '').trim(),
        url: (a.url || '').trim()
      }))
    };

    const saved = await db.botSettings.set(payload);

    // Apply immediately to live in-process Discord client if present
    const botClient = getInProcessClient();
    if (botClient && botClient.user) {
      applySettings(botClient, saved);
    }

    logger.success('Global bot presence settings updated via Web Dashboard', 'PRESENCE_API');
    return res.json({ success: true, message: 'Bot presence applied and saved successfully!', settings: saved });
  } catch (err) {
    logger.error('Failed to update bot presence', err, 'PRESENCE_API');
    return res.status(500).json({ success: false, error: 'Internal server error updating bot presence.' });
  }
});

// 12. Invite Tracker Settings API
router.post('/guilds/:guildId/invites/settings', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const current = await db.guilds.get(guildId);

    const enabled = req.body.enabled === true || req.body.enabled === 'true' || req.body.enabled === 'on';
    const minAccountAgeDays = Math.max(0, parseInt(req.body.minAccountAgeDays, 10) || 7);
    const subtractLeaves = req.body.subtractLeaves === true || req.body.subtractLeaves === 'true' || req.body.subtractLeaves === 'on';

    const joinChannelId = req.body.joinChannelId !== undefined ? req.body.joinChannelId : (current.inviteTracking?.joinChannelId || '');
    const joinCardEnabled = req.body.joinCardEnabled === true || req.body.joinCardEnabled === 'true' || req.body.joinCardEnabled === 'on';
    const joinAccentColor = req.body.joinAccentColor || current.inviteTracking?.joinAccentColor || '#5865F2';
    const joinGradientStart = req.body.joinGradientStart || current.inviteTracking?.joinGradientStart || '#0B0E14';
    const joinGradientEnd = req.body.joinGradientEnd || current.inviteTracking?.joinGradientEnd || '#131823';

    const joinEmbed = {
      author: req.body.joinAuthor || current.inviteTracking?.joinEmbed?.author || 'New Member Arrived',
      description: req.body.joinDescription || current.inviteTracking?.joinEmbed?.description ||
        'Welcome {user} (**{user.tag}**) to **{server}**.\n\n**Invited by:** {inviter} (**{inviter.tag}**)\n**Inviter Total:** **{inviter.invites}** invites (`{invite.code}`)\n**Member Count:** #{member_count}',
      color: joinAccentColor
    };

    const leaveChannelId = req.body.leaveChannelId !== undefined ? req.body.leaveChannelId : (current.inviteTracking?.leaveChannelId || '');
    const leaveEmbed = {
      description: req.body.leaveDescription || current.inviteTracking?.leaveEmbed?.description ||
        '**{user.tag}** has left the server.\nInvited by **{inviter.tag}** — they now have **{inviter.invites}** invites.',
      color: req.body.leaveColor || current.inviteTracking?.leaveEmbed?.color || '#EF4444'
    };

    const inviteTracking = {
      ...(current.inviteTracking || {}),
      enabled,
      minAccountAgeDays,
      subtractLeaves,
      joinChannelId,
      joinCardEnabled,
      joinAccentColor,
      joinGradientStart,
      joinGradientEnd,
      joinEmbed,
      leaveChannelId,
      leaveEmbed
    };

    const modules = {
      ...(current.modules || {}),
      inviteTracker: enabled
    };

    await db.guilds.update(guildId, { inviteTracking, modules });
    return res.json({ success: true, message: 'Invite Tracker settings updated successfully!' });
  } catch (err) {
    logger.error('Failed to update invite settings', err, 'INVITES_API');
    return res.status(500).json({ success: false, error: 'Internal error updating invite settings.' });
  }
});

// 13. Invite Role Rewards API
router.post('/guilds/:guildId/invites/rewards', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const threshold = parseInt(req.body.threshold, 10);
    const roleId = req.body.roleId;

    if (isNaN(threshold) || threshold < 1 || !roleId) {
      return res.status(400).json({ success: false, error: 'Valid invite threshold (>0) and Role are required.' });
    }

    const current = await db.guilds.get(guildId);
    const inviteTracking = current.inviteTracking || { enabled: true, minAccountAgeDays: 7, subtractLeaves: true, rewards: [] };
    let rewards = inviteTracking.rewards || [];

    // Filter out existing reward for same threshold and replace
    rewards = rewards.filter(r => parseInt(r.threshold, 10) !== threshold);
    rewards.push({ threshold, roleId });
    rewards.sort((a, b) => a.threshold - b.threshold);

    inviteTracking.rewards = rewards;
    await db.guilds.update(guildId, { inviteTracking });

    return res.json({ success: true, message: 'Invite milestone role reward added!' });
  } catch (err) {
    logger.error('Failed to add invite role reward', err, 'INVITES_API');
    return res.status(500).json({ success: false, error: 'Internal error adding invite role reward.' });
  }
});

router.delete('/guilds/:guildId/invites/rewards/:threshold', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const threshold = parseInt(req.params.threshold, 10);

    const current = await db.guilds.get(guildId);
    const inviteTracking = current.inviteTracking || { enabled: true, minAccountAgeDays: 7, subtractLeaves: true, rewards: [] };
    inviteTracking.rewards = (inviteTracking.rewards || []).filter(r => parseInt(r.threshold, 10) !== threshold);

    await db.guilds.update(guildId, { inviteTracking });
    return res.json({ success: true, message: 'Role reward removed.' });
  } catch (err) {
    logger.error('Failed to delete invite role reward', err, 'INVITES_API');
    return res.status(500).json({ success: false, error: 'Internal error deleting invite role reward.' });
  }
});

// 14. Manual Bonus / Reset Invites API
router.post('/guilds/:guildId/invites/bonus', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const { userId, amount } = req.body;

    if (!userId || isNaN(parseInt(amount, 10))) {
      return res.status(400).json({ success: false, error: 'User ID and integer Amount are required.' });
    }

    const updated = await db.invites.addBonus(guildId, userId, parseInt(amount, 10));
    return res.json({ success: true, message: `Successfully updated bonus invites for user!`, record: updated });
  } catch (err) {
    logger.error('Failed to add bonus invites', err, 'INVITES_API');
    return res.status(500).json({ success: false, error: 'Internal error modifying bonus invites.' });
  }
});

router.post('/guilds/:guildId/invites/reset', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const userId = req.body.userId || null;

    await db.invites.reset(guildId, userId);
    return res.json({ success: true, message: userId ? `Invites reset for user ${userId}.` : 'All server invites reset to 0.' });
  } catch (err) {
    logger.error('Failed to reset invites', err, 'INVITES_API');
    return res.status(500).json({ success: false, error: 'Internal error resetting invites.' });
  }
});

// 15. Legal Documents & Discord Verification API
router.post('/bot/legal', requireAdminAuth, async (req, res) => {
  try {
    const { contactEmail, supportServerInvite, privacyPolicy, termsOfService } = req.body;

    const saved = await db.legalDocuments.set({
      contactEmail,
      supportServerInvite,
      privacyPolicy: typeof privacyPolicy === 'string' ? privacyPolicy : privacyPolicy?.content,
      termsOfService: typeof termsOfService === 'string' ? termsOfService : termsOfService?.content
    });

    logger.success('Discord Verification Legal Documents updated via Web Dashboard', 'LEGAL_API');
    return res.json({ success: true, message: 'Legal documents saved and published live!', documents: saved });
  } catch (err) {
    logger.error('Failed to update legal documents', err, 'LEGAL_API');
    return res.status(500).json({ success: false, error: 'Internal server error saving legal documents.' });
  }
});

router.post('/bot/legal/reset', requireAdminAuth, async (req, res) => {
  try {
    const { contactEmail, supportServerInvite } = req.body;
    const resetDocs = await db.legalDocuments.resetToDefault(contactEmail, supportServerInvite);

    logger.info('Reset legal documents to verification-ready defaults', 'LEGAL_API');
    return res.json({ success: true, message: 'Reset to verification-ready default templates!', documents: resetDocs });
  } catch (err) {
    logger.error('Failed to reset legal documents', err, 'LEGAL_API');
    return res.status(500).json({ success: false, error: 'Internal error resetting legal documents.' });
  }
});

// 15b. Staff & Community Applications API
router.post('/guilds/:guildId/applications/forms', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const {
      id,
      name,
      description,
      isOpen,
      submission_mode,
      web_theme_config,
      title,
      color,
      buttonText,
      bannerUrl,
      reviewChannelId,
      questions,
      requiredRoleIds,
      blockedRoleIds,
      minAccountAgeDays,
      minServerDays,
      reapplyCooldownHours,
      acceptRoleIds,
      removeRoleIds,
      acceptDmTitle,
      acceptDmDesc,
      acceptDmColor,
      denyDmTitle,
      denyDmDesc,
      denyDmColor
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Application position title is required.' });
    }

    const validModes = ['dm', 'discord_modal', 'web'];
    const normalizedMode = validModes.includes(submission_mode) ? submission_mode : 'discord_modal';
    const parsedWebTheme = typeof web_theme_config === 'string'
      ? JSON.parse(web_theme_config)
      : (web_theme_config || {});

    const formId = id || `form_${Date.now()}`;
    const bodyPanelEmbed = req.body.panelEmbed && typeof req.body.panelEmbed === 'object' ? req.body.panelEmbed : null;
    const saved = await db.applicationForms.save(formId, {
      guildId,
      category: req.body.category === 'custom' ? 'custom' : 'staff',
      name: name.trim(),
      description: description || '',
      isOpen: isOpen !== false && isOpen !== 'false',
      submission_mode: normalizedMode,
      outputMode: ['embed', 'plain_text', 'display_card'].includes(req.body.outputMode) ? req.body.outputMode : 'embed',
      plainTextTemplate: req.body.plainTextTemplate !== undefined ? String(req.body.plainTextTemplate) : undefined,
      web_theme_config: parsedWebTheme,
      panelEmbed: bodyPanelEmbed
        ? {
            ...bodyPanelEmbed,
            title: bodyPanelEmbed.title || title || name.trim(),
            description: bodyPanelEmbed.description || description || 'Click below to submit your application.',
            color: bodyPanelEmbed.color || color || '#6366F1',
            buttonText: bodyPanelEmbed.buttonText || buttonText || 'Apply Now',
            imageUrl: bodyPanelEmbed.imageUrl || bodyPanelEmbed.bannerUrl || bannerUrl || '',
            bannerUrl: bodyPanelEmbed.bannerUrl || bodyPanelEmbed.imageUrl || bannerUrl || ''
          }
        : {
            title: title || name.trim(),
            description: description || 'Click below to submit your application.',
            color: color || '#6366F1',
            buttonText: buttonText || 'Apply Now',
            imageUrl: bannerUrl || '',
            bannerUrl: bannerUrl || ''
          },
      reviewChannelId: reviewChannelId || '',
      pingRoleId: req.body.pingRoleId || '',
      questions: typeof questions === 'string' ? JSON.parse(questions) : (questions || []),
      requiredRoleIds: Array.isArray(requiredRoleIds) ? requiredRoleIds : (requiredRoleIds ? [requiredRoleIds] : []),
      blockedRoleIds: Array.isArray(blockedRoleIds) ? blockedRoleIds : (blockedRoleIds ? [blockedRoleIds] : []),
      minAccountAgeDays: parseInt(minAccountAgeDays, 10) || 0,
      minServerDays: parseInt(minServerDays, 10) || 0,
      reapplyCooldownHours: parseInt(reapplyCooldownHours, 10) || 24,
      acceptRoleIds: Array.isArray(acceptRoleIds) ? acceptRoleIds : (acceptRoleIds ? [acceptRoleIds] : []),
      removeRoleIds: Array.isArray(removeRoleIds) ? removeRoleIds : (removeRoleIds ? [removeRoleIds] : []),
      acceptDmEmbed: {
        title: acceptDmTitle || 'Application Accepted',
        description: acceptDmDesc || 'Congratulations! Your application has been accepted.',
        color: acceptDmColor || '#57F287'
      },
      denyDmEmbed: {
        title: denyDmTitle || 'Application Update',
        description: denyDmDesc || 'Thank you for your interest. Unfortunately your application was not accepted at this time.',
        color: denyDmColor || '#ED4245'
      }
    });

    return res.json({ success: true, message: 'Application form saved successfully!', form: saved });
  } catch (err) {
    logger.error('Failed to save application form', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save application form.' });
  }
});

router.post('/guilds/:guildId/applications/forms/:formId/toggle', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, formId } = req.params;
    const form = await db.applicationForms.get(formId);
    if (!form) return res.status(404).json({ success: false, error: 'Form not found.' });

    const newIsOpen = !form.isOpen;
    const updated = await db.applicationForms.save(formId, { isOpen: newIsOpen });

    // Live update published panel button if available
    if (form.panelChannelId && form.panelMessageId) {
      await updateApplicationPanelMessage(guildId, form.panelChannelId, form.panelMessageId, updated);
    }

    return res.json({ success: true, message: `Application status toggled to: ${newIsOpen ? 'OPEN' : 'CLOSED'}`, isOpen: newIsOpen });
  } catch (err) {
    logger.error('Failed to toggle application form status', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to toggle status.' });
  }
});

router.delete('/guilds/:guildId/applications/forms/:formId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    await db.applicationForms.delete(req.params.formId);
    return res.json({ success: true, message: 'Application position deleted.' });
  } catch (err) {
    logger.error('Failed to delete application form', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to delete form.' });
  }
});

router.post('/guilds/:guildId/applications/publish-panel', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const { formId, channelId } = req.body;

    if (!formId || !channelId) {
      return res.status(400).json({ success: false, error: 'Form ID and Channel ID are required.' });
    }

    const form = await db.applicationForms.get(formId);
    if (!form) return res.status(404).json({ success: false, error: 'Form configuration not found.' });

    if (form.submission_mode === 'web') {
      const isPrem = await db.premiumStatus.isActive(guildId);
      if (!isPrem) {
        return res.status(403).json({
          success: false,
          requiresPremium: true,
          error: 'Publishing a Custom Website Form requires an OmniBots Premium license. Enable Premium Preview or get OmniBots Premium on /premium.'
        });
      }
    }

    const published = await publishApplicationPanel(guildId, channelId, form);

    await db.applicationForms.save(formId, {
      panelChannelId: channelId,
      panelMessageId: published.id
    });

    return res.json({ success: true, message: 'Application panel published live to Discord!', messageId: published.id });
  } catch (err) {
    logger.error('Failed to publish application panel to Discord', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to post panel to Discord.' });
  }
});

router.post('/guilds/:guildId/applications/submissions/:subId/status', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, subId } = req.params;
    const { status, note } = req.body;

    if (!['accepted', 'denied'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Status must be accepted or denied.' });
    }

    const submission = await db.applicationSubmissions.get(subId);
    if (!submission) return res.status(404).json({ success: false, error: 'Submission not found.' });

    const form = await db.applicationForms.get(submission.formId);
    const client = getClientForGuild(guildId);
    const guild = client?.guilds?.cache?.get(guildId);
    const applicantMember = guild ? await guild.members.fetch(submission.applicantId).catch(() => null) : null;

    if (status === 'accepted') {
      if (applicantMember && form) {
        if (Array.isArray(form.acceptRoleIds)) {
          for (const roleId of form.acceptRoleIds) {
            if (guild.roles.cache.has(roleId)) await applicantMember.roles.add(roleId).catch(() => {});
          }
        }
        if (Array.isArray(form.removeRoleIds)) {
          for (const roleId of form.removeRoleIds) {
            if (guild.roles.cache.has(roleId)) await applicantMember.roles.remove(roleId).catch(() => {});
          }
        }
      }

      if (applicantMember) {
        try {
          const { EmbedBuilder } = require('discord.js');
          const dmCfg = form?.acceptDmEmbed || {};
          const dmEmbed = new EmbedBuilder()
            .setTitle(dmCfg.title || 'Application Accepted')
            .setColor(dmCfg.color || '#57F287')
            .setDescription(`${dmCfg.description || 'Congratulations! Your application has been accepted.'}\n\n**Note from Staff:**\n> ${note || 'Welcome to the team!'}`)
            .setTimestamp();
          await applicantMember.send({ embeds: [dmEmbed] }).catch(() => {});
        } catch {}
      }
    } else {
      if (applicantMember) {
        try {
          const { EmbedBuilder } = require('discord.js');
          const dmCfg = form?.denyDmEmbed || {};
          const dmEmbed = new EmbedBuilder()
            .setTitle(dmCfg.title || 'Application Update')
            .setColor(dmCfg.color || '#ED4245')
            .setDescription(`${dmCfg.description || 'Thank you for your interest. Unfortunately your application was not accepted at this time.'}\n\n**Reason:**\n> ${note || 'Rejected by staff.'}`)
            .setTimestamp();
          await applicantMember.send({ embeds: [dmEmbed] }).catch(() => {});
        } catch {}
      }
    }

    await db.applicationSubmissions.update(subId, {
      status,
      reviewedBy: 'web_admin',
      reviewedByTag: 'Dashboard Admin',
      reviewNote: note || '',
      reviewedAt: Date.now()
    });

    return res.json({ success: true, message: `Submission marked as ${status.toUpperCase()}!` });
  } catch (err) {
    logger.error('Failed to update submission status', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to update submission status.' });
  }
});

// Toggle Guild Premium Mode / Preview
router.post('/guilds/:guildId/premium/toggle', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const current = await db.premiumStatus.isActive(guildId);
    const next = req.body?.enabled !== undefined ? Boolean(req.body.enabled === true || req.body.enabled === 'true') : !current;
    await db.premiumStatus.setGuildPremium(guildId, next);
    return res.json({
      success: true,
      isPremium: next || String(process.env.OMNIBOTS_PREMIUM || '').toLowerCase() === 'true',
      message: next ? 'OmniBots Premium Preview enabled for this server.' : 'OmniBots Premium Preview disabled for this server.'
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating premium toggle.' });
  }
});

router.delete('/guilds/:guildId/applications/submissions/:subId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    await db.applicationSubmissions.delete(req.params.subId);
    return res.json({ success: true, message: 'Submission deleted.' });
  } catch (err) {
    logger.error('Failed to delete submission', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to delete submission.' });
  }
});

// 16. Multi-Bot Fleet Management API
router.get('/bots', requireAdminAuth, async (req, res) => {
  try {
    const list = await botManager.listBots();
    return res.json({ success: true, bots: list });
  } catch (err) {
    logger.error('Failed to list bots', err, 'BOT_API');
    return res.status(500).json({ success: false, error: 'Internal server error listing bots.' });
  }
});

router.post('/bots', requireAdminAuth, async (req, res) => {
  try {
    const { token, name } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ success: false, error: 'Bot token is required.' });
    }

    const newBot = await botManager.addBot(token, name);
    return res.json({ success: true, message: 'Bot successfully connected and registered!', bot: newBot });
  } catch (err) {
    logger.error('Failed to add bot instance', err, 'BOT_API');
    return res.status(400).json({ success: false, error: err.message || 'Invalid bot token or failed to authenticate with Discord.' });
  }
});

router.post('/bots/:botId/start', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    await botManager.restartBot(botId);
    return res.json({ success: true, message: `Bot [${botId}] started successfully.` });
  } catch (err) {
    logger.error(`Failed to start bot ${req.params.botId}`, err, 'BOT_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to start bot.' });
  }
});

router.post('/bots/:botId/stop', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    await botManager.stopBot(botId);
    return res.json({ success: true, message: `Bot [${botId}] stopped.` });
  } catch (err) {
    logger.error(`Failed to stop bot ${req.params.botId}`, err, 'BOT_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to stop bot.' });
  }
});

router.post('/bots/:botId/restart', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    await botManager.restartBot(botId);
    return res.json({ success: true, message: `Bot [${botId}] restarted.` });
  } catch (err) {
    logger.error(`Failed to restart bot ${req.params.botId}`, err, 'BOT_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to restart bot.' });
  }
});

router.delete('/bots/:botId', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    if (botId === 'primary') {
      return res.status(400).json({ success: false, error: 'Primary bot cannot be deleted.' });
    }
    await botManager.deleteBot(botId);
    return res.json({ success: true, message: `Bot [${botId}] removed.` });
  } catch (err) {
    logger.error(`Failed to delete bot ${req.params.botId}`, err, 'BOT_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to delete bot.' });
  }
});

router.get('/bots/:botId/logs', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    const bots = await botManager.listBots();
    const bot = bots.find(b => b.id === botId) || null;
    const logs = botManager.getBotLogs(botId);
    return res.json({
      success: true,
      botId,
      name: bot ? bot.name : botId,
      status: bot ? bot.status : 'stopped',
      ping: bot ? bot.ping : null,
      logs
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch bot logs.' });
  }
});

router.post('/bots/:botId/sync-commands', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    const result = await botManager.syncSlashCommands(botId);
    if (result.success) {
      return res.json({ success: true, message: `Successfully registered ${result.count} global application commands!`, count: result.count });
    } else {
      return res.status(500).json({ success: false, error: result.error || 'Failed to sync slash commands.' });
    }
  } catch (err) {
    logger.error(`Failed to sync slash commands for ${req.params.botId}`, err, 'BOT_API');
    return res.status(500).json({ success: false, error: err.message || 'Error syncing slash commands.' });
  }
});

// 17. Per-Guild Commands & Permissions Customization API
router.get('/guilds/:guildId/commands-config', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const config = await db.commandsConfig.get(guildId);
    return res.json({ success: true, config });
  } catch (err) {
    logger.error('Failed to get commands config', err, 'COMMANDS_API');
    return res.status(500).json({ success: false, error: 'Internal server error getting command configurations.' });
  }
});

router.post('/guilds/:guildId/commands-config', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const { prefix, secondaryPrefixes, allowMentionPrefix, modules, commands } = req.body;

    const current = await db.commandsConfig.get(guildId);
    const updated = {
      ...current,
      prefix: typeof prefix === 'string' && prefix.trim() ? prefix.trim() : current.prefix,
      secondaryPrefixes: Array.isArray(secondaryPrefixes) 
        ? secondaryPrefixes 
        : (typeof secondaryPrefixes === 'string' ? secondaryPrefixes.split(/[,\s]+/).filter(Boolean) : current.secondaryPrefixes),
      allowMentionPrefix: typeof allowMentionPrefix === 'boolean' ? allowMentionPrefix : current.allowMentionPrefix,
      modules: typeof modules === 'object' && modules !== null ? { ...current.modules, ...modules } : current.modules,
      commands: typeof commands === 'object' && commands !== null ? { ...current.commands, ...commands } : current.commands
    };

    const saved = await db.commandsConfig.set(guildId, updated);
    return res.json({ success: true, message: 'Command and permission rules updated successfully!', config: saved });
  } catch (err) {
    logger.error('Failed to save commands config', err, 'COMMANDS_API');
    return res.status(500).json({ success: false, error: 'Internal server error saving command configurations.' });
  }
});

// 18. Discord OAuth2 Config (Bot Client ID & Secret for Account Linking)
router.get('/oauth/config', requireAdminAuth, async (req, res) => {
  try {
    const oauth = await db.oauthConfig.get();
    const bots = await db.managedBots.list();
    const defaultCallback = `${req.protocol}://${req.get('host')}/auth/discord/callback`;
    return res.json({
      success: true,
      config: {
        clientId: oauth.clientId,
        hasSecret: oauth.hasSecret,
        redirectUri: oauth.redirectUri || defaultCallback,
        defaultRedirectUri: defaultCallback,
        botId: oauth.botId,
        isConfigured: oauth.isConfigured,
        updatedAt: oauth.updatedAt
      },
      availableBots: bots.map(b => ({ botId: b.clientId || b.id, username: b.name || b.tag, tag: b.tag })),
      isLinked: !!(req.session.discordUser && req.session.discordUser.id),
      linkedAccount: req.session.discordUser ? {
        id: req.session.discordUser.id,
        username: req.session.discordUser.username,
        global_name: req.session.discordUser.global_name,
        avatar: req.session.discordUser.avatar
      } : null
    });
  } catch (err) {
    logger.error('Failed to get oauth config', err, 'OAUTH_API');
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/oauth/config', requireAdminAuth, async (req, res) => {
  try {
    const { clientId, clientSecret, redirectUri, botId } = req.body;
    if (!clientId || !clientId.trim()) {
      return res.status(400).json({ success: false, error: 'Client ID / Application ID is required.' });
    }
    const saved = await db.oauthConfig.set({
      clientId: clientId.trim(),
      clientSecret: clientSecret ? clientSecret.trim() : '',
      redirectUri: redirectUri ? redirectUri.trim() : '',
      botId: botId ? botId.trim() : ''
    });
    logger.success('Discord OAuth credentials updated via Dashboard', 'OAUTH_API');
    return res.json({
      success: true,
      message: 'Discord OAuth credentials saved! You can now link your Discord account.',
      config: saved
    });
  } catch (err) {
    logger.error('Failed to save oauth config', err, 'OAUTH_API');
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/oauth/unlink', requireAdminAuth, async (req, res) => {
  try {
    delete req.session.discordUser;
    delete req.session.guilds;
    if (req.session.user) {
      delete req.session.user.avatar;
      delete req.session.user.global_name;
      delete req.session.user.id;
    }
    return res.json({ success: true, message: 'Discord account unlinked successfully.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 19. Database Backup & Restore API
router.get('/database/export', requireAdminAuth, async (req, res) => {
  try {
    const backup = await db.backup.exportData();
    const dateStr = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="omnibots-backup-${dateStr}.json"`);
    return res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    logger.error('Failed to export database backup', err, 'BACKUP_API');
    return res.status(500).json({ success: false, error: 'Failed to export database backup.' });
  }
});

router.post('/database/import', requireAdminAuth, async (req, res) => {
  try {
    const payload = req.body;
    if (!payload) {
      return res.status(400).json({ success: false, error: 'No backup data provided.' });
    }
    await db.backup.importData(payload);

    // Attempt to auto-restart bots if present
    try {
      await botManager.initAll();
    } catch {}

    logger.success('Database backup restored via dashboard API', 'BACKUP_API');
    return res.json({ success: true, message: 'Database backup restored successfully! Bots and settings are reloaded.' });
  } catch (err) {
    logger.error('Failed to import database backup', err, 'BACKUP_API');
    return res.status(400).json({ success: false, error: err.message || 'Failed to import database backup.' });
  }
});

// 20. Essential Staff Management API (Roster Hierarchy, LOA Queue, Manual Overrides)
router.post('/guilds/:guildId/staff/config', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const parseBool = (v) => v === true || v === 'true' || v === 'on';

    let hierarchy = [];
    if (Array.isArray(req.body.hierarchy)) {
      hierarchy = req.body.hierarchy;
    } else if (typeof req.body.hierarchyJson === 'string') {
      try {
        hierarchy = JSON.parse(req.body.hierarchyJson);
      } catch {}
    } else {
      // Handle array inputs tierName[], tierRoleId[], tierOrder[]
      const names = Array.isArray(req.body['tierName']) ? req.body['tierName'] : (req.body['tierName'] ? [req.body['tierName']] : []);
      const roleIds = Array.isArray(req.body['tierRoleId']) ? req.body['tierRoleId'] : (req.body['tierRoleId'] ? [req.body['tierRoleId']] : []);
      const orders = Array.isArray(req.body['tierOrder']) ? req.body['tierOrder'] : (req.body['tierOrder'] ? [req.body['tierOrder']] : []);
      for (let i = 0; i < names.length; i++) {
        if (names[i] && String(names[i]).trim()) {
          hierarchy.push({
            id: `tier_${i + 1}`,
            name: String(names[i]).trim(),
            roleId: roleIds[i] ? String(roleIds[i]).trim() : '',
            order: parseInt(orders[i], 10) || (i + 1)
          });
        }
      }
    }

    const saved = await db.staffConfig.set(guildId, {
      enabled: req.body.enabled !== undefined ? parseBool(req.body.enabled) : true,
      staffRoleId: req.body.staffRoleId !== undefined ? String(req.body.staffRoleId || '').trim() : undefined,
      onLeaveRoleId: req.body.onLeaveRoleId !== undefined ? String(req.body.onLeaveRoleId || '').trim() : '',
      logChannelId: req.body.logChannelId !== undefined ? String(req.body.logChannelId || '').trim() : '',
      ...(hierarchy.length > 0 ? { hierarchy } : {})
    });

    if (hierarchy.length > 0) {
      await db.staffHierarchy.replaceAll(guildId, hierarchy.map((t, i) => ({
        id: t.id,
        roleId: t.roleId,
        rankTitle: t.name,
        hierarchyLevel: t.order || (i + 1)
      })));
    }

    const guildSettings = await db.guilds.get(guildId);
    await db.guilds.update(guildId, {
      modules: { ...(guildSettings.modules || {}), staff: saved.enabled }
    });

    return res.json({ success: true, message: 'Staff hierarchy and role settings saved!', config: saved });
  } catch (err) {
    logger.error('Failed to save staff config', err, 'STAFF_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save staff configuration.' });
  }
});

// 20b. Staff Role Hierarchy Full CRUD & Reorder API (guild_staff_hierarchy)
router.get('/guilds/:guildId/staff/hierarchy', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const hierarchy = await db.staffHierarchy.list(req.params.guildId);
    return res.json({ success: true, hierarchy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading staff hierarchy.' });
  }
});

router.post('/guilds/:guildId/staff/hierarchy', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId } = req.params;
    const { roleId = '', rankTitle = '', hierarchyLevel = null, permissions = [] } = req.body || {};
    if (!String(rankTitle).trim()) {
      return res.status(400).json({ success: false, error: 'Rank title is required.' });
    }
    const hierarchy = await db.staffHierarchy.add(guildId, {
      roleId,
      rankTitle: String(rankTitle).trim(),
      hierarchyLevel,
      permissions
    });
    return res.json({ success: true, message: 'Staff rank tier added.', hierarchy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed adding staff tier.' });
  }
});

router.put('/guilds/:guildId/staff/hierarchy/:tierId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, tierId } = req.params;
    const { roleId, rankTitle, hierarchyLevel, permissions } = req.body || {};
    const hierarchy = await db.staffHierarchy.update(guildId, tierId, { roleId, rankTitle, hierarchyLevel, permissions });
    if (!hierarchy) {
      return res.status(404).json({ success: false, error: 'Staff tier not found.' });
    }
    return res.json({ success: true, message: 'Staff tier updated.', hierarchy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating staff tier.' });
  }
});

router.post('/guilds/:guildId/staff/hierarchy/:tierId/move', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, tierId } = req.params;
    const direction = req.body?.direction === 'down' ? 'down' : 'up';
    const hierarchy = await db.staffHierarchy.move(guildId, tierId, direction);
    return res.json({ success: true, message: `Tier moved ${direction}.`, hierarchy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed reordering staff tier.' });
  }
});

router.delete('/guilds/:guildId/staff/hierarchy/:tierId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, tierId } = req.params;
    const hierarchy = await db.staffHierarchy.delete(guildId, tierId);
    return res.json({ success: true, message: 'Staff tier deleted and levels re-indexed.', hierarchy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting staff tier.' });
  }
});

router.post('/guilds/:guildId/staff/leaves/:leaveId/review', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, leaveId } = req.params;
    const { decision } = req.body;
    if (!['approved', 'denied'].includes(decision)) {
      return res.status(400).json({ success: false, error: 'Decision must be approved or denied.' });
    }

    const client = getClientForGuild(guildId);
    const guild = client?.guilds?.cache?.get(guildId) || null;
    const result = await reviewLeaveRequest({
      guild,
      leaveId,
      decision,
      actorId: req.session?.user?.id || 'web_admin',
      actorTag: req.session?.user?.username || 'Dashboard Admin'
    });

    if (!result.ok) {
      return res.status(400).json({ success: false, error: result.error });
    }
    return res.json({
      success: true,
      message: `Leave request ${decision}.`,
      leave: result.leave
    });
  } catch (err) {
    logger.error('Failed reviewing LOA', err, 'STAFF_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to review leave request.' });
  }
});

router.delete('/guilds/:guildId/staff/leaves/:leaveId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    await db.staffLeaves.delete(req.params.leaveId);
    return res.json({ success: true, message: 'Leave record deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to delete leave record.' });
  }
});

// 21. Silent Probation Gate API
router.post('/guilds/:guildId/probation/config', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const parseBool = (v) => v === true || v === 'true' || v === 'on';

    const saved = await db.probationConfig.set(guildId, {
      enabled: parseBool(req.body.enabled),
      messageThreshold: parseInt(req.body.messageThreshold, 10) || 5,
      durationHours: parseInt(req.body.durationHours, 10) || 24,
      holdLinks: parseBool(req.body.holdLinks),
      holdEveryone: parseBool(req.body.holdEveryone),
      antiRaidBurst: parseBool(req.body.antiRaidBurst),
      quarantineRoleId: req.body.quarantineRoleId || '',
      quarantineTimeoutMinutes: parseInt(req.body.quarantineTimeoutMinutes, 10) || 60,
      logChannelId: req.body.logChannelId || ''
    });

    const guildSettings = await db.guilds.get(guildId);
    await db.guilds.update(guildId, {
      modules: { ...(guildSettings.modules || {}), probation: saved.enabled }
    });

    return res.json({ success: true, message: 'Silent Probation Gate rules saved!', config: saved });
  } catch (err) {
    logger.error('Failed to save probation config', err, 'PROBATION_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save probation configuration.' });
  }
});

router.post('/guilds/:guildId/probation/queue/:queueId/review', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, queueId } = req.params;
    const { decision } = req.body;
    const item = await db.probationQueue.get(queueId);
    if (!item) return res.status(404).json({ success: false, error: 'Queue entry not found.' });

    const client = getClientForGuild(guildId);
    const guild = client?.guilds?.cache?.get(guildId) || null;

    if (decision === 'approved') {
      if (guild) {
        await releaseQuarantine(guild, item.userId, true);
      } else {
        await db.probationState.set(guildId, item.userId, { quarantined: false, graduated: true });
      }
    }

    const updated = await db.probationQueue.update(queueId, {
      status: decision === 'approved' ? 'approved' : 'dismissed',
      reviewedBy: req.session?.user?.username || 'Dashboard Admin',
      reviewedAt: Date.now()
    });

    return res.json({ success: true, message: `Item marked ${updated.status}.`, item: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to review queue item.' });
  }
});

router.post('/guilds/:guildId/probation/members/:userId/graduate', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, userId } = req.params;
    const client = getClientForGuild(guildId);
    const guild = client?.guilds?.cache?.get(guildId) || null;
    if (guild) {
      await releaseQuarantine(guild, userId, true);
    } else {
      await db.probationState.set(guildId, userId, { quarantined: false, graduated: true });
    }
    return res.json({ success: true, message: 'Member cleared and graduated from probation.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 22. Active Bot Switcher API
router.post('/fleet/select-bot', requireAdminAuth, (req, res) => {
  const { botId } = req.body || {};
  if (botId) {
    res.cookie('omnibots_active_bot', String(botId), { maxAge: 30 * 24 * 3600 * 1000, httpOnly: false, sameSite: 'lax' });
  }
  return res.json({ success: true, selectedBotId: botId || 'primary' });
});

// 23. Administrator Credentials & Panel Branding API (/dashboard/settings)
router.post('/account/credentials', requireAdminAuth, async (req, res) => {
  try {
    const currentUsername = req.session?.username || req.session?.user?.username || 'admin';
    const { currentPassword, newUsername, newPassword, confirmPassword } = req.body || {};

    if (!currentPassword) {
      return res.status(400).json({ success: false, error: 'Current password is required to save credential changes.' });
    }

    const valid = await verifyAdminCredentials(currentUsername, currentPassword);
    if (!valid) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
    }

    const cleanNewUsername = newUsername ? String(newUsername).trim() : currentUsername;
    if (cleanNewUsername.length < 3 || !/^[a-zA-Z0-9_]{3,32}$/.test(cleanNewUsername)) {
      return res.status(400).json({ success: false, error: 'New username must be 3-32 alphanumeric/underscore characters.' });
    }

    let newHash = null;
    if (newPassword && String(newPassword).length > 0) {
      if (String(newPassword).length < 8) {
        return res.status(400).json({ success: false, error: 'New password must be at least 8 characters long.' });
      }
      if (Buffer.byteLength(String(newPassword), 'utf8') > 72) {
        return res.status(400).json({ success: false, error: 'Password exceeds maximum 72-byte limit.' });
      }
      if (newPassword !== confirmPassword) {
        return res.status(400).json({ success: false, error: 'New password and confirmation do not match.' });
      }
      newHash = await bcrypt.hash(String(newPassword), 12);
    }

    const updated = await db.admin.updateAdmin(currentUsername, {
      newUsername: cleanNewUsername,
      newPasswordHash: newHash
    });

    req.session.username = updated.username;
    if (req.session.user) {
      req.session.user.username = updated.username;
      req.session.user.global_name = cleanNewUsername;
    }

    const meta = setupState.readSetupFile();
    if (meta) {
      setupState.writeSetupFile({ ...meta, createdBy: updated.username });
    }

    logger.success(`Admin credentials updated for "${updated.username}" via dashboard settings.`, 'SECURITY');
    return res.json({ success: true, message: 'Administrator credentials updated successfully.', username: updated.username });
  } catch (err) {
    logger.error('Failed updating admin credentials', err, 'SETTINGS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to update credentials.' });
  }
});

router.post('/account/branding', requireAdminAuth, async (req, res) => {
  try {
    const cleanPanel = String(req.body?.panelName || 'OmniBots').trim() || 'OmniBots';
    const existingSetup = setupState.readSetupFile() || {};
    setupState.writeSetupFile({
      ...existingSetup,
      setupCompleted: true,
      panelName: cleanPanel
    });
    const saved = instanceSettings.saveInstanceSettings({
      branding: { dashboardTitle: cleanPanel }
    });
    await db.instanceConfig.set(saved).catch(() => {});

    return res.json({ success: true, message: 'Panel branding updated.', panelName: cleanPanel });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving branding.' });
  }
});

// 24. Full Instance Settings APIs (/dashboard/settings)
router.post('/settings/general', requireAdminAuth, async (req, res) => {
  try {
    const botDisplayName = String(req.body?.botDisplayName || 'OmniBots').trim() || 'OmniBots';
    const dashboardTitle = String(req.body?.dashboardTitle || req.body?.panelName || 'OmniBots').trim() || 'OmniBots';
    const logoUrl = String(req.body?.logoUrl || '').trim();

    if (logoUrl && !/^(https?:\/\/|\/images\/)/i.test(logoUrl)) {
      return res.status(400).json({ success: false, error: 'Custom Logo URL must begin with http://, https://, or /images/.' });
    }

    const saved = instanceSettings.saveInstanceSettings({
      branding: { botDisplayName, dashboardTitle, logoUrl }
    });
    await db.instanceConfig.set(saved).catch(() => {});

    const existingSetup = setupState.readSetupFile();
    if (existingSetup) {
      setupState.writeSetupFile({ ...existingSetup, panelName: dashboardTitle });
    }

    // Update primary bot display name if present
    try {
      const bots = await db.managedBots.list();
      const targetBot = bots.find(b => b.id === 'primary') || bots[0];
      if (targetBot) {
        await db.managedBots.save(targetBot.id, { name: botDisplayName });
      }
    } catch {}

    return res.json({
      success: true,
      message: 'General branding settings saved.',
      branding: saved.branding
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving general settings.' });
  }
});

router.post('/settings/theme', requireAdminAuth, async (req, res) => {
  try {
    const mode = ['dark', 'light', 'system'].includes(req.body?.mode) ? req.body.mode : undefined;
    const density = ['comfortable', 'compact'].includes(req.body?.density) ? req.body.density : undefined;
    const accentPreset = req.body?.accentPreset ? String(req.body.accentPreset).toLowerCase() : undefined;
    const accentColor = req.body?.accentColor ? instanceSettings.normalizeHexColor(req.body.accentColor) : undefined;

    const saved = instanceSettings.saveInstanceSettings({
      theme: { mode, density, accentPreset, accentColor }
    });
    await db.instanceConfig.set(saved).catch(() => {});

    return res.json({
      success: true,
      message: 'Appearance and theme preferences saved.',
      theme: saved.theme,
      palette: instanceSettings.computeAccentPalette(saved.theme.accentColor)
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving theme settings.' });
  }
});

router.post('/settings/discord', requireAdminAuth, async (req, res) => {
  try {
    const botToken = String(req.body?.botToken || '').trim();
    let clientId = String(req.body?.clientId || '').trim();
    const clientSecret = String(req.body?.clientSecret || '').trim();
    const callbackUrl = String(req.body?.callbackUrl || '').trim();
    const hotReload = req.body?.hotReload === true || req.body?.hotReload === 'true';

    // Determine effective token if hot-reloading without re-typing token
    const bots = await db.managedBots.list().catch(() => []);
    const primaryBot = bots.find(b => b.id === 'primary') || bots[0] || null;
    const existingToken = primaryBot?.tokenEncrypted ? (decrypt(primaryBot.tokenEncrypted) || '') : (process.env.DISCORD_TOKEN || '');
    const tokenToVerify = botToken || (hotReload ? existingToken : '');

    let verifiedUser = null;
    if (tokenToVerify) {
      try {
        const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(tokenToVerify);
        verifiedUser = await rest.get(Routes.user(), { signal: AbortSignal.timeout(8000) });
        if (!clientId && verifiedUser?.id) {
          clientId = verifiedUser.id;
        }
      } catch (err) {
        return res.status(400).json({
          success: false,
          error: `Discord API token verification failed: ${err.message}`
        });
      }
    } else if (hotReload) {
      return res.status(400).json({
        success: false,
        error: 'No Discord Bot Token found to verify or hot-reload. Enter a Bot Token first.'
      });
    }

    const currentOAuth = await db.oauthConfig.get().catch(() => ({}));
    const effectiveClientId = clientId || currentOAuth.clientId || '';
    const effectiveCallback = callbackUrl !== undefined ? callbackUrl : (currentOAuth.redirectUri || '');

    if (effectiveClientId || clientSecret || effectiveCallback) {
      await db.oauthConfig.set({
        clientId: effectiveClientId,
        clientSecret: clientSecret || undefined,
        redirectUri: effectiveCallback,
        botId: verifiedUser?.id || currentOAuth.botId || ''
      });
    }

    const instCur = instanceSettings.getInstanceSettings();
    let targetBotId = primaryBot?.id || (verifiedUser ? `bot_${verifiedUser.id}` : instCur.discord.primaryBotId);

    if (tokenToVerify && verifiedUser) {
      const displayName = instCur.branding.botDisplayName || verifiedUser.username;
      await db.managedBots.save(targetBotId, {
        id: targetBotId,
        clientId: verifiedUser.id,
        name: displayName,
        tag: verifiedUser.discriminator && verifiedUser.discriminator !== '0'
          ? `${verifiedUser.username}#${verifiedUser.discriminator}`
          : verifiedUser.username,
        avatar: verifiedUser.avatar
          ? `https://cdn.discordapp.com/avatars/${verifiedUser.id}/${verifiedUser.avatar}.png`
          : null,
        tokenEncrypted: encrypt(tokenToVerify),
        enabled: true
      });
    }

    const saved = instanceSettings.saveInstanceSettings({
      discord: {
        clientId: effectiveClientId,
        ...(clientSecret ? { clientSecret } : {}),
        callbackUrl: effectiveCallback,
        primaryBotId: targetBotId
      }
    });
    await db.instanceConfig.set(saved).catch(() => {});

    instanceSettings.updateDotEnv({
      ...(tokenToVerify ? { DISCORD_TOKEN: tokenToVerify } : {}),
      ...(effectiveClientId ? { CLIENT_ID: effectiveClientId } : {}),
      ...(clientSecret ? { CLIENT_SECRET: clientSecret } : {}),
      ...(effectiveCallback ? { CALLBACK_URL: effectiveCallback } : {})
    });

    let reloadState = 'saved';
    if (hotReload && tokenToVerify) {
      try {
        await botManager.stopBot(targetBotId);
        const startRes = await botManager.startBotFromToken(targetBotId, tokenToVerify, instCur.branding.botDisplayName || verifiedUser?.username || 'OmniBots');
        reloadState = startRes?.status || 'online';
      } catch (reErr) {
        return res.status(500).json({
          success: false,
          error: `Token verified & saved, but bot client restart failed: ${reErr.message}`
        });
      }
    }

    return res.json({
      success: true,
      message: hotReload
        ? `Verified as ${verifiedUser?.username || 'Bot'} and hot-reloaded Discord connection cleanly.`
        : 'Discord Bot & OAuth2 credentials saved cleanly.',
      reloadState,
      maskedBotToken: instanceSettings.maskSecretValue(tokenToVerify || existingToken),
      verifiedBot: verifiedUser ? { id: verifiedUser.id, username: verifiedUser.username } : null
    });
  } catch (err) {
    logger.error('Failed saving Discord settings', err, 'SETTINGS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed saving Discord credentials.' });
  }
});

router.post('/settings/database/test', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const result = await db.testConnection({
      driver: body.driver || 'sqlite',
      connectionMode: body.connectionMode || 'fields',
      connectionUri: body.connectionUri || '',
      host: body.host || '',
      port: body.port || '',
      database: body.database || '',
      user: body.user || '',
      password: body.dbPassword !== undefined ? body.dbPassword : (body.password || ''),
      sqlitePath: body.sqlitePath || ''
    });

    if (result.ok) {
      return res.json({ success: true, driver: result.driver, message: result.message || 'Connection verified.' });
    }
    return res.status(400).json({ success: false, error: result.error || 'Database connection failed.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Error testing database connection.' });
  }
});

router.post('/settings/database', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const driver = String(body.driver || 'sqlite').toLowerCase();
    const sqlitePath = String(body.sqlitePath || '').trim() || setupState.getDefaultSqlitePath();

    const testRes = await db.testConnection({
      driver,
      connectionMode: body.connectionMode || 'fields',
      connectionUri: body.connectionUri || '',
      host: body.host || '',
      port: body.port || '',
      database: body.database || '',
      user: body.user || '',
      password: body.dbPassword !== undefined ? body.dbPassword : (body.password || ''),
      sqlitePath
    });

    if (!testRes.ok) {
      return res.status(400).json({ success: false, error: `Connection check failed: ${testRes.error}` });
    }

    const dbUrl = driver === 'sqlite'
      ? `sqlite:${sqlitePath}`
      : setupState.buildDatabaseUrl({
          driver,
          connectionMode: body.connectionMode || 'fields',
          connectionUri: body.connectionUri || '',
          host: body.host || '',
          port: body.port || '',
          database: body.database || '',
          user: body.user || '',
          password: body.dbPassword !== undefined ? body.dbPassword : (body.password || '')
        });

    await db.reconfigureAndInit(dbUrl);

    const existingSetup = setupState.readSetupFile() || { setupCompleted: true, panelName: setupState.getPanelName() };
    setupState.writeSetupFile({
      ...existingSetup,
      setupCompleted: true,
      database: {
        driver,
        sqlitePath: driver === 'sqlite' ? sqlitePath : null,
        urlEncrypted: encrypt(dbUrl)
      }
    });

    if (!process.env.DATA_DIR) {
      instanceSettings.updateDotEnv({ DATABASE_URL: dbUrl });
    }

    return res.json({
      success: true,
      message: `Storage engine updated and connected (${driver.toUpperCase()}).`,
      driver: db.getDriver(),
      maskedUrl: setupState.maskDatabaseUrl(dbUrl)
    });
  } catch (err) {
    logger.error('Failed updating database settings', err, 'SETTINGS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed updating database settings.' });
  }
});

router.get('/database/export-sqlite', requireAdminAuth, async (req, res) => {
  try {
    const sqliteFile = setupState.getPublicSetupMeta()?.database?.sqlitePath || setupState.getDefaultSqlitePath();
    if (sqliteFile && fs.existsSync(sqliteFile)) {
      const dateStr = new Date().toISOString().split('T')[0];
      res.setHeader('Content-Type', 'application/x-sqlite3');
      res.setHeader('Content-Disposition', `attachment; filename="omnibots-sqlite-${dateStr}.db"`);
      return res.send(fs.readFileSync(sqliteFile));
    }
    const backup = await db.backup.exportData();
    const dateStr = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="omnibots-backup-${dateStr}.json"`);
    return res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed exporting SQLite backup.' });
  }
});

// 25. OmniBots Premium Waitlist / Notify Toggle
router.post('/premium/notify', requireAdminAuth, async (req, res) => {
  try {
    const currency = req.body?.currency === 'USD' ? 'USD' : 'INR';
    const existing = (await db.instanceConfig.get().catch(() => ({}))) || {};
    const updated = {
      ...existing,
      premiumWaitlist: {
        joined: true,
        currency,
        username: req.session?.username || 'admin',
        joinedAt: new Date().toISOString()
      }
    };
    await db.instanceConfig.set(updated).catch(() => {});
    return res.json({
      success: true,
      message: 'You are on the OmniBots Premium waitlist. We will notify you at launch!'
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving waitlist notification.' });
  }
});

// 26. Multi-Platform Social Post & Live Stream Notifications
router.get('/guilds/:guildId/social-alerts', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { FREE_ALERT_LIMIT } = require('../../modules/socialAlerts');
    const guildId = req.params.guildId;
    const alerts = await db.socialAlerts.list(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const activeCount = alerts.filter(a => a.enabled).length;
    res.json({
      success: true,
      alerts,
      isPremium,
      freeLimit: FREE_ALERT_LIMIT,
      activeCount
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'Failed loading social alerts.' });
  }
});

router.post('/guilds/:guildId/social-alerts', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { FREE_ALERT_LIMIT, PLATFORM_META, seedAlertLatestState } = require('../../modules/socialAlerts');
    const guildId = req.params.guildId;
    const body = req.body || {};
    const platform = String(body.platform || '').trim().toLowerCase();
    const creatorIdentifier = String(body.creatorIdentifier || '').trim();
    const targetChannelId = String(body.targetChannelId || '').trim();
    const pingRoleId = String(body.pingRoleId || '').trim();
    const customMessage = String(body.customMessage || '').trim().slice(0, 1000);
    const alertTypes = body.alertTypes === 'live_only' ? 'live_only' : 'all';

    if (!PLATFORM_META[platform]) {
      return res.status(400).json({ success: false, error: 'Select a valid platform (YouTube, Twitch, Kick, or RSS).' });
    }
    if (!creatorIdentifier) {
      return res.status(400).json({ success: false, error: 'Creator handle, channel ID, or feed URL is required.' });
    }
    if (!targetChannelId) {
      return res.status(400).json({ success: false, error: 'Select a Discord target channel.' });
    }

    const isPremium = await db.premiumStatus.isActive(guildId);
    const activeCount = await db.socialAlerts.countEnabled(guildId);
    if (!isPremium && activeCount >= FREE_ALERT_LIMIT) {
      return res.status(403).json({
        success: false,
        requiresPremium: true,
        error: `Free open-source core allows up to ${FREE_ALERT_LIMIT} active social feeds per server. Upgrade to OmniBots Premium for unlimited feeds and custom embed branding.`
      });
    }

    const customEmbedColor = isPremium && /^#[0-9A-Fa-f]{6}$/.test(body.customEmbedColor || '')
      ? body.customEmbedColor
      : '';
    const customBrandTitle = isPremium
      ? String(body.customBrandTitle || '').trim().slice(0, 120)
      : '';

    let seed = {
      resolvedIdentifier: creatorIdentifier,
      creatorName: String(body.creatorName || '').trim() || creatorIdentifier,
      lastItemId: '',
      isLive: false
    };
    let seedWarning = '';

    if (body.skipSeed !== true) {
      try {
        const fetchedSeed = await seedAlertLatestState({
          platform,
          creatorIdentifier,
          creatorName: seed.creatorName,
          alertTypes
        });
        seed = {
          resolvedIdentifier: fetchedSeed.resolvedIdentifier || creatorIdentifier,
          creatorName: fetchedSeed.creatorName || seed.creatorName,
          lastItemId: fetchedSeed.lastItemId || '',
          isLive: Boolean(fetchedSeed.isLive)
        };
      } catch (seedErr) {
        seedWarning = seedErr.message || 'Initial feed check failed; the 3-minute poller will retry automatically.';
      }
    }

    const created = await db.socialAlerts.create({
      guildId,
      platform,
      creatorIdentifier: seed.resolvedIdentifier,
      creatorName: seed.creatorName,
      targetChannelId,
      pingRoleId,
      customMessage,
      alertTypes,
      lastItemId: seed.lastItemId,
      isLive: seed.isLive,
      enabled: true,
      customEmbedColor,
      customBrandTitle,
      lastCheckedAt: Date.now(),
      lastError: seedWarning
    });

    const updatedAlerts = await db.socialAlerts.list(guildId);
    return res.status(201).json({
      success: true,
      alert: created,
      activeCount: updatedAlerts.filter(a => a.enabled).length,
      freeLimit: FREE_ALERT_LIMIT,
      isPremium,
      warning: seedWarning || undefined,
      message: seed.lastItemId
        ? `Subscribed cleanly. Seeded latest item to prevent startup spam.`
        : `Notification feed saved. Polling every 3 minutes.`
    });
  } catch (err) {
    logger.error('Failed creating social alert', err, 'SOCIAL_ALERTS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed creating notification feed.' });
  }
});

router.post('/guilds/:guildId/social-alerts/:alertId/toggle', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { FREE_ALERT_LIMIT } = require('../../modules/socialAlerts');
    const guildId = req.params.guildId;
    const alert = await db.socialAlerts.get(req.params.alertId);
    if (!alert || alert.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Notification feed not found.' });
    }

    const nextEnabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !alert.enabled;
    const isPremium = await db.premiumStatus.isActive(guildId);
    if (nextEnabled && !alert.enabled && !isPremium) {
      const activeCount = await db.socialAlerts.countEnabled(guildId);
      if (activeCount >= FREE_ALERT_LIMIT) {
        return res.status(403).json({
          success: false,
          requiresPremium: true,
          error: `Free open-source core allows up to ${FREE_ALERT_LIMIT} active feeds per server. Disable another feed or upgrade to OmniBots Premium.`
        });
      }
    }

    const updated = await db.socialAlerts.update(alert.id, { enabled: nextEnabled });
    const allAlerts = await db.socialAlerts.list(guildId);
    return res.json({
      success: true,
      alert: updated,
      activeCount: allAlerts.filter(a => a.enabled).length,
      freeLimit: FREE_ALERT_LIMIT
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed toggling notification feed.' });
  }
});

router.post('/guilds/:guildId/social-alerts/:alertId/test', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { fetchLatestFeedState, sendSocialAlertNotification, PLATFORM_META } = require('../../modules/socialAlerts');
    const guildId = req.params.guildId;
    const alert = await db.socialAlerts.get(req.params.alertId);
    if (!alert || alert.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Notification feed not found.' });
    }

    const isPremium = await db.premiumStatus.isActive(guildId);
    let sampleItem = null;
    try {
      const latest = await fetchLatestFeedState(alert);
      if (latest?.item) {
        sampleItem = latest.item;
      }
    } catch {}

    if (!sampleItem) {
      const meta = PLATFORM_META[alert.platform] || PLATFORM_META.youtube;
      const fallbackUrl =
        alert.platform === 'youtube' ? `https://www.youtube.com/channel/${alert.creatorIdentifier}` :
        alert.platform === 'twitch' ? `https://www.twitch.tv/${alert.creatorIdentifier}` :
        alert.platform === 'kick' ? `https://kick.com/${alert.creatorIdentifier}` :
        alert.creatorIdentifier;
      sampleItem = {
        itemId: `test_${Date.now()}`,
        title: `Test ${meta.name} Notification from ${alert.creatorName || alert.creatorIdentifier}`,
        url: /^https?:\/\//i.test(fallbackUrl) ? fallbackUrl : 'https://discord.com',
        author: alert.creatorName || alert.creatorIdentifier,
        thumbnailUrl: '',
        avatarUrl: '',
        category: alert.alertTypes === 'live_only' ? 'Live Stream' : 'Latest Update',
        isLive: alert.platform === 'twitch' || alert.platform === 'kick',
        summary: 'Sample social alert preview dispatched from the OmniBots dashboard.',
        publishedAt: new Date().toISOString()
      };
    }

    const delivery = await sendSocialAlertNotification(alert, sampleItem, { isTest: true, isPremium });
    return res.json({
      success: true,
      transport: delivery.transport,
      message: `Test notification sent to <#${alert.targetChannelId}> (${delivery.transport}).`
    });
  } catch (err) {
    return res.status(502).json({ success: false, error: err.message || 'Could not dispatch test notification.' });
  }
});

router.delete('/guilds/:guildId/social-alerts/:alertId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { FREE_ALERT_LIMIT } = require('../../modules/socialAlerts');
    const guildId = req.params.guildId;
    const alert = await db.socialAlerts.get(req.params.alertId);
    if (!alert || alert.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Notification feed not found.' });
    }
    await db.socialAlerts.delete(alert.id);
    const remaining = await db.socialAlerts.list(guildId);
    return res.json({
      success: true,
      activeCount: remaining.filter(a => a.enabled).length,
      freeLimit: FREE_ALERT_LIMIT
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting notification feed.' });
  }
});

// 27. Granular Audit & Event Logs (guild_log_configs)
router.get('/guilds/:guildId/logs', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { LOG_EVENTS, LOG_CATEGORIES } = require('../../modules/eventLogger');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const configs = await db.logConfigs.getMap(guildId);
    return res.json({
      success: true,
      logEvents: LOG_EVENTS,
      logCategories: LOG_CATEGORIES,
      logging: settings.logging || {},
      configs
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading log configuration.' });
  }
});

router.post('/guilds/:guildId/logs', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { LOG_EVENT_KEYS } = require('../../modules/eventLogger');
    const guildId = req.params.guildId;
    const body = req.body || {};
    const current = await db.guilds.get(guildId);

    const ignoredChannels = Array.isArray(body.ignoredChannels) ? body.ignoredChannels.map(String) : [];
    const ignoredRoles = Array.isArray(body.ignoredRoles) ? body.ignoredRoles.map(String) : [];
    const defaultChannelId = String(body.defaultChannelId || '').trim();
    const embedTemplate = body.embedTemplate && typeof body.embedTemplate === 'object'
      ? body.embedTemplate
      : (current.logging?.embedTemplate || {});

    const updatedLogging = {
      ...(current.logging || {}),
      enabled: true,
      defaultChannelId,
      logChannelId: defaultChannelId,
      ignoredChannels,
      ignoredRoles,
      embedTemplate
    };
    await db.guilds.update(guildId, { logging: updatedLogging });

    if (Array.isArray(body.events)) {
      const validEvents = body.events.filter(e => e && LOG_EVENT_KEYS.includes(e.eventKey));
      await db.logConfigs.bulkSave(guildId, validEvents);
    }

    const configs = await db.logConfigs.getMap(guildId);
    return res.json({ success: true, message: 'Audit & Event Logs updated!', logging: updatedLogging, configs });
  } catch (err) {
    logger.error('Failed saving granular logs', err, 'LOGS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed saving log configuration.' });
  }
});

router.post('/guilds/:guildId/logs/apply-default', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { LOG_EVENT_KEYS } = require('../../modules/eventLogger');
    const guildId = req.params.guildId;
    const channelId = String(req.body?.channelId || '').trim();
    if (!channelId) return res.status(400).json({ success: false, error: 'Default channel ID is required.' });

    const current = await db.guilds.get(guildId);
    await db.guilds.update(guildId, {
      logging: { ...(current.logging || {}), defaultChannelId: channelId, logChannelId: channelId }
    });
    await db.logConfigs.applyDefaultChannel(guildId, channelId, LOG_EVENT_KEYS);
    const configs = await db.logConfigs.getMap(guildId);
    return res.json({ success: true, message: 'Default log channel applied to all events.', configs });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed applying default log channel.' });
  }
});

router.post('/guilds/:guildId/logs/test', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { sendTestLogEvent } = require('../../modules/eventLogger');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const result = await sendTestLogEvent({
      guildId,
      eventKey: String(req.body?.eventKey || 'member_join'),
      channelId: String(req.body?.channelId || '').trim(),
      settings
    });
    return res.json({
      success: true,
      transport: result.transport,
      message: `Test log sent to <#${result.channelId}> (${result.transport}).`
    });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message || 'Failed sending test log.' });
  }
});

module.exports = router;
