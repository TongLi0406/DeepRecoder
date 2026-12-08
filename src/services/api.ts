import { Platform } from "react-native";
import { debugLog } from "./debug";
import { assertRequestBudget, checkAbort, DEFAULT_CONTEXT_LIMIT } from "./llmContext";

const API_URL = "https://model.deeprecoder-model.xyz/v1/chat/completions";
const KEY_STORAGE_KEY = "api_key";
const KEY_SEEDED_STORAGE_KEY = "api_key_seeded";
const MODEL_STORAGE_KEY = "llm_model_config";

// 首次启动写入的默认密钥与模型（用户可在设置中修改或删除）
const DEFAULT_API_KEY = "ink-eccd7ea720d44def9f986fee";
const DEFAULT_MODEL = "inkling-2-mini";

// SiliconFlow 免费对话模型白名单，避免误选付费模型导致账户欠费
const SILICONFLOW_HOSTS = new Set(["api.siliconflow.cn", "api.siliconflow.com"]);
const SILICONFLOW_FREE_MODELS = new Set([
  "tencent/Hunyuan-MT-7B",
  "XingChenAGI/Xing4.0-29B",
  "PaddlePaddle/PaddleOCR-VL-1.5",
]);

function isSiliconFlowEndpoint(endpoint: string): boolean {
  try {
    return SILICONFLOW_HOSTS.has(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

// 局域网/组网地址允许使用 HTTP，用于连接电脑上自建的模型服务（llama-server、Ollama 等）。
// 除家用内网外，也覆盖 Tailscale 的 100.64.0.0/10 地址和 MagicDNS 域名（流量由 WireGuard 加密）。
export function isLocalModelEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:") return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".ts.net")) return true;
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b] = parts;
    return a === 10 || a === 127 || (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
  } catch {
    return false;
  }
}

// 自有模型域名（把本地服务经 Cloudflare 固定域名暴露）：视同自建端点，给长超时并关闭思考
function isOwnModelEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === "model.deeprecoder-model.xyz" || host.endsWith(".deeprecoder-model.xyz");
  } catch {
    return false;
  }
}

function isSelfHostedEndpoint(endpoint: string): boolean {
  return isLocalModelEndpoint(endpoint) || isOwnModelEndpoint(endpoint);
}

function assertSiliconFlowFreeModel(config: ModelConfig): void {
  if (!isSiliconFlowEndpoint(config.endpoint)) return;
  if (!SILICONFLOW_FREE_MODELS.has(config.model.trim())) {
    throw new Error(`SiliconFlow 接口只允许免费模型：${Array.from(SILICONFLOW_FREE_MODELS).join("、")}`);
  }
}

export interface ModelConfig {
  endpoint: string;
  model: string;
  contextLimit: number;
  format: "anthropic" | "openai";
}

// 旧版本默认是 32K；升级后把仍停留在旧默认值的配置自动抬到 1M
const LEGACY_DEFAULT_CONTEXT_LIMIT = 32768;

export async function getModelConfig(): Promise<ModelConfig> {
  if (cachedModelConfig) return cachedModelConfig;
  const raw = isWeb ? webGet(MODEL_STORAGE_KEY) : await nativeGet(MODEL_STORAGE_KEY);
  let config = raw ? JSON.parse(raw) : {
    endpoint: API_URL, model: DEFAULT_MODEL, contextLimit: 65536, format: "openai",
  };
  validateModelConfig(config);
  if (config.contextLimit === LEGACY_DEFAULT_CONTEXT_LIMIT) {
    config = { ...config, contextLimit: isLocalModelEndpoint(config.endpoint) ? 65536 : DEFAULT_CONTEXT_LIMIT };
    if (isWeb) webSet(MODEL_STORAGE_KEY, JSON.stringify(config));
    else await nativeSet(MODEL_STORAGE_KEY, JSON.stringify(config));
  }
  cachedModelConfig = config;
  return config;
}

function validateModelConfig(config: ModelConfig): void {
  if (!config || typeof config.endpoint !== "string" || typeof config.model !== "string" ||
      !(config.endpoint.startsWith("https://") || isLocalModelEndpoint(config.endpoint)) || !config.model.trim() ||
      !["anthropic", "openai"].includes(config.format)) throw new Error("模型配置无效");
  const url = new URL(config.endpoint);
  if (url.username || url.password || url.hash || config.contextLimit < 8192) throw new Error("请使用有效的 HTTPS 或内网 HTTP 接口地址，且上下文长度至少为 8192");
  assertRequestBudget("", "", 4096, config.contextLimit);
}

