import rateLimit from 'express-rate-limit';
import env from '../config/env.js';
import httpStatus from '../config/constants.js';

// Base helper for consistent rate limiter responses
const createLimiter = ({ windowMs, limit, message, skip }) => {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    statusCode: httpStatus.TOO_MANY_REQUESTS,
    message: {
      success: false,
      message,
    },
    skip: skip || (() => (env.NODE_ENV === 'development' ? false : false)),
  });
};

// 1. Login Limiter: Max 15 attempts per 15 mins per IP (prevents brute-force)
export const loginLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  message: 'Too many login attempts. Please try again after 15 minutes.',
});

// 2. Forgot Password OTP Request Limiter: Max 5 requests per 15 mins
export const forgotPasswordLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: 'Too many OTP requests. Please wait 15 minutes before requesting again.',
});

// 3. Reset Password (Verify OTP) Limiter: Max 5 attempts per 15 mins
export const resetPasswordLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: 'Too many password reset attempts. Please wait 15 minutes before trying again.',
});

// 4. Change Password in Settings: Max 15 attempts per 15 mins
export const changePasswordLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  message: 'Too many password change attempts. Please try again later.',
});

// 5. Heavy Backup / File Upload Limiter: Max 20 uploads per hour
export const backupUploadLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  message: 'Hourly upload limit reached. Please wait before uploading another backup.',
});

// 6. Reports & Heavy Aggregations Limiter: Generous limit with development bypass
export const reportsLimiter = createLimiter({
  windowMs: 60 * 1000,
  limit: env.NODE_ENV === 'development' ? 5000 : 300,
  message: 'Report query rate limit reached. Please slow down and try again shortly.',
  skip: () => env.NODE_ENV === 'development',
});

// 7. General API Limiter: High capacity for smooth UI browsing & scrolling
export const apiLimiter = createLimiter({
  windowMs: env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000,
  limit: env.NODE_ENV === 'development' ? 10000 : (env.RATE_LIMIT_MAX || 3000),
  message: 'Too many requests from this IP. Please try again later.',
  skip: () => env.NODE_ENV === 'development',
});

export default apiLimiter;
