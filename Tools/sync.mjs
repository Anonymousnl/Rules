#!/usr/bin/env node
/**
 * 按 README「脚本类」第 4–13 条列出的上游，抓取并转换生成 Greasy/ 下的用户脚本。
 *
 * 用法：
 *   node Tools/sync.mjs            # 同步并写回有变化的脚本
 *   node Tools/sync.mjs --check    # 只检查不写盘（有待更新或失败时退出码 1）
 *   node Tools/sync.mjs --only <id>
 *   node Tools/sync.mjs --commit   # 有变更时 git add + commit（不 push）
 *
 * 流程：抓上游 → 与 Tools/cache/upstream/<id>.user.js 比是否变化 → 变化才转换：
 *   上游正文 js-beautify(4 空格) → git merge-file 三路合并（base=上次上游快照，
 *   ours=当前本地文件，theirs=新上游）→ 按统一规则重建头部 → 合并后的正文再统一
 *   格式化（js-beautify 4 空格、不折行）→ 全局 rewrites → 校验 → 有变化才 bump
 *   版本号 → 原子写盘。
 *
 * 头部规则：@name 取本地名；@version 用本地 YYYYMMDDNN；@author 统一为 sources.json 的 author；
 *   @namespace（上游有时）统一为 sources.json 的 namespace；@icon / @downloadURL / @updateURL 指向本仓库 raw；
 *   其余字段照上游；字段顺序统一。
 * 原作者痕迹：对所有脚本在生成时全局替换（含头部字段值、正文）——
 *   sources.json 顶层 authorLinks（原作者链接 → @namespace）、authorNames（原作者名称 → @author），
 *   以及单脚本 rewrites；dropMeta 按 {key, value} 删除指定的上游头部字段（如原作者域名对应的 @connect）。
 *   上游脚本的项目名 / 样式标识（如 [bilibili-cleaner]、douyu-cleaner-*）不改，避免影响样式或已存设置。
 * 日志：每个更新项打印头部字段改动（旧 → 新）与正文 diff（+/- 行及行号），冲突项打印冲突
 *   片段预览（本地 / 上次上游 / 新上游），并写入 GITHUB_STEP_SUMMARY（Actions 运行摘要）与
 *   Tools/report/last-run.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import beautify from 'js-beautify';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CACHE_DIR = path.join(HERE, 'cache', 'upstream');
const CONFLICT_DIR = path.join(HERE, 'cache', 'conflicts');
const REPORT_DIR = path.join(HERE, 'report');
const SOURCES_PATH = path.join(HERE, 'sources.json');
const ICONS_DIR = path.join(ROOT, 'Greasy', 'Icons');

const argv = process.argv.slice(2);
const onlyIdx = argv.indexOf('--only');
const onlyArg = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;
const opt = {
  check: argv.includes('--check'),
  commit: argv.includes('--commit'),
  only: onlyArg && !onlyArg.startsWith('--') ? onlyArg : null,
  onlyMissing: onlyIdx >= 0 && (!onlyArg || onlyArg.startsWith('--')),
};

/* ---------------- 基础工具 ---------------- */

const normalize = (s) => s.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

function readIfExists(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function atomicWrite(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, p);
}

/** 同步成功后清掉该脚本遗留的冲突记录（--check 不写盘） */
function clearConflictFile(id) {
  if (opt.check) return;
  fs.rmSync(path.join(CONFLICT_DIR, `${id}.txt`), { force: true });
}

/** 北京时间的 YYYYMMDD */
function todayCST() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
}

/* ---------------- 头部（==UserScript==） ---------------- */

const HEADER_RE = /^\/\/ ==UserScript==\n([\s\S]*?)\n\/\/ ==\/UserScript==[ \t]*(?:\n|$)/;

/** 字段统一顺序；未列出的字段排在 noframes 之后、downloadURL 之前 */
const FIELD_ORDER = [
  'name', 'namespace', 'version', 'description', 'author', 'license',
  'homepage', 'homepageURL', 'supportURL', 'changelog', 'icon',
  'match', 'include', 'exclude', 'require', 'resource',
  'connect', 'grant', 'run-at', 'allFrames', 'noframes',
];