export async function saveModelConfig(config: ModelConfig): Promise<void> {
  validateModelConfig(config);
  assertSiliconFlowFreeModel(config);
  const raw = JSON.stringify({ ...config, endpoint: config.endpoint.trim(), model: config.model.trim() });
  cachedModelConfig = { ...config, endpoint: config.endpoint.trim(), model: config.model.trim() };
  if (isWeb) webSet(MODEL_STORAGE_KEY, raw);
  else await nativeSet(MODEL_STORAGE_KEY, raw);
}

export function parseLLMResponse(data: any): string {
  if (!data || typeof data !== "object") throw new Error("模型响应无效");
  const reason = data.stop_reason ?? data.choices?.[0]?.finish_reason;
  if (reason === "max_tokens" || reason === "length") throw new Error("模型输出被截断，请减少输出长度或提高输出上限");
  if (reason === "refusal" || reason === "content_filter") throw new Error("模型拒绝了该请求");
  const text = (Array.isArray(data.content) ? data.content : []).filter((block: any) => block?.type === "text")
    .map((block: any) => block.text ?? "").join("") || data.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("模型未返回可用文本");
  return text;
}

// OpenAI 兼容接口的流式请求：逐块累积 content，完成后返回完整文本
async function streamOpenAIChat(
  endpoint: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
  onActivity?: () => void,
  allowTruncated = false,
): Promise<string> {
  const { fetch: expoFetch } = await import("expo/fetch");
  const res = await expoFetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let code = "";
    try {
      const data = await res.json();
      const candidate = data?.error?.code;
      if (["context_length_exceeded", "insufficient_quota", "rate_limit_exceeded"].includes(candidate)) code = ` (${candidate})`;
    } catch {}
    throw new Error(`API 请求失败 ${res.status}${code}`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("当前环境不支持流式响应");
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let finishReason = "";
  let streamError = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onActivity?.();
    buffer += decoder.decode(value, { stream: true });
    let lineEnd = buffer.indexOf("\n");
    while (lineEnd >= 0) {
      const line = buffer.slice(0, lineEnd).trim();
      buffer = buffer.slice(lineEnd + 1);
      lineEnd = buffer.indexOf("\n");
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const chunk = JSON.parse(payload);
        if (typeof chunk?.error?.message === "string") streamError = chunk.error.message;
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta?.content;
        if (typeof delta === "string" && delta) content += delta;
        if (choice?.finish_reason) finishReason = choice.finish_reason;
      } catch {}
    }
  }
  if (finishReason === "length" || finishReason === "max_tokens") {
    // 归并这类“有部分结果就能用”的调用允许直接使用截断内容
    if (!allowTruncated || !content.trim()) {
      throw new Error("模型输出被截断，请减少输出长度或提高输出上限");
    }
  }
  if (finishReason === "refusal" || finishReason === "content_filter") throw new Error("模型拒绝了该请求");
  if (!content.trim()) throw new Error(streamError ? `模型服务异常：${streamError}` : "模型未返回可用文本");
  return content;
}

// ─── Web-compatible Key Storage ───

async function nativeGet(key: string): Promise<string | null> {
  const SecureStore = await import("expo-secure-store");
  return SecureStore.getItemAsync(key);
}

async function nativeSet(key: string, value: string): Promise<void> {
  const SecureStore = await import("expo-secure-store");
  return SecureStore.setItemAsync(key, value);
}

async function nativeDelete(key: string): Promise<void> {
  const SecureStore = await import("expo-secure-store");
  return SecureStore.deleteItemAsync(key);
}

function webGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function webSet(key: string, value: string): void {
  localStorage.setItem(key, value);
}

function webDelete(key: string): void {
  localStorage.removeItem(key);
}

const isWeb = Platform.OS === "web";

// SecureStore 读取在部分设备上可达数百毫秒，模型配置与密钥需要缓存
let cachedModelConfig: ModelConfig | null = null;
let cachedApiKey: string | null | undefined;

export async function getApiKey(): Promise<string | null> {
  if (cachedApiKey !== undefined) return cachedApiKey;
  cachedApiKey = isWeb ? webGet(KEY_STORAGE_KEY) : await nativeGet(KEY_STORAGE_KEY);
  return cachedApiKey;
}

export async function saveApiKey(key: string): Promise<void> {
  cachedApiKey = key;
  if (isWeb) return webSet(KEY_STORAGE_KEY, key);
  return nativeSet(KEY_STORAGE_KEY, key);
}

export async function deleteApiKey(): Promise<void> {
  cachedApiKey = null;
  if (isWeb) { webDelete(KEY_STORAGE_KEY); webSet(KEY_SEEDED_STORAGE_KEY, "deleted"); return; }
  await nativeDelete(KEY_STORAGE_KEY);
  await nativeSet(KEY_SEEDED_STORAGE_KEY, "deleted");
}

