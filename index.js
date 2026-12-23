/**
 * Unified Monorepo Runner & Hostinger Process Orchestrator
 * Supports single-container all-in-one deployment (RUN_DASHBOARD=true, RUN_BOT_WORKER=true)
 * or split worker deployments (RUN_DASHBOARD / RUN_BOT_WORKER or APP_MODE).
 */

require('dotenv').config();
const logger = require('./shared/utils/logger');

const mode = (process.env.APP_MODE || 'all').toLowerCase();
const runDashboard = process.env.RUN_DASHBOARD !== undefined
  ? process.env.RUN_DASHBOARD.toLowerCase() !== 'false'
  : (mode === 'all' || mode === 'dashboard');
const runBotWorker = process.env.RUN_BOT_WORKER !== undefined
  ? process.env.RUN_BOT_WORKER.toLowerCase() !== 'false'
  : (mode === 'all' || mode === 'bot');

logger.info(
  `Starting OmniBots [DASHBOARD=${runDashboard}, BOT_WORKER=${runBotWorker}]...`,
  'ORCHESTRATOR'
);

if (!runDashboard && !runBotWorker) {
  logger.error('Both RUN_DASHBOARD and RUN_BOT_WORKER are disabled. Nothing to run.', null, 'ORCHESTRATOR');
  process.exit(1);
}

// 1. Bind HTTP server synchronously FIRST when dashboard is enabled
let setInProcessClient = () => {};
if (runDashboard) {
  // Let orchestrator own startBot() below so BotManager is initialized exactly once
  const originalRunBotWorker = process.env.RUN_BOT_WORKER;
  process.env.RUN_BOT_WORKER = 'false';
  require('./dashboard/server');
  if (originalRunBotWorker === undefined) delete process.env.RUN_BOT_WORKER;
  else process.env.RUN_BOT_WORKER = originalRunBotWorker;
  setInProcessClient = require('./dashboard/middleware/botClient').setInProcessClient;
}

// 2. Start Discord Bot Worker asynchronously AFTER HTTP bind
if (runBotWorker) {
  const { startBot } = require('./bot/index');
  startBot()
    .then((botClient) => {
      if (botClient) setInProcessClient(botClient);
    })
    .catch((botErr) => {
      logger.error('Non-fatal background bot worker startup error', botErr, 'ORCHESTRATOR');
    });
}

logger.success('OmniBots orchestrator active and ready.', 'ORCHESTRATOR');
