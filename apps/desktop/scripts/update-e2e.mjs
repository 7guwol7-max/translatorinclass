// 자동 업데이트를 Windows 에서 실제로 해 본다 (CI 전용. 이 PC 에 프로그램을 설치하고 지운다).
//   node scripts/update-e2e.mjs <지금 설치판 폴더> <더 높은 버전 설치판 폴더> <화면 그림 폴더>
// 설치한 앱의 app-update.yml 만 이 PC 의 서버로 바꿔, 나머지는 선생님 PC 에서와 똑같이 움직인다.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright-core';

if (process.platform !== 'win32' || !process.env.CI) throw new Error('Windows CI 에서만 돌린다');
const [oldDir, newDir, shots] = process.argv.slice(2).map((d) => path.resolve(d));
mkdirSync(shots, { recursive: true });
const SETUP = 'ClassroomInterpreter-Setup.exe';
const APP = 'ClassroomInterpreter.exe';
const USER_DATA = path.join(process.env.APPDATA, 'ClassroomInterpreter');
const PROGRAMS = path.join(process.env.LOCALAPPDATA, 'Programs');
const versionIn = (dir) => /^version: (.+)$/m.exec(readFileSync(path.join(dir, 'latest.yml'), 'utf8'))[1].trim();
const oldVersion = versionIn(oldDir);
const newVersion = versionIn(newDir);

const started = Date.now();
const log = (text) => console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(3)}초] ${text}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(what, ok, detail = '') {
  log(`${ok ? 'OK  ' : 'FAIL'} ${what}${detail === '' ? '' : ` (${detail})`}`);
  if (!ok) throw new Error(what);
}
async function until(what, limitMs, fn) {
  const end = Date.now() + limitMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(400);
  }
  throw new Error(`${what}: ${limitMs / 1000}초 안에 되지 않음`);
}

const running = (image) => spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).stdout.toLowerCase().includes(image.toLowerCase());
const installedExe = () => readdirSync(PROGRAMS).map((d) => path.join(PROGRAMS, d, APP)).find((f) => existsSync(f)) ?? null;
const exeVersion = (file) => spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${file}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).stdout.trim();

