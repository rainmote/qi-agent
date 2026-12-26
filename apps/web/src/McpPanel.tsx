import { useState } from "react";
import { uiText as t } from "./i18n";
import type { PluginRpc } from "./PluginPanel";
import { previewCodexMcp, type McpEndpoint } from "./mcp-import";

type Server = {
  id: string; connected: boolean; "on-demand": boolean; generation: string | null;
  tools: string[]; selected: string[]; "catalog-stale": boolean; uncertain: boolean; error?: string;
};
type Action = (method: string, params?: Record<string, unknown>) => Promise<void>;

function McpServer({ server, disabled, act }: { server: Server; disabled: boolean; act: Action }) {
  const { id, connected, generation, selected, tools } = server;
  const [draft, setDraft] = useState(selected);
  const control = (action: string) => act("mcp.control", { server: id, action });
  const select = (names: string[]) => act("mcp.select", { server: id, generation, tools: names });
  return <article className="plugin-package">
    <div className="plugin-package-heading"><strong>{id}</strong>
      <span>{connected ? t("已连接") : t("未连接")}</span>
      <span role="status">{t("已开放 {0} / {1}", selected.length, tools.length)}</span>
    </div>
    {server.error && <p role="alert">{server.error}</p>}
    {server.uncertain && <p role="alert">{t("上次调用结果未知，请先核对外部状态再重连。")}</p>}
    {server["catalog-stale"] && <p role="alert">{t("目录已变化，请刷新目录并重新选择。")}</p>}
    {connected && <div className="mcp-tools">
      {tools.map(name => <label key={name}>
        <input type="checkbox" checked={draft.includes(name)} disabled={disabled || server["catalog-stale"]}
          onChange={e => setDraft(e.target.checked ? [...draft, name] : draft.filter(item => item !== name))} />
        <code>{name}</code>
      </label>)}
    </div>}
    <div className="management-actions">
      {connected && <button className="button primary" disabled={disabled || server["catalog-stale"] ||
        (draft.length === selected.length && draft.every(name => selected.includes(name)))}
        onClick={() => void select(draft)}>{t("应用选择")}</button>}
      {!!selected.length && <button className="button ghost" disabled={disabled} onClick={() => void select([])}>{t("撤销全部")}</button>}
      {connected && <button className="button ghost" disabled={disabled} onClick={() => void control("refresh")}>{t("刷新目录")}</button>}
      <button className="button ghost" disabled={disabled} onClick={() => void control(connected ? "disconnect" : generation ? "reconnect" : "connect")}>
        {connected ? t("断开连接") : generation ? t("重连") : t("连接")}</button>
    </div>
  </article>;
}

export function McpPanel({ rpc, readOnly }: { rpc: PluginRpc; readOnly: boolean }) {
  const [source, setSource] = useState("");
  const [preview, setPreview] = useState<McpEndpoint[]>([]);
  const [servers, setServers] = useState<Server[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act: Action = async (method, params = {}) => {
    if (busy || (readOnly && method !== "mcp.status")) return;
    setBusy(true); setError("");
    try {
      const result = await rpc(method, params) as { servers: Server[] };
      setServers(result.servers);
      if (method === "mcp.import") setPreview([]);
    } catch {
      setServers(undefined);
      setError(t("操作未确认，请先重新读取状态。"));
    } finally { setBusy(false); }
  };
  const parse = () => {
    setError(""); setPreview([]);
    try { setPreview(previewCodexMcp(source)); }
    catch { setError(t("配置无效。仅支持最多 32 个独立的 MCP 表和无凭据的 /mcp 地址。")); }
    setSource("");
  };
  return <details className="mcp-panel plugin-package" onToggle={e => {
    if (e.currentTarget.open) void act("mcp.status");
  }}>
    <summary>{t("MCP 配置与工具")}</summary>
    <p>{t("仅粘贴 Codex 的 MCP 表。使用 HTTPS 或本机 HTTP，禁止命令、请求头、密钥和其他字段。预览仅在本页解析。")}</p>
    <label>Codex TOML<textarea rows={4} value={source} autoComplete="off" spellCheck={false} maxLength={65537}
      placeholder={'[mcp_servers.docs]\nurl = "https://docs.example/mcp"'}
      disabled={busy || readOnly} onChange={e => { setSource(e.target.value); setPreview([]); setError(""); }} /></label>
    <div className="management-actions">
      <button className="button ghost" disabled={!source || busy || readOnly} onClick={parse}>{t("预览配置")}</button>
      <button className="button ghost" disabled={busy} onClick={() => void act("mcp.status")}>{t("重新读取状态")}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!!preview.length && <>
      <p>{t("将断开并替换本会话全部 MCP 服务器，不自动连接。")}</p>
      {preview.map(s => <p key={s.id}><strong>{s.id}</strong> <code>{s.url}</code></p>)}
      <div className="management-actions">
        <button className="button primary" disabled={busy || readOnly || !servers} onClick={() => void act("mcp.import", { servers: preview })}>{t("确认替换配置")}</button>
        <button className="button ghost" disabled={busy} onClick={() => setPreview([])}>{t("取消")}</button>
      </div>
    </>}
    {servers && <p>{t("当前服务器")}{servers.map(s => s.id).join(", ") || t("无")}</p>}
    {servers?.some(s => s["on-demand"]) && <p>{t("导入后逐台连接并选择工具。刷新目录或重连将清空选择。工具调用仍需通过审批。")}</p>}
    {servers?.filter(s => s["on-demand"]).map(s => <McpServer key={s.id + "/" + s.generation} server={s} disabled={busy || readOnly} act={act} />)}
  </details>;
}
