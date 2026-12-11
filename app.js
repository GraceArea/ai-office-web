/* AI 비서실 대시보드
 * - Google 로그인 게이트 (GIS), 세션은 sessionStorage 에만
 * - 탭 1 비서실 지시: 대상 선택 → 1회 질문, 25초 폴링, 화면에 띄우면 즉시 ack
 * - 탭 2 에이전트 채팅방: 28초 피드 동기화, 3인 말풍선, 자동 회의 배지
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
    cleared: "ai-office.chat.clearedBefore",
    acked: "ai-office.chat.acked",
  };

  const POLL_OFFICE_MS = 25000;
  const POLL_CHAT_MS = 28000;
  const TURN_MINUTES = { 4: 10, 6: 15, 8: 20 };
  const MEETING_TURNS = [4, 6, 8];

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  class ApiError extends Error {
    constructor(message, status = 0) {
      super(message);
      this.name = "ApiError";
      this.status = status;
    }
  }

  function readJson(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  const storedTurns = Number(sessionStorage.getItem(STORAGE.turns));

  const state = {
    session: null,
    preview: false,
    tab: "office",
    officeTarget: "muse",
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
    return source === "pickle"
      ? { key: "pickle", name: "피클AI", emoji: "🥒" }
      : { key: "muse", name: "메타 뮤즈", emoji: "🎭" };
  }

  function stripMeetingHeader(text) {
    return String(text || "").replace(/^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*/, "").trim();
  }

  function meetingTopic(item) {
    const body = stripMeetingHeader(item.message);
    const firstLine = body.split("\n")[0].trim();
    return firstLine || item.topic || "(주제 없음)";
  }

  function isMeeting(item) {
    return Boolean(item.meeting_id);
  }

  function turnBadge(item) {
    if (!isMeeting(item)) return null;
    return `회의 ${item.turn_index || 1}/${item.max_turns || 1}`;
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
  // 탭 1 : 비서실 지시
  // ------------------------------------------------------------------
  async function refreshOffice({ silent = true } = {}) {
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
    $$("#office-targets .seg").forEach((button) => {
      const active = button.dataset.target === state.officeTarget;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    });
    $("#office-input").placeholder = state.officeTarget === "pickle"
      ? "피클AI에게 물어보기 (예: 내일 오전 일정 비워 줘)"
      : "메타 뮤즈에게 물어보기 (예: 이번 주 블로그 글감 5개만 뽑아 줘)";
  }

  async function sendOffice() {
    const input = $("#office-input");
    const text = input.value.trim();
    if (!text) {
      input.focus();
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
      if (data?.item) {
        state.officeItems.push(data.item);
        renderOffice();
      }
      toast(`${state.officeTarget === "pickle" ? "피클AI" : "메타 뮤즈"}에게 지시를 보냈어요`);
      refreshOffice();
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
      card.appendChild(h("div", `office-a ${speaker.key}`, item.reply));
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

    items.forEach((item) => {
      const meeting = isMeeting(item);
      const turn = item.turn_index || 0;
      const max = item.max_turns || 0;
      const speaker = speakerOf(item.source);
      const badge = turnBadge(item);

      if (meeting && turn >= 2) {
        // 2턴 이후 중계문은 말풍선 대신 가운데 한 줄 배지로 접습니다.
        const relay = h("div", "relay");
        relay.appendChild(
          h("span", null, item.status === "done"
            ? `🤝 회의 ${turn}/${max} · ${speaker.name} 답변 도착`
            : `🤝 회의 ${turn}/${max} · ${speaker.name}에게 전달 중`)
        );
        relay.dataset.state = item.status;
        container.appendChild(relay);
      } else {
        const text = meeting ? meetingTopic(item) : String(item.message || "");
        container.appendChild(userMessage(text, item.created_at, badge));
      }

      if (item.status === "done" && item.reply) {
        container.appendChild(aiMessage(item.source, item.reply, item.replied_at, badge));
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

  function aiMessage(source, reply, repliedAt, badge) {
    const speaker = speakerOf(source);
    const row = h("div", `msg ai ${speaker.key}`);
    const avatar = h("div", "avatar", speaker.emoji);
    avatar.setAttribute("aria-hidden", "true");

    const stack = h("div", "stack");
    const name = h("div", "name");
    name.appendChild(h("span", null, speaker.name));
    if (badge) name.appendChild(h("span", "badge", badge));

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

    const minutes = TURN_MINUTES[state.turns] || 10;
    $("#turns-note").textContent = `약 ${minutes}분`;
    // 390px에서도 한 줄로 들어가는 길이로 유지합니다.
    $("#chat-input").placeholder = meeting
      ? `회의 주제를 적어 주세요 · ${state.turns}턴`
      : "메타 뮤즈에게 한 번 물어보기";
    if (!$("#pane-chat").hidden) scrollChatToBottom(true);
  }

  async function sendChat(event) {
    event?.preventDefault();
    const input = $("#chat-input");
    const text = input.value.trim();
    if (!text || state.sending) return;

    state.sending = true;
    const meeting = state.mode === "meeting";
    const payload = {
      message: text,
      meeting_turns: meeting ? state.turns : 1,
      to: meeting ? "auto" : "muse",
    };

    try {
      const data = await api("/api/muse-chat/send", { method: "POST", body: payload });
      input.value = "";
      autoGrow(input);
      if (data?.item) mergeItem(data.item);
      state.chatStuck = true;
      renderChat();
      scrollChatToBottom(true);
      toast(meeting
        ? `🤝 ${state.turns}턴 회의를 시작했어요 · 약 ${TURN_MINUTES[state.turns]}분`
        : "질문을 보냈어요");
      refreshChat();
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

    $$("#office-targets .seg").forEach((button) => {
      button.addEventListener("click", () => {
        state.officeTarget = button.dataset.target === "pickle" ? "pickle" : "muse";
        applyTargetUI();
        $("#office-input").focus();
      });
    });
    $("#office-form").addEventListener("submit", (event) => {
      event.preventDefault();
      sendOffice();
    });
    bindEnterToSend($("#office-input"), sendOffice);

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
        id: "mock-5", message: "이번 주 금요일 오후에 비는 시간 알려 줘", source: "web",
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
    if (path.startsWith("/api/muse-chat/send")) {
      const meeting = Number(body?.meeting_turns || 1) >= 2;
      const message = String(body?.message || "");
      const item = {
        id: `mock-${Date.now()}`,
        message: meeting ? `[자동 회의 1/${body.meeting_turns}] ${message}` : message,
        source: meeting ? "agent-room" : (body?.to === "pickle" ? "pickle" : "web"),
        status: "pending", reply: null,
        created_at: new Date().toISOString(), replied_at: null, acked: false,
        meeting_id: meeting ? `mock-meeting-${Date.now()}` : null,
        topic: message.slice(0, 80),
        turn_index: meeting ? 1 : null,
        max_turns: meeting ? body.meeting_turns : null,
        turns_left: meeting ? body.meeting_turns - 1 : null,
      };
      MOCK.push(item);
      return { ok: true, item: { ...item } };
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
