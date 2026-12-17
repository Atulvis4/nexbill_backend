import crypto from 'crypto';
import prisma from '../config/prisma.js';
import httpStatus from '../config/constants.js';
import ApiError from '../utils/ApiError.js';
import { hashPassword } from '../utils/password.js';
import sanitizeUser from '../utils/sanitize.js';
import {
  toIstStartOfDayUtc,
  toIstEndOfDayUtc,
  isSubscriptionExpired,
  getDaysRemaining,
} from '../utils/subscriptionTime.js';
import { disconnectUserSockets } from '../utils/socketManager.js';

/**
 * Generates a strong, human-readable temporary password using crypto.randomInt.
 */
export const generateTempPassword = (length = 12) => {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$%&*!';
  const all = upper + lower + digits + symbols;

  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];

  for (let i = chars.length; i < length; i += 1) {
    chars.push(all[crypto.randomInt(all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join('');
};

const extractClientIp = (req) => {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req?.ip || req?.socket?.remoteAddress || null;
};

const createActivityLog = async (
  txOrPrisma,
  { action, targetUserId, adminId, oldValues = null, newValues = null, req = null }
) => {
  return txOrPrisma.adminActivityLog.create({
    data: {
      action,
      targetUserId,
      adminId,
      oldValues,
      newValues,
      ipAddress: extractClientIp(req),
      userAgent: req?.headers?.['user-agent']?.slice(0, 255) || null,
    },
  });
};

const resolvePaymentFields = ({
  subscriptionAmount = 0,
  paidAmount = 0,
  requestedStatus = 'unpaid',
}) => {
  const totalFee = Math.max(0, Number(subscriptionAmount) || 0);
  let paid = Math.max(0, Number(paidAmount) || 0);

  if (requestedStatus === 'paid' && paid === 0 && totalFee > 0) {
    paid = totalFee;
  }

  let status = 'unpaid';
  if (totalFee > 0) {
    if (paid >= totalFee) status = 'paid';
    else if (paid > 0) status = 'partial';
    else status = 'unpaid';
  } else if (requestedStatus === 'paid' || paid > 0) {
    status = 'paid';
  }

  return { totalFee, paid, status };
};

const formatUserRecord = (u, now = new Date()) => {
  const safe = sanitizeUser(u);
  const daysRemaining = getDaysRemaining(u.subscriptionEndDate, now);
  const effectiveStatus =
    u.status === 'active' && u.subscriptionEndDate && isSubscriptionExpired(u.subscriptionEndDate, now)
      ? 'expired'
      : u.status;

  const expiringSoon =
    effectiveStatus === 'active' && daysRemaining >= 0 && daysRemaining <= 7;

  const subscriptionAmount = Number(safe.subscriptionAmount || 0);
  const paidAmount = Number(safe.paidAmount || 0);

  return {
    id: safe.id,
    name: safe.name || '',
    email: safe.email,
    status: effectiveStatus,
    plan: safe.plan || 'monthly',
    subscriptionStartDate: safe.subscriptionStartDate,
    subscriptionEndDate: safe.subscriptionEndDate,
    daysRemaining,
    expiringSoon,
    paymentStatus: safe.paymentStatus || 'unpaid',
    subscriptionAmount,
    paidAmount,
    balanceDue: Math.max(0, subscriptionAmount - paidAmount),
    paymentMethod: safe.paymentMethod || null,
    paymentReference: safe.paymentReference || null,
    lastPaymentDate: safe.lastPaymentDate || null,
    tokenVersion: safe.tokenVersion,
    mustChangePassword: safe.mustChangePassword,
    lastLoginAt: safe.lastLoginAt,
    lastLogoutAt: safe.lastLogoutAt,
    createdBy: safe.createdBy,
    createdAt: safe.createdAt,
    updatedAt: safe.updatedAt,
    roles: (u.userRoles || []).map((ur) => ur.role.name),
    organisations: (u.businessMembers || []).map((bm) => ({
      id: bm.business.id,
      name: bm.business.name,
      phone: bm.business.phone || '',
      gstin: bm.business.gstin || '',
      state: bm.business.state || '',
      role: bm.role,
    })),
  };
};

const onboardUser = async (payload, adminId, req) => {
  const {
    name,
    email,
    businessId,
    businessRole = 'OWNER',
    businessName,
    businessPhone,
    businessGstin,
    businessAddress,
    businessState,
    businessType,
    plan,
    subscriptionStartDate,
    subscriptionEndDate,
    password,
    mustChangePassword = true,
    paymentStatus: reqPaymentStatus = 'unpaid',
    subscriptionAmount: reqSubAmount = 0,
    paidAmount: reqPaidAmount = 0,
    paymentMethod = 'UPI',
    paymentReference = '',
    paymentNotes = '',
  } = payload;

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw new ApiError(httpStatus.CONFLICT, 'A user with this email already exists', 'EMAIL_EXISTS');
  }

  let targetBusiness = null;
  if (businessId) {
    targetBusiness = await prisma.business.findUnique({ where: { id: Number(businessId) } });
    if (!targetBusiness) {
      throw new ApiError(httpStatus.NOT_FOUND, 'Selected organisation was not found');
    }
  }

  const userRole = await prisma.role.findUnique({ where: { name: 'USER' } });
  if (!userRole) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Default USER role is not seeded');
  }

  const startUtc = toIstStartOfDayUtc(subscriptionStartDate || new Date());
  const endUtc = toIstEndOfDayUtc(subscriptionEndDate);

  if (!startUtc || !endUtc) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Valid subscription start and end dates are required');
  }
  if (endUtc.getTime() < startUtc.getTime()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Subscription end date must be on or after the start date');
  }

  const { totalFee, paid, status: resolvedPayStatus } = resolvePaymentFields({
    subscriptionAmount: reqSubAmount,
    paidAmount: reqPaidAmount,
    requestedStatus: reqPaymentStatus,
  });

  const plainTempPassword = password && password.trim().length > 0 ? password.trim() : generateTempPassword(12);
  const hashedPassword = await hashPassword(plainTempPassword);
  const now = new Date();
  const initialStatus = endUtc.getTime() < now.getTime() ? 'expired' : 'active';

  const created = await prisma.$transaction(async (tx) => {
    const newUser = await tx.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        status: initialStatus,
        plan: plan || 'monthly',
        subscriptionStartDate: startUtc,
        subscriptionEndDate: endUtc,
        paymentStatus: resolvedPayStatus,
        subscriptionAmount: totalFee,
        paidAmount: paid,
        paymentMethod: paid > 0 ? paymentMethod : null,
        paymentReference: paymentReference || null,
        lastPaymentDate: paid > 0 ? now : null,
        tokenVersion: 0,
        mustChangePassword: Boolean(mustChangePassword),
        createdBy: adminId,
        userRoles: {
          create: { roleId: userRole.id },
        },
      },
      include: {
        userRoles: { include: { role: true } },
      },
    });

    const business =
      targetBusiness ||
      (await tx.business.create({
        data: {
          name: businessName,
          phone: businessPhone || null,
          gstin: businessGstin || null,
          billingAddress: businessAddress || null,
          state: businessState || null,
          businessType: businessType || null,
          email,
        },
      }));

    await tx.businessMember.create({
      data: {
        businessId: business.id,
        userId: newUser.id,
        role: businessRole || 'OWNER',
      },
    });

    if (paid > 0) {
      await tx.subscriptionPayment.create({
        data: {
          userId: newUser.id,
          businessId: business.id,
          recordedBy: adminId,
          plan: newUser.plan,
          amount: paid,
          paymentMethod: paymentMethod || 'CASH',
          referenceNo: paymentReference || null,
          notes: paymentNotes || 'Initial onboarding subscription payment',
          paymentDate: now,
        },
      });
    }

    await createActivityLog(tx, {
      action: 'USER_ONBOARDED',
      targetUserId: newUser.id,
      adminId,
      oldValues: null,
      newValues: {
        email: newUser.email,
        name: newUser.name,
        businessId: business.id,
        businessName: business.name,
        businessRole,
        plan: newUser.plan,
        status: newUser.status,
        paymentStatus: resolvedPayStatus,
        subscriptionAmount: totalFee,
        paidAmount: paid,
        subscriptionStartDate: startUtc.toISOString(),
        subscriptionEndDate: endUtc.toISOString(),
        mustChangePassword: newUser.mustChangePassword,
      },
      req,
    });

    return { newUser, business };
  });

  const formattedUser = formatUserRecord({
    ...created.newUser,
    businessMembers: [{ business: created.business, role: businessRole || 'OWNER' }],
  });

  return {
    user: formattedUser,
    credentials: {
      email: formattedUser.email,
      temporaryPassword: plainTempPassword,
    },
  };
};

