import cron from 'node-cron';
import prisma from '../config/prisma.js';
import env from '../config/env.js';
import logger from '../utils/logger.js';
import { disconnectUserSockets } from '../utils/socketManager.js';

let isJobRunning = false;

/**
 * Idempotent sweep that expires any active non-admin user whose subscriptionEndDate < now.
 * Increments tokenVersion, sets lastLogoutAt, logs AdminActivityLog, and disconnects active sockets.
 */
export const runSubscriptionExpirySweep = async () => {
  if (isJobRunning) {
    logger.info('[CRON] Subscription expiry sweep skipped (already running)');
    return { skipped: true, expiredCount: 0 };
  }

  isJobRunning = true;
  const now = new Date();
  let expiredCount = 0;

  try {
    // Find active, non-deleted users whose subscriptionEndDate has passed (excluding platform ADMIN role)
    const expiredCandidates = await prisma.user.findMany({
      where: {
        status: 'active',
        deletedAt: null,
        subscriptionEndDate: {
          lt: now,
        },
        userRoles: {
          none: {
            role: {
              name: 'ADMIN',
            },
          },
        },
      },
      select: {
        id: true,
        email: true,
        status: true,
        subscriptionEndDate: true,
        tokenVersion: true,
      },
    });

    for (const candidate of expiredCandidates) {
      // Idempotent conditional update (only updates if still status='active')
      const updated = await prisma.$transaction(async (tx) => {
        const res = await tx.user.updateMany({
          where: {
            id: candidate.id,
            status: 'active',
            deletedAt: null,
          },
          data: {
            status: 'expired',
            tokenVersion: { increment: 1 },
            lastLogoutAt: now,
          },
        });

        if (res.count === 0) return false;

        await tx.adminActivityLog.create({
          data: {
            action: 'AUTO_EXPIRED',
            targetUserId: candidate.id,
            adminId: null,
            oldValues: {
              status: candidate.status,
              tokenVersion: candidate.tokenVersion,
              subscriptionEndDate: candidate.subscriptionEndDate,
            },
            newValues: {
              status: 'expired',
              tokenVersion: candidate.tokenVersion + 1,
              lastLogoutAt: now.toISOString(),
            },
            ipAddress: 'system-cron',
            userAgent: 'node-cron/subscription-expiry',
          },
        });

        return true;
      });

      if (updated) {
        expiredCount += 1;
        await disconnectUserSockets(candidate.id, {
          code: 'SUBSCRIPTION_EXPIRED',
          message: 'Your subscription has expired. Please contact the administrator.',
        }).catch(() => {});
      }
    }

    logger.info(`[CRON] Subscription expiry sweep completed. Expired ${expiredCount} user(s).`);
    return { skipped: false, expiredCount };
  } catch (error) {
    logger.error('[CRON] Subscription expiry sweep failed:', error);
    throw error;
  } finally {
    isJobRunning = false;
  }
};

/**
 * Registers recurring cron tasks in Asia/Kolkata timezone:
 * 1) Configurable hourly check (`EXPIRY_CRON_SCHEDULE`, default `0 * * * *`)
 * 2) Midnight IST exact check (`0 0 * * *` in Asia/Kolkata)
 */
export const startSubscriptionExpiryJobs = () => {
  const timezone = env.APP_TIMEZONE || 'Asia/Kolkata';
  const schedule = env.EXPIRY_CRON_SCHEDULE || '0 * * * *';

  const hourlyTask = cron.schedule(
    schedule,
    () => {
      runSubscriptionExpirySweep().catch(() => {});
    },
    { timezone }
  );

  // Midnight IST guarantee if schedule is not already 0 0 * * *
  let midnightTask = null;
  if (schedule !== '0 0 * * *') {
    midnightTask = cron.schedule(
      '0 0 * * *',
      () => {
        runSubscriptionExpirySweep().catch(() => {});
      },
      { timezone }
    );
  }

  // Run one initial startup sweep safely after boot
  setTimeout(() => {
    runSubscriptionExpirySweep().catch(() => {});
  }, 3000);

  logger.info(`[CRON] Subscription expiry jobs scheduled (${schedule} & midnight, tz=${timezone})`);

  return () => {
    hourlyTask.stop();
    if (midnightTask) midnightTask.stop();
  };
};

export default {
  runSubscriptionExpirySweep,
  startSubscriptionExpiryJobs,
};
