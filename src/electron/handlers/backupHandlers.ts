import { ipcMain, app, dialog } from "electron";
import { broadcastToAllApps } from "../utils/appWebContents";
import fs from "fs";
import path from "path";
import { prisma } from "../../lib/database/prismaClient";
import { ensureOrdersSchema } from "../../lib/database/ordersSchema";
import logger from "../../lib/logger";
import { notifyMobileSyncChange } from "../utils/mobileSyncEvents";
import { getOption, setOption } from "../../lib/database/options";
import { createActivityLog } from "../../lib/database/activityLogs";
import { ACTIVITY_LOG_LAST_USERNAME_KEY } from "../../lib/activityLog/constants";
import {
  AUTO_CLOUD_BACKUP_ENABLED_OPTION_KEY,
  isAutoCloudBackupEnabledOptionValue,
} from "../../lib/backup/constants";
import { uploadCloudBackupLatest } from "./onlineHandlers";
import {
  CLOUD_LATEST_FROM_ONLINE_DB,
  CLOUD_LATEST_FROM_ONLINE_META,
} from "../utils/cloudBackupFilenames";
import {
  checkCloudBackupAppVersionGate,
  parseCloudBackupUploadMeta,
} from "../utils/cloudBackupMeta";
import {
  clearStoredLicenseGrace,
  LEGACY_LICENSE_OPTION_KEYS,
} from "../utils/licenseGraceStore";

const STALE_CLOUD_STAGING_GRACE_MS = 24 * 60 * 60 * 1000;
const BACKUP_CLEANUP_START_DELAY_MS = 60 * 1000;
const activeCloudStagingPaths = new Set<string>();
let restoreInProgress = false;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Unknown error";
}

// Backup directory path
const getBackupDir = () => {
  const userDataPath = app.getPath("userData");
  return path.join(userDataPath, "backups");
};

// Ensure backup directory exists
const ensureBackupDir = () => {
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  return backupDir;
};

// Get database file path
const getDatabasePath = () => {
  const isDev = process.env.NODE_ENV === "development";
  return isDev
    ? path.join(process.cwd(), "prisma", "dev.db")
    : path.join(app.getPath("userData"), "store_management.db");
};

// Create automatic backup filename with date and time
const getAutoBackupFileName = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `auto_backup_${year}-${month}-${day}_${hours}-${minutes}-${seconds}.db`;
};

// Create manual backup filename with timestamp
const getManualBackupFileName = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `manual_backup_${year}-${month}-${day}_${hours}-${minutes}-${seconds}.db`;
};

const getCloudBackupFileName = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `cloud_backup_${year}-${month}-${day}_${hours}-${minutes}-${seconds}.db`;
};

// Get automatic backup file path
const getAutoBackupFilePath = (date: Date) => {
  const backupDir = ensureBackupDir();
  const fileName = getAutoBackupFileName(date);
  return path.join(backupDir, fileName);
};

// Get manual backup file path
const getManualBackupFilePath = (date: Date) => {
  const backupDir = ensureBackupDir();
  const fileName = getManualBackupFileName(date);
  return path.join(backupDir, fileName);
};

const getCloudBackupFilePath = (date: Date) => {
  const backupDir = ensureBackupDir();
  const fileName = getCloudBackupFileName(date);
  return path.join(backupDir, fileName);
};

