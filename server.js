#!/usr/bin/env node
/* ZIP 로컬 서버 — 의존성 없음 (Node 18 이상)
 *  - 화면(index.html 등)을 http://localhost:PORT 로 제공
 *  - /api/chat 으로 들어온 요청을 OpenAI에 대신 전달 (API 키는 서버의 .env 에만 보관)
 *  - /api/ref?url=작업주소 : 노트폴리오·Behance 작업 페이지에서 제목·작가·라이선스·썸네일·세부 이미지 주소를 읽어 온다
 *    (이미지는 내려받지 않고 주소만 돌려준다. 화면은 원본 플랫폼에서 직접 불러온다.)
 *  - 레퍼런스 매일 갱신: 노트폴리오 상위권·Pick, Unsplash 사진·무드를 하루에 한 번 모아 .data/refs.json 에 둔다
 *    (/api/refs.js 로 화면에 전달. 수집 규칙은 scripts/sources.js)
 * 실행:  node server.js
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// .env 읽기 (KEY=VALUE)
(function loadEnv() {
  try {
    fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(function (line) {
      if (/^\s*#/.test(line)) return;
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) return;
      let v = m[2];
      if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    });
  } catch (e) { /* .env 없음 */ }
})();
// .env 를 읽은 다음에 불러야 테스트용 주소 설정이 적용된다. scripts 폴더에 없으면 server.js 옆에서도 찾는다
const SOURCES = (function () {
  for (const p of ['./scripts/sources.js', './sources.js']) {
    if (fs.existsSync(path.join(__dirname, p))) return require(p);
  }
  console.error('\nsources.js 를 찾지 못했어요. server.js 와 같은 폴더의 scripts 폴더(또는 server.js 옆)에 sources.js 를 넣어 주세요.\n');
  process.exit(1);
})();

const PORT = Number(process.env.PORT) || 3000;
const BASE = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const ROOT = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8'
};
const BLOCKED = ['server.js', 'package.json', 'sources.js', 'collect.js'];   // 수집 코드는 화면에 제공하지 않는다
// 배포 주소에서 다른 도메인의 화면이 이 서버를 부를 때만 필요 (쉼표로 여러 개): ALLOWED_ORIGINS=https://zip.example.com
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(function (s) { return s.trim().replace(/\/+$/, ''); }).filter(Boolean);
// 남용 방지: 같은 접속자가 1분에 보낼 수 있는 요청 수 (AI 요청 / 레퍼런스 정보 요청)
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN) || 20;
const REF_RATE_LIMIT = Number(process.env.REF_RATE_LIMIT_PER_MIN) || 60;
const hits = new Map();
setInterval(function () { const now = Date.now(); hits.forEach(function (arr, key) { const keep = arr.filter(function (t) { return now - t < 60000; }); if (keep.length) hits.set(key, keep); else hits.delete(key); }); }, 60000).unref();
function rateLimited(req, bucket, limit) {
  const fwd = process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  const key = (bucket || 'chat') + '|' + (fwd || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(function (t) { return now - t < 60000; });
  arr.push(now); hits.set(key, arr);
  return arr.length > (limit || RATE_LIMIT);
}

function cors(req) {
  const o = req.headers.origin;
  if (!o) return {};
  let same = false;
  try { same = new URL(o).host === req.headers.host; } catch (e) { /* 무시 */ }
  // 허용: 이 서버가 직접 제공한 화면(같은 주소), file://, 로컬 주소, ALLOWED_ORIGINS
  const ok = same || o === 'null' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o) || ALLOWED_ORIGINS.indexOf(o) !== -1;
  return ok ? { 'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } : null;
}
function sendJson(req, res, status, obj) {
  const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors(req) || {});
  res.writeHead(status, headers);
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
/* 글자 파일 보내기: 한 번 압축한 결과를 기억해 두고(gzip), 바뀌지 않았으면 304로 본문 없이 답한다.
 *  레퍼런스가 많아져도 화면이 받는 양과 서버가 하는 일이 크게 늘지 않게 한다. */
const packCache = new Map();   // key → { etag, raw, gz }
function pack(key, buf) {
  const hit = packCache.get(key);
  const etag = '"' + crypto.createHash('sha1').update(buf).digest('base64').slice(0, 16) + '"';
  if (hit && hit.etag === etag) return hit;
  const entry = { etag: etag, raw: buf, gz: buf.length > 1024 ? zlib.gzipSync(buf, { level: 6 }) : null };
  if (packCache.size > 50) packCache.delete(packCache.keys().next().value);
  packCache.set(key, entry);
  return entry;
}
function sendPacked(req, res, entry, headers) {
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, Object.assign({ 'ETag': entry.etag }, headers)); return res.end(); }
  const gz = entry.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const h = Object.assign({ 'ETag': entry.etag, 'Vary': 'Accept-Encoding', 'Content-Length': (gz ? entry.gz : entry.raw).length }, headers);
  if (gz) h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : (gz ? entry.gz : entry.raw));
}

