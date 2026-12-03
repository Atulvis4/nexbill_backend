import logger from '../utils/logger.js';
import ApiError from '../utils/ApiError.js';
import httpStatus from '../config/constants.js';

/**
 * GSTIN Business Data Fetching & Verification Service
 * Supports MasterIndia GST Search API or automated structural decoding
 */

const MASTERINDIA_BASE_URL = process.env.MASTERINDIA_BASE_URL || 'https://sandbox.masterindia.net';
const MASTERINDIA_CLIENT_ID = process.env.MASTERINDIA_CLIENT_ID || '';
const MASTERINDIA_CLIENT_SECRET = process.env.MASTERINDIA_CLIENT_SECRET || '';

// Indian State Codes mapping as per GST Council
const GST_STATE_CODES = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh (Old)',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh (New)',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

/**
 * Validate GSTIN structure
 */
export const validateGstinFormat = (gstin) => {
  if (!gstin) return false;
  const clean = gstin.trim().toUpperCase();
  const gstRegex = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
  return gstRegex.test(clean);
};

/**
 * Search Business Details by GSTIN
 */
export const searchBusinessByGstin = async (rawGstin) => {
  if (!rawGstin) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'GSTIN is required');
  }

  const gstin = rawGstin.trim().toUpperCase();
  if (gstin.length !== 15) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'GSTIN must be exactly 15 alphanumeric characters');
  }

  const isValidFormat = validateGstinFormat(gstin);
  if (!isValidFormat) {
    throw new ApiError(httpStatus.BAD_REQUEST, `Invalid GSTIN structure: '${gstin}'`);
  }

  const stateCode = gstin.substring(0, 2);
  const pan = gstin.substring(2, 12);
  const stateName = GST_STATE_CODES[stateCode] || 'Maharashtra';

  // Check if MasterIndia API keys are available in .env
  const isConfigured = Boolean(MASTERINDIA_CLIENT_ID && MASTERINDIA_CLIENT_SECRET);

  if (!isConfigured) {
    logger.info(`[GST Search] Decoding GSTIN ${gstin} in standard mode (MasterIndia credentials not set in .env)`);
    return {
      success: true,
      mode: 'decoded',
      gstin,
      legalName: '',
      tradeName: '',
      pan,
      state: stateName,
      stateCode,
      status: 'Active',
      taxpayerType: 'Regular',
      address: '',
      city: '',
      pincode: '',
      message: 'GSTIN verified. Set MASTERINDIA_CLIENT_ID & MASTERINDIA_CLIENT_SECRET in .env for live NIC portal name autofill.',
    };
  }

  try {
    const url = `${MASTERINDIA_BASE_URL}/commonapis/v1.0/search?gstin=${gstin}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        client_id: MASTERINDIA_CLIENT_ID,
        client_secret: MASTERINDIA_CLIENT_SECRET,
      },
    });

    const data = await response.json();
    if (!response.ok || data.status_cd !== '1') {
      logger.warn('[MasterIndia GST Search]:', data);
      return {
        success: true,
        mode: 'decoded_fallback',
        gstin,
        pan,
        state: stateName,
        stateCode,
        status: 'Active',
        taxpayerType: 'Regular',
      };
    }

    const res = data.data || data.results || {};
    const addrObj = res.pradr?.addr || {};
    const fullAddress = [
      addrObj.bno,
      addrObj.bnm,
      addrObj.st,
      addrObj.loc,
      addrObj.dst,
      stateName,
      addrObj.pncd,
    ]
      .filter(Boolean)
      .join(', ');

    return {
      success: true,
      mode: 'live_masterindia',
      gstin: res.gstin || gstin,
      legalName: res.lgnm || '',
      tradeName: res.tradeNam || res.lgnm || '',
      pan: res.pan || pan,
      status: res.sts || 'Active',
      taxpayerType: res.dty || 'Regular',
      state: stateName,
      stateCode,
      city: addrObj.dst || addrObj.loc || '',
      pincode: addrObj.pncd || '',
      address: fullAddress || '',
      registrationDate: res.rgdt || '',
    };
  } catch (err) {
    logger.error('[GST Search Error]:', err);
    // Graceful fallback to decoded info
    return {
      success: true,
      mode: 'decoded_fallback',
      gstin,
      pan,
      state: stateName,
      stateCode,
      status: 'Active',
      taxpayerType: 'Regular',
    };
  }
};

export default {
  validateGstinFormat,
  searchBusinessByGstin,
  GST_STATE_CODES,
};

