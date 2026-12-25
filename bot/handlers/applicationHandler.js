/**
 * Advanced Staff & Community Applications Handler
 * Supports Modal (1-5 text questions) and Interactive DM Step-by-Step Interview (6+ questions or choice)
 * Staff Review Queue with Upvote/Downvote tally, Accept, Deny, and Private Interview Thread creation.
 */

const {
  ChannelType,
  PermissionsBitField,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
  AttachmentBuilder
} = require('discord.js');
const { createRichEmbed } = require('../utils/embedBuilder');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');
const { dispatchLogEvent } = require('../../modules/eventLogger');
const { generateDisplayCard } = require('../../modules/displayCard');

// In-memory active DM interviews: Map<userId, { form, currentQuestionIndex, answers: [], dmChannel, timeoutHandle }>
const activeInterviews = new Map();

// In-memory multi-step Discord Modal sessions: Map<`${guildId}:${userId}:${formId}`, { answers, updatedAt }>
const activeModalSteps = new Map();

/**
 * Check eligibility for an applicant
 */
async function checkApplicationEligibility(member, form) {
  const guild = member.guild;
  const user = member.user;

  // 1. Form open status
  if (!form.isOpen) {
    return { eligible: false, reason: 'Applications for this position are currently closed.' };
  }

  // 2. Minimum account age (days)
  if (form.minAccountAgeDays > 0) {
    const ageDays = (Date.now() - user.createdTimestamp) / (1000 * 60 * 60 * 24);
    if (ageDays < form.minAccountAgeDays) {
      return {
        eligible: false,
        reason: `Your Discord account must be at least **${form.minAccountAgeDays} days old** to apply (current: ${Math.floor(ageDays)} days).`
      };
    }
  }

  // 3. Minimum server days
  if (form.minServerDays > 0 && member.joinedTimestamp) {
    const serverDays = (Date.now() - member.joinedTimestamp) / (1000 * 60 * 60 * 24);
    if (serverDays < form.minServerDays) {
      return {
        eligible: false,
        reason: `You must be a member of this server for at least **${form.minServerDays} days** to apply (current: ${Math.floor(serverDays)} days).`
      };
    }
  }

  // 4. Blocked roles
  if (Array.isArray(form.blockedRoleIds) && form.blockedRoleIds.length > 0) {
    const hasBlocked = form.blockedRoleIds.some(r => member.roles.cache.has(r));
    if (hasBlocked) {
      return { eligible: false, reason: 'You possess a role that is ineligible to apply for this position.' };
    }
  }

  // 5. Required roles
  if (Array.isArray(form.requiredRoleIds) && form.requiredRoleIds.length > 0) {
    const hasRequired = form.requiredRoleIds.some(r => member.roles.cache.has(r));
    if (!hasRequired) {
      const roleNames = form.requiredRoleIds
        .map(id => guild.roles.cache.get(id)?.name || id)
        .join(', ');
      return { eligible: false, reason: `You must possess at least one of the following roles to apply: **${roleNames}**.` };
    }
  }

  // 6. Check existing submissions
  const submissions = await db.applicationSubmissions.list(guild.id, form.id);
  const userSubmissions = submissions.filter(s => s.applicantId === user.id);

  // Active pending or interviewing
  const activeSub = userSubmissions.find(s => s.status === 'pending' || s.status === 'interviewing');
  if (activeSub) {
    return {
      eligible: false,
      reason: `You already have an active application currently under review (Status: **${activeSub.status.toUpperCase()}**).`
    };
  }

  // Cooldown check on denied applications
  if (form.reapplyCooldownHours > 0) {
    const lastDenied = userSubmissions
      .filter(s => s.status === 'denied' && s.reviewedAt)
      .sort((a, b) => b.reviewedAt - a.reviewedAt)[0];

    if (lastDenied) {
      const hoursSince = (Date.now() - lastDenied.reviewedAt) / (1000 * 60 * 60);
      if (hoursSince < form.reapplyCooldownHours) {
        const remaining = (form.reapplyCooldownHours - hoursSince).toFixed(1);
        return {
          eligible: false,
          reason: `Your previous application was denied. You may re-apply in **${remaining} hours**.`
        };
      }
    }
  }

  return { eligible: true };
}

/**
 * Handle Start of Application (Button Click or /apply)
 * Dispatches according to form.submission_mode: 'dm' | 'discord_modal' | 'web'
 */
