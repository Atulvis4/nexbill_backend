import { Router } from 'express';
import adminController from '../controllers/admin.controller.js';
import validate from '../middlewares/validate.js';
import { loginLimiter } from '../middlewares/rateLimiter.js';
import {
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
} from '../validators/admin.validator.js';

const adminRoutes = Router();

// Public Admin Auth (rate-limited + validated)
adminRoutes.post('/auth/login', loginLimiter, validate(adminLoginSchema), adminController.login);

// Protected Admin Routes (ADMIN role enforced)
adminRoutes.use(adminController.authenticateAdmin);

adminRoutes.get('/auth/me', adminController.getMe);
adminRoutes.get('/dashboard/stats', adminController.getDashboardStats);

// Organisations Management (Multi-Organisation -> Multi-User)
adminRoutes.post('/organisations', validate(createOrganisationSchema), adminController.createOrganisation);
adminRoutes.get('/organisations', adminController.listOrganisations);
adminRoutes.get('/organisations/:id', validate(idParamSchema), adminController.getOrganisationDetails);
adminRoutes.patch('/organisations/:id', validate(updateOrganisationSchema), adminController.updateOrganisation);

// User, Subscription & Payment Access Management APIs
adminRoutes.post('/users', validate(onboardUserSchema), adminController.createUser);
adminRoutes.get('/users', validate(listUsersQuerySchema), adminController.listUsers);
adminRoutes.get('/users/:id', validate(idParamSchema), adminController.getUserDetails);
adminRoutes.patch('/users/:id/subscription', validate(updateSubscriptionSchema), adminController.updateUserSubscription);
adminRoutes.post('/users/:id/renew', validate(renewSubscriptionSchema), adminController.renewUserSubscription);
adminRoutes.post('/users/:id/payments', validate(recordPaymentSchema), adminController.recordUserPayment);
adminRoutes.patch('/users/:id/payment-status', validate(updatePaymentStatusSchema), adminController.updateUserPaymentStatus);
adminRoutes.post('/users/:id/force-logout', validate(idParamSchema), adminController.forceLogoutUser);
adminRoutes.post('/users/:id/suspend', validate(idParamSchema), adminController.suspendUser);
adminRoutes.post('/users/:id/reactivate', validate(idParamSchema), adminController.reactivateUser);
adminRoutes.post('/users/:id/reset-password', validate(resetPasswordByAdminSchema), adminController.resetUserPassword);
adminRoutes.delete('/users/:id', validate(idParamSchema), adminController.deleteUser);

adminRoutes.get('/plans', adminController.listPlans);
adminRoutes.get('/subscriptions', adminController.listSubscriptions);
adminRoutes.get('/payments', adminController.listPayments);
adminRoutes.get('/audit-logs', adminController.listAuditLogs);

export { adminRoutes };
export default adminRoutes;