const listUsers = async (query) => {
  const { search, status, paymentStatus, businessId, expiringSoon, page = 1, limit = 20 } = query;
  const now = new Date();
  const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const baseWhere = {
    deletedAt: null,
    userRoles: {
      none: {
        role: { name: 'ADMIN' },
      },
    },
  };

  if (businessId) {
    baseWhere.businessMembers = {
      some: { businessId: Number(businessId) },
    };
  }

  const andClauses = [];

  if (search) {
    andClauses.push({
      OR: [
        { name: { contains: search } },
        { email: { contains: search } },
        { businessMembers: { some: { business: { name: { contains: search } } } } },
      ],
    });
  }

  if (status && status !== 'all') {
    if (status === 'expired') {
      andClauses.push({
        OR: [{ status: 'expired' }, { status: 'active', subscriptionEndDate: { lt: now } }],
      });
    } else if (status === 'active') {
      andClauses.push({ status: 'active', subscriptionEndDate: { gte: now } });
    } else {
      andClauses.push({ status });
    }
  }

  if (paymentStatus && paymentStatus !== 'all') {
    andClauses.push({ paymentStatus });
  }

  if (expiringSoon === 'true') {
    andClauses.push({
      status: 'active',
      subscriptionEndDate: { gte: now, lte: sevenDaysFromNow },
    });
  }

  const where = andClauses.length > 0 ? { ...baseWhere, AND: andClauses } : { ...baseWhere };
  const skip = (Number(page) - 1) * Number(limit);

  const [
    users,
    total,
    activeCount,
    expiredCount,
    suspendedCount,
    expiringSoonCount,
    paidCount,
    unpaidCount,
    partialCount,
    financialAgg,
  ] = await Promise.all([
    prisma.user.findMany({
      where,
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: Number(limit),
    }),
    prisma.user.count({ where }),
    prisma.user.count({
      where: { ...baseWhere, status: 'active', subscriptionEndDate: { gte: now } },
    }),
    prisma.user.count({
      where: {
        ...baseWhere,
        OR: [{ status: 'expired' }, { status: 'active', subscriptionEndDate: { lt: now } }],
      },
    }),
    prisma.user.count({ where: { ...baseWhere, status: 'suspended' } }),
    prisma.user.count({
      where: {
        ...baseWhere,
        status: 'active',
        subscriptionEndDate: { gte: now, lte: sevenDaysFromNow },
      },
    }),
    prisma.user.count({ where: { ...baseWhere, paymentStatus: 'paid' } }),
    prisma.user.count({ where: { ...baseWhere, paymentStatus: 'unpaid' } }),
    prisma.user.count({ where: { ...baseWhere, paymentStatus: 'partial' } }),
    prisma.user.aggregate({
      where: baseWhere,
      _sum: {
        subscriptionAmount: true,
        paidAmount: true,
      },
    }),
  ]);

  const totalBilled = Number(financialAgg._sum.subscriptionAmount || 0);
  const totalCollected = Number(financialAgg._sum.paidAmount || 0);

  return {
    data: users.map((u) => formatUserRecord(u, now)),
    pagination: {
      page: Number(page),
      limit: Number(limit),
      total,
      totalPages: Math.max(1, Math.ceil(total / Number(limit))),
    },
    summary: {
      total: activeCount + expiredCount + suspendedCount,
      active: activeCount,
      expired: expiredCount,
      suspended: suspendedCount,
      expiringSoon: expiringSoonCount,
      paidUsers: paidCount,
      unpaidUsers: unpaidCount,
      partialUsers: partialCount,
      totalBilled,
      totalCollected,
      totalPending: Math.max(0, totalBilled - totalCollected),
    },
  };
};

