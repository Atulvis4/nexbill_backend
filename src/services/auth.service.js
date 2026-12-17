import prisma from '../config/prisma.js';
import env from '../config/env.js';
import httpStatus from '../config/constants.js';
import ApiError from '../utils/ApiError.js';
import { hashPassword, comparePassword } from '../utils/password.js';
import {
  signToken,
  verifyToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../utils/jwt.js';
import sanitizeUser from '../utils/sanitize.js';
import {
  toIstStartOfDayUtc,
  toIstEndOfDayUtc,
  isSubscriptionExpired,
  getDaysRemaining,
} from '../utils/subscriptionTime.js';

const USER_WITH_ROLES_INCLUDE = {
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
};

const formatAuthenticatedUser = (user, member = null) => {
  const roles = (user.userRoles || []).map((ur) => ur.role.name);
  const permissions = (user.userRoles || []).flatMap((ur) =>
    ur.role.rolePermissions.map((rp) => rp.permission.name)
  );
  const uniquePermissions = [...new Set(permissions)];

  const sanitizedUser = sanitizeUser(user);
  sanitizedUser.roles = roles;
  sanitizedUser.permissions = uniquePermissions;
  sanitizedUser.daysRemaining = getDaysRemaining(user.subscriptionEndDate);

  if (member?.business) {
    sanitizedUser.activeBusiness = {
      id: member.business.id,
      name: member.business.name,
      role: member.role,
    };
  }

  return sanitizedUser;
};

const issueTokenPair = (user, isPlatformAdmin = false) => {
  const effectiveEnd = isPlatformAdmin ? null : user.subscriptionEndDate;
  const accessToken = signAccessToken({
    userId: user.id,
    tokenVersion: user.tokenVersion,
    subscriptionEndDate: effectiveEnd,
  });
  const refreshToken = signRefreshToken({
    userId: user.id,
    tokenVersion: user.tokenVersion,
    subscriptionEndDate: effectiveEnd,
  });

  if (!accessToken || !refreshToken) {
    throw new ApiError(
      httpStatus.FORBIDDEN,
      'Subscription expired, contact admin to renew access.',
      'SUBSCRIPTION_EXPIRED'
    );
  }

  return {
    token: accessToken, // Backward compatibility alias
    accessToken,
    refreshToken,
  };
};

const register = async ({ name, email, businessName, password }) => {
  if (!env.ALLOW_PUBLIC_REGISTER) {
    throw new ApiError(
      httpStatus.FORBIDDEN,
      'Self-registration is disabled. Please contact the administrator to onboard your account.',
      'REGISTRATION_DISABLED'
    );
  }

  const existingUser = await prisma.user.findUnique({ where: { email } });
  if (existingUser) {
    throw new ApiError(httpStatus.CONFLICT, 'Email is already registered');
  }

  const defaultRole = await prisma.role.findUnique({ where: { name: 'USER' } });
  if (!defaultRole) {
    throw new ApiError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Default authorization role "USER" is not configured'
    );
  }

  const hashedPassword = await hashPassword(password);
  const now = new Date();
  const trialEnd = new Date(now);
  trialEnd.setDate(trialEnd.getDate() + 14);

  const { user, business } = await prisma.$transaction(async (tx) => {
    const newUser = await tx.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        status: 'active',
        plan: 'trial',
        subscriptionStartDate: toIstStartOfDayUtc(now),
        subscriptionEndDate: toIstEndOfDayUtc(trialEnd),
        mustChangePassword: false,
        lastLoginAt: now,
        userRoles: {
          create: {
            roleId: defaultRole.id,
          },
        },
      },
      include: USER_WITH_ROLES_INCLUDE,
    });

    const newBusiness = await tx.business.create({
      data: {
        name: businessName,
      },
    });

    await tx.businessMember.create({
      data: {
        businessId: newBusiness.id,
        userId: newUser.id,
        role: 'OWNER',
      },
    });

    return { user: newUser, business: newBusiness };
  });

  const tokens = issueTokenPair(user, false);
  const sanitizedUser = formatAuthenticatedUser(user, { business, role: 'OWNER' });

  return { user: sanitizedUser, ...tokens };
};

const assertUserCanAuthenticate = async (user) => {
  if (!user || user.deletedAt) {
    throw new ApiError(
      httpStatus.UNAUTHORIZED,
      'Account has been deactivated. Contact administrator.',
      'ACCOUNT_DELETED'
    );
  }

  if (user.status === 'suspended') {
    throw new ApiError(
      httpStatus.FORBIDDEN,
      'Your account has been suspended by the administrator. Please contact admin.',
      'ACCOUNT_SUSPENDED'
    );
  }

  const roles = (user.userRoles || []).map((ur) => ur.role.name);
  const isPlatformAdmin = roles.includes('ADMIN');

  if (!isPlatformAdmin) {
    const expiredByDate = isSubscriptionExpired(user.subscriptionEndDate);
    if (user.status === 'expired' || expiredByDate) {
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
      throw new ApiError(
        httpStatus.FORBIDDEN,
        'Subscription expired, contact admin.',
        'SUBSCRIPTION_EXPIRED'
      );
    }
  }

  return isPlatformAdmin;
};

