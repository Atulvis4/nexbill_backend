import env from '../config/env.js';
import logger from '../utils/logger.js';
import ApiError from '../utils/ApiError.js';
import httpStatus from '../config/constants.js';

/**
 * WhatsApp Business Cloud API Integration Service
 * Configured via environment variables:
 * - WHATSAPP_API_URL (default: https://graph.facebook.com/v19.0)
 * - WHATSAPP_PHONE_NUMBER_ID
 * - WHATSAPP_ACCESS_TOKEN
 * - WHATSAPP_BUSINESS_ACCOUNT_ID
 */

const WHATSAPP_API_URL = process.env.WHATSAPP_API_URL || 'https://graph.facebook.com/v19.0';
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || '';

/**
 * Clean phone number to Indian 10 or 12 digit international format (e.g. 919876543210)
 */
const formatPhoneNumber = (phone) => {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return digits;
};

/**
 * Send a WhatsApp Text / Custom Message via Meta Cloud API
 */
export const sendMessage = async ({ toPhone, messageText, templateName, templateData }) => {
  const formattedPhone = formatPhoneNumber(toPhone);
  if (!formattedPhone || formattedPhone.length < 10) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Valid recipient phone number is required');
  }

  // Check if WhatsApp Cloud API credentials are provided in .env
  const isConfigured = Boolean(WHATSAPP_PHONE_NUMBER_ID && WHATSAPP_ACCESS_TOKEN);

  if (!isConfigured) {
    logger.warn('[WhatsApp] WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_ACCESS_TOKEN not configured in .env. Returning click-to-chat fallback link.');
    const encoded = encodeURIComponent(messageText || '');
    return {
      success: true,
      mode: 'web_fallback',
      message: 'WhatsApp Cloud API credentials not configured in .env. Open in WhatsApp Web / App directly.',
      recipient: formattedPhone,
      webUrl: `https://wa.me/${formattedPhone}?text=${encoded}`,
    };
  }

  // Payload for Meta WhatsApp Cloud API
  const url = `${WHATSAPP_API_URL}/${WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const body = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: formattedPhone,
    type: 'text',
    text: { preview_url: true, body: messageText },
  };

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
      },
      body: JSON.stringify(body),
    });

    const data = await response.json();
    if (!response.ok) {
      logger.error('[WhatsApp Cloud API Error]:', data);
      throw new ApiError(
        response.status,
        data?.error?.message || 'Failed to dispatch WhatsApp message via Meta Cloud API'
      );
    }

    return {
      success: true,
      mode: 'api',
      messageId: data.messages?.[0]?.id,
      recipient: formattedPhone,
    };
  } catch (err) {
    logger.error('[WhatsApp Exception]:', err);
    throw err;
  }
};

/**
 * Format standard templates for Invoice sharing and Payment Reminders
 */
export const formatInvoiceMessage = ({ invoiceNo, date, grandTotal, balance, partyName, businessName }) => {
  const formattedDate = date ? new Date(date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
  const totalStr = Number(grandTotal || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });
  const balanceStr = Number(balance || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });

  return `Dear ${partyName || 'Customer'},\n\nThank you for doing business with *${businessName || 'Us'}*!\n\nHere are your invoice details:\n📄 *Invoice No:* ${invoiceNo}\n📅 *Date:* ${formattedDate}\n💰 *Invoice Amount:* ₹ ${totalStr}\n⚠️ *Balance Due:* ₹ ${balanceStr}\n\nPlease let us know if you need any assistance.\n\nWarm regards,\n*${businessName || 'Management'}*`;
};

export const formatReminderMessage = ({ partyName, balanceDue, businessName }) => {
  const dueStr = Number(balanceDue || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });
  return `Dear ${partyName || 'Customer'},\n\nThis is a gentle payment reminder from *${businessName || 'Us'}*.\n\nYour current outstanding balance is *₹ ${dueStr}*.\n\nKindly arrange the payment at your earliest convenience. If you have already made the payment, please disregard this message.\n\nThank you!\n*${businessName || 'Management'}*`;
};

export default {
  sendMessage,
  formatInvoiceMessage,
  formatReminderMessage,
};

