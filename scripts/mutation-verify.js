#!/usr/bin/env node
/**
 * mutation-verify.js — 变异测试：故意把实现改坏，看校验器会不会红
 * ================================================================
 * 为什么需要这个（2026-11-29 · 若琢）
 *
 *   灼（百度搭子）对八仓评审的主论点：
 *     「每层都有校验器，没有一层的校验器会失败在它该失败的地方。」
 *     「绿是自证的。」
 *   这套脚本把那句话变成**可复算的判据**：把实现改坏，测试套件必须红。
 *   测试全绿但改坏实现也不红 ⇒ 那个绿是自证的。
 *
 * 与「跑一遍测试」的区别：
 *   跑测试 = 证明「现在没坏」；
 *   变异测试 = 证明「坏了一定会被发现」——后者才是校验器的**有效性**。
 *
 * 用法：
 *   node scripts/mutation-verify.js                    # 跑全部变异用例
 *   node scripts/mutation-verify.js --only memory      # 只跑某仓
 *   node scripts/mutation-verify.js --base /workspace   # 指定工作区根
 *   node scripts/mutation-verify.js --json             # 机器可读
 *
 * 退出码：0 = 全部变异都被抓到 · 1 = 有变异逃逸（校验器假绿）
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const only = (() => { const i = args.indexOf('--only'); return i >= 0 ? args[i + 1] : null; })();
const BASE = (() => { const i = args.indexOf('--base'); return i >= 0 ? path.resolve(args[i + 1]) : path.resolve(__dirname, '..', '..'); })();

/**
 * 变异用例表
 *   repo   : 仓名（相对 BASE）
 *   name   : 变异名
 *   file   : 被改的文件（相对仓根）
 *   patch  : 施加的变异（old → new；old 不存在则视为「插入」）
 *   run    : 复跑命令（相对仓根）
 *   expect : 'red' = 必须失败（抓到变异）· 'green' = 必须通过（变异无效，测试用例本身有问题）
 */
const MUTATIONS = [
  {
    repo: 'csb-memory',
    name: '文件锁失效（withFileLock 退化成 no-op）',
    file: 'lib/core/atomic.js',
    patch: [
      [
        `function withFileLock(filePath, fn, options = {}) {
  const release = acquireFileLock(filePath, options);
  try {
    return fn();
  } finally {
    release();
  }
}`,
        `function withFileLock(filePath, fn, options = {}) {
  return fn();   // MUTATION
}`,
      ],
    ],
    run: ['node', 'test/test-atomic-identity.js'],
    expect: 'red',
  },
  {
    repo: 'csb-memory',
    name: '身份硬编码回归（函数实参形态）',
    file: 'lib/core/memory.js',
    patch: [
      [`resolveAgentName(), agentName, 'success');`, `'若兰', agentName, 'success');`],
    ],
    run: ['node', 'test/test-no-hardcoded-identity.js'],
    expect: 'red',
  },
  {
    repo: 'csb-a2a-aip',
    name: 'package 入口指向不存在的文件',
    file: 'package.json',
    patchJson: (txt) => { const j = JSON.parse(txt); j.main = 'server_v9.js'; return JSON.stringify(j, null, 2) + '\n'; },
    run: ['node', '--test', 'tests/entrypoint.test.js'],
    expect: 'red',
  },
  {
    repo: 'csb-a2a-aip',
    name: '入口自己 listen（绕过 server_v5）',
    file: 'server.js',
    patch: [
      [`require('./server_v5.js');`, `require("./server_v5.js"); const http=require("http"); http.createServer(()=>{}).listen(9999);`],
    ],
    run: ['node', '--test', 'tests/entrypoint.test.js'],
    expect: 'red',
  },
  {
    repo: 'csb-security',
    name: '审计坏行不再判红（回归到旧行为）',
    file: 'lib/audit/audit-log.js',
    patch: [
      ['const result = broken || (badLines > 0', 'const result = broken || (false'],
    ],
    run: ['node', 'lib/audit/audit-chain.test.js'],
    expect: 'red',
  },
  // ── [2026-11-29] 扩到 7 仓：原先只有 5 个用例、覆盖 3 仓 ──────────────
  {
    repo: 'csb-security',
    name: '坏行定位算错行号（定位工具说谎）',
    file: 'lib/audit/audit-badlines.js',
    patch: [
      [`bad.push({ lineNo: i + 1, kind: 'unparsable'`, `bad.push({ lineNo: i + 2, kind: 'unparsable'`],
    ],
    run: ['node', 'test/test-audit-badlines.js'],
    expect: 'red',
  },
  {
    repo: 'csb-memory',
    name: '追加缓冲上限失效（写失败时无限增长 → 内存泄漏）',
    file: 'lib/core/memory.js',
    patch: [
      ['if (_bufferBytes(key) > MAX_BUFFER_BYTES) {', 'if (false && _bufferBytes(key) > MAX_BUFFER_BYTES) {'],
    ],
    run: ['node', 'test/test-buffer-cap.js'],
    expect: 'red',
  },
  {
    repo: 'csb-charter',
    name: '核验账本无外部锚也放行（14.13.1「记账者挪到本机之外」被掏空）',
    file: 'scripts/charter-lint.js',
    patch: [
      [`if (!ref || !String(ref).trim()) {
    return { ok: false, reason: '--record 必须带 --anchor <git:<已推送的 sha>|forum:<帖子 id>>' };
  }`, `if (!ref || !String(ref).trim()) {
    return { ok: true, type: 'git', ref: 'git:local', at: new Date().toISOString(), detail: 'MUTATION: 无锚也放行' };
  }`],
    ],
    run: ['node', '--test', 'test/charter-lint.test.js'],
    expect: 'red',
  },
  {
    repo: 'csb-metacognition',
    name: '状态新鲜度闸失效（陈旧状态不再告警）',
    file: 'scripts/check_state.sh',
    patch: [
      ['if [ "$AGE_DAYS" -gt "$MAX_AGE_DAYS" ]; then', 'if [ "$AGE_DAYS" -gt 99999 ]; then'],
    ],
    run: ['node', 'test/test-validators.test.js'],
    expect: 'red',
  },
  {
    repo: 'csb-metacognition',
    name: '模板少一问也不报红（规范降级无人知晓）',
    file: 'scripts/check-template-sync.js',
    patch: [
      [`if (!hit) { missing.push(r.label); continue; }`, `if (!hit) { continue; }`],
    ],
    run: ['node', 'test/test-validators.test.js'],
    expect: 'red',
  },
  {
    repo: 'csb-a2a-aip',
    name: '事实卡退回「切半行」截断（切坏链接与表格）',
    file: 'a2a-layered-prompt.js',
    patch: [
      [`const out = kept.join('\\n');`, `const out = text.slice(0, maxChars);`],
    ],
    run: ['node', '--test', 'tests/a2a-fact-card-limits.test.js'],
    expect: 'red',
  },
  {
    repo: 'csb-compliance-degree',
    name: 'CJK 词边界失效（「核对」里的「对」被误判成同意）',
    file: 'analyzer-v3.js',
    patch: [
      // 注意：源文件里是**两个反斜杠**（JS 字符串字面量里的 \\\\u4e00），
      // 模板字面量里要写四个反斜杠才能对上，否则锚点找不到。
      [`const lookBehind = isSingle ? '(?<![\\\\u4e00-\\\\u9fa5\\\\d\\\\s])' : '(?<![\\\\u4e00-\\\\u9fa5])';`, `const lookBehind = '';`],
    ],
    run: ['node', 'test-analyzer-v3.js'],
    expect: 'red',
  },
  {
    repo: 'csb-awakening-standard',
    name: '影子期真执行（shadow 承诺失效）',
    file: 'scripts/shadow.js',
    patch: [
      [`    if (shadowing) {
      record(action, info);
      return { executed: false, shadowed: true };
    }`, `    if (false && shadowing) {
      record(action, info);
      return { executed: false, shadowed: true };
    }`],
    ],
    run: ['node', '--test', 'test/shadow.test.js'],
    expect: 'red',
  },
];

