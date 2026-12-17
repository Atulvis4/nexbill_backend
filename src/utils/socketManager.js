import { Server } from 'socket.io';
import { verifyToken } from './jwt.js';
import prisma from '../config/prisma.js';
import { isSubscriptionExpired } from './subscriptionTime.js';
import logger from './logger.js';

let ioInstance = null;

/**
 * Initializes Socket.IO on the Express HTTP server.
 * Authenticates connecting clients using JWT + tokenVersion + active subscription check.
 */
export const initSocketServer = (httpServer, corsOrigins = ['http://localhost:5173', 'http://localhost:5174']) => {
  ioInstance = new Server(httpServer, {
    cors: {
      origin: corsOrigins,
      credentials: true,
    },
  });

  ioInstance.use(async (socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        (socket.handshake.headers?.authorization?.startsWith('Bearer ')
          ? socket.handshake.headers.authorization.slice(7)
          : null);

      if (!token) {
        return next(new Error('UNAUTHORIZED'));
      }

      const decoded = verifyToken(token);
      const userId = decoded.userId ?? decoded.id;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          status: true,
          tokenVersion: true,
          subscriptionEndDate: true,
          deletedAt: true,
        },
      });

      if (!user || user.deletedAt) return next(new Error('ACCOUNT_DELETED'));
      if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== user.tokenVersion) {
        return next(new Error('SESSION_REVOKED'));
      }
      if (user.status === 'suspended') return next(new Error('ACCOUNT_SUSPENDED'));
      if (user.status === 'expired' || isSubscriptionExpired(user.subscriptionEndDate)) {
        return next(new Error('SUBSCRIPTION_EXPIRED'));
      }

      socket.userId = user.id;
      return next();
    } catch {
      return next(new Error('INVALID_TOKEN'));
    }
  });

  ioInstance.on('connection', (socket) => {
    const room = `user:${socket.userId}`;
    socket.join(room);
    logger.info(`Socket connected for user ${socket.userId} (${socket.id})`);

    socket.on('disconnect', () => {
      logger.info(`Socket disconnected for user ${socket.userId} (${socket.id})`);
    });
  });

  return ioInstance;
};

/**
 * Emits a force-disconnect notice and terminates all active Socket.IO connections for a user.
 */
export const disconnectUserSockets = async (userId, { code = 'SESSION_REVOKED', message = 'Your session has ended.' } = {}) => {
  if (!ioInstance || !userId) return 0;

  const room = `user:${userId}`;
  const sockets = await ioInstance.in(room).fetchSockets();
  if (!sockets.length) return 0;

  for (const s of sockets) {
    s.emit('session:terminated', { code, message });
    s.disconnect(true);
  }
  logger.info(`Disconnected ${sockets.length} active socket(s) for user ${userId} (${code})`);
  return sockets.length;
};

export const getIO = () => ioInstance;

export default {
  initSocketServer,
  disconnectUserSockets,
  getIO,
};
