import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import prisma from '../config/prisma.js';
import logger from '../utils/logger.js';
import cache from '../utils/cache.js';
import ApiError from '../utils/ApiError.js';
import httpStatus from '../config/constants.js';

const toArr = (val) => {
  if (val === undefined || val === null || val === '') return [];
  return Array.isArray(val) ? val : [val];
};

const chunkArray = (arr, size) => {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
};

/**
 * Extracts clean text from a Tally XML node (string, number, or { '#text', '@_NAME' }).
 */
const textOf = (val) => {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  }
  if (typeof val === 'object') {
    if (val['#text'] !== undefined) return textOf(val['#text']);
    if (val['@_NAME'] !== undefined) return textOf(val['@_NAME']);
    if (Array.isArray(val) && val.length > 0) return textOf(val[0]);
  }
  return '';
};

const getNameAttrOrTag = (node) => {
  if (!node || typeof node !== 'object') return '';
  const attrName = textOf(node['@_NAME']);
  if (attrName) return attrName;
  const tagName = textOf(node.NAME);
  if (tagName) return tagName;
  const langList = toArr(node['LANGUAGENAME.LIST']);
  for (const ll of langList) {
    const nameList = toArr(ll?.['NAME.LIST']);
    for (const nl of nameList) {
      const names = toArr(nl?.NAME);
      if (names.length > 0 && textOf(names[0])) return textOf(names[0]);
    }
  }
  return '';
};

const getAddressText = (node) => {
  const addrLists = toArr(node?.['ADDRESS.LIST']);
  const lines = [];
  for (const al of addrLists) {
    for (const line of toArr(al?.ADDRESS)) {
      const t = textOf(line);
      if (t) lines.push(t);
    }
  }
  if (lines.length === 0 && node?.ADDRESS) {
    for (const line of toArr(node.ADDRESS)) {
      const t = textOf(line);
      if (t) lines.push(t);
    }
  }
  return lines.join(', ');
};

/**
 * Parses Tally numeric strings: "-11,800.00", "250.00/Nos", "(500)", "500 Dr", "500 Cr"
 */
export const parseTallyNumber = (val) => {
  const s = textOf(val);
  if (!s) return 0;
  const upper = s.toUpperCase();
  const isParenNeg = s.startsWith('(') && s.endsWith(')');
  const isDr = /\bDR\b/.test(upper);
  const isCr = /\bCR\b/.test(upper);

  // Strip unit suffix after "/" (e.g. "250.00/Nos")
  const beforeSlash = s.split('/')[0];
  const cleaned = beforeSlash.replace(/,/g, '').replace(/[^0-9.\-+]/g, '');
  let num = parseFloat(cleaned);
  if (Number.isNaN(num)) return 0;
  if (isParenNeg && num > 0) num = -num;
  if (isDr && num > 0) num = -num;
  if (isCr && num < 0) num = Math.abs(num);
  return num;
};

/**
 * Parses Tally quantity strings like " 100.00 Nos", "15.5 Box = 155 Pcs"
 */
export const parseTallyQty = (val) => {
  const s = textOf(val);
  if (!s) return { qty: 0, unit: '' };
  const match = /^\s*([+-]?[\d,]+(?:\.\d+)?)\s*([A-Za-z%._-]*)/.exec(s);
  if (!match) return { qty: 0, unit: '' };
  const qty = Math.abs(parseFloat(match[1].replace(/,/g, '')) || 0);
  const unit = (match[2] || '').trim();
  return { qty, unit };
};

/**
 * Parses Tally date strings: YYYYMMDD (20261118), DD-MMM-YY (18-Nov-26), DD-MM-YYYY, ISO
 */
export const parseTallyDate = (val) => {
  const s = textOf(val);
  if (!s) return new Date();

  if (/^\d{8}$/.test(s)) {
    const y = Number(s.slice(0, 4));
    const m = Number(s.slice(4, 6)) - 1;
    const d = Number(s.slice(6, 8));
    const dt = new Date(Date.UTC(y, m, d, 6, 0, 0));
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  const dmyMatch = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/.exec(s);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]) - 1;
    let year = Number(dmyMatch[3]);
    if (year < 100) year += 2000;
    const dt = new Date(Date.UTC(year, month, day, 6, 0, 0));
    if (!Number.isNaN(dt.getTime())) return dt;
  }

  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
};

/**
 * Decodes UTF-16LE, UTF-16BE, or UTF-8 (with or without BOM) Tally XML buffers cleanly.
 */
export const decodeTallyBuffer = (buf) => {
  if (!buf || buf.length === 0) return '';

  // UTF-16 LE BOM (FF FE)
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  // UTF-16 BE BOM (FE FF)
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  // UTF-8 BOM (EF BB BF)
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  // Heuristic UTF-16LE without BOM
  if (buf.length >= 4 && buf[1] === 0x00 && buf[3] === 0x00) {
    return buf.toString('utf16le');
  }
  return buf.toString('utf8');
};

/**
 * Sanitizes Tally XML quirks: illegal control entities (&#4; etc.) and stray unescaped '&'
 */
