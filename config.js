/* AI 비서실 대시보드 설정 — 공개 값만 넣습니다.
 *
 * 여기에 비밀값(RELAY_SHARED_KEY, SESSION_SECRET 등)은 절대 넣지 마세요.
 * 이 파일은 GitHub Pages 에 그대로 공개됩니다.
 */
window.AI_OFFICE_CONFIG = {
  // Google Cloud > 사용자 인증 정보 > OAuth 클라이언트 ID (웹 애플리케이션)
  // 승인된 JavaScript 원본에 대시보드 주소(예: https://gracearea.github.io)를 넣습니다.
  GOOGLE_CLIENT_ID: "299580297328-r37l3jnpbve6lj4nnvbgdt20h42vsi7k.apps.googleusercontent.com",

  // Render 웹 서비스 주소 (끝에 / 없이)
  RELAY_BASE_URL: "https://ai-office-relay-r4t6.onrender.com",

  // 로컬에서 화면만 확인할 때만 true 로 바꿉니다.
  // GitHub Pages 배포 시에는 반드시 false 로 두세요.
  DEV_PREVIEW: false,
};