async function startApplication(interaction, formId) {
  const member = interaction.member;
  const guild = interaction.guild;

  const form = await db.applicationForms.get(formId);
  if (!form) {
    return interaction.reply({ content: 'Application form not found.', ephemeral: true });
  }

  // Eligibility check
  const check = await checkApplicationEligibility(member, form);
  if (!check.eligible) {
    return interaction.reply({ content: check.reason, ephemeral: true });
  }

  const questions = form.questions || [];
  if (questions.length === 0) {
    return interaction.reply({ content: 'This application form has no questions configured.', ephemeral: true });
  }

  const mode = form.submission_mode || 'discord_modal';

  // MODE 3: Custom Website Form (OmniBots Premium)
  if (mode === 'web') {
    const isPremium = await db.premiumStatus.isActive(guild.id);
    if (!isPremium) {
      return interaction.reply({
        content: 'This position uses a Custom Website Form, which requires a **Premium** upgrade. Ask a server administrator to enable it or switch this form to Discord Input / DMs.',
        ephemeral: true
      });
    }

    const baseUrl = String(
      process.env.BASE_URL ||
      process.env.DASHBOARD_URL ||
      process.env.PUBLIC_URL ||
      process.env.APP_URL ||
      ''
    ).trim().replace(/\/+$/, '');

    if (!baseUrl) {
      const embed = createRichEmbed({
        guild,
        client: interaction.client,
        title: form.web_theme_config?.headline || form.name,
        color: form.web_theme_config?.accentColor || '#6366F1',
        description: `Complete your application for **${form.name}** using our web portal.\n\nNo public dashboard \`BASE_URL\` is configured yet. Please ask a server administrator to set \`BASE_URL\` / \`DASHBOARD_URL\` or switch this form to Discord Input / DMs.`,
        footer: { text: `${guild.name} • Web Application` },
        module: 'Applications'
      });
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    const formUrl = `${baseUrl}/apply/${guild.id}/${form.id}`;

    const embed = createRichEmbed({
      guild,
      client: interaction.client,
      title: form.web_theme_config?.headline || form.name,
      color: form.web_theme_config?.accentColor || '#6366F1',
      description: `Complete your application for **${form.name}** using our branded web portal.\n\n` +
        'Sign in with Discord on the page to verify your identity automatically.',
      footer: { text: `${guild.name} • Web Application` },
      module: 'Applications'
    });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel(form.web_theme_config?.submitText ? 'Open Web Application' : 'Open Website Form')
        .setStyle(ButtonStyle.Link)
        .setURL(formUrl)
    );

    return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
  }

  // MODE 1: Interactive DM Interview (Free Core)
  if (mode === 'dm') {
    return startDmInterview(interaction, form);
  }

  // MODE 2: Discord Input Modal (Free Core — native ModalBuilder with multi-step continuation for >5 questions)
  return showModalStep(interaction, form, 0);
}

/**
 * Show a 5-question page of native Discord ModalBuilder inputs
 */