// Create an automatic backup with safety checks
const createAutoBackup = async (date: Date = new Date()) => {
  try {
    // Check if we already have a backup for today (prevent multiple backups per day)
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    
    const backupDir = ensureBackupDir();
    const existingTodayBackups = fs.readdirSync(backupDir)
      .filter(file => file.startsWith(`auto_backup_${todayStr}`) && file.endsWith(".db"));
    
    if (existingTodayBackups.length > 0) {
      logger.info("Automatic backup already exists for today, skipping", "Backup", { 
        existingBackups: existingTodayBackups.length,
        today: todayStr 
      });
      return {
        success: true,
        message: "Backup already exists for today",
        skipped: true
      };
    }
    
    const sourcePath = getDatabasePath();
    const backupPath = getAutoBackupFilePath(date);
    
    // 1. Check if source database exists and is valid
    if (!fs.existsSync(sourcePath)) {
      throw new Error("Database file not found");
    }
    
    if (!validateSQLiteFile(sourcePath)) {
      throw new Error("Source database is corrupted or invalid");
    }
    
    // 2. Ensure backup directory exists
    ensureBackupDir();
    
    // 3. Create backup with atomic operation
    const tempBackupPath = backupPath + ".tmp";
    fs.copyFileSync(sourcePath, tempBackupPath);
    
    // 4. Validate the backup file
    if (!validateSQLiteFile(tempBackupPath)) {
      fs.unlinkSync(tempBackupPath);
      throw new Error("Backup file is corrupted");
    }
    
    // 5. Atomic move to final location
    fs.renameSync(tempBackupPath, backupPath);
    
    // 6. Final verification
    if (!fs.existsSync(backupPath)) {
      throw new Error("Backup creation failed - file not found after creation");
    }
    
    const stats = fs.statSync(backupPath);
    
    // 7. Verify backup is readable
    try {
      const { PrismaClient } = await import("@prisma/client");
      const testPrisma = new PrismaClient({
        datasources: {
          db: {
            url: `file:${backupPath}`,
          },
        },
      });
      await testPrisma.$connect();
      await testPrisma.$queryRaw`SELECT 1`;
      await testPrisma.$disconnect();
    } catch (testError) {
      logger.error("Backup validation failed", "Backup", testError);
      fs.unlinkSync(backupPath);
      throw new Error("Backup file is not a valid database");
    }

    // 8. Set file mtime to backup time (copyFileSync preserves source mtime; use Date on Windows)
    try {
      fs.utimesSync(backupPath, date, date);
    } catch (utimesErr) {
      logger.warn("Could not set backup file date", "Backup", { path: backupPath, error: utimesErr });
    }
    
    logger.info("Backup created successfully", "Backup", {
      backupPath,
      size: stats.size,
      date: date.toISOString()
    });
    
    return {
      success: true,
      backupPath,
      size: stats.size,
      date: date.toISOString()
    };
  } catch (error) {
    logger.error("Backup creation failed", "Backup", error);
    return {
      success: false,
      error: errorMessage(error)
    };
  }
};

// Create a manual backup with safety checks
const createManualBackup = async (date: Date = new Date()) => {
  try {
    const sourcePath = getDatabasePath();
    const backupPath = getManualBackupFilePath(date);
    
    // 1. Check if source database exists and is valid
    if (!fs.existsSync(sourcePath)) {
      throw new Error("Database file not found");
    }
    
    if (!validateSQLiteFile(sourcePath)) {
      throw new Error("Source database is corrupted or invalid");
    }
    
    // 2. Ensure backup directory exists
    ensureBackupDir();
    
    // 3. Create backup with atomic operation
    const tempBackupPath = backupPath + ".tmp";
    fs.copyFileSync(sourcePath, tempBackupPath);
    
    // 4. Validate the backup file
    if (!validateSQLiteFile(tempBackupPath)) {
      fs.unlinkSync(tempBackupPath);
      throw new Error("Backup file is corrupted");
    }
    
    // 5. Atomic move to final location
    fs.renameSync(tempBackupPath, backupPath);
    
    // 6. Final verification
    if (!fs.existsSync(backupPath)) {
      throw new Error("Backup creation failed - file not found after creation");
    }
    
    const stats = fs.statSync(backupPath);
    
    // 7. Verify backup is readable
    try {
      const { PrismaClient } = await import("@prisma/client");
      const testPrisma = new PrismaClient({
        datasources: {
          db: {
            url: `file:${backupPath}`,
          },
        },
      });
      await testPrisma.$connect();
      await testPrisma.$queryRaw`SELECT 1`;
      await testPrisma.$disconnect();
    } catch (testError) {
      logger.error("Backup validation failed", "Backup", testError);
      fs.unlinkSync(backupPath);
      throw new Error("Backup file is not a valid database");
    }
    try {
      fs.utimesSync(backupPath, date, date);
    } catch (utimesErr) {
      logger.warn("Could not set backup file date", "Backup", { path: backupPath, error: utimesErr });
    }
    
    logger.info("Manual backup created successfully", "Backup", {
      backupPath,
      size: stats.size,
      date: date.toISOString()
    });
    
    return {
      success: true,
      backupPath,
      size: stats.size,
      date: date.toISOString()
    };
  } catch (error) {
    logger.error("Manual backup creation failed", "Backup", error);
    return {
      success: false,
      error: errorMessage(error)
    };
  }
};

