/**
 * REST API Endpoints for Dashboard UI Actions
 */

const express = require('express');
const router = express.Router();
const { requireAdminAuth, canManageGuild, authenticateAdmin } = require('../middleware/auth');
const fs = require('fs');
const path = require('path');
const { REST, Routes } = require('discord.js');
const { db, setupState, instanceSettings } = require('../../shared');
const { encrypt, decrypt } = require('../../shared/config');
const { hashPassword } = require('../../shared/utils/password');
const {
  publishReactionPanel,
  updateReactionPanelMessage,
  sendEmbedAnnouncement,
  updateEmbedAnnouncementMessage,
  getInProcessClient,
  publishTicketPanel,
  updateTicketPanelMessage,
  publishApplicationPanel,
  updateApplicationPanelMessage,
  getClientForGuild,
  getGuildEmojis
} = require('../middleware/botClient');
const { formatEmojiForStorage } = require('../../bot/utils/emojiHelper');
const { applyBotPresence } = require('../../bot/utils/presenceManager');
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

// 2. Auto-Mod Settings Save (with Customizable Punishments & Warn Escalation Ladder)
router.post('/guilds/:guildId/automod', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const current = await db.guilds.get(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  const { BASIC_PUNISHMENTS, ALL_PUNISHMENTS, getNormalizedSecurity } = require('../../bot/utils/punishmentEngine');
  const norm = getNormalizedSecurity(current);
  const allowedActions = isPremium ? ALL_PUNISHMENTS : BASIC_PUNISHMENTS;

  let bannedWords = current.automod?.bannedWords || [];
  if (typeof req.body.bannedWords === 'string') {
    bannedWords = req.body.bannedWords.split(/[,\n]/).map(w => w.trim()).filter(Boolean);
  } else if (Array.isArray(req.body.bannedWords)) {
    bannedWords = req.body.bannedWords.map(w => String(w || '').trim()).filter(Boolean);
  }

  const rulePunishments = { ...norm.rulePunishments };
  if (req.body.rulePunishments && typeof req.body.rulePunishments === 'object') {
    for (const [k, v] of Object.entries(req.body.rulePunishments)) {
      if (!rulePunishments[k] || !v) continue;
      const act = String(v.action || rulePunishments[k].action);
      if (allowedActions.includes(act)) {
        rulePunishments[k] = { action: act, duration: String(v.duration || rulePunishments[k].duration || '10m').slice(0, 16) };
      }
    }
  }

  let escalation = norm.escalation;
  if (Array.isArray(req.body.escalation)) {
    escalation = req.body.escalation
      .filter(r => r && Number(r.warns) >= 1)
      .map((r, i) => ({
        id: String(r.id || `esc_${Date.now()}_${i}`),
        warns: Math.max(1, parseInt(r.warns, 10) || 1),
        action: allowedActions.includes(String(r.action)) ? String(r.action) : 'timeout',
        duration: String(r.duration || '1h').slice(0, 16),
        reason: String(r.reason || `Reached ${r.warns} warnings`).slice(0, 200)
      }))
      .sort((a, b) => a.warns - b.warns);
  }

  const heat = isPremium && req.body.heat && typeof req.body.heat === 'object'
    ? {
        enabled: Boolean(req.body.heat.enabled),
        threshold: Math.max(3, parseInt(req.body.heat.threshold, 10) || 10),
        cooldownSeconds: Math.max(5, Math.min(300, parseInt(req.body.heat.cooldownSeconds, 10) || 30)),
        progressiveMultiplier: Math.max(1, Math.min(5, Number(req.body.heat.progressiveMultiplier) || 2)),
        baseTimeoutMinutes: Math.max(1, Math.min(1440, parseInt(req.body.heat.baseTimeoutMinutes, 10) || 10))
      }
    : norm.heat;

  const automod = {
    ...current.automod,
    antiInvites: req.body.antiInvites !== undefined ? Boolean(req.body.antiInvites) : Boolean(current.automod?.antiInvites),
    antiLinks: req.body.antiLinks !== undefined ? Boolean(req.body.antiLinks) : Boolean(current.automod?.antiLinks),
    antiSpam: req.body.antiSpam !== undefined ? Boolean(req.body.antiSpam) : Boolean(current.automod?.antiSpam),
    antiMassMentions: req.body.antiMassMentions !== undefined ? Boolean(req.body.antiMassMentions) : Boolean(current.automod?.antiMassMentions),
    antiEmojiSpam: req.body.antiEmojiSpam !== undefined ? Boolean(req.body.antiEmojiSpam) : Boolean(current.automod?.antiEmojiSpam),
    mentionThreshold: parseInt(req.body.mentionThreshold, 10) || current.automod?.mentionThreshold || 5,
    emojiThreshold: parseInt(req.body.emojiThreshold, 10) || current.automod?.emojiThreshold || 8,
    bannedWords,
    rulePunishments,
    escalation,
    heat
  };

  const stickyRoles = {
    ...current.stickyRoles,
    enabled: req.body.stickyRolesEnabled !== undefined ? Boolean(req.body.stickyRolesEnabled) : Boolean(current.stickyRoles?.enabled)
  };

  await db.guilds.update(guildId, { automod, stickyRoles });
  return res.json({ success: true, message: 'Auto-Moderation rules & punishments updated!', automod });
});

// 1b. Premium Per-Guild Embed Branding Overrides
async function saveBrandingOverridesHandler(req, res) {
  try {
    const guildId = req.params.guildId;
    const isPremium = await db.premiumStatus.isActive(guildId);
    if (!isPremium) {
      return res.status(403).json({
        success: false,
        requiresPremium: true,
        error: 'Per-guild embed branding overrides require OmniBots Premium.'
      });
    }

    const cleanUrl = (val) => {
      const s = String(val || '').trim();
      if (!s) return '';
      if (/^https?:\/\/\S+$/i.test(s) || /^attachment:\/\/\S+$/i.test(s)) return s;
      return null;
    };

    const body = req.body || {};
    const rawColor = String(body.color || '').trim();
    if (rawColor && !/^#[0-9A-Fa-f]{6}$/.test(rawColor)) {
      return res.status(400).json({ success: false, error: 'Brand color must be a valid 6-digit hex code (e.g. #6366F1).' });
    }

    const banner = cleanUrl(body.banner);
    const thumbnail = cleanUrl(body.thumbnail);
    const footerIcon = cleanUrl(body.footerIcon);
    if (banner === null || thumbnail === null || footerIcon === null) {
      return res.status(400).json({ success: false, error: 'Banner, thumbnail, and footer icon URLs must start with http:// or https://.' });
    }

    const embedBranding = {
      color: rawColor ? rawColor.toUpperCase() : '',
      banner,
      thumbnail,
      footerText: String(body.footerText || '').trim().slice(0, 200),
      footerIcon
    };

    await db.guilds.update(guildId, { embedBranding });
    return res.json({
      success: true,
      message: 'Premium embed branding overrides saved!',
      embedBranding
    });
  } catch (err) {
    logger.error('Failed saving branding overrides', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save branding overrides.' });
  }
}

router.post('/guilds/:guildId/branding-overrides', requireAdminAuth, canManageGuild, saveBrandingOverridesHandler);
router.put('/guilds/:guildId/branding-overrides', requireAdminAuth, canManageGuild, saveBrandingOverridesHandler);

// 3. Welcomer & Farewell Save (Channel + Direct Message Text/Embeds)
async function saveWelcomerHandler(req, res) {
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
      authorUrl: raw.authorUrl ?? fallback.authorUrl ?? '',
      title: raw.title ?? fallback.title ?? '',
      titleUrl: raw.titleUrl ?? raw.url ?? fallback.titleUrl ?? '',
      description: raw.description ?? fallback.description ?? '',
      color: raw.color || fallback.color || '#6366F1',
      thumbnailUrl: raw.thumbnailUrl ?? fallback.thumbnailUrl ?? '',
      imageUrl: raw.imageUrl ?? raw.bannerUrl ?? fallback.imageUrl ?? '',
      footerText: raw.footerText ?? fallback.footerText ?? '',
      footerIconUrl: raw.footerIconUrl ?? fallback.footerIconUrl ?? '',
      timestamp: raw.timestamp !== undefined ? !(raw.timestamp === false || raw.timestamp === 'false') : (fallback.timestamp !== false),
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
}

router.post('/guilds/:guildId/welcomer', requireAdminAuth, canManageGuild, saveWelcomerHandler);
router.put('/guilds/:guildId/welcomer', requireAdminAuth, canManageGuild, saveWelcomerHandler);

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
  const body = req.body || {};

  const parseIdList = (val) => {
    if (Array.isArray(val)) return val.map(String).filter(Boolean);
    if (typeof val === 'string' && val.trim()) return val.split(',').map(s => s.trim()).filter(Boolean);
    return [];
  };

  const minXp = Math.max(1, parseInt(body.minXp, 10) || current.leveling?.minXp || 15);
  const maxXp = Math.max(minXp, parseInt(body.maxXp, 10) || current.leveling?.maxXp || 25);

  const leveling = {
    ...current.leveling,
    enabled: body.enabled !== undefined ? Boolean(body.enabled === true || body.enabled === 'true' || body.enabled === 'on') : (current.leveling?.enabled !== false),
    xpRate: Math.max(0.1, Math.min(10, parseFloat(body.xpRate) || 1.0)),
    cooldownSeconds: Math.max(5, Math.min(3600, parseInt(body.cooldownSeconds, 10) || 60)),
    minXp,
    maxXp,
    voiceXpEnabled: body.voiceXpEnabled !== undefined ? Boolean(body.voiceXpEnabled === true || body.voiceXpEnabled === 'true' || body.voiceXpEnabled === 'on') : (current.leveling?.voiceXpEnabled !== false),
    voiceXpPerMinute: Math.max(1, Math.min(200, parseInt(body.voiceXpPerMinute, 10) || 10)),
    ignoredChannels: body.ignoredChannels !== undefined ? parseIdList(body.ignoredChannels) : (current.leveling?.ignoredChannels || []),
    ignoredRoles: body.ignoredRoles !== undefined ? parseIdList(body.ignoredRoles) : (current.leveling?.ignoredRoles || []),
    announcementChannelId: body.announcementChannelId !== undefined ? String(body.announcementChannelId || '') : (current.leveling?.announcementChannelId || ''),
    message: body.levelMessage !== undefined ? String(body.levelMessage) : (current.leveling?.message || '')
  };

  await db.guilds.update(guildId, { leveling });
  return res.json({ success: true, message: 'Leveling settings updated successfully!', leveling });
});

router.get('/guilds/:guildId/leveling/leaderboard', requireAdminAuth, canManageGuild, async (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const items = await db.levels.getLeaderboard(req.params.guildId, limit);
  return res.json({ success: true, leaderboard: items });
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
// 5b. Ticket Categories CRUD
async function saveTicketCategoryHandler(req, res) {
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
    } = req.body || {};

    const catId = req.params.id || id || `cat_${Date.now()}`;
    const existing = await db.ticketCategories.get(catId);
    if (existing && existing.guildId && existing.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Ticket category not found for this server.' });
    }

    const effectiveName = (name !== undefined ? String(name) : String(existing?.name || '')).trim();
    if (!effectiveName) {
      return res.status(400).json({ success: false, error: 'Category name is required.' });
    }

    const saved = await db.ticketCategories.save(catId, {
      guildId,
      name: effectiveName,
      emoji: emoji !== undefined ? emoji : (existing?.emoji || ''),
      description: description !== undefined ? description : (existing?.description || ''),
      buttonColor: buttonColor || existing?.buttonColor || 'Primary',
      discordCategoryId: discordCategoryId !== undefined ? discordCategoryId : (existing?.discordCategoryId || ''),
      closedCategoryId: closedCategoryId !== undefined ? closedCategoryId : (existing?.closedCategoryId || ''),
      channelNamePattern: channelNamePattern || existing?.channelNamePattern || 'ticket-{category}-{username}-{count}',
      supportRoleIds: supportRoleIds !== undefined
        ? (Array.isArray(supportRoleIds) ? supportRoleIds : (supportRoleIds ? [supportRoleIds] : []))
        : (existing?.supportRoleIds || []),
      modalQuestions: modalQuestions !== undefined
        ? (typeof modalQuestions === 'string' ? JSON.parse(modalQuestions) : (modalQuestions || []))
        : (existing?.modalQuestions || []),
      welcomeEmbed: welcomeEmbed !== undefined
        ? (typeof welcomeEmbed === 'string' ? JSON.parse(welcomeEmbed) : (welcomeEmbed || {}))
        : (existing?.welcomeEmbed || {}),
      maxOpenPerUser: maxOpenPerUser !== undefined ? (parseInt(maxOpenPerUser, 10) || 1) : (existing?.maxOpenPerUser || 1),
      autoCloseInactiveHours: autoCloseInactiveHours !== undefined ? (parseInt(autoCloseInactiveHours, 10) || 0) : (existing?.autoCloseInactiveHours || 0)
    });

    return res.json({ success: true, message: 'Category saved successfully!', category: saved });
  } catch (err) {
    logger.error('Failed to save ticket category', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save ticket category.' });
  }
}

router.post('/guilds/:guildId/tickets/categories', requireAdminAuth, canManageGuild, saveTicketCategoryHandler);
router.put('/guilds/:guildId/tickets/categories/:id', requireAdminAuth, canManageGuild, saveTicketCategoryHandler);
router.patch('/guilds/:guildId/tickets/categories/:id', requireAdminAuth, canManageGuild, saveTicketCategoryHandler);

router.delete('/guilds/:guildId/tickets/categories/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const existing = await db.ticketCategories.get(req.params.id);
    if (existing && existing.guildId && existing.guildId !== req.params.guildId) {
      return res.status(404).json({ success: false, error: 'Ticket category not found.' });
    }
    await db.ticketCategories.delete(req.params.id);
    return res.json({ success: true, message: 'Category deleted successfully!' });
  } catch (err) {
    logger.error('Failed to delete ticket category', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to delete category.' });
  }
});

