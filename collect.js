#!/usr/bin/env node
/* ZIP 레퍼런스 수집기 — 의존성 없음 (Node 18 이상)
 *
 * 기본 모드는 '상위권' 수집이다. 노트폴리오 분야별 목록을 좋아요 순(orderBy=like)으로 불러와
 * 분류마다 반응이 가장 많은 작업을 고른다. 목록 한 번 호출에 작업 20개의 제목·작가·라이선스·분야·
 * 표지·세부 이미지 정보가 모두 들어 있으므로 작업마다 상세를 따로 부르지 않는다.
 *   - 분류마다 노트폴리오 분야 목록 몇 쪽 (+ 포스터는 분야 목록에 잘 안 잡혀 검색 목록을 더한다)
 *   - 호출 수 ≈ 쪽 수 합계 + 라벨 1번 (기본 설정 27번 안팎)
 *   - 동시에 2개까지만 요청하고 요청 사이에 쉬어 간다. 429/5xx는 점점 길게 기다렸다가 다시 시도한다.
 *   - 분류마다 좋아요 순 상위 N개, 같은 작가는 분류당 1개 (특정 작가가 화면을 채우지 않게)
 *   - 결과는 refs-data.js 를 새로 쓴다. --merge 를 주면 이미 있던 작업과 합친다.
 *   - 이미지는 내려받지 않는다. 원본 CDN 주소의 경로·크기만 기록하고, 화면이 원본에서 직접 불러온다.
 *   - CC 라이선스가 표시된 공개 작업만 모은다. AI 분야, 포트폴리오 모음·이력서·모집 글은 뺀다.
 *
 * 실행:  node scripts/collect.js                       (분류당 15개, 상위권)
 *        node scripts/collect.js --per-category 30    (분류당 30개 — 쪽 수를 자동으로 늘린다)
 *        node scripts/collect.js --query "카페 브랜딩" --category 브랜딩 --merge   (검색어 하나만 추가)
 *
 * 노트폴리오의 이 데이터는 공식 공개 API가 아니다. 형식이 바뀌면 수집이 실패할 수 있고,
 * 실제 서비스에 쓰기 전에는 노트폴리오 이용약관과 작가의 라이선스를 확인해야 한다.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const API = 'https://api.stunning.kr/api/v1/dantats';
const LABELS_URL = 'https://cdn-strapi.stunning.kr/api/notefolio-code-labels?pagination[limit]=19999&fields[0]=labelKey&fields[1]=label';
const CDN = 'https://cdn-bastani.stunning.kr/prod/portfolios/';
const OUT = path.join(__dirname, '..', 'refs-data.js');

// ZIP 분류 → 노트폴리오 분야 목록(좋아요 순)과 쪽 수. 분류당 15개 기준으로 맞춘 값
const FEEDS = {
  '브랜딩': { category: 'katiethompson', pages: 6 },   // 브랜딩/편집 (상위권에 다른 분류가 많이 섞여 쪽을 넉넉히)
  '포스터': { category: 'lynnrogers', pages: 3, search: ['포스터', '포스터디자인'], searchPages: 4 },  // 그래픽 디자인 + 검색
  '웹/UI': { category: 'brittneyhall', pages: 2 },     // UI/UX
  '타이포': { category: 'timothysmith', pages: 3 },     // 타이포그래피
  '일러스트': { category: 'margaretbullock', pages: 4 }, // 일러스트레이션
  '패키지': { category: 'vanessacohen', pages: 3 }      // 제품/패키지 디자인
};
// --query 모드에서 분류 이름 확인용
const QUERIES = Object.keys(FEEDS);

/* ---------- 공통 변환 (브라우저에서 같은 코드로 검증할 수 있게 순수 함수로 둔다) ---------- */
const CCL_ABBR = { '저작자표시': 'BY', '비영리': 'NC', '변경금지': 'ND', '동일조건변경허락': 'SA' };
// 분류는 제목의 단어를 먼저 본다(노트폴리오 분야는 넓게 묶여 있어서). 없으면 UI/UX 분야 → 웹/UI, 그 외는 목록의 분류
const TITLE_RULES = [
  [/패키지|포장|파우치|라벨|package/i, '패키지'], [/레터링|타이포|서체|폰트|글자|lettering|typo/i, '타이포'],
  [/UI|UX|앱|어플|웹|App\b|APP\b|Web\b/, '웹/UI'], [/포스터|poster/i, '포스터'],
  [/일러스트|캐릭터|그림|illust/i, '일러스트'], [/브랜딩|BI\b|BX|로고|아이덴티티|brand/i, '브랜딩']
];
// 레퍼런스가 아닌 게시물(모집·강의 홍보, 포트폴리오 모음, 이력서)은 뺀다
const EXCLUDE_TITLE = /취업|채용|강좌|강의|세미나|이벤트|무료|문의|모집|당신의 브랜드|portfolio|portofolio|포트폴리오|이력서|resume/i;
const PER_AUTHOR = 1;    // 한 분류에 같은 작가는 1개
const MAX_IMAGES = 2;    // 데이터 파일을 가볍게: 나머지 세부 이미지는 상세 화면에서 원본 링크로
const POSTER_TITLE = /포스터|poster/i;  // 포스터 분류는 제목에 포스터가 있는 작업만

