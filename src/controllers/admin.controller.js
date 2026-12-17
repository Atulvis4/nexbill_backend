import prisma from '../config/prisma.js';
import httpStatus from '../config/constants.js';
import ApiError from '../utils/ApiError.js';
import { comparePassword } from '../utils/password.js';
import jwt from 'jsonwebtoken';
import env from '../config/env.js';
import asyncHandler from '../utils/asyncHandler.js';
import sendSuccess from '../utils/response.js';
import adminUserService from '../services/adminUser.service.js';
import adminOrganisationService from '../services/adminOrganisation.service.js';

const signAdminToken = (payload) =>
  jwt.sign(payload, env.ADMIN_JWT_SECRET || env.JWT_SECRET, {
    expiresIn: env.ADMIN_JWT_EXPIRES_IN || '7d',
  });

const verifyAdminToken = (token) => {
  try {
    return jwt.verify(token, env.ADMIN_JWT_SECRET || env.JWT_SECRET);
  } catch {
    return jwt.verify(token, env.JWT_SECRET);
  }
};

const authenticateAdmin = async (req, _res, next) => {
  const header = req.headers.authorization;
  const token = header && header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return next(new ApiError(httpStatus.UNAUTHORIZED, 'Admin authentication token is required', 'AUTH_REQUIRED'));
  }

  try {
    const decoded = verifyAdminToken(token);
    const userId = decoded.userId ?? decoded.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        userRoles: {
          include: { role: true },
        },
      },
    });

    if (!user || user.deletedAt) {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Admin user not found', 'ACCOUNT_DELETED'));
    }

    if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== user.tokenVersion) {
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Admin session revoked', 'SESSION_REVOKED'));
    }

    if (user.status === 'suspended') {
      return next(new ApiError(httpStatus.FORBIDDEN, 'Admin account suspended', 'ACCOUNT_SUSPENDED'));
    }

    const roles = user.userRoles.map((ur) => ur.role.name);
    if (!roles.includes('ADMIN')) {
      return next(new ApiError(httpStatus.FORBIDDEN, 'Access denied: Admin privileges required', 'FORBIDDEN'));
    }

    req.admin = {
      id: user.id,
      email: user.email,
      name: user.name || 'Super Admin',
      role: 'SUPER_ADMIN',
    };

    return next();
  } catch {
    return next(new ApiError(httpStatus.UNAUTHORIZED, 'Invalid or expired admin token', 'INVALID_TOKEN'));
  }
};

const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await prisma.user.findUnique({
    where: { email },
    include: {
      userRoles: {
        include: { role: true },
      },
    },
  });

  if (!user || user.deletedAt || !(await comparePassword(password, user.password))) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const roles = user.userRoles.map((ur) => ur.role.name);
  if (!roles.includes('ADMIN')) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Access denied: Not an administrator account', 'FORBIDDEN');
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date() },
  });

  const token = signAdminToken({
    id: user.id,
    userId: user.id,
    tokenVersion: user.tokenVersion,
    email: user.email,
    role: 'SUPER_ADMIN',
  });

  const admin = {
    id: user.id,
    email: user.email,
    name: user.name || 'Super Admin',
    role: 'SUPER_ADMIN',
  };

  sendSuccess(res, httpStatus.OK, 'Admin authentication successful', { token, admin });
});

const getMe = asyncHandler(async (req, res) => {
  sendSuccess(res, httpStatus.OK, 'Admin profile fetched', req.admin);
});

