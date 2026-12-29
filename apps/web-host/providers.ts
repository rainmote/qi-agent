import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ChatGptLogin, chatGptBaseUrl, fetchChatGptModels, readChatGptLogin } from "./chatgpt-catalog.js";
import { ensurePrivateDirectory, writePrivateFileAtomically } from "./storage.js";

export type ProviderProtocol = "openai-completions" | "openai-responses" | "anthropic-messages"
  | "chatgpt-subscription";
export type ProviderAuthType = "api-key" | "chatgpt-subscription";
export type ProviderAuthStatus = "configured" | "missing" | "invalid" | "expired" | "insecure";

export interface ProviderModelSettings {
  id: string;
  name: string;
  contextWindow?: number;
  thinkingLevels?: Array<"off" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max">;
  defaultThinkingLevel?: "off" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

export interface ProviderSettings {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  models: ProviderModelSettings[];
  builtin?: boolean;
}

export interface PublicProviderSettings extends Omit<ProviderSettings, "apiKey"> {
  apiKeyConfigured: boolean;
  authType: ProviderAuthType;
  authStatus: ProviderAuthStatus;
  authSource?: "settings" | "environment" | "codex-auth-cache";
  authFile?: string;
  modelCatalogError?: string;
}

interface ProviderState {
  version: 1;
  providers: ProviderSettings[];
  chatGptCatalogIdentity?: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
}

export const providerPresets: ProviderPreset[] = [
  { id: "anthropic", name: "Anthropic", protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  { id: "cerebras", name: "Cerebras", protocol: "openai-completions", baseUrl: "https://api.cerebras.ai/v1" },
  { id: "deepseek", name: "DeepSeek", protocol: "openai-completions", baseUrl: "https://api.deepseek.com" },
  { id: "fireworks", name: "Fireworks", protocol: "openai-completions", baseUrl: "https://api.fireworks.ai/inference/v1" },
  { id: "google", name: "Google Gemini", protocol: "openai-completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { id: "groq", name: "Groq", protocol: "openai-completions", baseUrl: "https://api.groq.com/openai/v1" },
  { id: "huggingface", name: "Hugging Face", protocol: "openai-completions", baseUrl: "https://router.huggingface.co/v1" },
  { id: "mistral", name: "Mistral", protocol: "openai-completions", baseUrl: "https://api.mistral.ai/v1" },
  { id: "moonshotai", name: "Moonshot AI", protocol: "openai-completions", baseUrl: "https://api.moonshot.ai/v1" },
  { id: "nvidia", name: "NVIDIA", protocol: "openai-completions", baseUrl: "https://integrate.api.nvidia.com/v1" },
  { id: "openai", name: "OpenAI API", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", name: "OpenRouter", protocol: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "together", name: "Together AI", protocol: "openai-completions", baseUrl: "https://api.together.xyz/v1" },
  { id: "xai", name: "xAI", protocol: "openai-completions", baseUrl: "https://api.x.ai/v1" },
  { id: "zai", name: "Z.AI", protocol: "openai-completions", baseUrl: "https://api.z.ai/api/paas/v4" },
];

const defaultProviders: ProviderSettings[] = [
  {
    id: "openai",
    name: "OpenAI API",
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    builtin: true,
    models: [{ id: "gpt-5.6-sol", name: "gpt-5.6-sol", contextWindow: 128_000,
      thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "medium" }],
  },
  {
    id: "chatgpt",
    name: "ChatGPT 订阅",
    protocol: "chatgpt-subscription",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    builtin: true,
    models: [],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    builtin: true,
    models: [
      { id: "deepseek-flash", name: "deepseek-flash", contextWindow: 1_000_000,
        thinkingLevels: ["off", "low", "high", "max"], defaultThinkingLevel: "off" },
      { id: "deepseek-v4-pro", name: "deepseek-v4-pro", contextWindow: 1_000_000,
        thinkingLevels: ["off", "low", "high", "max"], defaultThinkingLevel: "off" },
    ],
  },
];

const protocols = new Set<ProviderProtocol>([
  "openai-completions", "openai-responses", "anthropic-messages", "chatgpt-subscription",
]);

const builtinNames = new Map(defaultProviders.map((provider) => [provider.id, provider.name]));
const builtinOrder = new Map([["deepseek", 0], ["openai", 1], ["chatgpt", 2]]);

function validateIdentifier(value: string, label: string): string {
  const normalized = value.trim();
  if (!/^[a-z][a-z0-9._-]{1,63}$/.test(normalized)) {
    throw new Error(`${label} 必须以小写字母开头，并且只能包含小写字母、数字、点、下划线或连字符`);
  }
  return normalized;
}

function validateBaseUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value.trim()); }
  catch { throw new Error("API 地址必须是有效 URL"); }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "::1"
    || (isIP(parsed.hostname) === 4 && parsed.hostname.startsWith("127."));
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("API 地址必须使用 HTTPS；本机回环地址可以使用 HTTP");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("API 地址不能包含凭据、查询参数或片段");
  }
  return parsed.toString().replace(/\/$/, "");
}