const getUserDetails = async (targetUserId) => {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: {
      userRoles: { include: { role: true } },
      businessMembers: { include: { business: true } },
      creator: { select: { id: true, name: true, email: true } },
    },
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const [activityLogs, payments] = await Promise.all([
    prisma.adminActivityLog.findMany({
      where: { targetUserId },
      include: {
        admin: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
    prisma.subscriptionPayment.findMany({
      where: { userId: targetUserId },
      include: {
        business: { select: { id: true, name: true } },
        admin: { select: { id: true, name: true, email: true } },
      },
      orderBy: { paymentDate: 'desc' },
      take: 100,
    }),
  ]);

  return {
    user: {
      ...formatUserRecord(user),
      createdByAdmin: user.creator || null,
    },
    payments: payments.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      plan: p.plan,
      paymentMethod: p.paymentMethod,
      referenceNo: p.referenceNo,
      notes: p.notes,
      paymentDate: p.paymentDate,
      organisation: p.business,
      recordedBy: p.admin || { name: 'System' },
    })),
    activityLogs: activityLogs.map((log) => ({
      id: log.id,
      action: log.action,
      oldValues: log.oldValues,
      newValues: log.newValues,
      ipAddress: log.ipAddress,
      userAgent: log.userAgent,
      createdAt: log.createdAt,
      admin: log.admin ? { id: log.admin.id, name: log.admin.name, email: log.admin.email } : { name: 'System / Cron' },
    })),
  };
};

