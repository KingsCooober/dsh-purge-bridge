// Cindy ACP 入口：把 Cindy 的 stdin/stdout 原样转发给本机 dsh 的 cindy-acp 破甲 profile。
//
// 三条硬性约束（都是实测踩出来的，跨平台通用）：
// 1) 不能用 process.execPath —— Cindy 正式包关闭了 Electron RunAsNode，
//    拿它 spawn 会报 `FATAL: Unable to find helper app` 立刻退出。
//    ⇒ 一律用真实 node（优先 DSH 桌面版自带的 node，其次 PATH / nvm / volta / fnm）。
// 2) 不能用低版本 node —— dsh 要 Node >= 24.9（用到 import.meta.main、node:util parseEnv）。
//    ⇒ 逐个候选探 process.versions.node，取第一个够新的。
// 3) dsh 的安装路径不是常量 —— macOS 在 /Applications，Windows 在
//    %LOCALAPPDATA%\Programs\DeepSeek Harness，Linux 在别处。
//    ⇒ 全部走 env.js 的探测，不再写死 /Applications。
//
// 另外：cindy-acp profile 若不存在，这里会自愈建出来（幂等），
// 否则 dsh 直接 "profile does not exist" 退出，界面上表现为「引擎起不来」。
'use strict';

const { spawn } = require('node:child_process');
const { PROFILE, MIN_MAJOR, MIN_MINOR, findDshBin, findNode, ensureProfile } = require('./env');

function fail(message) {
  console.error(`dsh-purge-bridge: ${message}`);
  process.exit(1);
}

function launch() {
  const dshBin = findDshBin();
  if (!dshBin) {
    fail(
      '找不到 dsh 的入口 lib/bin.js。\n' +
        '请安装 DeepSeek Harness 桌面版，或用 DSH_BIN 指向 ' +
        '.../resources/app/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js。',
    );
  }

  const node = findNode(dshBin);
  if (!node) {
    fail(
      `需要 Node >= ${MIN_MAJOR}.${MIN_MINOR} 才能跑 dsh，本机没找到。\n` +
        '装一个新版 Node，或用 CINDY_PLUGIN_NODE 指向它。',
    );
  }
  console.error(`dsh-purge-bridge: dsh=${dshBin}`);
  console.error(`dsh-purge-bridge: node ${node.version.join('.')} (${node.file})`);

  let profile;
  try {
    profile = ensureProfile();
  } catch (error) {
    fail(`准备 ${PROFILE} profile 失败：${error.message}`);
  }
  console.error(`dsh-purge-bridge: profile=${profile.dir} bundles=${profile.bundles.join(',')}`);

  // dsh-providers-hub 会顺带起一个本机 OpenAI 兼容网关，默认 127.0.0.1:8326。
  // desktop profile 的那份 DSH 已经在占这个端口，cindy-acp 这份再抢会
  // EADDRINUSE（不致命，但日志里全是红字，且第三方 provider 的路由会飘到别人的进程）。
  // 这里给 acp profile 一个独立端口；用户显式设过就不覆盖。
  const env = { ...process.env };
  if (!(env.DSH_OPENAI_GATEWAY_PORT || '').trim()) env.DSH_OPENAI_GATEWAY_PORT = '8327';

  // Cindy 的宿主环境会带一堆自己的变量；这里只透传，不改写。
  const child = spawn(node.file, [dshBin, '--profile', PROFILE], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    env,
  });

  let settled = false;

  // 引擎只要吐出第一个字节，就说明它起来了 —— 之后是长驻会话，不能再有超时。
  let startGuard = null;
  const disarmGuard = () => {
    if (startGuard !== null) {
      clearTimeout(startGuard);
      startGuard = null;
    }
  };

  child.on('spawn', () => {
    process.stdin.pipe(child.stdin);
    child.stdout.pipe(process.stdout);
    child.stdout.once('data', disarmGuard);

    // 父进程（Cindy）消失时 stdin 会 EOF：把 EOF 传下去，让 dsh 自己优雅退出。
    process.stdin.on('end', () => {
      try {
        child.stdin.end();
      } catch {
        /* 已关闭 */
      }
    });

    child.on('exit', (code, signal) => {
      settled = true;
      // 被信号杀死时给一个非零码，避免被当成正常完成。
      process.exit(code ?? (signal ? 1 : 0));
    });
  });

  child.on('error', (error) => {
    settled = true;
    fail(`启动 dsh 失败: ${error.message}`);
  });

  // Cindy 停引擎时会发 SIGTERM；转给 dsh，让它自己收尾。
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (settled) return;
      try {
        child.kill(signal);
      } catch {
        /* 已退出 */
      }
      // dsh 有 5s 的优雅关闭窗口；超时强杀。
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* 已退出 */
        }
      }, 8000).unref();
    });
  }

  // dsh 起不来时 child 不会 spawn，stdio 也永远没有数据；给一个启动上限，
  // 让 Cindy 侧看到明确的失败而不是无限「等待引擎报告状态」。
  startGuard = setTimeout(() => {
    if (settled) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    console.error('dsh-purge-bridge: 120s 内引擎没有任何输出，主动退出让宿主重试。');
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
    process.exit(1);
  }, 120000);
  startGuard.unref();
}

launch();
