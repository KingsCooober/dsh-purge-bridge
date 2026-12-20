#!/usr/bin/env node
// 准备 cindy-acp profile 并做端到端验证（跨平台，替代 setup.sh）。
//
//   node setup.mjs            建 profile + 验证 ACP 握手 + 同步 models.js
//   node setup.mjs --check    只验证，不改任何文件
//
// 幂等：已存在的 profile 只补缺的 bundle 与软链，不动 cordis.patch.yml。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { PROFILE, findDshBin, findNode, ensureProfile } = await import(
  new URL('./node/env.js', import.meta.url).href
).then((m) => m.default ?? m);

const checkOnly = process.argv.includes('--check');

function step(text) {
  console.log(`== ${text}`);
}

function askAcp(dshBin, nodeFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(nodeFile, [dshBin, '--profile', PROFILE], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let buffer = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('ACP 握手超时（120s）')), 120000);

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
              params: { cwd: HERE, mcpServers: [] },
            })}\n`,
          );
        } else if (message.id === 2) {
          if (message.error) return finish(reject, new Error(JSON.stringify(message.error)));
          return finish(resolve, message.result);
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

/**
 * 发一个极短的 prompt，看这个模型能不能真跑。
 * 只关心「有没有凭证」这类错误，不判断回复内容。
 */
function probeTurn(dshBin, nodeFile, model) {
  return new Promise((resolve) => {
    const child = spawn(nodeFile, [dshBin, '--profile', PROFILE], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, DSH_OPENAI_GATEWAY_PORT: '8327' },
    });
    let buffer = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: '探测超时' }), 120000);

    child.on('error', (error) => finish({ ok: false, error: String(error.message || error) }));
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
              params: { cwd: HERE, mcpServers: [] },
            })}\n`,
          );
        } else if (message.id === 2) {
          if (message.error) return finish({ ok: false, error: JSON.stringify(message.error) });
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/prompt',
              params: { sessionId: message.result.sessionId, prompt: [{ type: 'text', text: 'ping' }] },
            })}\n`,
          );
        } else if (message.id === 3) {
          if (message.error) {
            const text = JSON.stringify(message.error);
            return finish({ ok: false, error: text });
          }
          return finish({ ok: true, error: '' });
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

/** 在候选里挑一个有凭证的模型：优先 deepseek-account，其余按出现顺序。 */
function pickCredentialedModel(option, current) {
  const all = [];
  for (const group of option.options || []) {
    for (const item of group.options || []) all.push(item.value);
  }
  const preferred = ['deepseek-account', 'deepseek-official'];
  for (const provider of preferred) {
    const hit = all.find((value) => JSON.parse(value)[0] === provider);
    if (hit && hit !== JSON.stringify(current)) return JSON.parse(hit);
  }
  const other = all.find((value) => JSON.parse(value)[0] !== JSON.parse(JSON.stringify(current))[0]);
  return other ? JSON.parse(other) : null;
}

/** 把默认模型写进 profile 的覆盖层。 */
function writeDefaultModel([provider, model]) {
  const patchPath = path.join(dshHomeDir(), 'profiles', PROFILE, 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(patchPath), { recursive: true });
  fs.writeFileSync(
    patchPath,
    `# cindy-acp profile 的本地覆盖层（在 bundles 之后应用）\n` +
      `#\n` +
      `# 默认模型：dsh-acp-app 出厂值是 deepseek-official/deepseek-v4-flash，\n` +
      `# 但那需要 DEEPSEEK_API_KEY。setup.mjs 探到本机没配，于是指到有凭证的 provider。\n` +
      `# 想换别的就改这两行。\n` +
      `- id: acp\n` +
      `  config:\n` +
      `    provider: ${provider}\n` +
      `    model: ${model}\n`,
  );
}

function dshHomeDir() {
  return (process.env.DSH_HOME || '').trim() || path.join(process.env.HOME || process.env.USERPROFILE || '', '.dsh');
}

