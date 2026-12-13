#!/usr/bin/env node
/* ZIP 레퍼런스 수집기 (수동 실행용) — 의존성 없음 (Node 18 이상)
 *
 * 서버(node server.js)를 켜 두면 하루에 한 번 알아서 같은 일을 한다. 이 스크립트는
 * 서버 없이 index.html 을 파일로 열 때 쓰는 refs-data.js 를 직접 만들 때 쓴다.
 * 실제 수집 규칙은 scripts/sources.js 에 있다 (서버와 같은 코드).
 *
 *   - 노트폴리오 상위권: 분류별 좋아요 순 상위 50개씩 (호출 100번 안팎, .env 의 REFS_PER_CATEGORY)
 *   - 노트폴리오 Pick: 최근 90일 에디터 추천 (처음 보는 작업만 상세를 부른다)
 *   - Unsplash 사진·무드: .env 의 UNSPLASH_ACCESS_KEY 가 있을 때만 (무드 12개 × 1번)
 *
 * 실행:  node scripts/collect.js                       (상위권 + Pick + 사진)
 *        node scripts/collect.js --per-category 80    (분류당 80개, 최대 100)
 *        node scripts/collect.js --no-picks           (Pick 빼고)
 *        node scripts/collect.js --query "카페 브랜딩" --category 브랜딩 --merge   (검색어 하나로 모아 더하기)
 *
 * 노트폴리오의 이 데이터는 공식 공개 API가 아니다. 형식이 바뀌면 수집이 실패할 수 있고,
 * 실제 서비스에 쓰기 전에는 노트폴리오 이용약관과 작가의 라이선스를 확인해야 한다.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const S = require('./sources.js');

const OUT = path.join(__dirname, '..', 'refs-data.js');

(function loadEnv() {   // .env 읽기 (서버와 같은 형식)
  try {
    fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/).forEach(function (line) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m || /^\s*#/.test(line)) return;
      let v = m[2];
      if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    });
  } catch (e) { /* .env 없음 */ }
})();

function readExisting() {
  try {
    const txt = fs.readFileSync(OUT, 'utf8');
    const data = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return data && Array.isArray(data.items) ? data : null;
  } catch (e) { return null; }
}
function writeOut(data) { fs.writeFileSync(OUT, S.toBrowserScript(data)); }

function parseArgs(argv) {
  const o = { perCategory: S.DEFAULTS.perCategory, query: '', category: '', merge: false, picks: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--per-category') { o.perCategory = Math.max(1, Math.min(100, Number(v) || S.DEFAULTS.perCategory)); i++; }
    else if (a === '--query') { o.query = String(v || ''); i++; }
    else if (a === '--category') { o.category = String(v || ''); i++; }
    else if (a === '--merge') o.merge = true;
    else if (a === '--no-picks') o.picks = false;
  }
  return o;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const prev = readExisting();
  const log = s => console.log(s);
  let data;
  if (opt.query) {
    const counter = { calls: 0 };
    const labels = await S.notefolioLabels(counter);
    const found = await S.collectTop(labels, { perCategory: opt.perCategory, query: opt.query, category: opt.category }, counter, log);
    const items = new Map(((opt.merge && prev && prev.items) || []).map(r => [r.i, r]));
    found.forEach(r => items.set(r.i, r));
    data = Object.assign({}, prev || {}, { version: 2, collectedAt: new Date().toISOString(), items: Array.from(items.values()), photos: (prev && prev.photos) || [] });
    console.log('\n검색어 수집: 요청 ' + counter.calls + '번, ' + found.length + '개');
  } else {
    data = await S.refreshAll(prev, {   // 이전 파일은 이미 받은 Pick 상세를 다시 부르지 않는 데와, 실패한 출처를 채우는 데만 쓴다
      perCategory: opt.perCategory, picks: opt.picks, log: log,
      unsplashKey: process.env.UNSPLASH_ACCESS_KEY || '', unsplashApp: process.env.UNSPLASH_APP_NAME || 'zip_reference'
    });
    const st = data.stats;
    console.log('\n완료: 요청 ' + st.calls + '번, ' + (st.ms / 1000).toFixed(1) + '초');
    console.log('상위권 ' + st.top + '개 · Pick ' + st.picks + '개 · 사진 ' + st.photos + '장' + (process.env.UNSPLASH_ACCESS_KEY ? '' : ' (UNSPLASH_ACCESS_KEY 없음: 사진은 건너뜀)'));
    if (st.errors.length) console.log('실패한 출처: ' + st.errors.join(' / '));
  }
  writeOut(data);
  console.log('저장: ' + OUT);
}

if (require.main === module) {
  main().catch(e => { console.error('수집 실패: ' + e.message); process.exit(1); });
}
// 예전 코드와의 호환을 위해 변환 함수도 그대로 내보낸다
module.exports = { toRecord: S.toRecord, coverThumb: S.coverThumb, licenseCode: S.licenseCode, zipCategory: S.zipCategory, pickTop: S.pickTop, writeOut, readExisting, FEEDS: S.FEEDS, QUERIES: S.CATS };