// 5c. Ticket Panels CRUD & Discord Publisher
async function saveTicketPanelHandler(req, res) {
  try {
    const guildId = req.params.guildId;
    const body = req.body || {};
    const {
      title,
      description,
      color,
      bannerUrl,
      imageUrl,
      thumbnailUrl,
      footer,
      footerText,
      footerIconUrl,
      authorName,
      authorIconUrl,
      authorUrl,
      titleUrl,
      fields,
      fieldsJson,
      timestamp,
      selectorStyle,
      outputMode,
      plainTextTemplate,
      categoryIds,
      supportRoleId,
      logChannelId,
      resend
    } = body;

    const panelId = req.params.id || body.id || `panel_${Date.now()}`;
    const existing = await db.ticketPanels.get(panelId);
    const isUpdate = Boolean(existing && (!existing.guildId || existing.guildId === guildId));
    if (existing && existing.guildId && existing.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Ticket panel not found for this server.' });
    }

    const nextCategoryIds = categoryIds !== undefined
      ? (Array.isArray(categoryIds) ? categoryIds : (categoryIds ? [categoryIds] : []))
      : (existing?.categoryIds || []);

    const basePe = existing?.panelEmbed || {};
    const bodyPe = body.panelEmbed && typeof body.panelEmbed === 'object' ? body.panelEmbed : {};
    let parsedFields = Array.isArray(basePe.fields) ? basePe.fields : [];
    const rawFields = bodyPe.fields !== undefined ? bodyPe.fields : (fields !== undefined ? fields : undefined);
    const rawFieldsJson = bodyPe.fieldsJson !== undefined ? bodyPe.fieldsJson : fieldsJson;
    if (Array.isArray(rawFields)) parsedFields = rawFields;
    else if (typeof rawFieldsJson === 'string' && rawFieldsJson.trim()) {
      try { parsedFields = JSON.parse(rawFieldsJson) || []; } catch {}
    }

    const nextBanner = bodyPe.imageUrl !== undefined
      ? String(bodyPe.imageUrl || '').trim()
      : (bodyPe.bannerUrl !== undefined ? String(bodyPe.bannerUrl || '').trim()
        : (imageUrl !== undefined ? String(imageUrl || '').trim()
          : (bannerUrl !== undefined ? String(bannerUrl || '').trim() : (basePe.bannerUrl || basePe.imageUrl || ''))));

    const nextFooter = bodyPe.footerText !== undefined
      ? String(bodyPe.footerText || '').trim()
      : (bodyPe.footer !== undefined ? String(bodyPe.footer || '').trim()
        : (footerText !== undefined ? String(footerText || '').trim()
          : (footer !== undefined ? String(footer || '').trim() : (basePe.footer || basePe.footerText || 'Tickets are handled privately with staff'))));

    const nextTimestamp = bodyPe.timestamp !== undefined
      ? !(bodyPe.timestamp === false || bodyPe.timestamp === 'false')
      : (timestamp !== undefined ? !(timestamp === false || timestamp === 'false') : (basePe.timestamp !== false));

    const mergedPanelEmbed = {
      ...basePe,
      authorName: bodyPe.authorName !== undefined ? String(bodyPe.authorName || '').trim() : (authorName !== undefined ? String(authorName || '').trim() : (basePe.authorName || '')),
      authorIconUrl: bodyPe.authorIconUrl !== undefined ? String(bodyPe.authorIconUrl || '').trim() : (authorIconUrl !== undefined ? String(authorIconUrl || '').trim() : (basePe.authorIconUrl || '')),
      authorUrl: bodyPe.authorUrl !== undefined ? String(bodyPe.authorUrl || '').trim() : (authorUrl !== undefined ? String(authorUrl || '').trim() : (basePe.authorUrl || '')),
      title: bodyPe.title !== undefined ? String(bodyPe.title).trim() : (title !== undefined ? String(title).trim() : (basePe.title || 'Server Support Desk')),
      titleUrl: bodyPe.titleUrl !== undefined ? String(bodyPe.titleUrl || '').trim() : (titleUrl !== undefined ? String(titleUrl || '').trim() : (basePe.titleUrl || '')),
      description: bodyPe.description !== undefined ? String(bodyPe.description).trim() : (description !== undefined ? String(description).trim() : (basePe.description || 'Select a department below to open a ticket.')),
      color: bodyPe.color || color || basePe.color || '#5865F2',
      fields: parsedFields,
      thumbnailUrl: bodyPe.thumbnailUrl !== undefined ? String(bodyPe.thumbnailUrl || '').trim() : (thumbnailUrl !== undefined ? String(thumbnailUrl || '').trim() : (basePe.thumbnailUrl || '')),
      bannerUrl: nextBanner,
      imageUrl: nextBanner,
      footer: nextFooter,
      footerText: nextFooter,
      footerIconUrl: bodyPe.footerIconUrl !== undefined ? String(bodyPe.footerIconUrl || '').trim() : (footerIconUrl !== undefined ? String(footerIconUrl || '').trim() : (basePe.footerIconUrl || '')),
      timestamp: nextTimestamp
    };

    const validOutputModes = ['embed', 'plain_text', 'display_card'];
    const nextOutputMode = outputMode !== undefined
      ? (validOutputModes.includes(outputMode) ? outputMode : 'embed')
      : (existing?.outputMode || 'embed');

    const saved = await db.ticketPanels.save(panelId, {
      guildId,
      selectorStyle: selectorStyle || existing?.selectorStyle || 'buttons',
      outputMode: nextOutputMode,
      plainTextTemplate: plainTextTemplate !== undefined ? String(plainTextTemplate) : (existing?.plainTextTemplate || ''),
      supportRoleId: supportRoleId !== undefined ? String(supportRoleId || '').trim() : (existing?.supportRoleId || ''),
      logChannelId: logChannelId !== undefined ? String(logChannelId || '').trim() : (existing?.logChannelId || ''),
      panelEmbed: mergedPanelEmbed,
      categoryIds: nextCategoryIds
    });

    let liveUpdate = null;
    let warning;
    const allCategories = await db.ticketCategories.list(guildId);
    const categoriesToUse = Array.isArray(saved.categoryIds) && saved.categoryIds.length > 0
      ? allCategories.filter(c => saved.categoryIds.includes(c.id))
      : allCategories;
    const guildSettings = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);

    if (resend === true && (body.channelId || saved.channelId)) {
      const targetChannelId = String(body.channelId || saved.channelId);
      const published = await publishTicketPanel(guildId, targetChannelId, saved, categoriesToUse, { guildSettings, isPremium });
      await db.ticketPanels.save(panelId, { channelId: targetChannelId, messageId: published.id });
      saved.channelId = targetChannelId;
      saved.messageId = published.id;
      liveUpdate = { updated: true, resent: true, newMessageId: published.id, messageId: published.id };
    } else if (isUpdate && saved.channelId && saved.messageId && body.skipLiveUpdate !== true) {
      liveUpdate = await updateTicketPanelMessage(guildId, saved.channelId, saved.messageId, saved, categoriesToUse, { guildSettings, isPremium });
      if (liveUpdate?.resent && liveUpdate.newMessageId) {
        await db.ticketPanels.save(panelId, { channelId: liveUpdate.channelId || saved.channelId, messageId: liveUpdate.newMessageId });
        saved.messageId = liveUpdate.newMessageId;
        if (liveUpdate.channelId) saved.channelId = liveUpdate.channelId;
      }
      if (liveUpdate?.warning) warning = liveUpdate.warning;
    }

    return res.json({
      success: true,
      message: liveUpdate?.updated
        ? (liveUpdate.resent ? 'Ticket panel saved and re-sent to Discord!' : 'Ticket panel saved and updated live in Discord!')
        : 'Ticket panel configuration saved!',
      panel: saved,
      liveUpdate,
      warning
    });
  } catch (err) {
    logger.error('Failed to save ticket panel', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save panel.' });
  }
}

router.post('/guilds/:guildId/tickets/panels', requireAdminAuth, canManageGuild, saveTicketPanelHandler);
router.put('/guilds/:guildId/tickets/panels/:id', requireAdminAuth, canManageGuild, saveTicketPanelHandler);
router.patch('/guilds/:guildId/tickets/panels/:id', requireAdminAuth, canManageGuild, saveTicketPanelHandler);

router.delete('/guilds/:guildId/tickets/panels/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const existing = await db.ticketPanels.get(req.params.id);
    if (existing && existing.guildId && existing.guildId !== req.params.guildId) {
      return res.status(404).json({ success: false, error: 'Ticket panel not found.' });
    }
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
    if (!panel || (panel.guildId && panel.guildId !== guildId)) {
      return res.status(404).json({ success: false, error: 'Panel configuration not found.' });
    }

    const allCategories = await db.ticketCategories.list(guildId);
    const categoriesToPublish = Array.isArray(panel.categoryIds) && panel.categoryIds.length > 0
      ? allCategories.filter(c => panel.categoryIds.includes(c.id))
      : allCategories;

    if (categoriesToPublish.length === 0) {
      return res.status(400).json({ success: false, error: 'No ticket categories assigned to this panel.' });
    }

    const guildSettings = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const published = await publishTicketPanel(guildId, channelId, panel, categoriesToPublish, { guildSettings, isPremium });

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

// 6. Server Emojis & Publish / Edit / Delete Reaction & Button Role Panels
router.get('/guilds/:guildId/emojis', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const emojis = await getGuildEmojis(req.params.guildId);
    return res.json({ success: true, emojis });
  } catch (err) {
    logger.error('Failed to fetch server emojis', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch server emojis.' });
  }
});

function parseReactionButtons(body) {
  if (Array.isArray(body?.roles)) {
    return body.roles
      .filter(r => r && r.roleId)
      .map(r => ({
        label: String(r.label || 'Role').trim().slice(0, 80),
        emoji: formatEmojiForStorage(r.emoji),
        roleId: String(r.roleId).trim()
      }));
  }
  const labels = Array.isArray(body['roleLabel[]']) ? body['roleLabel[]'] : [body['roleLabel[]'] || 'Role'];
  const emojis = Array.isArray(body['roleEmoji[]']) ? body['roleEmoji[]'] : [body['roleEmoji[]'] || ''];
  const roleIds = Array.isArray(body['roleId[]']) ? body['roleId[]'] : [body['roleId[]']];
  const buttons = [];
  for (let i = 0; i < roleIds.length; i++) {
    if (roleIds[i]) {
      buttons.push({
        label: String(labels[i] || 'Role').trim().slice(0, 80),
        emoji: formatEmojiForStorage(emojis[i]),
        roleId: String(roleIds[i]).trim()
      });
    }
  }
  return buttons;
}

router.post('/guilds/:guildId/publish-reaction-panel', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const { channelId, title, description, mode } = req.body;
  const buttons = parseReactionButtons(req.body);

  if (buttons.length === 0) {
    return res.status(400).json({ success: false, error: 'Please specify at least one role button.' });
  }

  try {
    const current = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const publishedMsg = await publishReactionPanel(guildId, channelId, title, description, buttons, mode || 'normal', { guildSettings: current, isPremium });

    const reactionRoles = Array.isArray(current.reactionRoles) ? [...current.reactionRoles] : [];
    const panelEntry = {
      panelId: `panel_${Date.now()}`,
      channelId,
      messageId: publishedMsg.id,
      title,
      description,
      mode: mode || 'normal',
      roles: buttons,
      updatedAt: Date.now()
    };
    reactionRoles.push(panelEntry);
    await db.guilds.update(guildId, { reactionRoles });

    return res.json({ success: true, message: 'Reaction Role Panel published successfully to Discord!', panel: panelEntry });
  } catch (err) {
    logger.error('Failed to publish reaction panel to Discord', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to post message to Discord.' });
  }
});

router.put('/guilds/:guildId/reaction-panels/:panelId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, panelId } = req.params;
    const current = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const reactionRoles = Array.isArray(current.reactionRoles) ? [...current.reactionRoles] : [];
    const idx = reactionRoles.findIndex(p => String(p.panelId) === String(panelId));
    if (idx < 0) {
      return res.status(404).json({ success: false, error: 'Role menu panel not found.' });
    }

    const existing = reactionRoles[idx];
    const buttons = (req.body.roles !== undefined || req.body['roleId[]'] !== undefined)
      ? parseReactionButtons(req.body)
      : (existing.roles || []);

    if (buttons.length === 0) {
      return res.status(400).json({ success: false, error: 'Please specify at least one role button.' });
    }

    const updated = {
      ...existing,
      channelId: String(req.body.channelId || existing.channelId || '').trim(),
      title: String(req.body.title !== undefined ? req.body.title : (existing.title || 'Select Your Roles')).trim(),
      description: String(req.body.description !== undefined ? req.body.description : (existing.description || '')).trim(),
      mode: req.body.mode || existing.mode || 'normal',
      roles: buttons,
      updatedAt: Date.now()
    };

    let liveUpdate = null;
    let warning;
    if (req.body.resend === true && updated.channelId) {
      const publishedMsg = await publishReactionPanel(guildId, updated.channelId, updated.title, updated.description, updated.roles, updated.mode, { guildSettings: current, isPremium });
      updated.messageId = publishedMsg.id;
      liveUpdate = { updated: true, resent: true, messageId: publishedMsg.id };
    } else if (updated.channelId && updated.messageId && req.body.skipLiveUpdate !== true) {
      liveUpdate = await updateReactionPanelMessage(guildId, updated.channelId, updated.messageId, updated.title, updated.description, updated.roles, updated.mode, { guildSettings: current, isPremium });
      if (liveUpdate?.resent && liveUpdate.newMessageId) {
        updated.messageId = liveUpdate.newMessageId;
        if (liveUpdate.channelId) updated.channelId = liveUpdate.channelId;
      }
      if (liveUpdate?.warning) warning = liveUpdate.warning;
    }

    reactionRoles[idx] = updated;
    await db.guilds.update(guildId, { reactionRoles });

    return res.json({
      success: true,
      message: liveUpdate?.updated
        ? (liveUpdate.resent ? 'Role menu re-sent to Discord!' : 'Role menu saved and updated live in Discord!')
        : 'Role menu updated!',
      panel: updated,
      liveUpdate,
      warning
    });
  } catch (err) {
    logger.error('Failed updating reaction panel', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to update role menu.' });
  }
});

router.delete('/guilds/:guildId/reaction-panels/:panelId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, panelId } = req.params;
    const current = await db.guilds.get(guildId);
    const reactionRoles = (Array.isArray(current.reactionRoles) ? current.reactionRoles : [])
      .filter(p => String(p.panelId) !== String(panelId));
    await db.guilds.update(guildId, { reactionRoles });
    return res.json({ success: true, message: 'Role menu deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to delete role menu.' });
  }
});

// 7. Send / Edit / Delete Custom Embed Announcements
router.post('/guilds/:guildId/send-embed', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const {
    channelId, title, description, color, thumbnailUrl, imageUrl, footerText,
    authorName, authorIconUrl, authorUrl, titleUrl, footerIconUrl, fields, fieldsJson, timestamp
  } = req.body;

  if (!channelId || !title || !description) {
    return res.status(400).json({ success: false, error: 'Channel, Title, and Description are required.' });
  }

  let parsedFields = [];
  if (Array.isArray(fields)) parsedFields = fields;
  else if (typeof fieldsJson === 'string' && fieldsJson.trim()) {
    try { parsedFields = JSON.parse(fieldsJson) || []; } catch { parsedFields = []; }
  }
  const embedTimestamp = timestamp === false || timestamp === 'false' ? false : true;

  try {
    const current = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const embedPayload = {
      title, description, color, thumbnailUrl, imageUrl, footerText,
      authorName, authorIconUrl, authorUrl, titleUrl, footerIconUrl,
      fields: parsedFields, timestamp: embedTimestamp
    };
    const sent = await sendEmbedAnnouncement(channelId, embedPayload, { guildId, guildSettings: current, isPremium });
    const entry = {
      id: `embed_${Date.now()}`,
      channelId: String(channelId),
      messageId: sent?.id || null,
      authorName: String(authorName || '').trim(),
      authorIconUrl: String(authorIconUrl || '').trim(),
      authorUrl: String(authorUrl || '').trim(),
      title: String(title).trim(),
      titleUrl: String(titleUrl || '').trim(),
      description: String(description).trim(),
      color: color || '#6366F1',
      fields: parsedFields,
      thumbnailUrl: String(thumbnailUrl || '').trim(),
      imageUrl: String(imageUrl || '').trim(),
      footerText: String(footerText || '').trim(),
      footerIconUrl: String(footerIconUrl || '').trim(),
      timestamp: embedTimestamp,
      sentAt: Date.now(),
      updatedAt: Date.now()
    };
    const customEmbeds = [entry, ...(Array.isArray(current.customEmbeds) ? current.customEmbeds : [])].slice(0, 50);
    await db.guilds.update(guildId, { customEmbeds });

    return res.json({ success: true, message: 'Embed announcement sent and saved!', embed: entry, messageId: entry.messageId });
  } catch (err) {
    logger.error('Failed to send embed announcement', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to send embed.' });
  }
});

