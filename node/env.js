// 本机环境探测：DSH 安装位置、可用 node、cindy-acp profile 的自愈。
// 跨平台（Windows / macOS / Linux），全部用真实文件系统判定，不猜。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PROFILE = 'cindy-acp';
const MIN_MAJOR = 24;
const MIN_MINOR = 9;

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';

function home() {
  return os.homedir();
}

function dshHome() {
  const fromEnv = (process.env.DSH_HOME || '').trim();
  return fromEnv || path.join(home(), '.dsh');
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ── dsh 入口 ────────────────────────────────────────────────────────────────

const DSH_ENTRY_REL = path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

/** 由桌面版安装根推出 dsh 的 bin.js。 */
function dshBinInInstallRoot(root) {
  return path.join(root, 'resources', 'app', 'dsh', DSH_ENTRY_REL);
}

function installRootCandidates() {
  const out = [];
  if (IS_WIN) {
    for (const base of [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramW6432,
      // 插件 Node 工作进程拿到的是裁剪过的环境变量，ProgramFiles 可能不在里面，
      // 这里留一份字面量兜底（Windows 安装目录只有这两种形态）。
      'C:\\Program Files',
      'C:\\Program Files (x86)',
    ]) {
      if (base) out.push(path.join(base, 'DeepSeek Harness'));
    }
  } else if (process.platform === 'darwin') {
    out.push('/Applications/DeepSeek Harness.app');
    out.push(path.join(home(), 'Applications', 'DeepSeek Harness.app'));
  } else {
    out.push('/opt/DeepSeek Harness');
    out.push(path.join(home(), '.local', 'share', 'DeepSeek Harness'));
  }
  return out;
}

/** 找 dsh 的 lib/bin.js。返回绝对路径或空串。 */
function findDshBin() {
  const explicit = [process.env.DSH_BIN, process.env.DSH_ENTRY].map((v) => (v || '').trim()).filter(Boolean);
  for (const candidate of explicit) {
    // DSH_BIN 可以指 bin.js 本身，也可以指安装根 / app 目录。
    if (isFile(candidate) && candidate.endsWith('.js')) return candidate;
    for (const guess of [
      path.join(candidate, DSH_ENTRY_REL),
      path.join(candidate, 'dsh', DSH_ENTRY_REL),
      dshBinInInstallRoot(candidate),
    ]) {
      if (isFile(guess)) return guess;
    }
  }

  for (const root of installRootCandidates()) {
    const bin = dshBinInInstallRoot(root);
    if (isFile(bin)) return bin;
  }

  // 兜底：在 DSH_HOME 里找一份独立的 dsh 安装（有些机器是 npm -g 装的）。
  for (const root of [
    path.join(dshHome(), 'installations'),
    path.join(home(), '.local', 'share', 'deepseek-harness'),
  ]) {
    let names = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const bin = path.join(root, name, DSH_ENTRY_REL);
      if (isFile(bin)) return bin;
    }
  }
  return '';
}

// ── node ───────────────────────────────────────────────────────────────────