const login = async ({ email, password }) => {
  const user = await prisma.user.findUnique({
    where: { email },
    include: USER_WITH_ROLES_INCLUDE,
  });

  if (!user || !(await comparePassword(password, user.password))) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const isPlatformAdmin = await assertUserCanAuthenticate(user);

  const updatedUser = await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
    include: USER_WITH_ROLES_INCLUDE,
  });

  const member = await prisma.businessMember.findFirst({
    where: { userId: user.id },
    include: { business: true },
  });

  const tokens = issueTokenPair(updatedUser, isPlatformAdmin);
  const sanitizedUser = formatAuthenticatedUser(updatedUser, member);

  return { user: sanitizedUser, ...tokens };
};

const refresh = async (refreshToken) => {
  if (!refreshToken) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Refresh token is required', 'INVALID_TOKEN');
  }

  let decoded;
  try {
    decoded = verifyRefreshToken(refreshToken);
  } catch (err) {
    if (err?.name === 'TokenExpiredError') {
      throw new ApiError(httpStatus.UNAUTHORIZED, 'Refresh token expired. Please sign in again.', 'TOKEN_EXPIRED');
    }
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Invalid refresh token', 'INVALID_TOKEN');
  }

  if (decoded.type !== 'refresh') {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Invalid refresh token type', 'INVALID_TOKEN');
  }

  const userId = decoded.userId ?? decoded.id;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: USER_WITH_ROLES_INCLUDE,
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Account not found or deactivated', 'ACCOUNT_DELETED');
  }

  const tokenVersionInJwt = decoded.tokenVersion ?? 0;
  if (tokenVersionInJwt !== user.tokenVersion) {
    throw new ApiError(
      httpStatus.UNAUTHORIZED,
      'Your session has been revoked. Please sign in again.',
      'SESSION_REVOKED'
    );
  }

  const isPlatformAdmin = await assertUserCanAuthenticate(user);

  const member = await prisma.businessMember.findFirst({
    where: { userId: user.id },
    include: { business: true },
  });

  const tokens = issueTokenPair(user, isPlatformAdmin);
  const sanitizedUser = formatAuthenticatedUser(user, member);

  return { user: sanitizedUser, ...tokens };
};

const logout = async (userId) => {
  if (userId) {
    await prisma.user.update({
      where: { id: userId },
      data: { lastLogoutAt: new Date() },
    }).catch(() => {});
  }
  return { success: true, message: 'Logged out successfully' };
};

// In-memory store for OTP & Reset tokens (15-min expiry)
const passwordResetStore = new Map();

const changePassword = async (userId, { currentPassword, newPassword }) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: USER_WITH_ROLES_INCLUDE,
  });
  if (!user) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const isMatch = await comparePassword(currentPassword, user.password);
  if (!isMatch) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Current password is incorrect');
  }

  if (currentPassword === newPassword) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'New password must be different from current password');
  }

  const hashedPassword = await hashPassword(newPassword);
  const updatedUser = await prisma.user.update({
    where: { id: userId },
    data: {
      password: hashedPassword,
      mustChangePassword: false,
    },
    include: USER_WITH_ROLES_INCLUDE,
  });

  const member = await prisma.businessMember.findFirst({
    where: { userId },
    include: { business: true },
  });

  const isPlatformAdmin = (updatedUser.userRoles || []).some((ur) => ur.role.name === 'ADMIN');
  const tokens = issueTokenPair(updatedUser, isPlatformAdmin);
  const sanitizedUser = formatAuthenticatedUser(updatedUser, member);

  return {
    success: true,
    message: 'Password changed successfully',
    user: sanitizedUser,
    ...tokens,
  };
};

const forgotPassword = async (email) => {
  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'No account found with this email address');
  }

  const otp = Math.floor(100000 + Math.random() * 900000).toString();
  const token = signToken({ id: user.id, email: normalizedEmail, purpose: 'pwd_reset' }, '15m');

  const expiresAt = Date.now() + 15 * 60 * 1000;
  passwordResetStore.set(normalizedEmail, {
    userId: user.id,
    otp,
    token,
    expiresAt,
  });

  setTimeout(() => {
    if (passwordResetStore.get(normalizedEmail)?.otp === otp) {
      passwordResetStore.delete(normalizedEmail);
    }
  }, 15 * 60 * 1000);

  return {
    success: true,
    message: 'Password reset code has been sent/generated. Valid for 15 minutes.',
    email: normalizedEmail,
    otp,
    token,
    expiresInMinutes: 15,
  };
};

const resetPassword = async ({ email, token, otp, newPassword }) => {
  let user = null;

  if (email && otp) {
    const normalizedEmail = email.trim().toLowerCase();
    const cached = passwordResetStore.get(normalizedEmail);
    if (!cached || cached.otp !== String(otp).trim() || cached.expiresAt < Date.now()) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid or expired OTP code. Please request a new one.');
    }
    user = await prisma.user.findUnique({ where: { id: cached.userId } });
    passwordResetStore.delete(normalizedEmail);
  } else if (token) {
    try {
      const decoded = verifyToken(token);
      if (decoded.purpose !== 'pwd_reset') {
        throw new Error();
      }
      user = await prisma.user.findUnique({ where: { id: decoded.id } });
    } catch {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid or expired reset token. Please request a new one.');
    }
  }

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid password reset request');
  }

  const hashedPassword = await hashPassword(newPassword);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      password: hashedPassword,
      mustChangePassword: false,
      tokenVersion: { increment: 1 },
    },
  });

  return {
    success: true,
    message: 'Password has been successfully reset. You can now login with your new password.',
  };
};

const authService = {
  register,
  login,
  refresh,
  logout,
  changePassword,
  forgotPassword,
  resetPassword,
};

export { authService };
export default authService;