const updateSubscription = async (targetUserId, payload, adminId, req) => {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: {
      userRoles: { include: { role: true } },
      businessMembers: { include: { business: true } },
    },
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const nextStart = payload.subscriptionStartDate
    ? toIstStartOfDayUtc(payload.subscriptionStartDate)
    : user.subscriptionStartDate;
  const nextEnd = payload.subscriptionEndDate
    ? toIstEndOfDayUtc(payload.subscriptionEndDate)
    : user.subscriptionEndDate;
  const nextPlan = payload.plan !== undefined ? payload.plan : user.plan;
  const nextAmount =
    payload.subscriptionAmount !== undefined
      ? Number(payload.subscriptionAmount)
      : Number(user.subscriptionAmount || 0);

  if (nextStart && nextEnd && nextEnd.getTime() < nextStart.getTime()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Subscription end date cannot be earlier than start date');
  }

  const now = new Date();
  let nextStatus = user.status;
  let nextTokenVersion = user.tokenVersion;
  let nextLastLogoutAt = user.lastLogoutAt;

  if (nextEnd && nextEnd.getTime() < now.getTime() && user.status === 'active') {
    nextStatus = 'expired';
    nextTokenVersion += 1;
    nextLastLogoutAt = now;
  } else if (nextEnd && nextEnd.getTime() > now.getTime() && user.status === 'expired') {
    nextStatus = 'active';
  }

  const currentPaid = Number(user.paidAmount || 0);
  let nextPayStatus = user.paymentStatus;
  if (payload.subscriptionAmount !== undefined) {
    if (nextAmount > 0) {
      nextPayStatus = currentPaid >= nextAmount ? 'paid' : currentPaid > 0 ? 'partial' : 'unpaid';
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        subscriptionStartDate: nextStart,
        subscriptionEndDate: nextEnd,
        plan: nextPlan,
        status: nextStatus,
        subscriptionAmount: nextAmount,
        paymentStatus: nextPayStatus,
        tokenVersion: nextTokenVersion,
        lastLogoutAt: nextLastLogoutAt,
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'SUBSCRIPTION_UPDATED',
      targetUserId,
      adminId,
      oldValues: {
        plan: user.plan,
        status: user.status,
        subscriptionAmount: Number(user.subscriptionAmount || 0),
        subscriptionStartDate: user.subscriptionStartDate,
        subscriptionEndDate: user.subscriptionEndDate,
      },
      newValues: {
        plan: u.plan,
        status: u.status,
        subscriptionAmount: Number(u.subscriptionAmount || 0),
        subscriptionStartDate: u.subscriptionStartDate,
        subscriptionEndDate: u.subscriptionEndDate,
      },
      req,
    });

    return u;
  });

  if (nextStatus === 'expired' && user.status === 'active') {
    await disconnectUserSockets(targetUserId, {
      code: 'SUBSCRIPTION_EXPIRED',
      message: 'Your subscription has expired. Contact administrator.',
    }).catch(() => {});
  }

  return formatUserRecord(updated);
};

