import ApiError from '../utils/ApiError.js';
import { verifyToken } from '../utils/jwt.js';
import httpStatus from '../config/constants.js';
import prisma from '../config/prisma.js';
import { isSubscriptionExpired } from '../utils/subscriptionTime.js';

const authenticate = async (req, _res, next) => {
  const header = req.headers.authorization;
  const token = header && header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return next(new ApiError(httpStatus.UNAUTHORIZED, 'Authentication token is required', 'AUTH_REQUIRED'));
  }

  let decoded;
  try {
    decoded = verifyToken(token);
  } catch (err) {
    if (err?.name === 'TokenExpiredError') {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Access token expired', 'TOKEN_EXPIRED'));
    }
    return next(new ApiError(httpStatus.UNAUTHORIZED, 'Invalid or expired token', 'INVALID_TOKEN'));
  }

  if (decoded.type && decoded.type !== 'access') {
    return next(new ApiError(httpStatus.UNAUTHORIZED, 'Invalid token type', 'INVALID_TOKEN'));
  }

  try {
    const userId = decoded.userId ?? decoded.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        userRoles: {
          include: {
            role: {
              include: {
                rolePermissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user || user.deletedAt) {
      return next(
        new ApiError(
          httpStatus.UNAUTHORIZED,
          'User account not found or has been deactivated',
          'ACCOUNT_DELETED'
        )
      );
    }

    // 1. Validate tokenVersion to enforce immediate force-logout / password reset / expiry invalidation
    const tokenVersionInJwt = decoded.tokenVersion ?? 0;
    if (tokenVersionInJwt !== user.tokenVersion) {
      return next(
        new ApiError(
          httpStatus.UNAUTHORIZED,
          'Your session has been terminated. Please sign in again.',
          'SESSION_REVOKED'
        )
      );
    }

    const roles = user.userRoles.map((ur) => ur.role.name);
    const isPlatformAdmin = roles.includes('ADMIN');

    // 2. Enforce subscription status and expiry on every protected request (even if cron hasn't run yet)
    if (user.status === 'suspended') {
      return next(
        new ApiError(
          httpStatus.FORBIDDEN,
          'Your account has been suspended by the administrator. Please contact admin.',
          'ACCOUNT_SUSPENDED'
        )
      );
    }

    if (!isPlatformAdmin) {
      const expiredByDate = isSubscriptionExpired(user.subscriptionEndDate);
      if (user.status === 'expired' || expiredByDate) {
        // Lazily flip status to expired + bump tokenVersion if end date has passed
        if (user.status === 'active' && expiredByDate) {
          await prisma.user.update({
            where: { id: user.id },
            data: {
              status: 'expired',
              tokenVersion: { increment: 1 },
              lastLogoutAt: new Date(),
            },
          }).catch(() => {});
        }
        return next(
          new ApiError(
            httpStatus.FORBIDDEN,
            'Subscription expired, contact admin to renew access.',
            'SUBSCRIPTION_EXPIRED'
          )
        );
      }
    }

    const permissions = user.userRoles.flatMap((ur) =>
      ur.role.rolePermissions.map((rp) => rp.permission.name)
    );
    const uniquePermissions = [...new Set(permissions)];

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      status: user.status,
      plan: user.plan,
      subscriptionStartDate: user.subscriptionStartDate,
      subscriptionEndDate: user.subscriptionEndDate,
      mustChangePassword: user.mustChangePassword,
      tokenVersion: user.tokenVersion,
      roles,
      permissions: uniquePermissions,
    };

    return next();
  } catch (error) {
    return next(error);
  }
};

export { authenticate };
export default authenticate;
