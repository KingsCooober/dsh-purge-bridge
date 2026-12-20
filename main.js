// Cindy 插件的电子脑入口（沙箱逻辑页：无 Node、无文件系统）。
//
// 能力边界：
//   - 有 cindy.node.request —— 能叫起随包 Node worker（probe / models / prepare）；
//   - 有 BroadcastChannel —— 设置页与这里递活；
//   - fetch('/kv') / fetch('/harnesses') 与设置页同源；部分宿主版本逻辑页拿不到 fetch，
//     所以这里一律 try fetch，拿不到就把清单交回设置页去发布。
//
// 1.4.0 的两个 bug：
//   1) 向 worker 请求 models 时传 timeoutMs: 180000，超过宿主上限 120000（MAX_REQUEST_TIMEOUT_MS），
//      宿主在启动 worker 之前就回 INVALID_REQUEST ⇒ 设置页「重新检测」永远失败、回落到过期清单。
//   2) 宿主发来的 harnesses-refresh-requested 只跑了 prepare/probe，从不去拉模型、也不发布
//      ⇒ 点击模型选择器里的刷新/同步，真实模型永远不会进到宿主记录里。
// 1.4.1 修掉这两条。
'use strict';

const CHANNEL = 'dsh-purge-bridge';
const HARNESS_ID = 'dsh-purge';
// 宿主限制：timeoutMs 1000–120000；maxTotalMs ≥ timeoutMs 且 ≤ 900000。
const MODELS_TIMEOUT_MS = 100000;
const MODELS_MAX_TOTAL_MS = 120000;

function callWorker(method, timeoutMs, maxTotalMs) {
  if (!cindy.node || typeof cindy.node.request !== 'function') {
    return Promise.reject(new Error('宿主没有开放 Node 通道'));
  }
  const request = { method: method, params: {}, timeoutMs: timeoutMs || 30000 };
  if (maxTotalMs) request.maxTotalMs = maxTotalMs;
  return cindy.node.request(request);
}

function openChannel() {
  try {
    return new BroadcastChannel(CHANNEL);
  } catch (_) {
    return null;
  }
}

const channel = openChannel();
const hasFetch = typeof fetch === 'function';

function workerError(response, fallback) {
  if (!response) return fallback;
  return response.message || (response.data && response.data.reason) || fallback;
}

/** 拉一次引擎现场模型清单。返回 { currentValue, models }。 */
function pullModels() {
  return callWorker('models', MODELS_TIMEOUT_MS, MODELS_MAX_TOTAL_MS).then(function (response) {
    if (!response || response.ok === false) {
      throw new Error(workerError(response, '引擎没有返回模型清单'));
    }
    const models = (response.result && response.result.models) || [];
    if (!models.length) throw new Error('引擎公布的模型清单是空的');
    return { currentValue: response.result.currentValue, models: models };
  });
}

/** 逻辑页有 fetch 时：按 /kv 已勾选过滤并 PUT /harnesses；拿不到 fetch 或发布失败就交回设置页。 */
function publishIfPossible(models) {
  const fallback = function () {
    if (channel) channel.postMessage({ type: 'models-refreshed', models: models, broadcastOnly: true });
    return null; // null = 未由逻辑页发布，交给设置页兜底
  };
  if (!hasFetch) return Promise.resolve(fallback());
  return fetch('/kv')
    .then(function (response) { return response.ok ? response.json() : {}; })
    .catch(function () { return {}; })
    .then(function (cfg) {
      const valid = new Set(models.map(function (m) { return m.id; }));
      let ids;
      if (Array.isArray(cfg && cfg.enabledModelIds)) {
        ids = cfg.enabledModelIds.filter(function (id) { return valid.has(id); });
      } else {
        ids = models.map(function (m) { return m.id; });
      }
      const chosen = models.filter(function (m) { return ids.indexOf(m.id) >= 0; });
      return fetch('/kv', { method: 'PUT', body: JSON.stringify({ enabledModelIds: ids }) })
        .then(function () {
          return fetch('/harnesses', {
            method: 'PUT',
            body: JSON.stringify({
              harnesses: [
                Object.assign(
                  { id: HARNESS_ID, available: true },
                  chosen.length ? { models: chosen } : {},
                ),
              ],
            }),
          });
        })
        .then(function (response) {
          if (!response.ok) throw new Error('PUT /harnesses ' + response.status);
          if (channel) channel.postMessage({ type: 'models-refreshed', models: models, published: chosen.length });
          return chosen.length;
        });
    })
    .catch(function () {
      // 逻辑页发不出去（例如宿主版本不给逻辑页 fetch）：把真实清单交回设置页发布
      return fallback();
    });
}