const renewSubscription = async (targetUserId, payload, adminId, req) => {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: {
      userRoles: { include: { role: true } },
      businessMembers: { include: { business: true } },
    },
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const nextEnd = toIstEndOfDayUtc(payload.subscriptionEndDate);
  const now = new Date();
  if (!nextEnd || nextEnd.getTime() <= now.getTime()) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Renewal end date must be in the future');
  }

  const nextPlan = payload.plan || user.plan || 'monthly';
  const renewalFee = Math.max(0, Number(payload.subscriptionAmount || 0));
  let renewalPaid = Math.max(0, Number(payload.paidAmount || 0));
  if (payload.paymentStatus === 'paid' && renewalPaid === 0 && renewalFee > 0) {
    renewalPaid = renewalFee;
  }

  const newTotalBilled = Number(user.subscriptionAmount || 0) + renewalFee;
  const newTotalPaid = Number(user.paidAmount || 0) + renewalPaid;

  let nextPaymentStatus = user.paymentStatus;
  if (payload.paymentStatus !== undefined || renewalFee > 0 || renewalPaid > 0) {
    if (renewalFee > 0) {
      if (renewalPaid >= renewalFee) nextPaymentStatus = 'paid';
      else if (renewalPaid > 0 || newTotalPaid > 0) nextPaymentStatus = 'partial';
      else nextPaymentStatus = 'unpaid';
    } else if (payload.paymentStatus) {
      nextPaymentStatus = payload.paymentStatus;
    }
  }

  const primaryBusinessId = user.businessMembers?.[0]?.businessId || null;

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        subscriptionEndDate: nextEnd,
        plan: nextPlan,
        status: 'active',
        subscriptionAmount: newTotalBilled,
        paidAmount: newTotalPaid,
        paymentStatus: nextPaymentStatus,
        ...(renewalPaid > 0 && {
          paymentMethod: payload.paymentMethod || 'UPI',
          paymentReference: payload.paymentReference || null,
          lastPaymentDate: now,
        }),
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    if (renewalPaid > 0) {
      await tx.subscriptionPayment.create({
        data: {
          userId: targetUserId,
          businessId: primaryBusinessId,
          recordedBy: adminId,
          plan: nextPlan,
          amount: renewalPaid,
          paymentMethod: payload.paymentMethod || 'UPI',
          referenceNo: payload.paymentReference || null,
          notes: payload.paymentNotes || 'Subscription renewal payment',
          paymentDate: now,
        },
      });
    }

    await createActivityLog(tx, {
      action: 'SUBSCRIPTION_RENEWED',
      targetUserId,
      adminId,
      oldValues: {
        status: user.status,
        plan: user.plan,
        subscriptionEndDate: user.subscriptionEndDate,
        paymentStatus: user.paymentStatus,
        paidAmount: Number(user.paidAmount || 0),
      },
      newValues: {
        status: u.status,
        plan: u.plan,
        subscriptionEndDate: u.subscriptionEndDate,
        paymentStatus: u.paymentStatus,
        renewalFee,
        renewalPaid,
        paidAmount: Number(u.paidAmount || 0),
      },
      req,
    });

    return u;
  });

  return formatUserRecord(updated);
};