router.put('/guilds/:guildId/custom-embeds/:embedId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, embedId } = req.params;
    const current = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const customEmbeds = Array.isArray(current.customEmbeds) ? [...current.customEmbeds] : [];
    const idx = customEmbeds.findIndex(e => String(e.id) === String(embedId));
    if (idx < 0) {
      return res.status(404).json({ success: false, error: 'Saved custom embed not found.' });
    }

    const existing = customEmbeds[idx];
    let nextFields = existing.fields || [];
    if (Array.isArray(req.body.fields)) nextFields = req.body.fields;
    else if (typeof req.body.fieldsJson === 'string' && req.body.fieldsJson.trim()) {
      try { nextFields = JSON.parse(req.body.fieldsJson) || []; } catch {}
    }

    const updated = {
      ...existing,
      channelId: String(req.body.channelId || existing.channelId || '').trim(),
      authorName: String(req.body.authorName !== undefined ? req.body.authorName : (existing.authorName || '')).trim(),
      authorIconUrl: String(req.body.authorIconUrl !== undefined ? req.body.authorIconUrl : (existing.authorIconUrl || '')).trim(),
      authorUrl: String(req.body.authorUrl !== undefined ? req.body.authorUrl : (existing.authorUrl || '')).trim(),
      title: String(req.body.title !== undefined ? req.body.title : (existing.title || '')).trim(),
      titleUrl: String(req.body.titleUrl !== undefined ? req.body.titleUrl : (existing.titleUrl || '')).trim(),
      description: String(req.body.description !== undefined ? req.body.description : (existing.description || '')).trim(),
      color: String(req.body.color || existing.color || '#6366F1').trim(),
      fields: nextFields,
      thumbnailUrl: String(req.body.thumbnailUrl !== undefined ? req.body.thumbnailUrl : (existing.thumbnailUrl || '')).trim(),
      imageUrl: String(req.body.imageUrl !== undefined ? req.body.imageUrl : (existing.imageUrl || '')).trim(),
      footerText: String(req.body.footerText !== undefined ? req.body.footerText : (existing.footerText || '')).trim(),
      footerIconUrl: String(req.body.footerIconUrl !== undefined ? req.body.footerIconUrl : (existing.footerIconUrl || '')).trim(),
      timestamp: req.body.timestamp !== undefined ? !(req.body.timestamp === false || req.body.timestamp === 'false') : (existing.timestamp !== false),
      updatedAt: Date.now()
    };

    if (!updated.title || !updated.description) {
      return res.status(400).json({ success: false, error: 'Title and Description are required.' });
    }

    let liveUpdate = null;
    let warning;
    if (req.body.resend === true && updated.channelId) {
      const sent = await sendEmbedAnnouncement(updated.channelId, updated, { guildId, guildSettings: current, isPremium });
      updated.messageId = sent?.id || null;
      liveUpdate = { updated: true, resent: true, messageId: updated.messageId };
    } else if (updated.channelId && updated.messageId && req.body.skipLiveUpdate !== true) {
      liveUpdate = await updateEmbedAnnouncementMessage(guildId, updated.channelId, updated.messageId, updated, { guildSettings: current, isPremium });
      if (liveUpdate?.resent && liveUpdate.newMessageId) {
        updated.messageId = liveUpdate.newMessageId;
        if (liveUpdate.channelId) updated.channelId = liveUpdate.channelId;
      }
      if (liveUpdate?.warning) warning = liveUpdate.warning;
    }

    customEmbeds[idx] = updated;
    await db.guilds.update(guildId, { customEmbeds });

    return res.json({
      success: true,
      message: liveUpdate?.updated
        ? (liveUpdate.resent ? 'Custom embed re-sent to Discord!' : 'Custom embed saved and updated live in Discord!')
        : 'Custom embed updated!',
      embed: updated,
      liveUpdate,
      warning
    });
  } catch (err) {
    logger.error('Failed updating custom embed', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to update custom embed.' });
  }
});

router.delete('/guilds/:guildId/custom-embeds/:embedId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, embedId } = req.params;
    const current = await db.guilds.get(guildId);
    const customEmbeds = (Array.isArray(current.customEmbeds) ? current.customEmbeds : [])
      .filter(e => String(e.id) !== String(embedId));
    await db.guilds.update(guildId, { customEmbeds });
    return res.json({ success: true, message: 'Custom embed deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to delete custom embed.' });
  }
});

// 8. Custom Commands CRUD
router.post('/guilds/:guildId/custom-commands', requireAdminAuth, canManageGuild, async (req, res) => {
  const { trigger, response } = req.body;
  if (!trigger || !response) {
    return res.status(400).json({ success: false, error: 'Trigger and Response are required.' });
  }

  const command = await db.customCommands.set(req.params.guildId, trigger, response, req.session.user.username);
  return res.json({ success: true, message: 'Command saved!', command });
});

