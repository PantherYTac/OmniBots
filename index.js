/**
 * Unified Monorepo Runner & Hostinger Process Orchestrator
 * Supports single-container all-in-one deployment (RUN_DASHBOARD=true, RUN_BOT_WORKER=true)
 * or split worker deployments (RUN_DASHBOARD / RUN_BOT_WORKER or APP_MODE).
 */

require('dotenv').config();
const { startDashboard } = require('./dashboard/server');
const { startBot } = require('./bot/index');
const { setInProcessClient } = require('./dashboard/middleware/botClient');
const logger = require('./shared/utils/logger');

const mode = (process.env.APP_MODE || 'all').toLowerCase();
const runDashboard = process.env.RUN_DASHBOARD !== undefined
  ? process.env.RUN_DASHBOARD.toLowerCase() !== 'false'
  : (mode === 'all' || mode === 'dashboard');
const runBotWorker = process.env.RUN_BOT_WORKER !== undefined
  ? process.env.RUN_BOT_WORKER.toLowerCase() !== 'false'
  : (mode === 'all' || mode === 'bot');

(async () => {
  logger.info(
    `Starting OmniBots [DASHBOARD=${runDashboard}, BOT_WORKER=${runBotWorker}]...`,
    'ORCHESTRATOR'
  );

  try {
    if (!runDashboard && !runBotWorker) {
      logger.error('Both RUN_DASHBOARD and RUN_BOT_WORKER are disabled. Nothing to run.', null, 'ORCHESTRATOR');
      process.exit(1);
    }

    if (runBotWorker) {
      const botClient = await startBot();
      if (botClient) {
        setInProcessClient(botClient);
      }
    }

    if (runDashboard) {
      await startDashboard({ skipBotInit: !runBotWorker });
    }

    logger.success('OmniBots orchestrator active and ready.', 'ORCHESTRATOR');
  } catch (err) {
    logger.error('Fatal crash during application startup', err, 'ORCHESTRATOR');
    process.exit(1);
  }
})();
