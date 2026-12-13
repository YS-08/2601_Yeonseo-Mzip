/* ZIP 로고 인트로 — 처음 들어올 때 한 번만 (index.html 머리의 짧은 스크립트가 html.is-intro 를 붙였을 때만 동작)
 *  1) 흰 화면 가운데에서 작은 'ZIP' 로고가 글자마다 아래에서 올라온다.
 *     이어서 한글 '집'이 영문과 같은 크기·굵기로 크게 올라와 잠시 머문 뒤, 상단 로고처럼 작고 옅게 줄어든다.
 *  2) 로고가 상단 바의 로고 자리로 올라가며 작아지고, 상단 바와 화면 내용이 아래에서 차례로 올라온다.
 *  전체 약 3초 (내용은 2초쯤부터 보인다). 화면을 누르거나 아무 키나 누르면 바로 건너뛴다.
 *
 *  매끄럽게 보이도록: 움직임은 모두 transform·opacity만 쓴다(브라우저가 화면 그리기와 따로 처리).
 *  이 파일은 화면 맨 위에서 먼저 실행되어, 레퍼런스 데이터(수백 KB)를 받고 읽는 동안에도 인트로가 끊기지 않는다. */
(function () {
  'use strict';
  const root = document.documentElement;
  const box = document.getElementById('reveal');
  if (!root.classList.contains('is-intro') || !box || !box.animate) { root.classList.remove('is-intro'); if (box) box.remove(); return; }
  try { sessionStorage.setItem('zip.intro', '1'); } catch (e) { /* 저장이 막혀 있으면 매번 보인다 */ }

  const bg = box.querySelector('.reveal__bg');
  const shift = box.querySelector('.reveal__shift');
  const logo = box.querySelector('.reveal__logo');
  const chars = Array.prototype.slice.call(box.querySelectorAll('.reveal__char'));
  const small = box.querySelector('.reveal__sub-s');
  const big = box.querySelector('.reveal__sub-b');
  const OUT = 'cubic-bezier(.2,.7,.2,1)';      // 디자인 시스템의 --ease (나타날 때)
  const MOVE = 'cubic-bezier(.65,0,.25,1)';    // 자리를 옮길 때
  const RATIO = 0.6;                           // 상단 로고의 '집' 크기 비율 (12px / 20px)
  const anims = [];
  const timers = [];
  let done = false;
  const play = (el, frames, opt) => { const a = el.animate(frames, Object.assign({ fill: 'both' }, opt)); anims.push(a); return a; };
  const wait = ms => new Promise(r => timers.push(setTimeout(r, ms)));
  // 서체(Pretendard)가 도착한 뒤 시작한다. 도중에 서체가 바뀌면 글자가 흔들리므로 (최대 0.8초만 기다림)
  const fontsReady = Promise.race([document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve(), wait(800)]);
  // 카드 목록까지 다 그려진 뒤에 내용이 올라오게 한다
  const pageReady = new Promise(r => { if (document.readyState !== 'loading') r(); else document.addEventListener('DOMContentLoaded', r, { once: true }); });

  const T = { chars: 120, sub: 520, rise: 360, hold: 420, shrink: 460 };   // 단계별 시각(ms)
  fontsReady.then(function () { if (!done) requestAnimationFrame(start); });

  function start() {
    if (done) return;
    // 1) 영문 'ZIP'이 글자마다 올라온다
    chars.forEach((c, i) => play(c, [{ transform: 'translateY(110%)' }, { transform: 'translateY(0)' }], { duration: 560, delay: T.chars + i * 60, easing: OUT }));

    // 한글 '집' 강조: 큰 '집'이 올라와 머물다가, 작은 '집' 크기로 줄어들며 작은 글자와 자리를 바꾼다.
    // 큰 글자가 있는 동안에는 로고 전체를 조금 왼쪽으로 옮겨 화면 가운데를 맞춘다.
    const extra = small.getBoundingClientRect().width * (1 / RATIO - 1);
    const shrinkAt = T.sub + T.rise + T.hold;
    play(big, [
      { opacity: 0, transform: 'translateY(35%)' },
      { opacity: 1, transform: 'translateY(0)' }
    ], { duration: T.rise, delay: T.sub, easing: OUT });
    play(shift, [{ transform: 'translateX(' + (-extra / 2) + 'px)' }, { transform: 'translateX(' + (-extra / 2) + 'px)' }], { duration: shrinkAt, easing: 'linear' });
    play(shift, [{ transform: 'translateX(' + (-extra / 2) + 'px)' }, { transform: 'translateX(0)' }], { duration: T.shrink, delay: shrinkAt, easing: MOVE });
    play(big, [{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(' + RATIO + ')', opacity: 0 }], { duration: T.shrink, delay: shrinkAt, easing: MOVE, fill: 'forwards' });   // 'forwards': 앞의 올라오기 동안에는 끼어들지 않게
    play(small, [{ opacity: 0 }, { opacity: 1 }], { duration: T.shrink * 0.7, delay: shrinkAt + T.shrink * 0.3, easing: 'linear' });

    // 2) 로고는 상단 바로, 내용은 아래에서 위로 (강조가 끝나고, 화면도 준비된 뒤)
    Promise.all([wait(shrinkAt + T.shrink + 80), pageReady]).then(function () {
      if (done) return;
      const target = document.getElementById('logo');
      const a = logo.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      const s = b.width / a.width;
      play(logo, [{ transform: 'none' }, { transform: 'translate(' + (b.left - a.left) + 'px,' + (b.top - a.top) + 'px) scale(' + s + ')' }], { duration: 640, easing: MOVE });
      play(bg, [{ opacity: 1 }, { opacity: 0 }], { duration: 360, delay: 120, easing: 'linear' });
      const rise = Array.prototype.slice.call(document.querySelectorAll('.topbar__inner > :not(.logo)'))
        .concat([document.getElementById('main'), document.querySelector('.dock')])
        .filter(el => el && getComputedStyle(el).visibility !== 'hidden');   // 첫 화면에서 숨겨 둔 상단 검색은 올리지 않는다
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
