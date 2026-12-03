import { Router } from 'express';
import authenticate from '../middlewares/authenticate.js';
import extractBusiness from '../middlewares/extractBusiness.js';
import {
  sendWhatsAppMessage,
  getInvoiceWhatsAppPreview,
  getPartyReminderWhatsAppPreview,
  listEwayBills,
  generateEwayBill,
  getEwayBill,
  cancelEwayBill,
  searchGstin,
} from '../controllers/integration.controller.js';

const integrationRoutes = Router();

integrationRoutes.use(authenticate);
integrationRoutes.use(extractBusiness);

// WhatsApp
integrationRoutes.post('/whatsapp/send', sendWhatsAppMessage);
integrationRoutes.get('/whatsapp/preview-invoice/:invoiceId', getInvoiceWhatsAppPreview);
integrationRoutes.get('/whatsapp/preview-reminder/:partyId', getPartyReminderWhatsAppPreview);

// E-Way Bill
integrationRoutes.get('/eway-bill', listEwayBills);
integrationRoutes.post('/eway-bill/generate', generateEwayBill);
integrationRoutes.get('/eway-bill/:ewayBillNo', getEwayBill);
integrationRoutes.post('/eway-bill/:ewayBillNo/cancel', cancelEwayBill);

// GST Business Search
integrationRoutes.get('/gst/search', searchGstin);

export { integrationRoutes };
export default integrationRoutes;

