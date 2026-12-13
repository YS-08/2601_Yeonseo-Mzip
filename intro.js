/* ZIP 로고 인트로 — 처음 들어올 때 한 번만 (index.html 머리의 짧은 스크립트가 html.is-intro 를 붙였을 때만 동작)
 *  1) 흰 화면 가운데에서 작은 'ZIP' 로고가 글자마다 아래에서 올라온다.
 *     이어서 한글 '집'이 영문과 같은 크기·굵기로 크게 올라와 잠시 머문 뒤, 상단 로고처럼 작고 옅게 줄어든다.
 *  2) 로고가 상단 바의 로고 자리로 올라가며 작아지고, 상단 바와 화면 내용이 아래에서 차례로 올라온다.
 *  전체 약 3초 (내용은 2초쯤부터 보인다). 화면을 누르거나 아무 키나 누르면 바로 건너뛴다. 움직임 줄이기 설정이면 보여 주지 않는다. */
(function () {
  'use strict';
  const root = document.documentElement;
  const box = document.getElementById('reveal');
  if (!root.classList.contains('is-intro') || !box || !box.animate) { root.classList.remove('is-intro'); if (box) box.remove(); return; }
  try { sessionStorage.setItem('zip.intro', '1'); } catch (e) { /* 저장이 막혀 있으면 매번 보인다 */ }

  // 이 스크립트는 화면 맨 위(로고 인트로 바로 뒤)에서 먼저 실행된다. 레퍼런스 데이터(수백 KB)를 받는 동안에도 인트로가 바로 시작되게.
  const logo = box.querySelector('.reveal__logo');
  const chars = Array.prototype.slice.call(box.querySelectorAll('.reveal__char'));
  const sub = box.querySelector('.reveal__sub');
  const OUT = 'cubic-bezier(.2,.7,.2,1)';      // 디자인 시스템의 --ease (나타날 때)
  const MOVE = 'cubic-bezier(.65,0,.25,1)';    // 자리를 옮길 때
  const anims = [];
  const timers = [];
  let done = false;
  const play = (el, frames, opt) => { const a = el.animate(frames, Object.assign({ fill: 'both' }, opt)); anims.push(a); return a; };

  const wait = ms => new Promise(r => timers.push(setTimeout(r, ms)));
  // 서체(Pretendard)가 도착한 뒤 시작한다. 도중에 서체가 바뀌면 글자가 흔들리므로 (최대 0.8초만 기다림)
  const fontsReady = Promise.race([document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve(), wait(800)]);
  // 화면(카드 목록)이 다 그려진 뒤에 내용이 올라오게 한다
  const pageReady = new Promise(r => { if (document.readyState !== 'loading') r(); else document.addEventListener('DOMContentLoaded', r, { once: true }); });

  fontsReady.then(start);
  function start() {
  if (done) return;
  // 1) 영문 로고가 올라온다
  chars.forEach((c, i) => play(c, [{ transform: 'translateY(110%)' }, { transform: 'translateY(0)' }], { duration: 560, delay: 120 + i * 60, easing: OUT }));
  // 한글 '집'만의 강조: 영문과 같은 크기·굵기·색으로 올라와 머문 뒤, 상단 로고의 크기(0.6배)·굵기·옅은 색으로 줄어든다.
  // 글자 크기를 직접 바꿔서 줄어드는 동안에도 로고 전체가 화면 가운데에 머문다
  const css = getComputedStyle(root);
  const ink = css.getPropertyValue('--color-text').trim() || '#111111';
  const muted = css.getPropertyValue('--color-text-muted').trim() || '#6B6B6B';
  const SUB_AT = 480, SUB_FOR = 1100;
  play(sub, [
    { opacity: 0, transform: 'translateY(45%)', fontSize: '1em', fontWeight: 800, color: ink, easing: OUT },
    { opacity: 1, transform: 'translateY(0)', fontSize: '1em', fontWeight: 800, color: ink, offset: 0.3 },
    { opacity: 1, transform: 'translateY(0)', fontSize: '1em', fontWeight: 800, color: ink, offset: 0.55, easing: MOVE },
    { opacity: 1, transform: 'translateY(0)', fontSize: '0.6em', fontWeight: 600, color: muted }
  ], { duration: SUB_FOR, delay: SUB_AT });

  // 2) 로고는 상단 바로, 내용은 아래에서 위로 (강조가 끝나고, 화면도 준비된 뒤)
  Promise.all([wait(SUB_AT + SUB_FOR + 60), pageReady]).then(function () {
    if (done) return;
    const target = document.getElementById('logo');
    const a = logo.getBoundingClientRect();
    const b = target.getBoundingClientRect();
    const s = b.width / a.width;
    play(logo, [{ transform: 'none' }, { transform: 'translate(' + (b.left - a.left) + 'px,' + (b.top - a.top) + 'px) scale(' + s + ')' }], { duration: 640, easing: MOVE });
    play(box, [{ backgroundColor: getComputedStyle(box).backgroundColor }, { backgroundColor: 'rgba(255,255,255,0)' }], { duration: 360, delay: 120, easing: 'linear' });
    const rise = Array.prototype.slice.call(document.querySelectorAll('.topbar__inner > :not(.logo)'))
      .concat([document.getElementById('main'), document.querySelector('.dock')]).filter(Boolean);
    // 로고가 대부분 올라간 뒤에 내용이 올라오게 해서 둘이 겹쳐 보이지 않게 한다
    rise.forEach((el, i) => play(el, [{ opacity: 0, transform: 'translateY(40px)' }, { opacity: 1, transform: 'none' }], { duration: 820, delay: 320 + i * 60, easing: OUT }));
    timers.push(setTimeout(finish, 320 + rise.length * 60 + 820));
  });
  }

  function finish() {
    if (done) return;
    done = true;
    timers.forEach(clearTimeout);
    root.classList.remove('is-intro');
    anims.forEach(a => a.cancel());   // 애니메이션이 남긴 스타일을 지워 원래 화면(상단 로고 포함)으로 돌아간다
    box.remove();
    document.removeEventListener('keydown', finish);
  }
  box.addEventListener('click', finish);
  document.addEventListener('keydown', finish);
  timers.push(setTimeout(finish, 7000));   // 데이터가 아주 늦게 와도 7초 안에는 끝낸다
})();