const recordUserPayment = async (targetUserId, payload, adminId, req) => {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: {
      userRoles: { include: { role: true } },
      businessMembers: { include: { business: true } },
    },
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const amount = Number(payload.amount);
  const payDate = payload.paymentDate ? new Date(payload.paymentDate) : new Date();
  const nextSubAmount =
    payload.subscriptionAmount !== undefined
      ? Number(payload.subscriptionAmount)
      : Number(user.subscriptionAmount || 0);
  const nextPaidAmount = Number(user.paidAmount || 0) + amount;

  let nextPayStatus = 'paid';
  if (nextSubAmount > 0) {
    if (nextPaidAmount >= nextSubAmount) nextPayStatus = 'paid';
    else nextPayStatus = 'partial';
  }

  const businessId = payload.businessId || user.businessMembers?.[0]?.businessId || null;

  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.subscriptionPayment.create({
      data: {
        userId: targetUserId,
        businessId,
        recordedBy: adminId,
        plan: user.plan,
        amount,
        paymentMethod: payload.paymentMethod || 'UPI',
        referenceNo: payload.referenceNo || null,
        notes: payload.notes || null,
        paymentDate: payDate,
      },
    });

    const updatedUser = await tx.user.update({
      where: { id: targetUserId },
      data: {
        subscriptionAmount: nextSubAmount,
        paidAmount: nextPaidAmount,
        paymentStatus: nextPayStatus,
        paymentMethod: payload.paymentMethod || 'UPI',
        paymentReference: payload.referenceNo || null,
        lastPaymentDate: payDate,
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'PAYMENT_RECORDED',
      targetUserId,
      adminId,
      oldValues: {
        paymentStatus: user.paymentStatus,
        paidAmount: Number(user.paidAmount || 0),
        subscriptionAmount: Number(user.subscriptionAmount || 0),
      },
      newValues: {
        paymentId: payment.id,
        amountAdded: amount,
        paymentMethod: payment.paymentMethod,
        referenceNo: payment.referenceNo,
        paymentStatus: nextPayStatus,
        paidAmount: nextPaidAmount,
        subscriptionAmount: nextSubAmount,
      },
      req,
    });

    return { payment, updatedUser };
  });

  return {
    user: formatUserRecord(result.updatedUser),
    payment: {
      id: result.payment.id,
      amount: Number(result.payment.amount),
      paymentMethod: result.payment.paymentMethod,
      referenceNo: result.payment.referenceNo,
      notes: result.payment.notes,
      paymentDate: result.payment.paymentDate,
    },
  };
};