function licenseCode(label) {
  const parts = String(label || '').split('-').map(s => s.trim());
  return parts.length && parts[0] && parts.every(p => CCL_ABBR[p]) ? parts.map(p => CCL_ABBR[p]).join('-') : '';
}
function zipCategory(title, labels, fallback) {
  for (const [re, cat] of TITLE_RULES) if (re.test(title)) return cat;
  if (labels.indexOf('UI/UX') >= 0) return '웹/UI';
  return fallback || '';
}
// 홈 피드와 같은 정사각형 썸네일 주소 (노트폴리오가 저장한 정사각 자르기 값 사용)
function coverThumb(p) {
  const c = p.cover;
  if (!c || typeof c.url !== 'string' || c.url.indexOf(CDN) !== 0) return '';
  const sq = ((p.coverCropBlob && p.coverCropBlob.crops) || []).filter(x => x && x.type === 'square')[0];
  const crop = sq ? { x: Math.floor(sq.x), y: Math.floor(sq.y), w: Math.floor(sq.width), h: Math.floor(sq.height) }
    : { x: 0, y: 0, w: Math.min(c.width, c.height) || 380, h: Math.min(c.width, c.height) || 380 };
  if (!(crop.w > 0)) return '';
  return c.url.slice(CDN.length) + '.small?t=crop&q=60&f=webp&e=' + crop.x + 'x' + crop.y + '&s=' + crop.w + 'x' + crop.h;
}
/* 목록의 작업 하나 → 화면용 압축 레코드. 조건에 맞지 않으면 null
 *  i 번호 · t 제목 · c ZIP 분류 · g 노트폴리오 분야 · a 작가 · u 작가 주소 · d 게시일 · l 라이선스 코드
 *  k 썸네일(CDN 기준 경로) · n 좋아요 · T 전체 이미지 수 · m [[CDN 기준 경로, 너비, 높이]] (최대 MAX_IMAGES장) */
