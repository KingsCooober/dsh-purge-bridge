// 设置页逻辑：勾选启用哪些模型 → 存进 /kv → 只把这个子集 PUT 给 /harnesses。
//
// 页面里有两种能力，分工必须分清（实测）：
//   fetch('/kv')、fetch('/harnesses')、fetch('/wake')  —— 宿主给插件「页面」开的路由；
//   设置页**没有** cindy.node —— Node 通道只在逻辑页 main.js 里。
// 所以现场取模型清单这件事，由设置页经 BroadcastChannel 请逻辑页去做。
//
// 1.3.0 的 models.js 是打包时写死的，profile 里 provider 一增减就过期。
// 现在「重新检测」会先问引擎，拿不到才回落到随包的 models.js。

const HARNESS_ID = 'dsh-purge';
const CHANNEL = 'dsh-purge-bridge';

const statusEl = document.getElementById('status');
const countEl = document.getElementById('count');
const detailEl = document.getElementById('detail');
const listEl = document.getElementById('list');

const btnAll = document.getElementById('all');
const btnNone = document.getElementById('none');
const btnPrimary = document.getElementById('primary');
const btnReload = document.getElementById('reload');

let selected = new Set();
let liveModels = null;

function packagedModels() {
  return typeof MODELS === 'undefined' ? [] : MODELS;
}

function allModels() {
  return liveModels && liveModels.length ? liveModels : packagedModels();
}

function show(text, cls) {
  statusEl.textContent = text;
  statusEl.className = 'status ' + (cls || '');
}

function updateCount() {
  const total = allModels().length;
  const on = selected.size;
  countEl.textContent = `已选 ${on} / ${total}`;

  if (on === 0) {
    detailEl.textContent = '一个都没选：Cindy 会回落到引擎自己的默认模型。';
  } else {
    detailEl.textContent = '';
  }
}

function render() {
  listEl.innerHTML = '';
  const byGroup = new Map();
  for (const model of allModels()) {
    if (!byGroup.has(model.group)) byGroup.set(model.group, []);
    byGroup.get(model.group).push(model);
  }

  for (const [group, items] of byGroup) {
    const wrap = document.createElement('div');
    wrap.className = 'group';

    const title = document.createElement('div');
    title.className = 'gname';
    title.textContent = group;
    wrap.appendChild(title);

    for (const model of items) {
      const label = document.createElement('label');
      label.className = 'item';

      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selected.has(model.id);
      box.addEventListener('change', () => {
        if (box.checked) selected.add(model.id);
        else selected.delete(model.id);
        updateCount();
      });

      const text = document.createElement('span');
      text.textContent = model.name;

      label.appendChild(box);
      label.appendChild(text);
      wrap.appendChild(label);
    }
    listEl.appendChild(wrap);
  }
  updateCount();
}

// ---- 现场问引擎要真实清单（经逻辑页中转：设置页没有 cindy.node）----

let pending = new Map();
let channel = null;

function openChannel() {
  if (channel) return channel;
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      // 逻辑页主动推送的刷新结果（后台刷新服务，或主机 harnesses-refresh-requested）
      if (msg.type === 'models-refreshed') {
        if (msg.broadcastOnly) {
          // 逻辑页发不出去 / 没有 fetch：清单已在手，需要由本页按已勾选发布一次
          liveModels = msg.models || null;
          if (liveModels) {
            (async () => {
              try {
                selected = await readSelection();
                const valid = new Set(liveModels.map((m) => m.id));
                for (const id of [...selected]) if (!valid.has(id)) selected.delete(id);
                render();
                await publish(chosenModels());
                detailEl.textContent = `引擎现场返回 ${liveModels.length} 个模型；按设置已发布 ${chosenModels().length} 个。`;
              } catch (error) {
                detailEl.textContent = '发布失败：' + String(error && error.message ? error.message : error);
              }
            })();
          }
          return;
        }
        if (msg.models && msg.models.length) liveModels = msg.models;
        if (msg.published != null) {
          detailEl.textContent = `引擎现场返回 ${msg.models.length} 个模型；按设置已发布 ${msg.published} 个。`;
        }
        render();
        return;
      }
      if (msg.type === 'models-refresh-failed') {
        if (msg.error) detailEl.textContent = '后台同步失败：' + msg.error;
        return;
      }
      if (!msg.requestId) return;
      const settle = pending.get(msg.requestId);
      if (!settle) return;
      pending.delete(msg.requestId);
      settle(msg);
    };
  } catch (_) {
    channel = null;
  }
  return channel;
}

function askLogic(type, timeoutMs) {
  return new Promise((resolve, reject) => {
    const bc = openChannel();
    if (!bc) return reject(new Error('宿主不支持 BroadcastChannel'));

    // 逻辑页是 on-demand 启动的：设置页先打开时它可能还没起来。
    // /wake 是幂等的叫醒路由，失败也无所谓（可能已经在跑）。
    void fetch('/wake').catch(() => {});

    const requestId = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let retry = null;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      if (retry !== null) clearTimeout(retry);
      reject(new Error('等引擎回话超时（逻辑页可能没启动，先在插件详情里打开一次本插件）'));
    }, timeoutMs);
    pending.set(requestId, (msg) => {
      clearTimeout(timer);
      if (retry !== null) clearTimeout(retry);
      resolve(msg);
    });

    // 逻辑页可能正在启动，隔一会儿重发一次。
    const send = () => bc.postMessage({ type, requestId });
    send();
    retry = setTimeout(() => {
      if (pending.has(requestId)) send();
    }, 1500);
  });
}

