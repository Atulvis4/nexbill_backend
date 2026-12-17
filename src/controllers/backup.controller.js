import fs from 'fs';
import path from 'path';
import prisma from '../config/prisma.js';
import backupService from '../services/backup.service.js';
import vyaparImporterService from '../services/vyaparImporter.service.js';
import tallyImporterService from '../services/tallyImporter.service.js';
import asyncHandler from '../utils/asyncHandler.js';
import sendSuccess from '../utils/response.js';
import httpStatus from '../config/constants.js';
import logger from '../utils/logger.js';

const recordBackupHistory = async ({ businessId, userId, fileName, sizeBytes, action, source, summary }) => {
  try {
    await prisma.documentAuditLog.create({
      data: {
        businessId,
        documentType: 'BACKUP_IMPORT',
        documentId: 0,
        documentNo: (fileName || 'backup').slice(0, 180),
        action,
        changes: {
          archiveName: fileName,
          sizeBytes: sizeBytes || 0,
          source,
          businessName: summary?.businessName || null,
          counts: summary?.counts || null,
        },
        userId: userId || null,
      },
    });
  } catch (err) {
    logger.warn(`Failed to write backup audit log: ${err.message}`);
  }
};

const exportBackup = asyncHandler(async (req, res) => {
  const snapshot = await backupService.exportBackup(req.businessId);
  const fileName = `NEXBILL_BACKUP_${new Date().toISOString().slice(0, 10)}.json`;
  await recordBackupHistory({
    businessId: req.businessId,
    userId: req.user?.id,
    fileName,
    sizeBytes: Buffer.byteLength(JSON.stringify(snapshot), 'utf8'),
    action: 'JSON_EXPORT',
    source: 'NEXBILL_EXPORT',
    summary: { businessName: snapshot?.data?.business?.name },
  });
  sendSuccess(res, httpStatus.OK, 'Backup snapshot exported successfully', snapshot);
});

const restoreBackup = asyncHandler(async (req, res) => {
  let backupData;
  const filePath = req.file?.path || req.body?.filePath;
  const originalName = req.file?.originalname || (filePath ? path.basename(filePath) : 'backup.json');
  const fileSize = req.file?.size || 0;

  try {
    if (filePath) {
      if (!fs.existsSync(filePath)) {
        return res.status(400).json({
          success: false,
          message: `Backup file not found at: ${filePath}`,
        });
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      backupData = JSON.parse(raw);
    } else if (req.body?.data) {
      backupData = req.body;
    } else if (typeof req.body === 'string') {
      backupData = JSON.parse(req.body);
    } else {
      backupData = req.body;
    }

    if (!backupData || (typeof backupData !== 'object' && typeof backupData !== 'string')) {
      return res.status(400).json({
        success: false,
        message: 'Invalid backup data provided. Please provide a valid JSON backup.',
      });
    }

    const cleanExisting = req.body?.cleanExisting === 'true' || req.body?.cleanExisting === true;
    logger.info(`Received JSON backup restore request for businessId: ${req.businessId}, cleanExisting: ${cleanExisting}`);
    const result = await backupService.restoreBackup(req.businessId, backupData, { cleanExisting });

    await recordBackupHistory({
      businessId: req.businessId,
      userId: req.user?.id,
      fileName: originalName,
      sizeBytes: fileSize,
      action: 'JSON_RESTORE',
      source: 'JSON',
      summary: result,
    });

    sendSuccess(res, httpStatus.OK, 'Backup snapshot restored & merged successfully', result);
  } finally {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (err) {
        logger.warn(`Could not remove temp uploaded JSON backup file ${req.file.path}: ${err.message}`);
      }
    }
  }
});