function toRecord(p, labels, fallbackCat, opts) {
  opts = opts || {};
  if (!p || p.state !== 'Public' || !p.user || !p.title) return null;
  const title = String(p.title).replace(/[\u0000-\u001f]/g, '').trim();
  if (EXCLUDE_TITLE.test(title)) return null;
  const cats = (p.categories || []).map(k => labels[k]).filter(Boolean);
  if (cats.some(c => /^AI$|AI 콘텐츠/.test(c))) return null;
  const lic = licenseCode(p.notefolioInfo && labels[p.notefolioInfo.ccl]);
  if (opts.ccOnly !== false && !lic) return null;
  const files = [];
  (p.contents || []).forEach(c => {
    if (c.type !== 'Image') return;
    (c.files || []).forEach(f => { if (f && typeof f.url === 'string' && f.url.indexOf(CDN) === 0 && f.width > 0 && f.height > 0) files.push([f.url.slice(CDN.length), f.width, f.height]); });
  });
  const k = coverThumb(p);
  if (!k || !files.length) return null;
  const cat = zipCategory(title, cats, fallbackCat);
  if (!cat) return null;
  if (cat === '포스터' && !POSTER_TITLE.test(title)) return null;
  return {
    i: p.id, t: title.slice(0, 80), c: cat, g: cats.slice(0, 3),
    a: String(p.user.nick || p.user.url || '').slice(0, 40), u: String(p.user.url || ''),
    d: String(p.publishedAt || p.createdAt || '').slice(0, 10).replace(/-/g, '.'),
    l: lic, k: k, n: (p.info && p.info.likeCount) || 0, T: files.length, m: files.slice(0, opts.maxImages || MAX_IMAGES)
  };
}
/* 분류별 좋아요 순 상위 N개, 같은 작업은 한 번만, 같은 작가는 분류당 PER_AUTHOR개 */
function pickTop(records, perCategory, order) {
  const byCat = {};
  records.forEach(r => { (byCat[r.c] = byCat[r.c] || []).push(r); });
  const picked = new Map();
  (order || Object.keys(byCat)).forEach(cat => {
    const perAuthor = {};
    let taken = 0;
    (byCat[cat] || []).slice().sort((x, y) => y.n - x.n).forEach(r => {
      if (taken >= perCategory || picked.has(r.i)) return;
      if ((perAuthor[r.u] = (perAuthor[r.u] || 0) + 1) > PER_AUTHOR) return;
      picked.set(r.i, r); taken++;
    });
  });
  return Array.from(picked.values());
}

/* ---------- 네트워크 (Node 전용) ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastRequest = 0;
async function getJson(url, tries) {
  tries = tries || 4;
  for (let n = 1; ; n++) {
    const wait = lastRequest + 350 - Date.now();       // 요청 사이 최소 0.35초
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    try {
      const r = await fetch(url, { headers: { 'Accept': 'application/json', 'Referer': 'https://notefolio.net/', 'User-Agent': 'Mozilla/5.0 (compatible; ZIP-reference-collector/1.0)' }, signal: AbortSignal.timeout(15000) });
      if (r.ok) return await r.json();
      if (!(r.status === 429 || r.status >= 500) || n >= tries) throw new Error('HTTP ' + r.status + ' ' + url);
    } catch (e) {
      if (n >= tries) throw e;
    }
    await sleep(1000 * Math.pow(2, n - 1));            // 1s, 2s, 4s …
  }
}
async function pool(tasks, size) {
  const results = []; let next = 0;
  async function worker() { while (next < tasks.length) { const i = next++; results[i] = await tasks[i](); } }
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
  return results;
}

function readExisting() {
  try {
    const txt = fs.readFileSync(OUT, 'utf8');
    const json = txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1);
    const data = JSON.parse(json);
    return Array.isArray(data.items) ? data.items : [];
  } catch (e) { return []; }
}
function writeOut(items, mode) {
  const data = { version: 1, source: '노트폴리오 (notefolio.net)', mode: mode || 'top', collectedAt: new Date().toISOString().slice(0, 10), cdn: CDN, items: items };
  const body = '/* ZIP 레퍼런스 데이터 — scripts/collect.js 가 만든 파일입니다. 직접 고치지 마세요.\n' +
    ' * 노트폴리오 분야별 좋아요 순 상위 작업입니다. 이미지는 들어 있지 않고 원본 CDN의 경로·크기만 들어 있습니다.\n' +
    ' * 저작권은 각 작가에게 있습니다. */\n' +
    'window.ZIP_REFS = ' + JSON.stringify(data).replace(/\},\{"i"/g, '},\n{"i"') + ';\n';
  fs.writeFileSync(OUT, body);
}

