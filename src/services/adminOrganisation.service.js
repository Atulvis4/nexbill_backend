import prisma from '../config/prisma.js';
import httpStatus from '../config/constants.js';
import ApiError from '../utils/ApiError.js';
import { isSubscriptionExpired, getDaysRemaining } from '../utils/subscriptionTime.js';

const extractClientIp = (req) => {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req?.ip || req?.socket?.remoteAddress || null;
};

const createOrganisation = async (payload, adminId, req) => {
  const org = await prisma.$transaction(async (tx) => {
    const created = await tx.business.create({
      data: {
        name: payload.name,
        email: payload.email || null,
        phone: payload.phone || null,
        gstin: payload.gstin || null,
        billingAddress: payload.billingAddress || null,
        state: payload.state || null,
        businessType: payload.businessType || null,
      },
    });

    await tx.adminActivityLog.create({
      data: {
        action: 'ORGANISATION_CREATED',
        targetUserId: null,
        adminId,
        oldValues: null,
        newValues: {
          businessId: created.id,
          name: created.name,
          email: created.email,
          phone: created.phone,
          gstin: created.gstin,
        },
        ipAddress: extractClientIp(req),
        userAgent: req?.headers?.['user-agent']?.slice(0, 255) || null,
      },
    });

    return created;
  });

  return org;
};

const updateOrganisation = async (businessId, payload, adminId, req) => {
  const existing = await prisma.business.findUnique({ where: { id: businessId } });
  if (!existing) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Organisation not found');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const b = await tx.business.update({
      where: { id: businessId },
      data: {
        ...(payload.name !== undefined && { name: payload.name }),
        ...(payload.email !== undefined && { email: payload.email || null }),
        ...(payload.phone !== undefined && { phone: payload.phone || null }),
        ...(payload.gstin !== undefined && { gstin: payload.gstin || null }),
        ...(payload.billingAddress !== undefined && { billingAddress: payload.billingAddress || null }),
        ...(payload.state !== undefined && { state: payload.state || null }),
        ...(payload.businessType !== undefined && { businessType: payload.businessType || null }),
      },
    });

    await tx.adminActivityLog.create({
      data: {
        action: 'ORGANISATION_UPDATED',
        targetUserId: null,
        adminId,
        oldValues: {
          businessId,
          name: existing.name,
          phone: existing.phone,
          gstin: existing.gstin,
        },
        newValues: {
          businessId,
          name: b.name,
          phone: b.phone,
          gstin: b.gstin,
        },
        ipAddress: extractClientIp(req),
        userAgent: req?.headers?.['user-agent']?.slice(0, 255) || null,
      },
    });

    return b;
  });

  return updated;
};