router.put('/guilds/:guildId/custom-commands/:trigger', requireAdminAuth, canManageGuild, async (req, res) => {
  const guildId = req.params.guildId;
  const oldTrigger = String(req.params.trigger || '').toLowerCase().trim();
  const existing = await db.customCommands.get(guildId, oldTrigger);
  if (!existing) {
    return res.status(404).json({ success: false, error: 'Custom command not found.' });
  }

  const newTrigger = String(req.body.trigger !== undefined ? req.body.trigger : oldTrigger).toLowerCase().trim();
  const response = String(req.body.response !== undefined ? req.body.response : existing.response).trim();
  if (!newTrigger || !response) {
    return res.status(400).json({ success: false, error: 'Trigger and Response are required.' });
  }

  if (newTrigger !== oldTrigger) {
    await db.customCommands.remove(guildId, oldTrigger);
  }
  const command = await db.customCommands.set(guildId, newTrigger, response, req.session.user.username);
  return res.json({ success: true, message: 'Command updated!', command });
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

router.put('/guilds/:guildId/level-roles/:level', requireAdminAuth, canManageGuild, async (req, res) => {
  const oldLevel = parseInt(req.params.level, 10);
  const newLevel = parseInt(req.body?.level, 10);
  const roleId = String(req.body?.roleId || '').trim();
  if (isNaN(oldLevel) || isNaN(newLevel) || newLevel < 1 || !roleId) {
    return res.status(400).json({ success: false, error: 'Valid Level and Role are required.' });
  }
  const current = await db.guilds.get(req.params.guildId);
  const leveling = current.leveling || {};
  let levelRoles = (leveling.levelRoles || []).filter(r => r.level !== oldLevel && r.level !== newLevel);
  levelRoles.push({ level: newLevel, roleId });
  levelRoles.sort((a, b) => a.level - b.level);
  leveling.levelRoles = levelRoles;
  await db.guilds.update(req.params.guildId, { leveling });
  return res.json({ success: true, message: 'Level role reward updated!', levelRoles });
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

router.put('/guilds/:guildId/shop-items/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  const { name, price, roleId, description } = req.body || {};
  if (!name || isNaN(parseInt(price, 10))) {
    return res.status(400).json({ success: false, error: 'Item Name and Price are required.' });
  }
  const existing = await db.shop.list(req.params.guildId);
  const target = existing.find(i => i.id === req.params.id);
  if (!target) {
    return res.status(404).json({ success: false, error: 'Shop item not found.' });
  }
  const updated = await db.shop.add({
    ...target,
    id: req.params.id,
    guildId: req.params.guildId,
    name: String(name).trim(),
    price: parseInt(price, 10),
    roleId: roleId || null,
    description: description || ''
  });
  return res.json({ success: true, message: 'Shop item updated!', item: updated });
});

router.delete('/guilds/:guildId/shop-items/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  await db.shop.remove(req.params.guildId, req.params.id);
  return res.json({ success: true, message: 'Shop item deleted.' });
});

// 11. Per-Bot Presence & Status API (Legacy endpoint scoped strictly to a target botId)
router.post('/bot/presence', requireAdminAuth, async (req, res) => {
  try {
    const botId = String(req.body?.botId || '').trim();
    if (!botId) {
      return res.status(400).json({ success: false, error: 'A target botId is required so other bots are not overwritten.' });
    }
    const existing = await db.managedBots.get(botId);
    if (!existing) {
      return res.status(404).json({ success: false, error: `Bot [${botId}] not found.` });
    }
    const payload = {
      presence_status: req.body?.presence_status ?? req.body?.status
    };
    if (req.body?.presence_rotation_enabled !== undefined) payload.presence_rotation_enabled = req.body.presence_rotation_enabled;
    if (req.body?.presence_rotation_interval !== undefined) payload.presence_rotation_interval = req.body.presence_rotation_interval;
    if (Array.isArray(req.body?.presence_activities)) {
      payload.presence_activities = req.body.presence_activities;
    } else if (Array.isArray(req.body?.activities)) {
      payload.presence_activities = req.body.activities;
    } else {
      if (req.body?.activity_type !== undefined) payload.activity_type = req.body.activity_type;
      if (req.body?.activity_text !== undefined) payload.activity_text = req.body.activity_text;
      if (req.body?.activity_url !== undefined) payload.activity_url = req.body.activity_url;
    }
    const updated = await db.managedBots.updatePresence(botId, payload);
    const loopResult = botManager.startBotPresenceLoop(botId, null, updated);
    logger.success(`Per-bot presence updated for [${botId}]`, 'PRESENCE_API');
    return res.json({ success: true, message: 'Bot presence applied and saved for this bot only.', bot: updated, rotation: loopResult });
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
async function saveApplicationFormHandler(req, res) {
  try {
    const guildId = req.params.guildId;
    const body = req.body || {};
    const formId = req.params.formId || body.id || `form_${Date.now()}`;
    const existing = await db.applicationForms.get(formId);
    if (existing && existing.guildId && existing.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Application form not found.' });
    }
    const isUpdate = Boolean(existing);

    const {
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
    } = body;

    const effectiveName = (name !== undefined ? String(name) : String(existing?.name || '')).trim();
    if (!effectiveName) {
      return res.status(400).json({ success: false, error: 'Application position title is required.' });
    }

    const validModes = ['dm', 'discord_modal', 'web'];
    const normalizedMode = submission_mode !== undefined
      ? (validModes.includes(submission_mode) ? submission_mode : 'discord_modal')
      : (existing?.submission_mode || 'discord_modal');

    const isPremium = await db.premiumStatus.isActive(guildId);
    // Free vs. Premium tier check: prevent bypassing web-form gate when editing a published form or publishing directly
    if (!isPremium && normalizedMode === 'web' && ((isUpdate && existing?.panelMessageId) || body.publish === true)) {
      return res.status(403).json({
        success: false,
        requiresPremium: true,
        error: 'OmniBots Premium is required to enable or publish Custom Website Forms on live panels.'
      });
    }

    const parsedWebTheme = web_theme_config !== undefined
      ? (typeof web_theme_config === 'string' ? JSON.parse(web_theme_config) : (web_theme_config || {}))
      : (existing?.web_theme_config || {});

    const bodyPanelEmbed = body.panelEmbed && typeof body.panelEmbed === 'object' ? body.panelEmbed : null;
    const baseEmbed = existing?.panelEmbed || {};
    const mergedPanelEmbed = bodyPanelEmbed
      ? {
          ...baseEmbed,
          ...bodyPanelEmbed,
          title: bodyPanelEmbed.title || title || baseEmbed.title || effectiveName,
          description: bodyPanelEmbed.description !== undefined ? bodyPanelEmbed.description : (description !== undefined ? description : (baseEmbed.description || 'Click below to submit your application.')),
          color: bodyPanelEmbed.color || color || baseEmbed.color || '#6366F1',
          buttonText: bodyPanelEmbed.buttonText || buttonText || baseEmbed.buttonText || 'Apply Now',
          imageUrl: bodyPanelEmbed.imageUrl !== undefined ? bodyPanelEmbed.imageUrl : (bodyPanelEmbed.bannerUrl || bannerUrl || baseEmbed.imageUrl || ''),
          bannerUrl: bodyPanelEmbed.bannerUrl !== undefined ? bodyPanelEmbed.bannerUrl : (bodyPanelEmbed.imageUrl || bannerUrl || baseEmbed.bannerUrl || '')
        }
      : {
          ...baseEmbed,
          title: title || baseEmbed.title || effectiveName,
          description: description !== undefined ? description : (baseEmbed.description || 'Click below to submit your application.'),
          color: color || baseEmbed.color || '#6366F1',
          buttonText: buttonText || baseEmbed.buttonText || 'Apply Now',
          imageUrl: bannerUrl !== undefined ? bannerUrl : (baseEmbed.imageUrl || ''),
          bannerUrl: bannerUrl !== undefined ? bannerUrl : (baseEmbed.bannerUrl || '')
        };

    const bodyAcceptDm = body.acceptDmEmbed && typeof body.acceptDmEmbed === 'object' ? body.acceptDmEmbed : {};
    const bodyDenyDm = body.denyDmEmbed && typeof body.denyDmEmbed === 'object' ? body.denyDmEmbed : {};

    const saved = await db.applicationForms.save(formId, {
      guildId,
      category: body.category !== undefined ? (body.category === 'custom' ? 'custom' : 'staff') : (existing?.category || 'staff'),
      name: effectiveName,
      description: description !== undefined ? description : (existing?.description || ''),
      isOpen: isOpen !== undefined ? (isOpen !== false && isOpen !== 'false') : (existing?.isOpen !== false),
      submission_mode: normalizedMode,
      outputMode: body.outputMode !== undefined
        ? (['embed', 'plain_text', 'display_card'].includes(body.outputMode) ? body.outputMode : 'embed')
        : (existing?.outputMode || 'embed'),
      plainTextTemplate: body.plainTextTemplate !== undefined ? String(body.plainTextTemplate) : existing?.plainTextTemplate,
      web_theme_config: parsedWebTheme,
      panelEmbed: mergedPanelEmbed,
      reviewChannelId: reviewChannelId !== undefined ? reviewChannelId : (existing?.reviewChannelId || ''),
      pingRoleId: body.pingRoleId !== undefined ? body.pingRoleId : (existing?.pingRoleId || ''),
      questions: questions !== undefined
        ? (typeof questions === 'string' ? JSON.parse(questions) : (questions || []))
        : (existing?.questions || []),
      requiredRoleIds: requiredRoleIds !== undefined ? (Array.isArray(requiredRoleIds) ? requiredRoleIds : (requiredRoleIds ? [requiredRoleIds] : [])) : (existing?.requiredRoleIds || []),
      blockedRoleIds: blockedRoleIds !== undefined ? (Array.isArray(blockedRoleIds) ? blockedRoleIds : (blockedRoleIds ? [blockedRoleIds] : [])) : (existing?.blockedRoleIds || []),
      minAccountAgeDays: minAccountAgeDays !== undefined ? (parseInt(minAccountAgeDays, 10) || 0) : (existing?.minAccountAgeDays || 0),
      minServerDays: minServerDays !== undefined ? (parseInt(minServerDays, 10) || 0) : (existing?.minServerDays || 0),
      reapplyCooldownHours: reapplyCooldownHours !== undefined ? (parseInt(reapplyCooldownHours, 10) || 24) : (existing?.reapplyCooldownHours || 24),
      acceptRoleIds: acceptRoleIds !== undefined ? (Array.isArray(acceptRoleIds) ? acceptRoleIds : (acceptRoleIds ? [acceptRoleIds] : [])) : (existing?.acceptRoleIds || []),
      removeRoleIds: removeRoleIds !== undefined ? (Array.isArray(removeRoleIds) ? removeRoleIds : (removeRoleIds ? [removeRoleIds] : [])) : (existing?.removeRoleIds || []),
      acceptDmEmbed: {
        title: bodyAcceptDm.title || acceptDmTitle || existing?.acceptDmEmbed?.title || 'Application Accepted',
        description: bodyAcceptDm.description || acceptDmDesc || existing?.acceptDmEmbed?.description || 'Congratulations! Your application has been accepted.',
        color: bodyAcceptDm.color || acceptDmColor || existing?.acceptDmEmbed?.color || '#57F287'
      },
      denyDmEmbed: {
        title: bodyDenyDm.title || denyDmTitle || existing?.denyDmEmbed?.title || 'Application Update',
        description: bodyDenyDm.description || denyDmDesc || existing?.denyDmEmbed?.description || 'Thank you for your interest. Unfortunately your application was not accepted at this time.',
        color: bodyDenyDm.color || denyDmColor || existing?.denyDmEmbed?.color || '#ED4245'
      }
    });

    let liveUpdate = null;
    let warning;
    if (isUpdate && saved.panelChannelId && saved.panelMessageId && body.skipLiveUpdate !== true) {
      const guildSettings = await db.guilds.get(guildId);
      liveUpdate = await updateApplicationPanelMessage(guildId, saved.panelChannelId, saved.panelMessageId, saved, { guildSettings, isPremium });
      if (liveUpdate?.resent && liveUpdate.newMessageId) {
        await db.applicationForms.save(formId, { panelChannelId: liveUpdate.channelId || saved.panelChannelId, panelMessageId: liveUpdate.newMessageId });
        saved.panelMessageId = liveUpdate.newMessageId;
        if (liveUpdate.channelId) saved.panelChannelId = liveUpdate.channelId;
      }
      if (liveUpdate?.warning) warning = liveUpdate.warning;
    }

    const requiresPremiumToPublish = !isPremium && normalizedMode === 'web';
    if (requiresPremiumToPublish && !warning) {
      warning = 'Saved as draft. OmniBots Premium is required to publish a Custom Website Form.';
    }

    return res.json({
      success: true,
      message: liveUpdate?.updated
        ? (liveUpdate.resent ? 'Application form saved and re-sent to Discord!' : 'Application form saved and updated live in Discord!')
        : 'Application form saved successfully!',
      form: saved,
      requiresPremiumToPublish,
      liveUpdate,
      warning
    });
  } catch (err) {
    logger.error('Failed to save application form', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed to save application form.' });
  }
}

router.post('/guilds/:guildId/applications/forms', requireAdminAuth, canManageGuild, saveApplicationFormHandler);
router.put('/guilds/:guildId/applications/forms/:formId', requireAdminAuth, canManageGuild, saveApplicationFormHandler);
router.patch('/guilds/:guildId/applications/forms/:formId', requireAdminAuth, canManageGuild, saveApplicationFormHandler);

router.post('/guilds/:guildId/applications/forms/:formId/toggle', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, formId } = req.params;
    const form = await db.applicationForms.get(formId);
    if (!form || (form.guildId && form.guildId !== guildId)) {
      return res.status(404).json({ success: false, error: 'Form not found.' });
    }

    const newIsOpen = !form.isOpen;
    const updated = await db.applicationForms.save(formId, { isOpen: newIsOpen });

    let liveUpdate = null;
    if (form.panelChannelId && form.panelMessageId) {
      const guildSettings = await db.guilds.get(guildId);
      const isPremium = await db.premiumStatus.isActive(guildId);
      liveUpdate = await updateApplicationPanelMessage(guildId, form.panelChannelId, form.panelMessageId, updated, { guildSettings, isPremium });
      if (liveUpdate?.resent && liveUpdate.newMessageId) {
        await db.applicationForms.save(formId, { panelChannelId: liveUpdate.channelId || form.panelChannelId, panelMessageId: liveUpdate.newMessageId });
      }
    }

    return res.json({
      success: true,
      message: `Application status toggled to: ${newIsOpen ? 'OPEN' : 'CLOSED'}`,
      isOpen: newIsOpen,
      liveUpdate,
      warning: liveUpdate?.warning || undefined
    });
  } catch (err) {
    logger.error('Failed to toggle application form status', err, 'API');
    return res.status(500).json({ success: false, error: 'Failed to toggle status.' });
  }
});

router.delete('/guilds/:guildId/applications/forms/:formId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const existing = await db.applicationForms.get(req.params.formId);
    if (existing && existing.guildId && existing.guildId !== req.params.guildId) {
      return res.status(404).json({ success: false, error: 'Form not found.' });
    }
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
    if (!form || (form.guildId && form.guildId !== guildId)) {
      return res.status(404).json({ success: false, error: 'Form configuration not found.' });
    }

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

    const guildSettings = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const published = await publishApplicationPanel(guildId, channelId, form, { guildSettings, isPremium });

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
          const { createRichEmbed } = require('../../bot/utils/embedBuilder');
          const dmCfg = form?.acceptDmEmbed || {};
          const dmEmbed = createRichEmbed({
            guild,
            user: applicantMember,
            client,
            title: dmCfg.title || 'Application Accepted',
            color: dmCfg.color || '#10B981',
            description: `${dmCfg.description || 'Congratulations! Your application has been accepted.'}\n\n**Note from Staff:**\n> ${note || 'Welcome to the team!'}`,
            module: 'Applications',
            action: 'Decision Notice',
            status: 'Accepted'
          });
          await applicantMember.send({ embeds: [dmEmbed] }).catch(() => {});
        } catch {}
      }
    } else {
      if (applicantMember) {
        try {
          const { createRichEmbed } = require('../../bot/utils/embedBuilder');
          const dmCfg = form?.denyDmEmbed || {};
          const dmEmbed = createRichEmbed({
            guild,
            user: applicantMember,
            client,
            title: dmCfg.title || 'Application Update',
            color: dmCfg.color || '#EF4444',
            description: `${dmCfg.description || 'Thank you for your interest. Unfortunately your application was not accepted at this time.'}\n\n**Reason:**\n> ${note || 'Rejected by staff.'}`,
            module: 'Applications',
            action: 'Decision Notice',
            status: 'Denied'
          });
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

// Update individual bot settings and/or independent rotating presence
router.put('/bots/:botId', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    const existing = await db.managedBots.get(botId);
    if (!existing) {
      return res.status(404).json({ success: false, error: `Bot [${botId}] not found.` });
    }
    const patch = {};
    if (req.body?.name !== undefined && String(req.body.name).trim()) {
      patch.name = String(req.body.name).trim().slice(0, 64);
    }
    if (req.body?.presence_status !== undefined || req.body?.status !== undefined) {
      const s = String(req.body.presence_status ?? req.body.status).toLowerCase();
      if (['online', 'idle', 'dnd', 'invisible'].includes(s)) patch.presence_status = s;
    }
    if (req.body?.presence_rotation_enabled !== undefined) {
      const r = req.body.presence_rotation_enabled;
      patch.presence_rotation_enabled = r === true || r === 1 || r === '1' || r === 'true' || r === 'on';
    }
    if (req.body?.presence_rotation_interval !== undefined) {
      patch.presence_rotation_interval = Math.max(15, parseInt(req.body.presence_rotation_interval, 10) || 30);
    }
    if (Array.isArray(req.body?.presence_activities)) {
      const fallbackStatus = patch.presence_status || existing.presence_status || 'online';
      patch.presence_activities = db.managedBots._normPresenceActivities(req.body.presence_activities, fallbackStatus, null);
      const first = patch.presence_activities[0] || null;
      patch.activity_type = first ? first.type : 'none';
      patch.activity_text = first ? first.text : '';
      patch.activity_url = first ? first.url : '';
    } else {
      if (req.body?.activity_type !== undefined) {
        const t = String(req.body.activity_type).toLowerCase();
        if (['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'].includes(t)) patch.activity_type = t;
      }
      if (req.body?.activity_text !== undefined) {
        patch.activity_text = String(req.body.activity_text || '').trim().slice(0, 128);
      }
      if (req.body?.activity_url !== undefined) {
        patch.activity_url = String(req.body.activity_url || '').trim().slice(0, 512);
      }
    }
    const updated = await db.managedBots.save(botId, patch);
    const loopResult = botManager.startBotPresenceLoop(botId, null, updated);
    return res.json({
      success: true,
      message: `Updated settings and presence for ${updated.name || botId}.`,
      bot: updated,
      presenceApplied: Boolean(loopResult?.applied),
      rotation: loopResult
    });
  } catch (err) {
    logger.error(`Failed updating bot ${req.params.botId}`, err, 'BOT_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed updating bot.' });
  }
});

// Update ONLY one bot's independent Status & Rotating Activity list
router.put('/bots/:botId/presence', requireAdminAuth, async (req, res) => {
  try {
    const { botId } = req.params;
    const existing = await db.managedBots.get(botId);
    if (!existing) {
      return res.status(404).json({ success: false, error: `Bot [${botId}] not found.` });
    }
    const validStatuses = ['online', 'idle', 'dnd', 'invisible'];
    const validTypes = ['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'];
    const presence_status = validStatuses.includes(String(req.body?.presence_status || req.body?.status || '').toLowerCase())
      ? String(req.body.presence_status || req.body.status).toLowerCase()
      : (existing.presence_status || 'online');
    const presence_rotation_enabled = req.body?.presence_rotation_enabled !== undefined
      ? (req.body.presence_rotation_enabled === true || req.body.presence_rotation_enabled === 1 || req.body.presence_rotation_enabled === '1' || req.body.presence_rotation_enabled === 'true' || req.body.presence_rotation_enabled === 'on')
      : Boolean(existing.presence_rotation_enabled);
    const presence_rotation_interval = req.body?.presence_rotation_interval !== undefined
      ? Math.max(15, parseInt(req.body.presence_rotation_interval, 10) || 30)
      : Math.max(15, parseInt(existing.presence_rotation_interval, 10) || 30);

    let patch;
    if (Array.isArray(req.body?.presence_activities)) {
      const cleanedActivities = db.managedBots._normPresenceActivities(req.body.presence_activities, presence_status, null);
      const first = cleanedActivities[0] || null;
      patch = {
        presence_status,
        presence_rotation_enabled,
        presence_rotation_interval,
        presence_activities: cleanedActivities,
        activity_type: first ? first.type : 'none',
        activity_text: first ? first.text : '',
        activity_url: first ? first.url : ''
      };
    } else {
      const activity_type = validTypes.includes(String(req.body?.activity_type || '').toLowerCase())
        ? String(req.body.activity_type).toLowerCase()
        : (existing.activity_type || 'custom');
      const activity_text = req.body?.activity_text !== undefined ? String(req.body.activity_text || '').trim().slice(0, 128) : (existing.activity_text || '');
      const activity_url = req.body?.activity_url !== undefined ? String(req.body.activity_url || '').trim().slice(0, 512) : (existing.activity_url || '');
      patch = {
        presence_status,
        presence_rotation_enabled,
        presence_rotation_interval,
        activity_type,
        activity_text,
        activity_url,
        presence_activities: activity_text ? [{ type: activity_type, text: activity_text, status: presence_status, url: activity_url }] : []
      };
    }
    if (req.body?.name !== undefined && String(req.body.name).trim()) {
      patch.name = String(req.body.name).trim().slice(0, 64);
    }

    const updated = await db.managedBots.save(botId, patch);
    const loopResult = botManager.startBotPresenceLoop(botId, null, updated);
    const rotNote = loopResult?.rotating ? ` (rotating ${loopResult.count} activities every ${presence_rotation_interval}s)` : '';
    return res.json({
      success: true,
      message: loopResult?.applied
        ? `Presence updated live for ${updated.name || botId}${rotNote}.`
        : `Presence saved for ${updated.name || botId}${rotNote} (applies when online).`,
      bot: updated,
      rotation: loopResult,
      presencePayload: loopResult?.payload || null
    });
  } catch (err) {
    logger.error(`Failed updating presence for bot ${req.params.botId}`, err, 'PRESENCE_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed updating bot presence.' });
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

async function updateStaffTierHandler(req, res) {
  try {
    const { guildId, tierId } = req.params;
    const { roleId, rankTitle, hierarchyLevel, permissions } = req.body || {};
    const hierarchy = await db.staffHierarchy.update(guildId, tierId, { roleId, rankTitle, hierarchyLevel, permissions });
    if (!hierarchy) {
      return res.status(404).json({ success: false, error: 'Staff tier not found.' });
    }
    const tier = Array.isArray(hierarchy) ? hierarchy.find(t => String(t.id) === String(tierId)) || null : null;
    return res.json({ success: true, message: 'Staff tier updated.', tier, hierarchy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating staff tier.' });
  }
}

router.put('/guilds/:guildId/staff/hierarchy/:tierId', requireAdminAuth, canManageGuild, updateStaffTierHandler);
router.patch('/guilds/:guildId/staff/hierarchy/:tierId', requireAdminAuth, canManageGuild, updateStaffTierHandler);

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

    const authRes = await authenticateAdmin(currentUsername, currentPassword);
    if (!authRes.ok) {
      if (authRes.reason === 'DB_ERROR') {
        return res.status(503).json({ success: false, error: 'Database temporarily unavailable, please retry.' });
      }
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
      newHash = await hashPassword(String(newPassword));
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
    const sslEnabled = Boolean(body.ssl === true || body.ssl === 'true' || body.dbSsl === true || body.dbSsl === 'true');
    const result = await db.testConnection({
      driver: body.driver || 'sqlite',
      connectionMode: body.connectionMode || 'fields',
      connectionUri: body.connectionUri || '',
      host: body.host || '',
      port: body.port || '',
      database: body.database || '',
      user: body.user || '',
      password: body.dbPassword !== undefined ? body.dbPassword : (body.password || ''),
      sqlitePath: body.sqlitePath || '',
      ssl: sslEnabled
    });

    if (result.ok) {
      return res.json({ success: true, driver: result.driver, message: result.message || 'Connection verified.' });
    }
    return res.status(400).json({ success: false, errorCode: result.errorCode || null, error: result.error || 'Database connection failed.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Error testing database connection.' });
  }
});

router.post('/settings/database', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const driver = String(body.driver || 'sqlite').toLowerCase();
    const sqlitePath = String(body.sqlitePath || '').trim() || setupState.getDefaultSqlitePath();
    const sslEnabled = driver !== 'sqlite' && Boolean(body.ssl === true || body.ssl === 'true' || body.dbSsl === true || body.dbSsl === 'true');

    const testRes = await db.testConnection({
      driver,
      connectionMode: body.connectionMode || 'fields',
      connectionUri: body.connectionUri || '',
      host: body.host || '',
      port: body.port || '',
      database: body.database || '',
      user: body.user || '',
      password: body.dbPassword !== undefined ? body.dbPassword : (body.password || ''),
      sqlitePath,
      ssl: sslEnabled
    });

    if (!testRes.ok) {
      return res.status(400).json({ success: false, errorCode: testRes.errorCode || null, error: `Connection check failed: ${testRes.error}` });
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
          password: body.dbPassword !== undefined ? body.dbPassword : (body.password || ''),
          ssl: sslEnabled
        });

    await db.reconfigureAndInit(dbUrl);

    const existingSetup = setupState.readSetupFile() || { setupCompleted: true, panelName: setupState.getPanelName() };
    setupState.writeSetupFile({
      ...existingSetup,
      setupCompleted: true,
      database: {
        driver,
        sqlitePath: driver === 'sqlite' ? sqlitePath : null,
        ssl: sslEnabled,
        urlEncrypted: encrypt(dbUrl)
      }
    });

    if (!process.env.PERSISTENT_DATA_DIR && !process.env.DATA_DIR) {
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
    const rawEmbedCfg = body.embedConfig && typeof body.embedConfig === 'object' ? { ...body.embedConfig } : {};
    if (!isPremium) delete rawEmbedCfg.color;
    if (typeof rawEmbedCfg.fieldsJson === 'string' && rawEmbedCfg.fieldsJson.trim()) {
      try { rawEmbedCfg.fields = JSON.parse(rawEmbedCfg.fieldsJson) || []; } catch {}
    }
    delete rawEmbedCfg.fieldsJson;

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
      embedConfig: rawEmbedCfg,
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

async function updateSocialAlertHandler(req, res) {
  try {
    const { FREE_ALERT_LIMIT, PLATFORM_META } = require('../../modules/socialAlerts');
    const guildId = req.params.guildId;
    const alert = await db.socialAlerts.get(req.params.alertId);
    if (!alert || alert.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'Notification feed not found.' });
    }

    const body = req.body || {};
    const platform = body.platform !== undefined ? String(body.platform).trim().toLowerCase() : alert.platform;
    if (!PLATFORM_META[platform]) {
      return res.status(400).json({ success: false, error: 'Select a valid platform (YouTube, Twitch, Kick, or RSS).' });
    }

    const creatorIdentifier = body.creatorIdentifier !== undefined ? String(body.creatorIdentifier).trim() : alert.creatorIdentifier;
    const targetChannelId = body.targetChannelId !== undefined ? String(body.targetChannelId).trim() : alert.targetChannelId;
    if (!creatorIdentifier || !targetChannelId) {
      return res.status(400).json({ success: false, error: 'Creator identifier and target channel are required.' });
    }

    const isPremium = await db.premiumStatus.isActive(guildId);
    const nextEnabled = body.enabled !== undefined ? Boolean(body.enabled) : alert.enabled;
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

    const patch = {
      platform,
      creatorIdentifier,
      creatorName: body.creatorName !== undefined ? (String(body.creatorName).trim() || creatorIdentifier) : alert.creatorName,
      targetChannelId,
      pingRoleId: body.pingRoleId !== undefined ? String(body.pingRoleId).trim() : alert.pingRoleId,
      customMessage: body.customMessage !== undefined ? String(body.customMessage).trim().slice(0, 1000) : alert.customMessage,
      alertTypes: body.alertTypes !== undefined ? (body.alertTypes === 'live_only' ? 'live_only' : 'all') : alert.alertTypes,
      enabled: nextEnabled
    };

    if (body.embedConfig && typeof body.embedConfig === 'object') {
      const nextEc = { ...(alert.embedConfig || {}), ...body.embedConfig };
      if (typeof nextEc.fieldsJson === 'string' && nextEc.fieldsJson.trim()) {
        try { nextEc.fields = JSON.parse(nextEc.fieldsJson) || []; } catch {}
      }
      delete nextEc.fieldsJson;
      if (!isPremium) {
        nextEc.color = alert.embedConfig?.color || '';
      }
      patch.embedConfig = nextEc;
    }

    if (isPremium) {
      if (body.customEmbedColor !== undefined) {
        const c = String(body.customEmbedColor || '').trim();
        patch.customEmbedColor = /^#[0-9A-Fa-f]{6}$/.test(c) ? c : '';
      }
      if (body.customBrandTitle !== undefined) {
        patch.customBrandTitle = String(body.customBrandTitle || '').trim().slice(0, 120);
      }
    }

    const updated = await db.socialAlerts.update(alert.id, patch);
    const allAlerts = await db.socialAlerts.list(guildId);
    return res.json({
      success: true,
      message: 'Notification feed updated!',
      alert: updated,
      activeCount: allAlerts.filter(a => a.enabled).length,
      freeLimit: FREE_ALERT_LIMIT,
      isPremium
    });
  } catch (err) {
    logger.error('Failed updating social alert', err, 'SOCIAL_ALERTS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed updating notification feed.' });
  }
}

router.put('/guilds/:guildId/social-alerts/:alertId', requireAdminAuth, canManageGuild, updateSocialAlertHandler);
router.patch('/guilds/:guildId/social-alerts/:alertId', requireAdminAuth, canManageGuild, updateSocialAlertHandler);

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
        summary: 'Sample social alert preview dispatched from the server dashboard.',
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

async function saveLogsHandler(req, res) {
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
}

router.post('/guilds/:guildId/logs', requireAdminAuth, canManageGuild, saveLogsHandler);
router.put('/guilds/:guildId/logs', requireAdminAuth, canManageGuild, saveLogsHandler);
router.patch('/guilds/:guildId/logs', requireAdminAuth, canManageGuild, saveLogsHandler);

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

// 28. AutoRole Rules CRUD (guild_autoroles)
router.get('/guilds/:guildId/autorole', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const rules = await db.autoroles.list(req.params.guildId);
    return res.json({ success: true, rules });
  } catch (err) {
    logger.error('Failed listing autorole rules', err, 'AUTOROLE_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed loading autorole rules.' });
  }
});

