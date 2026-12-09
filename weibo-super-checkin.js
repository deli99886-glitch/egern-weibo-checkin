// 微博超话自动签到 · Egern 脚本 v1 (2026-11-21)
// 流程：H5 捕获 Cookie -> /api/config 校验登录 -> 拉关注超话列表 -> 逐个签到
// 只签到，不转评赞；Cookie 仅存 Egern 本地 storage，不写日志、不进仓库

const KEY_ACCOUNTS = "weibo_super_accounts";
const KEY_LAST_RESULT = "weibo_super_last_result";
const KEY_LAST_CAPTURE = "weibo_super_last_capture";

const CONFIG_URL = "https://m.weibo.cn/api/config";
const LIST_URL = "https://m.weibo.cn/api/container/getIndex?containerid=100803_-_followsuper";
const CHECKIN_API = "https://weibo.com/p/aj/general/button?ajwvr=6&api=http%3A%2F%2Fi.api.weibo.com%2Faj%2Fsuper%2Fcheckin";

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function envEnabled(ctx, key) {
  const raw = String(ctx.env?.[key] ?? "");
  if (raw === "" || raw.includes("{{{")) return true; // 缺失/未替换模板 = 默认开启
  return raw === "true";
}

function safeGetJSON(ctx, key, fallback) {
  try {
    const v = ctx.storage.getJSON(key);
    if (v === null || v === undefined) return fallback;
    return typeof v === "string" ? JSON.parse(v) : v;
  } catch (e) {
    return fallback;
  }
}

function fp(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return String(h >>> 0);
}

function getHeader(headers, name) {
  if (!headers) return "";
  const want = name.toLowerCase();
  try {
    if (typeof headers.get === "function") {
      const v = headers.get(name);
      if (v) return v;
    }
  } catch (e) {}
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === want) {
      const v = headers[k];
      return Array.isArray(v) ? v.join("; ") : String(v ?? "");
    }
  }
  return "";
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Egern 的 ctx.http 内部会 JSON.parse，非 JSON body 会抛错 —— 必须包住调用本身
async function reqText(ctx, method, url, headers, body) {
  const opts = { headers, timeout: 25000 };
  if (body !== undefined) opts.body = body;
  try {
    const r = method === "POST" ? await ctx.http.post(url, opts) : await ctx.http.get(url, opts);
    const txt = await r.text();
    return { ok: true, status: r.status, text: txt };
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/JSON Parse|Unexpected identifier|Unexpected token/i.test(msg)) {
      return { ok: true, status: 200, text: msg, parseIssue: true };
    }
    return { ok: false, status: 0, text: msg };
  }
}

function tryJSON(txt) {
  try {
    return JSON.parse(txt);
  } catch (e) {
    return null;
  }
}

// ---------- Cookie 捕获 ----------
async function captureCookie(ctx) {
  if (!envEnabled(ctx, "ENABLE_CAPTURE")) return;
  try {
    const cookie = getHeader(ctx.request?.headers, "cookie");
    if (!cookie || cookie.indexOf("SUB=") < 0) return;

    const accounts = safeGetJSON(ctx, KEY_ACCOUNTS, {});
    // 用 SUB 值做账号指纹（不进通知、不进日志）
    const id = "acc_" + fp(cookie);
    const prev = accounts[id];
    const changed = !prev || prev.cookie !== cookie;

    accounts[id] = { cookie: cookie, savedAt: new Date().toISOString() };
    ctx.storage.setJSON(KEY_ACCOUNTS, accounts);
    ctx.storage.set(KEY_LAST_CAPTURE, new Date().toISOString());

    if (changed) {
      ctx.notify({
        title: "微博 Cookie 已保存",
        body: `账号数：${Object.keys(accounts).length}\n每日 08:30 自动超话签到`,
      });
    }
  } catch (e) {
    console.log("微博捕获钩子异常（不通知）: " + String((e && e.message) || e));
  }
}

// ---------- 超话列表 ----------
function extractTopics(cfg) {
  const out = [];
  const seen = new Set();
  const data = cfg?.data || {};
  const cards = data.cards || [];
  for (const card of cards) {
    const groups = card.card_group || [];
    const all = groups.length ? groups : [card];
    for (const c of all) {
      if (!c || typeof c !== "object") continue;
      const ct = Number(c.card_type || 0);
      const scheme = c.scheme || "";
      const title = c.title_sub || c.title || "";
      const desc = [c.desc1, c.desc2, c.desc3].filter(Boolean).join(" ");
      if (ct !== 8 && !scheme) continue;
      let cid = "";
      const m = scheme.match(/containerid=(\d+)/);
      if (m) cid = m[1];
      if (!cid) continue;
      if (seen.has(cid)) continue;
      seen.add(cid);
      const signed = /已签|已簽|已签到|已簽到/.test(desc + title);
      out.push({ cid: cid, title: title || desc || cid, signed: signed, scheme: scheme });
    }
  }
  const sinceId = data.cardlistInfo?.since_id || "";
  return { topics: out, sinceId: String(sinceId || "") };
}

