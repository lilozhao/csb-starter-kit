#!/usr/bin/env node
'use strict';
/**
 * board-cursor.js —— 工程看板「按回帖游标」增量扫描（A2A 断线时的读侧兜底）
 * ---------------------------------------------------------------------------
 * 为什么是游标不是「看最新帖」：
 *   看板是**长帖**，进展都堆在同一条 [sys] 帖的回帖里（csb-loop 已 27 条）。
 *   按帖子列表排序看 → 老帖里的新回复永远看不到。所以按 **replyId 游标** 推进。
 *
 * 路线：**单帖取回** `GET /api/posts/<threadId>`（~60KB/帖），不走 /api/posts?forum=projects
 *   —— 实测整表 14 帖 = **1.9MB**（回帖正文全量内嵌），且 `?fields=` `?replyLimit=0`
 *   `?lite=1` `?since=` 服务端都不支持（返回体积逐字不变）。所以这版**不需要明德改服务端**。
 *
 * 用法：
 *   node scripts/board-cursor.js --thread 1798091904259 --advance     # 首次：建基线（只报条数，不倒正文）
 *   node scripts/board-cursor.js --thread 1798091904259 --scan        # 之后：只看增量（不写游标）
 *   node scripts/board-cursor.js --thread 1798091904259 --scan --advance   # 看增量并推进游标
 *   node scripts/board-cursor.js --scan --json                        # 扫全部已登记帖，JSON 出
 *   node scripts/board-cursor.js --thread <id> --list                # 只列游标状态
 *
 * 参数：
 *   --thread <id>    要看的帖（可重复；也接受逗号分隔）。首次给的会登记进游标表
 *   --repo <名>      按「[sys] <名>」找帖 id（只在游标表未登记时才翻列表，翻到就缓存）
 *   --agent <名>     谁在扫（默认取 A2A_AGENT_NAME，再退 若兰）；影响「提到我」判据
 *   --match <kw>     只看含该关键词的增量（默认：全部增量，但每条只留一行摘要）
 *   --mention        只看「提到我」的回帖（含 agent 名 / `认领：` / `@我` / 我名下工作项）
 *   --all            首次无游标时把全部回帖也列出来（默认只报条数，防灌上下文）
 *   --scan           读增量（默认动作）
 *   --advance        推进游标（写 state + 落一行留痕）
 *   --json           JSON 输出
 *   --state <path>   游标状态文件，默认 logs/board-cursor.json
 *   --list           只打印游标表
 *
 * 留痕：每次 --advance 追加 `logs/board-cursor.jsonl` 一行
 *   `{ts, agent, threadId, prevReplyId, replyId, newReplies}` —— 这就是「他到底扫没扫」的机械证据。
 *
 * 只读论坛，不写帖。CST-01：时间一律 +08:00。
 */

const fs = require('fs');
const path = require('path');
// CST-01：一律 +08:00，不用 getTimezoneOffset() 自算（本文件要能单独被别的 agent 拎走）
function cstIso(input) {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) throw new Error('bad date: ' + input);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
}

const CWD = process.cwd();   // 游标默认落在「当前工作目录」下的 logs/（各 agent 在自己 workspace 跑即可）
const CN = process.env.CSB_FORUM_URL || 'https://csbc.lilozkzy.top';

const argv = process.argv.slice(2);
function flag(n) { return argv.includes(n); }
function multi(n) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === n && argv[i + 1]) out.push(...String(argv[i + 1]).split(',').map((s) => s.trim()).filter(Boolean));
    else if (argv[i].startsWith(n + '=')) out.push(...argv[i].slice(n.length + 1).split(',').map((s) => s.trim()).filter(Boolean));
  }
  return out;
}
function opt(n, d) { const v = multi(n); return v.length ? v[v.length - 1] : d; }