const getDashboardStats = asyncHandler(async (_req, res) => {
  const now = new Date();
  const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const nonAdminFilter = {
    deletedAt: null,
    userRoles: { none: { role: { name: 'ADMIN' } } },
  };

  const [
    totalOrgs,
    totalUsers,
    activeUsers,
    expiredUsers,
    suspendedUsers,
    expiringSoonUsers,
    paidUsers,
    unpaidUsers,
    partialUsers,
    newUsersLast30Days,
    totalInvoices,
    subscriptionFinanceAgg,
    recentAdminLogs,
  ] = await Promise.all([
    prisma.business.count(),
    prisma.user.count({ where: nonAdminFilter }),
    prisma.user.count({
      where: { ...nonAdminFilter, status: 'active', subscriptionEndDate: { gte: now } },
    }),
    prisma.user.count({
      where: {
        ...nonAdminFilter,
        OR: [{ status: 'expired' }, { status: 'active', subscriptionEndDate: { lt: now } }],
      },
    }),
    prisma.user.count({ where: { ...nonAdminFilter, status: 'suspended' } }),
    prisma.user.count({
      where: {
        ...nonAdminFilter,
        status: 'active',
        subscriptionEndDate: { gte: now, lte: sevenDaysFromNow },
      },
    }),
    prisma.user.count({ where: { ...nonAdminFilter, paymentStatus: 'paid' } }),
    prisma.user.count({ where: { ...nonAdminFilter, paymentStatus: 'unpaid' } }),
    prisma.user.count({ where: { ...nonAdminFilter, paymentStatus: 'partial' } }),
    prisma.user.count({ where: { ...nonAdminFilter, createdAt: { gte: thirtyDaysAgo } } }),
    prisma.salesInvoice.count({ where: { isArchived: false } }),
    prisma.user.aggregate({
      where: nonAdminFilter,
      _sum: { subscriptionAmount: true, paidAmount: true },
    }),
    prisma.adminActivityLog.findMany({
      take: 8,
      orderBy: { createdAt: 'desc' },
      include: {
        admin: { select: { name: true, email: true } },
        targetUser: { select: { name: true, email: true } },
      },
    }),
  ]);

  const totalBilled = Number(subscriptionFinanceAgg._sum.subscriptionAmount || 0);
  const totalCollected = Number(subscriptionFinanceAgg._sum.paidAmount || 0);
  const totalUnpaidAmount = Math.max(0, totalBilled - totalCollected);

  const stats = {
    organisations: {
      total: totalOrgs,
      active: activeUsers,
      expired: expiredUsers,
      suspended: suspendedUsers,
    },
    users: {
      total: totalUsers,
      active: activeUsers,
      expired: expiredUsers,
      suspended: suspendedUsers,
      expiringSoon: expiringSoonUsers,
      paidUsers,
      unpaidUsers,
      partialUsers,
      newSignupsLast30Days: newUsersLast30Days,
    },
    invoices: {
      total: totalInvoices,
      paid: totalInvoices,
    },
    financials: {
      totalBilled,
      totalCollected,
      totalUnpaidAmount,
    },
    recentAuditLogs: recentAdminLogs.map((log) => ({
      id: log.id,
      action: log.action,
      targetUserName: log.targetUser?.name || log.targetUser?.email || 'Organisation',
      adminName: log.admin?.name || log.admin?.email || 'System / Cron',
      createdAt: log.createdAt,
    })),
  };

  sendSuccess(res, httpStatus.OK, 'Admin dashboard stats fetched', stats);
});

// ==========================================
// ORGANISATIONS MANAGEMENT
// ==========================================

const createOrganisation = asyncHandler(async (req, res) => {
  const org = await adminOrganisationService.createOrganisation(req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.CREATED, 'Organisation created successfully', { organisation: org });
});

const updateOrganisation = asyncHandler(async (req, res) => {
  const org = await adminOrganisationService.updateOrganisation(Number(req.params.id), req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'Organisation updated successfully', { organisation: org });
});

const listOrganisations = asyncHandler(async (req, res) => {
  const result = await adminOrganisationService.listOrganisations(req.query);
  sendSuccess(res, httpStatus.OK, 'Organisations fetched', result);
});

const getOrganisationDetails = asyncHandler(async (req, res) => {
  const result = await adminOrganisationService.getOrganisationDetails(Number(req.params.id));
  sendSuccess(res, httpStatus.OK, 'Organisation details fetched', result);
});

// ==========================================
// USER, SUBSCRIPTION & PAYMENT MANAGEMENT
// ==========================================

const createUser = asyncHandler(async (req, res) => {
  const result = await adminUserService.onboardUser(req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.CREATED, 'User onboarded successfully', result);
});

const listUsers = asyncHandler(async (req, res) => {
  const result = await adminUserService.listUsers(req.query);
  sendSuccess(res, httpStatus.OK, 'Users fetched', result);
});