let refreshInFlight = null;

/** 宿主/按钮触发的刷新：拉真实模型 → 过滤 → 发布（并发调用合并成一次）。 */
function refreshModels() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = pullModels()
    .then(function (live) {
      return publishIfPossible(live.models).then(function (published) {
        return { models: live.models, published: published };
      });
    })
    .catch(function (error) {
      if (channel) {
        channel.postMessage({ type: 'models-refresh-failed', error: String(error && error.message ? error.message : error) });
      }
      throw error;
    })
    .finally(function () {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

if (channel) {
  channel.onmessage = function (event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'request-models') {
      pullModels()
        .then(function (live) {
          channel.postMessage({ type: 'models', requestId: msg.requestId, ok: true, models: live.models, error: '' });
        })
        .catch(function (error) {
          channel.postMessage({
            type: 'models',
            requestId: msg.requestId,
            ok: false,
            models: [],
            error: String(error && error.message ? error.message : error),
          });
        });
      return;
    }

    if (msg.type === 'request-refresh') {
      refreshModels()
        .then(function (result) {
          channel.postMessage({
            type: 'refresh-result',
            requestId: msg.requestId,
            ok: true,
            models: result.models,
            published: result.published,
          });
        })
        .catch(function (error) {
          channel.postMessage({
            type: 'refresh-result',
            requestId: msg.requestId,
            ok: false,
            error: String(error && error.message ? error.message : error),
          });
        });
      return;
    }

    if (msg.type === 'request-probe') {
      callWorker('probe')
        .then(function (response) {
          channel.postMessage({
            type: 'probe',
            requestId: msg.requestId,
            ok: response && response.ok !== false,
            state: (response && response.result) || null,
            error: response && response.ok === false ? response.message : '',
          });
        })
        .catch(function (error) {
          channel.postMessage({
            type: 'probe',
            requestId: msg.requestId,
            ok: false,
            state: null,
            error: String(error && error.message ? error.message : error),
          });
        });
    }
  };
}

// 宿主推来的刷新请求（打开模型选择器、点击刷新/同步时经 cindy.onHostMessage 发来）：
// 必须真的去问引擎要最新清单并发布，否则宿主只能读到旧记录。
cindy.onHostMessage(function (msg) {
  if (msg.type === 'harnesses-refresh-requested') {
    refreshModels().catch(function () {});
    callWorker('prepare').catch(function () {});
    callWorker('probe').catch(function () {});
    return;
  }
  if (msg.type !== 'tool-call') return;
  if (msg.tool !== 'probe_dsh') return;

  callWorker('probe')
    .then(function (response) {
      const ok = response && response.ok !== false;
      return cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: ok
          ? { content: [{ type: 'text', text: format(response.result) }] }
          : {
              isError: true,
              content: [{ type: 'text', text: (response && response.message) || '探针失败' }],
            },
      });
    })
    .catch(function (error) {
      return cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: false,
        errorCode: 'probe_failed',
        message: String(error && error.message ? error.message : error),
      });
    });
});

function format(state) {
  if (!state) return '没取到本机状态，看插件日志。';
  const lines = [];
  lines.push('平台: ' + (state.platform || '?'));
  lines.push('dsh: ' + (state.dsh ? state.dsh + ' (v' + (state.dshVersion || '?') + ')' : '未找到'));
  lines.push('node: ' + (state.node || '未找到 ≥24.9 的 Node'));
  lines.push('profile: ' + (state.profile || '?') + ' → ' + (state.profileExists ? '已存在' : '不存在'));
  lines.push('purge: ' + (state.purgeVersion || '未安装') + (state.purgeApplied ? ' · 已应用' : ''));
  lines.push('providers-hub: ' + (state.hubVersion || '未安装'));
  return lines.join('\n');
}
