/* M-ZIP 계정 — Google 로그인(Firebase Authentication) + 내 파일집 동기화(Cloud Firestore)
 *
 *  - 서버 없이(GitHub Pages) 브라우저에서 바로 동작한다. 아래 설정값은 Firebase가 브라우저에 공개하도록 만든 값이라
 *    코드에 있어도 괜찮다. 데이터 보호는 Firestore 보안 규칙(로그인한 본인만 users/{uid} 읽기·쓰기)이 맡는다.
 *  - 내 파일집은 users/{uid} 문서 하나에 JSON 문자열(data)로 통째로 저장한다.
 *  - app.js 와는 window.ZIP_AUTH 와 'zip:auth' 이벤트로만 주고받는다. 이 파일을 불러오지 못하면(차단된 네트워크 등)
 *    로그인 버튼이 나타나지 않고, 앱은 지금처럼 이 브라우저에만 저장한다.
 *  - Firestore는 로그인했을 때만 불러온다(처음 화면을 가볍게). */
const SDK = 'https://www.gstatic.com/firebasejs/13.5.0/';
const config = {
  apiKey: 'AIzaSyAimak9tanlapwqDgoc99xnWziQOgXuRQM',
  authDomain: 'uiux-99de7.firebaseapp.com',
  projectId: 'uiux-99de7',
  storageBucket: 'uiux-99de7.firebasestorage.app',
  messagingSenderId: '454629485874',
  appId: '1:454629485874:web:29257119dd91da569f7b2b'
};

const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail: detail }));

try {
  const { initializeApp } = await import(SDK + 'firebase-app.js');
  const A = await import(SDK + 'firebase-auth.js');
  const app = initializeApp(config);
  const auth = A.getAuth(app);
  auth.languageCode = 'ko';
  const provider = new A.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });   // 공용 컴퓨터에서 다른 계정을 고를 수 있게

  let fs = null;
  const store = async () => {
    if (!fs) {
      const F = await import(SDK + 'firebase-firestore.js');
      fs = { F: F, db: F.getFirestore(app) };
    }
    return fs;
  };

  window.ZIP_AUTH = {
    user: null,
    // 팝업으로 로그인한다. 팝업이 막히면 그 이유를 오류로 돌려준다(app.js가 안내한다)
    signIn: () => A.signInWithPopup(auth, provider),
    signOut: () => A.signOut(auth),
    async load(uid) {
      const { F, db } = await store();
      const snap = await F.getDoc(F.doc(db, 'users', uid));
      return snap.exists() ? snap.data() : null;
    },
    async save(uid, json) {
      const { F, db } = await store();
      await F.setDoc(F.doc(db, 'users', uid), { data: json, v: 1, updatedAt: F.serverTimestamp() });
    }
  };

  A.onAuthStateChanged(auth, u => {
    window.ZIP_AUTH.user = u ? { uid: u.uid, name: u.displayName || '', email: u.email || '', photo: u.photoURL || '' } : null;
    emit('zip:auth', window.ZIP_AUTH.user);
  });
} catch (e) {
  window.ZIP_AUTH = null;
  emit('zip:auth-unavailable', String(e && e.message || e));
}
