import asyncHandler from '../utils/asyncHandler.js';
import { sendSuccess } from '../utils/response.js';
import httpStatus from '../config/constants.js';
import whatsappService from '../services/whatsapp.service.js';
import ewayBillService from '../services/ewayBill.service.js';
import gstService from '../services/gst.service.js';
import prisma from '../config/prisma.js';

// ==========================================
// WhatsApp
// ==========================================
export const sendWhatsAppMessage = asyncHandler(async (req, res) => {
  const { toPhone, messageText } = req.body;
  const result = await whatsappService.sendMessage({ toPhone, messageText });
  sendSuccess(res, httpStatus.OK, 'WhatsApp message processed', result);
});

export const getInvoiceWhatsAppPreview = asyncHandler(async (req, res) => {
  const { invoiceId } = req.params;
  const invoice = await prisma.salesInvoice.findFirst({
    where: { id: Number(invoiceId), businessId: req.businessId },
    include: { business: true, party: true },
  });

  if (!invoice) {
    return res.status(404).json({ success: false, message: 'Invoice not found' });
  }

  const phone = invoice.party?.phone || invoice.phone || '';
  const messageText = whatsappService.formatInvoiceMessage({
    invoiceNo: invoice.invoiceNo,
    date: invoice.date,
    grandTotal: invoice.grandTotal,
    balance: invoice.balance,
    partyName: invoice.partyName,
    businessName: invoice.business?.name,
  });

  sendSuccess(res, httpStatus.OK, 'WhatsApp message template generated', {
    phone,
    partyName: invoice.partyName,
    invoiceNo: invoice.invoiceNo,
    messageText,
    webUrl: `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(messageText)}`,
  });
});

export const getPartyReminderWhatsAppPreview = asyncHandler(async (req, res) => {
  const { partyId } = req.params;
  const party = await prisma.party.findFirst({
    where: { id: Number(partyId), businessId: req.businessId },
    include: { business: true },
  });

  if (!party) {
    return res.status(404).json({ success: false, message: 'Party not found' });
  }

  // Calculate current balance
  const [salesAgg, paymentsInAgg] = await Promise.all([
    prisma.salesInvoice.aggregate({
      where: { partyId: party.id, isArchived: false },
      _sum: { grandTotal: true },
    }),
    prisma.paymentIn.aggregate({
      where: { partyId: party.id },
      _sum: { receivedAmount: true },
    }),
  ]);

  const sales = Number(salesAgg._sum.grandTotal || 0);
  const paid = Number(paymentsInAgg._sum.receivedAmount || 0);
  const openBal = party.balanceType === 'RECEIVABLE' ? Number(party.openingBalance || 0) : -Number(party.openingBalance || 0);
  const due = openBal + (sales - paid);

  const phone = party.phone || '';
  const messageText = whatsappService.formatReminderMessage({
    partyName: party.partyName,
    balanceDue: Math.max(0, due),
    businessName: party.business?.name,
  });

  sendSuccess(res, httpStatus.OK, 'Payment reminder template generated', {
    phone,
    partyName: party.partyName,
    balanceDue: due,
    messageText,
    webUrl: `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(messageText)}`,
  });
});

// ==========================================
// E-Way Bill
// ==========================================
export const listEwayBills = asyncHandler(async (req, res) => {
  const result = await ewayBillService.listEwayBills(req.businessId);
  sendSuccess(res, httpStatus.OK, 'Saved E-Way bills retrieved successfully', result);
});

export const generateEwayBill = asyncHandler(async (req, res) => {
  const { invoiceId, transportData } = req.body;
  const result = await ewayBillService.generateEwayBill(req.businessId, invoiceId, transportData || {});
  sendSuccess(res, httpStatus.OK, 'E-Way bill generated successfully', result);
});

export const getEwayBill = asyncHandler(async (req, res) => {
  const { ewayBillNo } = req.params;
  const result = await ewayBillService.getEwayBillDetails(ewayBillNo);
  sendSuccess(res, httpStatus.OK, 'E-Way bill details fetched', result);
});

export const cancelEwayBill = asyncHandler(async (req, res) => {
  const { ewayBillNo } = req.params;
  const { cancelRsnCode, cancelRmrk } = req.body;
  const result = await ewayBillService.cancelEwayBill(req.businessId, ewayBillNo, cancelRsnCode, cancelRmrk);
  sendSuccess(res, httpStatus.OK, 'E-Way bill cancelled successfully', result);
});

// ==========================================
// GST Business Search
// ==========================================
export const searchGstin = asyncHandler(async (req, res) => {
  const { gstin } = req.query;
  const result = await gstService.searchBusinessByGstin(gstin);
  sendSuccess(res, httpStatus.OK, 'GSTIN details retrieved successfully', result);
});

export default {
  sendWhatsAppMessage,
  getInvoiceWhatsAppPreview,
  getPartyReminderWhatsAppPreview,
  listEwayBills,
  generateEwayBill,
  getEwayBill,
  cancelEwayBill,
  searchGstin,
};