const updateUserPaymentStatus = async (targetUserId, payload, adminId, req) => {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: {
      userRoles: { include: { role: true } },
      businessMembers: { include: { business: true } },
    },
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const nextSubAmount =
    payload.subscriptionAmount !== undefined
      ? Number(payload.subscriptionAmount)
      : Number(user.subscriptionAmount || 0);
  const currentPaid = Number(user.paidAmount || 0);
  let nextPaidAmount =
    payload.paidAmount !== undefined ? Number(payload.paidAmount) : currentPaid;

  if (payload.paymentStatus === 'paid' && payload.paidAmount === undefined && nextSubAmount > currentPaid) {
    nextPaidAmount = nextSubAmount;
  } else if (payload.paymentStatus === 'unpaid' && payload.paidAmount === undefined) {
    nextPaidAmount = 0;
  }

  const delta = nextPaidAmount - currentPaid;
  const now = new Date();
  const businessId = user.businessMembers?.[0]?.businessId || null;

  const updatedUser = await prisma.$transaction(async (tx) => {
    if (delta > 0) {
      await tx.subscriptionPayment.create({
        data: {
          userId: targetUserId,
          businessId,
          recordedBy: adminId,
          plan: user.plan,
          amount: delta,
          paymentMethod: payload.paymentMethod || 'CASH',
          referenceNo: payload.referenceNo || null,
          notes: payload.notes || 'Marked paid by administrator',
          paymentDate: now,
        },
      });
    }

    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        paymentStatus: payload.paymentStatus,
        subscriptionAmount: nextSubAmount,
        paidAmount: nextPaidAmount,
        ...(delta > 0 && {
          paymentMethod: payload.paymentMethod || 'CASH',
          paymentReference: payload.referenceNo || null,
          lastPaymentDate: now,
        }),
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'PAYMENT_STATUS_UPDATED',
      targetUserId,
      adminId,
      oldValues: {
        paymentStatus: user.paymentStatus,
        subscriptionAmount: Number(user.subscriptionAmount || 0),
        paidAmount: currentPaid,
      },
      newValues: {
        paymentStatus: u.paymentStatus,
        subscriptionAmount: Number(u.subscriptionAmount || 0),
        paidAmount: Number(u.paidAmount || 0),
      },
      req,
    });

    return u;
  });

  return formatUserRecord(updatedUser);
};

const listSubscriptionPayments = async (query = {}) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
  const where = {};

  if (query.businessId) where.businessId = Number(query.businessId);
  if (query.userId) where.userId = Number(query.userId);
  if (query.search) {
    where.OR = [
      { referenceNo: { contains: String(query.search) } },
      { user: { name: { contains: String(query.search) } } },
      { user: { email: { contains: String(query.search) } } },
      { business: { name: { contains: String(query.search) } } },
    ];
  }

  const [payments, total, totalAgg] = await Promise.all([
    prisma.subscriptionPayment.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, paymentStatus: true } },
        business: { select: { id: true, name: true } },
        admin: { select: { id: true, name: true, email: true } },
      },
      orderBy: { paymentDate: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.subscriptionPayment.count({ where }),
    prisma.subscriptionPayment.aggregate({
      where,
      _sum: { amount: true },
    }),
  ]);

  return {
    data: payments.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      plan: p.plan,
      paymentMethod: p.paymentMethod,
      referenceNo: p.referenceNo,
      notes: p.notes,
      paymentDate: p.paymentDate,
      user: p.user,
      organisation: p.business,
      recordedBy: p.admin || { name: 'System' },
    })),
    totalCollected: Number(totalAgg._sum.amount || 0),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

const forceLogoutUser = async (targetUserId, adminId, req) => {
  const user = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        tokenVersion: { increment: 1 },
        lastLogoutAt: now,
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'FORCE_LOGOUT',
      targetUserId,
      adminId,
      oldValues: { tokenVersion: user.tokenVersion },
      newValues: { tokenVersion: u.tokenVersion, lastLogoutAt: now.toISOString() },
      req,
    });

    return u;
  });

  await disconnectUserSockets(targetUserId, {
    code: 'SESSION_REVOKED',
    message: 'You were signed out by an administrator.',
  }).catch(() => {});

  return formatUserRecord(updated);
};

const suspendUser = async (targetUserId, adminId, req) => {
  const user = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        status: 'suspended',
        tokenVersion: { increment: 1 },
        lastLogoutAt: now,
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'USER_SUSPENDED',
      targetUserId,
      adminId,
      oldValues: { status: user.status, tokenVersion: user.tokenVersion },
      newValues: { status: 'suspended', tokenVersion: u.tokenVersion, lastLogoutAt: now.toISOString() },
      req,
    });

    return u;
  });

  await disconnectUserSockets(targetUserId, {
    code: 'ACCOUNT_SUSPENDED',
    message: 'Your account has been suspended by an administrator.',
  }).catch(() => {});

  return formatUserRecord(updated);
};