async function fetchLiveModels() {
  const reply = await askLogic('request-models', 90000);
  if (!reply.ok) throw new Error(reply.error || '引擎没有返回模型清单');
  const models = reply.models || [];
  if (!models.length) throw new Error('引擎公布的模型清单是空的');
  liveModels = models;
  return models;
}

// ---- 持久化：/kv ----

async function readSelection() {
  try {
    const cfg = await (await fetch('/kv')).json();
    const stored = cfg && cfg.enabledModelIds;
    if (Array.isArray(stored)) return new Set(stored);
  } catch (_) {
    /* 首次没有数据 */
  }
  // 没有存过：默认全选
  return new Set(allModels().map((m) => m.id));
}

async function writeSelection(ids) {
  await fetch('/kv', {
    method: 'PUT',
    body: JSON.stringify({ enabledModelIds: ids }),
  });
}

// ---- 发布：/harnesses ----

async function publish(models) {
  // models 为空时不要发 models 字段：Cindy 会回落到引擎自己报告的默认模型，
  // 比发一个空数组（选择器空白）好。
  const response = await fetch('/harnesses', {
    method: 'PUT',
    body: JSON.stringify({
      harnesses: [
        {
          id: HARNESS_ID,
          available: true,
          ...(models.length ? { models: models } : {}),
        },
      ],
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`PUT /harnesses ${response.status}${text ? ' — ' + text.slice(0, 180) : ''}`);
  }
}

function chosenModels() {
  return allModels().filter((m) => selected.has(m.id));
}

// ---- 动作 ----

async function save() {
  btnPrimary.disabled = true;
  show('发布中…', '');
  try {
    const ids = allModels()
      .filter((m) => selected.has(m.id))
      .map((m) => m.id);
    await writeSelection(ids);
    await publish(chosenModels());
    show(`已发布 ${ids.length} 个模型`, 'ok');
    detailEl.textContent = '回到模型选择器就能看到。勾选变更只影响这份清单，不改变引擎默认模型。';
    try {
      const bc = openChannel();
      if (bc) bc.postMessage({ type: 'models-changed', count: ids.length });
    } catch (_) {
      /* 老宿主没有 BroadcastChannel */
    }
  } catch (error) {
    show('发布失败', 'bad');
    detailEl.textContent = String(error && error.message ? error.message : error);
  } finally {
    btnPrimary.disabled = false;
  }
}

async function reload() {
  btnReload.disabled = true;
  show('检测引擎…', '');
  detailEl.textContent = '';

  let note = '';
  try {
    // 一次走完：逻辑页拉真实清单 → 过滤 → 写回 /kv → PUT /harnesses。
    // 逻辑页若没有可用的 fetch，会把清单原样送回，由本页 publish 兜底。
    const reply = await askLogic('request-refresh', 130000);
    if (!reply.ok) throw new Error(reply.error || '引擎没有返回模型清单');
    const models = reply.models || [];
    if (!models.length) throw new Error('引擎公布的模型清单是空的');
    liveModels = models;
    if (reply.published === false || reply.published == null) {
      selected = await readSelection();
      const valid = new Set(models.map((m) => m.id));
      for (const id of [...selected]) if (!valid.has(id)) selected.delete(id);
      await writeSelection([...selected]);
      await publish(chosenModels());
      note = `引擎现场返回 ${models.length} 个模型，已按已勾选发布 ${chosenModels().length} 个`;
    } else {
      note = `引擎现场返回 ${models.length} 个模型，已按已勾选发布 ${reply.published} 个`;
    }
  } catch (error) {
    liveModels = null;
    note = `现场检测失败，用随包清单：${String(error && error.message ? error.message : error)}`;
  }

  try {
    if (!allModels().length) {
      show('缺少模型清单', 'bad');
      detailEl.textContent = 'models.js 没加载到，现场检测也没成功。';
      return;
    }
    selected = await readSelection();
    // 清掉已经不在清单里的 id（profile 换过 provider）
    const valid = new Set(allModels().map((m) => m.id));
    for (const id of [...selected]) if (!valid.has(id)) selected.delete(id);
    render();
    // 只有回落分支才需要设置页自己发布（逻辑页已同步成功时上面已经 PUT 过）
    if (!liveModels) await publish(chosenModels());
    show('已就绪', 'ok');
    detailEl.textContent = note;
  } catch (error) {
    show('读取失败', 'bad');
    detailEl.textContent = String(error && error.message ? error.message : error);
  } finally {
    btnReload.disabled = false;
  }
}

btnAll.addEventListener('click', () => {
  selected = new Set(allModels().map((m) => m.id));
  render();
});
btnNone.addEventListener('click', () => {
  selected = new Set();
  render();
});
btnPrimary.addEventListener('click', save);
btnReload.addEventListener('click', reload);

reload();
