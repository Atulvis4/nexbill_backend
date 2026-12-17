import { z } from 'zod';

const dateStringSchema = z
  .string()
  .trim()
  .refine((val) => !Number.isNaN(Date.parse(val)), { message: 'Invalid date format' });

const idParamSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid ID'),
  }),
});

const adminLoginSchema = z.object({
  body: z.object({
    email: z.string().trim().email('Valid email is required').toLowerCase(),
    password: z.string().min(1, 'Password is required'),
  }),
});

const createOrganisationSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, 'Organisation name must be at least 2 characters').max(150),
    email: z.string().trim().email('Invalid email').toLowerCase().optional().or(z.literal('')),
    phone: z.string().trim().max(25).optional().or(z.literal('')),
    gstin: z.string().trim().max(25).optional().or(z.literal('')),
    billingAddress: z.string().trim().max(500).optional().or(z.literal('')),
    state: z.string().trim().max(100).optional().or(z.literal('')),
    businessType: z.string().trim().max(80).optional().or(z.literal('')),
  }),
});

const updateOrganisationSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid organisation ID'),
  }),
  body: z.object({
    name: z.string().trim().min(2).max(150).optional(),
    email: z.string().trim().email().toLowerCase().optional().or(z.literal('')),
    phone: z.string().trim().max(25).optional().or(z.literal('')),
    gstin: z.string().trim().max(25).optional().or(z.literal('')),
    billingAddress: z.string().trim().max(500).optional().or(z.literal('')),
    state: z.string().trim().max(100).optional().or(z.literal('')),
    businessType: z.string().trim().max(80).optional().or(z.literal('')),
  }),
});

const onboardUserSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
      email: z.string().trim().email('Valid email address is required').toLowerCase(),
      // Organisation-first: attach to existing businessId OR fallback to creating new businessName
      businessId: z.coerce.number().int().positive().optional(),
      businessRole: z.enum(['OWNER', 'ADMIN', 'STAFF']).optional().default('OWNER'),
      businessName: z.string().trim().min(2).max(150).optional(),
      businessPhone: z.string().trim().max(25).optional().or(z.literal('')),
      businessGstin: z.string().trim().max(25).optional().or(z.literal('')),
      businessAddress: z.string().trim().max(500).optional().or(z.literal('')),
      businessState: z.string().trim().max(100).optional().or(z.literal('')),
      businessType: z.string().trim().max(80).optional().or(z.literal('')),
      plan: z.string().trim().min(1).max(60).default('monthly'),
      subscriptionStartDate: dateStringSchema.optional(),
      subscriptionEndDate: dateStringSchema,
      password: z.string().min(6, 'Password must be at least 6 characters').max(128).optional().or(z.literal('')),
      mustChangePassword: z.boolean().optional().default(true),
      // Payment tracking fields
      paymentStatus: z.enum(['paid', 'unpaid', 'partial']).optional().default('unpaid'),
      subscriptionAmount: z.coerce.number().min(0).optional().default(0),
      paidAmount: z.coerce.number().min(0).optional().default(0),
      paymentMethod: z.string().trim().max(40).optional().default('UPI'),
      paymentReference: z.string().trim().max(120).optional().or(z.literal('')),
      paymentNotes: z.string().trim().max(500).optional().or(z.literal('')),
    })
    .refine((data) => Boolean(data.businessId) || Boolean(data.businessName), {
      message: 'Please select an existing Organisation or provide a new Business Name',
      path: ['businessId'],
    }),
});

const listUsersQuerySchema = z.object({
  query: z.object({
    search: z.string().trim().optional(),
    status: z.enum(['all', 'active', 'expired', 'suspended']).optional(),
    paymentStatus: z.enum(['all', 'paid', 'unpaid', 'partial']).optional(),
    businessId: z.coerce.number().int().positive().optional(),
    expiringSoon: z.enum(['true', 'false']).optional(),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
});

const updateSubscriptionSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid user ID'),
  }),
  body: z
    .object({
      subscriptionStartDate: dateStringSchema.optional(),
      subscriptionEndDate: dateStringSchema.optional(),
      plan: z.string().trim().min(1).max(60).optional(),
      subscriptionAmount: z.coerce.number().min(0).optional(),
    })
    .refine(
      (data) =>
        data.subscriptionStartDate !== undefined ||
        data.subscriptionEndDate !== undefined ||
        data.plan !== undefined ||
        data.subscriptionAmount !== undefined,
      { message: 'At least one subscription field must be provided' }
    ),
});

const renewSubscriptionSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid user ID'),
  }),
  body: z.object({
    subscriptionEndDate: dateStringSchema,
    plan: z.string().trim().min(1).max(60).optional(),
    subscriptionAmount: z.coerce.number().min(0).optional(),
    paymentStatus: z.enum(['paid', 'unpaid', 'partial']).optional(),
    paidAmount: z.coerce.number().min(0).optional(),
    paymentMethod: z.string().trim().max(40).optional(),
    paymentReference: z.string().trim().max(120).optional().or(z.literal('')),
    paymentNotes: z.string().trim().max(500).optional().or(z.literal('')),
  }),
});

const recordPaymentSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid user ID'),
  }),
  body: z.object({
    amount: z.coerce.number().positive('Payment amount must be greater than 0'),
    paymentMethod: z.string().trim().min(1).max(40).default('UPI'),
    referenceNo: z.string().trim().max(120).optional().or(z.literal('')),
    notes: z.string().trim().max(500).optional().or(z.literal('')),
    paymentDate: dateStringSchema.optional(),
    subscriptionAmount: z.coerce.number().min(0).optional(),
    businessId: z.coerce.number().int().positive().optional(),
  }),
});

const updatePaymentStatusSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid user ID'),
  }),
  body: z.object({
    paymentStatus: z.enum(['paid', 'unpaid', 'partial']),
    subscriptionAmount: z.coerce.number().min(0).optional(),
    paidAmount: z.coerce.number().min(0).optional(),
    paymentMethod: z.string().trim().max(40).optional(),
    referenceNo: z.string().trim().max(120).optional().or(z.literal('')),
    notes: z.string().trim().max(500).optional().or(z.literal('')),
  }),
});

const resetPasswordByAdminSchema = z.object({
  params: z.object({
    id: z.coerce.number().int().positive('Invalid user ID'),
  }),
  body: z
    .object({
      tempPassword: z.string().min(6).max(128).optional().or(z.literal('')),
    })
    .optional(),
});

export {
  idParamSchema,
  adminLoginSchema,
  createOrganisationSchema,
  updateOrganisationSchema,
  onboardUserSchema,
  listUsersQuerySchema,
  updateSubscriptionSchema,
  renewSubscriptionSchema,
  recordPaymentSchema,
  updatePaymentStatusSchema,
  resetPasswordByAdminSchema,
};