const environmentBindings: Record<string, { protocols: ProviderProtocol[]; baseUrl: string }> = {
  OPENAI_API_KEY: { protocols: ["openai-responses", "openai-completions"], baseUrl: "https://api.openai.com/v1" },
  DEEPSEEK_API_KEY: { protocols: ["openai-completions"], baseUrl: "https://api.deepseek.com" },
  ANTHROPIC_API_KEY: { protocols: ["anthropic-messages"], baseUrl: "https://api.anthropic.com" },
};

function validateEnvironmentCredential(protocol: ProviderProtocol, baseUrl: string, env?: string): void {
  if (env === undefined) return;
  const binding = environmentBindings[env];
  if (!binding || !binding.protocols.includes(protocol) || baseUrl !== binding.baseUrl) {
    throw new Error("Credential environment binding does not match its canonical endpoint/protocol");
  }
}

async function readPrivateSettings(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0
      || (process.getuid && info.uid !== process.getuid())) {
      throw new Error("Provider credential file must be private and owner-only");
    }
    return await handle.readFile("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error("Refusing a symbolic-link credential file");
    }
    throw error;
  } finally { await handle?.close(); }
}

function normalizeModels(models: ProviderModelSettings[]): ProviderModelSettings[] {
  if (!Array.isArray(models) || models.length === 0) throw new Error("至少添加一个模型");
  const seen = new Set<string>();
  return models.map((model, index) => {
    const id = String(model?.id || "").trim();
    if (!id) throw new Error(`模型 ${index + 1} 缺少 ID`);
    if (seen.has(id)) throw new Error(`模型 ID 重复：${id}`);
    seen.add(id);
    const name = String(model?.name || id).trim() || id;
    const contextWindow = model.contextWindow === undefined ? undefined : Number(model.contextWindow);
    if (contextWindow !== undefined && (!Number.isInteger(contextWindow) || contextWindow <= 0)) {
      throw new Error(`模型 ${id} 的上下文容量无效`);
    }
    const allowedLevels = new Set(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    const thinkingLevels = (model.thinkingLevels?.map(String)
      .filter((level, levelIndex, entries) => allowedLevels.has(level)
        && entries.indexOf(level) === levelIndex)) as ProviderModelSettings["thinkingLevels"];
    const defaultThinkingLevel = model.defaultThinkingLevel;
    if (defaultThinkingLevel && !thinkingLevels?.includes(defaultThinkingLevel)) {
      throw new Error(`模型 ${id} 的默认推力强度不在可选范围内`);
    }
    return { id, name, ...(contextWindow ? { contextWindow } : {}),
      ...(thinkingLevels?.length ? { thinkingLevels } : {}),
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}) };
  });
}

function normalizeProvider(input: ProviderSettings, existing?: ProviderSettings): ProviderSettings {
  const id = validateIdentifier(String(input.id || ""), "Provider ID");
  const protocol = input.protocol;
  if (!protocols.has(protocol)) throw new Error("不支持的 API 协议");
  if (protocol === "chatgpt-subscription" && id !== "chatgpt") {
    throw new Error("ChatGPT 订阅登录只支持内置 chatgpt 提供方");
  }
  const name = builtinNames.get(id) || String(input.name || "").trim();
  if (!name) throw new Error("显示名称不能为空");
  const explicitKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const apiKey = protocol === "chatgpt-subscription" ? undefined : explicitKey || existing?.apiKey;
  const baseUrl = validateBaseUrl(String(input.baseUrl || ""));
  if (apiKey && !explicitKey && baseUrl !== existing?.baseUrl) {
    throw new Error("更换 API 地址时请重新输入密钥");
  }
  if (protocol === "chatgpt-subscription" && baseUrl !== "https://chatgpt.com/backend-api/codex") {
    throw new Error("ChatGPT 订阅凭据只能发送到官方 Codex 接口");
  }
  const apiKeyEnv = protocol === "chatgpt-subscription" ? undefined : input.apiKeyEnv ?? existing?.apiKeyEnv;
  validateEnvironmentCredential(protocol, baseUrl, apiKeyEnv);
  const models = input.models.map((model) => {
    const previous = existing?.models.find((entry) => entry.id === model.id);
    return previous ? { ...previous, ...model } : model;
  });
  return {
    id,
    name,
    protocol,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    models: protocol === "chatgpt-subscription" && models.length === 0 ? [] : normalizeModels(models),
    builtin: Boolean(existing?.builtin || input.builtin),
  };
}