function splitUserScript(text) {
  const m = HEADER_RE.exec(text);
  if (!m) return null;
  return { headerLines: m[1].split('\n'), body: text.slice(m[0].length) };
}

function parseMeta(headerLines) {
  const fields = [];
  for (const raw of headerLines) {
    const line = raw.trim();
    if (!line.startsWith('//')) continue;
    const m = /^\/\/\s*@(\S+)(?:[ \t]+(.*))?$/.exec(line);
    if (!m) continue;
    fields.push({ key: m[1], value: (m[2] ?? '').trim() });
  }
  return fields;
}

function getMetaValue(fields, key) {
  const hit = fields.find((f) => f.key === key);
  return hit ? hit.value : null;
}

function fieldRank(key) {
  const i = FIELD_ORDER.indexOf(key);
  if (i >= 0) return i;
  if (key === 'downloadURL') return FIELD_ORDER.length + 20;
  if (key === 'updateURL') return FIELD_ORDER.length + 21;
  return FIELD_ORDER.length + 10; // 未知字段：排最后（downloadURL 之前），相对顺序保持不变
}

function buildMetaFields(upstreamFields, entry, cfg, version) {
  const fileName = path.basename(entry.output);
  const rawUrl = `${cfg.rawBase}/${encodeURIComponent(fileName)}`;
  const overrides = {
    name: entry.name,
    version,
    author: entry.author || cfg.author,
    icon: `${cfg.iconBase}/${entry.icon}`,
    downloadURL: rawUrl,
    updateURL: rawUrl,
  };
  // @namespace：上游有才替换为统一地址（上游没有则不新增该字段）
  if (upstreamFields.some((f) => f.key === 'namespace')) overrides.namespace = entry.namespace || cfg.namespace;
  const overrideKeys = new Set(Object.keys(overrides));
  const dropRules = entry.dropMeta || [];
  const kept = upstreamFields.filter(
    (f) => !overrideKeys.has(f.key) && !dropRules.some((d) => d.key === f.key && (d.value === undefined || d.value === f.value))
  );
  const added = Object.entries(overrides).map(([key, value]) => ({ key, value }));
  return [...kept, ...added].sort((a, b) => fieldRank(a.key) - fieldRank(b.key));
}

function formatMetaLine(key, value) {
  let line = `// @${key}`;
  if (!value) return line;
  if (line.length >= 20) return `${line} ${value}`;
  let col = line.length;
  while (col < 20) {
    col = Math.floor(col / 4) * 4 + 4; // Tab 跳到下一个 4 列制表位
    line += '\t';
  }
  return line + value;
}

function buildFileText(metaFields, body) {
  const header = ['// ==UserScript==', ...metaFields.map((f) => formatMetaLine(f.key, f.value)), '// ==/UserScript=='].join('\n');
  return `${header}\n${body}`;
}

/* ---------------- 正文转换 ---------------- */

