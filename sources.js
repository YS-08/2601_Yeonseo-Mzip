'use strict';
/* ZIP 레퍼런스 출처 모음 — 의존성 없음 (Node 18 이상)
 * 서버(server.js)의 매일 갱신과 수동 수집기(scripts/collect.js)가 함께 쓴다.
 *
 *  1) 노트폴리오 상위권   분야별 목록을 좋아요 순으로 받아 분류마다 상위 N개 (목록 한 번에 20개, 세부 이미지 포함)
 *  2) 노트폴리오 Pick     노트폴리오 에디터가 매일 고르는 작업(하루 5개 안팎). 최근 N일치를 받고,
 *                         처음 보는 작업만 상세를 한 번 불러와 세부 이미지를 채운다 (이미 받은 것은 다시 부르지 않는다)
 *  3) Unsplash 사진       '사진·무드' 레퍼런스. 무드별 검색어로 사진을 받고, 날마다 다른 쪽을 받아 조금씩 바뀌게 한다.
 *                         공식 API라 Access Key가 있어야 한다 (없으면 건너뛴다).
 *
 * 이미지는 내려받지 않는다. 원본 주소와 크기만 기록하고, 화면이 원본에서 직접 불러온다.
 * 노트폴리오 데이터는 공식 공개 API가 아니어서 형식이 바뀌면 실패할 수 있다. 그때는 이전에 받은 것을 그대로 쓴다.
 */
const NF_API = process.env.NOTEFOLIO_API || 'https://api.stunning.kr/api/v1/dantats';                      // 테스트 때만 바꾼다
const NF_LABELS = process.env.NOTEFOLIO_LABELS_URL || 'https://cdn-strapi.stunning.kr/api/notefolio-code-labels?pagination[limit]=19999&fields[0]=labelKey&fields[1]=label';
const UNSPLASH_API = process.env.UNSPLASH_API || 'https://api.unsplash.com';
const CDN = 'https://cdn-bastani.stunning.kr/prod/portfolios/';
const UA = 'Mozilla/5.0 (compatible; ZIP-reference-collector/1.0)';

/* ---------- 분류 규칙 ---------- */
const CATS = ['브랜딩', '포스터', '웹/UI', '타이포', '일러스트', '패키지'];
// ZIP 분류 → 노트폴리오 분야 목록(좋아요 순)과 쪽 수. 분류당 15개 기준으로 맞춘 값 (더 많이 모으면 비례해서 늘리되 MAX_PAGES까지)
const FEEDS = {
  '브랜딩': { category: 'katiethompson', pages: 6 },
  '포스터': { category: 'lynnrogers', pages: 3, search: ['포스터', '포스터디자인'], searchPages: 4 },
  '웹/UI': { category: 'brittneyhall', pages: 2 },
  '타이포': { category: 'timothysmith', pages: 3 },
  '일러스트': { category: 'margaretbullock', pages: 4 },
  '패키지': { category: 'vanessacohen', pages: 3 }
};
const CCL_ABBR = { '저작자표시': 'BY', '비영리': 'NC', '변경금지': 'ND', '동일조건변경허락': 'SA' };
// 분류는 제목의 단어를 먼저 본다(노트폴리오 분야는 넓게 묶여 있어서)
const TITLE_RULES = [
  [/패키지|포장|파우치|라벨|package/i, '패키지'], [/레터링|타이포|서체|폰트|글자|lettering|typo/i, '타이포'],
  [/UI|UX|앱|어플|웹|App\b|APP\b|Web\b/, '웹/UI'], [/포스터|poster/i, '포스터'],
  [/일러스트|캐릭터|그림|illust/i, '일러스트'], [/브랜딩|BI\b|BX|로고|아이덴티티|brand/i, '브랜딩']
];
// 노트폴리오 분야 이름 → ZIP 분류 (Pick처럼 분야 목록 밖에서 온 작업에 쓴다)
const LABEL_RULES = [
  [/제품\/패키지/, '패키지'], [/타이포그래피/, '타이포'], [/UI\/UX/, '웹/UI'],
  [/일러스트레이션|디지털 아트|캐릭터/, '일러스트'], [/브랜딩/, '브랜딩'], [/그래픽 디자인/, '포스터']
];
// 레퍼런스가 아닌 게시물(모집·강의 홍보, 포트폴리오 모음, 이력서)은 뺀다
const EXCLUDE_TITLE = /취업|채용|강좌|강의|세미나|이벤트|무료|문의|모집|당신의 브랜드|portfolio|portofolio|포트폴리오|이력서|resume/i;
const PER_AUTHOR = 1;
const MAX_PAGES = 15;          // 목록 하나에서 넘기는 최대 쪽 수 (한 쪽 20개). 좋아요 순이라 뒤로 갈수록 반응이 적은 작업이다
const DEFAULTS = { perCategory: 50, pickDays: 90, photosPerMood: 60, keepPerCategory: 150 };   // 분류당 상위권 · Pick 기간(일) · 무드당 보관할 사진
const MAX_IMAGES = 2;
const POSTER_TITLE = /포스터|poster/i;