async function publicProvider(provider: ProviderSettings, authFile: string, login?: ChatGptLogin): Promise<PublicProviderSettings> {
  const { apiKey, ...safe } = provider;
  if (provider.protocol === "chatgpt-subscription") {
    const { authStatus } = login ?? await readChatGptLogin(authFile);
    return {
      ...safe,
      apiKeyConfigured: false,
      authType: "chatgpt-subscription",
      authFile,
      authStatus,
      ...(authStatus === "configured" ? { authSource: "codex-auth-cache" as const } : {}),
    };
  }
  const environmentConfigured = Boolean(provider.apiKeyEnv && process.env[provider.apiKeyEnv]);
  return {
    ...safe,
    apiKeyConfigured: Boolean(apiKey || environmentConfigured),
    authType: "api-key",
    authStatus: apiKey || environmentConfigured ? "configured" : "missing",
    ...(apiKey ? { authSource: "settings" as const }
      : environmentConfigured ? { authSource: "environment" as const } : {}),
  };
}

export class ProviderRegistry {
  readonly stateDirectory: string;
  readonly statePath: string;
  readonly codexAuthFile: string;
  #providers = new Map<string, ProviderSettings>();
  #mutations = Promise.resolve();
  #chatGptCatalogIdentity?: string;
  #chatGptCatalogError?: string;
  #catalogRevision = 0;

  constructor(stateDirectory: string, options: { codexAuthFile?: string } = {}) {
    this.stateDirectory = stateDirectory;
    this.statePath = join(stateDirectory, "providers.json");
    const codexHome = String(process.env.CODEX_HOME || "").trim() || join(homedir(), ".codex");
    this.codexAuthFile = options.codexAuthFile || join(codexHome, "auth.json");
  }