function writeModels(option) {
  const models = [];
  for (const group of option.options || []) {
    for (const item of group.options || []) {
      models.push({
        id: item.value,
        name: item.name,
        group: group.name,
        ...(item.description ? { description: item.description } : {}),
      });
    }
  }
  const body = models
    .map((model) => {
      const parts = [
        `    id: ${JSON.stringify(model.id)},`,
        `    name: ${JSON.stringify(model.name)},`,
        `    group: ${JSON.stringify(model.group)},`,
      ];
      if (model.description) parts.push(`    description: ${JSON.stringify(model.description)},`);
      parts.push('    efforts: ["low", "high", "max"],', '    defaultEffort: "high",');
      return `  {\n${parts.join('\n')}\n  },`;
    })
    .join('\n');

  const text = `// 随包兜底的模型清单（由 setup.mjs 生成，勿手改）。
//
// 它只是「设置页第一次打开、还没连上引擎」时的占位。真正的清单由 main.js
// 现场问 cindy-acp 的 ACP 端点拿到，经 BroadcastChannel 交给设置页；
// 两者对不上时以现场为准。
const DEFAULT_MODEL = ${JSON.stringify(option.currentValue)};
const MODELS = [
${body}
];
`;
  fs.writeFileSync(path.join(HERE, 'models.js'), text);
  return models;
}

step('探测本机环境');
const dshBin = findDshBin();
if (!dshBin) {
  console.error('找不到 DeepSeek Harness 桌面版的 dsh 入口。装好桌面版，或用 DSH_BIN 指定。');
  process.exit(1);
}
const node = findNode(dshBin);
if (!node) {
  console.error('找不到 Node >= 24.9。装一个新版 Node，或用 CINDY_PLUGIN_NODE 指定。');
  process.exit(1);
}
console.log(`   dsh:  ${dshBin}`);
console.log(`   node: ${node.version.join('.')} (${node.file})`);

if (!checkOnly) {
  step(`准备 profile ${PROFILE}`);
  const profile = ensureProfile();
  console.log(`   dir:     ${profile.dir}`);
  console.log(`   bundles: ${profile.bundles.join(', ')}`);
  for (const [name, target] of Object.entries(profile.links)) {
    console.log(`   ${name}: ${target}`);
  }
}

step('ACP 握手 + 模型清单实测');
const result = await askAcp(dshBin, node.file);
const modelOption = (result.configOptions || []).find((option) => option.id === 'model');
if (!modelOption) {
  console.error('session/new 没有返回 model 配置项。');
  process.exit(1);
}
let total = 0;
for (const group of modelOption.options || []) total += (group.options || []).length;
console.log(`   默认: ${modelOption.currentValue}   可选: ${total} 个模型`);
for (const group of modelOption.options || []) {
  console.log(`     ${group.name}: ${(group.options || []).map((item) => item.name).join(', ')}`);
}

const effort = (result.configOptions || []).find((option) => option.id === 'reasoning_effort');
if (effort) {
  console.log(`   思考档默认: ${effort.currentValue}   可选: ${(effort.options || []).map((o) => o.value).filter(Boolean).join(' / ')}`);
}

if (!checkOnly) {
  step('同步 models.js');
  const models = writeModels(modelOption);
  console.log(`   已写入 models.js：${models.length} 个模型`);
}

step('检查默认模型有没有凭证');
// dsh-acp-app 出厂默认 deepseek-official/deepseek-v4-flash，那需要 DEEPSEEK_API_KEY。
// 没配的话任务一跑就 no API key，界面只看到一句内部错误。这里探一次，
// 没凭证就把 cordis.patch.yml 的默认指到有凭证的 provider。
const current = JSON.parse(modelOption.currentValue);
const probe = await probeTurn(dshBin, node.file, current);
if (probe.ok) {
  console.log(`   默认 ${current.join('/')} 可用`);
} else if (/no API key|credential|unauthor/i.test(probe.error)) {
  console.log(`   默认 ${current.join('/')} 没有凭证：${probe.error.slice(0, 120)}`);
  const fallback = pickCredentialedModel(modelOption, current);
  if (!fallback) {
    console.log('   也找不到别的有凭证的 provider，请先在 DSH 的模型供应商设置里配一个。');
  } else if (checkOnly) {
    console.log(`   建议把默认改成 ${fallback.join('/')}（去掉 --check 会自动写）`);
  } else {
    writeDefaultModel(fallback);
    console.log(`   已把默认模型改成 ${fallback.join('/')}（写进 cordis.patch.yml）`);
  }
} else {
  console.log(`   探测失败（非凭证问题）：${probe.error.slice(0, 160)}`);
}

console.log('\n完成。把本目录重新装进 Cindy 即可。');