const uploadVyaparBackup = asyncHandler(async (req, res) => {
  const filePath = req.file?.path || req.body?.filePath;

  if (!filePath) {
    return res.status(400).json({
      success: false,
      message: 'Please provide a Vyapar backup file (.vyp, .vyb, .sqlite, .zip) or JSON backup file (.json).',
    });
  }

  const originalName = req.file?.originalname || path.basename(filePath);
  const fileSize = req.file?.size || 0;
  logger.info(`Received backup import request for businessId: ${req.businessId}, file: ${originalName}`);

  try {
    const lowerOrig = originalName.toLowerCase();
    const isJson = lowerOrig.endsWith('.json') || filePath.toLowerCase().endsWith('.json');
    if (isJson) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const backupData = JSON.parse(raw);
      const cleanExisting = req.body?.cleanExisting === 'true' || req.body?.cleanExisting === true;
      const summary = await backupService.restoreBackup(req.businessId, backupData, { cleanExisting });
      await recordBackupHistory({
        businessId: req.businessId,
        userId: req.user?.id,
        fileName: originalName,
        sizeBytes: fileSize,
        action: 'JSON_RESTORE',
        source: 'JSON',
        summary,
      });
      return sendSuccess(res, httpStatus.OK, 'JSON backup restored & merged successfully', summary);
    }

    const summary = await vyaparImporterService.importVyaparBackup(req.businessId, filePath);
    await recordBackupHistory({
      businessId: req.businessId,
      userId: req.user?.id,
      fileName: originalName,
      sizeBytes: fileSize,
      action: 'VYAPAR_IMPORT',
      source: 'VYAPAR',
      summary,
    });
    sendSuccess(res, httpStatus.OK, 'Vyapar backup imported successfully', summary);
  } finally {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (err) {
        logger.warn(`Could not remove temp uploaded file ${req.file.path}: ${err.message}`);
      }
    }
  }
});

const uploadTallyBackup = asyncHandler(async (req, res) => {
  const filePath = req.file?.path || req.body?.filePath;

  if (!filePath) {
    return res.status(400).json({
      success: false,
      message: 'Please upload a Tally XML (.xml), ZIP (.zip), or JSON (.json) backup file.',
    });
  }

  const originalName = req.file?.originalname || path.basename(filePath);
  const fileSize = req.file?.size || 0;
  const cleanExisting = req.body?.cleanExisting === 'true' || req.body?.cleanExisting === true;
  logger.info(`Received Tally backup import for businessId: ${req.businessId}, file: ${originalName}, cleanExisting: ${cleanExisting}`);

  try {
    const summary = await tallyImporterService.importTallyBackup(req.businessId, filePath, { cleanExisting });
    await recordBackupHistory({
      businessId: req.businessId,
      userId: req.user?.id,
      fileName: originalName,
      sizeBytes: fileSize,
      action: 'TALLY_IMPORT',
      source: 'TALLY',
      summary,
    });
    sendSuccess(res, httpStatus.OK, 'Tally backup imported successfully', summary);
  } finally {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (err) {
        logger.warn(`Could not remove temp Tally uploaded file ${req.file.path}: ${err.message}`);
      }
    }
  }
});

const getBackupHistory = asyncHandler(async (req, res) => {
  const logs = await prisma.documentAuditLog.findMany({
    where: {
      businessId: req.businessId,
      documentType: 'BACKUP_IMPORT',
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });

  const history = logs.map((l) => {
    const meta = l.changes && typeof l.changes === 'object' ? l.changes : {};
    const sizeBytes = Number(meta.sizeBytes || 0);
    const formattedSize =
      sizeBytes >= 1024 * 1024
        ? `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
        : sizeBytes > 0
        ? `${(sizeBytes / 1024).toFixed(2)} KB`
        : '—';

    return {
      id: l.id,
      archiveName: meta.archiveName || l.documentNo,
      timestamp: l.createdAt,
      dataSize: formattedSize,
      source: meta.source || l.action,
      path:
        l.action === 'TALLY_IMPORT'
          ? `Tally Import (${meta.businessName || 'Business'})`
          : l.action === 'VYAPAR_IMPORT'
          ? `Vyapar Import (${meta.businessName || 'Business'})`
          : l.action === 'JSON_EXPORT'
          ? 'Local Export (.json)'
          : `JSON Restore (${meta.businessName || 'Business'})`,
      status: l.action === 'JSON_EXPORT' ? 'Exported' : 'Imported',
    };
  });

  sendSuccess(res, httpStatus.OK, 'Backup history fetched', history);
});

const deleteBackupHistory = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await prisma.documentAuditLog.deleteMany({
    where: {
      id,
      businessId: req.businessId,
      documentType: 'BACKUP_IMPORT',
    },
  });
  sendSuccess(res, httpStatus.OK, 'History entry removed', { id });
});

const backupController = {
  exportBackup,
  restoreBackup,
  uploadVyaparBackup,
  uploadTallyBackup,
  getBackupHistory,
  deleteBackupHistory,
};

export { backupController };
export default backupController;
