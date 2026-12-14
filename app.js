/* AI 비서실 대시보드
 * - Google 로그인 게이트 (GIS), 세션은 sessionStorage 에만
 * - 탭 1 비서실 지시: 대상 선택(피클·뮤즈·클로드·챗GPT·제미나이·전체) → 1회 질문, 25초 폴링
 * - 탭 2 에이전트 채팅방: 28초 피드 동기화, 5인 말풍선, 자동 회의(참여자 선택)
 * - 모든 실패 응답 401 은 즉시 로그아웃 화면으로
 */
(() => {
  "use strict";

  const cfg = Object.assign(
    { GOOGLE_CLIENT_ID: "", RELAY_BASE_URL: "", DEV_PREVIEW: false },
    window.AI_OFFICE_CONFIG || {}
  );

  const STORAGE = {
    session: "ai-office.session",
    mode: "ai-office.chat.mode",
    turns: "ai-office.chat.turns",
    target: "ai-office.chat.target",
    members: "ai-office.chat.members",
    officeTarget: "ai-office.office.target",
    cleared: "ai-office.chat.clearedBefore",
    acked: "ai-office.chat.acked",
  };

  const POLL_OFFICE_MS = 25000;
  const POLL_CHAT_MS = 28000;
  const AGENT_POLL_MS = 60000;
  const TURN_MINUTES = { 4: 10, 6: 15, 8: 20 };
  const MEETING_TURNS = [4, 6, 8];

  const MEMBERS = {
    pickle: { key: "pickle", name: "피클AI", short: "피클", emoji: "🥒" },
    muse: { key: "muse", name: "메타 뮤즈", short: "뮤즈", emoji: "🎭" },
    claude: { key: "claude", name: "클로드", short: "클로드", emoji: "📘" },
    chatgpt: { key: "chatgpt", name: "챗GPT", short: "챗GPT", emoji: "🟢" },
    gemini: { key: "gemini", name: "제미나이", short: "제미나이", emoji: "♊" },
  };
  const MEMBER_ORDER = ["pickle", "muse", "claude", "chatgpt", "gemini"];
  const TARGETS = ["muse", "pickle", "claude", "chatgpt", "gemini", "all"];
  const DEFAULT_PARTICIPANTS = ["muse", "pickle"];

  const PLACEHOLDER = {
    muse: "메타 뮤즈에게 물어보기 (예: 이번 주 블로그 글감 5개만 뽑아 줘)",
    pickle: "피클AI에게 물어보기 (예: 내일 오전 일정 비워 줘)",
    claude: "클로드에게 물어보기 (예: 이 기획안의 허점을 짚어 줘)",
    chatgpt: "챗GPT에게 물어보기 (예: 이번 주 할 일을 우선순위로 정리해 줘)",
    gemini: "제미나이에게 물어보기 (예: 이 기획의 데이터 근거와 반례를 찾아 줘)",
    all: "다섯 명에게 한 번에 물어보기 (예: 이번 주 우선순위 정리해 줘)",
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  class ApiError extends Error {
    constructor(message, status = 0, payload = null) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.payload = payload;
    }
  }

  function readJson(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function normalizeTarget(value) {
    return TARGETS.includes(value) ? value : null;
  }

  function readParticipants() {
    const saved = readJson(sessionStorage.getItem(STORAGE.members), null);
    if (!Array.isArray(saved)) return [...DEFAULT_PARTICIPANTS];
    const clean = MEMBER_ORDER.filter((key) => saved.includes(key));
    return clean.length >= 2 ? clean : [...DEFAULT_PARTICIPANTS];
  }

  const storedTurns = Number(sessionStorage.getItem(STORAGE.turns));

  const state = {
    session: null,
    preview: false,
    tab: "office",
    officeTarget: normalizeTarget(sessionStorage.getItem(STORAGE.officeTarget)) || "muse",
    chatTarget: normalizeTarget(sessionStorage.getItem(STORAGE.target)) || "muse",
    participants: readParticipants(),
    agents: {},
    agentsAt: 0,
    mode: sessionStorage.getItem(STORAGE.mode) === "meeting" ? "meeting" : "single",
    turns: MEETING_TURNS.includes(storedTurns) ? storedTurns : 4,
    officeItems: [],
    feed: [],
    clearedBefore: localStorage.getItem(STORAGE.cleared) || null,
    acked: new Set(readJson(sessionStorage.getItem(STORAGE.acked), [])),
    timers: { office: null, chat: null },
    lastChecked: { office: null, chat: null },
    chatStuck: true,
    sending: false,
  };

  let MOCK = null;

  // ------------------------------------------------------------------
  // 작은 DOM 헬퍼
  // ------------------------------------------------------------------
  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function formatTime(iso) {
    if (!iso) return "";
    const date = iso instanceof Date ? iso : new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
  }

  function speakerOf(source) {
    if (source === "pickle") return MEMBERS.pickle;
    if (source === "claude") return MEMBERS.claude;
    if (source === "chatgpt") return MEMBERS.chatgpt;
    if (source === "gemini") return MEMBERS.gemini;
    return MEMBERS.muse;
  }

  function isMeeting(item) {
    return Boolean(item.meeting_id);
  }

  function isBroadcast(item) {
    return item.kind === "broadcast" || Boolean(item.broadcast_id);
  }

  function stripMeetingHeader(text) {
    return String(text || "").replace(/^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*/, "").trim();
  }

  function meetingTopic(item) {
    const body = stripMeetingHeader(item.message);
    const firstLine = body.split("\n")[0].trim();
    return firstLine || item.topic || "(주제 없음)";
  }

  function turnBadge(item) {
    if (isMeeting(item)) return `회의 ${item.turn_index || 1}/${item.max_turns || 1}`;
    if (isBroadcast(item)) return `전체 ${item.turn_index || 1}/${item.max_turns || 1}`;
    return null;
  }

  // ------------------------------------------------------------------
  // 토스트 / 게이트
  // ------------------------------------------------------------------
  let toastTimer = null;

  function toast(message) {
    const node = $("#toast");
    node.textContent = message;
    node.hidden = false;
    requestAnimationFrame(() => node.classList.add("is-show"));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      node.classList.remove("is-show");
      toastTimer = setTimeout(() => { node.hidden = true; }, 220);
    }, 3200);
  }

  function setGateStatus(message) {
    $("#gate-status").textContent = message || "";
  }

  function showGate(message = "") {
    stopPolling();
    $("#app").hidden = true;
    $("#login-gate").hidden = false;
    setGateStatus(message);
    $("#preview-btn").hidden = !cfg.DEV_PREVIEW;
  }

  function clearSession() {
    state.session = null;
    sessionStorage.removeItem(STORAGE.session);
  }

  function logout(message = "") {
    clearSession();
    state.preview = false;
    state.feed = [];
    state.officeItems = [];
    $("#chat-messages").replaceChildren();
    $("#office-list").replaceChildren();
    showGate(message);
    initGoogle();
  }

  function loadSession() {
    const saved = readJson(sessionStorage.getItem(STORAGE.session), null);
    if (!saved || !saved.token) return null;
    if (saved.expires_at && saved.expires_at < Date.now()) return null;
    return saved;
  }

  // ------------------------------------------------------------------
  // API
  // ------------------------------------------------------------------
  function relayUrl(path) {
    const base = String(cfg.RELAY_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!base || base.includes("YOUR-SERVICE")) {
      throw new ApiError("config.js 의 RELAY_BASE_URL 에 Render 주소를 넣어 주세요.");
    }
    return base + path;
  }

  async function parseJson(response) {
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  async function api(path, { method = "GET", body } = {}) {
    if (state.preview) return mockApi(path, { method, body });

    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (state.session?.token) headers.Authorization = `Bearer ${state.session.token}`;

    const response = await fetch(relayUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (response.status === 401) {
      logout("세션이 만료됐어요. 다시 로그인해 주세요.");
      throw new ApiError("세션 만료", 401);
    }

    const data = await parseJson(response);

    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After") || "60";
      throw new ApiError(`요청이 잠시 제한됐어요. ${retryAfter}초 뒤에 다시 시도합니다.`, 429);
    }
    if (!response.ok) {
      throw new ApiError(data.error || `요청에 실패했어요 (${response.status})`, response.status);
    }
    return data;
  }

  // ------------------------------------------------------------------
  // Google 로그인
  // ------------------------------------------------------------------
  let gsiLoading = false;

  function initGoogle() {
    const slot = $("#gsi-button");
    if (!slot) return;
    slot.replaceChildren();
    slot.classList.remove("is-unconfigured");

    const clientId = String(cfg.GOOGLE_CLIENT_ID || "").trim();
    const base = String(cfg.RELAY_BASE_URL || "").trim();
    if (!clientId || clientId.startsWith("PASTE") || !base || base.includes("YOUR-SERVICE")) {
      slot.classList.add("is-unconfigured");
      $("#preview-btn").hidden = !cfg.DEV_PREVIEW;
      setGateStatus("config.js 에 GOOGLE_CLIENT_ID 와 RELAY_BASE_URL 을 먼저 채워 주세요.");
      return;
    }
    slot.classList.remove("is-unconfigured");

    if (window.google?.accounts?.id) {
      renderGoogleButton();
      return;
    }
    if (gsiLoading) return;

    gsiLoading = true;
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = () => {
      gsiLoading = false;
      renderGoogleButton();
    };
    script.onerror = () => {
      gsiLoading = false;
      setGateStatus("Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.");
    };
    document.head.appendChild(script);
  }

  function renderGoogleButton() {
    if (!window.google?.accounts?.id) return;
    const slot = $("#gsi-button");
    slot.replaceChildren();
    window.google.accounts.id.initialize({
      client_id: String(cfg.GOOGLE_CLIENT_ID).trim(),
      callback: handleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: "popup",
    });
    window.google.accounts.id.renderButton(slot, {
      type: "standard",
      theme: "outline",
      size: "large",
      text: "signin_with",
      shape: "pill",
      logo_alignment: "left",
      width: 300,
      locale: "ko",
    });
  }

  async function handleCredential(response) {
    if (!response?.credential) return;
    setGateStatus("계정을 확인하는 중…");
    try {
      const result = await fetch(relayUrl("/api/auth/google"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id_token: response.credential }),
      });
      const data = await parseJson(result);
      if (result.status === 429) {
        setGateStatus(`요청이 잠시 제한됐어요. ${result.headers.get("Retry-After") || 60}초 뒤에 다시 시도해 주세요.`);
        return;
      }
      if (!result.ok) {
        setGateStatus(data.error || "로그인하지 못했어요. 허용된 계정인지 확인해 주세요.");
        return;
      }
      state.session = {
        token: data.session_token,
        email: data.email,
        expires_at: Date.now() + (data.expires_in || 86400) * 1000,
      };
      sessionStorage.setItem(STORAGE.session, JSON.stringify(state.session));
      setGateStatus("");
      enterApp();
    } catch {
      setGateStatus("릴레이에 연결하지 못했어요. Render 주소와 네트워크를 확인해 주세요.");
    }
  }

  function startPreview() {
    state.preview = true;
    state.session = { token: "preview", email: "preview@local" };
    if (!MOCK) MOCK = mockFeedData();
    enterApp();
  }

  // ------------------------------------------------------------------
  // 화면 전환
  // ------------------------------------------------------------------
  function enterApp() {
    $("#login-gate").hidden = true;
    $("#app").hidden = false;
    $("#user-email").textContent = state.preview ? "미리보기 모드" : (state.session?.email || "");
    applyTargetUI();
    applyModeUI();
    renderAgentBar();
    loadAgents();
    setTab("office");
  }

  function setTab(tab) {
    state.tab = tab === "chat" ? "chat" : "office";
    $$(".tab").forEach((button) => {
      const active = button.dataset.tab === state.tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", String(active));
    });
    $("#pane-office").hidden = state.tab !== "office";
    $("#pane-chat").hidden = state.tab !== "chat";

    if (state.tab === "office") refreshOffice();
    else refreshChat();
    restartPolling();
  }

  function stopPolling() {
    clearInterval(state.timers.office);
    clearInterval(state.timers.chat);
    state.timers.office = null;
    state.timers.chat = null;
  }

  function restartPolling() {
    stopPolling();
    if (state.tab === "office") {
      state.timers.office = setInterval(() => {
        if (!document.hidden) refreshOffice();
      }, POLL_OFFICE_MS);
    } else {
      state.timers.chat = setInterval(() => {
        if (!document.hidden) refreshChat();
      }, POLL_CHAT_MS);
    }
  }

  // ------------------------------------------------------------------
  // 참여 AI 상태 (피클 · 뮤즈 · 클로드 · 챗GPT · 제미나이)
  // ------------------------------------------------------------------
  function renderAgentBar() {
    const bar = $("#agent-bar");
    if (!bar) return;
    bar.replaceChildren();
    MEMBER_ORDER.forEach((key) => {
      const member = MEMBERS[key];
      const info = state.agents[key];
      const connected = info ? info.connected !== false : (key === "pickle" || key === "muse");
      const chip = h("span", "agent-pill");
      chip.dataset.state = connected ? "on" : "off";
      chip.dataset.member = key;
      chip.setAttribute("role", "listitem");
      chip.appendChild(h("i", "dot"));
      chip.appendChild(h("b", null, member.short));
      if (!connected) chip.appendChild(h("em", null, "키 필요"));
      if (info) {
        chip.title = info.kind === "builtin"
          ? `${info.provider || ""} · ${info.model || ""}${connected ? "" : ` · ${info.env_key || "API 키"} 필요`}`
          : `대기 중 ${info.pending || 0}건`;
      }
      bar.appendChild(chip);
    });
    markTargetAvailability();
  }

  function markTargetAvailability() {
    $$("[data-target], [data-member]").forEach((button) => {
      // 상태 바 알약은 스스로 "키 필요"를 표시합니다(중복 방지).
      if (button.classList.contains("agent-pill")) return;
      const key = button.dataset.target === "all" ? null : (button.dataset.target || button.dataset.member);
      if (!key || !MEMBERS[key]) return;
      const info = state.agents[key];
      const off = info ? info.connected === false : false;
      button.dataset.off = off ? "true" : "false";
      button.title = off ? `${MEMBERS[key].name} · ${info?.env_key || "API 키"} 필요` : "";
      const mark = button.querySelector(".need-key");
      if (off && !mark) {
        button.appendChild(h("span", "need-key", "키 필요"));
      } else if (!off && mark) {
        mark.remove();
      }
    });
  }

  function applyAgentStatus(body) {
    const next = {};
    (body?.agents || []).forEach((agent) => {
      if (agent && agent.key) next[agent.key] = agent;
    });
    state.agents = next;
    state.agentsAt = Date.now();
    renderAgentBar();
    applyParticipantUI();
  }

  async function loadAgents() {
    try {
      const data = await api("/api/agents/status");
      applyAgentStatus(data);
    } catch (error) {
      if (error.status === 401) return;
    }
  }

  function maybeLoadAgents() {
    if (Date.now() - state.agentsAt < AGENT_POLL_MS) return;
    loadAgents();
  }

  // ------------------------------------------------------------------
  // 탭 1 : 비서실 지시
  // ------------------------------------------------------------------
  async function refreshOffice({ silent = true } = {}) {
    maybeLoadAgents();
    try {
      const data = await api("/api/agent-chat/feed?limit=20");
      state.officeItems = Array.isArray(data.items) ? data.items : [];
      state.lastChecked.office = new Date();
      renderOffice();
      $("#office-updated").textContent = `마지막 확인 ${formatTime(state.lastChecked.office)}`;
      ackVisible(state.officeItems);
    } catch (error) {
      if (error.status === 401) return;
      if (!silent) toast(error.message);
    }
  }

  async function ackVisible(items) {
    const targets = items.filter((item) => !item.acked && !state.acked.has(item.id));
    if (!targets.length) return;
    targets.forEach((item) => state.acked.add(item.id));
    sessionStorage.setItem(STORAGE.acked, JSON.stringify([...state.acked].slice(-300)));
    try {
      await api("/api/muse-chat/ack", {
        method: "POST",
        body: { ids: targets.map((item) => item.id) },
      });
    } catch {
      /* ack 실패는 화면 표시를 막지 않습니다. */
    }
  }

  function applyTargetUI() {
    $$("#office-targets .target-pill").forEach((button) => {
      const active = button.dataset.target === state.officeTarget;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    });
    $$("#chat-targets .target-pill").forEach((button) => {
      const active = button.dataset.target === state.chatTarget;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    });
    $("#office-input").placeholder = PLACEHOLDER[state.officeTarget] || PLACEHOLDER.muse;
    markTargetAvailability();
  }

  function memberAvailable(key) {
    const info = state.agents[key];
    if (!info) return true; // 상태를 아직 못 받았으면 막지 않고 서버 판단에 맡깁니다.
    return info.connected !== false;
  }

  function targetLabel(target) {
    if (target === "all") return "다섯 명";
    return (MEMBERS[target] || MEMBERS.muse).name;
  }

  async function sendOffice() {
    const input = $("#office-input");
    const text = input.value.trim();
    if (!text) {
      input.focus();
      return;
    }
    if (state.officeTarget !== "all" && !memberAvailable(state.officeTarget)) {
      toast(`${targetLabel(state.officeTarget)}의 API 키가 없어요. Render 환경변수를 넣어 주세요.`);
      return;
    }
    const button = $("#office-send");
    button.disabled = true;
    try {
      const data = await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: text, to: state.officeTarget, meeting_turns: 1 },
      });
      input.value = "";
      const added = Array.isArray(data?.items) ? data.items : (data?.item ? [data.item] : []);
      added.forEach((item) => state.officeItems.push(item));
      renderOffice();
      const skipped = Array.isArray(data?.skipped) ? data.skipped : [];
      if (skipped.length) {
        toast(`${skipped.map((s) => s.name).join("·")}는 API 키가 없어 건너뛰었어요`);
      } else {
        toast(`${targetLabel(state.officeTarget)}에게 지시를 보냈어요`);
      }
      // 클로드·챗GPT·제미나이는 서버가 몇 초 안에 답합니다. 다음 폴링(25초)까지 기다리지 않게 한 번 더 확인합니다.
      setTimeout(() => refreshOffice(), 1200);
      setTimeout(() => refreshOffice(), 4500);
      setTimeout(() => refreshOffice(), 9000);
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  }

  function renderOffice() {
    const list = $("#office-list");
    list.replaceChildren();
    if (!state.officeItems.length) {
      list.appendChild(h("div", "office-empty", "아직 지시가 없어요. 위에서 첫 지시를 보내 보세요."));
      return;
    }
    const items = [...state.officeItems].sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || ""))
    );
    items.forEach((item) => list.appendChild(officeCard(item)));
  }

  function officeCard(item) {
    const speaker = speakerOf(item.source);
    const card = h("article", "office-item");

    const head = h("div", "item-head");
    head.appendChild(h("span", `target-chip ${speaker.key}`, `${speaker.emoji} ${speaker.name}`));
    if (isMeeting(item)) {
      head.appendChild(h("span", "meeting-chip", `🤝 ${turnBadge(item)}`));
    } else if (isBroadcast(item)) {
      head.appendChild(h("span", "meeting-chip", `👥 ${turnBadge(item)}`));
    }
    head.appendChild(
      h("span", `status-chip ${item.status === "done" ? "done" : "pending"}`,
        item.status === "done" ? "답변 완료" : "답변 대기")
    );
    head.appendChild(h("span", "item-time", formatTime(item.created_at)));
    card.appendChild(head);

    const question = isMeeting(item) ? meetingTopic(item) : String(item.message || "");
    card.appendChild(h("p", "office-q", question));

    if (item.status === "done" && item.reply) {
      const isError = item.reply_kind === "error";
      const answer = h("div", `office-a ${speaker.key}${isError ? " is-error" : ""}`, item.reply);
      card.appendChild(answer);
    } else {
      const waiting = h("div", "office-waiting");
      waiting.appendChild(h("span", "dot-pulse"));
      waiting.appendChild(h("span", null, "답변을 기다리는 중이에요"));
      card.appendChild(waiting);
    }
    return card;
  }

  // ------------------------------------------------------------------
  // 탭 2 : 에이전트 채팅방
  // ------------------------------------------------------------------
  async function refreshChat({ silent = true } = {}) {
    maybeLoadAgents();
    try {
      const data = await api("/api/agent-chat/feed?limit=60");
      state.feed = Array.isArray(data.items) ? data.items : [];
      state.lastChecked.chat = new Date();
      renderChat();
    } catch (error) {
      if (error.status === 401) return;
      if (!silent) toast(error.message);
      updateChatStatus(state.feed.filter((item) => item.status === "pending"));
    }
  }

  function visibleFeed() {
    const clearedAt = state.clearedBefore ? Date.parse(state.clearedBefore) : NaN;
    const items = [...state.feed].sort((a, b) =>
      String(a.created_at || "").localeCompare(String(b.created_at || "")) ||
      (a.turn_index || 0) - (b.turn_index || 0)
    );
    if (!Number.isFinite(clearedAt)) return items;
    return items.filter((item) => {
      const createdAt = Date.parse(item.created_at || "");
      return !Number.isFinite(createdAt) || createdAt >= clearedAt;
    });
  }

  function renderChat() {
    const container = $("#chat-messages");
    container.replaceChildren();
    const items = visibleFeed();
    $("#chat-empty").hidden = items.length > 0;

    const seenBroadcast = new Set();

    items.forEach((item) => {
      const meeting = isMeeting(item);
      const broadcast = isBroadcast(item);
      const turn = item.turn_index || 0;
      const max = item.max_turns || 0;
      const speaker = speakerOf(item.source);
      const badge = turnBadge(item);
      const failed = item.reply_kind === "error";

      if ((meeting && turn >= 2) || (broadcast && seenBroadcast.has(item.broadcast_id))) {
        // 2턴 이후 중계문·브로드캐스트의 두 번째부터는 가운데 한 줄 배지로 접습니다.
        const relay = h("div", "relay");
        const mark = broadcast ? "👥 전체" : "🤝 회의";
        relay.appendChild(
          h("span", null, failed
            ? `${mark} ${turn}/${max} · ${speaker.name} 연결 실패`
            : item.status === "done"
              ? `${mark} ${turn}/${max} · ${speaker.name} 답변 도착`
              : `${mark} ${turn}/${max} · ${speaker.name}에게 전달 중`)
        );
        relay.dataset.state = item.status;
        container.appendChild(relay);
      } else if (broadcast) {
        seenBroadcast.add(item.broadcast_id);
        container.appendChild(userMessage(String(item.message || ""), item.created_at, badge));
      } else {
        const text = meeting ? meetingTopic(item) : String(item.message || "");
        container.appendChild(userMessage(text, item.created_at, badge));
      }

      if (item.status === "done" && item.reply) {
        container.appendChild(aiMessage(item.source, item.reply, item.replied_at, badge, failed));
      } else {
        container.appendChild(typingMessage(item.source, badge));
      }
    });

    updateChatStatus(items.filter((item) => item.status === "pending"));
    updateClearButtons();
    if (state.chatStuck) scrollChatToBottom(true);
  }

  function userMessage(text, createdAt, badge) {
    const row = h("div", "msg me");
    const stack = h("div", "stack");
    const bubble = h("div", "bubble");
    const meta = h("div", "meta");
    if (badge) meta.appendChild(h("span", "badge", badge));
    bubble.appendChild(meta);
    bubble.appendChild(h("p", null, text));
    bubble.appendChild(h("time", null, formatTime(createdAt)));
    stack.appendChild(bubble);
    row.appendChild(stack);
    return row;
  }

  function aiMessage(source, reply, repliedAt, badge, failed = false) {
    const speaker = speakerOf(source);
    const row = h("div", `msg ai ${speaker.key}${failed ? " is-notice" : ""}`);
    const avatar = h("div", "avatar", speaker.emoji);
    avatar.setAttribute("aria-hidden", "true");

    const stack = h("div", "stack");
    const name = h("div", "name");
    name.appendChild(h("span", null, speaker.name));
    if (badge) name.appendChild(h("span", "badge", badge));
    if (failed) name.appendChild(h("span", "badge warn", "안내"));

    const bubble = h("div", "bubble");
    bubble.appendChild(h("p", null, reply));
    bubble.appendChild(h("time", null, formatTime(repliedAt)));

    stack.appendChild(name);
    stack.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(stack);
    return row;
  }

  function typingMessage(source, badge) {
    const speaker = speakerOf(source);
    const row = h("div", `msg ai ${speaker.key} typing`);
    const avatar = h("div", "avatar", speaker.emoji);
    avatar.setAttribute("aria-hidden", "true");

    const stack = h("div", "stack");
    const name = h("div", "name");
    name.appendChild(h("span", null, speaker.name));
    if (badge) name.appendChild(h("span", "badge", badge));

    const bubble = h("div", "bubble");
    const dots = h("span", "dots");
    dots.appendChild(h("i"));
    dots.appendChild(h("i"));
    dots.appendChild(h("i"));
    bubble.appendChild(dots);
    bubble.appendChild(h("span", "wait-text", "답변 작성 중"));

    stack.appendChild(name);
    stack.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(stack);
    return row;
  }

  function updateChatStatus(pending) {
    const node = $("#chat-status");
    if (pending.length) {
      const item = pending[0];
      const speaker = speakerOf(item.source);
      const where = isMeeting(item) ? ` · 회의 ${item.turn_index}/${item.max_turns}` : "";
      node.textContent = `⏳ 다음 답변을 기다려요 · ${speaker.name}${where}`;
      node.classList.add("is-waiting");
      return;
    }
    node.classList.remove("is-waiting");
    const stamp = state.lastChecked.chat ? formatTime(state.lastChecked.chat) : "";
    node.textContent = stamp
      ? `28초마다 새 대화를 확인해요 · 마지막 확인 ${stamp}`
      : "28초마다 새 대화를 확인해요";
  }

  function nearBottom() {
    const scroller = $("#chat-scroll");
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  }

  function scrollChatToBottom(force = false) {
    const scroller = $("#chat-scroll");
    if (force || state.chatStuck) scroller.scrollTop = scroller.scrollHeight;
  }

  function updateClearButtons() {
    const cleared = Boolean(state.clearedBefore);
    $("#undo-clear-btn").hidden = !cleared;
    $("#clear-btn").hidden = cleared && visibleFeed().length === 0;
  }

  function clearChatView() {
    if (!state.feed.length) {
      toast("정리할 대화가 없어요");
      return;
    }
    state.clearedBefore = new Date().toISOString();
    localStorage.setItem(STORAGE.cleared, state.clearedBefore);
    state.chatStuck = true;
    renderChat();
    toast("이 화면에서만 정리했어요. 되돌릴 수 있어요.");
  }

  function undoClear() {
    state.clearedBefore = null;
    localStorage.removeItem(STORAGE.cleared);
    state.chatStuck = true;
    renderChat();
    scrollChatToBottom(true);
    toast("정리한 대화를 되돌렸어요");
  }

  function applyModeUI() {
    const meeting = state.mode === "meeting";
    $$("#chat-mode .seg").forEach((button) => {
      const active = button.dataset.mode === state.mode;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    });
    $$("#turn-pills .pill").forEach((button) => {
      const active = Number(button.dataset.turns) === state.turns;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    });
    $("#turns-row").hidden = !meeting;
    $("#chat-members-row").hidden = !meeting;
    $("#chat-target-row").hidden = meeting;
    applyParticipantUI();

    const minutes = TURN_MINUTES[state.turns] || 10;
    $("#turns-note").textContent = `약 ${minutes}분`;
    // 390px에서도 한 줄로 들어가는 길이로 유지합니다.
    $("#chat-input").placeholder = meeting
      ? `회의 주제를 적어 주세요 · ${state.turns}턴`
      : PLACEHOLDER[state.chatTarget] || PLACEHOLDER.muse;
    if (!$("#pane-chat").hidden) scrollChatToBottom(true);
  }

  function applyParticipantUI() {
    $$("#chat-members .member-pill").forEach((button) => {
      const active = state.participants.includes(button.dataset.member);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    markTargetAvailability();
  }

  function toggleParticipant(key) {
    if (!MEMBERS[key]) return;
    const on = state.participants.includes(key);
    if (on) {
      if (state.participants.length <= 2) {
        toast("회의는 두 명 이상이어야 해요");
        return;
      }
      state.participants = state.participants.filter((entry) => entry !== key);
    } else {
      if (!memberAvailable(key)) {
        toast(`${MEMBERS[key].name}의 API 키가 아직 없어요`);
        return;
      }
      state.participants = MEMBER_ORDER.filter(
        (entry) => state.participants.includes(entry) || entry === key
      );
    }
    sessionStorage.setItem(STORAGE.members, JSON.stringify(state.participants));
    applyParticipantUI();
  }

  async function sendChat(event) {
    event?.preventDefault();
    const input = $("#chat-input");
    const text = input.value.trim();
    if (!text || state.sending) return;

    const meeting = state.mode === "meeting";
    if (!meeting && state.chatTarget !== "all" && !memberAvailable(state.chatTarget)) {
      toast(`${targetLabel(state.chatTarget)}의 API 키가 없어요. Render 환경변수를 넣어 주세요.`);
      return;
    }

    state.sending = true;
    const payload = meeting
      ? { message: text, meeting_turns: state.turns, to: "auto", participants: [...state.participants] }
      : { message: text, meeting_turns: 1, to: state.chatTarget };

    try {
      const data = await api("/api/muse-chat/send", { method: "POST", body: payload });
      input.value = "";
      autoGrow(input);
      if (Array.isArray(data?.items)) data.items.forEach(mergeItem);
      else if (data?.item) mergeItem(data.item);
      state.chatStuck = true;
      renderChat();
      scrollChatToBottom(true);
      const skipped = Array.isArray(data?.skipped) ? data.skipped : [];
      if (skipped.length) {
        toast(`${skipped.map((s) => s.name).join("·")}는 API 키가 없어 빠졌어요`);
      } else if (meeting) {
        toast(`🤝 ${state.turns}턴 회의를 시작했어요 · 약 ${TURN_MINUTES[state.turns]}분`);
      } else if (state.chatTarget === "all") {
        toast("다섯 명에게 한 번에 물어봤어요");
      } else {
        toast(`${targetLabel(state.chatTarget)}에게 질문을 보냈어요`);
      }
      setTimeout(() => refreshChat(), 1200);
      setTimeout(() => refreshChat(), 4500);
      setTimeout(() => refreshChat(), 9000);
    } catch (error) {
      toast(error.message);
    } finally {
      state.sending = false;
    }
  }

  function mergeItem(item) {
    const index = state.feed.findIndex((entry) => entry.id === item.id);
    if (index >= 0) state.feed[index] = item;
    else state.feed.push(item);
  }

  function autoGrow(element) {
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 132)}px`;
  }

  function bindEnterToSend(element, action) {
    element.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        action();
      }
    });
  }

  // ------------------------------------------------------------------
  // 이벤트
  // ------------------------------------------------------------------
  function bindEvents() {
    $$(".tab").forEach((button) => {
      button.addEventListener("click", () => setTab(button.dataset.tab));
    });

    $("#logout-btn").addEventListener("click", () => logout("로그아웃했어요."));
    $("#preview-btn").addEventListener("click", startPreview);

    $$("#office-targets .target-pill").forEach((button) => {
      button.addEventListener("click", () => {
        const value = normalizeTarget(button.dataset.target);
        if (!value) return;
        state.officeTarget = value;
        sessionStorage.setItem(STORAGE.officeTarget, value);
        applyTargetUI();
        $("#office-input").focus();
      });
    });
    $("#office-form").addEventListener("submit", (event) => {
      event.preventDefault();
      sendOffice();
    });
    bindEnterToSend($("#office-input"), sendOffice);

    $$("#chat-targets .target-pill").forEach((button) => {
      button.addEventListener("click", () => {
        const value = normalizeTarget(button.dataset.target);
        if (!value) return;
        state.chatTarget = value;
        sessionStorage.setItem(STORAGE.target, value);
        applyModeUI();
        $("#chat-input").focus();
      });
    });
    $$("#chat-members .member-pill").forEach((button) => {
      button.addEventListener("click", () => toggleParticipant(button.dataset.member));
    });

    $$("#chat-mode .seg").forEach((button) => {
      button.addEventListener("click", () => {
        state.mode = button.dataset.mode === "meeting" ? "meeting" : "single";
        sessionStorage.setItem(STORAGE.mode, state.mode);
        applyModeUI();
      });
    });
    $$("#turn-pills .pill").forEach((button) => {
      button.addEventListener("click", () => {
        const turns = Number(button.dataset.turns);
        if (!MEETING_TURNS.includes(turns)) return;
        state.turns = turns;
        sessionStorage.setItem(STORAGE.turns, String(turns));
        applyModeUI();
      });
    });

    $("#chat-form").addEventListener("submit", sendChat);
    bindEnterToSend($("#chat-input"), () => sendChat());
    $("#chat-input").addEventListener("input", (event) => autoGrow(event.target));

    $("#chat-scroll").addEventListener("scroll", () => {
      state.chatStuck = nearBottom();
    });

    $("#clear-btn").addEventListener("click", clearChatView);
    $("#undo-clear-btn").addEventListener("click", undoClear);

    document.addEventListener("visibilitychange", () => {
      if (document.hidden || $("#app").hidden) return;
      if (state.tab === "office") refreshOffice();
      else refreshChat();
    });

    window.addEventListener("online", () => {
      if ($("#app").hidden) return;
      toast("다시 연결됐어요");
      if (state.tab === "office") refreshOffice();
      else refreshChat();
    });
  }

  // ------------------------------------------------------------------
  // 미리보기용 목 데이터 (config.DEV_PREVIEW === true 일 때만)
  // ------------------------------------------------------------------
  function mockFeedData() {
    const base = Date.now() - 12 * 60 * 1000;
    const at = (seconds) => new Date(base + seconds * 1000).toISOString();
    const meeting = {
      meeting_id: "mock-meeting-1",
      topic: "12월 블로그 시리즈 기획",
    };
    return [
      {
        id: "mock-1", message: `[자동 회의 1/4] ${meeting.topic}`, source: "agent-room",
        status: "done",
        reply: "12월은 IT·AI 실무 팁 4편과 연말 결산형 2편을 섞는 구성을 제안해요. 검색 수요가 큰 'AI 툴 비교'를 1편에 두고, 나머지는 짧은 사용 후기로 채우면 좋겠습니다. 발행은 화·금 오전 10시로 고정하고, 첫 글은 12월 15일에 내보내는 안이에요.",
        created_at: at(0), replied_at: at(48), acked: true,
        meeting_id: meeting.meeting_id, topic: meeting.topic, turn_index: 1, max_turns: 4, turns_left: 3,
      },
      {
        id: "mock-2", message: `[자동 회의 2/4] ${meeting.topic}`, source: "pickle",
        status: "done",
        reply: "8편은 연말 일정에 부담이 크니 6편으로 줄이는 게 실행 가능해 보여요. 예약 발행을 쓰면 오전 10시 고정은 지킬 수 있고, 이미지 3장과 목차만 미리 만들어 두면 편집 시간이 30분 안쪽으로 줄어요. 첫 글은 12월 15일, 나머지는 화·금에 배치하겠습니다.",
        created_at: at(96), replied_at: at(150), acked: true,
        meeting_id: meeting.meeting_id, topic: meeting.topic, turn_index: 2, max_turns: 4, turns_left: 2,
      },
      {
        id: "mock-3", message: `[자동 회의 3/4] ${meeting.topic}`, source: "agent-room",
        status: "done",
        reply: "제목은 'AI 툴 비교' 같은 검색 키워드를 앞에 두고 뒤에 '솔직 후기'를 붙이는 형식으로 다듬을게요. 도입부 첫 문장에 결론을 먼저 쓰면 체류 시간이 올라가요. 6편 각각의 소제목 초안은 다음 턴에 정리해 둘게요.",
        created_at: at(204), replied_at: at(258), acked: true,
        meeting_id: meeting.meeting_id, topic: meeting.topic, turn_index: 3, max_turns: 4, turns_left: 1,
      },
      {
        id: "mock-4", message: `[자동 회의 4/4] ${meeting.topic}`, source: "pickle",
        status: "done",
        reply: "확정안으로 정리했어요. 6편, 화·금 오전 10시 예약 발행, 첫 글 12월 15일, 이미지·목차는 전날까지 준비. 제가 캘린더에 초안 마감을 걸어 두고 발행 전날 체크 알림을 보내겠습니다.",
        created_at: at(312), replied_at: at(368), acked: true,
        meeting_id: meeting.meeting_id, topic: meeting.topic, turn_index: 4, max_turns: 4, turns_left: 0,
      },
      {
        id: "mock-5", message: "이 기획의 데이터 근거와 반례를 찾아 줘", source: "gemini",
        status: "done",
        reply: "검색량 기준으로는 'AI 툴 비교'가 월 2만 건 안팍으로 가장 크고, 'AI 글쓰기'가 뒤를 잇습니다. 반례로는 연말에 IT 글의 체류 시간이 20%쯤 떨어지는 해가 있었으니, 결산형 글은 1편만 넣고 나머지는 실사용 화면을 넣어 신뢰를 올리는 쪽이 안전합니다.",
        created_at: at(400), replied_at: at(432), acked: true,
        meeting_id: null, topic: "이 기획의 데이터 근거와 반례를 찾아 줘",
        turn_index: null, max_turns: null, turns_left: null,
      },
      {
        id: "mock-6", message: "이번 주 금요일 오후에 비는 시간 알려 줘", source: "web",
        status: "pending", reply: null,
        created_at: at(430), replied_at: null, acked: false,
        meeting_id: null, topic: "이번 주 금요일 오후에 비는 시간 알려 줘",
        turn_index: null, max_turns: null, turns_left: null,
      },
    ];
  }

  function mockApi(path, { body } = {}) {
    if (!MOCK) MOCK = mockFeedData();
    if (path.startsWith("/api/agent-chat/feed")) {
      return { ok: true, count: MOCK.length, items: MOCK.map((item) => ({ ...item })) };
    }
    if (path.startsWith("/api/agents/status")) {
      return {
        ok: true,
        agents: [
          { key: "pickle", name: "피클AI", kind: "client", connected: true, pending: 0 },
          { key: "muse", name: "메타 뮤즈", kind: "client", connected: true, pending: 0 },
          { key: "claude", name: "클로드", kind: "builtin", connected: false, reason: "missing_api_key", env_key: "ANTHROPIC_API_KEY", model: "claude-haiku-5-5", provider: "anthropic", pending: 0 },
          { key: "chatgpt", name: "챗GPT", kind: "builtin", connected: true, model: "gpt-6-luna", provider: "openai", env_key: "OPENAI_API_KEY", pending: 0 },
          { key: "gemini", name: "제미나이", kind: "builtin", connected: true, model: "gemini-3.5-flash-lite", provider: "google", env_key: "GEMINI_API_KEY", pending: 0 },
        ],
      };
    }
    if (path.startsWith("/api/muse-chat/send")) {
      const meeting = Number(body?.meeting_turns || 1) >= 2;
      const message = String(body?.message || "");
      const target = body?.to || "muse";
      const sourceOf = { pickle: "pickle", claude: "claude", chatgpt: "chatgpt", gemini: "gemini", muse: "web", all: "web" }[target] || "web";
      const make = (source, index, total) => ({
        id: `mock-${Date.now()}-${index}`,
        message: meeting ? `[자동 회의 1/${body.meeting_turns}] ${message}` : message,
        source: meeting ? (index === 1 ? "muse" : "pickle") : source,
        status: "pending", reply: null,
        created_at: new Date().toISOString(), replied_at: null, acked: false,
        meeting_id: meeting ? `mock-meeting-${Date.now()}` : null,
        broadcast_id: target === "all" && !meeting ? `mock-bc-${Date.now()}` : null,
        kind: meeting ? "meeting" : (target === "all" ? "broadcast" : "single"),
        topic: message.slice(0, 80),
        turn_index: meeting ? 1 : (target === "all" ? index : null),
        max_turns: meeting ? body.meeting_turns : (target === "all" ? total : null),
        turns_left: meeting ? body.meeting_turns - 1 : null,
      });
      const items = target === "all" && !meeting
        ? ["pickle", "web", "claude", "chatgpt", "gemini"].map((source, index, list) => make(source, index + 1, list.length))
        : [make(sourceOf, 1, 1)];
      items.forEach((item) => MOCK.push(item));
      return { ok: true, meeting_started: meeting, items, item: items[0] };
    }
    if (path.startsWith("/api/muse-chat/ack")) {
      return { ok: true, updated: [] };
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------
  // 시작
  // ------------------------------------------------------------------
  async function boot() {
    bindEvents();
    applyTargetUI();
    applyModeUI();
    $("#chat-empty").hidden = false;

    const saved = loadSession();
    if (saved) {
      state.session = saved;
      try {
        await api("/api/muse-chat/signal");
        enterApp();
        return;
      } catch (error) {
        if (error.status === 401) {
          showGate("세션이 만료됐어요. 다시 로그인해 주세요.");
          initGoogle();
          return;
        }
        // 네트워크 문제라면 저장된 세션으로 앱을 열고 첫 동기화에서 알립니다.
        enterApp();
        return;
      }
    }

    showGate();
    initGoogle();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