// 仅首次启动时写入默认密钥，之后用户的修改/删除不会被覆盖
export async function seedDefaultApiKey(): Promise<void> {
  const seeded = isWeb ? webGet(KEY_SEEDED_STORAGE_KEY) : await nativeGet(KEY_SEEDED_STORAGE_KEY);
  if (seeded === "deleted") return;
  const existing = await getApiKey();
  if (!existing) {
    await saveApiKey(DEFAULT_API_KEY);
    if (isWeb) webSet(KEY_SEEDED_STORAGE_KEY, "1");
    else await nativeSet(KEY_SEEDED_STORAGE_KEY, "1");
  }
}

// ─── API Client ───

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export async function callLLM(
  systemPrompt: string,
  userMessage: string,
  apiKey?: string,
  maxTokens = 4096,
  disableThinking = true,
  options: { signal?: AbortSignal; timeoutMs?: number; hardTimeoutMs?: number; temperature?: number; jsonMode?: boolean; allowTruncated?: boolean } = {},
): Promise<string> {
  checkAbort(options.signal);
  const config = await getModelConfig();
  assertSiliconFlowFreeModel(config);
  assertRequestBudget(systemPrompt, userMessage, maxTokens, config.contextLimit);
  const key = (apiKey ?? (await getApiKey()))?.trim();
  // 局域网/自有域名自建模型服务通常不校验密钥，允许留空
  if (!key && !isSelfHostedEndpoint(config.endpoint)) throw new Error("未配置 API 密钥");

  const body: Record<string, unknown> = config.format === "anthropic" ? {
    model: config.model,
    max_tokens: maxTokens,
    system: systemPrompt,
    messages: [{ role: "user", content: userMessage }],
  } : {
    model: config.model, max_tokens: maxTokens,
    messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userMessage }],
  };

  if (typeof options.temperature === "number") {
    body.temperature = options.temperature;
  }
  // 需要严格 JSON 的输出（日记）用语法约束，避免模型在长输入下跑飞成空白 token
  if (options.jsonMode && config.format === "openai") {
    body.response_format = { type: "json_object" };
  }
  if (disableThinking && config.format === "anthropic") {
    body.thinking = { type: "disabled" };
  }
  // llama-server 通过 chat_template_kwargs 关闭 Qwen 等模型的思考输出，避免思考内容占用输出预算
  if (disableThinking && config.format === "openai" && isSelfHostedEndpoint(config.endpoint)) {
    body.chat_template_kwargs = { enable_thinking: false };
  }
  // OpenAI 兼容接口使用流式返回：首字节立即到达，避免反向代理（如 Cloudflare 100s）对长生成超时
  if (config.format === "openai") {
    body.stream = true;
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  // 空闲超时：流式响应每收到一块数据就重新计时。自有模型慢但持续输出，不应被判超时
  const idleMs = options.timeoutMs ?? (isSelfHostedEndpoint(config.endpoint) ? 300_000 : 90_000);
  // 心跳和持续输出都不能无限延长一次调用；到点强制结束，避免界面永久停在“生成中”
  const hardMs = options.hardTimeoutMs ?? 20 * 60_000;
  let hardTimedOut = false;
  let timer = setTimeout(abort, idleMs);
  const hardTimer = setTimeout(() => {
    hardTimedOut = true;
    abort();
  }, hardMs);
  const keepAlive = () => { clearTimeout(timer); timer = setTimeout(abort, idleMs); };
  try {
  checkAbort(options.signal);
  const headers: Record<string, string> = {
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };

  if (config.format === "openai") {
    const text = await streamOpenAIChat(config.endpoint, headers, body, controller.signal, keepAlive, options.allowTruncated === true);
    checkAbort(options.signal);
    debugLog("[API] Streaming response completed");
    return text;
  }

  const res = await fetch(config.endpoint, {
    method: "POST",
    signal: controller.signal,
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let code = "";
    try {
      const body = await res.json();
      const candidate = body?.error?.code;
      if (["context_length_exceeded", "insufficient_quota", "rate_limit_exceeded"].includes(candidate)) code = ` (${candidate})`;
    } catch {}
    throw new Error(`API 请求失败 ${res.status}${code}`);
  }

  const data = await res.json();
  checkAbort(options.signal);
  debugLog("[API] Response received");
  return parseLLMResponse(data);
  } catch (error) {
    if (controller.signal.aborted) {
      if (options.signal?.aborted) throw new Error("处理已中止");
      throw new Error(hardTimedOut ? `模型调用超过 ${Math.round(hardMs / 60_000)} 分钟，已中断` : "模型请求超时");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
    options.signal?.removeEventListener("abort", abort);
  }
}

// ─── Test Connection ───

export async function testConnection(apiKey: string): Promise<{ ok: boolean; detail?: string }> {
  try {
    await callLLM("Reply with just 'OK'.", "ping", apiKey, 32, true, { timeoutMs: 45000 });
    return { ok: true };
  } catch (error: any) {
    return { ok: false, detail: error?.message ?? "网络请求失败" };
  }
}
