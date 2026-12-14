# AI 비서실 대시보드 (ai-office-web)

피클 AI와 메타 뮤즈, 그리고 클로드·제미나이가 같은 방에서 말하는 웹 비서실. 정적 파일만으로 동작하고
GitHub Pages 에 그대로 올릴 수 있습니다. (1.3.0 에서 챗GPT를 뺐습니다.)

- 서버: `GraceArea/ai-office-relay` (Render Free)
- 이 저장소: Public (GitHub Pages)
- 비밀값 없음 — `config.js` 에는 공개 값 2개만 넣습니다.

## 파일

```
index.html   화면 골격 (로그인 게이트 + 탭 2개)
styles.css   글라스 UI, 390px 반응형
app.js       로그인·폴링·말풍선·회의 모드
config.js    공개 설정 (GOOGLE_CLIENT_ID, RELAY_BASE_URL)
```

## 설정

`config.js` 를 엽니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "299580297328-r37l3jnpbve6lj4nnvbgdt20h42vsi7k.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com",
  DEV_PREVIEW: false,
};
```

1. **GOOGLE_CLIENT_ID** — 이미 채워져 있습니다(공개 값). 같은 값을 Render 의
   `GOOGLE_CLIENT_ID` 에도 넣습니다.
2. **RELAY_BASE_URL** — Render 웹 서비스 주소. 끝에 `/` 는 넣지 않습니다.
3. Google OAuth 클라이언트의 **승인된 JavaScript 원본**에 대시보드 주소를 넣습니다.
   - `https://gracearea.github.io`
   - (로컬 확인용) `http://127.0.0.1:8000`, `http://localhost:8000`
4. Render 의 `ALLOWED_ORIGINS` 에도 같은 대시보드 주소(`https://gracearea.github.io`)를 넣습니다.

`DEV_PREVIEW` 는 로컬에서 화면만 볼 때만 `true` 로 바꿉니다. **배포할 때는 반드시 `false`.**

## GitHub Pages 배포

1. 이 저장소의 `main` 브랜치 루트에 `index.html` 이 있습니다. (빌드 없음)
2. GitHub > Settings > Pages > Build and deployment
   - Source: **Deploy from a branch**
   - Branch: **main** / **/(root)**
3. 잠시 뒤 `https://gracearea.github.io/ai-office-web/` 가 열립니다.
4. Google OAuth 의 승인된 JavaScript 원본에 **실제 Pages 주소**(하위 경로 포함해 원본만:
   `https://gracearea.github.io`)를 추가합니다.

`gh` 로 설정 상태만 확인하려면:

```bash
gh api repos/GraceArea/ai-office-web/pages
```

## 동작

### 로그인 게이트

- GIS(`accounts.google.com/gsi/client`) 로그인 버튼 → `POST /api/auth/google`.
- 세션 토큰은 **sessionStorage 에만** 저장합니다(탭을 닫으면 사라짐, 24시간 만료).
- API 가 `401` 을 주면 즉시 로그아웃 화면으로 돌아갑니다.
- `config.js` 가 비어 있으면 로그인 버튼 대신 안내 문구가 나옵니다.

### 탭 1 — 비서실 지시

- 대상 선택(메타 뮤즈 / 피클AI / 클로드 / 제미나이 / 전체) → 1회 질문.
- 25초마다 `/api/agent-chat/feed` 를 확인합니다.
- 화면에 띄운 항목은 즉시 `/api/muse-chat/ack` 로 확인 표시합니다.

### 탭 2 — 에이전트 채팅방

- 28초마다 `/api/agent-chat/feed` 를 동기화합니다.
- 5인 구분: 나(오른쪽 노랑 `#FEE500`) · 피클AI(민트) · 메타 뮤즈(연보라) · 클로드(주황) ·
  제미나이(파랑).
- 자동 회의 참여자는 네 명 중 2~4명을 고릅니다(기본 피클+뮤즈).
- 예전 피드에 남은 챗GPT 말풍선은 이름·색만 그대로 두고, 대상·참여자·상태 바에는 나오지 않습니다.
- 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 주제만 보여 줍니다.
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지로 접습니다.
  (`🤝 회의 2/4 · 피클AI에게 전달 중` / 답이 오면 `답변 도착`)
- 입력창 위 `💬 1회 질문` / `🤝 자동 회의` 토글. 회의를 켜면 `4턴 / 6턴 / 8턴` 알약(기본 4턴)이
  뜨고, 고른 값을 `meeting_turns` 로 보냅니다. 선택은 sessionStorage 에 남습니다.
- 메시지마다 `회의 n/N` 배지, 상태줄에 `다음 답변을 기다려요`.
- `정리`/`되돌리기` 는 **화면 로컬 상태(localStorage)** 만 바꿉니다. 서버 기록은 그대로입니다.

## 390px 확인

```bash
python3 -m http.server 8000
# 브라우저 개발자도구에서 iPhone 12/13/14 (390×844) 로 확인
```

확인 항목: 가로 스크롤 없음, 긴 한글/영문 메시지 줄바꿈, 입력창·전송 버튼이 화면 안,
회의 모드에서 턴 알약이 한 줄에 들어감, 상태줄이 입력창을 가리지 않음.

## 보안

- 이 저장소에는 **비밀값을 넣지 않습니다.** `RELAY_SHARED_KEY`, `SESSION_SECRET` 은
  Render 환경변수에만 둡니다.
- 세션 토큰은 sessionStorage 에만 두고 URL·localStorage 에 남기지 않습니다.