/* 사진·무드: 무드 이름(화면에 보이는 말) → Unsplash 검색어. 작업과 사진을 잇는 공통 기준이기도 하다 (app.js의 MOODS와 같아야 한다) */
const MOODS = [
  ['미니멀', 'minimal'], ['따뜻한', 'warm light interior'], ['차가운', 'cool blue tone'], ['레트로', 'retro vintage'],
  ['컬러풀', 'colorful pop'], ['자연', 'nature plants'], ['몽환', 'dreamy pastel'], ['도시', 'city night neon'],
  ['차분', 'calm muted tone'], ['대담한', 'bold graphic shapes'], ['질감', 'paper texture'], ['흑백', 'black and white']
];

function licenseCode(label) {
  const parts = String(label || '').split('-').map(s => s.trim());
  return parts.length && parts[0] && parts.every(p => CCL_ABBR[p]) ? parts.map(p => CCL_ABBR[p]).join('-') : '';
}
function labelCategory(labels) {
  const joined = labels.join(' ');
  for (const [re, cat] of LABEL_RULES) if (re.test(joined)) return cat;
  return '';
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
// 노트폴리오 날짜(UTC) → 한국 날짜 'YYYY.MM.DD'
function kstDate(iso) {
  const t = Date.parse(iso || '');
  if (!t) return '';
  return new Date(t + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '.');
}
/* 노트폴리오 작업 하나 → 화면용 압축 레코드. 조건에 맞지 않으면 null
 *  i 번호 · t 제목 · c ZIP 분류 · g 노트폴리오 분야 · a 작가 · u 작가 주소 · d 게시일 · l 라이선스 코드
 *  k 썸네일(CDN 기준 경로) · n 좋아요 · T 전체 이미지 수 · m [[CDN 기준 경로, 너비, 높이]]
 *  tg 작가가 붙인 태그 · s 출처 구분('top' | 'pick') · p Pick 날짜 */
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
  if (cat === '포스터' && !opts.anyPoster && !POSTER_TITLE.test(title)) return null;
  const tags = ((p.notefolioInfo && p.notefolioInfo.tags) || []).map(t => String(t).replace(/^#/, '').trim().slice(0, 16)).filter(Boolean).slice(0, 6);
  const r = {
    i: p.id, t: title.slice(0, 80), c: cat, g: cats.slice(0, 3),
    a: String(p.user.nick || p.user.url || '').slice(0, 40), u: String(p.user.url || ''),
    d: String(p.publishedAt || p.createdAt || '').slice(0, 10).replace(/-/g, '.'),
    l: lic, k: k, n: (p.info && p.info.likeCount) || 0, T: files.length, m: files.slice(0, opts.maxImages || MAX_IMAGES),
    s: opts.source || 'top'
  };
  if (tags.length) r.tg = tags;
  return r;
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
// Unsplash 사진 하나 → 화면용 압축 레코드 (주소는 Unsplash가 준 그대로 쓴다: hotlink 규칙)
function toPhoto(ph, mood) {
  if (!ph || typeof ph.id !== 'string' || !/^[\w-]{4,40}$/.test(ph.id)) return null;
  const urls = ph.urls || {}, links = ph.links || {}, user = ph.user || {};
  const ok = u => typeof u === 'string' && /^https:\/\/images\.unsplash\.com\//.test(u);
  if (!ok(urls.small) || !ok(urls.regular) || !/^https:\/\/unsplash\.com\//.test(links.html || '')) return null;
  if (!user.name || !/^https:\/\/unsplash\.com\//.test((user.links && user.links.html) || '')) return null;
  return {
    i: ph.id, mood: mood, w: Number(ph.width) || 0, h: Number(ph.height) || 0,
    c: /^#[0-9a-fA-F]{6}$/.test(ph.color || '') ? ph.color.toUpperCase() : '',
    t: String(ph.alt_description || ph.description || '').replace(/\s+/g, ' ').trim().slice(0, 90),
    s: urls.small, r: urls.regular, l: links.html,
    dl: /^https:\/\/api\.unsplash\.com\//.test(links.download_location || '') ? links.download_location : '',
    a: String(user.name).slice(0, 40), au: user.links.html, n: Number(ph.likes) || 0
  };
}

/* ---------- 네트워크 ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastRequest = 0;
async function getJson(url, headers, tries) {
  tries = tries || 4;
  for (let n = 1; ; n++) {
    const wait = lastRequest + 600 - Date.now();       // 요청 사이 최소 0.6초 (빠르게 몰아 부르면 막힐 수 있어 천천히)
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    try {
      const r = await fetch(url, { headers: Object.assign({ 'Accept': 'application/json', 'User-Agent': UA }, headers || {}), signal: AbortSignal.timeout(15000) });
      if (r.ok) return await r.json();
      if (!(r.status === 429 || r.status >= 500) || n >= tries) {
        let why = '';
        try { const b = await r.text(); const m = b.match(/"(?:Message|message|resultMsg|error)"\s*:\s*"([^"]{1,120})"/); why = m ? m[1] : b.replace(/\s+/g, ' ').slice(0, 80); } catch (_) {}
        const e = new Error('HTTP ' + r.status + (why ? ' ' + why : '')); e.status = r.status; throw e;
      }
    } catch (e) {
      if (n >= tries || (e.status && e.status < 500 && e.status !== 429)) throw e;
    }
    await sleep(1000 * Math.pow(2, n - 1));            // 1s, 2s, 4s …
  }
}
// 수집기임을 그대로 밝힌다. 노트폴리오가 막으면(403) 우회하지 않고 그 갱신에서는 더 부르지 않는다
const nfHeaders = { 'Referer': 'https://notefolio.net/', 'Accept': 'application/json' };
// 403(접근 금지)을 받으면 이번 갱신에서는 노트폴리오를 더 부르지 않는다
async function nfJson(url, counter) {
  if (counter.nfBlocked) { const e = new Error('노트폴리오가 서버 요청을 막고 있어 건너뜀'); e.status = 403; e.skipped = true; throw e; }
  try { return await getJson(url, nfHeaders); }
  catch (e) { if (e.status === 403) counter.nfBlocked = true; throw e; }
}
// 실패는 종류별로 세어 두었다가 갱신이 끝날 때 한 줄로 알린다 (첫 실패 이유와 함께)
function noteFail(counter, kind, e) {
  const f = (counter.fail = counter.fail || {});
  const x = f[kind] || (f[kind] = { n: 0, why: e && e.message || '' });
  x.n++;
}
async function pool(tasks, size) {
  const results = []; let next = 0;
  async function worker() { while (next < tasks.length) { const i = next++; results[i] = await tasks[i](); } }
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
  return results;
}
async function notefolioLabels(counter) {
  const j = await getJson(NF_LABELS); counter.calls++;
  const labels = {};
  (j.data || []).forEach(x => { const a = x.attributes || x; if (a && a.labelKey) labels[a.labelKey] = a.label; });
  return labels;
}
// 목록 하나(분야 또는 검색)를 커서를 따라 N쪽 넘긴다
async function walk(label, firstUrl, pages, cat, labels, opt, counter, log) {
  const found = [];
  const enough = (opt.perCategory || 15) * 3;   // 같은 작가·다른 분류로 빠지는 것을 감안해도 충분하면 더 넘기지 않는다
  let cursor = '';
  for (let page = 0; page < pages; page++) {
    const url = firstUrl + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    let j;
    try { j = await nfJson(url, counter); counter.calls++; } catch (e) { counter.lastError = e.message; if (e.skipped) break; noteFail(counter, page ? '목록 다음 쪽' : '목록 첫 쪽', e); log('  건너뜀: ' + label + ' ' + (page + 1) + '쪽 (' + e.message + ')'); break; }
    const list = j.resultData || [];
    list.forEach(p => { const r = toRecord(p, labels, cat, opt); if (r) found.push(r); });
    if (!j.cursor || !list.length || found.length >= enough) break;
    cursor = j.cursor;
  }
  log('  ' + cat + ' / ' + label + ': 누적 ' + found.length + '개');
  return found;
}

/* 1) 노트폴리오 상위권 */
async function collectTop(labels, opt, counter, log) {
  opt = Object.assign({ perCategory: 15, concurrency: 1, ccOnly: true }, opt || {});
  const scale = Math.max(1, opt.perCategory / 15);
  const pagesFor = n => Math.min(MAX_PAGES, Math.ceil(n * scale));
  const tasks = [];
  if (opt.query) {
    const cat = CATS.indexOf(opt.category) >= 0 ? opt.category : '';
    tasks.push(() => walk('검색 ' + opt.query, NF_API + '/search/portfolio?search=' + encodeURIComponent(opt.query) + '&state=Public&limit=20', pagesFor(2), cat, labels, opt, counter, log));
  } else {
    Object.keys(FEEDS).forEach(cat => {
      const f = FEEDS[cat];
      tasks.push(() => walk('분야 ' + f.category, NF_API + '/portfolio?state=Public&limit=20&orderBy=like&category=portfolio.category.' + f.category, pagesFor(f.pages), cat, labels, opt, counter, log));
      (f.search || []).forEach(q => tasks.push(() => walk('검색 ' + q, NF_API + '/search/portfolio?search=' + encodeURIComponent(q) + '&state=Public&limit=20', pagesFor(f.searchPages || 2), cat, labels, opt, counter, log)));
    });
  }
  const found = [].concat.apply([], await pool(tasks, opt.concurrency));
  if (!found.length && counter.lastError) throw new Error(counter.lastError);   // 전부 실패했으면 이유를 알린다
  return pickTop(found, opt.perCategory, CATS);
}

/* 2) 노트폴리오 Pick — 최근 days일치. known: 이미 받은 레코드(번호 → 레코드), skip: 조건에 안 맞아 뺀 번호.
 *    상세는 처음 보는 작업만 부른다. 돌려주는 값: { items, skipped } */
async function collectPicks(labels, opt, counter, log) {
  opt = Object.assign({ days: 30, maxDetails: 160, known: new Map(), skip: new Set(), ccOnly: true }, opt || {});
  const cutoff = Date.now() - opt.days * 86400000;
  const picks = [];   // { id, openDate }
  let cursor = '';
  for (let page = 0; page < 12; page++) {
    const url = NF_API + '/curation/-/item?curationType=PortfolioPick&visible=Y&limit=20&orderBy=openDate' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    let j;
    try { j = await nfJson(url, counter); counter.calls++; }
    catch (e) { if (page === 0 || e.skipped) throw e; noteFail(counter, 'Pick 목록 다음 쪽', e); log('  Pick 목록 ' + (page + 1) + '쪽에서 멈춤 (' + e.message + ')'); break; }   // 둘째 쪽부터는 모은 만큼 쓴다
    const list = j.resultData || [];
    let older = false;
    list.forEach(x => {
      const t = Date.parse(x && x.openDate);
      if (!t || t < cutoff) { older = true; return; }
      const id = Number(x.refID || (x.portfolio && x.portfolio.id));
      if (id > 0 && x.visible !== 'N' && !(x.portfolio && x.portfolio.state && x.portfolio.state !== 'Public')) picks.push({ id: id, openDate: x.openDate });
    });
    if (older || !j.cursor || !list.length) break;
    cursor = j.cursor;
  }
  const out = [], skipped = [];
  let fetched = 0;
  for (const pk of picks) {
    const p = kstDate(pk.openDate);
    const prev = opt.known.get(pk.id);
    if (prev) { out.push(Object.assign({}, prev, { s: 'pick', p: p })); continue; }
    if (opt.skip.has(pk.id)) { skipped.push(pk.id); continue; }   // 사진·영상 분야, 라이선스 없음 등으로 이미 뺀 작업
    if (fetched >= opt.maxDetails) continue;          // 나머지는 다음 갱신 때
    if (counter.nfBlocked) break;
    fetched++;
    try {
      const j = await nfJson(NF_API + '/portfolio/' + pk.id, counter); counter.calls++;
      const d = j && j.resultData;
      if (!d) continue;
      const cats = (d.categories || []).map(k => labels[k]).filter(Boolean);
      const r = toRecord(d, labels, labelCategory(cats), { ccOnly: opt.ccOnly, anyPoster: true, source: 'pick' });
      if (r) { r.p = p; out.push(r); } else skipped.push(pk.id);
    } catch (e) { noteFail(counter, 'Pick 상세', e); log('  Pick 상세 건너뜀: ' + pk.id + ' (' + e.message + ')'); }
  }
  log('  Pick: 최근 ' + opt.days + '일 ' + picks.length + '개 중 ' + out.length + '개 (새로 받은 상세 ' + fetched + '개)');
  return { items: out, skipped: skipped };
}

/* 3) Unsplash 사진·무드 — 무드마다 검색 1번. 날마다 1~3쪽을 돌아가며 받아 매일 조금씩 바뀐다 */
async function collectPhotos(key, opt, counter, log) {
  opt = Object.assign({ perMood: 30, rotate: 3 }, opt || {});
  const day = Math.floor((Date.now() + 9 * 3600000) / 86400000);
  const page = 1 + (day % opt.rotate);
  const headers = { 'Authorization': 'Client-ID ' + key, 'Accept-Version': 'v1' };
  const seen = new Set(), out = [];
  for (const [mood, query] of MOODS) {
    const url = UNSPLASH_API + '/search/photos?query=' + encodeURIComponent(query) + '&per_page=' + opt.perMood + '&page=' + page + '&content_filter=high&order_by=relevant';
    try {
      const j = await getJson(url, headers, 2); counter.calls++;
      let n = 0;
      (j.results || []).forEach(ph => { const r = toPhoto(ph, mood); if (r && !seen.has(r.i)) { seen.add(r.i); out.push(r); n++; } });
      log('  사진·무드 / ' + mood + ': ' + n + '장');
    } catch (e) {
      log('  사진·무드 / ' + mood + ' 건너뜀 (' + e.message + ')');
      // 키 문제·한도 초과면 더 부르지 않고 실패로 알린다 (이전 사진을 그대로 쓴다)
      if (e.status === 401) throw new Error('Access Key가 올바르지 않아요 (401)');
      if (e.status === 403) throw new Error('요청 한도를 넘었어요 (403) · 1시간 뒤 다시 시도해요');
    }
  }
  return out;
}

function keepPhotos(list, perMood) {
  const seen = new Set(), per = {};
  return list.filter(p => {
    if (!p || !p.i || seen.has(p.i)) return false;
    seen.add(p.i);
    return (per[p.mood] = (per[p.mood] || 0) + 1) <= perMood;
  });
}

/* 전체 갱신. prev(이전 결과)가 있으면 실패한 출처는 이전 것을 그대로 쓴다 */
async function refreshAll(prev, opts) {
  opts = opts || {};
  const log = opts.log || function () {};
  const started = Date.now();
  const counter = { calls: 0 };
  const errors = [];
  const prevItems = (prev && Array.isArray(prev.items)) ? prev.items : [];
  const known = new Map(prevItems.filter(r => r && r.i && Array.isArray(r.m) && r.m.length).map(r => [r.i, r]));
  let labels = null;
  try { labels = await notefolioLabels(counter); } catch (e) { errors.push('노트폴리오 분야 이름: ' + e.message); }

  let top = null, picks = null, photos = null, skipped = null;
  if (labels) {
    try { top = await collectTop(labels, { perCategory: opts.perCategory || DEFAULTS.perCategory }, counter, log); } catch (e) { errors.push('노트폴리오 상위권: ' + e.message); }
    if (opts.picks !== false) {
      try {
        const res = await collectPicks(labels, { days: opts.pickDays || DEFAULTS.pickDays, known: known, skip: new Set((prev && prev.pickSkipped) || []) }, counter, log);
        picks = res.items; skipped = res.skipped;
      } catch (e) { errors.push('노트폴리오 Pick: ' + e.message); }
    }
  }
  if (opts.unsplashKey) {
    try { photos = await collectPhotos(opts.unsplashKey, {}, counter, log); } catch (e) { errors.push('Unsplash: ' + e.message); }
  }
  // 쌓아 두기: 이번에 못 받은 이전 작업도 남긴다 (목록 순위가 바뀌거나 일부 요청이 실패해도 줄어들지 않게).
  //  이전 Pick 중 기간이 지난 것은 일반 작업으로 남는다. 분류마다 keepPerCategory개까지.
  const newIds = new Set((top || []).concat(picks || []).map(r => r.i));
  const carried = prevItems.filter(r => r && !newIds.has(r.i)).map(r => (picks !== null && r.s === 'pick') ? Object.assign({}, r, { s: 'top' }) : r);
  top = (top || []).concat(carried.filter(r => r.s !== 'pick'));
  if (picks === null) picks = opts.picks === false ? [] : carried.filter(r => r.s === 'pick');
  const keep = opts.keepPerCategory || DEFAULTS.keepPerCategory, perCat = {};
  top = top.filter(r => (perCat[r.c] = (perCat[r.c] || 0) + 1) <= keep);
  if (counter.nfBlocked) {
    for (let k = errors.length - 1; k >= 0; k--) if (/^노트폴리오/.test(errors[k])) errors.splice(k, 1);
    errors.unshift('노트폴리오가 서버의 자동 수집을 막고 있어요 (403). 우회하지 않고 이전에 모은 작업을 그대로 써요');
  } else Object.keys(counter.fail || {}).forEach(k => errors.push('노트폴리오 ' + k + ' ' + counter.fail[k].n + '번 실패 (' + counter.fail[k].why + ')'));
  // 사진은 쌓아 둔다: 오늘 받은 사진을 앞에, 그 전에 받은 사진을 뒤에 두고 무드마다 photosPerMood장까지 보관 (요청은 늘지 않는다)
  const prevPhotos = (prev && Array.isArray(prev.photos)) ? prev.photos : [];
  photos = keepPhotos((photos || []).concat(prevPhotos), opts.photosPerMood || DEFAULTS.photosPerMood);

  // Pick이 상위권에도 있으면 Pick 쪽으로 합친다
  const byId = new Map();
  top.forEach(r => byId.set(r.i, r));
  picks.forEach(r => byId.set(r.i, Object.assign({}, byId.get(r.i) || {}, r)));
  const items = Array.from(byId.values());

  return {
    version: 2, source: '노트폴리오 (notefolio.net) · Unsplash (unsplash.com)', mode: 'daily',
    collectedAt: new Date().toISOString(), cdn: CDN, items: items, photos: photos,
    pickSkipped: (skipped || (prev && prev.pickSkipped) || []).slice(-1000),
    unsplashApp: opts.unsplashApp || 'zip_reference',
    blocked: !!counter.nfBlocked,
    stats: { top: items.filter(r => r.s !== 'pick').length, picks: items.filter(r => r.s === 'pick').length, photos: photos.length, calls: counter.calls, ms: Date.now() - started, errors: errors }
  };
}

/* 화면이 불러갈 수 있는 형태(window.ZIP_REFS = …)로 바꾼다. 서버의 /api/refs.js 와 refs-data.js 가 같은 형식이다 */
function toBrowserScript(data) {
  const pub = {
    version: data.version || 2, source: data.source, mode: data.mode, collectedAt: String(data.collectedAt || '').slice(0, 10),
    cdn: CDN, items: data.items || [], photos: data.photos || [], unsplashApp: data.unsplashApp || 'zip_reference'
  };
  return '/* ZIP 레퍼런스 데이터 — 노트폴리오 상위권·Pick과 Unsplash 사진·무드입니다. 직접 고치지 마세요.\n' +
    ' * 이미지는 들어 있지 않고 원본 주소·크기만 들어 있습니다. 저작권은 각 작가에게 있습니다. */\n' +
    'window.ZIP_REFS = ' + JSON.stringify(pub).replace(/\},\{"i"/g, '},\n{"i"').replace(/</g, '\\u003c') + ';\n';
}

module.exports = {
  CDN, CATS, FEEDS, MOODS, DEFAULTS, keepPhotos, TITLE_RULES, LABEL_RULES, EXCLUDE_TITLE,
  licenseCode, labelCategory, zipCategory, coverThumb, kstDate, toRecord, pickTop, toPhoto,
  getJson, notefolioLabels, collectTop, collectPicks, collectPhotos, refreshAll, toBrowserScript
};