const listOrganisations = async (query = {}) => {
  const { search } = query;
  const now = new Date();
  const where = {};

  if (search) {
    where.OR = [
      { name: { contains: String(search) } },
      { email: { contains: String(search) } },
      { phone: { contains: String(search) } },
      { gstin: { contains: String(search) } },
    ];
  }

  const [orgs, total] = await Promise.all([
    prisma.business.findMany({
      where,
      include: {
        members: {
          where: {
            user: {
              deletedAt: null,
              userRoles: { none: { role: { name: 'ADMIN' } } },
            },
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                status: true,
                subscriptionEndDate: true,
                paymentStatus: true,
                subscriptionAmount: true,
                paidAmount: true,
              },
            },
          },
        },
        subscriptionPayments: {
          select: {
            amount: true,
          },
        },
        _count: {
          select: {
            salesInvoices: true,
            parties: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.business.count({ where }),
  ]);

  const mapped = orgs.map((org) => {
    let activeUsers = 0;
    let expiredUsers = 0;
    let suspendedUsers = 0;
    let paidUsers = 0;
    let unpaidUsers = 0;
    let totalBilled = 0;
    let totalPaidFromUsers = 0;

    for (const m of org.members) {
      const u = m.user;
      if (!u) continue;
      const effStatus =
        u.status === 'active' && u.subscriptionEndDate && isSubscriptionExpired(u.subscriptionEndDate, now)
          ? 'expired'
          : u.status;

      if (effStatus === 'active') activeUsers += 1;
      else if (effStatus === 'expired') expiredUsers += 1;
      else if (effStatus === 'suspended') suspendedUsers += 1;

      if (u.paymentStatus === 'paid') paidUsers += 1;
      else unpaidUsers += 1;

      totalBilled += Number(u.subscriptionAmount || 0);
      totalPaidFromUsers += Number(u.paidAmount || 0);
    }

    const totalLedgerCollected = org.subscriptionPayments.reduce(
      (sum, p) => sum + Number(p.amount || 0),
      0
    );
    const totalPaid = Math.max(totalPaidFromUsers, totalLedgerCollected);
    const totalUnpaid = Math.max(0, totalBilled - totalPaidFromUsers);

    return {
      id: org.id,
      name: org.name,
      email: org.email || '',
      phone: org.phone || '',
      gstin: org.gstin || '',
      state: org.state || '',
      billingAddress: org.billingAddress || '',
      businessType: org.businessType || '',
      memberCount: org.members.length,
      activeUsers,
      expiredUsers,
      suspendedUsers,
      paidUsers,
      unpaidUsers,
      totalBilled,
      totalPaid,
      totalUnpaid,
      invoiceCount: org._count.salesInvoices,
      partyCount: org._count.parties,
      createdAt: org.createdAt,
    };
  });

  return { data: mapped, total };
};

const getOrganisationDetails = async (businessId) => {
  const now = new Date();
  const org = await prisma.business.findUnique({
    where: { id: businessId },
    include: {
      members: {
        where: {
          user: {
            deletedAt: null,
            userRoles: { none: { role: { name: 'ADMIN' } } },
          },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              status: true,
              plan: true,
              subscriptionStartDate: true,
              subscriptionEndDate: true,
              paymentStatus: true,
              subscriptionAmount: true,
              paidAmount: true,
              paymentMethod: true,
              paymentReference: true,
              lastPaymentDate: true,
              lastLoginAt: true,
              lastLogoutAt: true,
              mustChangePassword: true,
              tokenVersion: true,
              createdAt: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      },
      subscriptionPayments: {
        include: {
          user: { select: { id: true, name: true, email: true } },
          admin: { select: { id: true, name: true, email: true } },
        },
        orderBy: { paymentDate: 'desc' },
        take: 100,
      },
      _count: {
        select: {
          salesInvoices: true,
          parties: true,
        },
      },
    },
  });

  if (!org) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Organisation not found');
  }

  let totalBilled = 0;
  let totalPaid = 0;
  let activeUsers = 0;
  let expiredUsers = 0;
  let suspendedUsers = 0;

  const users = org.members.map((m) => {
    const u = m.user;
    const daysRemaining = getDaysRemaining(u.subscriptionEndDate, now);
    const effectiveStatus =
      u.status === 'active' && u.subscriptionEndDate && isSubscriptionExpired(u.subscriptionEndDate, now)
        ? 'expired'
        : u.status;

    if (effectiveStatus === 'active') activeUsers += 1;
    else if (effectiveStatus === 'expired') expiredUsers += 1;
    else if (effectiveStatus === 'suspended') suspendedUsers += 1;

    const subAmt = Number(u.subscriptionAmount || 0);
    const pAmt = Number(u.paidAmount || 0);
    totalBilled += subAmt;
    totalPaid += pAmt;

    return {
      id: u.id,
      name: u.name || '',
      email: u.email,
      businessRole: m.role,
      status: effectiveStatus,
      plan: u.plan || 'monthly',
      subscriptionStartDate: u.subscriptionStartDate,
      subscriptionEndDate: u.subscriptionEndDate,
      daysRemaining,
      expiringSoon: effectiveStatus === 'active' && daysRemaining >= 0 && daysRemaining <= 7,
      paymentStatus: u.paymentStatus,
      subscriptionAmount: subAmt,
      paidAmount: pAmt,
      balanceDue: Math.max(0, subAmt - pAmt),
      paymentMethod: u.paymentMethod || null,
      paymentReference: u.paymentReference || null,
      lastPaymentDate: u.lastPaymentDate,
      lastLoginAt: u.lastLoginAt,
      mustChangePassword: u.mustChangePassword,
      tokenVersion: u.tokenVersion,
      createdAt: u.createdAt,
      organisations: [{ id: org.id, name: org.name, role: m.role }],
    };
  });

  const payments = org.subscriptionPayments.map((p) => ({
    id: p.id,
    amount: Number(p.amount),
    plan: p.plan,
    paymentMethod: p.paymentMethod,
    referenceNo: p.referenceNo,
    notes: p.notes,
    paymentDate: p.paymentDate,
    user: p.user,
    recordedBy: p.admin || { name: 'System' },
  }));

  return {
    organisation: {
      id: org.id,
      name: org.name,
      email: org.email || '',
      phone: org.phone || '',
      gstin: org.gstin || '',
      state: org.state || '',
      billingAddress: org.billingAddress || '',
      businessType: org.businessType || '',
      invoiceCount: org._count.salesInvoices,
      partyCount: org._count.parties,
      createdAt: org.createdAt,
      summary: {
        totalUsers: users.length,
        activeUsers,
        expiredUsers,
        suspendedUsers,
        totalBilled,
        totalPaid,
        totalUnpaid: Math.max(0, totalBilled - totalPaid),
      },
    },
    users,
    payments,
  };
};

export default {
  createOrganisation,
  updateOrganisation,
  listOrganisations,
  getOrganisationDetails,
};