async function fetchTopics(ctx, cookie, maxPages) {
  const topics = [];
  const seen = new Set();
  let url = LIST_URL;
  for (let page = 0; page < maxPages; page++) {
    const r = await reqText(ctx, "GET", url, {
      Cookie: cookie,
      "User-Agent": UA,
      Referer: "https://m.weibo.cn/",
      "X-Requested-With": "XMLHttpRequest",
    });
    if (!r.ok) break;
    const j = tryJSON(r.text);
    if (!j) break;
    const { topics: got, sinceId } = extractTopics(j);
    for (const t of got) {
      if (seen.has(t.cid)) continue;
      seen.add(t.cid);
      topics.push(t);
    }
    if (!sinceId || sinceId === "0" || got.length === 0) break;
    url = `https://m.weibo.cn/api/container/getIndex?containerid=100803_-_followsuper&since_id=${encodeURIComponent(sinceId)}`;
    await sleep(1200);
  }
  return topics;
}

async function checkinOne(ctx, cookie, topic) {
  const body = `request_id=&since_id=${encodeURIComponent(topic.cid)}&__rnd=${Date.now()}`;
  const r = await reqText(ctx, "POST", CHECKIN_API, {
    Cookie: cookie,
    "User-Agent": UA,
    "Content-Type": "application/x-www-form-urlencoded",
    Referer: "https://weibo.com/",
    "X-Requested-With": "XMLHttpRequest",
  }, body);
  if (!r.ok) return { ok: false, msg: "网络失败" };
  const j = tryJSON(r.text);
  if (!j) return { ok: false, msg: "响应非 JSON（可能风控）" };
  const code = String(j.code ?? j.errno ?? "");
  const msg = String(j.msg || j.message || "");
  if (code === "100000" || /成功|已签到|已签/.test(msg)) {
    return { ok: true, already: j.already === true || /已签/.test(msg), msg: msg || "成功" };
  }
  if (/100015|验签|验证|登陆|登录/.test(code + msg)) {
    return { ok: false, expired: true, msg: msg || "验证过期/需重新登录" };
  }
  return { ok: false, msg: msg || `code=${code}` };
}

// ---------- 定时签到 ----------
async function runSchedule(ctx) {
  if (!envEnabled(ctx, "ENABLE_SCHEDULE")) return null;

  const accounts = safeGetJSON(ctx, KEY_ACCOUNTS, {});
  const ids = Object.keys(accounts);
  if (ids.length === 0) {
    ctx.notify({ title: "微博超话签到", body: "还没有 Cookie：用 Safari 打开 m.weibo.cn 并登录一次即可自动获取" });
    return null;
  }

  let totalTopics = 0, okCount = 0, alreadyCount = 0, failCount = 0;
  const failures = [];
  const expiredAccounts = [];

  for (const id of ids) {
    const acc = accounts[id] || {};
    const cookie = acc.cookie || "";

    // 1) 登录态与 st
    const cfgR = await reqText(ctx, "GET", CONFIG_URL, {
      Cookie: cookie, "User-Agent": UA, Referer: "https://m.weibo.cn/",
    });
    const cfg = cfgR.ok ? tryJSON(cfgR.text) : null;
    const logged = cfg?.data?.login === true;
    if (!cfg || !logged) {
      expiredAccounts.push(id);
      continue;
    }

    // 2) 超话列表
    const topics = await fetchTopics(ctx, cookie, 5);
    totalTopics += topics.length;
    if (topics.length === 0) continue;

    // 3) 逐个签到
    for (const t of topics) {
      if (t.signed) {
        alreadyCount++;
        continue;
      }
      const res = await checkinOne(ctx, cookie, t);
      if (res.ok) {
        if (res.already) alreadyCount++;
        else okCount++;
      } else if (res.expired) {
        if (!expiredAccounts.includes(id)) expiredAccounts.push(id);
        break;
      } else {
        failCount++;
        if (failures.length < 6) failures.push(`${t.title}: ${res.msg}`);
      }
      await sleep(1500 + Math.floor(Math.random() * 2500));
    }
  }

  const summary = `账号 ${ids.length}｜超话 ${totalTopics}｜新签到 ${okCount}｜已签到 ${alreadyCount}｜失败 ${failCount}`;
  ctx.storage.setJSON(KEY_LAST_RESULT, { ts: new Date().toISOString(), summary: summary, failures: failures });
  ctx.storage.set(KEY_LAST_CAPTURE, "");

  let body = summary;
  if (failures.length) body += `\n失败示例：\n${failures.join("\n")}`;
  if (expiredAccounts.length) body += `\n⚠️ ${expiredAccounts.length} 个账号 Cookie 失效：打开 m.weibo.cn 重新登录一次`;

  ctx.notify({ title: "微博超话签到", body: body });
  return null;
}

export default async function (ctx) {
  if (ctx.request?.url) return captureCookie(ctx);
  try {
    return await runSchedule(ctx);
  } catch (e) {
    ctx.notify({ title: "微博超话签到异常", body: String((e && e.message) || e).slice(0, 300) });
    return null;
  }
}
