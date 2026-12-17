import http from 'http';
import app, { allowedOrigins } from './app.js';
import env from './config/env.js';
import logger from './utils/logger.js';
import prisma from './config/prisma.js';
import { initSocketServer } from './utils/socketManager.js';
import { startSubscriptionExpiryJobs } from './jobs/subscriptionExpiry.job.js';

const httpServer = http.createServer(app);
initSocketServer(httpServer, allowedOrigins);

const server = httpServer.listen(env.PORT, () => {
  logger.info(`Server running on port ${env.PORT} in ${env.NODE_ENV} mode`);
});

const stopCronJobs = startSubscriptionExpiryJobs();

const shutdown = async (signal) => {
  logger.info(`${signal} received. Shutting down gracefully.`);
  stopCronJobs?.();
  server.close(async () => {
    await prisma.$disconnect();
    logger.info('HTTP server closed.');
    process.exit(0);
  });
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (error) => {
  logger.error('Unhandled rejection', error);
  server.close(() => process.exit(1));
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception', error);
  process.exit(1);
});