async function showModalStep(interaction, form, stepIndex = 0) {
  const questions = form.questions || [];
  const start = stepIndex * 5;
  const slice = questions.slice(start, start + 5);
  if (slice.length === 0) {
    return interaction.reply({ content: 'No questions available for this step.', ephemeral: true });
  }

  const totalSteps = Math.ceil(questions.length / 5);
  const titleSuffix = totalSteps > 1 ? ` (${stepIndex + 1}/${totalSteps})` : '';
  const modal = new ModalBuilder()
    .setCustomId(`app_modal_step:${form.id}:${stepIndex}`)
    .setTitle(`${String(form.name || 'Application').substring(0, 36)}${titleSuffix}`);

  for (let i = 0; i < slice.length; i++) {
    const q = slice[i];
    const isChoice = q.type === 'choice' && Array.isArray(q.options) && q.options.length > 0;
    const placeholder = isChoice
      ? `Options: ${q.options.join(', ')}`.substring(0, 100)
      : 'Enter your answer here...';

    const textInput = new TextInputBuilder()
      .setCustomId(`q_${start + i}`)
      .setLabel((q.prompt || `Question ${start + i + 1}`).substring(0, 45))
      .setStyle(q.type === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setPlaceholder(placeholder)
      .setRequired(q.required !== false);

    modal.addComponents(new ActionRowBuilder().addComponents(textInput));
  }

  return interaction.showModal(modal);
}

/**
 * Handle Application Modal Submission (single-step or multi-step continuation)
 */
async function handleApplicationModalSubmit(interaction) {
  const parts = interaction.customId.split(':');
  const formId = parts[1];
  const stepIndex = parts[0] === 'app_modal_step' ? (parseInt(parts[2], 10) || 0) : 0;

  const form = await db.applicationForms.get(formId);
  if (!form) {
    return interaction.reply({ content: 'Application form not found.', ephemeral: true });
  }

  const questions = form.questions || [];
  const start = stepIndex * 5;
  const end = Math.min(questions.length, start + 5);
  const stepAnswers = [];

  for (let i = start; i < end; i++) {
    const answer = interaction.fields.getTextInputValue(`q_${i}`) || '';
    stepAnswers.push({
      prompt: questions[i].prompt || `Question ${i + 1}`,
      answer
    });
  }

  const sessionKey = `${interaction.guild.id}:${interaction.user.id}:${form.id}`;
  const existingState = stepIndex > 0 ? (activeModalSteps.get(sessionKey) || { answers: [] }) : { answers: [] };
  const mergedAnswers = [...existingState.answers, ...stepAnswers];

  // If more questions remain, prompt user with "Continue to Next Step" button
  if (end < questions.length) {
    const nextStep = stepIndex + 1;
    const totalSteps = Math.ceil(questions.length / 5);
    activeModalSteps.set(sessionKey, { answers: mergedAnswers, updatedAt: Date.now() });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`app_modal_next:${form.id}:${nextStep}`)
        .setLabel(`Continue to Step ${nextStep + 1} of ${totalSteps}`)
        .setStyle(ButtonStyle.Primary)
    );

    return interaction.reply({
      content: `Step ${stepIndex + 1} of ${totalSteps} saved (${mergedAnswers.length}/${questions.length} questions answered). Click below to continue:`,
      components: [row],
      ephemeral: true
    });
  }

  // Final step completed -> persist submission and notify review channel
  activeModalSteps.delete(sessionKey);
  await interaction.deferReply({ ephemeral: true });

  await submitApplication(interaction.guild, interaction.member, form, mergedAnswers, 'discord_modal');
  return interaction.editReply({
    content: `Your application for **${form.name}** has been submitted successfully. Staff will review it shortly.`
  });
}

/**
 * Open Next Multi-Step Modal Page when button clicked
 */
async function handleModalContinuationButton(interaction) {
  const [, formId, stepStr] = interaction.customId.split(':');
  const stepIndex = parseInt(stepStr, 10) || 1;
  const form = await db.applicationForms.get(formId);
  if (!form) {
    return interaction.reply({ content: 'Application form not found.', ephemeral: true });
  }
  return showModalStep(interaction, form, stepIndex);
}

/**
 * Interactive DM Interview Starter
 */
async function startDmInterview(interaction, form) {
  const user = interaction.user;
  const member = interaction.member;

  let dmChannel;
  try {
    dmChannel = await user.createDM();
    await dmChannel.send({
      embeds: [
        createRichEmbed({ title: `📋 Application: ${form.name}`, color: '#5865F2', description: `Welcome ${user}!\nYou are now beginning your application for **${form.name}** in **${interaction.guild.name}**.\n\nPlease answer each question carefully. You have 5 minutes per question.\nClick **Cancel Application** at any time to abort.`, footer: { text: `Total Questions: ${form.questions.length}` }, module: "Applications" })
      ]
    });
  } catch (err) {
    const isClosedDms = err?.code === 50007 || String(err?.message || '').includes('50007');
    return interaction.reply({
      content: isClosedDms
        ? 'Could not send you a Direct Message (Discord error `50007`: closed DMs). Please enable Direct Messages from server members in Privacy Settings, then try again.'
        : `Could not start DM interview: ${err.message || 'Direct Messages unavailable.'}`,
      ephemeral: true
    });
  }

  await interaction.reply({
    content: '📬 I have sent you a Direct Message to complete your application step-by-step!',
    ephemeral: true
  });

  // Register active interview session
  const session = {
    guildId: interaction.guild.id,
    form,
    member,
    user,
    currentQuestionIndex: 0,
    answers: [],
    dmChannel,
    timeoutHandle: null
  };

  activeInterviews.set(user.id, session);
  return sendNextInterviewQuestion(session);
}

/**
 * Send the next question in the DM interview
 */