router.post('/guilds/:guildId/autorole', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeTargetType, normalizeDelaySeconds } = require('../../modules/autorole');
    const guildId = req.params.guildId;
    const body = req.body || {};
    const roleId = String(body.roleId || '').trim();
    if (!roleId) {
      return res.status(400).json({ success: false, error: 'Please select a Discord role.' });
    }
    const targetType = normalizeTargetType(body.targetType);
    const delaySeconds = normalizeDelaySeconds(body.delaySeconds);
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;

    const rule = await db.autoroles.create({
      guildId,
      roleId,
      targetType,
      delaySeconds,
      enabled
    });
    return res.status(201).json({ success: true, message: 'AutoRole rule created.', rule });
  } catch (err) {
    logger.error('Failed creating autorole rule', err, 'AUTOROLE_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed creating autorole rule.' });
  }
});

async function updateAutoRoleHandler(req, res) {
  try {
    const { normalizeTargetType, normalizeDelaySeconds } = require('../../modules/autorole');
    const guildId = req.params.guildId;
    const rule = await db.autoroles.get(req.params.ruleId);
    if (!rule || rule.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'AutoRole rule not found.' });
    }

    const body = req.body || {};
    const patch = {};
    if (body.roleId !== undefined) {
      const rId = String(body.roleId || '').trim();
      if (!rId) return res.status(400).json({ success: false, error: 'Role ID cannot be empty.' });
      patch.roleId = rId;
    }
    if (body.targetType !== undefined) patch.targetType = normalizeTargetType(body.targetType);
    if (body.delaySeconds !== undefined) patch.delaySeconds = normalizeDelaySeconds(body.delaySeconds);
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);

    const updated = await db.autoroles.update(rule.id, patch);
    return res.json({ success: true, message: 'AutoRole rule updated.', rule: updated });
  } catch (err) {
    logger.error('Failed updating autorole rule', err, 'AUTOROLE_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed updating autorole rule.' });
  }
}

router.put('/guilds/:guildId/autorole/:ruleId', requireAdminAuth, canManageGuild, updateAutoRoleHandler);
router.patch('/guilds/:guildId/autorole/:ruleId', requireAdminAuth, canManageGuild, updateAutoRoleHandler);

router.post('/guilds/:guildId/autorole/:ruleId/toggle', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const rule = await db.autoroles.get(req.params.ruleId);
    if (!rule || rule.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'AutoRole rule not found.' });
    }
    const nextEnabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !rule.enabled;
    const updated = await db.autoroles.update(rule.id, { enabled: nextEnabled });
    return res.json({ success: true, rule: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed toggling autorole rule.' });
  }
});

router.delete('/guilds/:guildId/autorole/:ruleId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const rule = await db.autoroles.get(req.params.ruleId);
    if (!rule || rule.guildId !== guildId) {
      return res.status(404).json({ success: false, error: 'AutoRole rule not found.' });
    }
    await db.autoroles.delete(rule.id);
    return res.json({ success: true, message: 'AutoRole rule deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting autorole rule.' });
  }
});

// ==========================================================
// 29. Giveaways API (Create, Edit w/ Live Sync, End, Reroll, Delete)
// ==========================================================
router.get('/guilds/:guildId/giveaways', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const list = await db.giveaways.list(req.params.guildId);
    return res.json({ success: true, giveaways: list });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading giveaways.' });
  }
});

router.post('/guilds/:guildId/giveaways', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { publishGiveaway } = require('../../modules/giveaways');
    const { parseDuration } = require('../../shared/utils/helpers');
    const guildId = req.params.guildId;
    const body = req.body || {};
    const prize = String(body.prize || '').trim();
    const channelId = String(body.channelId || '').trim();
    const winnersCount = Math.max(1, Math.min(20, parseInt(body.winnersCount, 10) || 1));
    const roleRequired = body.roleRequired ? String(body.roleRequired).trim() : null;
    const durationStr = String(body.duration || '').trim();
    const ms = durationStr ? parseDuration(durationStr) : (parseInt(body.durationMinutes, 10) || 60) * 60 * 1000;

    if (!prize || !channelId) {
      return res.status(400).json({ success: false, error: 'Prize and target Discord channel are required.' });
    }
    if (!ms || ms < 5000) {
      return res.status(400).json({ success: false, error: 'Provide a valid duration (e.g. 10m, 1h, 1d).' });
    }

    const client = getClientForGuild(guildId) || getInProcessClient();
    if (!client) {
      return res.status(503).json({ success: false, error: 'Bot is not connected to Discord yet.' });
    }

    const saved = await publishGiveaway(client, {
      guildId,
      channelId,
      prize,
      winnersCount,
      roleRequired,
      hostId: req.session?.user?.id && /^\d{17,20}$/.test(String(req.session.user.id)) ? req.session.user.id : client.user?.id,
      endsAt: Date.now() + ms,
      embedConfig: body.embedConfig || {}
    });

    return res.json({ success: true, message: 'Giveaway published to Discord.', giveaway: saved });
  } catch (err) {
    logger.error('Failed creating giveaway', err, 'GIVEAWAYS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed creating giveaway.' });
  }
});

async function updateGiveawayHandler(req, res) {
  try {
    const { syncGiveawayMessage } = require('../../modules/giveaways');
    const { parseDuration } = require('../../shared/utils/helpers');
    const guildId = req.params.guildId;
    const messageId = req.params.messageId;
    const existing = await db.giveaways.get(messageId);
    if (!existing || String(existing.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Giveaway not found for this server.' });
    }

    const body = req.body || {};
    const patch = {};
    if (body.prize !== undefined) patch.prize = String(body.prize || '').trim() || existing.prize;
    if (body.winnersCount !== undefined) patch.winnersCount = Math.max(1, Math.min(20, parseInt(body.winnersCount, 10) || 1));
    if (body.roleRequired !== undefined) patch.roleRequired = body.roleRequired ? String(body.roleRequired).trim() : null;
    if (body.channelId !== undefined && String(body.channelId).trim()) patch.channelId = String(body.channelId).trim();
    if (body.embedConfig && typeof body.embedConfig === 'object') patch.embedConfig = body.embedConfig;
    if (body.duration && String(body.duration).trim()) {
      const ms = parseDuration(String(body.duration).trim());
      if (ms && ms >= 5000) patch.endsAt = Date.now() + ms;
    }

    let updated = await db.giveaways.update(messageId, patch);
    let warning = null;
    let syncMode = null;

    const client = getClientForGuild(guildId) || getInProcessClient();
    if (client) {
      try {
        const syncRes = await syncGiveawayMessage(client, updated);
        if (syncRes.ok) {
          syncMode = syncRes.mode;
          if (syncRes.messageId && syncRes.messageId !== messageId) {
            await db.giveaways.delete(messageId);
            updated = await db.giveaways.create({ ...updated, id: syncRes.messageId, messageId: syncRes.messageId, channelId: syncRes.channelId });
          }
        } else {
          warning = syncRes.error;
        }
      } catch (syncErr) {
        warning = syncErr.message;
      }
    }

    return res.json({
      success: true,
      message: warning ? `Saved to DB (Discord sync warning: ${warning})` : `Giveaway updated (${syncMode === 'resent' ? 're-posted' : 'edited in place'}).`,
      warning,
      giveaway: updated
    });
  } catch (err) {
    logger.error('Failed updating giveaway', err, 'GIVEAWAYS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed updating giveaway.' });
  }
}

router.put('/guilds/:guildId/giveaways/:messageId', requireAdminAuth, canManageGuild, updateGiveawayHandler);
router.patch('/guilds/:guildId/giveaways/:messageId', requireAdminAuth, canManageGuild, updateGiveawayHandler);

router.post('/guilds/:guildId/giveaways/:messageId/end', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { endGiveaway } = require('../../modules/giveaways');
    const existing = await db.giveaways.get(req.params.messageId);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Giveaway not found.' });
    }
    const client = getClientForGuild(req.params.guildId) || getInProcessClient();
    const result = await endGiveaway(client, req.params.messageId);
    if (!result.ok) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true, message: 'Giveaway ended.', giveaway: result.giveaway, winners: result.winners || [] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed ending giveaway.' });
  }
});

router.post('/guilds/:guildId/giveaways/:messageId/reroll', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { rerollGiveaway } = require('../../modules/giveaways');
    const existing = await db.giveaways.get(req.params.messageId);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Giveaway not found.' });
    }
    const client = getClientForGuild(req.params.guildId) || getInProcessClient();
    const result = await rerollGiveaway(client, req.params.messageId, req.body?.winnersCount || null);
    if (!result.ok) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true, message: 'Giveaway rerolled.', giveaway: result.giveaway, winners: result.winners || [] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed rerolling giveaway.' });
  }
});

router.delete('/guilds/:guildId/giveaways/:messageId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const existing = await db.giveaways.get(req.params.messageId);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Giveaway not found.' });
    }
    const client = getClientForGuild(req.params.guildId) || getInProcessClient();
    if (client && existing.channelId) {
      const ch = client.channels.cache.get(String(existing.channelId)) || await client.channels.fetch(String(existing.channelId)).catch(() => null);
      if (ch && ch.isTextBased()) {
        const m = await ch.messages.fetch(String(req.params.messageId)).catch(() => null);
        if (m) await m.delete().catch(() => {});
      }
    }
    await db.giveaways.delete(req.params.messageId);
    return res.json({ success: true, message: 'Giveaway deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting giveaway.' });
  }
});

// ==========================================================
// 30. Moderation Suite API (Warnings CRUD, Quick Actions, Escalation)
// ==========================================================
router.get('/guilds/:guildId/moderation/warnings', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const userId = req.query.userId ? String(req.query.userId).trim() : null;
    const list = await db.infractions.list(req.params.guildId, userId || null);
    return res.json({ success: true, warnings: list });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading warnings.' });
  }
});

router.post('/guilds/:guildId/moderation/warn', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { dispatchLogEvent } = require('../../modules/eventLogger');
    const guildId = req.params.guildId;
    const userId = String(req.body?.userId || '').trim();
    const reason = String(req.body?.reason || '').trim() || 'No reason provided';
    if (!/^\d{17,20}$/.test(userId)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid Discord User ID (17-20 digits).' });
    }
    const entry = await db.infractions.add({
      guildId,
      userId,
      moderatorId: req.session?.user?.id || 'dashboard_admin',
      type: 'warn',
      reason
    });
    await db.auditLogs.log(guildId, 'MEMBER_WARN', `User ${userId} warned via dashboard: ${reason}`, { userId, reason });
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (guild) {
      await dispatchLogEvent({
        guild,
        eventKey: 'mod_warn',
        title: 'Member Warned (Dashboard)',
        fields: [
          { name: 'Target', value: `<@${userId}> (\`${userId}\`)`, inline: true },
          { name: 'Moderator', value: req.session?.username || 'Admin', inline: true },
          { name: 'Reason', value: reason, inline: false }
        ]
      }).catch(() => {});
    }
    return res.json({ success: true, message: 'Warning issued.', warning: entry });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed issuing warning.' });
  }
});

router.put('/guilds/:guildId/moderation/warnings/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const existing = await db.infractions.get(req.params.id);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Infraction not found.' });
    }
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, error: 'Reason cannot be empty.' });
    const updated = await db.infractions.update(existing.id, { reason });
    return res.json({ success: true, message: 'Warning updated.', warning: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating warning.' });
  }
});

router.delete('/guilds/:guildId/moderation/warnings/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const existing = await db.infractions.get(req.params.id);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Infraction not found.' });
    }
    await db.infractions.delete(existing.id);
    return res.json({ success: true, message: 'Infraction removed.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting infraction.' });
  }
});

router.delete('/guilds/:guildId/moderation/users/:userId/warnings', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    await db.infractions.clear(req.params.guildId, req.params.userId);
    return res.json({ success: true, message: 'All infractions cleared for user.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed clearing warnings.' });
  }
});

router.post('/guilds/:guildId/moderation/actions', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { parseDuration } = require('../../shared/utils/helpers');
    const { dispatchLogEvent } = require('../../modules/eventLogger');
    const guildId = req.params.guildId;
    const action = String(req.body?.action || '').toLowerCase();
    const userId = String(req.body?.userId || '').trim();
    const reason = String(req.body?.reason || '').trim() || 'Dashboard moderation action';
    const duration = String(req.body?.duration || '10m').trim();

    if (!['warn', 'timeout', 'kick', 'ban', 'unban'].includes(action)) {
      return res.status(400).json({ success: false, error: 'Unsupported moderation action.' });
    }
    if (!/^\d{17,20}$/.test(userId)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid Discord User ID.' });
    }

    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));

    if (action !== 'warn' && !guild) {
      return res.status(503).json({ success: false, error: 'Bot must be connected to Discord to execute this action.' });
    }

    if (action === 'timeout') {
      const ms = parseDuration(duration);
      if (!ms || ms < 1000 || ms > 28 * 24 * 60 * 60 * 1000) {
        return res.status(400).json({ success: false, error: 'Duration must be between 1s and 28d (e.g. 10m, 1h, 1d).' });
      }
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) return res.status(404).json({ success: false, error: 'Member not found in server.' });
      await member.timeout(ms, reason);
      await dispatchLogEvent({ guild, eventKey: 'member_timeout', title: 'Member Timed Out (Dashboard)', fields: [{ name: 'Target', value: `<@${userId}>`, inline: true }, { name: 'Duration', value: duration, inline: true }, { name: 'Reason', value: reason, inline: false }] }).catch(() => {});
    } else if (action === 'kick') {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) return res.status(404).json({ success: false, error: 'Member not found in server.' });
      await member.kick(reason);
      await dispatchLogEvent({ guild, eventKey: 'mod_kick', title: 'Member Kicked (Dashboard)', fields: [{ name: 'Target', value: `<@${userId}>`, inline: true }, { name: 'Reason', value: reason, inline: false }] }).catch(() => {});
    } else if (action === 'ban') {
      await guild.members.ban(userId, { reason });
      await dispatchLogEvent({ guild, eventKey: 'member_ban', title: 'Member Banned (Dashboard)', fields: [{ name: 'Target', value: `<@${userId}> (\`${userId}\`)`, inline: true }, { name: 'Reason', value: reason, inline: false }] }).catch(() => {});
    } else if (action === 'unban') {
      await guild.bans.remove(userId, reason);
      await dispatchLogEvent({ guild, eventKey: 'member_unban', title: 'User Unbanned (Dashboard)', fields: [{ name: 'User ID', value: `\`${userId}\``, inline: true }, { name: 'Reason', value: reason, inline: false }] }).catch(() => {});
    }

    const entry = await db.infractions.add({
      guildId,
      userId,
      moderatorId: req.session?.user?.id || 'dashboard_admin',
      type: action,
      duration: action === 'timeout' ? duration : undefined,
      reason
    });
    await db.auditLogs.log(guildId, `MOD_${action.toUpperCase()}`, `${action.toUpperCase()} executed on ${userId}: ${reason}`, { userId, reason });
    return res.json({ success: true, message: `${action.toUpperCase()} action executed.`, infraction: entry });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Moderation action failed.' });
  }
});