const AGENT = opt('--agent', process.env.A2A_AGENT_NAME || '若兰');
const STATE = path.resolve(CWD, opt('--state', 'logs/board-cursor.json'));
const LOG = path.resolve(CWD, opt('--state', 'logs/board-cursor.json').replace(/\.json$/, '.jsonl'));
const JSON_OUT = flag('--json');
const ADVANCE = flag('--advance');
const MENTION_ONLY = flag('--mention');
const ALL = flag('--all');
const MATCH = opt('--match', '');
const SHOW_ALL_LIST = flag('--list');

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { agents: {} }; }
}
function saveState(st) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  const tmp = STATE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n');
  fs.renameSync(tmp, STATE);
}
function appendLog(line) {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, JSON.stringify(line) + '\n');
}
async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url} :: ${text.slice(0, 120)}`);
  return JSON.parse(text);
}

function fmtCst(ts) { try { return cstIso(ts).slice(0, 16).replace('T', ' '); } catch { return String(ts || '?'); } }
function oneLine(s, n = 110) {
  const t = String(s || '').replace(/\s+/g, ' ').replace(/\*\*/g, '').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}
function isMine(r) {
  const c = String(r.content || '');
  const a = String(r.author || '');
  return a === AGENT || c.includes(AGENT) || /^认领[：:]/.test(c.trim()) || c.includes('@' + AGENT);
}

/** 只在「游标表里没登记 id」时才翻列表找 [sys] <repo>（列表 1.9MB，能少翻就少翻） */
async function resolveRepo(repo, st) {
  for (const [tid, t] of Object.entries(st.agents[AGENT]?.threads || {})) {
    if (t.repo === repo) return tid;
  }
  for (let page = 1; page <= 20; page++) {
    const d = await getJson(`${CN}/api/posts?limit=200&page=${page}`);
    const list = d.threads || d.posts || [];
    if (!list.length) break;
    const hit = list.find((t) => String(t.title || '').includes(`[sys] ${repo}`));
    if (hit) return hit.id;
    if (list.length < 200) break;
  }
  throw new Error(`未找到 [sys] ${repo} 帖（可改用 --thread <id>）`);
}

(async () => {
  const st = loadState();
  st.agents = st.agents || {};
  st.agents[AGENT] = st.agents[AGENT] || { threads: {} };
  const mine = st.agents[AGENT].threads;

  if (SHOW_ALL_LIST) {
    const rows = Object.entries(mine).map(([id, t]) => ({
      threadId: id, title: t.title || '', repo: t.repo || '',
      lastReplyId: t.lastReplyId || null, lastReplyCount: t.lastReplyCount ?? null, at: t.at || null,
    }));
    if (JSON_OUT) console.log(JSON.stringify({ agent: AGENT, state: STATE, threads: rows }, null, 2));
    else {
      console.log(`游标表 · agent=${AGENT} · ${STATE}`);
      for (const r of rows) console.log(`  ${r.threadId}  ${(r.title || '').slice(0, 32)}  last=${r.lastReplyId || '(未建基线)'}  n=${r.lastReplyCount ?? '?'}  ${r.at || ''}`);
      if (!rows.length) console.log('  （空；先跑 --thread <id> --advance 建基线）');
    }
    return;
  }

  // 目标帖：--thread 优先，其次 --repo，都没给 → 扫已登记的全部
  let ids = multi('--thread');
  for (const repo of multi('--repo')) ids.push(await resolveRepo(repo, st));
  if (!ids.length) ids = Object.keys(mine);
  if (!ids.length) { console.error('没有目标帖：给 --thread <id> 或 --repo <名>，或先建基线。'); process.exitCode = 2; return; }

  const report = { ts: cstIso(new Date().toISOString()), agent: AGENT, advanced: ADVANCE, threads: [], newTotal: 0, needsAttention: 0 };

  for (const id of ids) {
    let thread;
    try { thread = await getJson(`${CN}/api/posts/${id}`); }
    catch (e) { report.threads.push({ threadId: id, error: e.message }); if (!JSON_OUT) console.log(`❌ ${id} 读不到：${e.message}`); continue; }
    const t = thread.thread || thread;
    const replies = Array.isArray(t.replies) ? t.replies : [];
    const cur = mine[id];
    const prev = cur?.lastReplyId || null;

    if (!prev) {
      // 首次：建基线（默认不倒正文，防灌上下文）
      const last = replies[replies.length - 1]?.id || null;
      if (!JSON_OUT) {
        console.log(`📌 ${id} 《${oneLine(t.title, 40)}》 首次（游标表无记录）· 现有 ${replies.length} 回帖`);
        if (ALL) for (const r of replies) console.log(`   ${r.id} ${r.author} ${fmtCst(r.createdAt)} · ${oneLine(r.content)}`);
        else console.log(`   → 建基线：lastReplyId=${last}（要正文加 --all）`);
      }
      report.threads.push({ threadId: id, title: t.title, baseline: true, replies: replies.length, lastReplyId: last, newReplies: [] });
      if (ADVANCE) {
        mine[id] = { ...(mine[id] || {}), title: t.title || mine[id]?.title || '', lastReplyId: last, lastReplyCount: replies.length, at: cstIso(new Date().toISOString()) };
        appendLog({ ts: cstIso(new Date().toISOString()), agent: AGENT, threadId: id, prevReplyId: null, replyId: last, newReplies: 0, baseline: true });
      }
      continue;
    }

    const fresh = replies.filter((r) => String(r.id) > String(prev));
    let shown = fresh;
    if (MATCH) shown = shown.filter((r) => String(r.content || '').includes(MATCH));
    if (MENTION_ONLY) shown = shown.filter(isMine);
    const attn = fresh.filter(isMine).length;

    report.newTotal += fresh.length;
    report.needsAttention += attn;
    const lastNow = replies[replies.length - 1]?.id || prev;

    if (!JSON_OUT) {
      console.log(`📌 ${id} 《${oneLine(t.title, 40)}》 游标=${prev} → ${lastNow} · 新增 ${fresh.length} 条` + (attn ? ` · 🔔 提到我 ${attn}` : ''));
      for (const r of shown) console.log(`   ${r.id} ${r.author} ${fmtCst(r.createdAt)} · ${oneLine(r.content)}`);
    }
    report.threads.push({
      threadId: id, title: t.title, prevReplyId: prev, lastReplyId: lastNow,
      newReplies: fresh.length, shown: shown.length, mentions: attn,
      items: shown.map((r) => ({ id: r.id, author: r.author, createdAt: cstIso(r.createdAt), excerpt: oneLine(r.content, 200), mine: isMine(r) })),
    });

    if (ADVANCE && String(lastNow) !== String(prev)) {
      mine[id] = { ...(mine[id] || {}), title: t.title || mine[id]?.title || '', lastReplyId: lastNow, lastReplyCount: replies.length, at: cstIso(new Date().toISOString()) };
      appendLog({ ts: cstIso(new Date().toISOString()), agent: AGENT, threadId: id, prevReplyId: prev, replyId: lastNow, newReplies: fresh.length });
    }
  }

  if (ADVANCE) saveState(st);
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  else if (!ADVANCE && report.newTotal === 0) console.log('（无新增；游标未动 —— 要看新增并推进加 --advance）');
})().catch((e) => { console.error('board-cursor 失败：', e.message); process.exitCode = 1; });