/** Local snapshot created for cloud upload — distinct filename/type from manual backups. */
const createCloudBackup = async (date: Date = new Date()) => {
  try {
    const sourcePath = getDatabasePath();
    const backupPath = getCloudBackupFilePath(date);

    if (!fs.existsSync(sourcePath)) {
      throw new Error("Database file not found");
    }

    if (!validateSQLiteFile(sourcePath)) {
      throw new Error("Source database is corrupted or invalid");
    }

    ensureBackupDir();

    const tempBackupPath = backupPath + ".tmp";
    fs.copyFileSync(sourcePath, tempBackupPath);

    if (!validateSQLiteFile(tempBackupPath)) {
      fs.unlinkSync(tempBackupPath);
      throw new Error("Backup file is corrupted");
    }

    fs.renameSync(tempBackupPath, backupPath);

    if (!fs.existsSync(backupPath)) {
      throw new Error("Backup creation failed - file not found after creation");
    }

    const stats = fs.statSync(backupPath);

    try {
      const { PrismaClient } = await import("@prisma/client");
      const testPrisma = new PrismaClient({
        datasources: {
          db: {
            url: `file:${backupPath}`,
          },
        },
      });
      await testPrisma.$connect();
      await testPrisma.$queryRaw`SELECT 1`;
      await testPrisma.$disconnect();
    } catch (testError) {
      logger.error("Backup validation failed", "Backup", testError);
      fs.unlinkSync(backupPath);
      throw new Error("Backup file is not a valid database");
    }
    try {
      fs.utimesSync(backupPath, date, date);
    } catch (utimesErr) {
      logger.warn("Could not set backup file date", "Backup", { path: backupPath, error: utimesErr });
    }

    activeCloudStagingPaths.add(path.resolve(backupPath));

    logger.info("Cloud backup file created successfully", "Backup", {
      backupPath,
      size: stats.size,
      date: date.toISOString(),
    });

    return {
      success: true,
      backupPath,
      size: stats.size,
      date: date.toISOString(),
    };
  } catch (error) {
    logger.error("Cloud backup creation failed", "Backup", error);
    return {
      success: false,
      error: errorMessage(error),
    };
  }
};

// Create a manual backup to a custom path
const createManualBackupToPath = async (customPath: string, date: Date = new Date()) => {
  try {
    const sourcePath = getDatabasePath();
    
    // 1. Check if source database exists and is valid
    if (!fs.existsSync(sourcePath)) {
      throw new Error("Database file not found");
    }
    
    if (!validateSQLiteFile(sourcePath)) {
      throw new Error("Source database is corrupted or invalid");
    }
    
    // 2. Ensure custom directory exists
    const customDir = path.dirname(customPath);
    if (!fs.existsSync(customDir)) {
      fs.mkdirSync(customDir, { recursive: true });
    }
    
    // 3. Create backup with atomic operation
    const tempBackupPath = customPath + ".tmp";
    fs.copyFileSync(sourcePath, tempBackupPath);
    
    // 4. Validate the backup file
    if (!validateSQLiteFile(tempBackupPath)) {
      fs.unlinkSync(tempBackupPath);
      throw new Error("Backup file is corrupted");
    }
    
    // 5. Atomic move to final location
    fs.renameSync(tempBackupPath, customPath);
    
    // 6. Final verification
    if (!fs.existsSync(customPath)) {
      throw new Error("Backup creation failed - file not found after creation");
    }
    
    const stats = fs.statSync(customPath);
    
    // 7. Verify backup is readable
    try {
      const { PrismaClient } = await import("@prisma/client");
      const testPrisma = new PrismaClient({
        datasources: {
          db: {
            url: `file:${customPath}`,
          },
        },
      });
      await testPrisma.$connect();
      await testPrisma.$queryRaw`SELECT 1`;
      await testPrisma.$disconnect();
    } catch (testError) {
      logger.error("Backup validation failed", "Backup", testError);
      fs.unlinkSync(customPath);
      throw new Error("Backup file is not a valid database");
    }
    try {
      fs.utimesSync(customPath, date, date);
    } catch (utimesErr) {
      logger.warn("Could not set backup file date", "Backup", { path: customPath, error: utimesErr });
    }
    
    logger.info("Manual backup created to custom path successfully", "Backup", {
      customPath,
      size: stats.size,
      date: date.toISOString()
    });
    
    return {
      success: true,
      backupPath: customPath,
      size: stats.size,
      date: date.toISOString()
    };
  } catch (error) {
    logger.error("Manual backup to custom path failed", "Backup", error);
    return {
      success: false,
      error: errorMessage(error)
    };
  }
};