async function sendNextInterviewQuestion(session) {
  const { form, currentQuestionIndex, dmChannel, user } = session;

  if (currentQuestionIndex >= form.questions.length) {
    // Completed all questions!
    activeInterviews.delete(user.id);
    clearTimeout(session.timeoutHandle);

    const guild = session.member.guild;
    await submitApplication(guild, session.member, form, session.answers);

    return dmChannel.send({
      embeds: [
        createRichEmbed({ title: '🎉 Application Submitted!', color: '#57F287', description: `Thank you for completing the application for **${form.name}**!\nOur staff team has received your submission and will review it soon.`, module: "Applications" })
      ]
    });
  }

  const q = form.questions[currentQuestionIndex];
  const qNum = currentQuestionIndex + 1;
  const total = form.questions.length;

  const embed = createRichEmbed({ title: `Question ${qNum} of ${total}`, description: `**${q.prompt}**`, color: '#38BDF8', footer: { text: q.type === 'choice' ? 'Select an option below' : 'Type your answer in this DM chat' }, module: "Applications" });

  const components = [];

  if (q.type === 'choice' && Array.isArray(q.options) && q.options.length > 0) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`app_dm_choice:${currentQuestionIndex}`)
      .setPlaceholder('Choose an option...')
      .addOptions(
        q.options.slice(0, 25).map(opt => ({
          label: String(opt).substring(0, 100),
          value: String(opt).substring(0, 100)
        }))
      );
    components.push(new ActionRowBuilder().addComponents(select));
  }

  const cancelBtn = new ButtonBuilder()
    .setCustomId('app_dm_cancel')
    .setLabel('Cancel Application')
    .setStyle(ButtonStyle.Danger);
  components.push(new ActionRowBuilder().addComponents(cancelBtn));

  await dmChannel.send({ embeds: [embed], components });

  // 5 minute timeout per question
  clearTimeout(session.timeoutHandle);
  session.timeoutHandle = setTimeout(async () => {
    activeInterviews.delete(user.id);
    await dmChannel.send({ content: '⏱️ Application timed out due to inactivity. You may restart whenever you are ready.' }).catch(() => {});
  }, 5 * 60 * 1000);
}

/**
 * Handle incoming DM text messages for active interviews
 */
async function handleDmInterviewMessage(message) {
  if (message.author.bot || !activeInterviews.has(message.author.id)) return false;

  const session = activeInterviews.get(message.author.id);
  const q = session.form.questions[session.currentQuestionIndex];

  // If currently waiting for a choice menu selection, ignore raw text
  if (q.type === 'choice') return false;

  const answer = message.content.trim();
  if (!answer) return false;

  session.answers.push({
    prompt: q.prompt,
    answer
  });

  session.currentQuestionIndex++;
  await sendNextInterviewQuestion(session);
  return true;
}

/**
 * Handle DM Interaction Components (Choice select or Cancel)
 */
async function handleDmInterviewInteraction(interaction) {
  if (!activeInterviews.has(interaction.user.id)) {
    return interaction.reply({ content: '❌ No active interview session found.', ephemeral: true });
  }

  const session = activeInterviews.get(interaction.user.id);

  if (interaction.customId === 'app_dm_cancel') {
    clearTimeout(session.timeoutHandle);
    activeInterviews.delete(interaction.user.id);
    return interaction.update({
      content: '❌ Application cancelled. No responses were submitted.',
      embeds: [],
      components: []
    });
  }

  if (interaction.customId.startsWith('app_dm_choice:')) {
    const selected = interaction.values[0];
    const q = session.form.questions[session.currentQuestionIndex];

    session.answers.push({
      prompt: q.prompt,
      answer: selected
    });

    await interaction.update({
      content: `✅ Selected: **${selected}**`,
      components: []
    });

    session.currentQuestionIndex++;
    return sendNextInterviewQuestion(session);
  }
}

/**
 * Submit Completed Application to Database & Staff Review Channel (Discord or Public Web Form)
 */
