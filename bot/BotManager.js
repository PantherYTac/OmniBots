/**
 * OmniBots - Multi-Bot Orchestrator (BotManager)
 * Concurrently manages, monitors, and syncs multiple discord.js v14 clients.
 * Handles graceful intent error trapping, REST slash-command auto-sync, and live status.
 */

const {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  Collection,
  REST,
  Routes
} = require('discord.js');
const { db } = require('../shared');
const { encrypt, decrypt } = require('../shared/config');
const logger = require('../shared/utils/logger');
const { loadCommands } = require('./handlers/commandHandler');
const { loadEvents } = require('./handlers/eventHandler');
const {
  applyBotPresence,
  normalizePresenceActivities,
  hasDynamicPlaceholders,
  MIN_ROTATION_INTERVAL_SEC,
  DEFAULT_ROTATION_INTERVAL_SEC,
  PLACEHOLDER_REFRESH_MS
} = require('./utils/presenceManager');
const { startSocialAlertsScheduler } = require('../modules/socialAlerts');

class BotManager {
  constructor() {
    /** @type {Map<string, Client>} */
    this.clients = new Map();
    /** @type {Map<string, Object>} */
    this.botMeta = new Map();
    /** @type {Map<string, Array>} */
    this.botLogs = new Map();
    /** @type {Map<string, { timer: NodeJS.Timeout | null, index: number, rotating: boolean, intervalMs: number | null, count: number }>} */
    this.presenceTimers = new Map();
    /** @type {Collection} */
    this.commands = new Collection();
    this.isInitialized = false;
  }

  /**
   * Append a structured event/console entry for a managed bot
   */
  appendBotLog(botId, level = 'info', source = 'GATEWAY', message = '') {
    if (!botId) return;
    const list = this.botLogs.get(botId) || [];
    list.push({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level: String(level).toLowerCase(),
      source: String(source).toUpperCase(),
      message: String(message)
    });
    if (list.length > 150) list.splice(0, list.length - 150);
    this.botLogs.set(botId, list);
  }

  /**
   * Return buffered logs for the slide-over console drawer
   */
  getBotLogs(botId) {
    return (this.botLogs.get(botId) || []).slice(-100);
  }