function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0; const chunks = [];
    req.on('data', function (c) { size += c.length; if (size > limit) { reject(new Error('요청이 너무 커요')); req.destroy(); } else chunks.push(c); });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function upstream(messages, jsonMode) {
  const body = { model: MODEL, messages: messages };
  if (jsonMode) body.response_format = { type: 'json_object' };
  return fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000)
  });
}

/* ------------------------------------------------------------------
 * 레퍼런스 정보 가져오기 (/api/ref)
 *  - 노트폴리오: 작업 페이지가 쓰는 공개 데이터(api.stunning.kr)를 읽는다. 공식 공개 API가 아니므로 바뀔 수 있다.
 *  - Behance: 작업 페이지 HTML의 og 태그와 이미지 주소를 읽는다. Behance가 서버 요청을 막으면 오류를 돌려준다.
 *  - 이미지는 주소만 돌려주고 서버에 저장하지 않는다.
 * ------------------------------------------------------------------ */
const REF_CACHE = new Map();         // url → { at, data }
const REF_TTL = 60 * 60 * 1000;      // 1시간
const MAX_IMAGES = 60;
let labelCache = { at: 0, map: null };
const UA = 'Mozilla/5.0 (compatible; ZIP-reference-viewer/1.0)';
const CCL_ABBR = { '저작자표시': 'BY', '비영리': 'NC', '변경금지': 'ND', '동일조건변경허락': 'SA' };
// 노트폴리오 분야 → ZIP 분류 (앞에 있을수록 우선)
const CATEGORY_RULES = [
  [/제품\/패키지/, '패키지'], [/타이포그래피/, '타이포'], [/UI\/UX/, '웹/UI'],
  [/일러스트레이션|디지털 아트|캐릭터/, '일러스트'], [/브랜딩/, '브랜딩'], [/그래픽 디자인/, '포스터']
];

function refError(status, message) { const e = new Error(message); e.status = status; return e; }

function parseRefUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  let m;
  if (host === 'notefolio.net' && (m = u.pathname.match(/^\/([^/]+)\/(\d{1,9})\/?$/))) {
    return { platform: 'notefolio', id: m[2], user: decodeURIComponent(m[1]) };
  }
  if (host === 'behance.net' && (m = u.pathname.match(/^\/gallery\/(\d{1,12})(\/[^/?#]*)?\/?$/))) {
    return { platform: 'behance', id: m[1], url: 'https://www.behance.net/gallery/' + m[1] + (m[2] || '') };
  }
  return null;
}

async function getJson(url, headers) {
  const r = await fetch(url, { headers: Object.assign({ 'Accept': 'application/json', 'User-Agent': UA }, headers || {}), signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw refError(502, '원본 플랫폼이 응답하지 않았어요 (' + r.status + ')');
  return r.json();
}

async function notefolioLabels() {
  if (labelCache.map && Date.now() - labelCache.at < 24 * 60 * 60 * 1000) return labelCache.map;
  const map = {};
  try {
    const j = await getJson('https://cdn-strapi.stunning.kr/api/notefolio-code-labels?pagination[limit]=19999&fields[0]=labelKey&fields[1]=label');
    (j && j.data || []).forEach(function (x) { const a = x.attributes || x; if (a && a.labelKey) map[a.labelKey] = a.label; });
    labelCache = { at: Date.now(), map: map };
  } catch (e) { /* 라벨을 못 읽어도 나머지 정보는 돌려준다 */ }
  return map;
}

function formatDate(s) { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? m[1] + '.' + m[2] + '.' + m[3] : ''; }
function licenseText(label) {
  if (!label) return '';
  const parts = label.split('-').map(function (p) { return p.trim(); });
  if (parts.length && parts.every(function (p) { return CCL_ABBR[p]; })) {
    return 'CC ' + parts.map(function (p) { return CCL_ABBR[p]; }).join('-') + ' (' + parts.join('·') + ')';
  }
  if (/표시하지 않음/.test(label)) return '';
  return label;
}
function suggestCategory(labels) {
  const joined = labels.join(' ');
  for (let i = 0; i < CATEGORY_RULES.length; i++) if (CATEGORY_RULES[i][0].test(joined)) return CATEGORY_RULES[i][1];
  return '';
}
const isCdn = function (u) { return /^https:\/\/cdn-bastani\.stunning\.kr\/prod\/portfolios\//.test(u || ''); };

async function fetchNotefolio(ref) {
  const [j, labels] = await Promise.all([getJson('https://api.stunning.kr/api/v1/dantats/portfolio/' + ref.id, { 'Referer': 'https://notefolio.net/' }), notefolioLabels()]);
  const d = j && j.resultData;
  if (!j || j.resultCode !== '0200' || !d) throw refError(404, '노트폴리오에서 이 작업을 찾지 못했어요');
  if (d.state && d.state !== 'Public') throw refError(403, '공개된 작업만 가져올 수 있어요');
  const user = d.user || {};
  const catLabels = (d.categories || []).map(function (k) { return labels[k]; }).filter(Boolean);
  const images = [];
  (d.contents || []).forEach(function (c) {
    if (c.type !== 'Image') return;
    (c.files || []).forEach(function (f) {
      if (images.length >= MAX_IMAGES || !isCdn(f.url) || !(f.width > 0) || !(f.height > 0)) return;
      // 노트폴리오 화면과 같은 방식(webp)으로 요청해 용량을 줄인다. 크기는 원본 그대로.
      images.push({ src: f.url + '.small?q=80&f=webp&t=crop&s=' + f.width + 'x' + f.height, width: f.width, height: f.height });
    });
  });
  const seo = j.seoItem || {};
  const userPath = user.url || ref.user;
  return {
    platform: '노트폴리오',
    url: 'https://notefolio.net/' + encodeURIComponent(userPath) + '/' + d.id,
    title: String(d.title || '').slice(0, 80),
    author: String(user.nick || userPath || '').slice(0, 40),
    authorUrl: 'https://notefolio.net/' + encodeURIComponent(userPath),
    date: formatDate(d.publishedAt || d.createdAt),
    license: licenseText(d.notefolioInfo && labels[d.notefolioInfo.ccl]),
    categories: catLabels,
    suggestedCategory: suggestCategory(catLabels),
    thumbnail: isCdn(seo.image) ? seo.image : (images[0] ? images[0].src : ''),
    images: images
  };
}

function metaContent(html, prop) {
  const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop.replace(/[:.]/g, '\\$&') + '["\'][^>]*>', 'i');
  const tag = (html.match(re) || [])[0];
  if (!tag) return '';
  const c = tag.match(/content=["']([^"']*)["']/i);
  return c ? c[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '';
}

async function fetchBehance(ref) {
  const r = await fetch(ref.url, { headers: { 'User-Agent': UA, 'Accept': 'text/html' }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw refError(502, 'Behance가 서버 요청을 막아 정보를 가져오지 못했어요 (' + r.status + '). 원본 페이지에서 확인해 주세요.');
  const html = (await r.text()).slice(0, 3000000);
  const title = metaContent(html, 'og:title').replace(/\s+on Behance\s*$/i, '');
  const owner = metaContent(html, 'og:owners') || metaContent(html, 'author');
  const seen = new Set(), images = [];
  (html.match(/https:\/\/mir-s3-cdn-cf\.behance\.net\/project_modules\/(?:1400|1400_opt_1|max_1200|fs|disp)\/[A-Za-z0-9._-]+/g) || []).forEach(function (u) {
    const key = u.split('/').pop();
    if (seen.has(key) || images.length >= MAX_IMAGES) return;
    seen.add(key); images.push({ src: u, width: 0, height: 0 });
  });
  if (!title) throw refError(502, 'Behance 페이지에서 작업 정보를 읽지 못했어요');
  return {
    platform: 'Behance', url: ref.url, title: title.slice(0, 80), author: owner.slice(0, 40), authorUrl: '', date: '',
    license: '', categories: [], suggestedCategory: '',
    thumbnail: metaContent(html, 'og:image'), images: images
  };
}

async function handleRef(req, res, url) {
  if (rateLimited(req, 'ref', REF_RATE_LIMIT)) return sendJson(req, res, 429, { error: { message: '요청이 너무 많아요. 잠시 후 다시 시도해 주세요' } });
  const ref = parseRefUrl(url.searchParams.get('url'));
  if (!ref) return sendJson(req, res, 400, { error: { message: '노트폴리오 작업 주소(notefolio.net/작가/번호)나 Behance 작업 주소(behance.net/gallery/번호)를 넣어 주세요' } });
  const key = ref.platform + ':' + ref.id;
  const hit = REF_CACHE.get(key);
  if (hit && Date.now() - hit.at < REF_TTL) return sendJson(req, res, 200, { ok: true, ref: hit.data, cached: true });
  try {
    const data = ref.platform === 'notefolio' ? await fetchNotefolio(ref) : await fetchBehance(ref);
    if (REF_CACHE.size > 300) REF_CACHE.delete(REF_CACHE.keys().next().value);
    REF_CACHE.set(key, { at: Date.now(), data: data });
    return sendJson(req, res, 200, { ok: true, ref: data });
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return sendJson(req, res, e.status || 502, { error: { message: timeout ? '원본 플랫폼 응답이 너무 늦어요' : (e.status ? e.message : '원본 플랫폼에 연결하지 못했어요') } });
  }
}

/* ------------------------------------------------------------------
 * 레퍼런스 매일 갱신
 *  - 서버를 켰을 때 모은 지 하루(REFS_MAX_AGE_HOURS)가 지났으면 바로 모으고, 그 뒤 1시간마다 확인한다.
 *  - 한 출처가 실패하면 그 출처는 이전 결과를 그대로 쓴다. 결과는 .data/refs.json (화면 쪽으로는 제공되지 않는 숨김 폴더)
 *  - 화면은 /api/refs.js 로 받는다. 아직 모은 결과가 없으면 refs-data.js 를 그대로 쓴다.
 * ------------------------------------------------------------------ */
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '.data');
const REFS_FILE = path.join(DATA_DIR, 'refs.json');
const REFS_MAX_AGE = (Number(process.env.REFS_MAX_AGE_HOURS) || 24) * 3600000;
const UNSPLASH_KEY = (process.env.UNSPLASH_ACCESS_KEY || '').trim();
const UNSPLASH_APP = (process.env.UNSPLASH_APP_NAME || 'zip_reference').replace(/[^\w-]/g, '').slice(0, 40) || 'zip_reference';
const UNSPLASH_API = (process.env.UNSPLASH_API || 'https://api.unsplash.com').replace(/\/+$/, '');
// 모으는 양 (.env 로 바꿀 수 있다). 많을수록 하루 한 번 모을 때 요청이 늘지만, 화면이 받는 파일은 압축해서 보낸다
const REFS_PER_CATEGORY = Math.max(5, Math.min(100, Number(process.env.REFS_PER_CATEGORY) || SOURCES.DEFAULTS.perCategory));
const REFS_PICK_DAYS = Math.max(7, Math.min(180, Number(process.env.REFS_PICK_DAYS) || SOURCES.DEFAULTS.pickDays));
const NF_CDN_FETCH = (process.env.NOTEFOLIO_CDN_FETCH || SOURCES.CDN).replace(/\/?$/, '/');   // 테스트 때만 바꾼다
let refs = null;
let refsJs = '';
let refsEntry = null;   // 압축해 둔 /api/refs.js (데이터가 바뀔 때만 다시 만든다)
let refsState = { running: false, lastError: '', lastRunAt: 0 };
try { refs = JSON.parse(fs.readFileSync(REFS_FILE, 'utf8')); refsJs = SOURCES.toBrowserScript(refs); } catch (e) { refs = null; }
// 처음 실행이라 모은 결과가 없으면, 같은 폴더의 refs-data.js 를 이전 결과로 삼는다.
// 이렇게 해야 노트폴리오 수집이 실패해도 상위권 작업이 사라지지 않는다.
function seedRefs() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'refs-data.js'), 'utf8');
    const box = { window: {} };
    require('vm').runInNewContext(src, box, { timeout: 1000 });
    const d = box.window.ZIP_REFS;
    if (d && Array.isArray(d.items) && d.items.length) return { items: d.items, photos: Array.isArray(d.photos) ? d.photos : [], collectedAt: 0 };
  } catch (e) { /* 없으면 그냥 넘어간다 */ }
  return null;
}

async function refreshRefs(reason) {
  if (refsState.running) return;
  refsState.running = true; refsState.lastRunAt = Date.now();
  console.log('레퍼런스 갱신 시작 (' + reason + ')');
  try {
    const next = await SOURCES.refreshAll(refs || seedRefs(), { unsplashKey: UNSPLASH_KEY, unsplashApp: UNSPLASH_APP, perCategory: REFS_PER_CATEGORY, pickDays: REFS_PICK_DAYS, log: function (m) { if (process.env.REFS_VERBOSE === '1') console.log(m); } });
    if (!next.items.length) throw new Error('모은 작업이 없어요 (' + next.stats.errors.join(' / ') + ')');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = REFS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, REFS_FILE);       // 쓰는 도중 꺼져도 이전 파일이 깨지지 않게
    refs = next; refsJs = SOURCES.toBrowserScript(next);
    refsState.lastError = next.stats.errors.join(' / ');
    refsState.blocked = !!next.blocked;   // 막혔으면 1시간마다 다시 두드리지 않고 하루 뒤에 다시 시도한다
    console.log('레퍼런스 갱신 완료: 상위권 ' + next.stats.top + ' · Pick ' + next.stats.picks + ' · 사진 ' + next.stats.photos + ' (요청 ' + next.stats.calls + '번, ' + Math.round(next.stats.ms / 1000) + '초)' + (refsState.lastError ? ' · 실패: ' + refsState.lastError : ''));
  } catch (e) {
    refsState.lastError = e.message;
    console.error('레퍼런스 갱신 실패: ' + e.message + ' (이전 결과를 그대로 써요)');
  } finally { refsState.running = false; }
}
function refsAge() { return refs ? Date.now() - Date.parse(refs.collectedAt || 0) : Infinity; }
function scheduleRefs() {
  if (process.env.REFS_AUTO === '0') return;
  if (refsAge() > REFS_MAX_AGE) refreshRefs(refs ? '하루가 지남' : '처음 실행');
  setInterval(function () {
    // 실패했으면 1시간 뒤 다시, 성공했으면 하루가 지난 뒤
    if ((refsAge() > REFS_MAX_AGE || (refsState.lastError && !refsState.blocked)) && Date.now() - refsState.lastRunAt > 3600000 - 60000) refreshRefs(refsState.lastError ? '지난번 일부 실패' : '정기 갱신');
  }, 3600000).unref();
}

/* 색 분석용 썸네일 전달 (/api/thumb?src=경로)
 *  화면이 작업의 대표 색을 읽으려면 같은 주소에서 받은 이미지여야 한다(노트폴리오 CDN은 교차 출처 읽기를 막는다).
 *  노트폴리오 썸네일만, 받은 그대로 전달하고 저장하지 않는다. 화면에 보여 주는 이미지는 여전히 원본 주소에서 불러온다. */
const THUMB_PATH = /^[0-9a-f-]{36}\/(covers|contents)\/[^\s"'<>\\]+\.small\?[\w=&.%-]+$/i;
async function handleThumb(req, res, url) {
  if (rateLimited(req, 'thumb', 240)) { res.writeHead(429); return res.end(); }
  const src = url.searchParams.get('src') || '';
  if (!THUMB_PATH.test(src) || src.indexOf('..') !== -1) { res.writeHead(400); return res.end(); }
  try {
    const r = await fetch(NF_CDN_FETCH + src, { headers: { 'User-Agent': UA, 'Referer': 'https://notefolio.net/' }, signal: AbortSignal.timeout(10000) });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !/^image\//.test(type)) { res.writeHead(502); return res.end(); }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024) { res.writeHead(413); return res.end(); }
    res.writeHead(200, Object.assign({ 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }, cors(req) || {}));
    return res.end(buf);
  } catch (e) { res.writeHead(502); return res.end(); }
}

/* Behance 작업 찾기 (/api/behance?q=영어 검색어)
 *  Behance는 검색 API를 닫았고 서버 요청도 막는다. 대신 공식 웹 검색 API(Brave Search)로 behance.net 작업 주소를 찾고,
 *  화면은 그 작업을 Behance 공식 임베드로 보여 준다. Behance에는 요청하지 않는다.
 *  BRAVE_API_KEY 가 있을 때만 동작하고, 같은 검색어는 하루 동안 기억하며, 하루 호출 수(BEHANCE_SEARCH_PER_DAY)를 넘지 않는다. */
const BRAVE_KEY = (process.env.BRAVE_API_KEY || '').trim();
const BRAVE_API = (process.env.BRAVE_API || 'https://api.search.brave.com/res/v1/web/search').replace(/\/+$/, '');
const BEHANCE_PER_DAY = Math.max(1, Number(process.env.BEHANCE_SEARCH_PER_DAY) || 30);
const beCache = new Map();          // 검색어 → { at, items }
let beUsage = { day: '', n: 0 };
function cleanBeTitle(t) {
  return String(t || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s*(::|on|\|)\s*Behance\s*$/i, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}
async function handleBehance(req, res, url) {
  if (rateLimited(req, 'behance', 20)) return sendJson(req, res, 429, { error: { message: '요청이 너무 많아요. 잠시 후 다시 시도해 주세요' } });
  if (!BRAVE_KEY) return sendJson(req, res, 503, { error: { message: 'Behance 작업 찾기가 설정되지 않았어요' } });
  const q = String(url.searchParams.get('q') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!q) return sendJson(req, res, 400, { error: { message: '검색어가 없어요' } });
  const key = q.toLowerCase();
  const hit = beCache.get(key);
  if (hit && Date.now() - hit.at < 24 * 3600000) return sendJson(req, res, 200, { ok: true, items: hit.items, cached: true });
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  if (beUsage.day !== today) beUsage = { day: today, n: 0 };
  if (beUsage.n >= BEHANCE_PER_DAY) return sendJson(req, res, 429, { error: { message: '오늘 Behance 작업 찾기 횟수를 다 썼어요. 위의 Behance 링크로 직접 볼 수 있어요' } });
  beUsage.n++;
  try {
    const r = await fetch(BRAVE_API + '?q=' + encodeURIComponent('site:behance.net/gallery ' + q) + '&count=20&safesearch=strict',
      { headers: { 'Accept': 'application/json', 'X-Subscription-Token': BRAVE_KEY }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return sendJson(req, res, 502, { error: { message: r.status === 401 || r.status === 403 ? 'Brave Search 키를 확인해 주세요 (' + r.status + ')' : r.status === 429 ? 'Brave Search 사용량을 넘었어요 (429)' : 'Brave Search 오류 (' + r.status + ')' } });
    const j = await r.json();
    const seen = new Set(), items = [];
    ((j.web && j.web.results) || []).forEach(function (x) {
      const m = /^https:\/\/(?:www\.)?behance\.net\/gallery\/(\d{1,12})(?:\/|$|\?)/.exec(String(x.url || ''));
      if (!m || seen.has(m[1])) return;
      seen.add(m[1]);
      const thumb = x.thumbnail && typeof x.thumbnail.src === 'string' && /^https:\/\//.test(x.thumbnail.src) ? x.thumbnail.src : '';
      items.push({ id: m[1], title: cleanBeTitle(x.title), desc: /Behance is the world|Showcase and discover/i.test(String(x.description || '')) ? '' : cleanBeTitle(x.description).slice(0, 160), image: thumb });
    });
    if (beCache.size > 300) beCache.delete(beCache.keys().next().value);
    beCache.set(key, { at: Date.now(), items: items });
    return sendJson(req, res, 200, { ok: true, items: items });
  } catch (e) { return sendJson(req, res, 502, { error: { message: 'Brave Search에 연결하지 못했어요' } }); }
}

/* Unsplash 다운로드 집계 (/api/unsplash/track) — 사진을 내 파일집에 담을 때 화면이 알려 준다.
 *  Unsplash API 규칙: 사진을 실제로 쓰는 순간 그 사진의 다운로드 주소를 한 번 호출해야 한다. 키는 서버에만 있다. */
async function handleTrack(req, res) {
  if (rateLimited(req, 'track', 60)) return sendJson(req, res, 429, { error: { message: '요청이 너무 많아요' } });
  if (!UNSPLASH_KEY) return sendJson(req, res, 503, { error: { message: 'Unsplash 키가 설정되지 않았어요' } });
  let body;
  try { body = JSON.parse(await readBody(req, 2048)); } catch (e) { return sendJson(req, res, 400, { error: { message: '요청 형식이 올바르지 않아요' } }); }
  const id = String(body && body.id || '');
  const photo = refs && (refs.photos || []).filter(function (p) { return p.i === id; })[0];
  if (!/^[\w-]{4,40}$/.test(id) || !photo) return sendJson(req, res, 404, { error: { message: '모아 둔 사진이 아니에요' } });
  try {
    const r = await fetch(UNSPLASH_API + '/photos/' + encodeURIComponent(id) + '/download', { headers: { 'Authorization': 'Client-ID ' + UNSPLASH_KEY, 'Accept-Version': 'v1' }, signal: AbortSignal.timeout(10000) });
    return sendJson(req, res, r.ok ? 200 : 502, { ok: r.ok });
  } catch (e) { return sendJson(req, res, 502, { error: { message: 'Unsplash에 연결하지 못했어요' } }); }
}

async function handleApi(req, res, url) {
  const allow = cors(req);
  if (allow === null) return sendJson(req, res, 403, { error: { message: '허용되지 않은 출처의 요청이에요' } });
  if (req.method === 'OPTIONS') { res.writeHead(204, allow); return res.end(); }

  if (url.pathname === '/api/status' && req.method === 'GET') {
    return sendJson(req, res, 200, { ok: true, configured: !!process.env.OPENAI_API_KEY, model: MODEL, refs: true, thumbs: true, photos: !!UNSPLASH_KEY, behance: !!BRAVE_KEY, refsAt: refs ? refs.collectedAt : '' });
  }

  if (url.pathname === '/api/refs.js' && req.method === 'GET') {
    if (!refsEntry || refsEntry.src !== refsJs) refsEntry = Object.assign(pack('refs.js', Buffer.from(refsJs || '/* 아직 모은 레퍼런스가 없어 refs-data.js 를 그대로 써요 */\n')), { src: refsJs });
    return sendPacked(req, res, refsEntry,
      Object.assign({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }, allow));
  }
  if (url.pathname === '/api/refs' && req.method === 'GET') {
    return sendJson(req, res, 200, { ok: true, collectedAt: refs ? refs.collectedAt : '', running: refsState.running, lastError: refsState.lastError, stats: refs ? refs.stats : null });
  }
  if (url.pathname === '/api/thumb' && req.method === 'GET') return handleThumb(req, res, url);
  if (url.pathname === '/api/unsplash/track' && req.method === 'POST') return handleTrack(req, res);
  if (url.pathname === '/api/behance' && req.method === 'GET') return handleBehance(req, res, url);

  if (url.pathname === '/api/ref' && req.method === 'GET') return handleRef(req, res, url);

  if (url.pathname === '/api/chat' && req.method === 'POST') {
    if (rateLimited(req, 'chat', RATE_LIMIT)) return sendJson(req, res, 429, { error: { message: '요청이 너무 많아요. 잠시 후 다시 시도해 주세요' } });
    if (!process.env.OPENAI_API_KEY) return sendJson(req, res, 500, { error: { message: '서버에 OPENAI_API_KEY가 없어요. .env 파일을 확인해 주세요' } });
    let payload;
    try { payload = JSON.parse(await readBody(req, 300 * 1024)); } catch (e) { return sendJson(req, res, 400, { error: { message: '요청 형식이 올바르지 않아요' } }); }
    const msgs = payload && payload.messages;
    const valid = Array.isArray(msgs) && msgs.length > 0 && msgs.length <= 6 && msgs.every(function (m) {
      return m && (m.role === 'system' || m.role === 'user') && typeof m.content === 'string' && m.content.length <= 60000;
    });
    if (!valid) return sendJson(req, res, 400, { error: { message: 'messages 형식이 올바르지 않아요' } });
    try {
      let r = await upstream(msgs, true);
      if (r.status === 400) {
        const t = await r.clone().text();
        if (/response_format|json_object|json mode|response_mime_type/i.test(t)) r = await upstream(msgs, false);
      }
      const text = await r.text();
      if (r.ok) return sendJson(req, res, r.status, text);
      // 오류 모양을 하나로 맞춘다 (Gemini는 오류를 배열 [{ error: … }] 로 돌려준다)
      let msg = '';
      try { let j = JSON.parse(text); if (Array.isArray(j)) j = j[0]; msg = (j && j.error && (j.error.message || j.error.status)) || (j && j.message) || ''; } catch (e) { msg = text.replace(/\s+/g, ' ').slice(0, 200); }
      console.error('AI 요청 실패 (' + r.status + '): ' + (msg || '이유 없음'));
      return sendJson(req, res, r.status, { error: { message: String(msg || '').slice(0, 300) } });
    } catch (e) {
      const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return sendJson(req, res, 502, { error: { message: timeout ? 'OpenAI 응답이 너무 늦어요' : 'OpenAI에 연결하지 못했어요: ' + (e && e.message) } });
    }
  }
  return sendJson(req, res, 404, { error: { message: '없는 주소예요' } });
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(ROOT, rel));
  const base = path.basename(file);
  const ext = path.extname(file).toLowerCase();
  const hidden = file.slice(ROOT.length).split(path.sep).some(function (p) { return p.charAt(0) === '.'; });
  const internal = file.slice(ROOT.length).split(path.sep).filter(Boolean)[0] === 'scripts'; // 수집 스크립트는 화면에 제공하지 않는다
  if (file.indexOf(ROOT) !== 0 || hidden || internal || BLOCKED.indexOf(base) !== -1 || !MIME[ext]) { res.writeHead(404); return res.end('Not found'); }
  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const key = file + '|' + st.mtimeMs + '|' + st.size;          // 파일이 바뀌면 다시 읽는다
    const hit = packCache.get(key);
    const headers = { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' };   // 매번 확인하되, 안 바뀌었으면 304
    if (hit) return sendPacked(req, res, hit, headers);
    fs.readFile(file, function (err2, data) {
      if (err2) { res.writeHead(404); return res.end('Not found'); }
      sendPacked(req, res, /^(text|application\/json|image\/svg)/.test(MIME[ext]) ? pack(key, data) : { etag: '"' + st.mtimeMs.toString(36) + st.size.toString(36) + '"', raw: data, gz: null }, headers);
    });
  });
}

const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://localhost');
  const run = url.pathname.indexOf('/api/') === 0 ? handleApi(req, res, url) : Promise.resolve(serveStatic(req, res, url));
  run.catch(function (e) { if (!res.headersSent) sendJson(req, res, 500, { error: { message: String((e && e.message) || e) } }); else res.end(); });
});
server.on('error', function (e) {
  console.error(e.code === 'EADDRINUSE' ? '포트 ' + PORT + '번이 이미 사용 중이에요. PORT=3001 node server.js 처럼 다른 포트로 실행해 보세요.' : e.message);
  process.exit(1);
});
server.listen(PORT, function () {
  console.log('\nZIP 서버가 켜졌어요 → http://localhost:' + PORT);
  console.log('모델: ' + MODEL + ' / API 키: ' + (process.env.OPENAI_API_KEY ? '설정됨' : '없음 (.env 에 OPENAI_API_KEY 를 넣어 주세요)'));
  console.log('Behance 작업 찾기(Brave Search): ' + (BRAVE_KEY ? '설정됨 (하루 ' + BEHANCE_PER_DAY + '번까지)' : '없음 (.env 에 BRAVE_API_KEY 를 넣으면 검색 결과에 Behance 작업을 더해요)'));
  console.log('사진·무드(Unsplash): ' + (UNSPLASH_KEY ? '설정됨' : '없음 (.env 에 UNSPLASH_ACCESS_KEY 를 넣으면 사진도 모아요)'));
  console.log('레퍼런스: ' + (refs ? refs.collectedAt.slice(0, 16).replace('T', ' ') + ' 에 모은 결과' : '아직 모으지 않음') + '\n');
  scheduleRefs();
});