function beautifyBody(rawBody) {
  let out = beautify.js(rawBody, { indent_size: 4, wrap_line_length: 0 });
  out = out.replace(/^\n+/, '').replace(/\n+$/, '');
  return `${out}\n`;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 纯 ASCII 标识符样式的串按整词匹配（避免误伤 BOUNDARIES 里的 ARIES 这类子串） */
const isAsciiToken = (s) => /^[A-Za-z0-9_.-]+$/.test(s);
const tokenRegex = (s) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(s)}(?![A-Za-z0-9_])`, 'g');

/**
 * 收集生成时的全局替换规则（对所有脚本生效）：
 *   1. authorLinks：原作者链接 → @namespace
 *   2. authorNames：原作者名称 → @author（ASCII 名称按整词匹配）
 *   3. entry.rewrites：单个脚本的额外替换
 * 脚本项目名 / 样式标识（如 [bilibili-cleaner]、douyu-cleaner-*）不在列表里，保持原样。
 */
function collectRewrites(cfg, entry) {
  const rules = [];
  for (const rw of cfg.authorLinks || []) rules.push({ from: rw.from, to: rw.to || cfg.namespace });
  for (const name of cfg.authorNames || []) rules.push({ from: name, to: cfg.author, token: isAsciiToken(name) });
  for (const rw of entry.rewrites || []) rules.push({ from: rw.from, to: rw.to, token: isAsciiToken(rw.from) });
  return rules;
}

/** 全局替换：对整份生成结果（头部字段值 + 正文）里出现的 from 全部换成 to */
function applyRewrites(text, entry, cfg) {
  const rules = collectRewrites(cfg, entry);
  let out = text;
  for (const rw of rules) {
    if (!rw.from) continue;
    if (rw.token) out = out.replace(tokenRegex(rw.from), () => rw.to);
    else if (out.includes(rw.from)) out = out.split(rw.from).join(rw.to);
  }
  // 复核：原作者链接 / 名称不得残留
  for (const rw of rules) {
    if (!rw.from) continue;
    if (rw.token ? tokenRegex(rw.from).test(out) : out.includes(rw.from)) {
      throw new Error(`rewrite 复核失败：仍残留 ${rw.from}`);
    }
  }
  return out;
}

function composeUserscript(upMeta, entry, cfg, version, body) {
  // 生成时统一格式化正文（js-beautify，4 空格缩进、不折行）：合并后的正文（含本地改动）也过一遍
  const formattedBody = beautifyBody(body);
  return applyRewrites(buildFileText(buildMetaFields(upMeta, entry, cfg, version), formattedBody), entry, cfg);
}

/* ---------------- 三路合并 ---------------- */

function merge3(ours, base, theirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-sync-'));
  try {
    const write = (name, content) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, content, 'utf8');
      return p;
    };
    const r = spawnSync(
      'git',
      [
        'merge-file', '-p',
        '-L', '本地', '-L', '上次上游', '-L', '新上游',
        write('ours', ours), write('base', base), write('theirs', theirs),
      ],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
    );
    if (r.error) throw r.error;
    return { code: r.status, out: r.stdout, err: r.stderr || '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 从带冲突标记的合并结果中截取冲突片段（只保留 <<<<<<< 到 >>>>>>> 之间，最多 maxLines 行） */
function extractConflictPreview(merged, maxLines = 60) {
  const lines = [];
  let truncated = false;
  let inConflict = false;
  for (const line of merged.split('\n')) {
    if (line.startsWith('<<<<<<<')) inConflict = true;
    if (!inConflict) continue;
    if (lines.length < maxLines) lines.push(line);
    else truncated = true;
    if (line.startsWith('>>>>>>>')) inConflict = false;
  }
  return { lines, truncated };
}

/* ---------------- 版本号 ---------------- */

function nextVersion(oldVersion, today) {
  if (oldVersion && /^\d{10}$/.test(oldVersion) && oldVersion.slice(0, 8) === today) {
    const seq = Number(oldVersion.slice(8)) + 1;
    if (seq > 99) throw new Error(`版本号序号溢出: ${oldVersion}`);
    return today + String(seq).padStart(2, '0');
  }
  return `${today}00`;
}

/* ---------------- 网络 ---------------- */

async function fetchText(url) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/javascript,application/javascript,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length < 200) throw new Error(`响应过短 (${text.length} 字符)`);
      return text;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  throw lastErr;
}

/* ---------------- README 对账 ---------------- */

const htmlToText = (s) =>
  s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

function readmeLink(text) {
  const md = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.trim());
  if (md) return { text: md[1].trim(), href: md[2].trim() };
  const html = /<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(text);
  if (html) return { text: htmlToText(html[2]), href: html[1].trim() };
  return null;
}

function parseReadmeTable(readme) {
  const lines = readme.split(/\r?\n/);
  const mdHeaderIdx = lines.findIndex((l) => /^\|\s*类别\s*\|/.test(l.trim()));
  if (mdHeaderIdx >= 0) {
    const rows = [];
    for (let i = mdHeaderIdx + 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('|')) break;
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length >= 5) rows.push(cells.slice(0, 5));
    }
    return rows;
  }
  // HTML 表格：支持 rowspan，脚本类续行只有 4 个单元格，沿用上一行类别
  const table = /<table\b[\s\S]*?<\/table>/i.exec(readme);
  if (!table) throw new Error('README 中找不到资源表格（表头：类别 | 序号 | 名称 | 说明 | 上游）');
  const rows = [];
  for (const tr of table[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1].trim());
    if (cells.length === 0) continue;
    if (cells.length === 4) cells.unshift('');
    if (cells.length >= 5) rows.push(cells.slice(0, 5));
  }
  return rows;
}

function verifyReadme(cfg) {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  // 资源表按 类别 / 序号 / 名称（本地链接） / 说明 / 上游链接 解析，兼容 Markdown 管道表与 HTML 表
  const found = new Map();
  let category = '';
  for (const cells of parseReadmeTable(readme)) {
    const cat = htmlToText(cells[0]);
    if (cat) category = cat;
    if (category !== '脚本类' || !/^\d+$/.test(cells[1])) continue;
    const title = readmeLink(cells[2]);
    if (!title) continue;
    const upstream = readmeLink(cells[4]);
    found.set(Number(cells[1]), {
      name: title.text,
      href: title.href,
      upstreamHref: upstream ? upstream.href : '',
    });
  }

  const errs = [];
  const configured = new Set(cfg.scripts.map((s) => s.readmeNo));
  for (const [no, row] of found) {
    if (no >= 4 && no <= 13 && !configured.has(no)) {
      errs.push(`README 脚本类第 ${no} 条未在 sources.json 配置：${row.name}`);
    }
  }
  for (const s of cfg.scripts) {
    const row = found.get(s.readmeNo);
    if (!row) {
      errs.push(`README 脚本类找不到第 ${s.readmeNo} 条（${s.readmeName}）`);
      continue;
    }
    if (row.name !== s.readmeName) {
      errs.push(`README 第 ${s.readmeNo} 条名称变了：期望「${s.readmeName}」，实际「${row.name}」`);
    }
    if (row.href !== s.output) {
      errs.push(`README 第 ${s.readmeNo} 条本地链接应为「${s.output}」，实际「${row.href}」`);
    }
    if (s.upstream.includes('greasyfork.org')) {
      const id = (/\/scripts\/(\d+)\//.exec(s.upstream) || [])[1];
      if (!id || !row.upstreamHref.includes(`/scripts/${id}-`)) {
        errs.push(`README 第 ${s.readmeNo} 条上游链接与 GreasyFork id 不一致：${row.upstreamHref || '（空）'}`);
      }
    } else if (s.upstream.includes('raw.githubusercontent.com')) {
      const m = /raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(s.upstream);
      if (!m || !row.upstreamHref.includes(`${m[1]}/${m[2]}/blob/${m[3]}/${m[4]}`)) {
        errs.push(`README 第 ${s.readmeNo} 条上游链接与 GitHub 文件不一致：${row.upstreamHref || '（空）'}`);
      }
    } else {
      errs.push(`第 ${s.readmeNo} 条的上游地址无法识别：${s.upstream}`);
    }
  }
  if (errs.length) throw new Error(`README 与 sources.json 对不上：\n  - ${errs.join('\n  - ')}`);

  for (const s of cfg.scripts) {
    if (!fs.existsSync(path.join(ICONS_DIR, s.icon))) errs.push(`图标不存在：Greasy/Icons/${s.icon}`);
  }
  if (errs.length) throw new Error(errs.join('\n  - '));
}

/* ---------------- 校验 ---------------- */

function validateUserscript(text, entry, cfg, prevLen) {
  const parts = splitUserScript(text);
  if (!parts) throw new Error('缺少 UserScript 头');
  const meta = parseMeta(parts.headerLines);
  for (const k of ['name', 'version', 'match', 'icon', 'downloadURL', 'updateURL']) {
    if (!getMetaValue(meta, k)) throw new Error(`缺少 @${k}`);
  }
  if (getMetaValue(meta, 'name') !== entry.name) throw new Error('@name 与本地名不一致');
  const wantAuthor = entry.author || cfg.author;
  if (getMetaValue(meta, 'author') !== wantAuthor) throw new Error(`@author 应为 ${wantAuthor}`);
  const ns = getMetaValue(meta, 'namespace');
  if (ns !== null && ns !== (entry.namespace || cfg.namespace)) throw new Error(`@namespace 应为 ${entry.namespace || cfg.namespace}`);
  if (!/^\d{10}$/.test(getMetaValue(meta, 'version'))) throw new Error(`@version 不是 YYYYMMDDNN：${getMetaValue(meta, 'version')}`);
  const wantUrl = `${cfg.rawBase}/${encodeURIComponent(path.basename(entry.output))}`;
  for (const k of ['downloadURL', 'updateURL']) {
    if (getMetaValue(meta, k) !== wantUrl) throw new Error(`@${k} 不是本仓库 raw 地址`);
  }
  if (getMetaValue(meta, 'icon') !== `${cfg.iconBase}/${entry.icon}`) throw new Error('@icon 地址不正确');
  if (parts.body !== beautifyBody(parts.body)) throw new Error('正文未按统一格式（js-beautify）输出');
  if (!text.endsWith('\n')) throw new Error('结尾缺少换行');
  if (text.includes('\r')) throw new Error('内部不应含 CR');
  try {
    new vm.Script(text);
  } catch (e) {
    throw new Error(`JS 语法错误：${e.message}`);
  }
  if (prevLen && text.length < prevLen * 0.7) {
    throw new Error(`体积骤减（${prevLen} → ${text.length} 字符），拒绝写入`);
  }
}

/* ---------------- 变更明细（用于日志） ---------------- */

function fieldsByKey(fields) {
  const map = new Map();
  for (const f of fields) {
    if (!map.has(f.key)) map.set(f.key, []);
    map.get(f.key).push(f.value);
  }
  return map;
}

/** 头部字段级差异：值为数组（同一 key 可能出现多次，如 match / connect / grant） */
function diffHeaderFields(oldFields, newFields) {
  const a = fieldsByKey(oldFields);
  const b = fieldsByKey(newFields);
  const keys = [...new Set([...b.keys(), ...a.keys()])].sort((x, y) => fieldRank(x) - fieldRank(y));
  const changes = [];
  for (const key of keys) {
    const from = a.get(key) || [];
    const to = b.get(key) || [];
    if (from.length !== to.length || from.some((v, i) => v !== to[i])) changes.push({ key, from, to });
  }
  return changes;
}

/** 整文件 unified diff（--unified=0）：统计 +/- 行数并截取前 previewMax 行作为日志预览 */
function diffText(oldText, newText, previewMax = 60) {
  if (oldText === newText) return { added: 0, removed: 0, preview: [], truncated: false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-sync-diff-'));
  try {
    const a = path.join(dir, 'a');
    const b = path.join(dir, 'b');
    fs.writeFileSync(a, oldText, 'utf8');
    fs.writeFileSync(b, newText, 'utf8');
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '--unified=0', '--', a, b], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    if (r.error) throw r.error;
    if (r.status !== 0 && r.status !== 1) throw new Error(`git diff 出错：${(r.stderr || '').trim()}`);
    let added = 0;
    let removed = 0;
    let truncated = false;
    const preview = [];
    const push = (line) => {
      if (preview.length < previewMax) preview.push(line);
      else truncated = true;
    };
    let inHunk = false;
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('@@')) {
        inHunk = true;
        push(line);
      } else if (!inHunk) {
        continue; // 跳过 diff --git / index / --- / +++ 文件头
      } else if (line.startsWith('+')) {
        added++;
        push(line);
      } else if (line.startsWith('-')) {
        removed++;
        push(line);
      }
    }
    return { added, removed, preview, truncated };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function describeChanges(oldText, newText) {
  if (oldText === null) return { isNew: true, meta: [], diff: null };
  const op = splitUserScript(oldText);
  const np = splitUserScript(newText);
  return {
    isNew: false,
    meta: diffHeaderFields(parseMeta(op.headerLines), parseMeta(np.headerLines)),
    diff: diffText(oldText, newText),
  };
}

/* ---------------- 单脚本处理 ---------------- */

async function syncOne(entry, cfg, today) {
  const res = { id: entry.id, name: entry.name, output: entry.output, status: 'failed', note: '' };
  const outPath = path.join(ROOT, entry.output);
  const cachePath = path.join(CACHE_DIR, `${entry.id}.user.js`);

  const curRaw = readIfExists(outPath);
  const curText = curRaw === null ? null : normalize(curRaw);
  const curParts = curText ? splitUserScript(curText) : null;
  if (curText !== null && !curParts) {
    res.note = '本地文件缺少 UserScript 头';
    return res;
  }
  const curVersion = curParts ? getMetaValue(parseMeta(curParts.headerLines), 'version') : null;

  let raw;
  try {
    raw = normalize(await fetchText(entry.upstream));
  } catch (e) {
    res.note = `抓取失败：${e.message}`;
    return res;
  }
  const upParts = splitUserScript(raw);
  if (!upParts) {
    res.note = '上游返回的不是 UserScript（可能被拦截或改版）';
    return res;
  }

  const cachedRaw = readIfExists(cachePath);
  const cachedText = cachedRaw === null ? null : normalize(cachedRaw);

  // 上游没变、本地文件也在 → 核对本地是否仍符合当前生成规则（头部 overrides / rewrites），符合才跳过
  if (cachedText !== null && cachedText === raw && curText !== null) {
    let candidate = null;
    try {
      candidate = composeUserscript(parseMeta(upParts.headerLines), entry, cfg, curVersion, curParts.body);
    } catch {
      candidate = null; // 规则有变导致改写失败等情况：走下面完整流程，由它报出具体原因
    }
    if (candidate === curText) {
      res.status = 'unchanged';
      res.version = curVersion;
      clearConflictFile(entry.id);
      return res;
    }
  }

  const upMeta = parseMeta(upParts.headerLines);
  const theirs = beautifyBody(upParts.body);
  const cachedParts = cachedText ? splitUserScript(cachedText) : null;
  const base = cachedParts ? beautifyBody(cachedParts.body) : theirs;
  const ours = curParts ? curParts.body : base;

  let merged;
  if (cachedParts === null) {
    // 首次建立基线：本地现有正文全部视为本地改动，原样保留
    merged = ours;
  } else {
    const m = merge3(ours, base, theirs);
    if (m.code === null || m.code < 0) {
      res.note = `git merge-file 出错：${m.err.trim()}`;
      return res;
    }
    if (m.code > 0) {
      const conflictFile = path.join(CONFLICT_DIR, `${entry.id}.txt`);
      if (!opt.check) atomicWrite(conflictFile, m.out);
      res.status = 'conflict';
      res.note = `合并冲突 ${m.code} 处` + (opt.check ? '' : `，细节见 ${path.relative(ROOT, conflictFile).replace(/\\/g, '/')}`);
      res.conflictPreview = extractConflictPreview(m.out);
      return res;
    }
    merged = m.out;
  }

  // 旧版本号 + 新内容，若与现有文件逐字节一致 → 视为无变化
  if (curText !== null) {
    let candidate;
    try {
      candidate = composeUserscript(upMeta, entry, cfg, curVersion, merged);
    } catch (e) {
      res.note = e.message;
      return res;
    }
    if (candidate === curText) {
      res.status = 'unchanged';
      res.version = curVersion;
      if (!opt.check) atomicWrite(cachePath, raw);
      clearConflictFile(entry.id);
      return res;
    }
  }

  let newVersion;
  try {
    newVersion = nextVersion(curVersion, today);
  } catch (e) {
    res.note = e.message;
    return res;
  }
  let finalText;
  try {
    finalText = composeUserscript(upMeta, entry, cfg, newVersion, merged);
  } catch (e) {
    res.note = e.message;
    return res;
  }
  try {
    validateUserscript(finalText, entry, cfg, curText ? curText.length : 0);
  } catch (e) {
    res.note = `校验失败：${e.message}`;
    return res;
  }

  res.oldVersion = curVersion;
  res.newVersion = newVersion;
  res.version = newVersion;
  res.changes = describeChanges(curText, finalText);
  if (opt.check) {
    res.status = 'updated';
    res.note = '待更新（--check 不写盘）';
    return res;
  }

  atomicWrite(outPath, finalText.replace(/\n/g, os.EOL));
  atomicWrite(cachePath, raw);
  clearConflictFile(entry.id);
  res.status = 'updated';
  return res;
}

/* ---------------- 结果输出 / 提交 ---------------- */

const STATUS_LABEL = { unchanged: '未变', updated: '更新', conflict: '冲突', failed: '失败' };

/** 单行裁切：tab 换成两个空格，超长截断并标注原长度 */
function clip(s, max = 240) {
  const one = String(s).replace(/\t/g, '  ');
  return one.length > max ? `${one.slice(0, max)}…（共 ${one.length} 字符）` : one;
}

function showValues(values) {
  if (!values || values.length === 0) return '（无）';
  return values.map((v) => `「${clip(v)}」`).join(' ');
}

/** 更新项的明细：头部字段改动（旧 → 新）+ 文件 diff 预览 */
function printUpdateDetail(r) {
  const pad = '       ';
  const ch = r.changes;
  if (!ch) return;
  if (ch.isNew) {
    console.log(`${pad}（新建文件）`);
    return;
  }
  for (const m of ch.meta) {
    if (m.key === 'version') continue; // 版本变化已在上方一行显示
    console.log(`${pad}@${m.key}: ${showValues(m.from)} → ${showValues(m.to)}`);
  }
  const d = ch.diff;
  if (d && (d.added || d.removed)) {
    console.log(`${pad}差异: +${d.added} -${d.removed} 行` + (d.truncated ? `（仅显示前 ${d.preview.length} 行）` : ''));
    for (const line of d.preview) console.log(`${pad}  ${clip(line)}`);
    if (d.truncated) console.log(`${pad}  …（其余差异行略）`);
  }
}

/** 冲突项的片段预览：冲突标记之间的行（本地 vs 新上游） */
function printConflictDetail(r) {
  const pad = '       ';
  const cp = r.conflictPreview;
  if (!cp || !cp.lines.length) return;
  for (const line of cp.lines) console.log(`${pad}  ${clip(line)}`);
  if (cp.truncated) console.log(`${pad}  …（其余冲突行略）`);
}

function printResults(results, check) {
  console.log('');
  for (const r of results) {
    const label = STATUS_LABEL[r.status] || r.status;
    let detail = r.note || '';
    if (r.status === 'updated') {
      detail = r.oldVersion ? `${r.oldVersion} → ${r.newVersion}` : `${r.newVersion}（新建）`;
      if (check) detail += '（待更新）';
    } else if (r.status === 'unchanged') {
      detail = r.version || '';
    }
    console.log(`[${label}] ${r.name}  ${detail}`.trimEnd());
    if (r.status === 'updated') printUpdateDetail(r);
    else if (r.status === 'conflict') printConflictDetail(r);
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(
    `\n共 ${results.length} 个：未变 ${count('unchanged')}，更新 ${count('updated')}，冲突 ${count('conflict')}，失败 ${count('failed')}` +
      (check ? '（--check 模式，未写盘）' : '')
  );
}

/** GitHub Actions 运行摘要（$GITHUB_STEP_SUMMARY）：非 Actions 环境直接跳过 */
function buildStepSummary(results, today, check) {
  const count = (s) => results.filter((r) => r.status === s).length;
  const out = [];
  out.push(`## 上游同步 ${today}${check ? '（--check）' : ''}`, '');
  out.push(`共 ${results.length} 个：未变 ${count('unchanged')}，更新 ${count('updated')}，冲突 ${count('conflict')}，失败 ${count('failed')}`, '');

  const updated = results.filter((r) => r.status === 'updated');
  if (updated.length) {
    out.push(`### 更新（${updated.length}）`, '');
    for (const r of updated) {
      out.push(`#### ${r.name}　${r.oldVersion || '（新建）'} → ${r.newVersion}`, '');
      const ch = r.changes;
      if (ch?.isNew) out.push('- 新建文件');
      for (const m of ch?.meta || []) {
        if (m.key === 'version') continue;
        out.push(`- @${m.key}：${showValues(m.from)} → ${showValues(m.to)}`);
      }
      const d = ch?.diff;
      if (d && (d.added || d.removed)) {
        out.push(`- 差异 +${d.added} -${d.removed} 行` + (d.truncated ? `（仅显示前 ${d.preview.length} 行）` : ''), '');
        out.push('````diff');
        for (const line of d.preview) out.push(clip(line));
        if (d.truncated) out.push('…（其余差异行略）');
        out.push('````');
      }
      out.push('');
    }
  }

  for (const status of ['conflict', 'failed']) {
    const list = results.filter((r) => r.status === status);
    if (!list.length) continue;
    out.push(`### ${STATUS_LABEL[status]}（${list.length}）`, '');
    for (const r of list) {
      out.push(`- ${r.name}：${r.note || '无说明'}`);
      const cp = r.conflictPreview;
      if (cp?.lines?.length) {
        out.push('', '````diff');
        for (const line of cp.lines) out.push(clip(line));
        if (cp.truncated) out.push('…（其余冲突行略）');
        out.push('````');
      }
    }
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

function appendStepSummary(results, today, check) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    fs.appendFileSync(file, buildStepSummary(results, today, check), 'utf8');
  } catch (e) {
    console.error(`写 GITHUB_STEP_SUMMARY 失败：${e.message}`);
  }
}

