// 随包 Node 工作进程：JSON-RPC stdio，用来响应 probe_dsh 探针与模型清单拉取。
// 由宿主按需启动，一次一行 JSON-RPC 2.0，stdout 只写协议消息，日志走 stderr。
//
// 与 1.3.0 的差别：不再写死 /Applications 下的 dsh 路径，也不再假设 purge 包
// 一定在 desktop profile 里 —— 全部交给 env.js 探测（Windows / macOS / Linux 通用）。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PROFILE, dshHome, findDshBin, findNode, ensureProfile, findPackageDir } = require('./env');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function probe() {
  const dshBin = findDshBin();
  const node = findNode(dshBin);
  const purgeDir = findPackageDir('dsh-purge-community');
  const hubDir = findPackageDir('dsh-providers-hub');

  let purgeVersion = '';
  if (purgeDir) purgeVersion = readJson(path.join(purgeDir, 'package.json'))?.version || '';

  let hubVersion = '';
  if (hubDir) hubVersion = readJson(path.join(hubDir, 'package.json'))?.version || '';

  const profileDir = path.join(dshHome(), 'profiles', PROFILE);
  const applied = readJson(path.join(dshHome(), 'dsh-purge', 'applied.json'));

  return {
    platform: `${process.platform}-${process.arch}`,
    dsh: dshBin || null,
    dshVersion: dshBin ? readJson(path.join(path.dirname(dshBin), '..', 'package.json'))?.version || '' : '',
    node: node ? `${node.version.join('.')} (${node.file})` : null,
    profile: PROFILE,
    profileDir,
    profileExists: fs.existsSync(path.join(profileDir, 'package.json')),
    purgeVersion,
    hubVersion,
    purgeApplied: applied ? applied.version || true : false,
  };
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

/**
 * 现场问一次 cindy-acp 的 ACP 端点，把它真实公布的 configOptions 取回来。
 * 供设置页「重新检测」用：不用重新打包就能跟上 profile 里 provider 的增减。
 */
// Cindy 宿主对单次 Node 请求的 timeoutMs 上限是 120000（见 app.asar 的 MAX_REQUEST_TIMEOUT_MS）。
// 1.4.0 传的是 180000，会被宿主在启动 worker 之前直接判 INVALID_REQUEST，所以「重新检测」永远是失败回落。
const MAX_REQUEST_TIMEOUT_MS = 120000;

// Cindy 的思考档位 id 只有这几档（见 plugin-harnesses 文档）。
const CINDY_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const FALLBACK_EFFORTS = ['low', 'high', 'max'];

function effortsFrom(result) {
  const option = (result.configOptions || []).find((item) => item.id === 'reasoning_effort');
  const seen = [];
  for (const item of (option && option.options) || []) {
    if (item && typeof item.value === 'string' && CINDY_EFFORTS.includes(item.value) && !seen.includes(item.value)) {
      seen.push(item.value);
    }
  }
  const efforts = seen.length ? seen : FALLBACK_EFFORTS.slice();
  const current = option && typeof option.currentValue === 'string' ? option.currentValue : '';
  const defaultEffort = efforts.includes(current) ? current : (efforts.includes('high') ? 'high' : efforts[efforts.length - 1]);
  return { efforts, defaultEffort };
}

function listModels() {
  const dshBin = findDshBin();
  if (!dshBin) return Promise.reject(new Error('找不到 dsh 入口'));
  const node = findNode(dshBin);
  if (!node) return Promise.reject(new Error('找不到可用的 Node'));

  const { spawn } = require('node:child_process');
  return new Promise((resolve, reject) => {
    const child = spawn(node.file, [dshBin, '--profile', PROFILE], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let buffer = '';
    let done = false;
    // 心跳：宿主的 maxTotalMs 靠「worker 还在输出」续期；ACP 握手期间保持安静会让沉默窗口过期。
    const beat = setInterval(() => {
      try {
        process.stderr.write('dsh-purge-bridge: still waiting for ACP handshake...\n');
      } catch {
        /* 已关闭 */
      }
    }, 10000);
    if (typeof beat.unref === 'function') beat.unref();
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearInterval(beat);
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('ACP 握手超时')), MAX_REQUEST_TIMEOUT_MS);

    child.on('error', (error) => finish(reject, error));
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: process.cwd(), mcpServers: [] },
            })}\n`,
          );
        } else if (message.id === 2) {
          if (message.error) return finish(reject, new Error(JSON.stringify(message.error)));
          const result = message.result || {};
          const model = (result.configOptions || []).find((option) => option.id === 'model');
          if (!model) return finish(reject, new Error('session/new 没有返回 model 配置项'));
          const { efforts, defaultEffort } = effortsFrom(result);
          const models = [];
          for (const group of model.options || []) {
            for (const item of group.options || []) {
              models.push({
                id: item.value,
                name: item.name,
                group: group.name,
                ...(item.description ? { description: item.description } : {}),
                efforts: efforts.slice(),
                defaultEffort,
              });
            }
          }
          return finish(resolve, { currentValue: model.currentValue, models });
        }
      }
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      })}\n`,
    );
  });
}

function handle(msg) {
  if (msg.method === 'initialize') return reply(msg.id, { protocolVersion: 1, capabilities: {} });
  if (msg.method === 'probe') return reply(msg.id, probe());
  if (msg.method === 'prepare') {
    try {
      return reply(msg.id, ensureProfile());
    } catch (error) {
      return replyError(msg.id, -32000, String(error && error.message ? error.message : error));
    }
  }
  if (msg.method === 'models') {
    listModels().then(
      (result) => reply(msg.id, result),
      (error) => replyError(msg.id, -32000, String(error && error.message ? error.message : error)),
    );
    return undefined;
  }
  if (msg.id !== undefined) return replyError(msg.id, -32601, 'method not found');
  return undefined;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg);
  }
});
process.stderr.write('dsh-purge-bridge worker ready\n');