function parseArgs(argv) {
  const o = { perCategory: 15, concurrency: 2, ccOnly: true, query: '', category: '', merge: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--per-category') { o.perCategory = Math.max(1, Math.min(60, Number(v) || 15)); i++; }
    else if (a === '--concurrency') { o.concurrency = Math.max(1, Math.min(4, Number(v) || 2)); i++; }
    else if (a === '--query') { o.query = String(v || ''); i++; }
    else if (a === '--category') { o.category = String(v || ''); i++; }
    else if (a === '--merge') o.merge = true;
    else if (a === '--all-licenses') o.ccOnly = false;
  }
  return o;
}

// 목록 하나(분야 또는 검색)를 커서를 따라 N쪽 넘긴다
async function walk(label, firstUrl, pages, cat, labels, opt, counter) {
  const found = [];
  let cursor = '';
  for (let page = 0; page < pages; page++) {
    const url = firstUrl + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    let j;
    try { j = await getJson(url); counter.calls++; } catch (e) { console.warn('  건너뜀: ' + label + ' ' + (page + 1) + '쪽 (' + e.message + ')'); break; }
    const list = j.resultData || [];
    list.forEach(p => { const r = toRecord(p, labels, cat, opt); if (r) found.push(r); });
    console.log('  ' + cat + ' / ' + label + ' ' + (page + 1) + '쪽: ' + list.length + '개 중 누적 ' + found.length + '개');
    if (!j.cursor || !list.length) break;
    cursor = j.cursor;
  }
  return found;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const counter = { calls: 0 };
  const labelsJson = await getJson(LABELS_URL); counter.calls++;
  const labels = {};
  (labelsJson.data || []).forEach(x => { const a = x.attributes || x; if (a && a.labelKey) labels[a.labelKey] = a.label; });

  const scale = Math.max(1, Math.ceil(opt.perCategory / 15));   // 분류당 개수를 늘리면 쪽 수도 비례해서
  const tasks = [];
  if (opt.query) {
    const cat = QUERIES.indexOf(opt.category) >= 0 ? opt.category : '';
    tasks.push(() => walk('검색 ' + opt.query, API + '/search/portfolio?search=' + encodeURIComponent(opt.query) + '&state=Public&limit=20', 2 * scale, cat, labels, opt, counter));
  } else {
    Object.keys(FEEDS).forEach(cat => {
      const f = FEEDS[cat];
      tasks.push(() => walk('분야 ' + f.category, API + '/portfolio?state=Public&limit=20&orderBy=like&category=portfolio.category.' + f.category, f.pages * scale, cat, labels, opt, counter));
      (f.search || []).forEach(q => tasks.push(() => walk('검색 ' + q, API + '/search/portfolio?search=' + encodeURIComponent(q) + '&state=Public&limit=20', (f.searchPages || 2) * scale, cat, labels, opt, counter)));
    });
  }
  const found = [].concat.apply([], await pool(tasks, opt.concurrency));
  const picked = pickTop(found, opt.perCategory, QUERIES);

  let items = picked;
  if (opt.merge) {
    const merged = new Map(readExisting().map(r => [r.i, r]));
    picked.forEach(r => merged.set(r.i, r));
    items = Array.from(merged.values());
  }
  writeOut(items, opt.query ? 'top+query' : 'top');

  const count = {};
  items.forEach(r => { count[r.c] = (count[r.c] || 0) + 1; });
  console.log('\n완료: 요청 ' + counter.calls + '번, ' + ((Date.now() - started) / 1000).toFixed(1) + '초');
  console.log('고른 작업 ' + picked.length + '개 · 저장 ' + items.length + '개' + (opt.merge ? ' (기존과 합침)' : ''));
  console.log('분류별: ' + Object.keys(count).map(k => k + ' ' + count[k]).join(' · '));
  console.log('저장: ' + OUT);
}

if (require.main === module) {
  main().catch(e => { console.error('수집 실패: ' + e.message); process.exit(1); });
}
module.exports = { toRecord, coverThumb, licenseCode, zipCategory, pickTop, writeOut, readExisting, FEEDS, QUERIES };