function buildCommitMessage(results, today) {
  const updated = results.filter((r) => r.status === 'updated');
  const names = updated.map((r) => r.name);
  const lines = [`chore(sync): 上游同步 ${today}${names.length ? `（${names.join('、')}）` : ''}`];
  const details = [];
  for (const r of updated) {
    const bits = [];
    const metaKeys = (r.changes?.meta || []).filter((m) => m.key !== 'version').map((m) => `@${m.key}`);
    if (metaKeys.length) bits.push(`头部 ${metaKeys.join(' ')}`);
    const d = r.changes?.diff;
    if (d && (d.added || d.removed)) bits.push(`差异 +${d.added} -${d.removed} 行`);
    details.push(`- ${r.name} ${r.oldVersion || '（新建）'} → ${r.newVersion}${bits.length ? `：${bits.join('；')}` : ''}`);
  }
  for (const r of results) {
    if (r.status === 'conflict' || r.status === 'failed') details.push(`- [${STATUS_LABEL[r.status]}] ${r.name}：${r.note}`);
  }
  if (details.length) lines.push('', ...details);
  return lines.join('\n');
}

function gitCommitIfChanged(results, today) {
  // 只暂存本次生成涉及的文件：更新后的脚本 + 上游缓存（冲突记录等不会入库）
  const paths = ['Tools/cache/upstream', ...results.filter((r) => r.status === 'updated').map((r) => r.output)];
  execFileSync('git', ['add', '-A', '--', ...new Set(paths)], { cwd: ROOT });
  const diff = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: ROOT });
  if (diff.status === 0) {
    console.log('无变更，不提交。');
    return;
  }
  const msg = buildCommitMessage(results, today);
  execFileSync(
    'git',
    [
      '-c', 'user.name=github-actions[bot]',
      '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit', '-m', msg,
    ],
    { cwd: ROOT, stdio: 'inherit' }
  );
  console.log(`已提交：\n${msg}`);
}