router.post('/guilds/:guildId/moderation/settings', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const current = await db.guilds.get(req.params.guildId);
    const body = req.body || {};
    const logging = {
      ...(current.logging || {}),
      splitChannels: {
        ...(current.logging?.splitChannels || {}),
        modLogs: body.modLogsChannelId !== undefined ? String(body.modLogsChannelId || '') : (current.logging?.splitChannels?.modLogs || '')
      }
    };
    const automod = { ...(current.automod || {}) };
    if (Array.isArray(body.escalation)) {
      automod.escalation = body.escalation
        .map(r => ({
          warns: Math.max(1, parseInt(r.warns, 10) || 1),
          action: ['timeout', 'kick', 'ban'].includes(r.action) ? r.action : 'timeout',
          duration: String(r.duration || '1h').trim()
        }))
        .sort((a, b) => a.warns - b.warns);
    }
    await db.guilds.update(req.params.guildId, { logging, automod });
    return res.json({ success: true, message: 'Moderation settings saved.', logging, automod });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving moderation settings.' });
  }
});

// ==========================================================
// 31. Live Server Stats API (CRUD + Edit + Manual Sync)
// ==========================================================
router.get('/guilds/:guildId/server-stats', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeCounters } = require('../../modules/serverStats');
    const settings = await db.guilds.get(req.params.guildId);
    return res.json({ success: true, counters: normalizeCounters(settings) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading server stats.' });
  }
});

router.post('/guilds/:guildId/server-stats', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { STAT_TYPES, normalizeCounters, computeGuildMetrics, formatCounterName, createLockedStatVoiceChannel, syncGuildStats } = require('../../modules/serverStats');
    const guildId = req.params.guildId;
    const body = req.body || {};
    const type = STAT_TYPES[body.type] ? body.type : 'total_members';
    const template = String(body.template || STAT_TYPES[type].defaultTemplate).trim().slice(0, 100);
    const enabled = body.enabled !== false && body.enabled !== 'false';
    let channelId = String(body.channelId || '').trim();
    const autoCreate = Boolean(body.autoCreate === true || body.autoCreate === 'true');

    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));

    if (autoCreate) {
      if (!guild) {
        return res.status(503).json({ success: false, error: 'Bot must be online in this server to auto-create a voice channel.' });
      }
      const metrics = await computeGuildMetrics(guild);
      const initialName = formatCounterName(template, metrics[type] ?? 0);
      const ch = await createLockedStatVoiceChannel(guild, initialName);
      channelId = ch.id;
    }

    if (!channelId) {
      return res.status(400).json({ success: false, error: 'Select a voice channel or enable auto-create.' });
    }

    const settings = await db.guilds.get(guildId);
    const counters = normalizeCounters(settings);
    const entry = {
      id: `stat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      type,
      channelId,
      template,
      enabled,
      lastName: '',
      lastSyncedAt: 0,
      lastRenamedAt: 0,
      lastError: ''
    };
    counters.push(entry);

    await db.guilds.update(guildId, {
      statChannels: { ...(settings.statChannels || {}), enabled: counters.some(c => c.enabled), counters }
    });

    if (guild && enabled && !autoCreate) {
      await syncGuildStats(guild).catch(() => {});
    }

    return res.json({ success: true, message: 'Server stat counter created.', counter: entry });
  } catch (err) {
    logger.error('Failed creating server stat counter', err, 'STATS_API');
    return res.status(500).json({ success: false, error: err.message || 'Failed creating counter.' });
  }
});

async function updateServerStatHandler(req, res) {
  try {
    const { STAT_TYPES, normalizeCounters, syncGuildStats } = require('../../modules/serverStats');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const counters = normalizeCounters(settings);
    const idx = counters.findIndex(c => c.id === req.params.id);
    if (idx < 0) return res.status(404).json({ success: false, error: 'Counter not found.' });

    const body = req.body || {};
    const cur = counters[idx];
    const nextType = body.type && STAT_TYPES[body.type] ? body.type : cur.type;
    counters[idx] = {
      ...cur,
      type: nextType,
      channelId: body.channelId !== undefined ? String(body.channelId || '').trim() : cur.channelId,
      template: body.template !== undefined ? (String(body.template || '').trim().slice(0, 100) || STAT_TYPES[nextType].defaultTemplate) : cur.template,
      enabled: body.enabled !== undefined ? Boolean(body.enabled === true || body.enabled === 'true') : cur.enabled
    };

    await db.guilds.update(guildId, {
      statChannels: { ...(settings.statChannels || {}), enabled: counters.some(c => c.enabled), counters }
    });

    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (guild && counters[idx].enabled) {
      await syncGuildStats(guild).catch(() => {});
    }

    return res.json({ success: true, message: 'Counter updated.', counter: counters[idx] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating counter.' });
  }
}

router.put('/guilds/:guildId/server-stats/:id', requireAdminAuth, canManageGuild, updateServerStatHandler);
router.patch('/guilds/:guildId/server-stats/:id', requireAdminAuth, canManageGuild, updateServerStatHandler);

router.delete('/guilds/:guildId/server-stats/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeCounters } = require('../../modules/serverStats');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const counters = normalizeCounters(settings);
    const target = counters.find(c => c.id === req.params.id);
    if (!target) return res.status(404).json({ success: false, error: 'Counter not found.' });

    const remaining = counters.filter(c => c.id !== req.params.id);
    await db.guilds.update(guildId, {
      statChannels: { ...(settings.statChannels || {}), enabled: remaining.some(c => c.enabled), counters: remaining }
    });

    if (req.query.deleteChannel === 'true' && target.channelId) {
      const client = getClientForGuild(guildId) || getInProcessClient();
      const guild = client?.guilds?.cache?.get(String(guildId));
      if (guild) {
        const ch = guild.channels.cache.get(String(target.channelId)) || await guild.channels.fetch(String(target.channelId)).catch(() => null);
        if (ch) await ch.delete('Removed server stat counter').catch(() => {});
      }
    }

    return res.json({ success: true, message: 'Counter removed.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting counter.' });
  }
});

router.post('/guilds/:guildId/server-stats/sync', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { syncGuildStats } = require('../../modules/serverStats');
    const guildId = req.params.guildId;
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) {
      return res.status(503).json({ success: false, error: 'Bot is not connected to this server yet.' });
    }
    const result = await syncGuildStats(guild);
    return res.json({
      success: true,
      message: `Sync complete: ${result.updated} updated, ${result.skipped} unchanged, ${result.rateLimited} rate-limit deferred.`,
      ...result
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed syncing counters.' });
  }
});

// ==========================================================
// 32. Join-to-Create / Temp Voice Hubs CRUD (Multi-Hub + Edit)
// ==========================================================
router.get('/guilds/:guildId/temp-voice', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeTempVoiceHubs } = require('../../bot/utils/tempVoiceManager');
    const settings = await db.guilds.get(req.params.guildId);
    return res.json({ success: true, hubs: normalizeTempVoiceHubs(settings) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading temp voice hubs.' });
  }
});

router.post('/guilds/:guildId/temp-voice', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeTempVoiceHubs } = require('../../bot/utils/tempVoiceManager');
    const guildId = req.params.guildId;
    const body = req.body || {};
    const hubChannelId = String(body.hubChannelId || '').trim();
    if (!hubChannelId) {
      return res.status(400).json({ success: false, error: 'Creator / Hub Voice Channel is required.' });
    }

    const settings = await db.guilds.get(guildId);
    const hubs = normalizeTempVoiceHubs(settings);
    const entry = {
      id: `hub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      hubChannelId,
      categoryChannelId: String(body.categoryChannelId || '').trim(),
      nameTemplate: String(body.nameTemplate || "{user}'s Channel").trim().slice(0, 100),
      userLimit: Math.max(0, Math.min(99, parseInt(body.userLimit, 10) || 0)),
      bitrate: Math.max(8, Math.min(384, parseInt(body.bitrate, 10) || 64)),
      autoDeleteEmpty: body.autoDeleteEmpty !== false && body.autoDeleteEmpty !== 'false',
      controlPanelEnabled: body.controlPanelEnabled !== false && body.controlPanelEnabled !== 'false',
      panelEmbed: (body.panelEmbed && typeof body.panelEmbed === 'object') ? body.panelEmbed : {},
      enabled: body.enabled !== false && body.enabled !== 'false',
      createdAt: Date.now()
    };
    hubs.push(entry);

    await db.guilds.update(guildId, {
      tempVoice: {
        ...(settings.tempVoice || {}),
        enabled: hubs.some(h => h.enabled),
        creatorChannelId: hubs[0]?.hubChannelId || '',
        categoryChannelId: hubs[0]?.categoryChannelId || '',
        hubs
      }
    });

    return res.json({ success: true, message: 'Join-to-Create hub created.', hub: entry });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed creating temp voice hub.' });
  }
});

async function updateTempVoiceHubHandler(req, res) {
  try {
    const { normalizeTempVoiceHubs } = require('../../bot/utils/tempVoiceManager');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const hubs = normalizeTempVoiceHubs(settings);
    const idx = hubs.findIndex(h => h.id === req.params.hubId);
    if (idx < 0) return res.status(404).json({ success: false, error: 'Temp voice hub not found.' });

    const body = req.body || {};
    const cur = hubs[idx];
    hubs[idx] = {
      ...cur,
      hubChannelId: body.hubChannelId !== undefined ? String(body.hubChannelId || '').trim() : cur.hubChannelId,
      categoryChannelId: body.categoryChannelId !== undefined ? String(body.categoryChannelId || '').trim() : cur.categoryChannelId,
      nameTemplate: body.nameTemplate !== undefined ? (String(body.nameTemplate || '').trim().slice(0, 100) || "{user}'s Channel") : cur.nameTemplate,
      userLimit: body.userLimit !== undefined ? Math.max(0, Math.min(99, parseInt(body.userLimit, 10) || 0)) : cur.userLimit,
      bitrate: body.bitrate !== undefined ? Math.max(8, Math.min(384, parseInt(body.bitrate, 10) || 64)) : cur.bitrate,
      autoDeleteEmpty: body.autoDeleteEmpty !== undefined ? Boolean(body.autoDeleteEmpty === true || body.autoDeleteEmpty === 'true') : cur.autoDeleteEmpty,
      controlPanelEnabled: body.controlPanelEnabled !== undefined ? Boolean(body.controlPanelEnabled === true || body.controlPanelEnabled === 'true') : cur.controlPanelEnabled,
      panelEmbed: (body.panelEmbed && typeof body.panelEmbed === 'object') ? body.panelEmbed : cur.panelEmbed,
      enabled: body.enabled !== undefined ? Boolean(body.enabled === true || body.enabled === 'true') : cur.enabled,
      updatedAt: Date.now()
    };

    await db.guilds.update(guildId, {
      tempVoice: {
        ...(settings.tempVoice || {}),
        enabled: hubs.some(h => h.enabled),
        creatorChannelId: hubs[0]?.hubChannelId || '',
        categoryChannelId: hubs[0]?.categoryChannelId || '',
        hubs
      }
    });

    return res.json({ success: true, message: 'Join-to-Create hub updated.', hub: hubs[idx] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating temp voice hub.' });
  }
}

router.put('/guilds/:guildId/temp-voice/:hubId', requireAdminAuth, canManageGuild, updateTempVoiceHubHandler);
router.patch('/guilds/:guildId/temp-voice/:hubId', requireAdminAuth, canManageGuild, updateTempVoiceHubHandler);

router.post('/guilds/:guildId/temp-voice/:hubId/toggle', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeTempVoiceHubs } = require('../../bot/utils/tempVoiceManager');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const hubs = normalizeTempVoiceHubs(settings);
    const idx = hubs.findIndex(h => h.id === req.params.hubId);
    if (idx < 0) return res.status(404).json({ success: false, error: 'Temp voice hub not found.' });

    hubs[idx].enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !hubs[idx].enabled;
    await db.guilds.update(guildId, {
      tempVoice: { ...(settings.tempVoice || {}), enabled: hubs.some(h => h.enabled), hubs }
    });
    return res.json({ success: true, hub: hubs[idx] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed toggling hub.' });
  }
});

router.delete('/guilds/:guildId/temp-voice/:hubId', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { normalizeTempVoiceHubs } = require('../../bot/utils/tempVoiceManager');
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const hubs = normalizeTempVoiceHubs(settings).filter(h => h.id !== req.params.hubId);
    await db.guilds.update(guildId, {
      tempVoice: {
        ...(settings.tempVoice || {}),
        enabled: hubs.some(h => h.enabled),
        creatorChannelId: hubs[0]?.hubChannelId || '',
        categoryChannelId: hubs[0]?.categoryChannelId || '',
        hubs
      }
    });
    return res.json({ success: true, message: 'Join-to-Create hub deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting hub.' });
  }
});

// ==========================================================
// 33. Starboard Config API
// ==========================================================
async function saveStarboardHandler(req, res) {
  try {
    const current = await db.guilds.get(req.params.guildId);
    const body = req.body || {};
    const starboard = {
      ...(current.starboard || {}),
      enabled: body.enabled !== undefined ? Boolean(body.enabled === true || body.enabled === 'true') : (current.starboard?.enabled !== false),
      channelId: body.channelId !== undefined ? String(body.channelId || '').trim() : (current.starboard?.channelId || ''),
      threshold: Math.max(1, Math.min(50, parseInt(body.threshold, 10) || 3)),
      emoji: String(body.emoji || '\u2B50').trim() || '\u2B50',
      color: /^#[0-9A-Fa-f]{6}$/.test(String(body.color || '')) ? String(body.color).toUpperCase() : (current.starboard?.color || '#F59E0B'),
      selfStar: Boolean(body.selfStar === true || body.selfStar === 'true')
    };
    await db.guilds.update(req.params.guildId, { starboard });
    return res.json({ success: true, message: 'Starboard settings saved.', starboard });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving starboard settings.' });
  }
}

router.post('/guilds/:guildId/starboard', requireAdminAuth, canManageGuild, saveStarboardHandler);
router.put('/guilds/:guildId/starboard', requireAdminAuth, canManageGuild, saveStarboardHandler);

// ==========================================================
// 34. Suggestions Config & Queue API
// ==========================================================
async function saveSuggestionsConfigHandler(req, res) {
  try {
    const current = await db.guilds.get(req.params.guildId);
    const body = req.body || {};
    const suggestions = {
      ...(current.suggestions || {}),
      enabled: body.enabled !== undefined ? Boolean(body.enabled === true || body.enabled === 'true') : (current.suggestions?.enabled !== false),
      channelId: body.channelId !== undefined ? String(body.channelId || '').trim() : (current.suggestions?.channelId || ''),
      color: /^#[0-9A-Fa-f]{6}$/.test(String(body.color || '')) ? String(body.color).toUpperCase() : (current.suggestions?.color || '#6366F1')
    };
    await db.guilds.update(req.params.guildId, { suggestions });
    return res.json({ success: true, message: 'Suggestions settings saved.', suggestions });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving suggestions settings.' });
  }
}

router.post('/guilds/:guildId/suggestions/config', requireAdminAuth, canManageGuild, saveSuggestionsConfigHandler);
router.put('/guilds/:guildId/suggestions/config', requireAdminAuth, canManageGuild, saveSuggestionsConfigHandler);

router.put('/guilds/:guildId/suggestions/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const sug = await db.suggestions.get(req.params.id);
    if (!sug || String(sug.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Suggestion not found.' });
    }
    const status = ['pending', 'approved', 'denied'].includes(req.body?.status) ? req.body.status : sug.status;
    const staffReason = req.body?.staffReason !== undefined ? String(req.body.staffReason || '').trim() : (sug.staffReason || '');
    const content = req.body?.content !== undefined ? String(req.body.content || '').trim() || sug.content : sug.content;
    const updated = await db.suggestions.update(sug.id, {
      status,
      staffReason,
      content,
      decidedBy: req.session?.username || 'Admin',
      updatedAt: Date.now()
    });

    // Best-effort live Discord message update via createRichEmbed()
    try {
      const client = getClientForGuild(req.params.guildId) || getInProcessClient();
      const ch = client && sug.channelId ? (client.channels.cache.get(String(sug.channelId)) || await client.channels.fetch(String(sug.channelId)).catch(() => null)) : null;
      const msg = ch && ch.isTextBased() && sug.messageId ? await ch.messages.fetch(String(sug.messageId)).catch(() => null) : null;
      if (msg) {
        const { createRichEmbed } = require('../../bot/utils/embedBuilder');
        const statusColor = status === 'approved' ? '#10B981' : (status === 'denied' ? '#EF4444' : '#6366F1');
        const embed = createRichEmbed({
          guild: ch.guild || null,
          client,
          color: statusColor,
          title: `Suggestion #${sug.id}`,
          description: content,
          fields: [
            { name: 'Upvotes', value: String((sug.upvotes || []).length), inline: true },
            { name: 'Downvotes', value: String((sug.downvotes || []).length), inline: true },
            { name: 'Status', value: status.toUpperCase(), inline: true },
            ...(staffReason ? [{ name: 'Staff Note', value: staffReason, inline: false }] : [])
          ],
          footer: `ID: ${sug.id}`
        });
        await msg.edit({ embeds: [embed], components: status === 'pending' ? msg.components : [] }).catch(() => {});
      }
    } catch {}

    return res.json({ success: true, message: 'Suggestion updated.', suggestion: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating suggestion.' });
  }
});

router.delete('/guilds/:guildId/suggestions/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const sug = await db.suggestions.get(req.params.id);
    if (!sug || String(sug.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Suggestion not found.' });
    }
    await db.suggestions.delete(sug.id);
    return res.json({ success: true, message: 'Suggestion deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting suggestion.' });
  }
});