async function submitApplication(guild, member, form, answers, source = 'discord') {
  const submissionId = `sub_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`;
  const user = member.user || member;
  const botId = guild?.client?.botId || form.botId || 'primary';

  const avatarUrl = typeof user.displayAvatarURL === 'function'
    ? user.displayAvatarURL({ extension: 'png', size: 128 })
    : (user.avatarUrl || 'https://cdn.discordapp.com/embed/avatars/0.png');
  const tagText = user.tag || user.username || 'Applicant';

  const submission = await db.applicationSubmissions.create({
    submissionId,
    botId,
    guildId: guild.id,
    formId: form.id,
    applicantId: user.id,
    applicantTag: tagText,
    applicantAvatar: avatarUrl,
    answersJson: answers,
    source,
    status: 'pending',
    upvotes: [],
    downvotes: [],
    createdAt: Date.now()
  });

  // Post in Staff Review Channel (supports Output Modes: embed | plain_text | display_card + Ping Role + Bottom Image)
  if (form.reviewChannelId) {
    const accountCreated = user.createdTimestamp ? Math.floor(user.createdTimestamp / 1000) : null;
    const joinedServer = member.joinedTimestamp ? Math.floor(member.joinedTimestamp / 1000) : null;
    const sourceLabel = source === 'web' ? 'Custom Website Form' : (source === 'dm' ? 'Discord DM' : 'Discord Modal');
    const outputMode = ['embed', 'plain_text', 'display_card'].includes(form.outputMode) ? form.outputMode : 'embed';
    const subEmbedCfg = form.submissionEmbed || {};
    const accentColor = subEmbedCfg.color || form.panelEmbed?.color || form.web_theme_config?.accentColor || '#6366F1';
    const bottomImg = subEmbedCfg.imageUrl || form.panelEmbed?.imageUrl || form.panelEmbed?.bannerUrl || '';
    const pingRoleId = String(form.pingRoleId || '').trim();
    const pingPrefix = pingRoleId === 'everyone'
      ? '@everyone '
      : (pingRoleId === 'here' ? '@here ' : (/^\d{5,30}$/.test(pingRoleId) ? `<@&${pingRoleId}> ` : ''));

    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`app_vote:${submissionId}:up`).setLabel('Upvote (0)').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`app_vote:${submissionId}:down`).setLabel('Downvote (0)').setStyle(ButtonStyle.Danger)
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`app_accept_prompt:${submissionId}`).setLabel('Approve').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`app_deny_prompt:${submissionId}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`app_interview:${submissionId}`).setLabel('Interview').setStyle(ButtonStyle.Primary)
    );

    const payload = { components: [row1, row2] };
    if (outputMode === 'plain_text') {
      const answerBlock = answers.map((a, idx) => `**${idx + 1}. ${a.prompt}**\n> ${String(a.answer || 'No answer').slice(0, 400)}`).join('\n');
      payload.content = `${pingPrefix}**New Application: ${form.name}**\nApplicant: <@${user.id}> (\`${tagText}\`) | Via: ${sourceLabel}\n\n${answerBlock}\n\nSubmission ID: \`${submissionId}\``;
    } else if (outputMode === 'display_card') {
      const card = await generateDisplayCard({
        title: `New Application: ${form.name}`,
        description: `${tagText} submitted via ${sourceLabel}. ${answers.length} question(s) answered.`,
        serverName: guild.name || 'Discord Server',
        serverIconUrl: typeof guild.iconURL === 'function' ? (guild.iconURL({ extension: 'png', size: 256 }) || '') : '',
        avatarUrl,
        statusLabel: 'PENDING',
        footerText: `Submission ID: ${submissionId}`,
        accentColor
      });
      payload.content = `${pingPrefix}New **${form.name}** submission from <@${user.id}>`.trim();
      payload.files = [new AttachmentBuilder(card.buffer, { name: card.filename })];
    } else {
      const reviewEmbed = createRichEmbed({ title: (subEmbedCfg.title || `New Application: ${form.name}`).replace(/\{position\}/g, form.name).slice(0, 256), color: accentColor, thumbnail: avatarUrl, description: `**Applicant:** <@${user.id}> (\`${tagText}\`)\n` +
          `**User ID:** \`${user.id}\`\n` +
          (accountCreated ? `**Account Created:** <t:${accountCreated}:R>\n` : '') +
          (joinedServer ? `**Joined Server:** <t:${joinedServer}:R>\n` : '') +
          `**Submission Channel:** ${sourceLabel}\n` +
          `**Category:** ${(form.category === 'custom') ? 'Custom Application' : 'Staff Application'}\n` +
          `**Position:** ${form.name}`, footer: { text: subEmbedCfg.footerText || `Submission ID: ${submissionId}` }, fields: [answers.map((a, idx) => ({
            name: `${idx + 1}. ${a.prompt}`,
            value: a.answer ? `> ${String(a.answer).substring(0, 1000)}` : '*(No answer)*',
            inline: false
          })), { name: 'Status', value: '**Pending Review**', inline: true },
          { name: 'Tally', value: '0 Upvotes | 0 Downvotes', inline: true }], module: "Applications" });
      if (bottomImg && /^https?:\/\//i.test(bottomImg)) {
        reviewEmbed.setImage(bottomImg);
      }
      if (pingPrefix) payload.content = pingPrefix.trim();
      payload.embeds = [reviewEmbed];
    }

    const reviewChan = guild.channels?.cache?.get(form.reviewChannelId) ||
      (typeof guild.channels?.fetch === 'function' ? await guild.channels.fetch(form.reviewChannelId).catch(() => null) : null);
    if (reviewChan && reviewChan.isTextBased()) {
      const reviewMsg = await reviewChan.send(payload).catch(() => null);
      if (reviewMsg) await db.applicationSubmissions.update(submissionId, { reviewMessageId: reviewMsg.id });
    } else if (guild.restClient) {
      const { Routes } = require('discord.js');
      const restBody = {
        ...(payload.content ? { content: payload.content } : {}),
        ...(payload.embeds ? { embeds: payload.embeds.map(e => e.toJSON()) } : {}),
        components: [row1.toJSON(), row2.toJSON()]
      };
      const rawMsg = await guild.restClient.post(Routes.channelMessages(form.reviewChannelId), { body: restBody }).catch(() => null);
      if (rawMsg?.id) await db.applicationSubmissions.update(submissionId, { reviewMessageId: rawMsg.id });
    }
  }

  await dispatchLogEvent({
    guild,
    eventKey: 'form_application_event',
    title: `Application Submitted: ${form.name}`,
    description: `<@${user.id}> (\`${tagText}\`) submitted an application for **${form.name}** via **${source}**.`,
    footer: `Submission ID: ${submissionId}`,
    member: member?.roles ? member : null,
    auditSummary: `Application submitted: ${form.name} by ${tagText}`,
    auditMeta: { formId: form.id, submissionId, userId: user.id, source }
  }).catch(() => {});

  return submission;
}