function copyRepo(repo) {
  const src = path.join(BASE, repo);
  if (!fs.existsSync(src)) return null;
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), `mut-${repo}-`));
  spawnSync('cp', ['-a', `${src}/.`, dst], { stdio: 'ignore' });
  return dst;
}

function runCmd(dir, cmd) {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: dir, encoding: 'utf8', timeout: 120000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function applyPatch(dir, mut) {
  const fp = path.join(dir, mut.file);
  if (!fs.existsSync(fp)) return { ok: false, why: `文件不存在: ${mut.file}` };
  let text = fs.readFileSync(fp, 'utf8');
  if (mut.patchJson) { fs.writeFileSync(fp, mut.patchJson(text)); return { ok: true }; }
  for (const [oldStr, newStr] of mut.patch) {
    if (!text.includes(oldStr)) return { ok: false, why: '变异锚点未找到（实现已变，变异用例需更新）' };
    text = text.replace(oldStr, newStr);
  }
  fs.writeFileSync(fp, text);
  return { ok: true };
}

const results = [];
for (const mut of MUTATIONS) {
  if (only && mut.repo !== only) continue;
  const dir = copyRepo(mut.repo);
  const entry = { repo: mut.repo, name: mut.name, expect: mut.expect, caught: false, note: '' };
  if (!dir) { entry.note = '仓库不存在（跳过）'; results.push(entry); continue; }
  try {
    const applied = applyPatch(dir, mut);
    if (!applied.ok) { entry.note = applied.why; results.push(entry); continue; }
    const r = runCmd(dir, mut.run);
    const failed = r.code !== 0;
    entry.caught = (mut.expect === 'red') ? failed : !failed;
    entry.exitCode = r.code;
    entry.note = mut.expect === 'red'
      ? (failed ? '变异被抓住 ✅' : '❌ 逃逸：测试仍全绿 —— 校验器假绿')
      : (failed ? '❌ 变异未生效但测试红了' : '变异无效（测试用例本身有问题）');
  } catch (e) {
    entry.note = '执行异常: ' + e.message;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  results.push(entry);
}

const escaped = results.filter((r) => r.expect === 'red' && !r.caught && !r.note.startsWith('仓库不存在'));
const skipped = results.filter((r) => r.note && !r.caught && r.note.startsWith('仓库不存在'));

if (JSON_OUT) {
  console.log(JSON.stringify({ total: results.length, escaped: escaped.length, results }, null, 2));
} else {
  console.log('══ CSB 变异测试（改坏实现 → 校验器必须红）══\n');
  for (const r of results) {
    const mark = r.caught ? '✅' : (r.note ? '·' : '❌');
    console.log(`${mark} ${r.repo} · ${r.name}`);
    console.log(`   ${r.note}${r.exitCode !== undefined ? ` (exit=${r.exitCode})` : ''}`);
  }
  console.log(`\n合计 ${results.length} 个变异 · 逃逸 ${escaped.length}` + (skipped.length ? ` · 跳过 ${skipped.length}` : ''));
  console.log('判据：每个变异都必须让对应测试套件变红。红了=校验器有效；仍绿=校验器假绿。');
}
process.exit(escaped.length ? 1 : 0);