// ==========================================================
// 35. Counting Channel Config API
// ==========================================================
async function saveCountingHandler(req, res) {
  try {
    const current = await db.guilds.get(req.params.guildId);
    const body = req.body || {};
    const counting = {
      ...(current.counting || {}),
      enabled: body.enabled !== undefined ? Boolean(body.enabled === true || body.enabled === 'true') : (current.counting?.enabled !== false),
      channelId: body.channelId !== undefined ? String(body.channelId || '').trim() : (current.counting?.channelId || ''),
      currentNumber: body.currentNumber !== undefined ? Math.max(0, parseInt(body.currentNumber, 10) || 0) : (current.counting?.currentNumber || 0),
      resetOnMistake: Boolean(body.resetOnMistake === true || body.resetOnMistake === 'true'),
      allowSameUser: Boolean(body.allowSameUser === true || body.allowSameUser === 'true')
    };
    await db.guilds.update(req.params.guildId, { counting });
    return res.json({ success: true, message: 'Counting settings saved.', counting });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving counting settings.' });
  }
}

router.post('/guilds/:guildId/counting', requireAdminAuth, canManageGuild, saveCountingHandler);
router.put('/guilds/:guildId/counting', requireAdminAuth, canManageGuild, saveCountingHandler);

router.post('/guilds/:guildId/counting/reset', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const current = await db.guilds.get(req.params.guildId);
    const counting = { ...(current.counting || {}), currentNumber: 0, lastUserId: '' };
    await db.guilds.update(req.params.guildId, { counting });
    return res.json({ success: true, message: 'Counter reset to 0.', counting });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed resetting counter.' });
  }
});

// ==========================================================
// 36. Economy Settings API
// ==========================================================
async function saveEconomyHandler(req, res) {
  try {
    const current = await db.guilds.get(req.params.guildId);
    const body = req.body || {};
    const dailyMin = Math.max(1, parseInt(body.dailyMin, 10) || 100);
    const dailyMax = Math.max(dailyMin, parseInt(body.dailyMax, 10) || 250);
    const workMin = Math.max(1, parseInt(body.workMin, 10) || 50);
    const workMax = Math.max(workMin, parseInt(body.workMax, 10) || 150);
    const economy = {
      ...(current.economy || {}),
      currencyName: String(body.currencyName || 'Coins').trim().slice(0, 32) || 'Coins',
      currencySymbol: String(body.currencySymbol || '$').trim().slice(0, 8) || '$',
      dailyMin,
      dailyMax,
      workMin,
      workMax,
      workCooldownMinutes: Math.max(1, Math.min(1440, parseInt(body.workCooldownMinutes, 10) || 30))
    };
    await db.guilds.update(req.params.guildId, { economy });
    return res.json({ success: true, message: 'Economy settings saved.', economy });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving economy settings.' });
  }
}

router.post('/guilds/:guildId/economy', requireAdminAuth, canManageGuild, saveEconomyHandler);
router.put('/guilds/:guildId/economy', requireAdminAuth, canManageGuild, saveEconomyHandler);

// ==========================================================
// 37. Saved Embeds Library API (Premium Only — saved_embeds)
// ==========================================================
async function requirePremiumForSavedEmbeds(req, res, next) {
  try {
    const active = await db.premiumStatus.isActive(req.params.guildId);
    if (!active) {
      return res.status(403).json({
        success: false,
        premiumRequired: true,
        upgradeUrl: '/premium',
        error: 'Saved Embeds Library is available exclusively in OmniBots Premium.'
      });
    }
    next();
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed checking edition status.' });
  }
}

function normalizeSavedEmbedPayload(body = {}) {
  const src = (body.embed && typeof body.embed === 'object') ? body.embed : body;
  let fields = [];
  if (Array.isArray(src.fields)) {
    fields = src.fields;
  } else if (typeof src.fieldsJson === 'string' && src.fieldsJson.trim()) {
    try { const parsed = JSON.parse(src.fieldsJson); if (Array.isArray(parsed)) fields = parsed; } catch {}
  }
  return {
    authorName: String(src.authorName || '').trim(),
    authorIconUrl: String(src.authorIconUrl || '').trim(),
    authorUrl: String(src.authorUrl || '').trim(),
    title: String(src.title || '').trim(),
    titleUrl: String(src.titleUrl || src.url || '').trim(),
    color: /^#[0-9A-Fa-f]{6}$/.test(String(src.color || '').trim()) ? String(src.color).trim().toUpperCase() : '#6366F1',
    description: String(src.description || '').trim(),
    thumbnailUrl: String(src.thumbnailUrl || '').trim(),
    imageUrl: String(src.imageUrl || src.bannerUrl || '').trim(),
    footerText: String(src.footerText || src.footer || '').trim(),
    footerIconUrl: String(src.footerIconUrl || '').trim(),
    timestamp: src.timestamp !== false && src.timestamp !== 'false',
    fields: fields.slice(0, 25).filter(f => f && (f.name || f.value)).map(f => ({
      name: String(f.name || '—').slice(0, 256),
      value: String(f.value || '—').slice(0, 1024),
      inline: Boolean(f.inline)
    }))
  };
}

router.get('/guilds/:guildId/embeds/saved', requireAdminAuth, canManageGuild, requirePremiumForSavedEmbeds, async (req, res) => {
  try {
    const items = await db.savedEmbeds.list(req.params.guildId);
    return res.json({ success: true, savedEmbeds: items });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading saved embeds.' });
  }
});

router.post('/guilds/:guildId/embeds/saved', requireAdminAuth, canManageGuild, requirePremiumForSavedEmbeds, async (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const embed = normalizeSavedEmbedPayload(body);
    if (!name) return res.status(400).json({ success: false, error: 'A template name is required.' });
    if (!embed.title && !embed.description) return res.status(400).json({ success: false, error: 'Embed title or description is required.' });

    const created = await db.savedEmbeds.create({
      guildId: req.params.guildId,
      name: name.slice(0, 120),
      embed,
      createdBy: req.session?.username || req.session?.user?.username || 'admin'
    });
    return res.json({ success: true, message: 'Embed saved to library.', savedEmbed: created });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving embed.' });
  }
});

router.put('/guilds/:guildId/embeds/saved/:id', requireAdminAuth, canManageGuild, requirePremiumForSavedEmbeds, async (req, res) => {
  try {
    const existing = await db.savedEmbeds.get(req.params.id);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Saved embed not found.' });
    }
    const body = req.body || {};
    const nextName = body.name !== undefined ? String(body.name || '').trim() : existing.name;
    if (!nextName) return res.status(400).json({ success: false, error: 'Template name cannot be empty.' });
    const nextEmbed = (body.embed || body.title !== undefined || body.description !== undefined)
      ? normalizeSavedEmbedPayload({ ...existing.embed, ...(body.embed || body) })
      : existing.embed;

    const updated = await db.savedEmbeds.update(existing.id, {
      name: nextName.slice(0, 120),
      embed: nextEmbed
    });
    return res.json({ success: true, message: 'Saved embed updated.', savedEmbed: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating saved embed.' });
  }
});

router.delete('/guilds/:guildId/embeds/saved/:id', requireAdminAuth, canManageGuild, requirePremiumForSavedEmbeds, async (req, res) => {
  try {
    const existing = await db.savedEmbeds.get(req.params.id);
    if (!existing || String(existing.guildId) !== String(req.params.guildId)) {
      return res.status(404).json({ success: false, error: 'Saved embed not found.' });
    }
    await db.savedEmbeds.delete(existing.id);
    return res.json({ success: true, message: 'Saved embed deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting saved embed.' });
  }
});

router.post('/guilds/:guildId/embeds/saved/:id/publish', requireAdminAuth, canManageGuild, requirePremiumForSavedEmbeds, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const saved = await db.savedEmbeds.get(req.params.id);
    if (!saved || String(saved.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Saved embed not found.' });
    }
    const channelId = String(req.body?.channelId || saved.lastChannelId || '').trim();
    if (!channelId) {
      return res.status(400).json({ success: false, error: 'Select a target Discord channel.' });
    }
    const editInPlace = req.body?.editInPlace !== false && req.body?.editInPlace !== 'false';
    const guildSettings = await db.guilds.get(guildId);
    const { createRichEmbed } = require('../../bot/utils/embedBuilder');

    const client = getClientForGuild(guildId) || getInProcessClient();
    if (!client) {
      return res.status(503).json({ success: false, error: 'Bot is not connected to Discord yet.' });
    }
    const ch = client.channels.cache.get(channelId) || await client.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased()) {
      return res.status(404).json({ success: false, error: 'Target channel not found or is not text-based.' });
    }

    const richEmbed = createRichEmbed({
      ...saved.embed,
      guild: ch.guild || null,
      client,
      guildSettings,
      isPremium: true
    });

    let sentMsg = null;
    let mode = 'sent';
    if (editInPlace && saved.lastMessageId && String(saved.lastChannelId) === channelId) {
      const existingMsg = await ch.messages.fetch(saved.lastMessageId).catch(() => null);
      if (existingMsg) {
        sentMsg = await existingMsg.edit({ embeds: [richEmbed] });
        mode = 'edited';
      }
    }
    if (!sentMsg) {
      sentMsg = await ch.send({ embeds: [richEmbed] });
      mode = 'sent';
    }

    const updated = await db.savedEmbeds.update(saved.id, {
      lastChannelId: channelId,
      lastMessageId: sentMsg.id
    });

    return res.json({
      success: true,
      mode,
      message: mode === 'edited' ? 'Published embed updated in place.' : 'Saved embed published to channel.',
      savedEmbed: updated
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed publishing saved embed.' });
  }
});

// ==========================================================
// 38. Tiered Security, Anti-Nuke, Anti-Raid, Quarantine, Panic & Snapshots API
// ==========================================================
async function requirePremiumForSecurity(req, res, next) {
  try {
    const active = await db.premiumStatus.isActive(req.params.guildId);
    if (!active) {
      return res.status(403).json({
        success: false,
        premiumRequired: true,
        upgradeUrl: '/premium',
        error: 'This Security Suite feature requires OmniBots Premium.'
      });
    }
    next();
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed checking edition status.' });
  }
}

router.get('/guilds/:guildId/security', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const settings = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const { getNormalizedSecurity } = require('../../bot/utils/punishmentEngine');
    const security = getNormalizedSecurity(settings);
    const quarantined = isPremium ? await db.quarantine.list(guildId).catch(() => []) : [];
    const snapshots = isPremium ? await db.snapshots.list(guildId).catch(() => []) : [];
    const events = await db.securityEvents.list(guildId, 50).catch(() => []);
    return res.json({ success: true, isPremium, security, quarantined, snapshots, events });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading security settings.' });
  }
});

router.post('/guilds/:guildId/security', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const current = await db.guilds.get(guildId);
    const isPremium = await db.premiumStatus.isActive(guildId);
    const {
      BASIC_PUNISHMENTS,
      ALL_PUNISHMENTS,
      DEFAULT_ANTINUKE_LIMITS,
      getNormalizedSecurity
    } = require('../../bot/utils/punishmentEngine');
    const norm = getNormalizedSecurity(current);
    const body = req.body || {};
    const toIdArr = (val) => {
      if (Array.isArray(val)) return val.map(v => String(v || '').trim()).filter(Boolean);
      if (typeof val === 'string') return val.split(/[,\s\n]+/).map(v => v.trim()).filter(Boolean);
      return [];
    };

    const allowedRaidBasic = ['alert_only', 'pause_invites', 'slowmode', 'kick'];
    const allowedRaidAll = [...allowedRaidBasic, 'ban', 'quarantine', 'panic'];
    const raidAction = String(body.antiRaid?.action ?? norm.antiRaid.action);
    const safeRaidAction = (isPremium ? allowedRaidAll : allowedRaidBasic).includes(raidAction)
      ? raidAction
      : norm.antiRaid.action;

    const nextSecurity = {
      ...(current.security || {}),
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : norm.enabled,
      alertChannelId: body.alertChannelId !== undefined ? String(body.alertChannelId || '').trim() : norm.alertChannelId,
      ownerDmAlerts: body.ownerDmAlerts !== undefined ? Boolean(body.ownerDmAlerts) : norm.ownerDmAlerts,
      whitelist: {
        users: body.whitelist?.users !== undefined ? toIdArr(body.whitelist.users) : norm.whitelist.users,
        roles: body.whitelist?.roles !== undefined ? toIdArr(body.whitelist.roles) : norm.whitelist.roles,
        byModule: isPremium && body.whitelist?.byModule
          ? {
              automod: {
                users: toIdArr(body.whitelist.byModule.automod?.users),
                roles: toIdArr(body.whitelist.byModule.automod?.roles)
              },
              antiRaid: {
                users: toIdArr(body.whitelist.byModule.antiRaid?.users),
                roles: toIdArr(body.whitelist.byModule.antiRaid?.roles)
              },
              antiNuke: {
                users: toIdArr(body.whitelist.byModule.antiNuke?.users),
                roles: toIdArr(body.whitelist.byModule.antiNuke?.roles)
              }
            }
          : norm.whitelist.byModule
      },
      antiRaid: {
        enabled: body.antiRaid?.enabled !== undefined ? Boolean(body.antiRaid.enabled) : norm.antiRaid.enabled,
        maxJoins: Math.max(2, parseInt(body.antiRaid?.maxJoins, 10) || norm.antiRaid.maxJoins),
        windowSeconds: Math.max(3, Math.min(120, parseInt(body.antiRaid?.windowSeconds, 10) || norm.antiRaid.windowSeconds)),
        action: safeRaidAction,
        duration: String(body.antiRaid?.duration || norm.antiRaid.duration || '15m').slice(0, 16),
        minAccountAgeDays: body.antiRaid?.minAccountAgeDays !== undefined
          ? Math.max(0, parseInt(body.antiRaid.minAccountAgeDays, 10) || 0)
          : norm.antiRaid.minAccountAgeDays,
        autoPauseInvites: isPremium && body.antiRaid?.autoPauseInvites !== undefined
          ? Boolean(body.antiRaid.autoPauseInvites)
          : norm.antiRaid.autoPauseInvites,
        slowmodeSeconds: Math.max(0, Math.min(21600, parseInt(body.antiRaid?.slowmodeSeconds, 10) || norm.antiRaid.slowmodeSeconds))
      }
    };

    if (isPremium) {
      if (body.extraOwners !== undefined) nextSecurity.extraOwners = toIdArr(body.extraOwners);
      if (body.antiNuke && typeof body.antiNuke === 'object') {
        const limits = {};
        for (const [k, def] of Object.entries(DEFAULT_ANTINUKE_LIMITS)) {
          const src = body.antiNuke.limits?.[k] || norm.antiNuke.limits[k];
          limits[k] = {
            max: Math.max(1, parseInt(src?.max, 10) || def.max),
            windowSeconds: Math.max(5, Math.min(300, parseInt(src?.windowSeconds, 10) || def.windowSeconds))
          };
        }
        nextSecurity.antiNuke = {
          enabled: Boolean(body.antiNuke.enabled),
          action: ALL_PUNISHMENTS.includes(body.antiNuke.action) ? body.antiNuke.action : 'quarantine',
          autoPanic: Boolean(body.antiNuke.autoPanic),
          limits
        };
      }
      if (body.quarantine && typeof body.quarantine === 'object') {
        nextSecurity.quarantine = {
          ...norm.quarantine,
          enabled: body.quarantine.enabled !== undefined ? Boolean(body.quarantine.enabled) : norm.quarantine.enabled,
          roleId: String(body.quarantine.roleId || norm.quarantine.roleId || '').trim(),
          notifyUser: body.quarantine.notifyUser !== undefined ? Boolean(body.quarantine.notifyUser) : norm.quarantine.notifyUser
        };
      }
      if (body.snapshots && typeof body.snapshots === 'object') {
        nextSecurity.snapshots = {
          autoBackupEnabled: Boolean(body.snapshots.autoBackupEnabled),
          maxSnapshots: Math.max(1, Math.min(20, parseInt(body.snapshots.maxSnapshots, 10) || 5))
        };
      }
    }

    // Customizable Punishments, Warn Escalation Ladder & Heat AutoMod
    const allowedPunishments = isPremium ? ALL_PUNISHMENTS : BASIC_PUNISHMENTS;
    const rulePunishments = { ...norm.rulePunishments };
    if (body.rulePunishments && typeof body.rulePunishments === 'object') {
      for (const [k, v] of Object.entries(body.rulePunishments)) {
        if (!rulePunishments[k] || !v) continue;
        const act = String(v.action || rulePunishments[k].action);
        if (allowedPunishments.includes(act)) {
          rulePunishments[k] = { action: act, duration: String(v.duration || rulePunishments[k].duration || '10m').slice(0, 16) };
        }
      }
    }

    let escalation = norm.escalation;
    if (Array.isArray(body.escalation)) {
      escalation = body.escalation
        .filter(r => r && Number(r.warns) >= 1)
        .map((r, i) => ({
          id: String(r.id || `esc_${Date.now()}_${i}`),
          warns: Math.max(1, parseInt(r.warns, 10) || 1),
          action: allowedPunishments.includes(String(r.action)) ? String(r.action) : 'timeout',
          duration: String(r.duration || '1h').slice(0, 16),
          reason: String(r.reason || `Reached ${r.warns} warnings`).slice(0, 200)
        }))
        .sort((a, b) => a.warns - b.warns);
    }

    const heat = isPremium && body.heat && typeof body.heat === 'object'
      ? {
          enabled: Boolean(body.heat.enabled),
          threshold: Math.max(3, parseInt(body.heat.threshold, 10) || 10),
          cooldownSeconds: Math.max(5, Math.min(300, parseInt(body.heat.cooldownSeconds, 10) || 30)),
          progressiveMultiplier: Math.max(1, Math.min(5, Number(body.heat.progressiveMultiplier) || 2)),
          baseTimeoutMinutes: Math.max(1, Math.min(1440, parseInt(body.heat.baseTimeoutMinutes, 10) || 10))
        }
      : norm.heat;

    const nextAutomod = {
      ...(current.automod || {}),
      rulePunishments,
      escalation,
      heat
    };

    const patch = { security: nextSecurity, automod: nextAutomod };
    if (isPremium && body.verification && typeof body.verification === 'object') {
      patch.verification = {
        ...(current.verification || {}),
        enabled: Boolean(body.verification.enabled),
        mode: body.verification.mode === 'captcha' ? 'captcha' : 'button',
        channelId: String(body.verification.channelId || '').trim(),
        verifiedRoleId: String(body.verification.verifiedRoleId || '').trim(),
        title: String(body.verification.title || 'Member Verification Gate').slice(0, 120),
        description: String(body.verification.description || 'Verify that you are human to unlock access.').slice(0, 1000)
      };
    }

    await db.guilds.update(guildId, patch);
    const updated = getNormalizedSecurity(await db.guilds.get(guildId));
    return res.json({ success: true, message: 'Security settings saved.', security: updated });
  } catch (err) {
    logger.error('Failed saving security settings', err, 'API');
    return res.status(500).json({ success: false, error: err.message || 'Failed saving security settings.' });
  }
});