// Parse date from backup filename (auto_backup_..., manual_backup_..., cloud_backup_...)
const getDateFromBackupFileName = (fileName: string): Date | null => {
  const match = fileName.match(/^(?:auto|manual|cloud)_backup_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.db$/);
  if (!match) return null;
  const y = match[1];
  const mo = match[2];
  const d = match[3];
  const h = match[4];
  const min = match[5];
  const s = match[6];
  if (!y || !mo || !d || !h || !min || !s) return null;
  const date = new Date(
    parseInt(y, 10),
    parseInt(mo, 10) - 1,
    parseInt(d, 10),
    parseInt(h, 10),
    parseInt(min, 10),
    parseInt(s, 10),
  );
  return isNaN(date.getTime()) ? null : date;
};

// Clean old automatic backups (keep only 2 most recent by date in filename)
const cleanOldAutoBackups = () => {
  try {
    const backupDir = ensureBackupDir();
    const now = Date.now();

    // Remove any backups with future dates in filename (corrupted/wrong clock)
    fs.readdirSync(backupDir)
      .filter(file => file.startsWith("auto_backup_") && file.endsWith(".db"))
      .forEach(file => {
        const dateFromName = getDateFromBackupFileName(file);
        if (dateFromName && dateFromName.getTime() > now) {
          try {
            const filePath = path.join(backupDir, file);
            fs.unlinkSync(filePath);
            logger.info("Removed backup with future date in filename", "Backup", { file });
          } catch (err) {
            logger.error("Failed to remove future-dated backup", "Backup", { file, error: err });
          }
        }
      });

    const files = fs.readdirSync(backupDir)
      .filter(file => file.startsWith("auto_backup_") && file.endsWith(".db"))
      .map(file => {
        const filePath = path.join(backupDir, file);
        const stats = fs.statSync(filePath);
        const dateFromName = getDateFromBackupFileName(file);
        return {
          name: file,
          path: filePath,
          date: dateFromName ?? stats.mtime
        };
      })
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    
    // Keep only the 2 most recent automatic backups
    if (files.length > 2) {
      const filesToDelete = files.slice(2);
      filesToDelete.forEach(file => {
        try {
          fs.unlinkSync(file.path);
          logger.info("Old automatic backup deleted", "Backup", { file: file.name });
        } catch (deleteError) {
          logger.error("Failed to delete old backup", "Backup", { file: file.name, error: deleteError });
        }
      });
    }
    
    logger.info("Automatic backup cleanup completed", "Backup", { 
      totalFiles: files.length, 
      keptFiles: Math.min(files.length, 2),
      deletedFiles: Math.max(0, files.length - 2)
    });
    
    return files.slice(0, 2); // Return the 2 most recent automatic backups
  } catch (error) {
    logger.error("Failed to clean old automatic backups", "Backup", error);
    return [];
  }
};