  async load(): Promise<void> {
    await ensurePrivateDirectory(this.stateDirectory);
    for (const provider of defaultProviders) this.#providers.set(provider.id, provider);
    try {
      const parsed = JSON.parse(await readPrivateSettings(this.statePath)) as ProviderState;
      this.#chatGptCatalogIdentity = parsed.chatGptCatalogIdentity;
      for (const raw of parsed.providers || []) {
        const existing = this.#providers.get(String(raw.id || ""));
        const provider = normalizeProvider(existing?.builtin
          ? { ...raw, name: existing.name, builtin: true } : raw, existing);
        this.#providers.set(provider.id, provider);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const login = await readChatGptLogin(this.codexAuthFile);
    if (!login.identity || login.identity !== this.#chatGptCatalogIdentity) {
      this.#providers.set("chatgpt", { ...this.#providers.get("chatgpt")!, models: [] });
      this.#chatGptCatalogIdentity = undefined;
    }
    await this.save();
  }

  async list(): Promise<PublicProviderSettings[]> {
    const login = await readChatGptLogin(this.codexAuthFile);
    const providers = [...this.#providers.values()]
      .sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin))
        || (builtinOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (builtinOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER)
        || a.name.localeCompare(b.name));
    return Promise.all(providers.map(provider => publicProvider(provider.id === "chatgpt"
      && login.identity !== this.#chatGptCatalogIdentity ? { ...provider, models: [] } : provider,
    this.codexAuthFile, login).then(value => provider.id === "chatgpt" && this.#chatGptCatalogError
      ? { ...value, modelCatalogError: this.#chatGptCatalogError } : value)));
  }

  async refreshChatGptModels(initial?: ChatGptLogin, signal?: AbortSignal): Promise<PublicProviderSettings> {
    const revision = ++this.#catalogRevision;
    const login = initial ?? await readChatGptLogin(this.codexAuthFile);
    // Network discovery must not hold the settings writer. Recheck login and
    // request ownership inside the writer, including on transport failures.
    let catalog: Awaited<ReturnType<typeof fetchChatGptModels>> | undefined, failure: string | undefined;
    try { catalog = await fetchChatGptModels(this.codexAuthFile, signal, login); }
    catch (error) { failure = (error as Error).message; }
    const currentProvider = async () => (await this.list()).find(provider => provider.id === "chatgpt")!;
    return this.mutate(async () => {
      const current = await readChatGptLogin(this.codexAuthFile);
      if (revision !== this.#catalogRevision || signal?.aborted) return currentProvider();
      const previous = this.#providers.get("chatgpt")!, previousIdentity = this.#chatGptCatalogIdentity;
      const previousError = this.#chatGptCatalogError;
      if (current.identity !== login.identity || current.accessToken !== login.accessToken) {
        catalog = undefined;
        failure = "ChatGPT 登录已变化，请重新刷新模型列表";
      }
      const keep = current.identity && current.identity === previousIdentity;
      const models = catalog?.models ?? (keep ? previous.models : []);
      const identity = catalog?.identity ?? (keep ? previousIdentity : undefined);
      this.#chatGptCatalogError = failure;
      this.#providers.set("chatgpt", { ...previous, models });
      this.#chatGptCatalogIdentity = identity;
      try { await this.save(); }
      catch (error) {
        this.#providers.set("chatgpt", previous); this.#chatGptCatalogIdentity = previousIdentity;
        this.#chatGptCatalogError = previousError; throw error;
      }
      return currentProvider();
    });
  }

  presets(): ProviderPreset[] {
    return providerPresets.filter((preset) => !this.#providers.has(preset.id));
  }

  async upsert(input: ProviderSettings): Promise<PublicProviderSettings> {
    const provider = await this.mutate(async () => {
      const existing = this.#providers.get(String(input.id || "").trim());
      if (existing?.protocol === "chatgpt-subscription" || input.protocol === "chatgpt-subscription") {
        throw new Error("ChatGPT 模型目录由登录账户提供，请刷新模型列表");
      }
      const normalized = normalizeProvider(input, existing);
      this.#providers.set(normalized.id, normalized);
      try {
        await this.save();
        return normalized;
      } catch (error) {
        if (existing) this.#providers.set(existing.id, existing);
        else this.#providers.delete(normalized.id);
        throw error;
      }
    });
    return publicProvider(provider, this.codexAuthFile);
  }

  async remove(id: string): Promise<boolean> {
    return this.mutate(async () => {
      const provider = this.#providers.get(id);
      if (!provider) return false;
      if (provider.builtin) throw new Error("内置提供方不能删除");
      this.#providers.delete(id);
      try {
        await this.save();
        return true;
      } catch (error) {
        this.#providers.set(id, provider);
        throw error;
      }
    });
  }

  async discover(input: { providerId?: string; baseUrl?: string; apiKey?: string }): Promise<ProviderModelSettings[]> {
    const stored = input.providerId ? this.#providers.get(input.providerId) : undefined;
    if (stored?.protocol === "chatgpt-subscription") {
      if (input.apiKey || (input.baseUrl && validateBaseUrl(input.baseUrl) !== chatGptBaseUrl)) {
        throw new Error("ChatGPT 订阅凭据只能发送到官方 Codex 接口");
      }
      return (await fetchChatGptModels(this.codexAuthFile)).models;
    }
    const baseUrl = validateBaseUrl(String(input.baseUrl || stored?.baseUrl || ""));
    const explicitKey = String(input.apiKey || "").trim();
    const storedKey = String(stored?.apiKey || "").trim();
    if (!explicitKey && storedKey && baseUrl !== stored?.baseUrl) {
      throw new Error("更换 API 地址时请重新输入密钥");
    }
    const settingsKey = explicitKey || storedKey;
    if (!settingsKey && stored?.apiKeyEnv) {
      validateEnvironmentCredential(stored.protocol, baseUrl, stored.apiKeyEnv);
    }
    const key = String(settingsKey
      || (stored?.apiKeyEnv ? process.env[stored.apiKeyEnv] : "") || "").trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    timer.unref();
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`获取模型失败（HTTP ${response.status}）`);
      const value = await response.json() as { data?: Array<{ id?: unknown; name?: unknown }> };
      return (value.data || []).flatMap((entry) => {
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        return id ? [{ id, name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id }] : [];
      }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new Error("获取模型超时");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async save(): Promise<void> {
    const state: ProviderState = { version: 1, providers: [...this.#providers.values()],
      ...(this.#chatGptCatalogIdentity ? { chatGptCatalogIdentity: this.#chatGptCatalogIdentity } : {}) };
    await writePrivateFileAtomically(this.statePath,
      `${JSON.stringify(state, null, 2)}\n`);
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#mutations.catch(() => undefined).then(operation);
    this.#mutations = result.then(() => undefined, () => undefined);
    return result;
  }
}