const reactivateUser = async (targetUserId, adminId, req) => {
  const user = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (isSubscriptionExpired(user.subscriptionEndDate)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Cannot reactivate because the subscription end date has already passed. Use Renew Subscription instead.',
      'SUBSCRIPTION_EXPIRED'
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        status: 'active',
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'USER_REACTIVATED',
      targetUserId,
      adminId,
      oldValues: { status: user.status },
      newValues: { status: 'active' },
      req,
    });

    return u;
  });

  return formatUserRecord(updated);
};

const resetUserPassword = async (targetUserId, payload, adminId, req) => {
  const user = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  const tempPassword =
    payload?.tempPassword && payload.tempPassword.trim().length > 0
      ? payload.tempPassword.trim()
      : generateTempPassword(12);
  const hashedPassword = await hashPassword(tempPassword);
  const now = new Date();

  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.user.update({
      where: { id: targetUserId },
      data: {
        password: hashedPassword,
        mustChangePassword: true,
        tokenVersion: { increment: 1 },
        lastLogoutAt: now,
      },
      include: {
        userRoles: { include: { role: true } },
        businessMembers: { include: { business: true } },
      },
    });

    await createActivityLog(tx, {
      action: 'PASSWORD_RESET',
      targetUserId,
      adminId,
      oldValues: { mustChangePassword: user.mustChangePassword, tokenVersion: user.tokenVersion },
      newValues: { mustChangePassword: true, tokenVersion: u.tokenVersion },
      req,
    });

    return u;
  });

  await disconnectUserSockets(targetUserId, {
    code: 'SESSION_REVOKED',
    message: 'Your password was reset by an administrator. Please sign in with your new temporary password.',
  }).catch(() => {});

  return {
    user: formatUserRecord(updated),
    temporaryPassword: tempPassword,
  };
};

const softDeleteUser = async (targetUserId, adminId, req) => {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: { userRoles: { include: { role: true } } },
  });

  if (!user || user.deletedAt) {
    throw new ApiError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user.userRoles.some((ur) => ur.role.name === 'ADMIN')) {
    throw new ApiError(httpStatus.FORBIDDEN, 'Cannot delete an administrator account');
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: targetUserId },
      data: {
        deletedAt: now,
        status: 'suspended',
        tokenVersion: { increment: 1 },
        lastLogoutAt: now,
      },
    });

    await createActivityLog(tx, {
      action: 'USER_DELETED',
      targetUserId,
      adminId,
      oldValues: { status: user.status, deletedAt: null },
      newValues: { status: 'suspended', deletedAt: now.toISOString() },
      req,
    });
  });

  await disconnectUserSockets(targetUserId, {
    code: 'ACCOUNT_DELETED',
    message: 'Your account has been deactivated.',
  }).catch(() => {});

  return { id: targetUserId, deletedAt: now };
};

const listAdminActivityLogs = async (query) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const where = {};

  if (query.action) {
    where.action = String(query.action);
  }
  if (query.targetUserId) {
    where.targetUserId = Number(query.targetUserId);
  }

  const [logs, total] = await Promise.all([
    prisma.adminActivityLog.findMany({
      where,
      include: {
        admin: { select: { id: true, name: true, email: true } },
        targetUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.adminActivityLog.count({ where }),
  ]);

  return {
    data: logs.map((l) => ({
      id: l.id,
      action: l.action,
      oldValues: l.oldValues,
      newValues: l.newValues,
      ipAddress: l.ipAddress,
      userAgent: l.userAgent,
      createdAt: l.createdAt,
      admin: l.admin || { name: 'System / Cron', email: '' },
      targetUser: l.targetUser || null,
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export default {
  onboardUser,
  listUsers,
  getUserDetails,
  updateSubscription,
  renewSubscription,
  recordUserPayment,
  updateUserPaymentStatus,
  listSubscriptionPayments,
  forceLogoutUser,
  suspendUser,
  reactivateUser,
  resetUserPassword,
  softDeleteUser,
  listAdminActivityLogs,
};