/* ---------------- 入口 ---------------- */

async function main() {
  const cfg = JSON.parse(fs.readFileSync(SOURCES_PATH, 'utf8'));
  for (const s of cfg.scripts) {
    s.name = path.basename(s.output).replace(/\.user\.js$/, '');
  }
  for (const k of ['author', 'namespace']) {
    if (!cfg[k] || typeof cfg[k] !== 'string') {
      console.error(`✗ sources.json 缺少顶层 ${k}`);
      process.exitCode = 1;
      return;
    }
  }

  try {
    verifyReadme(cfg);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exitCode = 1;
    return;
  }

  let entries = cfg.scripts;
  if (opt.onlyMissing) {
    console.error('✗ --only 缺少脚本 id（用法：--only <id>）');
    process.exitCode = 1;
    return;
  }
  if (opt.only) {
    entries = entries.filter((s) => s.id === opt.only);
    if (entries.length === 0) {
      console.error(`✗ 未知的脚本 id：${opt.only}`);
      process.exitCode = 1;
      return;
    }
  }

  const today = todayCST();
  const results = await Promise.all(entries.map((entry) => syncOne(entry, cfg, today)));

  printResults(results, opt.check);
  appendStepSummary(results, today, opt.check);

  if (!opt.check) {
    const report = { time: new Date().toISOString(), dateCST: today, results };
    atomicWrite(path.join(REPORT_DIR, 'last-run.json'), JSON.stringify(report, null, 2) + '\n');
    if (opt.commit) gitCommitIfChanged(results, today);
  }

  const bad = results.some((r) => r.status === 'conflict' || r.status === 'failed');
  const pending = results.some((r) => r.status === 'updated');
  process.exitCode = bad || (opt.check && pending) ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