// GitHub Release 와 같은 주소 모양(…/v<버전>/파일)으로 두 버전을 내준다
let sent = 0;
const server = createServer((req, res) => {
  const [, version, name] = /^\/v([\d.]+)\/([\w.-]+)$/.exec(new URL(req.url, 'http://x').pathname) ?? [];
  const file = version && path.join(version === newVersion ? newDir : oldDir, name);
  if (!file || !existsSync(file)) return void res.writeHead(404).end();
  const size = statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Number(range[2]) : size - 1;
  if (name === SETUP) sent += end - start + 1;
  res.writeHead(range ? 206 : 200, { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
  createReadStream(file, { start, end }).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const feed = `provider: generic\nurl: http://127.0.0.1:${server.address().port}/v${newVersion}/\nuseMultipleRangeRequest: false\nupdaterCacheDirName: classroom-interpreter-updater\n`;
const useLocalFeed = (exe) => {
  const file = path.join(path.dirname(exe), 'resources', 'app-update.yml');
  check('앱 안에 GitHub 업데이트 주소가 들어 있다', /provider: github/.test(readFileSync(file, 'utf8')));
  writeFileSync(file, feed);
};

async function open(exe) {
  const app = await _electron.launch({ executablePath: exe });
  const win = await until('컨트롤 창', 30_000, () => app.windows().find((w) => w.url().includes('/control/')));
  await until('화면 준비', 20_000, () => win.evaluate(() => Boolean(document.getElementById('appVersion')?.textContent)));
  return { app, win };
}
async function close({ app, win }) {
  const closed = app.waitForEvent('close', { timeout: 20_000 });
  await win.evaluate(() => window.close()).catch(() => undefined);
  await closed;
}
const phase = (win) => win.evaluate(() => window.api.getUpdate());
async function install() {
  const result = spawnSync(path.join(oldDir, SETUP), ['/S', '/currentuser'], { timeout: 180_000 });
  const exe = installedExe();
  check(`${oldVersion} 설치`, result.status === 0 && exe !== null && exeVersion(exe).startsWith(oldVersion), exe ?? `status ${result.status}`);
  useLocalFeed(exe);
  return exe;
}
async function ready(win) {
  await until('새 버전 받기', 120_000, async () => {
    const s = await phase(win);
    if (s.phase === 'error') throw new Error('업데이트 오류');
    return s.phase === 'ready';
  });
}
const updated = (exe) => until('새 버전 설치', 180_000, () => existsSync(exe) && !running(SETUP) && exeVersion(exe).startsWith(newVersion));

log(`${oldVersion} → ${newVersion}`);
let exe = await install();

// 1. 설치가 도는 동안 옛 버전을 다시 켜면 스스로 끝난다 (같은 이름의 다른 프로그램으로 흉내)
mkdirSync(USER_DATA, { recursive: true });
const record = path.join(USER_DATA, 'update.json');
writeFileSync(record, JSON.stringify({ version: newVersion, tries: 1, at: Date.now() }));
const fake = path.join(mkdtempSync(path.join(tmpdir(), 'fake-')), SETUP);
copyFileSync(process.execPath, fake);
const installer = spawn(fake, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
await until('흉내 낸 설치 프로그램', 20_000, () => running(SETUP));
const early = spawn(exe, [], { stdio: 'ignore' });
const code = await Promise.race([new Promise((r) => early.once('exit', r)), sleep(20_000).then(() => 'still running')]);
installer.kill();
check('설치 중에 켜면 바로 끝난다', code === 0, String(code));

// 2. 받아 두었다가 창을 닫으면 설치된다
let ui = await open(exe);
await ui.win.screenshot({ path: path.join(shots, 'win-first-run.png') });
await ui.win.evaluate(() => window.api.updateSettings({ guideSeen: true, onboarded: true, overlayFontSize: 44 }));
await ready(ui.win);
const full = statSync(path.join(newDir, SETUP)).size;
check('바뀐 부분만 받는다', sent < full / 2, `${(sent / 1e6).toFixed(1)}MB / ${(full / 1e6).toFixed(1)}MB`);
await ui.win.reload();
await until('알림 카드', 20_000, () => ui.win.isVisible('#updateCard'));
await ui.win.click('.nav[data-page="update"]');
await ui.win.screenshot({ path: path.join(shots, 'win-update-ready.png') });
check('준비됐다고 알린다', (await ui.win.textContent('#updateTitle')).includes(newVersion) && (await ui.win.isVisible('#updateInstall')), await ui.win.textContent('#updateCard'));
await close(ui);
log('창을 닫음');
await updated(exe);
check('닫으면 설치된다', true, exeVersion(exe));
check('저절로 다시 켜지지는 않는다', !running(APP));

// 3. 새 버전이 켜지고 설정이 남아 있다
useLocalFeed(exe);
ui = await open(exe);
const kept = await ui.win.evaluate(async () => ({ version: await window.api.getVersion(), font: (await window.api.getSettings()).overlayFontSize }));
check('새 버전으로 켜지고 설정이 남는다', kept.version === newVersion && kept.font === 44, JSON.stringify(kept));
check('설치 기록을 지운다', !existsSync(record));
await until('최신이라고 알림', 30_000, async () => (await phase(ui.win)).phase === 'latest');
await ui.win.screenshot({ path: path.join(shots, 'win-updated.png') });
await close(ui);

// 4. 지금 설치: 설치한 뒤 저절로 다시 켜진다
exe = await install();
ui = await open(exe);
await ready(ui.win);
const gone = ui.app.waitForEvent('close', { timeout: 30_000 });
await ui.win.click('#updateCardButton').catch(() => undefined);
await gone;
await until('다시 켜짐', 180_000, () => existsSync(exe) && exeVersion(exe).startsWith(newVersion) && running(APP));
check('지금 설치를 누르면 설치하고 다시 켜진다', true, exeVersion(exe));
spawnSync('taskkill', ['/IM', APP, '/F', '/T']);
await until('설치 프로그램 끝남', 60_000, () => !running(SETUP));

// 5. 압축판은 알려 주기만 한다
const zipDir = mkdtempSync(path.join(tmpdir(), 'portable-'));
spawnSync('tar', ['-xf', path.join(oldDir, 'ClassroomInterpreter-Portable-win-x64.zip'), '-C', zipDir]);
const portable = path.join(zipDir, APP);
useLocalFeed(portable);
ui = await open(portable);
const seen = await until('압축판 안내', 30_000, async () => {
  const s = await phase(ui.win);
  return s.phase === 'manual' ? s : null;
});
check('압축판은 직접 받도록 알린다', seen.reason === 'portable' && seen.version === newVersion, JSON.stringify(seen));
await close(ui);

rmSync(zipDir, { recursive: true, force: true });
server.close();
log('모두 통과');
process.exit(0);