/**
 * Helper for Public Website Form Submissions (runs cleanly from Express route even in split worker mode)
 */
async function submitWebApplication({ guildId, form, discordUser, answers, client = null, restClient = null }) {
  const liveGuild = client?.guilds?.cache?.get(guildId) || null;
  let memberObj = null;
  if (liveGuild) {
    memberObj = await liveGuild.members.fetch(discordUser.id).catch(() => null);
  }

  const avatarUrl = discordUser.avatar
    ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png?size=128`
    : 'https://cdn.discordapp.com/embed/avatars/0.png';

  const syntheticGuild = liveGuild || {
    id: guildId,
    name: 'Discord Server',
    client: { botId: form.botId || 'primary' },
    restClient
  };

  const syntheticMember = memberObj || {
    id: discordUser.id,
    joinedTimestamp: null,
    user: {
      id: discordUser.id,
      username: discordUser.username,
      tag: discordUser.global_name || discordUser.username,
      avatarUrl,
      createdTimestamp: null
    }
  };

  return submitApplication(syntheticGuild, syntheticMember, form, answers, 'web');
}

/**
 * Handle Staff Review Queue Action Buttons
 */
async function handleStaffReviewAction(interaction) {
  const parts = interaction.customId.split(':');
  const action = parts[0];
  const submissionId = parts[1];
  const guild = interaction.guild;
  const reviewer = interaction.user;

  const submission = await db.applicationSubmissions.get(submissionId);
  if (!submission) {
    return interaction.reply({ content: 'Application submission not found.', ephemeral: true });
  }

  // Enforce staff review eligibility (Base Staff Role, Hierarchy Roles, or ManageRoles/Admin)
  const { hasStaffEligibility } = require('../utils/staffManager');
  const staffCfg = await db.staffConfig.get(guild.id).catch(() => null);
  const hierList = await db.staffHierarchy.list(guild.id).catch(() => []);
  if (!hasStaffEligibility(interaction.member, staffCfg, hierList)) {
    return interaction.reply({
      content: 'Only configured Staff members (holding the Base Staff Role, a Staff Hierarchy role, or Manage Roles/Administrator) can review applications.',
      ephemeral: true
    });
  }

  const form = await db.applicationForms.get(submission.formId);

  // 1. UPVOTE / DOWNVOTE
  if (action === 'app_vote') {
    const voteType = parts[2];
    const upvotes = submission.upvotes || [];
    const downvotes = submission.downvotes || [];

    if (voteType === 'up') {
      const upIndex = upvotes.indexOf(reviewer.id);
      if (upIndex >= 0) {
        upvotes.splice(upIndex, 1); // remove upvote
      } else {
        upvotes.push(reviewer.id);
        const downIndex = downvotes.indexOf(reviewer.id);
        if (downIndex >= 0) downvotes.splice(downIndex, 1);
      }
    } else {
      const downIndex = downvotes.indexOf(reviewer.id);
      if (downIndex >= 0) {
        downvotes.splice(downIndex, 1); // remove downvote
      } else {
        downvotes.push(reviewer.id);
        const upIndex = upvotes.indexOf(reviewer.id);
        if (upIndex >= 0) upvotes.splice(upIndex, 1);
      }
    }

    await db.applicationSubmissions.update(submissionId, { upvotes, downvotes });

    // Update message buttons and tally field
    const msg = interaction.message;
    if (msg && msg.embeds.length > 0) {
      const oldEmbed = msg.embeds[0];
      const fields = oldEmbed.fields.map(f => {
        if (f.name.includes('Tally') || f.name.includes('Votes')) {
          return { name: 'Tally', value: `${upvotes.length} Upvotes | ${downvotes.length} Downvotes`, inline: true };
        }
        return f;
      });

      const updatedEmbed = EmbedBuilder.from(oldEmbed).setFields(fields);
      const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`app_vote:${submissionId}:up`).setLabel(`Upvote (${upvotes.length})`).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`app_vote:${submissionId}:down`).setLabel(`Downvote (${downvotes.length})`).setStyle(ButtonStyle.Danger)
      );

      await interaction.update({ embeds: [updatedEmbed], components: [row1, msg.components[1]] });
    } else {
      await interaction.reply({ content: '✅ Vote recorded.', ephemeral: true });
    }
    return;
  }

  // 2. ACCEPT PROMPT MODAL
  if (action === 'app_accept_prompt') {
    const modal = new ModalBuilder()
      .setCustomId(`app_accept_modal:${submissionId}`)
      .setTitle('Accept Staff Application')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('note')
            .setLabel('Acceptance Note (sent to applicant)')
            .setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Welcome to the staff team! Next steps...')
            .setRequired(false)
        )
      );
    return interaction.showModal(modal);
  }

  // 3. DENY PROMPT MODAL
  if (action === 'app_deny_prompt') {
    const modal = new ModalBuilder()
      .setCustomId(`app_deny_modal:${submissionId}`)
      .setTitle('Deny Staff Application')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('reason')
            .setLabel('Reason for Rejection')
            .setStyle(TextInputStyle.Paragraph)
            .setPlaceholder('Unfortunately we cannot proceed at this time because...')
            .setRequired(false)
        )
      );
    return interaction.showModal(modal);
  }

  // 4. CREATE INTERVIEW THREAD
  if (action === 'app_interview') {
    if (submission.interviewThreadId) {
      const existingThread = guild.channels.cache.get(submission.interviewThreadId);
      if (existingThread) {
        return interaction.reply({ content: `ℹ️ Interview thread already active: ${existingThread}`, ephemeral: true });
      }
    }

    try {
      const thread = await interaction.channel.threads.create({
        name: `interview-${submission.applicantTag || 'applicant'}`,
        autoArchiveDuration: 1440,
        type: ChannelType.PrivateThread,
        reason: `Staff interview for applicant ${submission.applicantTag}`
      });

      await thread.members.add(submission.applicantId).catch(() => {});
      await thread.members.add(reviewer.id).catch(() => {});

      await db.applicationSubmissions.update(submissionId, {
        status: 'interviewing',
        interviewThreadId: thread.id
      });

      await thread.send({
        content: `<@${submission.applicantId}> ${reviewer}`,
        embeds: [
          createRichEmbed({ title: `🎙️ Staff Interview: ${form?.name || 'Position'}`, color: '#38BDF8', description: `Welcome <@${submission.applicantId}> to your private staff interview!\nReviewer ${reviewer} has initiated this thread to discuss your application.`, module: "Applications" })
        ]
      });

      return interaction.reply({ content: `✅ Private interview thread created: ${thread}`, ephemeral: true });
    } catch (err) {
      logger.error('Failed to create interview thread', err, 'APPLICATIONS');
      return interaction.reply({ content: `❌ Failed to create interview thread: ${err.message}`, ephemeral: true });
    }
  }
}

/**
 * Handle Accept & Deny Modal Submissions
 */
async function handleStaffDecisionModal(interaction) {
  const [modalType, submissionId] = interaction.customId.split(':');
  const guild = interaction.guild;
  const reviewer = interaction.user;

  const submission = await db.applicationSubmissions.get(submissionId);
  if (!submission) {
    return interaction.reply({ content: '❌ Submission record not found.', ephemeral: true });
  }

  const form = await db.applicationForms.get(submission.formId);
  const applicantMember = await guild.members.fetch(submission.applicantId).catch(() => null);

  if (modalType === 'app_accept_modal') {
    const note = interaction.fields.getTextInputValue('note') || 'Congratulations on joining the team!';

    // Grant accept roles & strip remove roles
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

    await db.applicationSubmissions.update(submissionId, {
      status: 'accepted',
      reviewedBy: reviewer.id,
      reviewedByTag: reviewer.tag,
      reviewNote: note,
      reviewedAt: Date.now()
    });

    await dispatchLogEvent({
      guild,
      eventKey: 'form_application_event',
      title: `Application Approved: ${form?.name || submission.formId}`,
      description: `<@${submission.applicantId}> was **approved** by <@${reviewer.id}>.\n\n**Note:** ${note}`,
      footer: `Submission ID: ${submissionId}`
    }).catch(() => {});

    // Send DM to applicant
    if (applicantMember) {
      try {
        const dmCfg = form?.acceptDmEmbed || {};
        const dmEmbed = createRichEmbed({ title: dmCfg.title || '🎉 Application Accepted!', color: dmCfg.color || '#57F287', description: `${dmCfg.description || 'Your staff application has been accepted!'}\n\n**Note from Staff:**\n> ${note}`, module: "Applications" });
        await applicantMember.send({ embeds: [dmEmbed] }).catch(() => {});
      } catch {}
    }

    // Update review message
    const msg = interaction.message;
    if (msg && msg.embeds.length > 0) {
      const oldEmbed = msg.embeds[0];
      const fields = oldEmbed.fields.map(f => {
        if (f.name.includes('Status')) return { name: '📊 Status', value: '🟢 **Accepted**', inline: true };
        return f;
      });
      fields.push({ name: 'Decision Note', value: note, inline: false });

      const updatedEmbed = EmbedBuilder.from(oldEmbed).setColor('#57F287').setFields(fields);
      await interaction.update({ embeds: [updatedEmbed], components: [] });
    } else {
      await interaction.reply({ content: `✅ Application accepted by ${reviewer}.`, ephemeral: true });
    }
  }

  if (modalType === 'app_deny_modal') {
    const reason = interaction.fields.getTextInputValue('reason') || 'Application rejected.';

    await db.applicationSubmissions.update(submissionId, {
      status: 'denied',
      reviewedBy: reviewer.id,
      reviewedByTag: reviewer.tag,
      reviewNote: reason,
      reviewedAt: Date.now()
    });

    await dispatchLogEvent({
      guild,
      eventKey: 'form_application_event',
      title: `Application Denied: ${form?.name || submission.formId}`,
      description: `<@${submission.applicantId}> was **denied** by <@${reviewer.id}>.\n\n**Reason:** ${reason}`,
      footer: `Submission ID: ${submissionId}`
    }).catch(() => {});

    // Send DM to applicant
    if (applicantMember) {
      try {
        const dmCfg = form?.denyDmEmbed || {};
        const dmEmbed = createRichEmbed({ title: dmCfg.title || 'Application Update', color: dmCfg.color || '#ED4245', description: `${dmCfg.description || 'Thank you for applying. Unfortunately your application was not accepted at this time.'}\n\n**Reason:**\n> ${reason}`, module: "Applications" });
        await applicantMember.send({ embeds: [dmEmbed] }).catch(() => {});
      } catch {}
    }

    // Update review message
    const msg = interaction.message;
    if (msg && msg.embeds.length > 0) {
      const oldEmbed = msg.embeds[0];
      const fields = oldEmbed.fields.map(f => {
        if (f.name.includes('Status')) return { name: '📊 Status', value: '🔴 **Denied**', inline: true };
        return f;
      });
      fields.push({ name: 'Rejection Reason', value: reason, inline: false });

      const updatedEmbed = EmbedBuilder.from(oldEmbed).setColor('#ED4245').setFields(fields);
      await interaction.update({ embeds: [updatedEmbed], components: [] });
    } else {
      await interaction.reply({ content: `❌ Application denied by ${reviewer}.`, ephemeral: true });
    }
  }
}

module.exports = {
  startApplication,
  handleApplicationModalSubmit,
  handleModalContinuationButton,
  handleDmInterviewMessage,
  handleDmInterviewInteraction,
  handleStaffReviewAction,
  handleStaffDecisionModal,
  submitApplication,
  submitWebApplication
};
