/**
 * 共享存储目录与跨位置数据迁移（运行期零 vscode 依赖）
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import { getAppDataDir } from './platformPaths';
import { atomicWriteJsonSync, readJsonFileSafe, withFileLockSync } from './atomicFile';

export { getAppDataDir } from './platformPaths';
interface LegacyAccountItem { email?: string; [key: string]: unknown; }

export function getSharedStorageDir(): string {
  const dir = process.env.KITE_SHARED_DIR?.trim() || path.join(getAppDataDir(), '.antigravity-kite');
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (err) { console.warn(`[storage] Failed to create shared storage dir ${dir}:`, err instanceof Error ? err.message : String(err)); }
  return dir;
}

export function migrateDataIfNeeded(context: vscode.ExtensionContext, filename: string): string {
  const sharedDir = getSharedStorageDir(), targetPath = path.join(sharedDir, filename), legacyPath = path.join(context.globalStorageUri.fsPath, filename);
  if (!fs.existsSync(legacyPath)) return sharedDir;
  try {
    if (!fs.existsSync(targetPath)) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(legacyPath, targetPath);
      if (filename === 'accounts.json') { try { fs.chmodSync(targetPath, 0o600); } catch {} }
      console.log(`[storage] Initial migrated ${filename} from globalStorage to shared storage`);
    } else if (filename === 'accounts.json') {
      const merged = withFileLockSync(targetPath, () => {
        const legacyRes = readJsonFileSafe<unknown>(legacyPath), sharedRes = readJsonFileSafe<unknown>(targetPath);
        if (legacyRes.status !== 'ok' || sharedRes.status !== 'ok') {
          console.error('[storage] Aborting accounts migration merge due to read failure', { legacyStatus: legacyRes.status, sharedStatus: sharedRes.status });
          return false;
        }
        if (!Array.isArray(legacyRes.data) || !Array.isArray(sharedRes.data)) {
          console.error('[storage] Aborting accounts migration merge: non-array payload');
          return false;
        }
        const mergedList = [...(sharedRes.data as LegacyAccountItem[])];
        const existingEmails = new Set(mergedList.map((x) => (typeof x?.email === 'string' ? x.email.toLowerCase() : '')).filter(Boolean));
        for (const item of legacyRes.data as LegacyAccountItem[]) {
          if (item && typeof item.email === 'string' && item.email && !existingEmails.has(item.email.toLowerCase())) {
            existingEmails.add(item.email.toLowerCase());
            mergedList.push(item);
          }
        }
        atomicWriteJsonSync(targetPath, mergedList, 0o600);
        console.log('[storage] Merged accounts from legacy globalStorage to shared storage');
        return true;
      });
      if (!merged) return sharedDir;
    } else {
      console.log(`[storage] Shared ${filename} already exists, skipping copy`);
    }
    const backupPath = `${legacyPath}.migrated`;
    fs.renameSync(legacyPath, backupPath);
    console.log(`[storage] Backed up legacy data to ${backupPath}`);
  } catch (e) { console.error(`[storage] Failed to migrate/merge ${filename}:`, e); }
  return sharedDir;
}