  /**
   * Universal Gateway Intents & Partials
   */
  getClientOptions() {
    return {
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildModeration,
        GatewayIntentBits.GuildEmojisAndStickers,
        GatewayIntentBits.GuildIntegrations,
        GatewayIntentBits.GuildWebhooks,
        GatewayIntentBits.GuildInvites,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildPresences,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent
      ],
      partials: [
        Partials.Message,
        Partials.Channel,
        Partials.Reaction,
        Partials.User,
        Partials.GuildMember
      ]
    };
  }

  /**
   * Initialize BotManager and auto-start all enabled bots
   */
  async init() {
    if (this.isInitialized) return;
    this.isInitialized = true;

    // 1. Load application commands into memory registry
    const dummyClient = { commands: this.commands };
    loadCommands(dummyClient);
    logger.info(`Loaded ${this.commands.size} universal commands into memory registry`, 'BOT_MANAGER');

    // 2. Check for legacy/env DISCORD_TOKEN
    const envToken = (process.env.DISCORD_TOKEN || '').trim();
    if (envToken) {
      await this.startBotFromToken('primary', envToken, 'Primary Master Bot');
    }

    // 3. Load managed bots from database
    try {
      const savedBots = await db.managedBots.list();
      for (const botRecord of savedBots) {
        if (botRecord.id === 'primary' && envToken) continue; // Already started
        if (botRecord.enabled !== false) {
          const decryptedToken = decrypt(botRecord.tokenEncrypted);
          if (decryptedToken) {
            await this.startBotFromToken(botRecord.id, decryptedToken, botRecord.name);
          }
        }
      }
    } catch (err) {
      logger.error('Error loading managed bots from database', err, 'BOT_MANAGER');
    }

    // 4. Start 3-minute Social Post & Live Stream Notification Poller in background after boot
    const pollerDelay = setTimeout(() => {
      try {
        startSocialAlertsScheduler();
      } catch (pollErr) {
        logger.warn(`Could not start Social Alerts scheduler: ${pollErr.message}`, 'BOT_MANAGER');
      }
    }, 5000);
    if (typeof pollerDelay.unref === 'function') {
      pollerDelay.unref();
    }
  }

  /**
   * Start a bot instance from token
   */
  async startBotFromToken(botId, token, displayName = 'Discord Bot') {
    if (this.clients.has(botId)) {
      await this.stopBot(botId);
    }

    const client = new Client(this.getClientOptions());
    client.commands = this.commands;
    client.botId = botId;

    // Setup Event Listeners
    loadEvents(client);

    // Metadata tracking
    const meta = {
      id: botId,
      name: displayName,
      status: 'starting',
      hasIntentError: false,
      intentErrorMessage: null,
      startedAt: Date.now(),
      guildsCount: 0,
      usersCount: 0
    };
    this.botMeta.set(botId, meta);
    this.appendBotLog(botId, 'info', 'LIFECYCLE', `Starting bot instance "${displayName}"...`);

    // Attach lightweight Gateway telemetry listeners for the live console drawer
    client.on('guildCreate', (g) => {
      this.appendBotLog(botId, 'success', 'GUILD', `Joined guild "${g.name}" (${g.id}, ${g.memberCount || 0} members)`);
    });
    client.on('guildDelete', (g) => {
      this.appendBotLog(botId, 'warn', 'GUILD', `Removed from guild "${g.name || g.id}" (${g.id})`);
    });
    client.on('warn', (info) => {
      this.appendBotLog(botId, 'warn', 'GATEWAY', String(info));
    });
    client.on('error', (err) => {
      this.appendBotLog(botId, 'error', 'GATEWAY', err?.message || String(err));
    });
    client.on('shardDisconnect', (evt, shardId) => {
      this.stopBotPresenceLoop(botId);
      this.appendBotLog(botId, 'warn', 'SHARD', `Shard ${shardId} disconnected (code ${evt?.code ?? 'unknown'})`);
    });
    // Isolated per-bot rotating presence on ClientReady and shardResume (never touches other bots)
    const startOwnPresence = async () => {
      try {
        const botConfig = (await db.managedBots.get(botId)) || {
          presence_status: 'online',
          presence_rotation_enabled: false,
          presence_rotation_interval: DEFAULT_ROTATION_INTERVAL_SEC,
          presence_activities: [],
          activity_type: 'custom',
          activity_text: '',
          activity_url: ''
        };
        this.startBotPresenceLoop(botId, client, botConfig);
      } catch (pErr) {
        logger.warn(`Presence loop warning for bot [${botId}]: ${pErr.message}`, 'BOT_MANAGER');
      }
    };
    client.once(Events.ClientReady || 'ready', () => {
      startOwnPresence();
    });
    client.on('shardResume', (shardId) => {
      this.appendBotLog(botId, 'info', 'SHARD', `Shard ${shardId} resumed Gateway session`);
      startOwnPresence();
    });

    try {
      // Register client immediately so cold-start connection checks detect connecting state (!client.isReady())
      this.clients.set(botId, client);

      // Connect to Discord Gateway
      await client.login(token);
      meta.status = 'online';

      const guildCount = client.guilds ? client.guilds.cache.size : 0;
      const wsPing = client.ws && client.ws.ping >= 0 ? Math.round(client.ws.ping) : null;
      this.appendBotLog(
        botId,
        'success',
        'READY',
        `Logged in as ${client.user.tag} (ID: ${client.user.id}) • ${guildCount} guild(s)${wsPing != null ? ` • ${wsPing}ms` : ''}`
      );
      logger.success(`Bot [${displayName}] logged in as ${client.user.tag} (ID: ${client.user.id})`, 'BOT_MANAGER');
      if (client.isReady && client.isReady()) {
        console.log(`[OmniBots] Bot ready as ${client.user.tag} (${client.user.id}) — serving ${guildCount} guilds`);
      }

      // Auto-Sync Slash Commands asynchronously in background (never blocks HTTP response)
      this.syncSlashCommands(botId, token).catch(syncErr => {
        logger.warn(`Background slash command sync warning for [${displayName}]: ${syncErr.message}`, 'BOT_MANAGER');
      });

      // Start ONLY this bot's own rotating presence loop (if already ready before ClientReady listener fired)
      if (client.isReady && client.isReady()) {
        await startOwnPresence();
      }

      // Update metadata in database
      const botSummary = {
        id: botId,
        name: client.user.username,
        tag: client.user.tag,
        avatar: client.user.displayAvatarURL ? client.user.displayAvatarURL() : null,
        clientId: client.user.id,
        status: 'online',
        hasIntentError: false,
        guildsCount: client.guilds ? client.guilds.cache.size : 0,
        usersCount: client.guilds ? client.guilds.cache.reduce((acc, g) => acc + (g.memberCount || 0), 0) : 0
      };

      await db.managedBots.save(botId, botSummary);

      return botSummary;
    } catch (err) {
      this.stopBotPresenceLoop(botId);
      this.clients.delete(botId);
      const errMsg = err.message || '';
      this.appendBotLog(botId, 'error', 'BOOT', `Failed to launch "${displayName}": ${errMsg}`);
      logger.error(`Failed to launch bot [${displayName}]: ${errMsg}`, null, 'BOT_MANAGER');

      // Detect Privileged Intents Error gracefully
      if (errMsg.includes('disallowed intents') || errMsg.includes('Privileged intent') || err.code === 'DisallowedIntents') {
        meta.hasIntentError = true;
        meta.intentErrorMessage = 'Missing Privileged Gateway Intents! Please turn ON "Message Content Intent", "Server Members Intent", and "Presence Intent" in the Discord Developer Portal under the Bot tab.';
        meta.status = 'intent_warning';
      } else {
        meta.status = 'error';
        meta.lastError = errMsg;
      }

      await db.managedBots.save(botId, {
        id: botId,
        name: displayName,
        status: meta.status,
        hasIntentError: meta.hasIntentError,
        lastError: meta.intentErrorMessage || errMsg
      });

      return {
        id: botId,
        name: displayName,
        status: meta.status,
        hasIntentError: meta.hasIntentError,
        intentErrorMessage: meta.intentErrorMessage,
        lastError: errMsg
      };
    }
  }

  /**
   * Synchronize slash commands with Discord REST API
   */
  async syncSlashCommands(botId, explicitToken = null) {
    const client = this.clients.get(botId);
    const token = explicitToken || (client ? client.token : null);
    if (!token) return { success: false, error: 'No token available for slash sync' };

    try {
      const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(token);
      let clientId = client?.user?.id;

      if (!clientId) {
        const selfData = await rest.get(Routes.user(), { signal: AbortSignal.timeout(8000) });
        clientId = selfData.id;
      }

      // Collect all command data payloads
      const slashPayloads = [];
      for (const cmd of this.commands.values()) {
        if (cmd.data && typeof cmd.data.toJSON === 'function') {
          slashPayloads.push(cmd.data.toJSON());
        }
      }

      logger.info(`Syncing ${slashPayloads.length} slash commands to Discord application (ID: ${clientId})...`, 'SLASH_SYNC');

      const data = await rest.put(
        Routes.applicationCommands(clientId),
        { body: slashPayloads, signal: AbortSignal.timeout(8000) }
      );

      this.appendBotLog(botId, 'success', 'SLASH_SYNC', `Synchronized ${data.length} global slash command(s).`);
      logger.success(`Successfully registered ${data.length} global application commands with Discord!`, 'SLASH_SYNC');
      return { success: true, count: data.length };
    } catch (err) {
      this.appendBotLog(botId, 'error', 'SLASH_SYNC', `Command sync failed: ${err.message}`);
      logger.error('Failed to sync slash commands via REST', err, 'SLASH_SYNC');
      return { success: false, error: err.message };
    }
  }

  /**
   * Stop and clear the independent presence rotation timer for a single botId.
   */
  stopBotPresenceLoop(botId) {
    const state = this.presenceTimers.get(botId);
    if (state) {
      if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
      this.presenceTimers.delete(botId);
    }
  }

  /**
   * Start (or restart) the independent presence / rotating activity loop for ONE botId.
   * Always clears any existing timer for botId first so timers never stack or leak.
   */
  startBotPresenceLoop(botId, client = null, botConfig = {}) {
    this.stopBotPresenceLoop(botId);

    const targetClient = client || this.clients.get(botId);
    if (!targetClient) {
      return { applied: false, rotating: false, count: 0, intervalMs: null, payload: null };
    }

    const fallbackStatus = ['online', 'idle', 'dnd', 'invisible'].includes(String(botConfig.presence_status ?? botConfig.presenceStatus ?? 'online').toLowerCase())
      ? String(botConfig.presence_status ?? botConfig.presenceStatus ?? 'online').toLowerCase()
      : 'online';
    const rotationEnabled = botConfig.presence_rotation_enabled === true
      || botConfig.presence_rotation_enabled === 1
      || botConfig.presence_rotation_enabled === '1'
      || botConfig.presence_rotation_enabled === 'true'
      || botConfig.presence_rotation_enabled === 'on';
    const intervalSec = Math.max(MIN_ROTATION_INTERVAL_SEC, parseInt(botConfig.presence_rotation_interval, 10) || DEFAULT_ROTATION_INTERVAL_SEC);
    const activities = normalizePresenceActivities(botConfig.presence_activities, fallbackStatus, botConfig);

    const scopedConfig = {
      ...botConfig,
      presence_status: fallbackStatus,
      presence_rotation_enabled: rotationEnabled,
      presence_rotation_interval: intervalSec,
      presence_activities: activities
    };

    const state = {
      timer: null,
      index: 0,
      rotating: false,
      intervalMs: null,
      count: activities.length
    };

    // Apply entry 0 immediately
    const initialPayload = applyBotPresence(botId, targetClient, scopedConfig, 0);

    if (rotationEnabled && activities.length > 1) {
      const intervalMs = Math.max(MIN_ROTATION_INTERVAL_SEC, intervalSec) * 1000;
      state.rotating = true;
      state.intervalMs = intervalMs;
      state.timer = setInterval(() => {
        const activeClient = this.clients.get(botId);
        if (activeClient && activeClient !== targetClient) {
          this.stopBotPresenceLoop(botId);
          return;
        }
        if (!targetClient.user) return;
        state.index = (state.index + 1) % activities.length;
        applyBotPresence(botId, targetClient, scopedConfig, state.index);
      }, intervalMs);
      if (typeof state.timer.unref === 'function') state.timer.unref();
    } else if (activities.length === 1 && hasDynamicPlaceholders(activities[0]?.text)) {
      // Optional 5-minute refresh for single dynamic placeholder status
      state.intervalMs = PLACEHOLDER_REFRESH_MS;
      state.timer = setInterval(() => {
        const activeClient = this.clients.get(botId);
        if (activeClient && activeClient !== targetClient) {
          this.stopBotPresenceLoop(botId);
          return;
        }
        if (!targetClient.user) return;
        applyBotPresence(botId, targetClient, scopedConfig, 0);
      }, PLACEHOLDER_REFRESH_MS);
      if (typeof state.timer.unref === 'function') state.timer.unref();
    }

    this.presenceTimers.set(botId, state);
    return {
      applied: Boolean(initialPayload),
      rotating: state.rotating,
      count: activities.length,
      intervalMs: state.intervalMs,
      payload: initialPayload
    };
  }

  /**
   * Apply saved presence strictly to a single running bot instance without touching others.
   */
  applyBotPresence(botId, client = null, botConfig = {}) {
    const targetClient = client || this.clients.get(botId);
    if (!targetClient) return null;
    return applyBotPresence(botId, targetClient, botConfig, 0);
  }

  /**
   * Stop a running bot
   */
  async stopBot(botId) {
    this.stopBotPresenceLoop(botId);
    const client = this.clients.get(botId);
    if (client) {
      client.destroy();
      this.clients.delete(botId);
    }
    const meta = this.botMeta.get(botId);
    if (meta) {
      meta.status = 'stopped';
    }
    await db.managedBots.updateStatus(botId, 'stopped');
    this.appendBotLog(botId, 'warn', 'LIFECYCLE', `Bot instance stopped cleanly.`);
    logger.info(`Bot [${botId}] stopped cleanly.`, 'BOT_MANAGER');
    return true;
  }

  /**
   * Restart a running bot
   */
  async restartBot(botId) {
    const record = await db.managedBots.get(botId);
    if (!record) throw new Error(`Bot [${botId}] not found in database`);

    const token = decrypt(record.tokenEncrypted) || (botId === 'primary' ? process.env.DISCORD_TOKEN : null);
    if (!token) throw new Error('Could not decrypt bot token');

    await this.stopBot(botId);
    return this.startBotFromToken(botId, token, record.name || 'Discord Bot');
  }

  /**
   * Add a new bot from user input
   */
  async addBot(token, name = 'New Bot') {
    const trimmedToken = token.trim();
    // Validate token via REST before storing
    const rest = new REST({ version: '10', timeout: 8000, retries: 1 }).setToken(trimmedToken);
    const selfUser = await rest.get(Routes.user(), { signal: AbortSignal.timeout(8000) });

    const botId = `bot_${selfUser.id}`;
    const encrypted = encrypt(trimmedToken);

    await db.managedBots.save(botId, {
      id: botId,
      clientId: selfUser.id,
      name: name || selfUser.username,
      tag: `${selfUser.username}#${selfUser.discriminator || '0'}`,
      avatar: selfUser.avatar ? `https://cdn.discordapp.com/avatars/${selfUser.id}/${selfUser.avatar}.png` : null,
      tokenEncrypted: encrypted,
      status: 'starting',
      enabled: true,
      createdAt: Date.now()
    });

    return this.startBotFromToken(botId, trimmedToken, name || selfUser.username);
  }

  /**
   * Delete a managed bot
   */
  async deleteBot(botId) {
    await this.stopBot(botId);
    await db.managedBots.delete(botId);
    this.botMeta.delete(botId);
    return true;
  }

  /**
   * Get primary or active client
   */
  getPrimaryClient() {
    if (this.clients.has('primary')) return this.clients.get('primary');
    const first = this.clients.values().next();
    return first ? first.value : null;
  }

  /**
   * List all running and managed bot records
   */
  async listBots() {
    const saved = await db.managedBots.list();
    return saved.map(b => {
      const meta = this.botMeta.get(b.id);
      const liveClient = this.clients.get(b.id);
      const pTimer = this.presenceTimers.get(b.id);
      const firstGuild = liveClient?.guilds?.cache?.first ? liveClient.guilds.cache.first() : null;
      return {
        ...b,
        status: meta ? meta.status : (b.status || 'stopped'),
        hasIntentError: meta ? meta.hasIntentError : false,
        intentErrorMessage: meta ? meta.intentErrorMessage : null,
        startedAt: meta ? meta.startedAt : (b.updatedAt || Date.now()),
        ping: liveClient?.ws?.ping >= 0 ? Math.round(liveClient.ws.ping) : null,
        guildsCount: liveClient ? liveClient.guilds.cache.size : (b.guildsCount || 0),
        usersCount: liveClient ? liveClient.guilds.cache.reduce((acc, g) => acc + (g.memberCount || 0), 0) : (b.usersCount || 0),
        primaryGuildId: firstGuild ? firstGuild.id : null,
        presenceRotating: Boolean(pTimer?.rotating),
        presenceEntriesCount: Array.isArray(b.presence_activities) ? b.presence_activities.length : 0
      };
    });
  }

  /**
   * Aggregate fleet telemetry for the dashboard top telemetry strip
   */
  async getFleetTelemetry() {
    const bots = await this.listBots();
    const online = bots.filter(b => b.status === 'online');
    const pings = online.map(b => b.ping).filter(p => typeof p === 'number' && p >= 0);
    const avgPing = pings.length > 0 ? Math.round(pings.reduce((a, b) => a + b, 0) / pings.length) : null;
    return {
      totalBots: bots.length,
      activeBots: online.length,
      totalGuilds: bots.reduce((sum, b) => sum + (b.guildsCount || 0), 0),
      totalUsers: bots.reduce((sum, b) => sum + (b.usersCount || 0), 0),
      avgPing,
      activeDriver: typeof db.getDriver === 'function' ? db.getDriver() : 'sqlite'
    };
  }
}

// Global Singleton
const botManager = new BotManager();

module.exports = {
  botManager,
  BotManager
};
