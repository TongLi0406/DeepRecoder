(() => {
  "use strict";

  const STORAGE_KEY = "deeprecoder_model_access_v1";
  const MIN_CONTEXT = 8192;

  const PRESETS = {
    llama: {
      endpoint: "http://127.0.0.1:8080/v1/chat/completions",
      format: "openai",
      model: "local-model",
      contextLimit: 32768,
    },
    ollama: {
      endpoint: "http://127.0.0.1:11434/v1/chat/completions",
      format: "openai",
      model: "qwen3:8b",
      contextLimit: 32768,
    },
    lmstudio: {
      endpoint: "http://127.0.0.1:1234/v1/chat/completions",
      format: "openai",
      model: "local-model",
      contextLimit: 32768,
    },
    deepseek: {
      endpoint: "https://api.deepseek.com/anthropic/v1/messages",
      format: "anthropic",
      model: "deepseek-chat",
      contextLimit: 131072,
    },
  };

  const els = {
    endpoint: document.getElementById("endpoint"),
    model: document.getElementById("model"),
    contextLimit: document.getElementById("contextLimit"),
    apiKey: document.getElementById("apiKey"),
    modelList: document.getElementById("modelList"),
    endpointState: document.getElementById("endpointState"),
    endpointKind: document.getElementById("endpointKind"),
    endpointNote: document.getElementById("endpointNote"),
    presetChips: document.getElementById("presetChips"),
    segments: Array.from(document.querySelectorAll(".segment")),
    saveBtn: document.getElementById("saveBtn"),
    exportBtn: document.getElementById("exportBtn"),
    exportPreview: document.getElementById("exportPreview"),
    fetchModelsBtn: document.getElementById("fetchModelsBtn"),
    testBtn: document.getElementById("testBtn"),
    clearLogBtn: document.getElementById("clearLogBtn"),
    testLog: document.getElementById("testLog"),
    sumEndpoint: document.getElementById("sumEndpoint"),
    sumModel: document.getElementById("sumModel"),
    sumFormat: document.getElementById("sumFormat"),
    connBadge: document.getElementById("connBadge"),
    connBadgeText: document.getElementById("connBadgeText"),
    chatLog: document.getElementById("chatLog"),
    chatEmpty: document.getElementById("chatEmpty"),
    chatForm: document.getElementById("chatForm"),
    chatInput: document.getElementById("chatInput"),
    composerMeta: document.getElementById("composerMeta"),
    sendBtn: document.getElementById("sendBtn"),
    stopBtn: document.getElementById("stopBtn"),
    clearChatBtn: document.getElementById("clearChatBtn"),
    chatFineprint: document.getElementById("chatFineprint"),
    toast: document.getElementById("toast"),
  };

  let currentFormat = "openai";
  let messages = [];
  let streaming = false;
  let activeController = null;
  let toastTimer = null;

  /* ── Helpers ─────────────────────────────────────────── */

  function isLocalModelEndpoint(endpoint) {
    try {
      const url = new URL(endpoint);
      if (url.protocol !== "http:") return false;
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".ts.net")) return true;
      const parts = host.split(".").map(Number);
      if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
      const [a, b] = parts;
      return a === 10 || a === 127 || (a === 192 && b === 168) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
    } catch {
      return false;
    }
  }

  function describeEndpoint(endpoint) {
    if (!endpoint.trim()) return { kind: "empty", label: "待填写", note: "填写端点后显示连接类型。" };
    let url;
    try {
      url = new URL(endpoint.trim());
    } catch {
      return { kind: "invalid", label: "地址无效", note: "端点需要是完整 URL，例如 http://127.0.0.1:8080/v1/chat/completions。" };
    }
    if (url.username || url.password) {
      return { kind: "invalid", label: "地址无效", note: "端点中不能包含用户名或密码。" };
    }
    if (url.protocol === "https:") {
      return { kind: "remote", label: "HTTPS", note: `${url.host} · 请求会携带密钥发往该地址。` };
    }
    if (url.protocol === "http:" && isLocalModelEndpoint(endpoint)) {
      const viaPage = location.protocol === "https:"
        ? "公网页面访问本机 HTTP 时，浏览器会请求「本地网络访问」权限。"
        : "浏览器直接连接本机模型服务。";
      return { kind: "local", label: "内网 HTTP", note: `${url.host} · ${viaPage}` };
    }
    return { kind: "invalid", label: "协议不支持", note: "只接受 https，或 localhost / 192.168.x / 10.x / Tailscale 等内网 http 地址。" };
  }

  function readForm() {
    return {
      endpoint: els.endpoint.value.trim(),
      model: els.model.value.trim(),
      contextLimit: Number(els.contextLimit.value),
      format: currentFormat,
      apiKey: els.apiKey.value,
    };
  }

  function validateConfig(config) {
    const desc = describeEndpoint(config.endpoint);
    if (desc.kind === "empty") return { ok: false, message: "请填写模型端点。" };
    if (desc.kind === "invalid") return { ok: false, message: desc.note };
    if (!config.model) return { ok: false, message: "请填写模型名称。" };
    if (!Number.isFinite(config.contextLimit) || config.contextLimit < MIN_CONTEXT) {
      return { ok: false, message: `上下文窗口至少为 ${MIN_CONTEXT} tokens。` };
    }
    return { ok: true };
  }

  function exportableConfig(config) {
    return {
      endpoint: config.endpoint,
      model: config.model,
      contextLimit: config.contextLimit,
      format: config.format,
    };
  }

  function showToast(text, isError = false) {
    els.toast.textContent = text;
    els.toast.classList.toggle("is-error", isError);
    els.toast.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove("is-visible"), 2600);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    }
  }

  function hostOf(endpoint) {
    try { return new URL(endpoint).host; } catch { return "—"; }
  }

  function formatLabel(format) {
    return format === "anthropic" ? "Anthropic" : "OpenAI 兼容";
  }

  function fmtTime() {
    return new Date().toLocaleTimeString("zh-CN", { hour12: false });
  }

  function setBadge(state, text) {
    els.connBadge.className = `conn-pill is-${state}`;
    els.connBadgeText.textContent = text;
  }

  /* ── Config persistence ──────────────────────────────── */

  function loadConfig() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch { saved = null; }
    if (!saved || typeof saved !== "object") return;
    if (typeof saved.endpoint === "string") els.endpoint.value = saved.endpoint;
    if (typeof saved.model === "string") els.model.value = saved.model;
    if (Number.isFinite(saved.contextLimit)) els.contextLimit.value = String(saved.contextLimit);
    if (saved.format === "anthropic" || saved.format === "openai") setFormat(saved.format);
    if (typeof saved.apiKey === "string") els.apiKey.value = saved.apiKey;
  }

  function saveConfig(silent = false) {
    const config = readForm();
    const check = validateConfig(config);
    if (!check.ok) {
      showToast(check.message, true);
      els.endpoint.focus();
      return false;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      showToast("无法写入浏览器存储，请检查隐私模式或存储权限。", true);
      return false;
    }
    setBadge("idle", "配置已保存");
    if (!silent) showToast("配置已保存在当前浏览器。");
    updateExportPreview();
    return true;
  }

  function setFormat(format) {
    currentFormat = format;
    els.segments.forEach((segment) => {
      const active = segment.dataset.format === format;
      segment.classList.toggle("is-active", active);
      segment.setAttribute("aria-checked", String(active));
    });
    updateSummaries();
  }

  function updateEndpointState() {
    const desc = describeEndpoint(els.endpoint.value.trim());
    els.endpointKind.textContent = desc.label;
    els.endpointNote.textContent = desc.note;
    els.endpointState.className = "endpoint-state";
    if (desc.kind === "local") els.endpointState.classList.add("is-local");
    if (desc.kind === "remote") els.endpointState.classList.add("is-remote");
    if (desc.kind === "invalid") els.endpointState.classList.add("is-invalid");
  }

  function updateSummaries() {
    const config = readForm();
    els.sumEndpoint.textContent = config.endpoint || "—";
    els.sumEndpoint.title = config.endpoint || "";
    els.sumModel.textContent = config.model || "—";
    els.sumFormat.textContent = formatLabel(config.format);
    els.composerMeta.textContent = config.endpoint && config.model
      ? `${hostOf(config.endpoint)} · ${config.model}`
      : "填写端点与模型后可发送";
    updateExportPreview();
    updateEndpointState();
  }

  function updateExportPreview() {
    const config = readForm();
    const check = validateConfig(config);
    if (!check.ok) {
      els.exportPreview.textContent = "尚未生成有效配置";
      return;
    }
    els.exportPreview.textContent = JSON.stringify(exportableConfig(config), null, 2);
  }

  function applyPreset(key) {
    const preset = PRESETS[key];
    if (!preset) return;
    els.endpoint.value = preset.endpoint;
    els.model.value = preset.model;
    els.contextLimit.value = String(preset.contextLimit);
    setFormat(preset.format);
    els.presetChips.querySelectorAll(".chip").forEach((chip) => {
      chip.classList.toggle("is-active", chip.dataset.preset === key);
    });
    updateSummaries();
    showToast(`已填入 ${preset.endpoint}，保存后生效。`);
  }

  /* ── Model list ──────────────────────────────────────── */

  function modelsUrl(endpoint) {
    const url = new URL(endpoint);
    let path = url.pathname.replace(/\/+$/, "");
    if (/\/chat\/completions$/.test(path)) path = path.replace(/\/chat\/completions$/, "/models");
    else if (/\/messages$/.test(path)) path = path.replace(/\/messages$/, "/models");
    else if (/\/v1$/.test(path)) path += "/models";
    else path += "/v1/models";
    url.pathname = path;
    url.search = "";
    url.hash = "";
    return url.toString();
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function authHeaders(config) {
    return config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
  }

  async function readModelIds(config) {
    const url = modelsUrl(config.endpoint);
    const res = await fetchWithTimeout(url, {
      method: "GET",
      headers: { Accept: "application/json", ...authHeaders(config) },
    }, 8000);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const raw = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    return { url, ids: raw.map((item) => item?.id || item?.name || item?.model).filter(Boolean) };
  }

  async function populateModelIds(config) {
    const { ids } = await readModelIds(config);
    els.modelList.innerHTML = "";
    ids.forEach((id) => {
      const option = document.createElement("option");
      option.value = id;
      els.modelList.appendChild(option);
    });
    if (!els.model.value.trim() && ids.length) els.model.value = ids[0];
    return ids;
  }

  /* ── Connection test ─────────────────────────────────── */

  function log(kind, text) {
    els.testLog.querySelector(".log-empty")?.remove();
    const line = document.createElement("div");
    line.className = `log-line is-${kind}`;

    const time = document.createElement("time");
    time.textContent = fmtTime();

    const mark = document.createElement("span");
    mark.className = "mark";
    mark.textContent = kind === "ok" ? "✓" : kind === "bad" ? "!" : kind === "warn" ? "!" : "•";

    const msg = document.createElement("span");
    msg.className = "msg";
    msg.textContent = text;

    line.append(time, mark, msg);
    els.testLog.appendChild(line);
    els.testLog.scrollTop = els.testLog.scrollHeight;
  }

  function clearLog() {
    els.testLog.innerHTML = '<p class="log-empty">尚未检测。点击「开始检测」后，这里会逐条显示结果。</p>';
  }

  async function runTest() {
    const config = readForm();
    const desc = describeEndpoint(config.endpoint);
    if (desc.kind === "empty" || desc.kind === "invalid") {
      log("bad", desc.kind === "empty" ? "请先填写模型端点。" : desc.note);
      return;
    }
    if (!config.model) { log("bad", "请先填写模型名称。"); return; }
    if (!Number.isFinite(config.contextLimit) || config.contextLimit < MIN_CONTEXT) {
      log("bad", `上下文窗口至少为 ${MIN_CONTEXT} tokens。`);
      return;
    }

    els.testBtn.disabled = true;
    setBadge("busy", "检测中");

    log("info", desc.kind === "local" ? `端点属于内网地址：${desc.note}` : desc.note);

    if (location.protocol === "https:" && desc.kind === "local") {
      log("warn", "当前页面是公网 HTTPS，若端点无法连接，请在浏览器提示中允许访问本地网络。");
    }

    if (config.format === "anthropic") {
      log("info", "Anthropic 格式不提供模型列表接口，跳过列表检查。");
    } else {
      log("pending", "读取模型列表…");
      try {
        const { ids } = await readModelIds(config);
        if (ids.length) {
          log("ok", `模型列表可用，共 ${ids.length} 个：${ids.slice(0, 5).join("、")}${ids.length > 5 ? "…" : ""}`);
          if (!els.model.value.trim()) { els.model.value = ids[0]; updateSummaries(); }
        } else {
          log("warn", "端点可达，但返回的模型列表为空。");
        }
      } catch (error) {
        log("warn", `模型列表读取失败（${error?.message || "未知原因"}），继续做对话检测。`);
      }
    }

    log("pending", `发送最小对话请求：${config.model}`);
    const started = performance.now();
    const body = config.format === "anthropic"
      ? { model: config.model, max_tokens: 32, messages: [{ role: "user", content: "只回复：连接正常" }] }
      : { model: config.model, max_tokens: 32, stream: false, messages: [{ role: "user", content: "只回复：连接正常" }] };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(config.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(config.format === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
          ...authHeaders(config),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const elapsed = Math.round(performance.now() - started);
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        log("bad", `对话请求失败：HTTP ${res.status}${detail ? ` · ${detail.slice(0, 180)}` : ""}`);
        setBadge("bad", "连接失败");
        return;
      }
      const data = await res.json();
      const text = extractFullText(config.format, data);
      if (!text.trim()) {
        log("bad", "请求成功但未返回文本，请检查模型名称是否正确。");
        setBadge("bad", "连接失败");
        return;
      }
      log("ok", `对话成功（${elapsed} ms）：${text.trim().slice(0, 120)}`);
      log("ok", "端点、模型与协议均可用。保存配置后即可在手机端填写相同参数。");
      setBadge("ok", "连接正常");
    } catch (error) {
      if (error?.name === "AbortError") log("bad", "请求超时（30 秒），模型可能正在加载或服务未响应。");
      else if (error instanceof TypeError) log("bad", "无法访问端点：服务未启动、端口不对、CORS 未放行，或浏览器拦截了本地网络请求。");
      else log("bad", `请求失败：${error?.message || "未知原因"}`);
      setBadge("bad", "连接失败");
    } finally {
      clearTimeout(timer);
      els.testBtn.disabled = false;
    }
  }

  function extractFullText(format, data) {
    if (!data || typeof data !== "object") return "";
    if (format === "anthropic") {
      return (Array.isArray(data.content) ? data.content : [])
        .filter((block) => block?.type === "text")
        .map((block) => block.text ?? "")
        .join("");
    }
    return data.choices?.[0]?.message?.content ?? data.choices?.[0]?.text ?? "";
  }

  /* ── Chat ────────────────────────────────────────────── */

  function renderChat() {
    const empty = messages.length === 0;
    els.chatEmpty.style.display = empty ? "" : "none";
    els.chatLog.querySelectorAll(".bubble").forEach((node) => node.remove());
    messages.forEach((message) => appendBubble(message.role, message.content, message.error));
    els.chatLog.scrollTop = els.chatLog.scrollHeight;
  }

  function appendBubble(role, text, isError = false, streamingHint = false) {
    els.chatEmpty.style.display = "none";
    const bubble = document.createElement("div");
    bubble.className = `bubble ${role}${isError ? " bubble-error" : ""}`;

    const label = document.createElement("span");
    label.className = "bubble-role";
    label.textContent = role === "user" ? "你" : isError ? "错误" : "模型";

    const content = document.createElement("div");
    content.className = "bubble-text";

    if (streamingHint) {
      content.innerHTML = '<span class="typing" aria-label="正在生成"><i></i><i></i><i></i></span>';
    } else {
      content.textContent = text;
    }

    bubble.append(label, content);
    els.chatLog.appendChild(bubble);
    els.chatLog.scrollTop = els.chatLog.scrollHeight;
    return content;
  }

  function scrollChat() {
    els.chatLog.scrollTop = els.chatLog.scrollHeight;
  }

  async function streamChat(config, history, signal, onDelta) {
    const headers = { "Content-Type": "application/json", ...authHeaders(config) };
    const body = config.format === "anthropic"
      ? {
          model: config.model,
          max_tokens: Math.min(4096, Math.max(1024, config.contextLimit - 8192)),
          stream: true,
          messages: history.map(({ role, content }) => ({ role, content })),
        }
      : {
          model: config.model,
          max_tokens: Math.min(4096, Math.max(1024, config.contextLimit - 8192)),
          stream: true,
          messages: history.map(({ role, content }) => ({ role, content })),
        };

    if (config.format === "anthropic") headers["anthropic-version"] = "2023-06-01";

    const res = await fetch(config.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${detail ? ` · ${detail.slice(0, 200)}` : ""}`);
    }

    const contentType = res.headers.get("content-type") || "";
    if (!res.body || !contentType.includes("text/event-stream")) {
      const data = await res.json();
      const text = extractFullText(config.format, data);
      if (!text.trim()) throw new Error("模型未返回可用文本");
      onDelta(text);
      return text;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          let json;
          try { json = JSON.parse(payload); } catch { continue; }
          let chunk = "";
          if (config.format === "anthropic") {
            if (json.type === "content_block_delta" && json.delta?.type === "text_delta") chunk = json.delta.text || "";
          } else {
            chunk = json.choices?.[0]?.delta?.content ?? json.choices?.[0]?.message?.content ?? "";
          }
          if (chunk) {
            text += chunk;
            onDelta(chunk);
          }
        }
      }
    }

    if (!text.trim()) throw new Error("模型未返回可用文本");
    return text;
  }

  function setStreaming(value) {
    streaming = value;
    els.sendBtn.disabled = value;
    els.stopBtn.hidden = !value;
    els.chatInput.setAttribute("aria-busy", String(value));
    els.sendBtn.textContent = value ? "生成中" : "发送";
  }

  async function sendMessage() {
    if (streaming) return;
    const text = els.chatInput.value.trim();
    if (!text) { els.chatInput.focus(); return; }

    const config = readForm();
    const check = validateConfig(config);
    if (!check.ok) { showToast(check.message, true); return; }

    els.chatInput.value = "";
    messages.push({ role: "user", content: text });
    renderChat();

    const bubble = appendBubble("assistant", "", false, true);
    const controller = new AbortController();
    activeController = controller;
    setStreaming(true);
    els.chatFineprint.textContent = `正在请求 ${hostOf(config.endpoint)} · ${config.model}`;

    let answer = "";
    try {
      answer = await streamChat(config, messages.filter((message) => !message.error), controller.signal, (delta) => {
        answer += delta;
        bubble.textContent = answer;
        scrollChat();
      });
      bubble.textContent = answer;
      messages.push({ role: "assistant", content: answer });
      setBadge("ok", "连接正常");
    } catch (error) {
      const aborted = error?.name === "AbortError";
      const detail = aborted ? "已停止生成。" : (error instanceof TypeError
        ? "无法连接到端点：检查服务、端口、CORS 与本地网络权限。"
        : (error?.message || "未知错误"));
      bubble.parentElement?.remove();
      if (answer) messages.push({ role: "assistant", content: answer });
      messages.push({ role: "assistant", content: detail, error: true });
      renderChat();
      if (!aborted) setBadge("bad", "连接失败");
    } finally {
      activeController = null;
      setStreaming(false);
      els.chatFineprint.textContent = "请求直接发往你填写的端点，本站不记录对话内容。";
      els.chatInput.focus();
    }
  }

  /* ── Events ──────────────────────────────────────────── */

  els.presetChips.addEventListener("click", (event) => {
    const chip = event.target.closest(".chip");
    if (chip) applyPreset(chip.dataset.preset);
  });

  els.segments.forEach((segment) => {
    segment.addEventListener("click", () => {
      setFormat(segment.dataset.format);
      updateSummaries();
    });
  });

  ["input", "change"].forEach((type) => {
    [els.endpoint, els.model, els.contextLimit, els.apiKey].forEach((input) => {
      input.addEventListener(type, updateSummaries);
    });
  });

  els.saveBtn.addEventListener("click", () => saveConfig());
  els.testBtn.addEventListener("click", runTest);
  els.clearLogBtn.addEventListener("click", clearLog);

  els.fetchModelsBtn.addEventListener("click", async () => {
    const config = readForm();
    if (describeEndpoint(config.endpoint).kind !== "local" && describeEndpoint(config.endpoint).kind !== "remote") {
      showToast("请先填写有效的端点地址。", true);
      return;
    }
    if (config.format === "anthropic") {
      showToast("Anthropic 格式不提供模型列表，请手动填写模型名。", true);
      return;
    }
    els.fetchModelsBtn.disabled = true;
    els.fetchModelsBtn.textContent = "读取中";
    try {
      const ids = await populateModelIds(config);
      showToast(ids.length ? `读取到 ${ids.length} 个模型。` : "端点可达，但没有返回模型。", !ids.length);
      updateSummaries();
    } catch (error) {
      showToast(`读取失败：${error?.message || "检查服务与跨域设置"}`, true);
    } finally {
      els.fetchModelsBtn.disabled = false;
      els.fetchModelsBtn.textContent = "拉取列表";
    }
  });

  els.exportBtn.addEventListener("click", async () => {
    const config = readForm();
    const check = validateConfig(config);
    if (!check.ok) { showToast(check.message, true); return; }
    saveConfig(true);
    const ok = await copyText(JSON.stringify(exportableConfig(config), null, 2));
    showToast(ok ? "已复制配置（不含密钥），按字段填入手机端。" : "复制失败，请手动选择导出预览内容。", !ok);
  });

  document.querySelectorAll(".copy-btn").forEach((button) => {
    button.addEventListener("click", async () => {
      const target = document.getElementById(button.dataset.copy);
      if (!target) return;
      const ok = await copyText(target.textContent);
      showToast(ok ? "已复制命令。" : "复制失败。", !ok);
    });
  });

  els.chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    sendMessage();
  });

  els.chatInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage();
    }
  });

  els.stopBtn.addEventListener("click", () => activeController?.abort());

  els.clearChatBtn.addEventListener("click", () => {
    if (streaming) activeController?.abort();
    messages = [];
    renderChat();
    showToast("对话已清空。");
  });

  window.addEventListener("beforeunload", (event) => {
    if (!streaming) return;
    event.preventDefault();
    event.returnValue = "";
  });

  /* ── Init ────────────────────────────────────────────── */

  loadConfig();
  updateSummaries();
  renderChat();
})();