const getUserDetails = asyncHandler(async (req, res) => {
  const result = await adminUserService.getUserDetails(Number(req.params.id));
  sendSuccess(res, httpStatus.OK, 'User details fetched', result);
});

const updateUserSubscription = asyncHandler(async (req, res) => {
  const updated = await adminUserService.updateSubscription(Number(req.params.id), req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'Subscription updated successfully', { user: updated });
});

const renewUserSubscription = asyncHandler(async (req, res) => {
  const updated = await adminUserService.renewSubscription(Number(req.params.id), req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'Subscription renewed successfully', { user: updated });
});

const recordUserPayment = asyncHandler(async (req, res) => {
  const result = await adminUserService.recordUserPayment(Number(req.params.id), req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.CREATED, 'Payment recorded successfully', result);
});

const updateUserPaymentStatus = asyncHandler(async (req, res) => {
  const user = await adminUserService.updateUserPaymentStatus(Number(req.params.id), req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'Payment status updated', { user });
});

const forceLogoutUser = asyncHandler(async (req, res) => {
  const updated = await adminUserService.forceLogoutUser(Number(req.params.id), req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'User sessions terminated immediately', { user: updated });
});

const suspendUser = asyncHandler(async (req, res) => {
  const updated = await adminUserService.suspendUser(Number(req.params.id), req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'User account suspended and logged out', { user: updated });
});

const reactivateUser = asyncHandler(async (req, res) => {
  const updated = await adminUserService.reactivateUser(Number(req.params.id), req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'User account reactivated', { user: updated });
});

const resetUserPassword = asyncHandler(async (req, res) => {
  const result = await adminUserService.resetUserPassword(Number(req.params.id), req.body, req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'Temporary password generated and user sessions invalidated', result);
});

const deleteUser = asyncHandler(async (req, res) => {
  const result = await adminUserService.softDeleteUser(Number(req.params.id), req.admin.id, req);
  sendSuccess(res, httpStatus.OK, 'User soft-deleted successfully', result);
});

const listPlans = asyncHandler(async (_req, res) => {
  const plans = [
    {
      id: 'monthly',
      name: 'Monthly Plan',
      code: 'monthly',
      durationDays: 30,
      price: 999,
      billingCycle: 'MONTHLY',
      features: ['Unlimited invoices', 'Inventory & GST reports', 'Priority support'],
      isActive: true,
    },
    {
      id: 'yearly',
      name: 'Yearly Plan',
      code: 'yearly',
      durationDays: 365,
      price: 9999,
      billingCycle: 'YEARLY',
      features: ['All Monthly features', '2 months free', 'Multi-device sync & backup'],
      isActive: true,
    },
    {
      id: 'custom',
      name: 'Custom Plan',
      code: 'custom',
      durationDays: null,
      price: null,
      billingCycle: 'CUSTOM',
      features: ['Custom start/end dates', 'Tailored onboarding'],
      isActive: true,
    },
  ];

  sendSuccess(res, httpStatus.OK, 'Plans fetched', plans);
});

const listSubscriptions = asyncHandler(async (req, res) => {
  const result = await adminUserService.listUsers(req.query);
  sendSuccess(res, httpStatus.OK, 'Subscriptions fetched', result);
});

const listPayments = asyncHandler(async (req, res) => {
  const result = await adminUserService.listSubscriptionPayments(req.query);
  sendSuccess(res, httpStatus.OK, 'Subscription payments fetched', result);
});

const listAuditLogs = asyncHandler(async (req, res) => {
  const result = await adminUserService.listAdminActivityLogs(req.query);
  sendSuccess(res, httpStatus.OK, 'Admin activity logs fetched', result);
});

export default {
  authenticateAdmin,
  login,
  getMe,
  getDashboardStats,
  createOrganisation,
  updateOrganisation,
  listOrganisations,
  getOrganisationDetails,
  createUser,
  listUsers,
  getUserDetails,
  updateUserSubscription,
  renewUserSubscription,
  recordUserPayment,
  updateUserPaymentStatus,
  forceLogoutUser,
  suspendUser,
  reactivateUser,
  resetUserPassword,
  deleteUser,
  listPlans,
  listSubscriptions,
  listPayments,
  listAuditLogs,
};
