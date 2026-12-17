import jwt from 'jsonwebtoken';
import env from '../config/env.js';

/**
 * Parses duration strings like '15m', '7d', '1h', '3600' into seconds.
 */
export const parseDurationToSeconds = (duration, fallbackSeconds = 900) => {
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    return Math.max(1, Math.floor(duration));
  }
  if (typeof duration !== 'string') return fallbackSeconds;
  const trimmed = duration.trim();
  const match = /^(\d+)\s*(s|m|h|d)?$/i.exec(trimmed);
  if (!match) return fallbackSeconds;
  const value = Number(match[1]);
  const unit = (match[2] || 's').toLowerCase();
  const multipliers = { s: 1, m: 60, h: 3600, d: 86400 };
  return Math.max(1, value * (multipliers[unit] || 1));
};

const getRefreshSecret = () => env.JWT_REFRESH_SECRET || env.JWT_SECRET;

/**
 * Computes JWT expiration in seconds so it never exceeds subscriptionEndDate.
 * Returns null if subscriptionEndDate is already in the past.
 */
export const computeBoundedTtlSeconds = (desiredDuration, subscriptionEndDate) => {
  const desiredSeconds = parseDurationToSeconds(desiredDuration, 900);
  if (!subscriptionEndDate) return desiredSeconds;
  const remainingSeconds = Math.floor((new Date(subscriptionEndDate).getTime() - Date.now()) / 1000);
  if (remainingSeconds <= 0) return null;
  return Math.min(desiredSeconds, remainingSeconds);
};

const signToken = (payload, expiresIn = env.JWT_ACCESS_EXPIRES_IN || '15m') =>
  jwt.sign(payload, env.JWT_SECRET, { expiresIn });

const verifyToken = (token) => jwt.verify(token, env.JWT_SECRET);

const signAccessToken = ({ userId, tokenVersion = 0, subscriptionEndDate = null }) => {
  const ttlSeconds = computeBoundedTtlSeconds(env.JWT_ACCESS_EXPIRES_IN || '15m', subscriptionEndDate);
  if (ttlSeconds === null) return null;

  return jwt.sign(
    {
      id: userId,
      userId,
      tokenVersion,
      type: 'access',
    },
    env.JWT_SECRET,
    { expiresIn: ttlSeconds }
  );
};

const signRefreshToken = ({ userId, tokenVersion = 0, subscriptionEndDate = null }) => {
  const ttlSeconds = computeBoundedTtlSeconds(env.JWT_REFRESH_EXPIRES_IN || '7d', subscriptionEndDate);
  if (ttlSeconds === null) return null;

  return jwt.sign(
    {
      id: userId,
      userId,
      tokenVersion,
      type: 'refresh',
    },
    getRefreshSecret(),
    { expiresIn: ttlSeconds }
  );
};

const verifyRefreshToken = (token) => jwt.verify(token, getRefreshSecret());

export {
  signToken,
  verifyToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
};