/** 由 dsh 的 bin.js 反推安装根，再找桌面版自带的 node。 */
function bundledNodeFromDsh(dshBin) {
  const out = [];
  let dir = path.dirname(dshBin);
  for (let depth = 0; depth < 10; depth += 1) {
    const resources = path.join(dir, 'resources');
    let entries = [];
    try {
      entries = fs.readdirSync(resources);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (name !== 'runtime' && !/^runtime\./.test(name)) continue;
      const base = path.join(resources, name, 'primary-runtime', 'dependencies', 'node', 'bin');
      out.push(path.join(base, `node${EXE}`));
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

function pushUnique(list, seen, file) {
  if (!file) return;
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    return;
  }
  if (seen.has(real)) return;
  seen.add(real);
  list.push(file);
}

/** 所有候选 node，按可信度排序。 */
function nodeCandidates(dshBin) {
  const found = [];
  const seen = new Set();

  pushUnique(found, seen, process.env.CINDY_PLUGIN_NODE);
  pushUnique(found, seen, process.env.DSH_NODE);

  // 桌面版自带的 node：版本一定够，且与宿主同源。
  if (dshBin) for (const file of bundledNodeFromDsh(dshBin)) pushUnique(found, seen, file);

  // PATH 上的 node
  for (const dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    pushUnique(found, seen, path.join(dir, `node${EXE}`));
  }

  if (IS_WIN) {
    for (const base of [
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs', 'current'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Volta', 'bin'),
      process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
    ]) {
      if (base) pushUnique(found, seen, path.join(base, 'node.exe'));
    }
    // nvm-windows：新版优先
    const nvmRoot = process.env.NVM_HOME || (process.env.APPDATA && path.join(process.env.APPDATA, 'nvm'));
    for (const version of newestFirst(listDir(nvmRoot))) {
      pushUnique(found, seen, path.join(nvmRoot, version, 'node.exe'));
    }
    // fnm / volta 的版本目录
    const fnmRoot = process.env.APPDATA && path.join(process.env.APPDATA, 'fnm', 'node-versions');
    for (const version of newestFirst(listDir(fnmRoot))) {
      pushUnique(found, seen, path.join(fnmRoot, version, 'installation', 'node.exe'));
    }
  } else {
    for (const file of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
      pushUnique(found, seen, file);
    }
    const nvm = path.join(home(), '.nvm', 'versions', 'node');
    for (const version of newestFirst(listDir(nvm))) {
      pushUnique(found, seen, path.join(nvm, version, 'bin', 'node'));
    }
    for (const dir of [
      path.join(home(), '.volta', 'bin'),
      path.join(home(), '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    ]) {
      pushUnique(found, seen, path.join(dir, 'node'));
    }
  }

  return found;
}

function listDir(dir) {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** v24.9.0 / v24.9.0-x64 这类名字按版本号倒序。 */
function newestFirst(names) {
  const pick = (v) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  return names
    .filter((name) => pick(name) !== null)
    .sort((a, b) => {
      const [a1, a2, a3] = pick(a);
      const [b1, b2, b3] = pick(b);
      return b1 - a1 || b2 - a2 || b3 - a3;
    });
}

/** 跑一次 node -p 拿版本；跑不起来返回 null。 */
function nodeVersion(file) {
  try {
    const out = execFileSync(file, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const [major, minor] = out.split('.').map(Number);
    if (!Number.isFinite(major)) return null;
    return [major, minor];
  } catch {
    return null;
  }
}

function isNewEnough(version) {
  return version[0] > MIN_MAJOR || (version[0] === MIN_MAJOR && version[1] >= MIN_MINOR);
}

/** 找第一个版本够新的 node。返回 { file, version } 或 null。 */
function findNode(dshBin) {
  for (const file of nodeCandidates(dshBin)) {
    if (!isFile(file)) continue;
    const version = nodeVersion(file);
    if (version && isNewEnough(version)) return { file, version };
  }
  return null;
}

// ── profile ────────────────────────────────────────────────────────────────

const BASE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'];
const OPTIONAL_BUNDLES = ['dsh-providers-hub', 'dsh-purge-community'];

/** 在所有已知位置里找某个包目录。 */
function findPackageDir(name) {
  const roots = [
    path.join(dshHome(), 'profiles'),
  ];
  const found = [];
  for (const profiles of roots) {
    for (const profile of listDir(profiles)) {
      const dir = path.join(profiles, profile, 'node_modules', name);
      if (isDir(dir)) found.push(dir);
    }
  }
  // purge 的本地包缓存（解包目录）
  if (name === 'dsh-purge-community') {
    const pkgs = path.join(dshHome(), 'dsh-purge-community', 'pkgs');
    for (const entry of listDir(pkgs)) {
      const dir = path.join(pkgs, entry, name);
      if (isDir(dir)) found.push(dir);
    }
  }
  // 偏好 desktop profile（用户日常用的那份，依赖最全）
  found.sort((a, b) => {
    const score = (p) => (p.includes(`${path.sep}desktop${path.sep}`) ? 0 : 1);
    return score(a) - score(b);
  });
  return found[0] || '';
}

function linkDir(target, linkPath) {
  let current = '';
  try {
    current = fs.realpathSync(linkPath);
  } catch {
    current = '';
  }
  if (current && current === fs.realpathSync(target)) return 'kept';
  try {
    const st = fs.lstatSync(linkPath);
    if (st.isSymbolicLink() || st.isDirectory()) fs.rmSync(linkPath, { recursive: true, force: true });
    else fs.unlinkSync(linkPath);
  } catch {
    /* 不存在 */
  }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  // Windows 用 junction：不需要管理员权限，也不需要开发者模式。
  fs.symlinkSync(target, linkPath, IS_WIN ? 'junction' : 'dir');
  return 'linked';
}

/**
 * 保证 $DSH_HOME/profiles/cindy-acp 存在且依赖可用。
 * 幂等：已存在就只补缺的 bundle 和软链，不动用户的 cordis.patch.yml。
 */
function ensureProfile() {
  const dir = path.join(dshHome(), 'profiles', PROFILE);
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });

  const links = {};
  for (const name of OPTIONAL_BUNDLES) {
    const target = findPackageDir(name);
    if (!target) continue;
    try {
      linkDir(target, path.join(dir, 'node_modules', name));
      links[name] = target;
    } catch (error) {
      links[name] = `link-failed: ${error.message}`;
    }
  }

  const bundles = [...BASE_BUNDLES, ...OPTIONAL_BUNDLES.filter((name) => links[name] && !String(links[name]).startsWith('link-failed'))];
  const wanted = {
    name: `dsh-profile-${PROFILE}`,
    private: true,
    dependencies: Object.fromEntries(OPTIONAL_BUNDLES.map((name) => [name, '*'])),
    dsh: { profile: { bundles } },
  };
  const pkgPath = path.join(dir, 'package.json');
  let current = null;
  try {
    current = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    current = null;
  }
  const currentBundles = current?.dsh?.profile?.bundles;
  if (!Array.isArray(currentBundles) || JSON.stringify(currentBundles) !== JSON.stringify(bundles)) {
    fs.writeFileSync(pkgPath, `${JSON.stringify(wanted, null, 2)}\n`);
  }

  const root = path.join(dir, 'cordis.yml');
  if (!isFile(root)) fs.writeFileSync(root, '[]\n');
  const patch = path.join(dir, 'cordis.patch.yml');
  if (!isFile(patch)) fs.writeFileSync(patch, '# cindy-acp profile 的本地覆盖层（在 bundles 之后应用）\n[]\n');
  const workspace = path.join(dir, 'pnpm-workspace.yaml');
  if (!isFile(workspace)) fs.writeFileSync(workspace, 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n');

  return { dir, bundles, links };
}

module.exports = {
  PROFILE,
  MIN_MAJOR,
  MIN_MINOR,
  IS_WIN,
  dshHome,
  findDshBin,
  findNode,
  ensureProfile,
  findPackageDir,
};