export const sanitizeTallyXml = (xmlStr) => {
  if (!xmlStr) return '';
  return xmlStr
    // Remove illegal XML 1.0 numeric character references (&#0;-&#8;, &#11;-&#12;, &#14;-&#31;)
    .replace(/&#0*([0-8]|1[12]|1[4-9]|2[0-9]|3[01]);/gi, '')
    .replace(/&#x0*([0-8bBcCeEfF]|1[0-9a-fA-F]);/gi, '')
    // Strip raw ASCII control characters except \t, \n, \r
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    // Escape bare '&' that are not already valid entities
    .replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/gi, '&amp;');
};

/**
 * Resolves .xml, .json, or .zip containing Tally XML/JSON exports.
 */
const resolveTallySourceFiles = (inputPath, trackedCleanupDir = null) => {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Uploaded file does not exist: ${inputPath}`);
  }

  const lower = inputPath.toLowerCase();
  if (lower.endsWith('.900') || lower.endsWith('.tbk') || lower.endsWith('.tsf')) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Tally proprietary binary (.900 / .tbk) files cannot be read directly without Tally running. Please export your Company Masters and Day Book / Vouchers in XML or JSON format from Tally (Gateway of Tally -> Alt+E Export -> XML Data Interchange).'
    );
  }

  const stat = fs.statSync(inputPath);
  if (stat.isDirectory()) {
    const collected = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.toLowerCase().endsWith('.xml') || entry.name.toLowerCase().endsWith('.json')) {
          collected.push(full);
        }
      }
    };
    walk(inputPath);
    if (collected.length === 0) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'No Tally XML (.xml) or JSON (.json) files were found inside the uploaded ZIP archive.');
    }
    return { files: collected, cleanupDir: trackedCleanupDir };
  }

  // Detect ZIP header (PK\x03\x04)
  const buf = Buffer.alloc(4);
  const fd = fs.openSync(inputPath, 'r');
  const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
  fs.closeSync(fd);

  if (bytesRead === 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const extractDir = path.join(path.dirname(inputPath), `extracted_tally_${Date.now()}`);
    fs.mkdirSync(extractDir, { recursive: true });
    const zip = new AdmZip(inputPath);
    zip.extractAllTo(extractDir, true);
    return resolveTallySourceFiles(extractDir, trackedCleanupDir || extractDir);
  }

  return { files: [inputPath], cleanupDir: trackedCleanupDir };
};

/**
 * Extracts normalized collections of Tally entities from parsed XML/JSON trees.
 */
const collectTallyEntities = (parsedObj, target) => {
  if (!parsedObj || typeof parsedObj !== 'object') return;

  const pushMessages = (msgs) => {
    for (const msg of toArr(msgs)) {
      if (!msg || typeof msg !== 'object') continue;
      for (const c of toArr(msg.COMPANY)) target.companies.push(c);
      for (const u of toArr(msg.UNIT)) target.units.push(u);
      for (const g of toArr(msg.GROUP)) target.groups.push(g);
      for (const sg of toArr(msg.STOCKGROUP)) target.stockGroups.push(sg);
      for (const sc of toArr(msg.STOCKCATEGORY)) target.stockGroups.push(sc);
      for (const l of toArr(msg.LEDGER)) target.ledgers.push(l);
      for (const si of toArr(msg.STOCKITEM)) target.stockItems.push(si);
      for (const v of toArr(msg.VOUCHER)) target.vouchers.push(v);
    }
  };

  // Standard Tally XML Envelope paths
  const env = parsedObj.ENVELOPE || parsedObj;
  if (env?.BODY) {
    const body = env.BODY;
    if (body.IMPORTDATA?.REQUESTDATA?.TALLYMESSAGE) {
      pushMessages(body.IMPORTDATA.REQUESTDATA.TALLYMESSAGE);
    }
    if (body.DATA?.TALLYMESSAGE) {
      pushMessages(body.DATA.TALLYMESSAGE);
    }
    if (body.DATA?.COLLECTION) {
      pushMessages(body.DATA.COLLECTION);
    }
    if (body.TALLYMESSAGE) {
      pushMessages(body.TALLYMESSAGE);
    }
  }

  if (parsedObj.TALLYMESSAGE) {
    pushMessages(parsedObj.TALLYMESSAGE);
  }

  // Direct JSON / flat export structures
  if (
    parsedObj.COMPANY ||
    parsedObj.UNIT ||
    parsedObj.GROUP ||
    parsedObj.STOCKGROUP ||
    parsedObj.LEDGER ||
    parsedObj.STOCKITEM ||
    parsedObj.VOUCHER
  ) {
    pushMessages([parsedObj]);
  }
};

const classifyGroupChain = (groupName, groupParentMap) => {
  const visited = new Set();
  let current = (groupName || '').trim();

  while (current) {
    const low = current.toLowerCase();
    if (visited.has(low)) break;
    visited.add(low);

    if (low.includes('sundry debtor')) return 'DEBTOR';
    if (low.includes('sundry creditor')) return 'CREDITOR';
    if (low.includes('bank od') || low.includes('bank occ') || low.includes('bank account')) return 'BANK';
    if (low.includes('cash-in-hand') || low === 'cash') return 'CASH';
    if (low.includes('duties & taxes') || low.includes('duties and taxes')) return 'TAX';
    if (low.includes('direct expense') || low.includes('indirect expense')) return 'EXPENSE';
    if (low.includes('sales account')) return 'SALES_ACCOUNT';
    if (low.includes('purchase account')) return 'PURCHASE_ACCOUNT';

    current = groupParentMap.get(low) || '';
  }

  return 'OTHER';
};

const classifyVoucherKind = (v) => {
  const vchType = (textOf(v.VOUCHERTYPENAME) || textOf(v['@_VCHTYPE']) || '').toLowerCase();
  const objView = (textOf(v.PERSISTEDVIEW) || '').toLowerCase();

  if (vchType.includes('credit note') || vchType.includes('sales return')) return 'CREDIT_NOTE';
  if (vchType.includes('debit note') || vchType.includes('purchase return')) return 'DEBIT_NOTE';
  if (vchType.includes('delivery note') || vchType.includes('delivery challan')) return 'DELIVERY_CHALLAN';
  if (vchType.includes('sales order')) return 'SALES_ORDER';
  if (vchType.includes('receipt')) return 'RECEIPT';
  if (vchType.includes('payment')) return 'PAYMENT';
  if (vchType.includes('purchase')) return 'PURCHASE';
  if (vchType.includes('sales') || vchType.includes('tax invoice')) return 'SALES';
  if (vchType.includes('journal')) return 'JOURNAL';
  if (vchType.includes('contra')) return 'CONTRA';
  if (objView.includes('invoice')) return 'SALES';
  return 'OTHER';
};

const inferPaymentMode = (ledgerNames = []) => {
  const joined = ledgerNames.join(' ').toLowerCase();
  if (joined.includes('upi')) return 'UPI';
  if (joined.includes('cheque') || joined.includes('chq')) return 'CHEQUE';
  if (joined.includes('card')) return 'CARD';
  if (joined.includes('bank') || joined.includes('neft') || joined.includes('rtgs') || joined.includes('imps')) {
    return 'BANK';
  }
  if (joined.includes('cash')) return 'CASH';
  return 'CASH';
};

/**
 * Imports a Tally XML / JSON / ZIP backup into NexBill for the given businessId.
 */
export const importTallyBackup = async (businessId, targetPath, options = {}) => {
  const startTime = Date.now();
  const cleanExisting = options.cleanExisting === true || options.cleanExisting === 'true';

  const { files, cleanupDir } = resolveTallySourceFiles(targetPath);
  const xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    parseTagValue: false,
    trimValues: true,
  });

  const entities = {
    companies: [],
    units: [],
    groups: [],
    stockGroups: [],
    ledgers: [],
    stockItems: [],
    vouchers: [],
  };

  try {
    for (const filePath of files) {
      const buf = fs.readFileSync(filePath);
      const rawText = decodeTallyBuffer(buf);
      const trimmed = rawText.trim();
      if (!trimmed) continue;

      if (filePath.toLowerCase().endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const jsonParsed = JSON.parse(trimmed);
          collectTallyEntities(jsonParsed, entities);
        } catch (err) {
          throw new Error(`Invalid JSON in Tally file (${path.basename(filePath)}): ${err.message}`);
        }
      } else {
        const cleanXml = sanitizeTallyXml(trimmed);
        const xmlParsed = xmlParser.parse(cleanXml);
        collectTallyEntities(xmlParsed, entities);
      }
    }

    const totalEntities =
      entities.companies.length +
      entities.units.length +
      entities.stockGroups.length +
      entities.ledgers.length +
      entities.stockItems.length +
      entities.vouchers.length;

    if (totalEntities === 0) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'No Tally masters or vouchers were found in the uploaded file. Please export Tally Masters or Day Book / Vouchers in XML format.'
      );
    }

    const existingBusiness = await prisma.business.findUnique({ where: { id: businessId } });
    const company = entities.companies[0];
    const companyName = (company ? getNameAttrOrTag(company) : '') || existingBusiness?.name || 'NexBill Business';
    const companyState =
      textOf(company?.STATENAME) || textOf(company?.PRIORSTATENAME) || existingBusiness?.state || 'Maharashtra';
    const companyGstin =
      textOf(company?.PARTYGSTIN) ||
      textOf(toArr(company?.['GSTREGISTRATIONDETAILS.LIST'])[0]?.GSTIN) ||
      existingBusiness?.gstin ||
      null;
    const companyAddress = (company ? getAddressText(company) : '') || existingBusiness?.billingAddress || null;
    const companyPhone =
      textOf(company?.PHONENUMBER) || textOf(company?.MOBILE) || existingBusiness?.phone || null;
    const companyEmail = textOf(company?.EMAIL) || existingBusiness?.email || null;

    if (company) {
      await prisma.business.update({
        where: { id: businessId },
        data: {
          name: companyName,
          state: companyState,
          gstin: companyGstin,
          billingAddress: companyAddress,
          phone: companyPhone,
          email: companyEmail,
          ...(companyGstin ? { gstEnabled: true } : {}),
        },
      });
    }

    // Build Group hierarchy map
    const groupParentMap = new Map();
    for (const g of entities.groups) {
      const gName = getNameAttrOrTag(g);
      const gParent = textOf(g.PARENT);
      if (gName && gParent) {
        groupParentMap.set(gName.toLowerCase(), gParent);
      }
    }

    // Optional clean wipe before import
    if (cleanExisting) {
      await prisma.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0;');
      try {
        await prisma.salesInvoiceRow.deleteMany({ where: { invoice: { businessId } } });
        await prisma.purchaseInvoiceRow.deleteMany({ where: { purchaseInvoice: { businessId } } });
        await prisma.paymentInAllocation.deleteMany({ where: { paymentIn: { businessId } } });
        await prisma.paymentOutAllocation.deleteMany({ where: { paymentOut: { businessId } } });
        await prisma.salesReturnRow.deleteMany({ where: { salesReturn: { businessId } } });
        await prisma.purchaseReturnRow.deleteMany({ where: { purchaseReturn: { businessId } } });
        await prisma.deliveryChallanRow.deleteMany({ where: { deliveryChallan: { businessId } } });
        await prisma.salesOrderRow.deleteMany({ where: { salesOrder: { businessId } } });
        await prisma.estimateRow.deleteMany({ where: { estimate: { businessId } } });

        await prisma.salesInvoice.deleteMany({ where: { businessId } });
        await prisma.purchaseInvoice.deleteMany({ where: { businessId } });
        await prisma.paymentIn.deleteMany({ where: { businessId } });
        await prisma.paymentOut.deleteMany({ where: { businessId } });
        await prisma.salesReturn.deleteMany({ where: { businessId } });
        await prisma.purchaseReturn.deleteMany({ where: { businessId } });
        await prisma.deliveryChallan.deleteMany({ where: { businessId } });
        await prisma.salesOrder.deleteMany({ where: { businessId } });
        await prisma.estimate.deleteMany({ where: { businessId } });
        await prisma.expense.deleteMany({ where: { businessId } });
        await prisma.bankingTransaction.deleteMany({ where: { businessId } });
        await prisma.stockLedger.deleteMany({ where: { businessId } });

        await prisma.item.deleteMany({ where: { businessId } });
        await prisma.category.deleteMany({ where: { businessId } });
        await prisma.unit.deleteMany({ where: { businessId } });
        await prisma.bankAccount.deleteMany({ where: { businessId } });
        await prisma.party.deleteMany({ where: { businessId } });
      } finally {
        await prisma.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1;');
      }
    }

    // 1. Units (dedupe / match existing)
    const unitCodeMap = new Map();
    const existingUnits = await prisma.unit.findMany({ where: { businessId } });
    for (const u of existingUnits) {
      if (u.code) unitCodeMap.set(u.code.toLowerCase(), u.id);
      if (u.name) unitCodeMap.set(u.name.toLowerCase(), u.id);
    }

    let unitsCreated = 0;
    for (const u of entities.units) {
      const code = getNameAttrOrTag(u) || textOf(u.SYMBOL);
      if (!code) continue;
      const formalName = textOf(u.ORIGINALNAME) || textOf(u.FORMALNAME) || code;
      if (unitCodeMap.has(code.toLowerCase()) || unitCodeMap.has(formalName.toLowerCase())) continue;

      const created = await prisma.unit.create({
        data: { businessId, name: formalName, code },
      });
      unitCodeMap.set(code.toLowerCase(), created.id);
      unitCodeMap.set(formalName.toLowerCase(), created.id);
      unitsCreated += 1;
    }

    // 2. Categories (Stock Groups)
    const categoryNameMap = new Map();
    const existingCats = await prisma.category.findMany({ where: { businessId } });
    for (const c of existingCats) {
      categoryNameMap.set(c.name.toLowerCase(), c.id);
    }

    let categoriesCreated = 0;
    for (const sg of entities.stockGroups) {
      const name = getNameAttrOrTag(sg);
      if (!name || categoryNameMap.has(name.toLowerCase())) continue;
      const created = await prisma.category.create({
        data: { businessId, name },
      });
      categoryNameMap.set(name.toLowerCase(), created.id);
      categoriesCreated += 1;
    }

    // 3. Ledgers -> Bank Accounts, Parties, Expense/Tax classification
    const bankMap = new Map(); // lower name -> { id, name, accountType }
    const existingBanks = await prisma.bankAccount.findMany({ where: { businessId } });
    for (const b of existingBanks) {
      bankMap.set(b.name.toLowerCase(), b);
    }

    const partyMap = new Map(); // lower name -> { id, partyName, phone }
    const existingParties = await prisma.party.findMany({ where: { businessId } });
    for (const p of existingParties) {
      partyMap.set(p.partyName.toLowerCase(), p);
    }

    const ledgerClassMap = new Map(); // lower name -> class
    let banksCreated = 0;
    let partiesCreated = 0;

    for (const l of entities.ledgers) {
      const lName = getNameAttrOrTag(l);
      if (!lName) continue;
      const parent = textOf(l.PARENT);
      const cls = classifyGroupChain(parent, groupParentMap);
      ledgerClassMap.set(lName.toLowerCase(), cls);

      const rawOpening = parseTallyNumber(l.OPENINGBALANCE);

      if (cls === 'BANK' || cls === 'CASH') {
        if (!bankMap.has(lName.toLowerCase())) {
          // Asset debit balance is negative in Tally XML -> invert sign
          const bal = rawOpening !== 0 ? -rawOpening : 0;
          const accType = cls === 'CASH' ? 'CASH' : 'CURRENT';
          const created = await prisma.bankAccount.create({
            data: {
              businessId,
              name: lName,
              accountType: accType,
              accountNumber: textOf(l.BANKDETAILS) || textOf(l.ACCOUNTNUMBER) || null,
              ifscCode: textOf(l.IFSCODE) || null,
              bankName: textOf(l.BANKINGCONFIGBANK) || textOf(l.BANKNAME) || null,
              openingBalance: bal,
              currentBalance: bal,
            },
          });
          bankMap.set(lName.toLowerCase(), created);
          banksCreated += 1;
        }
      } else if (cls === 'DEBTOR' || cls === 'CREDITOR') {
        if (!partyMap.has(lName.toLowerCase())) {
          // Debit (<0) = Receivable, Credit (>0) = Payable
          let balanceType = cls === 'CREDITOR' ? 'PAYABLE' : 'RECEIVABLE';
          let openingBalance = 0;
          if (rawOpening < 0) {
            balanceType = 'RECEIVABLE';
            openingBalance = Math.abs(rawOpening);
          } else if (rawOpening > 0) {
            balanceType = 'PAYABLE';
            openingBalance = Math.abs(rawOpening);
          }

          const gstin =
            textOf(l.PARTYGSTIN) ||
            textOf(toArr(l['GSTREGISTRATIONDETAILS.LIST'])[0]?.GSTIN) ||
            '';
          const regType = textOf(l.GSTREGISTRATIONTYPE).toLowerCase();
          const gstType =
            gstin.length === 15
              ? regType.includes('composition')
                ? 'COMPOSITION'
                : 'REGULAR'
              : 'UNREGISTERED';

          const created = await prisma.party.create({
            data: {
              businessId,
              partyName: lName,
              phone: textOf(l.LEDGERMOBILE) || textOf(l.LEDGERPHONE) || null,
              email: textOf(l.EMAIL) || null,
              billingAddress: getAddressText(l) || null,
              gstin: gstin || null,
              gstType,
              state: textOf(l.LEDSTATENAME) || textOf(l.STATENAME) || null,
              openingBalance,
              balanceType,
            },
          });
          partyMap.set(lName.toLowerCase(), created);
          partiesCreated += 1;
        }
      }
    }

    // Helper: Ensure a party exists if referenced in a Voucher (e.g. DayBook-only XML export without Masters!)
    const ensureParty = async (partyName, fallbackType = 'RECEIVABLE', fallbackState = null, fallbackGstin = null) => {
      const cleanName = (partyName || '').trim();
      if (!cleanName || cleanName.toLowerCase() === 'cash') return null;
      const key = cleanName.toLowerCase();
      if (partyMap.has(key)) return partyMap.get(key);

      const created = await prisma.party.create({
        data: {
          businessId,
          partyName: cleanName,
          gstin: fallbackGstin || null,
          gstType: fallbackGstin && fallbackGstin.length === 15 ? 'REGULAR' : 'UNREGISTERED',
          state: fallbackState || null,
          openingBalance: 0,
          balanceType: fallbackType,
        },
      });
      partyMap.set(key, created);
      partiesCreated += 1;
      return created;
    };

    // 4. Stock Items
    const itemMap = new Map(); // lower name -> item record
    const existingItems = await prisma.item.findMany({ where: { businessId } });
    for (const it of existingItems) {
      itemMap.set(it.name.toLowerCase(), it);
    }

    const extractGstRateFromItem = (si) => {
      for (const gd of toArr(si['GSTDETAILS.LIST'])) {
        for (const sw of toArr(gd?.['STATEWISEDETAILS.LIST'])) {
          for (const rd of toArr(sw?.['RATEDETAILS.LIST'])) {
            const head = textOf(rd?.GSTRATEDUTYHEAD).toLowerCase();
            const rate = parseTallyNumber(rd?.GSTRATE);
            if (head.includes('integrated') && rate > 0) return rate;
          }
          let cgst = 0;
          let sgst = 0;
          for (const rd of toArr(sw?.['RATEDETAILS.LIST'])) {
            const head = textOf(rd?.GSTRATEDUTYHEAD).toLowerCase();
            const rate = parseTallyNumber(rd?.GSTRATE);
            if (head.includes('central')) cgst = rate;
            if (head.includes('state')) sgst = rate;
          }
          if (cgst + sgst > 0) return cgst + sgst;
        }
      }
      return 0;
    };

    let itemsCreated = 0;
    for (const si of entities.stockItems) {
      const iName = getNameAttrOrTag(si);
      if (!iName || itemMap.has(iName.toLowerCase())) continue;

      const baseUnitName = textOf(si.BASEUNITS);
      let unitId = baseUnitName ? unitCodeMap.get(baseUnitName.toLowerCase()) || null : null;
      if (!unitId && baseUnitName) {
        const u = await prisma.unit.create({
          data: { businessId, name: baseUnitName, code: baseUnitName },
        });
        unitCodeMap.set(baseUnitName.toLowerCase(), u.id);
        unitId = u.id;
        unitsCreated += 1;
      }

      const catName = textOf(si.PARENT);
      let categoryId = catName && !catName.toLowerCase().includes('primary')
        ? categoryNameMap.get(catName.toLowerCase()) || null
        : null;
      if (!categoryId && catName && !catName.toLowerCase().includes('primary')) {
        const c = await prisma.category.create({ data: { businessId, name: catName } });
        categoryNameMap.set(catName.toLowerCase(), c.id);
        categoryId = c.id;
        categoriesCreated += 1;
      }

      const { qty: openQty } = parseTallyQty(si.OPENINGBALANCE);
      const openRate = Math.abs(parseTallyNumber(si.OPENINGRATE));
      const openVal = Math.abs(parseTallyNumber(si.OPENINGVALUE));

      const stdCostList = toArr(si['STANDARDCOST.LIST']);
      const stdPriceList = toArr(si['STANDARDPRICE.LIST']);
      const purchasePrice = stdCostList.length > 0
        ? Math.abs(parseTallyNumber(stdCostList[stdCostList.length - 1]?.RATE))
        : openRate;
      const salePrice = stdPriceList.length > 0
        ? Math.abs(parseTallyNumber(stdPriceList[stdPriceList.length - 1]?.RATE))
        : openRate;

      const hsn =
        textOf(si.HSNCODE) ||
        textOf(toArr(si['GSTDETAILS.LIST'])[0]?.HSNCODE) ||
        textOf(toArr(si['HSNDETAILS.LIST'])[0]?.HSNCODE) ||
        null;

      const taxRate = extractGstRateFromItem(si);

      const created = await prisma.item.create({
        data: {
          businessId,
          name: iName,
          itemCode: textOf(si.PARTNO) || textOf(si.ALIAS) || null,
          hsn,
          type: 'PRODUCT',
          unitId,
          categoryId,
          purchasePrice,
          salePrice,
          taxRate,
          stockQuantity: openQty,
          stockValue: openVal || openQty * purchasePrice,
        },
      });
      itemMap.set(iName.toLowerCase(), created);
      itemsCreated += 1;
    }

    const ensureItem = async (itemName, unitName = 'Pcs', fallbackPrice = 0) => {
      const cleanName = (itemName || '').trim() || 'Item';
      const key = cleanName.toLowerCase();
      if (itemMap.has(key)) return itemMap.get(key);

      let unitId = unitName ? unitCodeMap.get(unitName.toLowerCase()) || null : null;
      if (!unitId && unitName) {
        const u = await prisma.unit.create({ data: { businessId, name: unitName, code: unitName } });
        unitCodeMap.set(unitName.toLowerCase(), u.id);
        unitId = u.id;
        unitsCreated += 1;
      }

      const created = await prisma.item.create({
        data: {
          businessId,
          name: cleanName,
          type: 'PRODUCT',
          unitId,
          salePrice: fallbackPrice,
          purchasePrice: fallbackPrice,
        },
      });
      itemMap.set(key, created);
      itemsCreated += 1;
      return created;
    };

    // Preload existing global document numbers for collision avoidance + duplicate skipping
    const [
      allSalesInvNos,
      ownSalesInvNos,
      allBillNos,
      ownBillNos,
      allReceiptNos,
      ownReceiptNos,
      allPayNos,
      ownPayNos,
      allSalesRetNos,
      ownSalesRetNos,
      allPurRetNos,
      ownPurRetNos,
      allChallanNos,
      ownChallanNos,
      allOrderNos,
      ownOrderNos,
      ownExpenses,
    ] = await Promise.all([
      prisma.salesInvoice.findMany({ select: { invoiceNo: true } }),
      prisma.salesInvoice.findMany({ where: { businessId }, select: { id: true, invoiceNo: true } }),
      prisma.purchaseInvoice.findMany({ select: { billNo: true } }),
      prisma.purchaseInvoice.findMany({ where: { businessId }, select: { id: true, billNo: true } }),
      prisma.paymentIn.findMany({ select: { receiptNo: true } }),
      prisma.paymentIn.findMany({ where: { businessId }, select: { id: true, receiptNo: true } }),
      prisma.paymentOut.findMany({ select: { paymentNo: true } }),
      prisma.paymentOut.findMany({ where: { businessId }, select: { id: true, paymentNo: true } }),
      prisma.salesReturn.findMany({ select: { returnNo: true } }),
      prisma.salesReturn.findMany({ where: { businessId }, select: { returnNo: true } }),
      prisma.purchaseReturn.findMany({ select: { returnNo: true } }),
      prisma.purchaseReturn.findMany({ where: { businessId }, select: { returnNo: true } }),
      prisma.deliveryChallan.findMany({ select: { challanNo: true } }),
      prisma.deliveryChallan.findMany({ where: { businessId }, select: { challanNo: true } }),
      prisma.salesOrder.findMany({ select: { orderNo: true } }),
      prisma.salesOrder.findMany({ where: { businessId }, select: { orderNo: true } }),
      prisma.expense.findMany({
        where: { businessId },
        select: { date: true, expenseCategoryName: true, amount: true, note: true },
      }),
    ]);

    const seenExpenseKeys = new Set(
      ownExpenses.map(
        (e) =>
          `${new Date(e.date).toISOString().slice(0, 10)}|${(e.expenseCategoryName || '').toLowerCase()}|${Number(
            e.amount
          ).toFixed(2)}|${(e.note || '').toLowerCase()}`
      )
    );

    const makeUniqueAlloc = (globalList, ownList, prefix) => {
      const globalSet = new Set(globalList);
      const ownSet = new Set(ownList);
      return (rawNo, seqIdx) => {
        const clean = (rawNo || '').trim();
        if (clean && ownSet.has(clean)) {
          // Already imported in this business -> skip duplicate!
          return { skip: true, number: clean };
        }
        let candidate = clean || `${prefix}-${businessId}-${seqIdx}`;
        if (globalSet.has(candidate)) {
          candidate = clean ? `${clean}-${businessId}` : `${prefix}-${businessId}-${seqIdx}`;
          if (globalSet.has(candidate)) {
            candidate = `${prefix}-${businessId}-${Date.now().toString().slice(-4)}-${seqIdx}`;
          }
        }
        globalSet.add(candidate);
        ownSet.add(candidate);
        return { skip: false, number: candidate };
      };
    };

    const allocSalesNo = makeUniqueAlloc(allSalesInvNos.map((x) => x.invoiceNo), ownSalesInvNos.map((x) => x.invoiceNo), 'TALLY-INV');
    const allocBillNo = makeUniqueAlloc(allBillNos.map((x) => x.billNo), ownBillNos.map((x) => x.billNo), 'TALLY-BILL');
    const allocReceiptNo = makeUniqueAlloc(allReceiptNos.map((x) => x.receiptNo), ownReceiptNos.map((x) => x.receiptNo), 'TALLY-REC');
    const allocPayNo = makeUniqueAlloc(allPayNos.map((x) => x.paymentNo), ownPayNos.map((x) => x.paymentNo), 'TALLY-PAY');
    const allocSalesRetNo = makeUniqueAlloc(allSalesRetNos.map((x) => x.returnNo), ownSalesRetNos.map((x) => x.returnNo), 'TALLY-CN');
    const allocPurRetNo = makeUniqueAlloc(allPurRetNos.map((x) => x.returnNo), ownPurRetNos.map((x) => x.returnNo), 'TALLY-DN');
    const allocChallanNo = makeUniqueAlloc(allChallanNos.map((x) => x.challanNo), ownChallanNos.map((x) => x.challanNo), 'TALLY-DC');
    const allocOrderNo = makeUniqueAlloc(allOrderNos.map((x) => x.orderNo), ownOrderNos.map((x) => x.orderNo), 'TALLY-SO');

    let salesCount = 0;
    let salesRowsCount = 0;
    let purchaseCount = 0;
    let purchaseRowsCount = 0;
    let paymentInCount = 0;
    let paymentOutCount = 0;
    let salesReturnCount = 0;
    let purchaseReturnCount = 0;
    let challanCount = 0;
    let orderCount = 0;
    let expenseCount = 0;
    let skippedCount = 0;

    const pendingPayInAllocs = []; // { paymentInId, refNo, amount }
    const pendingPayOutAllocs = []; // { paymentOutId, refNo, amount }

    // 5. Process Vouchers chronologically
    const sortedVouchers = [...entities.vouchers].sort((a, b) => {
      return parseTallyDate(a.DATE).getTime() - parseTallyDate(b.DATE).getTime();
    });

    for (let idx = 0; idx < sortedVouchers.length; idx += 1) {
      const v = sortedVouchers[idx];
      if (
        textOf(v.ISCANCELLED).toLowerCase() === 'yes' ||
        textOf(v.ISOPTIONAL).toLowerCase() === 'yes' ||
        textOf(v.ISDELETED).toLowerCase() === 'yes'
      ) {
        skippedCount += 1;
        continue;
      }

      const kind = classifyVoucherKind(v);
      if (kind === 'OTHER' || kind === 'CONTRA') {
        skippedCount += 1;
        continue;
      }

      const voucherDate = parseTallyDate(v.DATE || v.EFFECTIVEDATE);
      const rawVchNo = textOf(v.VOUCHERNUMBER) || textOf(v.REFERENCE);
      const partyLedgerName = textOf(v.PARTYLEDGERNAME) || textOf(v.PARTYNAME);
      const partyGstin = textOf(v.PARTYGSTIN) || null;
      const placeOfSupply = textOf(v.PLACEOFSUPPLY) || textOf(v.STATENAME) || null;
      const narration = textOf(v.NARRATION) || null;

      const ledgerEntries = [
        ...toArr(v['ALLLEDGERENTRIES.LIST']),
        ...toArr(v['LEDGERENTRIES.LIST']),
      ];

      const inventoryEntries = [
        ...toArr(v['ALLINVENTORYENTRIES.LIST']),
        ...toArr(v['INVENTORYENTRIES.LIST']),
        ...toArr(v['INVENTORYENTRIESIN.LIST']),
        ...toArr(v['INVENTORYENTRIESOUT.LIST']),
      ];

      // Also collect inventory entries nested inside ledger entries (Tally sometimes nests them under Sales/Purchase ledger!)
      for (const le of ledgerEntries) {
        for (const nestedInv of toArr(le?.['INVENTORYALLOCATIONS.LIST'])) {
          inventoryEntries.push(nestedInv);
        }
      }

      // Extract ledger breakdowns
      let partyLedgerEntry = null;
      let cgst = 0;
      let sgst = 0;
      let igst = 0;
      let roundOff = 0;
      let headerDiscount = 0;
      const cashBankNames = [];
      let bankAccountId = null;
      const fallbackLedgerRows = [];
      const billAllocations = [];
      let expenseLedgerMatch = null;

      for (const le of ledgerEntries) {
        const lName = textOf(le?.LEDGERNAME);
        if (!lName) continue;
        const lowName = lName.toLowerCase();
        const amt = parseTallyNumber(le?.AMOUNT);
        const absAmt = Math.abs(amt);
        const isParty = textOf(le?.ISPARTYLEDGER).toLowerCase() === 'yes';

        if (isParty || (partyLedgerName && lowName === partyLedgerName.toLowerCase())) {
          partyLedgerEntry = le;
          for (const ba of toArr(le?.['BILLALLOCATIONS.LIST'])) {
            const billRef = textOf(ba?.NAME);
            const billAmt = Math.abs(parseTallyNumber(ba?.AMOUNT));
            const billType = textOf(ba?.BILLTYPE).toLowerCase();
            if (billRef && billAmt > 0 && (!billType || billType.includes('agst') || billType.includes('new'))) {
              billAllocations.push({ refNo: billRef, amount: billAmt });
            }
          }
          continue;
        }

        const lClass = ledgerClassMap.get(lowName) || 'OTHER';

        if (lowName.includes('cgst') || lowName.includes('central tax')) {
          cgst += absAmt;
        } else if (lowName.includes('sgst') || lowName.includes('utgst') || lowName.includes('state tax')) {
          sgst += absAmt;
        } else if (lowName.includes('igst') || lowName.includes('integrated tax')) {
          igst += absAmt;
        } else if (lowName.includes('round off') || lowName.includes('rounding')) {
          roundOff += amt;
        } else if (lowName.includes('discount')) {
          headerDiscount += absAmt;
        } else if (lClass === 'BANK' || lClass === 'CASH' || lowName.includes('cash') || lowName.includes('bank')) {
          cashBankNames.push(lName);
          if (!bankAccountId && bankMap.has(lowName)) {
            bankAccountId = bankMap.get(lowName).id;
          }
        } else if (lClass === 'EXPENSE') {
          expenseLedgerMatch = { name: lName, amount: absAmt };
        } else if (absAmt > 0) {
          fallbackLedgerRows.push({ name: lName, amount: absAmt });
        }
      }

      // Build normalized item rows
      const parsedItemRows = [];
      for (const inv of inventoryEntries) {
        const iName = textOf(inv?.STOCKITEMNAME);
        if (!iName) continue;
        const { qty: actualQty, unit: qtyUnit } = parseTallyQty(inv?.ACTUALQTY || inv?.BILLEDQTY);
        const qty = actualQty > 0 ? actualQty : 1;
        const rate = Math.abs(parseTallyNumber(inv?.RATE));
        const rawLineAmt = Math.abs(parseTallyNumber(inv?.AMOUNT));
        const discVal = Math.abs(parseTallyNumber(inv?.DISCOUNT));
        const isDiscPct = textOf(inv?.DISCOUNT).includes('%');
        const lineTotal = rawLineAmt > 0 ? rawLineAmt : qty * rate;
        const unitStr = qtyUnit || 'Pcs';

        const itemRec = await ensureItem(iName, unitStr, rate || lineTotal / qty);
        parsedItemRows.push({
          itemId: itemRec.id,
          itemName: itemRec.name,
          hsn: itemRec.hsn || null,
          unit: unitStr,
          qty,
          price: rate || (qty > 0 ? lineTotal / qty : lineTotal),
          discountValue: discVal,
          discountIsPercentage: isDiscPct,
          taxRate: Number(itemRec.taxRate || 0),
          taxAmount: 0,
          total: lineTotal,
        });
      }

      // Accounting-only invoice fallback (when Tally voucher has ledger rows without stock items)
      if (parsedItemRows.length === 0 && (kind === 'SALES' || kind === 'PURCHASE' || kind === 'CREDIT_NOTE' || kind === 'DEBIT_NOTE')) {
        for (const fl of fallbackLedgerRows) {
          parsedItemRows.push({
            itemId: null,
            itemName: fl.name,
            hsn: null,
            unit: 'Nos',
            qty: 1,
            price: fl.amount,
            discountValue: 0,
            discountIsPercentage: false,
            taxRate: 0,
            taxAmount: 0,
            total: fl.amount,
          });
        }
      }

      const itemsSubtotal = parsedItemRows.reduce((s, r) => s + r.total, 0);
      const totalTax = cgst + sgst + igst;
      const partyAmt = partyLedgerEntry ? Math.abs(parseTallyNumber(partyLedgerEntry.AMOUNT)) : 0;
      const grandTotal =
        partyAmt > 0 ? partyAmt : Math.max(0, itemsSubtotal + totalTax - headerDiscount + roundOff);
      const subtotal = itemsSubtotal > 0 ? itemsSubtotal : Math.max(0, grandTotal - totalTax + headerDiscount);
      const isCashParty = !partyLedgerName || partyLedgerName.toLowerCase() === 'cash';

      if (kind === 'SALES') {
        const { skip, number: invoiceNo } = allocSalesNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'RECEIVABLE', placeOfSupply, partyGstin);

        const clampedRoundOff = Math.max(-99.99, Math.min(99.99, Number(roundOff || 0)));
        const created = await prisma.salesInvoice.create({
          data: {
            businessId,
            partyId: party?.id || null,
            invoiceNo,
            date: voucherDate,
            partyName: party?.partyName || partyLedgerName || 'Cash Sale',
            phone: party?.phone || null,
            stateOfSupply: placeOfSupply,
            subtotal,
            discountValue: headerDiscount,
            cgst,
            sgst,
            igst,
            totalTax,
            roundOff: clampedRoundOff,
            grandTotal,
            paid: isCashParty ? grandTotal : 0,
            balance: isCashParty ? 0 : grandTotal,
            isCash: isCashParty,
            termsText: narration,
          },
        });
        salesCount += 1;

        if (parsedItemRows.length > 0) {
          await prisma.salesInvoiceRow.createMany({
            data: parsedItemRows.map((r) => ({ ...r, invoiceId: created.id })),
          });
          salesRowsCount += parsedItemRows.length;
        }
      } else if (kind === 'PURCHASE') {
        const { skip, number: billNo } = allocBillNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'PAYABLE', placeOfSupply, partyGstin);

        const created = await prisma.purchaseInvoice.create({
          data: {
            businessId,
            partyId: party?.id || null,
            billNo,
            date: voucherDate,
            partyName: party?.partyName || partyLedgerName || 'Cash Purchase',
            phone: party?.phone || null,
            stateOfSupply: placeOfSupply,
            paymentType: isCashParty ? 'CASH' : 'CREDIT',
            subtotal,
            discountValue: headerDiscount,
            cgst,
            sgst,
            igst,
            totalTax,
            grandTotal,
            paid: isCashParty ? grandTotal : 0,
            balance: isCashParty ? 0 : grandTotal,
            termsText: narration,
          },
        });
        purchaseCount += 1;

        if (parsedItemRows.length > 0) {
          await prisma.purchaseInvoiceRow.createMany({
            data: parsedItemRows.map((r) => ({ ...r, purchaseInvoiceId: created.id })),
          });
          purchaseRowsCount += parsedItemRows.length;
        }
      } else if (kind === 'RECEIPT') {
        const { skip, number: receiptNo } = allocReceiptNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'RECEIVABLE');
        const receivedAmount = partyAmt > 0 ? partyAmt : ledgerEntries.reduce((m, le) => Math.max(m, Math.abs(parseTallyNumber(le?.AMOUNT))), 0);

        const created = await prisma.paymentIn.create({
          data: {
            businessId,
            partyId: party?.id || null,
            bankAccountId,
            receiptNo,
            date: voucherDate,
            receivedAmount,
            paymentMode: inferPaymentMode(cashBankNames),
            description: narration || 'Receipt (Tally)',
          },
        });
        paymentInCount += 1;

        for (const ba of billAllocations) {
          pendingPayInAllocs.push({ paymentInId: created.id, refNo: ba.refNo, amount: ba.amount });
        }
      } else if (kind === 'PAYMENT') {
        // Check if this is an Expense payment (paid to expense ledger rather than Sundry Creditor)
        const partyCls = partyLedgerName ? ledgerClassMap.get(partyLedgerName.toLowerCase()) : null;
        if (expenseLedgerMatch || partyCls === 'EXPENSE') {
          const expAmt =
            expenseLedgerMatch?.amount ||
            partyAmt ||
            ledgerEntries.reduce((m, le) => Math.max(m, Math.abs(parseTallyNumber(le?.AMOUNT))), 0);
          const expCat = expenseLedgerMatch?.name || partyLedgerName || 'General Expense';
          const expKey = `${voucherDate.toISOString().slice(0, 10)}|${expCat.toLowerCase()}|${Number(expAmt).toFixed(2)}|${(narration || '').toLowerCase()}`;
          if (seenExpenseKeys.has(expKey)) {
            skippedCount += 1;
            continue;
          }
          seenExpenseKeys.add(expKey);
          await prisma.expense.create({
            data: {
              businessId,
              expenseCategoryName: expCat,
              amount: expAmt,
              note: narration,
              date: voucherDate,
            },
          });
          expenseCount += 1;
          continue;
        }

        const { skip, number: paymentNo } = allocPayNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'PAYABLE');
        const amount = partyAmt > 0 ? partyAmt : ledgerEntries.reduce((m, le) => Math.max(m, Math.abs(parseTallyNumber(le?.AMOUNT))), 0);

        const created = await prisma.paymentOut.create({
          data: {
            businessId,
            partyId: party?.id || null,
            bankAccountId,
            paymentNo,
            date: voucherDate,
            amount,
            paymentMode: inferPaymentMode(cashBankNames),
            description: narration || 'Payment (Tally)',
          },
        });
        paymentOutCount += 1;

        for (const ba of billAllocations) {
          pendingPayOutAllocs.push({ paymentOutId: created.id, refNo: ba.refNo, amount: ba.amount });
        }
      } else if (kind === 'JOURNAL' && expenseLedgerMatch) {
        const expKey = `${voucherDate.toISOString().slice(0, 10)}|${expenseLedgerMatch.name.toLowerCase()}|${Number(expenseLedgerMatch.amount).toFixed(2)}|${(narration || '').toLowerCase()}`;
        if (seenExpenseKeys.has(expKey)) {
          skippedCount += 1;
          continue;
        }
        seenExpenseKeys.add(expKey);
        await prisma.expense.create({
          data: {
            businessId,
            expenseCategoryName: expenseLedgerMatch.name,
            amount: expenseLedgerMatch.amount,
            note: narration,
            date: voucherDate,
          },
        });
        expenseCount += 1;
      } else if (kind === 'CREDIT_NOTE') {
        const { skip, number: returnNo } = allocSalesRetNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'RECEIVABLE');
        const created = await prisma.salesReturn.create({
          data: {
            businessId,
            partyId: party?.id || null,
            returnNo,
            date: voucherDate,
            returnType: 'CREDIT_NOTE',
            refundStatus: 'PENDING',
            grandTotal,
            notes: narration,
          },
        });
        salesReturnCount += 1;
        if (parsedItemRows.length > 0) {
          await prisma.salesReturnRow.createMany({
            data: parsedItemRows.map((r) => ({
              salesReturnId: created.id,
              itemId: r.itemId,
              itemName: r.itemName,
              hsn: r.hsn,
              qty: r.qty,
              unit: r.unit,
              price: r.price,
              discountValue: r.discountValue,
              discountIsPercentage: r.discountIsPercentage,
              taxRate: r.taxRate,
              taxAmount: r.taxAmount,
              total: r.total,
            })),
          });
        }
      } else if (kind === 'DEBIT_NOTE') {
        const { skip, number: returnNo } = allocPurRetNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'PAYABLE');
        const created = await prisma.purchaseReturn.create({
          data: {
            businessId,
            partyId: party?.id || null,
            returnNo,
            date: voucherDate,
            returnType: 'DEBIT_NOTE',
            refundStatus: 'PENDING',
            grandTotal,
            notes: narration,
          },
        });
        purchaseReturnCount += 1;
        if (parsedItemRows.length > 0) {
          await prisma.purchaseReturnRow.createMany({
            data: parsedItemRows.map((r) => ({
              purchaseReturnId: created.id,
              itemId: r.itemId,
              itemName: r.itemName,
              hsn: r.hsn,
              qty: r.qty,
              unit: r.unit,
              price: r.price,
              discountValue: r.discountValue,
              discountIsPercentage: r.discountIsPercentage,
              taxRate: r.taxRate,
              taxAmount: r.taxAmount,
              total: r.total,
            })),
          });
        }
      } else if (kind === 'DELIVERY_CHALLAN') {
        const { skip, number: challanNo } = allocChallanNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'RECEIVABLE');
        const created = await prisma.deliveryChallan.create({
          data: {
            businessId,
            partyId: party?.id || null,
            challanNo,
            date: voucherDate,
            status: 'PENDING',
            grandTotal,
            notes: narration,
          },
        });
        challanCount += 1;
        if (parsedItemRows.length > 0) {
          await prisma.deliveryChallanRow.createMany({
            data: parsedItemRows.map((r) => ({
              deliveryChallanId: created.id,
              itemId: r.itemId,
              itemName: r.itemName,
              hsn: r.hsn,
              qty: r.qty,
              unit: r.unit,
              price: r.price,
              discountValue: r.discountValue,
              discountIsPercentage: r.discountIsPercentage,
              taxRate: r.taxRate,
              taxAmount: r.taxAmount,
              total: r.total,
            })),
          });
        }
      } else if (kind === 'SALES_ORDER') {
        const { skip, number: orderNo } = allocOrderNo(rawVchNo, idx + 1);
        if (skip) {
          skippedCount += 1;
          continue;
        }
        const party = isCashParty ? null : await ensureParty(partyLedgerName, 'RECEIVABLE');
        const created = await prisma.salesOrder.create({
          data: {
            businessId,
            partyId: party?.id || null,
            orderNo,
            date: voucherDate,
            status: 'PENDING',
            grandTotal,
            advanceAmount: 0,
          },
        });
        orderCount += 1;
        if (parsedItemRows.length > 0) {
          await prisma.salesOrderRow.createMany({
            data: parsedItemRows.map((r) => ({
              salesOrderId: created.id,
              itemId: r.itemId,
              itemName: r.itemName,
              hsn: r.hsn,
              qty: r.qty,
              unit: r.unit,
              price: r.price,
              discountValue: r.discountValue,
              discountIsPercentage: r.discountIsPercentage,
              taxRate: r.taxRate,
              taxAmount: r.taxAmount,
              total: r.total,
            })),
          });
        }
      }
    }

    // 6. Link Receipt -> SalesInvoice and Payment -> PurchaseInvoice allocations
    let payInAllocsLinked = 0;
    if (pendingPayInAllocs.length > 0) {
      const bizSales = await prisma.salesInvoice.findMany({
        where: { businessId },
        select: { id: true, invoiceNo: true, grandTotal: true, paid: true },
      });
      const invByNo = new Map();
      for (const s of bizSales) {
        invByNo.set(s.invoiceNo.toLowerCase(), s);
        // Also strip -businessId suffix if collision suffix was added
        const baseNo = s.invoiceNo.replace(new RegExp(`-${businessId}$`), '').toLowerCase();
        if (!invByNo.has(baseNo)) invByNo.set(baseNo, s);
      }

      const allocRows = [];
      const paidIncByInv = new Map();
      for (const pa of pendingPayInAllocs) {
        const inv = invByNo.get(pa.refNo.toLowerCase());
        if (inv) {
          allocRows.push({ paymentInId: pa.paymentInId, invoiceId: inv.id, amount: pa.amount });
          paidIncByInv.set(inv.id, (paidIncByInv.get(inv.id) || 0) + pa.amount);
        }
      }
      for (const chunk of chunkArray(allocRows, 500)) {
        await prisma.paymentInAllocation.createMany({ data: chunk });
        payInAllocsLinked += chunk.length;
      }
      for (const [invId, incAmt] of paidIncByInv.entries()) {
        const inv = bizSales.find((s) => s.id === invId);
        if (inv) {
          const newPaid = Math.min(Number(inv.grandTotal), Number(inv.paid) + incAmt);
          const newBal = Math.max(0, Number(inv.grandTotal) - newPaid);
          await prisma.salesInvoice.update({
            where: { id: invId },
            data: { paid: newPaid, balance: newBal },
          });
        }
      }
    }

    let payOutAllocsLinked = 0;
    if (pendingPayOutAllocs.length > 0) {
      const bizPurchases = await prisma.purchaseInvoice.findMany({
        where: { businessId },
        select: { id: true, billNo: true, grandTotal: true, paid: true },
      });
      const billByNo = new Map();
      for (const p of bizPurchases) {
        billByNo.set(p.billNo.toLowerCase(), p);
        const baseNo = p.billNo.replace(new RegExp(`-${businessId}$`), '').toLowerCase();
        if (!billByNo.has(baseNo)) billByNo.set(baseNo, p);
      }

      const allocRows = [];
      const paidIncByBill = new Map();
      for (const pa of pendingPayOutAllocs) {
        const bill = billByNo.get(pa.refNo.toLowerCase());
        if (bill) {
          allocRows.push({ paymentOutId: pa.paymentOutId, purchaseInvoiceId: bill.id, amount: pa.amount });
          paidIncByBill.set(bill.id, (paidIncByBill.get(bill.id) || 0) + pa.amount);
        }
      }
      for (const chunk of chunkArray(allocRows, 500)) {
        await prisma.paymentOutAllocation.createMany({ data: chunk });
        payOutAllocsLinked += chunk.length;
      }
      for (const [billId, incAmt] of paidIncByBill.entries()) {
        const bill = bizPurchases.find((p) => p.id === billId);
        if (bill) {
          const newPaid = Math.min(Number(bill.grandTotal), Number(bill.paid) + incAmt);
          const newBal = Math.max(0, Number(bill.grandTotal) - newPaid);
          await prisma.purchaseInvoice.update({
            where: { id: billId },
            data: { paid: newPaid, balance: newBal },
          });
        }
      }
    }

    // 7. Update Business numbering counters & flush cache
    await prisma.business.update({
      where: { id: businessId },
      data: {
        numberingSalesNext: Math.max(existingBusiness?.numberingSalesNext || 1, ownSalesInvNos.length + salesCount + 1),
        numberingPurchaseNext: Math.max(existingBusiness?.numberingPurchaseNext || 1, ownBillNos.length + purchaseCount + 1),
        numberingReceiptNext: Math.max(existingBusiness?.numberingReceiptNext || 1, ownReceiptNos.length + paymentInCount + 1),
        numberingPaymentOutNext: Math.max(existingBusiness?.numberingPaymentOutNext || 1, ownPayNos.length + paymentOutCount + 1),
      },
    });
    cache.flushBusiness(businessId);

    const elapsedSeconds = Number(((Date.now() - startTime) / 1000).toFixed(2));
    const summary = {
      source: 'TALLY',
      businessName: companyName,
      timeElapsedSeconds: elapsedSeconds,
      counts: {
        parties: partiesCreated,
        items: itemsCreated,
        units: unitsCreated,
        categories: categoriesCreated,
        bankAccounts: banksCreated,
        salesInvoices: salesCount,
        salesInvoiceRows: salesRowsCount,
        purchaseInvoices: purchaseCount,
        purchaseInvoiceRows: purchaseRowsCount,
        paymentsIn: paymentInCount,
        paymentsOut: paymentOutCount,
        paymentInAllocations: payInAllocsLinked,
        paymentOutAllocations: payOutAllocsLinked,
        salesReturns: salesReturnCount,
        purchaseReturns: purchaseReturnCount,
        deliveryChallans: challanCount,
        salesOrders: orderCount,
        expenses: expenseCount,
        skippedDuplicatesOrCancelled: skippedCount,
      },
    };

    logger.info(`Tally backup import completed in ${elapsedSeconds}s for businessId ${businessId}`, summary);
    return summary;
  } finally {
    if (cleanupDir && fs.existsSync(cleanupDir)) {
      try {
        fs.rmSync(cleanupDir, { recursive: true, force: true });
      } catch (err) {
        logger.warn(`Failed to clean Tally temp extract dir ${cleanupDir}: ${err.message}`);
      }
    }
  }
};

export default {
  importTallyBackup,
  parseTallyNumber,
  parseTallyQty,
  parseTallyDate,
  decodeTallyBuffer,
  sanitizeTallyXml,
};