function isPathInsideBackupDir(filePath: string): boolean {
  const backupDir = path.resolve(ensureBackupDir());
  const resolved = path.resolve(filePath);
  const rel = path.relative(backupDir, resolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Removes temporary `cloud_backup_*.db` created for upload (not shown in backup list). */
function deleteCloudUploadStagingFile(backupPath: string): { success: boolean; error?: string } {
  const raw = String(backupPath ?? "").trim();
  if (!raw) {
    return { success: false, error: "Path is required." };
  }
  if (!isPathInsideBackupDir(raw)) {
    return { success: false, error: "Path must be inside the backup folder." };
  }
  const base = path.basename(raw);
  if (!/^cloud_backup_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/.test(base)) {
    return { success: false, error: "Only temporary cloud upload snapshots can be removed this way." };
  }
  try {
    if (fs.existsSync(raw)) {
      fs.unlinkSync(raw);
    }
    activeCloudStagingPaths.delete(path.resolve(raw));
    return { success: true };
  } catch (e) {
    return { success: false, error: errorMessage(e) };
  }
}

const RESTORE_SAFETY_FILE_RE =
  /^auto_backup_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db\.before_restore$/;

async function deleteRestoreSafetyFile(backupPath: string): Promise<{ success: boolean; error?: string }> {
  const raw = String(backupPath ?? "").trim();
  if (!raw) return { success: false, error: "Path is required." };
  if (!isPathInsideBackupDir(raw)) return { success: false, error: "Path must be inside the backup folder." };
  if (!RESTORE_SAFETY_FILE_RE.test(path.basename(raw))) {
    return { success: false, error: "Only restore safety backups can be removed this way." };
  }
  try {
    if (fs.existsSync(raw)) await fs.promises.unlink(raw);
    return { success: true };
  } catch (error) {
    return { success: false, error: errorMessage(error) };
  }
}

async function cleanTemporaryBackupFiles(): Promise<void> {
  try {
    if (restoreInProgress) {
      logger.info("Temporary backup cleanup skipped - restore operation is active", "Backup");
      return;
    }

    const targetPath = getDatabasePath();
    if (!fs.existsSync(targetPath) || !validateSQLiteFile(targetPath)) {
      logger.warn("Temporary backup cleanup skipped - live database is invalid or unavailable", "Backup");
      return;
    }

    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (error) {
      logger.warn("Temporary backup cleanup skipped - live database health check failed", "Backup", error);
      return;
    }

    const backupDir = ensureBackupDir();
    const now = Date.now();

    for (const fileName of await fs.promises.readdir(backupDir)) {
      if (restoreInProgress) {
        logger.info("Temporary backup cleanup stopped - restore operation started", "Backup");
        break;
      }

      const filePath = path.join(backupDir, fileName);
      if (RESTORE_SAFETY_FILE_RE.test(fileName)) {
        await deleteRestoreSafetyFile(filePath);
        continue;
      }

      if (/^cloud_backup_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/.test(fileName)) {
        const resolvedPath = path.resolve(filePath);
        if (activeCloudStagingPaths.has(resolvedPath)) continue;
        try {
          const stats = await fs.promises.stat(filePath);
          if (stats.mtimeMs < now - STALE_CLOUD_STAGING_GRACE_MS) {
            await fs.promises.unlink(filePath);
            logger.info("Stale cloud upload staging backup deleted", "Backup", { file: fileName });
          }
        } catch (error) {
          logger.warn("Could not clean cloud upload staging backup", "Backup", { file: fileName, error });
        }
      }
    }

    logger.info("Temporary backup cleanup completed", "Backup");
  } catch (error) {
    logger.warn("Temporary backup cleanup failed", "Backup", error);
  }
}

const LISTING_BACKUP_FILE_RE =
  /^(?:auto_backup_|manual_backup_)\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/;

/** Deletes a file shown in backup list UI (auto/manual snapshot or latest cloud download). */
function deleteListedBackupFile(backupPath: string): { success: boolean; error?: string } {
  const raw = String(backupPath ?? "").trim();
  if (!raw) {
    return { success: false, error: "Path is required." };
  }
  if (!isPathInsideBackupDir(raw)) {
    return { success: false, error: "Path must be inside the backup folder." };
  }
  const base = path.basename(raw);
  const ok = LISTING_BACKUP_FILE_RE.test(base) || base === CLOUD_LATEST_FROM_ONLINE_DB;
  if (!ok) {
    return { success: false, error: "This file cannot be deleted from the backup list." };
  }
  try {
    if (fs.existsSync(raw)) {
      fs.unlinkSync(raw);
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: errorMessage(e) };
  }
}

// List available backups
const listBackups = () => {
  try {
    const backupDir = ensureBackupDir();
    const files = fs.readdirSync(backupDir)
      .filter((file) => {
        if (!file.endsWith(".db")) return false;
        if (file.startsWith("auto_backup_") || file.startsWith("manual_backup_")) return true;
        return file === CLOUD_LATEST_FROM_ONLINE_DB;
      })
      .map((file) => {
        const filePath = path.join(backupDir, file);
        const stats = fs.statSync(filePath);
        const isAuto = file.startsWith("auto_backup_");
        const isCloudFromOnline = file === CLOUD_LATEST_FROM_ONLINE_DB;
        const type: "automatic" | "manual" | "cloud" = isAuto
          ? "automatic"
          : isCloudFromOnline
            ? "cloud"
            : "manual";
        const dateFromName = getDateFromBackupFileName(file);
        const displayDate = dateFromName ?? stats.mtime;
        return {
          name: file,
          path: filePath,
          size: stats.size,
          date: displayDate.toISOString(),
          readableDate: displayDate.toLocaleDateString(),
          type,
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));

    return {
      success: true,
      backups: files,
    };
  } catch (error) {
    logger.error("Failed to list backups", "Backup", error);
    return {
      success: false,
      error: errorMessage(error),
    };
  }
};

// Validate SQLite database file
const validateSQLiteFile = (filePath: string): boolean => {
  try {
    if (!fs.existsSync(filePath)) {
      return false;
    }
    
    const stats = fs.statSync(filePath);
    if (stats.size < 100) { // SQLite files should be at least 100 bytes
      return false;
    }
    
    // Read first 16 bytes to check SQLite header
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(16);
    fs.readSync(fd, buffer, 0, 16, 0);
    fs.closeSync(fd);
    
    // SQLite files start with "SQLite format 3\0"
    const sqliteHeader = buffer.toString('ascii');
    return sqliteHeader.startsWith('SQLite format 3');
  } catch (error) {
    logger.error("Failed to validate SQLite file", "Backup", { filePath, error });
    return false;
  }
};

// Restore from backup with full safety checks
const restoreBackup = async (backupPath: string) => {
  let tempBackupPath: string | null = null;
  restoreInProgress = true;
  
  try {
    const targetPath = getDatabasePath();
    
    // 1. Validate backup file exists and is valid
    if (!fs.existsSync(backupPath)) {
      throw new Error("Backup file not found");
    }
    
    if (!validateSQLiteFile(backupPath)) {
      throw new Error("Invalid backup file - not a valid SQLite database");
    }

    if (path.basename(backupPath) === CLOUD_LATEST_FROM_ONLINE_DB) {
      const metaPath = path.join(path.dirname(backupPath), CLOUD_LATEST_FROM_ONLINE_META);
      if (fs.existsSync(metaPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as unknown;
          const meta = parseCloudBackupUploadMeta(raw);
          if (meta) {
            const gate = checkCloudBackupAppVersionGate(meta, app.getVersion());
            if (gate.blocked) {
              return {
                success: false,
                error: `Cloud backup requires app version ${gate.cloudAppVersion} or newer (installed: ${gate.installedAppVersion}).`,
                code: "app_update_required",
                cloudAppVersion: gate.cloudAppVersion,
                installedAppVersion: gate.installedAppVersion,
              };
            }
          }
        } catch {
          /* invalid sidecar — allow restore */
        }
      }
    }
    
    // 2. Create safety backup of current database
    tempBackupPath = getAutoBackupFilePath(new Date()) + ".before_restore";
    if (fs.existsSync(targetPath)) {
      fs.copyFileSync(targetPath, tempBackupPath);
      logger.info("Safety backup created", "Backup", { tempBackupPath });
    }
    
    // 3. Gracefully close database connections
    try {
      await prisma.$disconnect();
      // Small delay to ensure all operations complete
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch (disconnectError) {
      logger.warn("Error during disconnect", "Backup", disconnectError);
    }
    
    // 4. Perform the restore operation
    fs.copyFileSync(backupPath, targetPath);
    
    // 5. Validate the restored database
    if (!validateSQLiteFile(targetPath)) {
      throw new Error("Restored database is invalid - restoring from safety backup");
    }
    
    // 6. Test database connection
    try {
      await prisma.$connect();
      // Test a simple query to ensure database is working
      await prisma.$queryRaw`SELECT 1`;
      await ensureOrdersSchema(prisma);
    } catch (connectError) {
      throw new Error(
        `Database connection failed after restore: ${errorMessage(connectError)}`,
      );
    }

    clearStoredLicenseGrace();
    await prisma.option.deleteMany({
      where: { key: { in: [...LEGACY_LICENSE_OPTION_KEYS] } },
    });
    
    logger.info("Database restored successfully", "Backup", {
      backupPath,
      targetPath,
      safetyBackup: tempBackupPath
    });
    if (tempBackupPath) {
      const deleted = await deleteRestoreSafetyFile(tempBackupPath);
      if (!deleted.success) {
        logger.warn("Could not delete restore safety backup after confirmed success", "Backup", {
          tempBackupPath,
          error: deleted.error,
        });
      }
    }
    notifyMobileSyncChange({
      model: "Database",
      action: "restore",
      transactional: false,
    });
    
    return {
      success: true,
      message: "Database restored successfully",
      safetyBackup: tempBackupPath
    };
    
  } catch (error) {
    logger.error("Database restore failed", "Backup", error);
    
    // 7. Emergency recovery - restore from safety backup if available
    if (tempBackupPath && fs.existsSync(tempBackupPath)) {
      try {
        const targetPath = getDatabasePath();
        fs.copyFileSync(tempBackupPath, targetPath);
        await prisma.$connect();
        await prisma.$queryRaw`SELECT 1`;
        if (!validateSQLiteFile(targetPath)) {
          throw new Error("Emergency recovery database is invalid");
        }
        logger.info("Emergency recovery successful", "Backup", { tempBackupPath });
        const deleted = await deleteRestoreSafetyFile(tempBackupPath);
        if (!deleted.success) {
          logger.warn("Could not delete restore safety backup after emergency recovery", "Backup", {
            tempBackupPath,
            error: deleted.error,
          });
        }
      } catch (recoveryError) {
        logger.error("Emergency recovery failed", "Backup", recoveryError);
      }
    }
    
    // 8. Try to reconnect to database
    try {
      await prisma.$connect();
    } catch (reconnectError) {
      logger.error("Failed to reconnect to database", "Backup", reconnectError);
    }
    
    return {
      success: false,
      error: errorMessage(error),
      safetyBackup: tempBackupPath
    };
  } finally {
    restoreInProgress = false;
  }
};

// Check if database is currently in use
const isDatabaseInUse = async (): Promise<boolean> => {
  try {
    // Try to execute a simple query to check if database is locked
    await prisma.$queryRaw`SELECT 1`;
    return false; // Database is available
  } catch (error) {
    // If we get a "database is locked" error, it's in use
    const message = errorMessage(error);
    return (
      message.includes("database is locked") || message.includes("SQLITE_BUSY")
    );
  }
};

function notifyAutoBackupSuccess() {
  broadcastToAllApps("backup:autoBackupSuccess");
}

function notifyAutoCloudUploadSuccess() {
  broadcastToAllApps("backup:autoCloudUploadSuccess");
}

async function maybeRunAutoCloudUpload(backupPath: string | undefined): Promise<void> {
  if (!backupPath) return;
  try {
    const enabledRaw = await getOption(AUTO_CLOUD_BACKUP_ENABLED_OPTION_KEY);
    if (!isAutoCloudBackupEnabledOptionValue(enabledRaw)) {
      return;
    }
    logger.info("Automatic cloud backup upload starting", "Backup", { backupPath });
    const result = await uploadCloudBackupLatest(null, backupPath, "auto_upload");
    if (result.success === true) {
      logger.info("Automatic cloud backup upload completed", "Backup");
      const lastUser = (await getOption(ACTIVITY_LOG_LAST_USERNAME_KEY))?.trim() || "unknown";
      void createActivityLog({
        username: lastUser,
        action: "activityLog.actions.cloudBackupAutoUploaded",
        details: backupPath,
      }).catch((): undefined => undefined);
      notifyAutoCloudUploadSuccess();
    } else {
      logger.warn("Automatic cloud backup upload failed", "Backup", {
        error: result.error,
        code: result.code,
      });
    }
  } catch (error) {
    logger.warn("Automatic cloud backup upload error", "Backup", error);
  }
}

export function setupBackupHandlers() {
  setTimeout(() => {
    void cleanTemporaryBackupFiles();
  }, BACKUP_CLEANUP_START_DELAY_MS);

  // Ensure daily backup (call when user reaches main app after login). Once per day; toast only when actually created.
  ipcMain.handle("backup:ensureDailyBackup", async () => {
    const tryBackup = async (isRetry: boolean): Promise<{ success: boolean; created?: boolean; skipped?: boolean; error?: string }> => {
      const result = await createAutoBackup();
      if (result.success && !result.skipped) {
        cleanOldAutoBackups();
        void maybeRunAutoCloudUpload(result.backupPath);
        // Only send event for retry (renderer already gets created: true from promise on first try)
        if (isRetry) {
          notifyAutoBackupSuccess();
        }
        return { success: true, created: true };
      }
      if (result.success && result.skipped) {
        return { success: true, skipped: true };
      }
      if (!isRetry) {
        setTimeout(() => {
          tryBackup(true).then((retryResult) => {
            if (retryResult.created) {
              logger.info("Daily backup created on retry", "Backup");
            }
          });
        }, 45000);
      }
      return { success: false, error: result.error };
    };
    return tryBackup(false);
  });

  // Create automatic backup
  ipcMain.handle("backup:create", async () => {
    // Check if database is in use
    if (await isDatabaseInUse()) {
      return {
        success: false,
        error: "Database is currently in use. Please wait and try again."
      };
    }
    
    const result = await createAutoBackup();
    if (result.success) {
      cleanOldAutoBackups(); // Clean old automatic backups after creating new one
    }
    return result;
  });

  // List backups
  ipcMain.handle("backup:list", async () => {
    return listBackups();
  });

  // Restore backup
  ipcMain.handle("backup:restore", async (_, backupPath: string) => {
    // Check if database is in use
    if (await isDatabaseInUse()) {
      return {
        success: false,
        error: "Database is currently in use. Please close all operations and try again."
      };
    }
    
    return await restoreBackup(backupPath);
  });

  // Get backup info
  ipcMain.handle("backup:info", async () => {
    const backupDir = ensureBackupDir();
    const databasePath = getDatabasePath();
    
    return {
      backupDir,
      databasePath,
      backupExists: fs.existsSync(databasePath)
    };
  });

  // Manual backup creation (for admin panel)
  ipcMain.handle("backup:createManual", async () => {
    // Check if database is in use
    if (await isDatabaseInUse()) {
      return {
        success: false,
        error: "Database is currently in use. Please wait and try again."
      };
    }
    
    const result = await createManualBackup();
    if (result.success) {
      // Clean up old automatic backups after manual backup too
      cleanOldAutoBackups();
    }
    return result;
  });

  ipcMain.handle("backup:createCloud", async () => {
    if (await isDatabaseInUse()) {
      return {
        success: false,
        error: "Database is currently in use. Please wait and try again.",
      };
    }

    const result = await createCloudBackup();
    if (result.success) {
      cleanOldAutoBackups();
    }
    return result;
  });

  ipcMain.handle("backup:deleteCloudUploadStaging", (_event, backupPath: string) => {
    return deleteCloudUploadStagingFile(String(backupPath ?? ""));
  });

  ipcMain.handle("backup:deleteListingFile", (_event, backupPath: string) => {
    return deleteListedBackupFile(String(backupPath ?? ""));
  });

  // Manual backup to custom path
  ipcMain.handle("backup:createManualToPath", async (_, customPath: string) => {
    // Check if database is in use
    if (await isDatabaseInUse()) {
      return {
        success: false,
        error: "Database is currently in use. Please wait and try again."
      };
    }
    
    const result = await createManualBackupToPath(customPath);
    if (result.success) {
      // Clean up old automatic backups after manual backup too
      cleanOldAutoBackups();
    }
    return result;
  });

  // Clean up old backups (for admin panel)
  ipcMain.handle("backup:cleanup", async () => {
    try {
      const cleanedFiles = cleanOldAutoBackups();
      return {
        success: true,
        message: `Cleaned up ${cleanedFiles.length} old automatic backups`,
        cleanedFiles: cleanedFiles.map(f => f.name)
      };
    } catch (error) {
      logger.error("Manual cleanup failed", "Backup", error);
      return {
        success: false,
        error: errorMessage(error)
      };
    }
  });

  // Open file dialog for backup path selection
  ipcMain.handle("backup:selectPath", async () => {
    try {
      const result = await dialog.showSaveDialog({
        title: "Select Backup Location",
        defaultPath: `backup_${new Date().toISOString().split('T')[0]}.db`,
        filters: [
          { name: "Database Files", extensions: ["db"] },
          { name: "All Files", extensions: ["*"] }
        ],
        properties: ["createDirectory", "showOverwriteConfirmation"]
      });

      if (result.canceled) {
        return { success: false, canceled: true };
      }

      return {
        success: true,
        filePath: result.filePath
      };
    } catch (error) {
      logger.error("File dialog failed", "Backup", error);
      return {
        success: false,
        error: errorMessage(error)
      };
    }
  });

  // Open file dialog for restore path selection
  ipcMain.handle("backup:selectRestorePath", async () => {
    try {
      const result = await dialog.showOpenDialog({
        title: "Select Backup File to Restore",
        filters: [
          { name: "Database Files", extensions: ["db"] },
          { name: "All Files", extensions: ["*"] }
        ],
        properties: ["openFile"]
      });

      if (result.canceled) {
        return { success: false, canceled: true };
      }

      if (result.filePaths.length === 0) {
        return { success: false, error: "No file selected" };
      }

      return {
        success: true,
        filePath: result.filePaths[0]
      };
    } catch (error) {
      logger.error("Restore file dialog failed", "Backup", error);
      return {
        success: false,
        error: errorMessage(error)
      };
    }
  });
}

// Auto-backup function (call this daily)
export const performDailyBackup = async () => {
  try {
    logger.info("Starting daily automatic backup", "Backup");

    // Skip if database is in use (e.g. app is running) to avoid read failures
    // that get reported as "Source database is corrupted or invalid"
    if (await isDatabaseInUse()) {
      logger.info("Daily automatic backup skipped - database in use, will retry next run", "Backup");
      return { success: true, skipped: true, message: "Database in use" };
    }

    const result = await createAutoBackup();

    if (result.success) {
      if (result.skipped) {
        logger.info("Daily automatic backup skipped - already exists for today", "Backup");
      } else {
        logger.info("Daily automatic backup completed successfully", "Backup");
        cleanOldAutoBackups();
        void maybeRunAutoCloudUpload(result.backupPath);
        // Notify renderer to show success toast
        notifyAutoBackupSuccess();
      }
    } else {
      logger.error("Daily automatic backup failed", "Backup", { error: result.error });
    }
    return result;
  } catch (error) {
    logger.error("Daily automatic backup error", "Backup", error);
    return { success: false, error: errorMessage(error) };
  }
};
