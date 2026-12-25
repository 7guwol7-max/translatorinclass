// electron-updater 로 GitHub Release 에서 새 버전을 확인하고 받아 설치한다 (Windows 설치판).
// 받은 파일은 release 의 latest.yml 에 적힌 SHA-512 와 맞아야만 설치된다.
import { app } from 'electron';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CancellationToken, NsisUpdater } from 'electron-updater';
import type { InstallRecord, InstallRecordStore, UpdateEngine } from './update';

/** 설치 파일 이름 (electron-builder.yml 의 nsis.artifactName) */
const INSTALLER = 'ClassroomInterpreter-Setup.exe';

export function createUpdateEngine(): UpdateEngine | null {
  if (process.platform !== 'win32' || !app.isPackaged) return null;
  const updater = new NsisUpdater();
  updater.autoDownload = false;
  updater.disableWebInstaller = true;
  updater.logger = null;
  updater.on('error', () => undefined); // 오류는 아래 약속(promise)으로 받는다
  return {
    check: async () => {
      const result = await updater.checkForUpdates();
      return result?.isUpdateAvailable ? result.updateInfo.version : null;
    },
    download: (onPercent) => {
      const token = new CancellationToken();
      const progress = (p: { percent: number }) => onPercent(p.percent);
      updater.on('download-progress', progress);
      updater.autoInstallOnAppQuit = true; // 받을 때 켜져 있어야 끝날 때 설치할 준비를 한다. 받은 뒤 installOnQuit 로 정한다
      const done = updater.downloadUpdate(token).then(() => undefined).finally(() => updater.removeListener('download-progress', progress));
      return { done, cancel: () => token.cancel() };
    },
    installOnQuit: (on) => {
      updater.autoInstallOnAppQuit = on;
    },
    installNow: () => updater.quitAndInstall(true, true),
  };
}

/** 설치 없이 압축만 풀어 쓰는 판인지: 설치판이면 실행 파일 옆에 제거 프로그램이 있다 */
export function isPortable(): boolean {
  return !existsSync(path.join(path.dirname(process.execPath), `Uninstall ${app.getName()}.exe`));
}

export function fileInstallRecord(dir: string): InstallRecordStore {
  const file = path.join(dir, 'update.json');
  return {
    load: () => {
      try {
        const r = JSON.parse(readFileSync(file, 'utf8')) as InstallRecord;
        return typeof r.version === 'string' && Number.isFinite(r.tries) && Number.isFinite(r.at) ? r : null;
      } catch {
        return null;
      }
    },
    // 끝나는 도중에 쓰므로 바로 쓴다
    save: (record) => {
      try {
        if (record) writeFileSync(file, JSON.stringify(record), 'utf8');
        else rmSync(file, { force: true });
      } catch {
        // 기록하지 못해도 업데이트는 된다
      }
    },
  };
}

/** 받아 둔 설치 파일이 지금 돌고 있는지 */
export function installerRunning(): boolean {
  const tasklist = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe');
  const result = spawnSync(tasklist, ['/FI', `IMAGENAME eq ${INSTALLER}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
  return (result.stdout ?? '').toLowerCase().includes(INSTALLER.toLowerCase());
}