router.post('/guilds/:guildId/security/lockdown', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) return res.status(503).json({ success: false, error: 'Bot is not connected to this server.' });
    const { startServerLockdown, endServerLockdown } = require('../../bot/utils/securityEngine');
    const action = req.body?.action === 'end' ? 'end' : 'start';
    const reason = String(req.body?.reason || `Dashboard lockdown ${action}`).slice(0, 200);
    if (action === 'start') {
      const result = await startServerLockdown(guild, { reason, moderatorId: req.session?.username || 'dashboard', pauseInvites: false, isPanic: false });
      return res.json({ success: true, message: `Server locked down (${result.lockedChannelIds.length} channels).`, result });
    }
    const result = await endServerLockdown(guild, { reason, moderatorId: req.session?.username || 'dashboard', isPanic: false });
    return res.json({ success: true, message: `Server unlocked (${result.unlockedCount} channels).`, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Lockdown action failed.' });
  }
});

router.post('/guilds/:guildId/security/panic', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) return res.status(503).json({ success: false, error: 'Bot is not connected to this server.' });
    const { startServerLockdown, endServerLockdown } = require('../../bot/utils/securityEngine');
    const action = req.body?.action === 'end' ? 'end' : 'start';
    const reason = String(req.body?.reason || `Dashboard Panic Mode ${action}`).slice(0, 200);
    if (action === 'start') {
      const result = await startServerLockdown(guild, { reason, moderatorId: req.session?.username || 'dashboard', pauseInvites: true, isPanic: true });
      return res.json({ success: true, message: `Panic Mode activated (${result.lockedChannelIds.length} channels locked & invites paused).`, result });
    }
    const result = await endServerLockdown(guild, { reason, moderatorId: req.session?.username || 'dashboard', isPanic: true });
    return res.json({ success: true, message: `Panic Mode ended (${result.unlockedCount} channels unlocked).`, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Panic Mode action failed.' });
  }
});

router.post('/guilds/:guildId/security/quarantine', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const userId = String(req.body?.userId || '').trim();
    const reason = String(req.body?.reason || 'Manual Quarantine').slice(0, 300);
    if (!userId) return res.status(400).json({ success: false, error: 'User ID is required.' });
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) return res.status(503).json({ success: false, error: 'Bot is not connected to this server.' });
    const member = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
    if (!member) return res.status(404).json({ success: false, error: 'Member not found in this server.' });
    const { quarantineMember } = require('../../bot/utils/punishmentEngine');
    const result = await quarantineMember(guild, member, { reason, moderatorId: req.session?.username || 'dashboard', source: 'dashboard' });
    return res.json({ success: true, message: `Quarantined ${member.user?.tag || userId} (${result.strippedCount} roles saved).`, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed quarantining member.' });
  }
});

router.post('/guilds/:guildId/security/quarantine/:id/restore', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const { guildId, id } = req.params;
    const rec = await db.quarantine.get(id);
    if (!rec || String(rec.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Quarantine record not found.' });
    }
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) return res.status(503).json({ success: false, error: 'Bot is not connected to this server.' });
    const { unquarantineMember } = require('../../bot/utils/punishmentEngine');
    const result = await unquarantineMember(guild, rec.userId, { moderatorId: req.session?.username || 'dashboard' });
    if (!result.ok) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true, message: `Restored ${result.restoredCount} saved role(s).`, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed restoring quarantined member.' });
  }
});

router.post('/guilds/:guildId/security/verification/publish', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const channelId = String(req.body?.channelId || '').trim();
    const verifiedRoleId = String(req.body?.verifiedRoleId || '').trim();
    const mode = req.body?.mode === 'captcha' ? 'captcha' : 'button';
    const title = String(req.body?.title || 'Member Verification Gate').slice(0, 120);
    const description = String(req.body?.description || 'Verify that you are human to unlock access to server channels.').slice(0, 1000);
    if (!channelId || !verifiedRoleId) return res.status(400).json({ success: false, error: 'Channel and Verified Role are required.' });

    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    const ch = guild?.channels?.cache?.get(channelId) || (guild ? await guild.channels.fetch(channelId).catch(() => null) : null);
    if (!ch || !ch.isTextBased()) return res.status(404).json({ success: false, error: 'Target channel not found.' });

    const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
    const { createRichEmbed } = require('../../bot/utils/embedBuilder');
    const embed = createRichEmbed({
      guild,
      title,
      description,
      color: '#10B981',
      fields: [{ name: 'Method', value: mode === 'captcha' ? 'Captcha Verification' : 'One-Click Button', inline: true }, { name: 'Role Granted', value: `<@&${verifiedRoleId}>`, inline: true }],
      module: 'Security'
    });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('verify_gate:verify').setLabel(mode === 'captcha' ? 'Verify with Captcha' : 'Verify Membership').setStyle(ButtonStyle.Success)
    );
    const msg = await ch.send({ embeds: [embed], components: [row] });
    const current = await db.guilds.get(guildId);
    await db.guilds.update(guildId, {
      verification: { ...(current.verification || {}), enabled: true, mode, channelId, verifiedRoleId, messageId: msg.id, title, description }
    });
    return res.json({ success: true, message: 'Verification panel published!', messageId: msg.id });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed publishing verification panel.' });
  }
});

router.post('/guilds/:guildId/security/snapshots', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) return res.status(503).json({ success: false, error: 'Bot is not connected to this server.' });
    const { createGuildSnapshot } = require('../../bot/utils/securityEngine');
    const snap = await createGuildSnapshot(guild, String(req.body?.name || '').trim(), req.session?.username || 'admin');
    return res.json({ success: true, message: `Snapshot "${snap.name}" created (${snap.roles.length} roles, ${snap.channels.length} channels).`, snapshot: snap });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed creating snapshot.' });
  }
});

router.post('/guilds/:guildId/security/snapshots/:id/restore', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const { guildId, id } = req.params;
    const snap = await db.snapshots.get(id);
    if (!snap || String(snap.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Snapshot not found.' });
    }
    const client = getClientForGuild(guildId) || getInProcessClient();
    const guild = client?.guilds?.cache?.get(String(guildId));
    if (!guild) return res.status(503).json({ success: false, error: 'Bot is not connected to this server.' });
    const { restoreGuildSnapshot } = require('../../bot/utils/securityEngine');
    const result = await restoreGuildSnapshot(guild, snap);
    return res.json({ success: true, message: `Restored ${result.rolesCreated} role(s), ${result.categoriesCreated} category(s), ${result.channelsCreated} channel(s).`, result });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed restoring snapshot.' });
  }
});

router.delete('/guilds/:guildId/security/snapshots/:id', requireAdminAuth, canManageGuild, requirePremiumForSecurity, async (req, res) => {
  try {
    const { guildId, id } = req.params;
    const snap = await db.snapshots.get(id);
    if (!snap || String(snap.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Snapshot not found.' });
    }
    await db.snapshots.delete(id);
    return res.json({ success: true, message: 'Snapshot deleted.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting snapshot.' });
  }
});

// ==========================================================
// 39. Server Rules Module API (Normal & Premium — SQLite / MySQL / PostgreSQL)
// ==========================================================
async function syncRulesEmbedToDiscord(guildId, { targetChannelId = '', forceResend = false } = {}) {
  const config = await db.rules.getConfig(guildId);
  const items = await db.rules.listItems(guildId, true);
  const channelId = String(targetChannelId || config.channelId || '').trim();
  if (!channelId) return { ok: false, error: 'Select a target text or announcement channel.' };

  const client = getClientForGuild(guildId) || getInProcessClient();
  const guild = client?.guilds?.cache?.get(String(guildId)) || null;
  if (!guild) return { ok: false, error: 'Bot is not connected to this server.' };

  const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
  if (!ch || !ch.isTextBased()) return { ok: false, error: 'Target channel not found or is not text-based.' };

  const guildSettings = await db.guilds.get(guildId);
  const isPremium = await db.premiumStatus.isActive(guildId);
  const { buildRulesEmbeds } = require('../../bot/utils/rulesBuilder');
  const embeds = buildRulesEmbeds({ config, items, guild, client, guildSettings, isPremium });

  let sentMsg = null;
  let mode = 'sent';
  if (!forceResend && config.messageId && String(config.channelId) === channelId) {
    const existing = await ch.messages.fetch(config.messageId).catch(() => null);
    if (existing) {
      sentMsg = await existing.edit({ embeds });
      mode = 'edited';
    }
  }
  if (!sentMsg) {
    sentMsg = await ch.send({ embeds });
    mode = 'sent';
  }

  const savedConfig = await db.rules.saveConfig(guildId, {
    channelId,
    messageId: sentMsg.id
  });
  return { ok: true, mode, embedCount: embeds.length, messageId: sentMsg.id, config: savedConfig };
}

router.get('/guilds/:guildId/rules', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const config = await db.rules.getConfig(guildId);
    const rules = await db.rules.listItems(guildId, true);
    return res.json({ success: true, config, rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed loading server rules.' });
  }
});

router.put('/guilds/:guildId/rules/config', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const config = await db.rules.saveConfig(guildId, req.body || {});
    let liveSync = null;
    if (req.body?.syncLive && config.channelId && config.messageId) {
      liveSync = await syncRulesEmbedToDiscord(guildId, { targetChannelId: config.channelId }).catch(() => null);
    }
    return res.json({ success: true, message: 'Rules embed settings saved.', config, liveSync });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed saving rules config.' });
  }
});

router.post('/guilds/:guildId/rules/items', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const title = String(req.body?.title || '').trim();
    const description = String(req.body?.description || '').trim();
    if (!title) return res.status(400).json({ success: false, error: 'Rule title is required.' });
    const rule = await db.rules.createItem({
      guildId,
      title,
      description,
      enabled: req.body?.enabled !== false
    });
    const rules = await db.rules.listItems(guildId, false);
    return res.json({ success: true, message: 'Rule added.', rule, rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed adding rule.' });
  }
});

router.put('/guilds/:guildId/rules/items/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, id } = req.params;
    const existing = await db.rules.getItem(id);
    if (!existing || String(existing.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Rule not found.' });
    }
    const rule = await db.rules.updateItem(id, {
      title: req.body?.title !== undefined ? req.body.title : undefined,
      description: req.body?.description !== undefined ? req.body.description : undefined,
      enabled: req.body?.enabled !== undefined ? req.body.enabled : undefined,
      position: req.body?.position !== undefined ? req.body.position : undefined
    });
    const rules = await db.rules.listItems(guildId, false);
    return res.json({ success: true, message: 'Rule updated.', rule, rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed updating rule.' });
  }
});

router.delete('/guilds/:guildId/rules/items/:id', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const { guildId, id } = req.params;
    const existing = await db.rules.getItem(id);
    if (!existing || String(existing.guildId) !== String(guildId)) {
      return res.status(404).json({ success: false, error: 'Rule not found.' });
    }
    await db.rules.deleteItem(id);
    const rules = await db.rules.listItems(guildId, false);
    return res.json({ success: true, message: 'Rule deleted.', rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed deleting rule.' });
  }
});

router.post('/guilds/:guildId/rules/reorder', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds : [];
    await db.rules.reorderItems(guildId, orderedIds);
    const rules = await db.rules.listItems(guildId, false);
    return res.json({ success: true, message: 'Rules reordered.', rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed reordering rules.' });
  }
});

router.post('/guilds/:guildId/rules/reset', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    const rules = await db.rules.resetToDefaults(guildId);
    const config = await db.rules.getConfig(guildId);
    return res.json({ success: true, message: 'Rules reset to 8 default guidelines.', config, rules });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed resetting rules.' });
  }
});

router.post('/guilds/:guildId/rules/publish', requireAdminAuth, canManageGuild, async (req, res) => {
  try {
    const guildId = req.params.guildId;
    if (req.body?.config && typeof req.body.config === 'object') {
      await db.rules.saveConfig(guildId, req.body.config);
    }
    const result = await syncRulesEmbedToDiscord(guildId, {
      targetChannelId: String(req.body?.channelId || '').trim(),
      forceResend: Boolean(req.body?.forceResend)
    });
    if (!result.ok) {
      return res.status(400).json({ success: false, error: result.error });
    }
    return res.json({
      success: true,
      mode: result.mode,
      embedCount: result.embedCount,
      messageId: result.messageId,
      config: result.config,
      message: result.mode === 'edited'
        ? `Live rules embed updated in place (${result.embedCount} embed${result.embedCount > 1 ? 's' : ''}).`
        : `Rules embed published to channel (${result.embedCount} embed${result.embedCount > 1 ? 's' : ''}).`
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Failed publishing rules embed.' });
  }
});

module.exports = router;
