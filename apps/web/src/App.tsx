import { SessionReview, locateReview } from "./SessionReview";
import type { ReviewItem } from "../../shared/session-review";
import { BackgroundJobs } from "./BackgroundJobs";
import { ComposerStats } from "./ComposerStats";
import { uiText as t } from "./i18n";
import { desktopDirectory } from "./desktop-directory";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { uncertainOperation, type PendingOperation, api, type Bootstrap } from "./api";
import { availableChoice, isModelEntry, modelLabel, readModelChoice, saveModelChoice } from "./model-choice";
import { RequestScope } from "./request-scope";
import { BrandMark } from "./BrandMark";
import { version as webVersion } from "../../../package.json";
import { useComposerPopover, SidebarMenu, ComposerTools, SessionActions, ModelControl, PermissionControl } from "./ComposerControls";
import { useProjectTrust } from "./ProjectTrust";
import { ApprovalPanel, FullAccessDialog, SettingsDialog, WorkspaceDialog } from "./Dialogs";
import { Icon } from "./icons";
import { MenuSurface } from "./MenuSurface";
import { busySubmission, shortcutForEvent, useWebPreferences } from "./web-preferences";
import { shortcutAvailable } from "./shortcut-catalog";
import { ShortcutReference } from "./ShortcutReference";
import { WorkspaceLinkProvider } from "./WorkspaceLinks";
import { resendSource } from "./resend";
import { draftDisabledReason, recoverDraft } from "./draft-recovery";
import type { DurableEvent } from "./types";
import { applyHostEvent, fromSnapshot, prependHistory, staleSnapshot, type Projection } from "./projection";
import { Timeline } from "./Timeline";
import { continuableRun, isContinuationRequest } from "./run-continuation";
import { RunOverview } from "./RunOverview";
import { SubagentMenu, SubagentPanel } from "./SubagentPanel";
import { collapseTiming, foldedReplies, transcriptView, type CollapseTiming, type FoldedReplies, type TranscriptView } from "./transcript-display";
import { Trajectory } from "./Trajectory";
import { WorkspacePanel } from "./WorkspacePanel";
import { DesktopBrowser } from "./DesktopBrowser";
import { TerminalPanel } from "./TerminalPanel";
import { officeCancellationEvent } from "./office-result";
import { corePreview } from "./desktop-edition";
import { ComposerAttachments, ComposerReferences, type AttachmentRef } from "./ComposerAttachments";
import { AutomationPanel } from "./AutomationPanel";
import { OrchestrationPanel } from "./OrchestrationPanel";
import { PluginPanel } from "./PluginPanel";
import type { PluginSlot } from "./PluginSlots";
import type { AgentPresetSummary, ContextStatus, HostEvent, ModelEntry, PolicyStatus, RuntimeStatus, SessionSnapshot, SessionSummary, SubagentStatus, Workspace } from "./types";

type Theme = "dark" | "light" | "system";
type ConversationView = "chat" | "trajectory";
type CommandResult = { output?: unknown; error?: string; ui?: string };
type AgentPresetId = string;
type NavigationMode = "push" | "replace" | "restore";

function workbenchControls(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary, iframe, [tabindex]")]
    .filter(element => element.tabIndex >= 0 && !element.matches(":disabled")
      && !element.closest("[inert], [data-focus-boundary]") && element.getClientRects().length > 0
      && getComputedStyle(element).visibility !== "hidden");
}

function writeNavigation(workspaceId: string | null, sessionId: string | null, mode: NavigationMode) {
  if (!workspaceId || mode === "restore") return;
  const url = new URL(window.location.href);
  const route = new URLSearchParams({ workspace: workspaceId });
  if (sessionId) route.set("session", sessionId);
  url.hash = route.toString();
  if (url.href !== window.location.href) window.history[mode === "push" ? "pushState" : "replaceState"](null, "", url);
}

type SessionIdentity = Pick<SessionSummary, "workspaceId" | "id">;
function sameSession(a?: SessionIdentity | null, b?: SessionIdentity | null) {
  return !!a && !!b && a.workspaceId === b.workspaceId && a.id === b.id;
}

function readNavigation(data: Bootstrap) {
  const route = new URLSearchParams(window.location.hash.slice(1));
  const requestedWorkspace = route.get("workspace");
  const workspaceId = data.workspaces.find(workspace => workspace.id === requestedWorkspace)?.id || data.activeWorkspaceId;
  const sessions = data.catalogs.find(catalog => catalog.workspaceId === workspaceId)?.sessions || [];
  const requestedSession = route.get("session");
  const explicit = route.has("workspace") || route.has("session");
  const session = explicit ? sessions.find(entry => entry.workspaceId === (requestedWorkspace ?? workspaceId)
    && entry.id === requestedSession) : sessions.find(entry => entry.workspaceId === workspaceId);
  return { workspaceId, session, missing: Boolean((requestedWorkspace && requestedWorkspace !== workspaceId) || (requestedSession && !session)) };
}

function sessionAge(at: string | null | undefined): string {
  if (!at) return "";
  const elapsed = Date.now() - Date.parse(at);
  if (!Number.isFinite(elapsed)) return "";
  if (elapsed < 60_000) return t("刚刚");
  if (elapsed < 3_600_000) return t("{0}分钟", Math.floor(elapsed / 60_000));
  if (elapsed < 86_400_000) return t("{0}小时", Math.floor(elapsed / 3_600_000));
  return t("{0}天", Math.floor(elapsed / 86_400_000));
}

function phaseLabel(phase: string) {
  return ({ idle: t("就绪"), model: t("模型响应"), tool: t("执行工具"), retry: t("正在重试"), compacting: t("整理上下文") } as Record<string, string>)[phase] || phase;
}

function resolvedTheme(theme: Theme): "dark" | "light" {
  if (theme !== "system") return theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function commandOutputNotice(output: unknown): string {
  if (typeof output === "string") return output.length > 420 ? `${output.slice(0, 419)}…` : output;
  if (Array.isArray(output)) {
    const names = output.map((entry) => entry && typeof entry === "object" && "name" in entry
      ? String((entry as { name: unknown }).name) : "").filter(Boolean);
    if (names.length) return t("可用命令：{0}{1}", names.slice(0, 12).map((name) => `/${name}`).join("、"), names.length > 12 ? t(" 等 {0} 个", names.length) : "");
  }
  const serialized = JSON.stringify(output);
  return serialized.length > 420 ? `${serialized.slice(0, 419)}…` : serialized;
}

export function matchingCommands(commands: RuntimeStatus["commands"] | undefined, composer: string) {
  if (!commands || !composer.startsWith("/") || /\s/.test(composer)) return [];
  return commands.filter((command) => `/${command.name}`.startsWith(composer)).slice(0, 7);
}

export function selectablePresets(presets: AgentPresetSummary[]): AgentPresetSummary[] {
  return presets.filter((preset) => !preset.broken).sort((left, right) =>
    (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER)
      || left.name.localeCompare(right.name, "zh-CN"));
}

export function defaultPresetId(presets: AgentPresetSummary[]): string | null {
  return presets.find((preset) => preset.id === "standard")?.id || presets[0]?.id || null;
}

export function creatorDraftPresetId(presets: AgentPresetSummary[]): string | null {
  return presets.find((preset) => preset.id === "creator" && !preset.broken)?.id || null;
}

export function PresetSelector({ presets, value, onChange }: {
  presets: AgentPresetSummary[];
  value: AgentPresetId;
  onChange: (value: AgentPresetId) => void;
}) {
  const [open, setOpen] = useState(false);
  const popover = useComposerPopover(open, () => setOpen(false), true, "below");
  const selected = presets.find((preset) => preset.id === value);
  const description = selected ? t("{0}。会话创建后保持不变。", presetDescription(selected)) : undefined;
  return <div className="draft-preset" ref={popover.root} onKeyDown={popover.onKeyDown}>
    <button type="button" className="preset-trigger" ref={popover.trigger} aria-label={t("Agent 模式")} aria-description={description}
      title={description} data-preset-id={value} aria-haspopup="menu" aria-expanded={open} disabled={!presets.length}
      onClick={() => setOpen(value => !value)}><Icon name="bot" /><span>{selected?.name || t("选择模式")}</span><Icon name="chevronDown" /></button>
    {open && <MenuSurface ref={popover.panel} className="composer-popover preset-menu" role="menu" aria-label={t("Agent 模式")}>
      <div className="menu-viewport">{presets.map(preset => <div className="menu-item-wrap" key={preset.id}>
        <button type="button" role="menuitemradio" aria-checked={preset.id === value} data-preset-id={preset.id}
          onClick={() => { popover.dismiss(); if (preset.id !== value) onChange(preset.id); }}>
          <span className="preset-option-copy"><span className="preset-option-name">{preset.name}</span><span className="preset-option-description">{presetDescription(preset)}</span></span>
          {preset.id === value && <Icon name="check" />}
        </button>
      </div>)}</div>
    </MenuSurface>}
  </div>;
}

function presetDescription(preset: AgentPresetSummary): string {
  if (preset.description) return preset.description;
  if (preset.id === "creator") return t("创建、检查并迭代 Agent preset 与运行时能力");
  if (preset.id === "standard") return t("适合编码、分析与日常项目协作");
  return t("使用此 Agent 配置开始新会话");
}

export function WorkspaceSelector({ workspaces, value, onChange, onAdd }: {
  workspaces: Workspace[];
  value: string;
  onChange: (value: string) => void;
  onAdd: () => void;
}) {
  const [open, setOpen] = useState(false);
  const popover = useComposerPopover(open, () => setOpen(false), true, "below");
  const selected = workspaces.find(workspace => workspace.id === value);
  return <div className="workspace-context-row" ref={popover.root} onKeyDown={popover.onKeyDown}>
    <button type="button" ref={popover.trigger} className="workspace-context-select" aria-label={t("选择工作区")} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(value => !value)}><Icon name={selected ? "folderOpen" : "folderClosed"} /><span>{selected?.name || t("选择工作区")}</span><Icon name="chevronDown" /></button>
    {open && <MenuSurface ref={popover.panel} className="composer-popover workspace-menu" role="menu" aria-label={t("工作区")}>
      <div className="menu-viewport">
      {workspaces.map(workspace => <button type="button" role="menuitemradio" aria-checked={workspace.id === value} key={workspace.id}
        onClick={() => { popover.dismiss(); if (workspace.id !== value) onChange(workspace.id); }}><Icon name="folderClosed" /><span>{workspace.name}</span>{workspace.id === value && <Icon name="check" />}</button>)}
      </div>
      <div className="menu-footer"><button type="button" role="menuitem" onClick={() => { popover.dismiss(); onAdd(); }}><Icon name="plus" /><span>{t("添加工作区…")}</span></button></div>
    </MenuSurface>}
  </div>;
}

function Brand({ collapsed = false }: { collapsed?: boolean }) {
  return <div className="brand-identity" aria-label={t("器，qì agent")} title={t("器以载道")}>
    <BrandMark size={24} />{!collapsed && <div className="brand-copy">
      <strong>qì agent</strong><span>Web {webVersion}</span>
    </div>}</div>;
}

export function App() {
  const preferences = useWebPreferences();
  useLayoutEffect(() => {
    document.documentElement.lang = preferences.locale === "en" ? "en" : "zh-CN";
    for (const role of ["text", "code", "terminal"] as const) {
      if (preferences.fontFamilies[role]) document.body.style.setProperty(`--qi-${role}-font`, preferences.fontFamilies[role]);
      else document.body.style.removeProperty(`--qi-${role}-font`);
    }
    document.body.style.setProperty("--qi-code-font-size", `${preferences.codeFontSize}px`);
    document.body.style.setProperty("--qi-terminal-font-size", `${preferences.terminalFontSize}px`);
  }, [preferences]);
  const started = useRef(false);
  const sidebarElement = useRef<HTMLElement>(null);
  const mainElement = useRef<HTMLElement>(null);
  const workbenchElement = useRef<HTMLElement>(null);
  const workbenchReturnFocus = useRef<HTMLElement | null>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const trust = useProjectTrust();
  const stopInFlight = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [stopRequestPending, setStopRequestPending] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const bootstrapNavigation = useRef<{ workspaceId: string | null; sessionId: string | null } | null>(null);
  const [presets, setPresets] = useState<AgentPresetSummary[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<SessionSummary | null>(null);
  const activeIdentity = useRef<SessionIdentity | null>(null);
  activeIdentity.current = activeSession;
  const [draftSession, setDraftSession] = useState<SessionSummary | null>(null);
  const [reviewLocation, setLocation] = useState<{ row: string }>();
  const [projection, setProjection] = useState<Projection | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [subagents, setSubagents] = useState<SubagentStatus | null>(null);
  const [models, setModels] = useState<SessionSnapshot["models"]>(null);
  const [policy, setPolicy] = useState<PolicyStatus | null>(null);
  const [contextStatus, setContextStatus] = useState<ContextStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [viewRevision, setViewRevision] = useState(0);
  const viewScope = useRef(new RequestScope());
  const runtimeRequest = useRef(0);
  const childRequest = useRef(0);
  const navigationScope = useRef(new RequestScope());
  const catalogScopes = useRef(new Map<string, RequestScope>());
  const catalogScope = useCallback((id: string) => {
    if (!catalogScopes.current.has(id)) catalogScopes.current.set(id, new RequestScope());
    return catalogScopes.current.get(id)!;
  }, []);
  const modelScope = useRef(new RequestScope());
  const policyScope = useRef(new RequestScope());
  const captureOperation = () => {
    const view = viewScope.current.capture();
    const navigation = navigationScope.current.capture();
    return () => view() && navigation();
  };
  const [busy, setBusy] = useState(false);
  const continuationInFlight = useRef(false);
  const continuedRuns = useRef(new Set<string>());
  const [pendingOperation, setPendingOperation] = useState<PendingOperation | null>(null);
  const [officeCancellationBusy, setOfficeCancellationBusy] = useState(false);
  useEffect(() => { setOfficeCancellationBusy(false); }, [pendingOperation?.commandId]);
  const [operationMissing, setOperationMissing] = useState(false);
  const openingCursor = useRef<string | undefined>(undefined);
  const [composer, setComposer] = useState("");
  const restoredText = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (composer !== restoredText.current) restoredText.current = null;
  }, [composer]);
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const [uploading, setUploading] = useState(false);
  const [workbench, setWorkbench] = useState<"files" | "browser" | "terminal" | "automation" | "plugins" | "orchestration" | null>(null);
  const [browserNewTabSerial, setBrowserNewTabSerial] = useState(0);
  useEffect(() => {
    const open = () => { setWorkbench("browser"); setBrowserNewTabSerial(value => value + 1); };
    window.addEventListener("qi-browser-new-tab", open);
    return () => window.removeEventListener("qi-browser-new-tab", open);
  }, []);
  const [workbenchModal, setWorkbenchModal] = useState(false);
  const [pluginSlots, setPluginSlots] = useState<PluginSlot[]>([]);
  const [commandIndex, setCommandIndex] = useState(0);
  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const [pendingThinking, setPendingThinking] = useState<string | null>(null);
  const [pendingPolicy, setPendingPolicy] = useState<PolicyStatus["mode"] | null>(null);
  const [pendingPreset, setPendingPreset] = useState<AgentPresetId>("standard");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    (localStorage.getItem("qi-agent.sidebar") || localStorage.getItem("dao.sidebar")) === "collapsed");
  const [mobileSidebar, setMobileSidebar] = useState(false);
  useEffect(() => {
    if (!mobileSidebar) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const main = mainElement.current;
    if (main) main.inert = true;
    sidebarElement.current?.querySelector<HTMLElement>(".sidebar-toggle")?.focus();
    const width = window.matchMedia("(max-width: 1023px)");
    const resize = () => { if (!width.matches) setMobileSidebar(false); };
    width.addEventListener("change", resize);
    return () => {
      if (main) main.inert = false;
      width.removeEventListener("change", resize);
      if (opener?.isConnected) opener.focus();
    };
  }, [mobileSidebar]);
  useEffect(() => {
    if (!workbench || !workspaceId || !workbenchElement.current) return;
    const panel = workbenchElement.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    workbenchReturnFocus.current = opener;
    const main = mainElement.current, sidebar = sidebarElement.current;
    const wasMainInert = main?.inert ?? false, wasSidebarInert = sidebar?.inert ?? false;
    const width = window.matchMedia("(max-width: 600px)");
    const focusFirst = () => workbenchControls(panel)[0]?.focus();
    const keepFocus = () => {
      if (!width.matches || !panel.isConnected || panel.closest("[inert]")) return;
      const active = document.activeElement;
      if (!panel.contains(active) && !active?.closest('[role="menu"], [role="listbox"], [role="dialog"][aria-modal="true"]')) focusFirst();
    };
    const resize = () => {
      setWorkbenchModal(width.matches);
      if (main) main.inert = width.matches || wasMainInert;
      if (sidebar) sidebar.inert = width.matches || wasSidebarInert;
    };
    resize(); width.addEventListener("change", resize);
    focusFirst();
    // Async listings can disable or remove the focused control between key presses.
    const changes = new MutationObserver(keepFocus);
    changes.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden"] });
    document.addEventListener("focusin", keepFocus);
    return () => {
      changes.disconnect(); document.removeEventListener("focusin", keepFocus);
      width.removeEventListener("change", resize);
      if (main) main.inert = wasMainInert;
      if (sidebar) sidebar.inert = wasSidebarInert;
      const target = workbenchReturnFocus.current;
      workbenchReturnFocus.current = null;
      if (target?.isConnected && !target.closest("[inert]")) target.focus();
    };
  }, [workbench, workspaceId]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialFocus, setSettingsInitialFocus] = useState<string>();
  useEffect(() => { if (!settingsOpen) setSettingsInitialFocus(undefined); }, [settingsOpen]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false), shortcutsReturnToSettings = useRef(false);
  const [fileRequest, setFileRequest] = useState<{ path: string; serial: number; scope: string } | null>(null);
  const fileSerial = useRef(0);
  const openShortcuts = (fromSettings = false) => {
    shortcutsReturnToSettings.current = fromSettings; setSettingsOpen(false); setShortcutsOpen(true);
  };
  const closeShortcuts = () => {
    setShortcutsOpen(false);
    if (shortcutsReturnToSettings.current) {
      shortcutsReturnToSettings.current = false; setSettingsInitialFocus("[data-shortcuts-trigger]"); setSettingsOpen(true);
    }
  };
  useEffect(() => { if (workbench !== "files") setFileRequest(null); }, [workbench]);
  const [returnToSettings, setReturnToSettings] = useState(false);
  const [stepsView, setStepsView] = useState<TranscriptView>(() => transcriptView(localStorage.getItem("qi-agent.transcript-view")));
  const [repliesAfterCollapse, setRepliesAfterCollapse] = useState<FoldedReplies>(() => foldedReplies(localStorage.getItem("qi-agent.folded-replies")));
  const [stepsCollapseTiming, setStepsCollapseTiming] = useState<CollapseTiming>(() => collapseTiming(localStorage.getItem("qi-agent.collapse-timing")));
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);
  const [desktopWorkspacePath, setDesktopWorkspacePath] = useState<string | null>(null);
  useEffect(() => {
    const selected = (event: Event) => {
      const path = desktopDirectory((event as CustomEvent<unknown>).detail);
      if (path) { setDesktopWorkspacePath(path); setWorkspaceDialogOpen(true); }
    };
    window.addEventListener("qi-desktop-directory", selected);
    return () => window.removeEventListener("qi-desktop-directory", selected);
  }, []);
  useEffect(() => { if (!workspaceDialogOpen) setDesktopWorkspacePath(null); }, [workspaceDialogOpen]);
  const [fullAccessDialogOpen, setFullAccessDialogOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"recent" | "name">("recent");
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [sessionMenu, setSessionMenu] = useState<SessionIdentity | null>(null);
  const [failedCatalog, setFailedCatalog] = useState<string | null>(null);
  const [conversationView, setConversationView] = useState<ConversationView>("chat");
  const [theme, setTheme] = useState<Theme>(() =>
    ((localStorage.getItem("qi-agent.theme") || localStorage.getItem("dao.theme")) as Theme | null)
      || "system");
  const [resolving, setResolving] = useState(false);
  const approvalInFlight = useRef<string | null>(null);
  const [approvalError, setApprovalError] = useState<{ key: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => { setAttachments([]); setUploading(false); setWorkbench(null); }, [workspaceId, activeSession?.id]);
  useEffect(() => {
    let active = true; setPluginSlots([]);
    if (activeSession) void api.rpc<{ slots: PluginSlot[] }>(activeSession.id, "plugins.ui-slots", {}, activeSession.workspaceId)
      .then(result => { if (active && Array.isArray(result.slots)) setPluginSlots(result.slots); }).catch(() => undefined);
    return () => { active = false; };
  }, [workspaceId, activeSession?.id, workbench]);

  // Review belongs to the active workspace, independent of the sidebar filter.
  const reviewSessions = bootstrap?.catalogs.find(catalog => catalog.workspaceId === workspaceId)?.sessions;
  const workspaceGroups = useMemo(() => {
    if (!bootstrap) return [];
    const needle = search.trim().toLocaleLowerCase();
    const catalogs = new Map(bootstrap.catalogs.map(catalog => [catalog.workspaceId, catalog.sessions]));
    return bootstrap.workspaces.map(workspace => {
      const sessions = (catalogs.get(workspace.id) || []).filter(session => session.workspaceId === workspace.id &&
        (!needle || `${session.name || ""} ${session.label || ""}`.toLocaleLowerCase().includes(needle)));
      sessions.sort(sortBy === "name"
        ? (a, b) => String(a.name).localeCompare(String(b.name), "zh-CN")
        : (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { workspace, sessions };
    }).filter(group => !needle || group.sessions.length);
  }, [bootstrap, search, sortBy]);
  const runSummary = useMemo(() => {
    const durationMs = projection?.summary.durationMs || 0;
    const timing = durationMs > 0 ? t("工具累计耗时 {0}s · ", (durationMs / 1_000).toFixed(1)) : "";
    return t("{0}{1} 条轨迹", timing, projection?.events.length || 0);
  }, [projection?.summary, projection?.events.length, preferences.locale]);

  const flashNotice = useCallback((message: string, timeout = 4_000) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      setNotice(null); noticeTimer.current = null;
    }, timeout);
  }, []);

  const showError = useCallback((error: unknown) => {
    const session = activeIdentity.current;
    if (uncertainOperation(error) && session) {
      setPendingOperation(api.pendingOperation(session.id, session.workspaceId));
      setOperationMissing(false);
    }
    flashNotice(error instanceof Error ? error.message : t("操作失败"), 5_000);
  }, [flashNotice]);

  useEffect(() => () => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
  }, []);

  useEffect(() => {
    const apply = () => {
      document.body.dataset.theme = resolvedTheme(theme);
      const fontSize = Number(localStorage.getItem("qi-agent.content-font-size"));
      if (Number.isInteger(fontSize) && fontSize >= 10 && fontSize <= 22) document.body.style.setProperty("--qi-content-font-size", `${fontSize}px`);
    };
    apply();
    localStorage.setItem("qi-agent.theme", theme);
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [theme]);

  const loadRuntime = useCallback(async (session: SessionIdentity) => {
    const { id, workspaceId } = session;
    // A delayed command continuation for another session must not invalidate
    // the active session's newer read by advancing its request generation.
    if (!sameSession(activeIdentity.current, session)) return;
    const request = ++runtimeRequest.current;
    const children = ++childRequest.current;
    const current = viewScope.current.capture();
    const policyCurrent = policyScope.current.capture();
    const fallbackPolicy: PolicyStatus = {
      // Workers that predate policy.status still use agent.edn's shipped
      // :allow default. Keep their composer truthful while they age out.
      mode: "allow",
      modes: [
        { id: "deny", label: "Read Only" },
        { id: "ask", label: "Workspace Write" },
        { id: "allow", label: "Full Access" },
      ],
    };
    const [runtimeStatus, subagentStatus, policyStatus, context] = await Promise.all([
      api.rpc<RuntimeStatus>(id, "runtime.status", {}, workspaceId),
      api.rpc<SubagentStatus>(id, "subagent.status", {}, workspaceId),
      api.rpc<PolicyStatus>(id, "policy.status", {}, workspaceId).catch(() => fallbackPolicy),
      api.rpc<ContextStatus | null>(id, "context.status", {}, workspaceId).catch(() => null),
    ]);
    if (!current() || !sameSession(activeIdentity.current, session) || request !== runtimeRequest.current) return;
    setRuntime(runtimeStatus);
    if (context) setContextStatus(current => current || context);
    if (children === childRequest.current) setSubagents(subagentStatus);
    if (policyCurrent()) setPolicy(policyStatus);
  }, []);

  const showDraftModels = useCallback((catalog: SessionSnapshot["models"], choice = readModelChoice(), effort: string | null = null) => {
    const preferred = availableChoice(catalog?.providers || [], choice);
    const selected = preferred || catalog?.current;
    setModels(catalog);
    setPendingModel(selected?.id || null);
    setPendingThinking(effort && preferred?.["thinking-levels"]?.includes(effort) ? effort : selected?.["thinking-level"] || null);
  }, []);

  const rememberModel = (entry: ModelEntry) => {
    try { saveModelChoice(entry); }
    catch { flashNotice(t("浏览器未能保存模型选择")); }
  };

  const confirmModel = (selected: ModelEntry) => {
    setModels(catalog => catalog ? { ...catalog, current: selected,
      providers: catalog.providers.map(entry => entry.id === selected.id ? selected : entry) } : catalog);
    setPendingModel(selected.id);
    setPendingThinking(selected["thinking-level"] || null);
    flashNotice(t("已切换到 {0}", modelLabel(selected)));
    rememberModel(selected);
  };

  const acceptSnapshot = useCallback((snapshot: SessionSnapshot, switchingWorkspace = false) => {
    const prior = switchingWorkspace ? null : latestDraft.current.projection;
    if (staleSnapshot(snapshot, prior)) return;
    if (prior?.sessionId === snapshot.session_id && snapshot.history && prior.history &&
        snapshot.history.generation !== prior.history.generation) {
      ++childRequest.current;
      setSubagents(null);
      setLocation(undefined);
      if (activeIdentity.current) void loadRuntime(activeIdentity.current).catch(showError);
    }
    setProjection(current => fromSnapshot(snapshot, switchingWorkspace ? null : current));
    setModels(snapshot.models);
    setPolicy(snapshot.policy || null);
    setContextStatus(snapshot.context || null);
    setPendingModel(snapshot.models?.current?.id || null);
    setPendingThinking(snapshot.models?.current?.["thinking-level"] || null);
    setPendingPolicy(snapshot.policy?.mode || null);
    trust.setStatus(snapshot.trust || null);
  }, [loadRuntime, showError]);

  const acceptOpen = useCallback((session: SessionSummary, snapshot: SessionSnapshot, eventCursor?: string, navigation: NavigationMode = "push") => {
    trust.reset(); stopInFlight.current = false; setStopping(false); setStopRequestPending(false); setStopError(null);
    setLocation(undefined);
    setFailedCatalog(null);
    openingCursor.current = eventCursor;
    setPendingOperation(api.pendingOperation(session.id, session.workspaceId));
    setOperationMissing(false);
    viewScope.current.advance();
    setViewRevision((revision) => revision + 1);
    setBusy(false); setResolving(false); setFullAccessDialogOpen(false);
    setRuntime(null); setSubagents(null);
    // An unedited recovery belongs only to its source conversation.
    if (workspaceId !== session.workspaceId || (!sameSession(activeIdentity.current, session) && restoredText.current !== null)) {
      setComposer("");
      restoredText.current = null;
    }
    activeIdentity.current = session;
    setActiveSession(session);
    setDraftSession(null);
    setWorkspaceId(session.workspaceId);
    acceptSnapshot(snapshot, workspaceId !== session.workspaceId);
    setMobileSidebar(false);
    setSessionMenu(null);
    setNotice(null);
    setConversationView("chat");
    // A confirmed create/fork must be restorable before the slower catalog
    // refresh returns. Only register it inside an already allowed workspace.
    catalogScope(session.workspaceId).advance();
    setBootstrap(current => {
      if (!current?.workspaces.some(workspace => workspace.id === session.workspaceId)) return current;
      const catalog = current.catalogs.find(catalog => catalog.workspaceId === session.workspaceId);
      const nextCatalog = { workspaceId: session.workspaceId, sessions: catalog?.sessions.some(entry => entry.id === session.id)
        ? catalog.sessions.map(entry => entry.id === session.id ? session : entry)
        : [session, ...(catalog?.sessions || [])] };
      return { ...current, catalogs: catalog ? current.catalogs.map(entry => entry === catalog ? nextCatalog : entry)
        : [...current.catalogs, nextCatalog] };
    });
    writeNavigation(session.workspaceId, session.id, navigation);
    const current = viewScope.current.capture();
    void loadRuntime(session).catch((error) => { if (current()) showError(error); });
  }, [acceptSnapshot, loadRuntime, showError, catalogScope, workspaceId]);

  const openReview = async (item: ReviewItem) => {
    if (workspaceId !== item.workspaceId) return;
    const current = navigationScope.current.advance();
    setBusy(true);
    try {
      const opened = await api.openSession(item.sessionId, item.workspaceId);
      if (!current()) return;
      if (opened.session.workspaceId !== item.workspaceId || opened.session.id !== item.sessionId || opened.snapshot.session_id !== item.sessionId)
        throw new Error(t("会话已不可用"));
      const located = await locateReview(item, opened.snapshot, current);
      if (!current() || staleSnapshot(located.snapshot, latestDraft.current.projection)) throw new Error(t("记录已变化，请刷新后重试。"));
      acceptOpen(opened.session, located.snapshot, opened.eventCursor);
      setWorkbench(null);
      setLocation({ row: located.row });
      if (item.state === "unknown") flashNotice(t("旧记录 #{0} 缺少可验证的运行信息。", item.seq));
      if (item.state === "approval" && !located.row) requestAnimationFrame(() => {
        if (current()) document.querySelector<HTMLElement>(".approval-panel .approval-detail")?.focus();
      });
    } catch (error) { if (current()) showError(error); }
    finally { if (current()) setBusy(false); }
  };

  const openSession = useCallback(async (session: SessionSummary, navigation: NavigationMode = "push", initialRouteCurrent?: () => boolean) => {
    const current = navigationScope.current.advance();
    trust.reset();
    setBusy(true);
    try {
      const opened = await api.openSession(session.id, session.workspaceId);
      if (current() && (!initialRouteCurrent || initialRouteCurrent())) {
        if (!sameSession(opened.session, session) || opened.snapshot.session_id !== session.id) throw new Error(t("会话已不可用"));
        acceptOpen(opened.session, opened.snapshot, opened.eventCursor, navigation);
      }
    } catch (error) { if (current()) showError(error); }
    finally { if (current()) setBusy(false); }
  }, [acceptOpen, showError]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void Promise.all([api.bootstrap(), api.listPresets()]).then(([data, discovered]) => {
      const available = selectablePresets(discovered);
      const initialPreset = defaultPresetId(available);
      if (!initialPreset) throw new Error(t("没有可用的 Agent 模式"));
      setBootstrap(data);
      setPresets(available);
      setPendingPreset(initialPreset);
      const route = readNavigation(data);
      bootstrapNavigation.current = { workspaceId: route.workspaceId, sessionId: route.session?.id || null };
      setWorkspaceId(route.workspaceId);
      if (route.session) void openSession(route.session, "replace", () => {
        const current = readNavigation(data);
        return !current.missing && current.workspaceId === route.workspaceId && current.session?.id === route.session?.id;
      });
      else {
        writeNavigation(route.workspaceId, null, "replace");
        const saved = readModelChoice();
        if (saved) {
          const source = data.catalogs.find(catalog => catalog.workspaceId === route.workspaceId)?.sessions[0];
          if (source) {
            const current = captureOperation(), modelCurrent = modelScope.current.capture();
            void api.rpc<SessionSnapshot["models"]>(source.id, "model.list", {}, source.workspaceId).then(catalog => {
              if (current() && modelCurrent()) showDraftModels(catalog);
            }).catch(error => { if (current()) showError(error); });
          } else showDraftModels({ current: saved, providers: [saved] });
        }
      }
      if (route.missing) flashNotice(t("历史位置中的会话或工作区已不可用，请重新选择。"), 8_000);
    }).catch(showError);
  }, [loadRuntime, openSession, showError, flashNotice, showDraftModels]);

  useEffect(() => {
    if (!activeSession) { setConnected(false); return; }
    setConnected(false);
    let disposed = false;
    const view = viewScope.current.capture();
    const currentSession = () => !disposed && view() && sameSession(activeIdentity.current, activeSession);
    const close = api.events(activeSession.id, (event: HostEvent) => {
      if (!currentSession()) return;
      setProjection((current) => current ? applyHostEvent(current, event) : current);
      if (event.durable && event.event === "session/name" && typeof event.data?.name === "string") {
        const name = String(event.data.name);
        setActiveSession(current => current && sameSession(current, activeSession) ? { ...current, name } : current);
        setBootstrap((current) => current ? { ...current, catalogs: current.catalogs.map(catalog => catalog.workspaceId !== activeSession.workspaceId ? catalog : ({
          ...catalog,
          sessions: catalog.sessions.map(session => sameSession(session, activeSession)
            ? { ...session, name }
            : session),
        })) } : current);
      }
      if (event.durable && event.event === "session/clear") {
        ++childRequest.current;
        setSubagents(null);
        setLocation(undefined);
      }
      if (event.event?.startsWith("subagent/")) {
        const request = ++childRequest.current;
        void api.rpc<SubagentStatus>(activeSession.id, "subagent.status", {}, activeSession.workspaceId)
          .then((status) => { if (currentSession() && request === childRequest.current) setSubagents(status); }).catch(() => undefined);
      }
      if (event.event === "agent/state" && event.data?.phase === "idle") {
        void loadRuntime(activeSession).catch(() => undefined);
      }
      if (event.durable && ["message", "context/snapshot", "session/compaction", "session/clear"]
        .includes(event.event || "")) {
        void api.rpc<ContextStatus>(activeSession.id, "context.status", {}, activeSession.workspaceId)
          .then((status) => { if (currentSession()) setContextStatus(status); }).catch(() => undefined);
      }
    }, (status) => { if (currentSession()) setConnected(status); }, (snapshot) => {
      if (currentSession() && snapshot.session_id === activeSession.id) acceptSnapshot(snapshot);
    }, (message) => { if (currentSession()) flashNotice(message, 12_000); }, openingCursor.current, activeSession.workspaceId);
    return () => { disposed = true; close(); };
  }, [activeSession?.workspaceId, activeSession?.id, viewRevision, acceptSnapshot, flashNotice, loadRuntime]);

  useEffect(() => {
    if (conversationView === "trajectory") timeline.current?.scrollTo({ top: 0 });
  }, [activeSession?.id, conversationView]);

  const refreshCatalog = useCallback(async (targetWorkspace = workspaceId) => {
    if (!targetWorkspace) return;
    const current = catalogScope(targetWorkspace).advance();
    const view = viewScope.current.capture();
    let next: SessionSummary[];
    try { next = await api.listSessions(targetWorkspace); }
    catch {
      if (current() && view()) setFailedCatalog(targetWorkspace);
      return;
    }
    if (current() && view()) setFailedCatalog(failed => failed === targetWorkspace ? null : failed);
    if (!current()) return;
    setBootstrap((data) => current() && data?.workspaces.some(workspace => workspace.id === targetWorkspace)
      ? { ...data, catalogs: data.catalogs.map((catalog) =>
        catalog.workspaceId === targetWorkspace ? { ...catalog, sessions: next } : catalog) } : data);
  }, [workspaceId, catalogScope]);

  const resetSessionView = useCallback((targetWorkspace: string | null, navigation: NavigationMode = "push") => {
    trust.reset(); stopInFlight.current = false; setStopping(false); setStopRequestPending(false); setStopError(null);
    navigationScope.current.advance();
    const current = viewScope.current.advance();
    setBusy(false); setResolving(false); setFullAccessDialogOpen(false);
    setFailedCatalog(null);
    const sameWorkspace = targetWorkspace === workspaceId;
    const savedModel = readModelChoice();
    const savedCatalog = savedModel && { current: savedModel, providers: [savedModel] };
    showDraftModels(sameWorkspace ? models : savedCatalog, savedModel);
    setPendingPolicy(sameWorkspace ? policy?.mode || null : null);
    if (!sameWorkspace) { setRuntime(null); setPolicy(null); }
    setSessionMenu(null);
    setPendingPreset(defaultPresetId(presets) || "standard");
    activeIdentity.current = null;
    setPendingOperation(null); setOperationMissing(false);
    setActiveSession(null); setDraftSession(null); setProjection(null); setConnected(false); setSubagents(null); setContextStatus(null);
    setWorkspaceId(targetWorkspace);
    writeNavigation(targetWorkspace, null, navigation);
    setComposer(""); setAttachments([]); setWorkbench(null); setCommandIndex(0); setDetailsOpen(false); setMobileSidebar(false); setConversationView("chat");
    const modelCurrent = modelScope.current.capture();
    const policyCurrent = policyScope.current.capture();
    const source = sameWorkspace ? activeSession
      : bootstrap?.catalogs.find(catalog => catalog.workspaceId === targetWorkspace)?.sessions[0];
    if (source) {
      void Promise.all([
        api.rpc<RuntimeStatus>(source.id, "runtime.status", {}, source.workspaceId),
        api.rpc<{ current: ModelEntry | null; providers: ModelEntry[] }>(source.id, "model.list", {}, source.workspaceId),
        api.rpc<PolicyStatus>(source.id, "policy.status", {}, source.workspaceId),
      ]).then(([nextRuntime, nextModels, nextPolicy]) => {
        if (!current()) return;
        setRuntime(nextRuntime);
        if (modelCurrent()) showDraftModels(nextModels);
        if (policyCurrent()) { setPolicy(nextPolicy); setPendingPolicy(nextPolicy.mode); }
      }).catch((error) => { if (current()) showError(error); });
    }
  }, [bootstrap, workspaceId, models, policy, presets, activeSession, showError, showDraftModels]);
  const startNewSession = () => resetSessionView(workspaceId);
  const openWorkspaceDraft = (id: string) => {
    if (activeSession || id !== workspaceId) resetSessionView(id);
    else setMobileSidebar(false);
    requestAnimationFrame(() => composerInput.current?.focus());
  };

  useEffect(() => {
    if (!bootstrap) return;
    const restore = () => {
      const route = readNavigation(bootstrap);
      setSettingsOpen(false); setWorkspaceDialogOpen(false);
      if (route.session) void openSession(route.session, route.missing ? "replace" : "restore");
      else resetSessionView(route.workspaceId, route.missing ? "replace" : "restore");
      if (route.missing) flashNotice(t("历史位置中的会话或工作区已不可用，请重新选择。"), 8_000);
    };
    window.addEventListener("popstate", restore);
    // Navigation may arrive after bootstrap picked a route but before this
    // first subscription. Reconcile once, using the same allowed-route path.
    const initial = bootstrapNavigation.current;
    bootstrapNavigation.current = null;
    if (initial) {
      const route = readNavigation(bootstrap);
      if (route.missing || route.workspaceId !== initial.workspaceId || (route.session?.id || null) !== initial.sessionId) restore();
    }
    return () => window.removeEventListener("popstate", restore);
  }, [bootstrap, openSession, resetSessionView, flashNotice]);

  const startCreatorDraft = () => {
    const creator = creatorDraftPresetId(presets);
    if (!creator) return;
    startNewSession();
    setPendingPreset(creator);
    setComposer(t("帮我创建一个自定义 Agent preset。请先加载 creating-agent-presets skill 并调用 preset_guide，再检查现有模式并从合适的基础模式复制。"));
    requestAnimationFrame(() => composerInput.current?.focus());
  };

  const loadHistory = async () => {
    const history = projection?.history;
    if (!activeSession || !history?.more) return;
    const current = viewScope.current.capture();
    try {
      const page = await api.rpc<import("./history").HistoryPage>(activeSession.id, "session.events",
        { before: history.before, generation: history.generation, limit: 200 }, activeSession.workspaceId);
      if (current()) setProjection(value => value && prependHistory(value, page));
    } catch (error) { if (current()) showError(error); }
  };

  const refreshSnapshot = async (session: SessionIdentity) => {
    if (!sameSession(activeIdentity.current, session)) return;
    const { id, workspaceId } = session;
    const current = viewScope.current.capture();
    const prior = latestDraft.current.projection;
    const snapshot = await api.rpc<SessionSnapshot>(id, "session.snapshot", { limit: 200 }, workspaceId);
    if (!current() || !sameSession(activeIdentity.current, session) || snapshot.session_id !== id) return;
    if (staleSnapshot(snapshot, latestDraft.current.projection)) return;
    setProjection(live => {
      // A review RPC can finish after newer SSE notifications. Preserve just
      // those live facts, never carry revision counters across a fresh open.
      const next = fromSnapshot(snapshot, live);
      if (!live || live.sessionId !== id || live === prior || next === live
        || live.history?.generation !== next.history?.generation) return next;
      if (live.stateRevision !== prior?.stateRevision && live.stateRevision != null
        && next.stateRevision != null && live.stateRevision > next.stateRevision) {
        next.state = live.state;
        next.stateRevision = live.stateRevision;
      }
      if (live.interactionRevisions !== prior?.interactionRevisions && next.snapshotInteractionRevision != null
        && [...live.interactionRevisions.values()].some(value => value > next.snapshotInteractionRevision!)) {
        next.interactions = live.interactions;
        next.interactionRevisions = live.interactionRevisions;
        next.snapshotInteractionRevision = live.snapshotInteractionRevision;
      }
      return next;
    });
    setContextStatus(snapshot.context || null);
    trust.setStatus(snapshot.trust || null);
  };

  const origin = useMemo(() => {
    if (projection?.history) return projection.history.origin?.id;
    const events = projection?.events ?? [];
    for (let i = events.length - 1; i >= 0; i--)
      if (events[i].type === "session/clear" || events[i].type === "session/fork") return events[i].id;
  }, [projection?.history, projection?.events]);
  useEffect(() => {
    const operation = pendingOperation;
    const identity = operation?.params.resend as { generation?: string } | undefined;
    if (!operation || !identity || !origin || identity.generation === origin
      || operation.sessionId !== projection?.sessionId || activeSession?.id !== operation.sessionId || activeSession.workspaceId !== operation.workspaceId) return;
    let current = true;
    // A live clear, reload or reconnect triggers a read only. Until the server
    // proves the old generation ended, the uncertain operation stays locked.
    void api.retireIfCleared(operation).then(result => {
      if (current && result.status === "retired") {
        setPendingOperation(api.pendingOperation(operation.sessionId, operation.workspaceId));
        setOperationMissing(false);
      }
    }).catch(() => { /* Offline: retain the manual check and retry the read on reconnect. */ });
    return () => { current = false; };
  }, [activeSession?.workspaceId, activeSession?.id, projection?.sessionId, pendingOperation, origin, connected]);
  const retired = useMemo(() => activeSession ? api.retiredResends(activeSession.id, activeSession.workspaceId) : [],
    [activeSession?.workspaceId, activeSession?.id, pendingOperation]);
  const restoreBlocked = busy || uploading || stopping || !!pendingOperation;
  const restoring = useRef(false);
  const latestDraft = useRef({ composer, attachments, projection, restoreBlocked });
  useLayoutEffect(() => { latestDraft.current = { composer, attachments, projection, restoreBlocked }; });
  const restoreQueued = async (event: DurableEvent) => {
    if (restoring.current || restoreBlocked || !workspaceId || !projection || projection.sessionId !== activeSession?.id
      || draftDisabledReason(projection, event)) return;
    const current = captureOperation();
    const eligible = () => {
      const latest = latestDraft.current;
      return current() && !latest.restoreBlocked && latest.composer === composer && latest.attachments === attachments
        && latest.projection && !draftDisabledReason(latest.projection, event);
    };
    restoring.current = true;
    try {
      const draft = await recoverDraft(event.data.message, workspaceId);
      if (!eligible() || (composer === draft.text && attachments.length === draft.files.length
        && attachments.every((file, index) => file.id === draft.files[index].id))) return;
      if ((composer || attachments.length) && !window.confirm(t("用未发送的消息和附件替换当前草稿？"))) return;
      restoredText.current = draft.text;
      setComposer(draft.text);
      setAttachments(draft.files);
      composerInput.current?.focus();
    } catch (error) {
      if (eligible()) flashNotice(error instanceof Error ? error.message : t("操作失败"), 12_000);
    } finally { restoring.current = false; }
  };

  const send = async (mode: "auto" | "queue" | "steer" = "auto") => {
    if ((!composer.trim() && !attachments.length) || busy || uploading || stopping || !workspaceId || pendingOperation || projection?.interactions.length) return;
    let current = captureOperation();
    const message = composer.trim();
    const running = Boolean(projection?.state.phase && projection.state.phase !== "idle");
    const delivery = mode === "auto" ? busySubmission(preferences.busyEnter, running) : running ? mode : "auto";
    const selectedAttachments = attachments;
    if (message.startsWith("/") && selectedAttachments.length) { flashNotice(t("命令不能携带附件，请先发送附件或移除附件。")); return; }
    setBusy(true);
    let session = activeSession || draftSession;
    let messageSubmitted = false;
    try {
      if (session && session.workspaceId !== workspaceId) throw new Error(t("会话已不可用"));
      // Freeze selected source text before journaling a mutation, so retries use identical content.
      const expanded = /@(file|session):"/.test(message) ? await api.resolveReferences(workspaceId, message) : message;
      if (!current()) return;
      const content = selectedAttachments.length ? [...(expanded ? [{ type: "text", text: expanded }] : []), ...selectedAttachments] : expanded;
      const requestedModel = models?.providers.find(entry => entry.id === pendingModel) || readModelChoice();
      if (!activeSession && session && session.presetId !== pendingPreset) {
        await api.archiveSession(session.id, session.workspaceId);
        if (!current()) return;
        session = null;
        setDraftSession(null);
      }
      if (!session) {
        const created = await api.createSession(workspaceId, undefined, pendingPreset);
        if (!current()) return;
        if (created.session.workspaceId !== workspaceId || created.snapshot.session_id !== created.session.id) throw new Error(t("会话已不可用"));
        session = created.session;
        setDraftSession(session);
        showDraftModels(created.snapshot.models, requestedModel, pendingThinking);
        setPolicy(created.snapshot.policy || null);
      }
      // Check the worker's effective store/profile, before commands or model work.
      if (!await trust.check(session, current) || !current()) return;
      if (!activeSession) {
        // A previous send may have switched the draft worker before a later operation failed.
        const draftCatalog = await api.rpc<SessionSnapshot["models"]>(session.id, "model.list", {}, session.workspaceId);
        if (!current()) return;
        const selected = availableChoice(draftCatalog?.providers || [], requestedModel);
        if (selected && selected.id !== draftCatalog?.current?.id) {
          await api.rpc(session.id, "model.select", { provider: selected.id }, session.workspaceId);
          if (!current()) return;
        }
        if (pendingThinking && selected?.["thinking-levels"]?.includes(pendingThinking)
          && pendingThinking !== selected["thinking-level"]) {
          await api.rpc(session.id, "model.thinking.select", { level: pendingThinking }, session.workspaceId);
          if (!current()) return;
        }
        if (pendingPolicy) await api.rpc(session.id, "policy.select", { mode: pendingPolicy }, session.workspaceId);
        if (!current()) return;
        const snapshot = await api.rpc<SessionSnapshot>(session.id, "session.snapshot", { limit: 200 }, session.workspaceId);
        if (!current()) return;
        if (snapshot.session_id !== session.id) throw new Error(t("会话已不可用"));
        acceptOpen(session, snapshot);
        current = captureOperation();
        setBusy(true);
        // acceptOpen already registered the session. Listing is independent of dispatch.
        void refreshCatalog(workspaceId);
      }
      if (!current()) return;
      setComposer(""); setAttachments([]);
      messageSubmitted = true;
      if (message.startsWith("/")) {
        const result = await api.rpc<CommandResult>(session.id,
          "command.execute", { command: message }, session.workspaceId);
        if (!current()) return;
        if (result.error) throw new Error(result.error);
        if (result.ui === "model-selector" && result.output && typeof result.output === "object") {
          const output = result.output as { current?: ModelEntry | null; providers?: ModelEntry[] };
          if (Array.isArray(output.providers)) {
            setModels({ current: output.current || null, providers: output.providers });
            setPendingModel(output.current?.id || null);
            setPendingThinking(output.current?.["thinking-level"] || null);
          }
          flashNotice(t("请从模型菜单中选择本会话使用的模型"));
        } else if (/^\/model\s+\S/.test(message) && isModelEntry(result.output)) {
          confirmModel(result.output);
        } else if (result.output != null) {
          flashNotice(commandOutputNotice(result.output));
        }
        await refreshSnapshot(session);
        if (message.startsWith("/computer")) await loadRuntime(session);
        const trustStatus = await api.rpc<import("./types").ProjectTrust>(session.id, "trust.status", {}, session.workspaceId);
        if (current()) trust.setStatus(trustStatus);
      } else if (delivery === "steer") {
        await api.rpc(session.id, "turn.steer", { message: content }, session.workspaceId);
        if (current()) flashNotice(t("已接收，下一模型请求前生效"));
      } else if (running) {
        await api.rpc(session.id, "turn.follow-up", { message: content }, session.workspaceId);
      } else {
        await api.rpc(session.id, "turn.submit", { message: content }, session.workspaceId);
      }
    } catch (error) { if (current()) {
      if (!messageSubmitted || !uncertainOperation(error)) { setComposer(message); setAttachments(selectedAttachments); }
      if (uncertainOperation(error) && session) {
        setPendingOperation(api.pendingOperation(session.id, session.workspaceId));
        setOperationMissing(false);
      }
      showError(error);
    } }
    finally { if (current()) { setBusy(false); if (session) setPendingOperation(api.pendingOperation(session.id, session.workspaceId)); } }
  };

  const resendQueued = async (event: DurableEvent) => {
    if (!projection || !workspaceId || activeSession?.id !== projection.sessionId || restoring.current
      || restoreBlocked || projection.state.phase !== "idle" || projection.interactions.length
      || trust.status?.decision !== "allow") return;
    const source = resendSource(projection, event);
    if (!source || source.receipt || !window.confirm(t("原样重送这条未发送的消息和附件？这将启动一次新运行，当前草稿不变。"))) return;
    const current = captureOperation();
    const id = projection.sessionId;
    restoring.current = true;
    setBusy(true);
    try {
      await recoverDraft(event.data.message, workspaceId);
      const latest = latestDraft.current.projection;
      const verified = latest && resendSource(latest, event);
      if (!current() || !verified || verified.receipt || latest?.state.phase !== "idle" || latest.interactions.length
        || verified.identity.generation !== source.identity.generation) return;
      await api.rpc(id, "turn.submit", { message: event.data.message, resend: source.identity }, activeSession.workspaceId);
      if (current()) await refreshSnapshot(activeSession);
    } catch (error) {
      if (current()) showError(error);
    } finally {
      restoring.current = false;
      if (current()) { setBusy(false); setPendingOperation(api.pendingOperation(id, activeSession.workspaceId)); }
    }
  };

  const continueGeneration = async (runId: string) => {
    if (!activeSession || !projection || continuableRun(projection) !== runId || busy || uploading
      || stopping || pendingOperation || continuationInFlight.current) return;
    const sessionId = activeSession.id, key = `${activeSession.workspaceId}:${sessionId}:${runId}`;
    if (continuedRuns.current.has(key)) return;
    const current = captureOperation();
    continuationInFlight.current = true;
    setBusy(true);
    try {
      if (!await trust.check(activeSession, current) || !current()) return;
      // Existing mutation journal and daemon admission retain request identity.
      // The worker fences this exact failure and does not append this UI label as user input.
      await api.rpc(sessionId, "turn.submit", { message: t("继续生成"), options: { "continuation-of": runId } }, activeSession.workspaceId);
      continuedRuns.current.add(key);
      if (current()) flashNotice(t("已请求继续生成"));
    } catch (error) {
      if (current()) {
        if (uncertainOperation(error)) setOperationMissing(false);
        showError(error);
      }
    } finally {
      continuationInFlight.current = false;
      if (current()) { setBusy(false); setPendingOperation(api.pendingOperation(sessionId, activeSession.workspaceId)); }
    }
  };

  const reconcileOperation = async (retry = false) => {
    if (!pendingOperation || busy) return;
    const operation = pendingOperation;
    const current = captureOperation();
    setBusy(true);
    try {
      let confirmedResult: unknown;
      if (retry) {
        confirmedResult = await api.retryOperation(operation.sessionId, operation.workspaceId);
        if (!current()) return;
        setPendingOperation(null); setOperationMissing(false);
        flashNotice(t("已核对并完成提交"));
      } else {
        const result = await api.operationStatus(operation.sessionId, operation.workspaceId);
        if (!current()) return;
        setOperationMissing(!operation.params.resend && result.status === "not_found");
        if (result.status === "retired") {
          setPendingOperation(api.pendingOperation(operation.sessionId, operation.workspaceId));
          flashNotice(t("旧重送已归档，不会重试。可发送新消息。"));
        } else if (result.status === "completed" || result.status === "failed") {
          setPendingOperation(null);
          if (result.status === "completed") confirmedResult = result.result;
          if (result.status === "failed" && !isContinuationRequest(operation.params)
            && ["turn.submit", "turn.steer", "turn.follow-up"].includes(operation.method)) {
            const content = operation.params.message;
            const text = typeof content === "string" ? content : Array.isArray(content)
              ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n") : "";
            const files = Array.isArray(content) ? content.filter(block => block?.type === "attachment" && block.workspaceId === workspaceId).slice(0, 8) as AttachmentRef[] : [];
            setComposer(value => value || text); setAttachments(value => value.length ? value : files);
          }
          flashNotice(operation.params.resend ? t("已核对重送接纳记录，请查看运行结果") : result.status === "completed" ? t("已确认原操作完成，无需重复提交")
            : result.error?.message || t("已确认原操作失败，请检查后再操作"), 8_000);
        } else flashNotice(result.status === "pending" ? t("仍在等待执行结果，请稍后再次核对")
          : t("尚未找到接纳记录，可使用原提交编号重试"), 8_000);
      }
      if (operation.method === "model.select" && isModelEntry(confirmedResult)) {
        rememberModel(confirmedResult);
        const catalog = await api.rpc<SessionSnapshot["models"]>(operation.sessionId, "model.list", {}, operation.workspaceId);
        if (!current()) return;
        setModels(catalog);
        setPendingModel(catalog?.current?.id || null);
        setPendingThinking(catalog?.current?.["thinking-level"] || null);
      }
      if (activeSession) await refreshSnapshot(activeSession);
    } catch (error) { if (current()) showError(error); }
    finally { if (current()) setBusy(false); }
  };

  const resolveApproval = async (decision: "allow" | "allow-session" | "deny") => {
    const current = captureOperation();
    const interaction = projection?.interactions[0];
    if (!interaction || !activeSession || resolving || stopInFlight.current) return;
    const key = `${activeSession.workspaceId}:${activeSession.id}:${interaction.id}`;
    if (approvalInFlight.current === key) return;
    approvalInFlight.current = key;
    setResolving(true); setApprovalError(null);
    try {
      await api.rpc(activeSession.id, "interaction.resolve", { id: interaction.id, decision }, activeSession.workspaceId);
      if (!current()) return;
      setProjection((current) => current ? { ...current,
        interactions: current.interactions.filter((entry) => entry.id !== interaction.id) } : current);
    } catch (error) { if (current()) {
      setApprovalError({ key, message: error instanceof Error ? error.message : t("确认失败，请重试") });
    } }
    finally {
      if (approvalInFlight.current === key) approvalInFlight.current = null;
      if (current()) setResolving(false);
    }
  };

  const stopRun = async () => {
    if (!activeSession || stopInFlight.current) return;
    const current = captureOperation();
    const id = activeSession.id;
    stopInFlight.current = true; setStopping(true); setStopRequestPending(true); setStopError(null);
    try {
      await api.rpc(id, "turn.abort", {}, activeSession.workspaceId);
      if (!current()) return;
      setStopRequestPending(false);
      // Keep the active phase until the runtime actually confirms it is idle.
      await refreshSnapshot(activeSession);
    } catch (error) {
      if (current()) {
        stopInFlight.current = false; setStopping(false); setStopRequestPending(false);
        if (uncertainOperation(error)) {
          setPendingOperation(api.pendingOperation(id, activeSession.workspaceId)); setOperationMissing(false);
        }
        setStopError(error instanceof Error ? error.message : t("停止失败，请重试。"));
        showError(error);
      }
    }
  };

  const renameSession = async (session = activeSession) => {
    const current = captureOperation();
    if (!session) return;
    const name = window.prompt(t("会话名称"), session.name || "");
    if (!name?.trim()) return;
    try {
      await api.rpc(session.id, "session.rename", { name: name.trim() }, session.workspaceId);
      if (current() && sameSession(session, activeSession)) setActiveSession((active) => active ? { ...active, name: name.trim() } : active);
      await refreshCatalog(session.workspaceId);
    } catch (error) { if (current()) showError(error); }
  };

  const forkSession = async (session = activeSession, at?: Parameters<typeof api.forkSession>[2]) => {
    const current = captureOperation();
    if (!session) return;
    setBusy(true);
    try {
      const forked = await api.forkSession(session.id, t("{0} · 分支", session.name || t("未命名会话")), at, session.workspaceId);
      if (forked.session.workspaceId !== session.workspaceId || forked.snapshot.session_id !== forked.session.id) throw new Error(t("会话已不可用"));
      if (current()) acceptOpen(forked.session, forked.snapshot, forked.eventCursor);
      await refreshCatalog(session.workspaceId);
    } catch (error) { if (current()) showError(error); }
    finally { if (current()) setBusy(false); }
  };

  const archiveSession = async (session: SessionSummary) => {
    const current = captureOperation();
    if (!window.confirm(t("归档会话“{0}”？正在运行的任务会停止，会话文件会移到工作区的归档目录。", session.name || t("未命名会话")))) return;
    try {
      await api.archiveSession(session.id, session.workspaceId);
      if (current() && sameSession(session, activeSession)) startNewSession();
      await refreshCatalog(session.workspaceId);
      if (current()) flashNotice(t("会话已归档"));
    } catch (error) { if (current()) showError(error); }
  };

  const selectModel = async (id: string) => {
    const entry = models?.providers.find(model => model.id === id);
    if (!entry || busy || pendingOperation) return;
    const viewCurrent = captureOperation();
    const selectionCurrent = modelScope.current.advance();
    const current = () => viewCurrent() && selectionCurrent();
    const session = activeSession;
    if (!session || models?.current?.id === id) {
      setPendingModel(id);
      if (id !== pendingModel) setPendingThinking(entry["thinking-level"] || null);
      rememberModel(entry);
      return;
    }
    setBusy(true);
    try {
      const selected = await api.rpc<ModelEntry>(session.id, "model.select", { provider: id }, session.workspaceId);
      if (!current()) return;
      confirmModel(selected);
      void api.rpc<ContextStatus>(session.id, "context.status", {}, session.workspaceId)
        .then(status => { if (current()) setContextStatus(status); }).catch(() => undefined);
    } catch (error) { if (current()) showError(error); }
    finally { if (current()) setBusy(false); }
  };

  const selectThinking = async (level: string) => {
    if (busy || pendingOperation) return;
    const viewCurrent = captureOperation();
    const selectionCurrent = modelScope.current.advance();
    const current = () => viewCurrent() && selectionCurrent();
    setPendingThinking(level);
    if (!activeSession) return;
    const applyLocal = (entry: ModelEntry) => ({ ...entry, "thinking-level": level });
    setModels((current) => current ? {
      current: current.current ? applyLocal(current.current) : null,
      providers: current.providers.map((entry) => entry.id === (pendingModel || current.current?.id)
        ? applyLocal(entry) : entry),
    } : current);
    try {
      const selected = await api.rpc<ModelEntry>(activeSession.id,
        "model.thinking.select", { level }, activeSession.workspaceId);
      if (!current()) return;
      setModels((current) => current ? { ...current, current: selected,
        providers: current.providers.map((entry) => entry.id === selected.id ? selected : entry) } : current);
      flashNotice(t("推力强度已设为 {0}", level));
    } catch (error) { if (current()) showError(error); }
  };

  const selectPolicy = async (mode: PolicyStatus["mode"]) => {
    const viewCurrent = captureOperation();
    const selectionCurrent = policyScope.current.advance();
    const current = () => viewCurrent() && selectionCurrent();
    setPendingPolicy(mode);
    const session = activeSession || draftSession;
    if (!session) {
      setPolicy((current) => current ? { ...current, mode } : current);
      return;
    }
    try {
      await api.rpc(session.id, "policy.select", { mode }, session.workspaceId);
      if (current()) setPolicy((current) => current ? { ...current, mode } : current);
    } catch (error) { if (current()) { setPendingPolicy(null); showError(error); } }
  };

  const needsFullAccessConfirmation = (mode: PolicyStatus["mode"]) =>
    mode === "allow" && (pendingPolicy || policy?.mode) !== "allow";
  const requestPolicy = (mode: PolicyStatus["mode"]) => {
    if (needsFullAccessConfirmation(mode)) {
      setFullAccessDialogOpen(true);
      return;
    }
    void selectPolicy(mode);
  };

  const addWorkspace = async (path: string) => {
    const workspace = await api.addWorkspace(path);
    const data = await api.bootstrap();
    setBootstrap(data); resetSessionView(workspace.id);
    setPendingPreset(pendingPreset);
    setWorkspaceDialogOpen(false);
    flashNotice(t("已添加并切换到工作区“{0}”", workspace.name));
    const current = captureOperation();
    setBusy(true);
    try {
      const created = await api.createSession(workspace.id, undefined, pendingPreset);
      if (!current()) return;
      if (created.session.workspaceId !== workspace.id || created.snapshot.session_id !== created.session.id) throw new Error(t("会话已不可用"));
      setDraftSession(created.session);
      showDraftModels(created.snapshot.models); setPolicy(created.snapshot.policy || null);
      await trust.check(created.session, current, "enter");
      if (current()) setPendingOperation(api.pendingOperation(created.session.id, created.session.workspaceId));
    } catch (error) { if (current()) showError(error); }
    finally { if (current()) setBusy(false); }
  };

  const removeWorkspace = async (workspace: Workspace) => {
    if (!window.confirm(t("从 Web UI 移除工作区“{0}”？不会删除任何项目文件。", workspace.name))) return;
    await api.removeWorkspace(workspace.id);
    const data = await api.bootstrap();
    setBootstrap(data);
    if (workspace.id === workspaceId) resetSessionView(data.activeWorkspaceId);
  };

  const activeWorkspace = bootstrap?.workspaces.find((entry) => entry.id === workspaceId);
  const phase = projection?.state.phase || "idle";
  useEffect(() => {
    // Ask once on entering an undecided project. Cancel does not persist a choice;
    // a later send still checks the effective worker state before dispatch.
    if (activeSession && trust.status?.configured && trust.status.decision === "deny" && !trust.status["explicit?"]) {
      const current = captureOperation();
      void trust.check(activeSession, current, "enter").catch(error => { if (current()) showError(error); });
    }
  }, [activeSession?.id, viewRevision]);
  const manageTrust = async (fromSettings = false) => {
    const session = activeSession || draftSession;
    if (!session || busy) return;
    const current = captureOperation();
    if (fromSettings) setSettingsOpen(false);
    try { await trust.check(session, current, "manage"); }
    catch (error) { if (current()) showError(error); }
    finally {
      if (current()) {
        setPendingOperation(api.pendingOperation(session.id, session.workspaceId)); setOperationMissing(false);
        if (fromSettings) { setSettingsInitialFocus("[data-trust-trigger]"); setSettingsOpen(true); }
      }
    }
  };
  useEffect(() => {
    if (!stopRequestPending && phase === "idle" && !projection?.interactions.length) {
      stopInFlight.current = false; setStopping(false); setStopError(null);
    }
  }, [phase, projection?.interactions.length, stopRequestPending]);
  const commandSuggestions = matchingCommands(runtime?.commands, composer);
  const selectedModel = models?.providers.find((entry) => entry.id === pendingModel)
    || models?.current || null;

  useEffect(() => setCommandIndex(0), [composer.split(/\s/, 1)[0], commandSuggestions.length]);

  useLayoutEffect(() => {
    const input = composerInput.current;
    if (!input) return;
    const view = input.closest(".session-view");
    const wrap = input.closest(".composer-wrap");
    const content = view?.querySelector(".timeline");
    // Reserve the measured trust/approval controls, toolbar and summary before
    // growing a draft. Their height changes with content and narrow windows.
    const measure = () => ({
      width: input.clientWidth,
      available: view && wrap && content
        ? view.getBoundingClientRect().bottom - content.getBoundingClientRect().top
          - wrap.getBoundingClientRect().height + input.getBoundingClientRect().height
        : 336,
    });
    let previous = measure();
    const resize = () => {
      const minimum = parseFloat(getComputedStyle(input).minHeight) || (activeSession ? 36 : 52);
      const maximum = Math.max(minimum, Math.min(336, Math.floor(measure().available)));
      input.style.height = "0px";
      const nextHeight = input.value ? Math.max(minimum, Math.min(input.scrollHeight, maximum)) : minimum;
      input.style.height = `${nextHeight}px`;
      input.style.overflowY = input.value && input.scrollHeight > input.clientHeight ? "auto" : "hidden";
      previous = measure();
    };
    resize();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      const next = measure();
      if (next.width === previous.width && next.available === previous.available) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(resize);
    });
    // Observe the fixed siblings too: a zero-height timeline can move without
    // resizing when the run overview expands. Rebind when that row is inserted.
    for (const element of [input, view, ...Array.from(view?.children || [])]) if (element) observer.observe(element);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [activeSession?.id, composer, phase, pendingOperation, stopping]);

  const chooseCommand = (index = commandIndex) => {
    const command = commandSuggestions[index];
    if (!command) return;
    setComposer(`/${command.name} `);
    requestAnimationFrame(() => composerInput.current?.focus());
  };

  const toggleSidebar = () => {
    setSidebarCollapsed((current) => {
      localStorage.setItem("qi-agent.sidebar", current ? "expanded" : "collapsed");
      return !current;
    });
  };

  const workbenchRpc = useCallback((method: string, params: Record<string, unknown> = {}) => {
    const sessionId = activeSession?.id, current = viewScope.current.capture();
    if (!sessionId) return Promise.reject(new Error(t("请先开始一个会话")));
    const operation = api.rpc(sessionId, method, params, activeSession.workspaceId);
    if (current()) setPendingOperation(api.pendingOperation(sessionId, activeSession.workspaceId));
    return operation.catch(error => {
      if (method !== "workspace.runtime-status" && current() && sameSession(activeIdentity.current, activeSession)) showError(error);
      throw error;
    }).finally(() => { if (current() && sameSession(activeIdentity.current, activeSession)) setPendingOperation(api.pendingOperation(sessionId, activeSession.workspaceId)); });
  }, [activeSession?.workspaceId, activeSession?.id, showError]);

  const sessionControls = {
    rpc: workbenchRpc,
    readOnly: !connected || !policy || policy.mode === "deny" || !!pendingOperation,
    refresh: () => { if (activeSession) void loadRuntime(activeSession).catch(showError); },
  };

  const cancelPendingOffice = async () => {
    const operation = pendingOperation, current = viewScope.current.capture();
    if (officeCancellationBusy || operation?.method !== "workspace.office-preview" || typeof operation.params.request_id !== "string") return;
    setOfficeCancellationBusy(true);
    const owns = () => current() && activeIdentity.current?.id === operation.sessionId && activeIdentity.current.workspaceId === operation.workspaceId
      && api.pendingOperation(operation.sessionId, operation.workspaceId)?.commandId === operation.commandId;
    window.dispatchEvent(new CustomEvent(officeCancellationEvent, { detail: { request_id: operation.params.request_id } }));
    try {
      const result = await api.rpc<{ cancelled?: boolean }>(operation.sessionId, "workspace.office-cancel", { request_id: operation.params.request_id }, operation.workspaceId);
      if (owns()) flashNotice(result.cancelled === true
        ? t("取消已登记；保留原操作编号，请继续核对原输出。") : t("取消未登记，请核对原操作结果。"), 8000);
    } catch (error) { if (owns()) showError(error); }
    finally { if (owns()) setOfficeCancellationBusy(false); }
  };

  useEffect(() => {
    if (!preferences.codeView && conversationView === "trajectory") setConversationView("chat");
  }, [preferences.codeView, conversationView]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.keyCode === 229 || document.getElementById("root")?.inert
        || (document.activeElement instanceof Element && document.activeElement.closest('[role="dialog"], [role="menu"]'))) return;
      const action = shortcutForEvent(event, preferences.shortcuts);
      if (!action || !shortcutAvailable(action, { workspace: !!workspaceId, session: !!activeSession, busy, codeView: preferences.codeView })) return;
      event.preventDefault();
      if (action === "shortcuts") openShortcuts();
      if (action === "new-session" && workspaceId && !busy) startNewSession();
      if (action === "sidebar") {
        if (window.matchMedia("(max-width:1023px)").matches) setMobileSidebar(value => !value);
        else toggleSidebar();
      }
      if (action === "settings") setSettingsOpen(true);
      if (action === "composer") composerInput.current?.focus();
      if (action === "files" && workspaceId) setWorkbench(value => value === "files" ? null : "files");
      if (action === "session-search") {
        setSearchOpen(true);
        if (window.matchMedia("(max-width:1023px)").matches) setMobileSidebar(true);
        else { setSidebarCollapsed(false); localStorage.setItem("qi-agent.sidebar", "expanded"); }
        requestAnimationFrame(() => sidebarElement.current?.querySelector<HTMLInputElement>(".session-search")?.focus());
      }
      if (action === "workspace-add") setWorkspaceDialogOpen(true);
      if (action === "details") setDetailsOpen(value => !value);
      if (action === "chat") setConversationView("chat");
      if (action === "trajectory") setConversationView("trajectory");
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  });

  const approvalNode = projection?.interactions[0] && <ApprovalPanel interaction={projection.interactions[0]} count={projection.interactions.length}
    resolving={resolving} onResolve={resolveApproval} onStop={() => void stopRun()} stopping={stopping} stopError={stopError}
    error={approvalError?.key === `${activeSession?.workspaceId}:${activeSession?.id}:${projection.interactions[0].id}` ? approvalError.message : null} />;

  const composerNode = <div className="composer-shell">
    {workspaceId && <ComposerReferences workspaceId={workspaceId} value={composer} onChange={setComposer}
      suggest={api.referenceSuggestions} disabled={busy || !!pendingOperation} />}
    {!!retired.length && <details className="retired-resends">
      <summary>{t("旧重送已归档，不会重试。可发送新消息。")}</summary>
      {retired.map(entry => <p key={entry.commandId}>{entry.identity.queue_id} · {entry.run
        ? t("清空前已接纳，运行 {0}。执行结果需另行核对。", entry.run)
        : t("清空前是否接纳仍未知，请核对外部记录。")}</p>)}
    </details>}
    {failedCatalog && <div className="provider-reload-notice" role="status">{t("会话列表刷新失败")}
      <button type="button" onClick={() => void refreshCatalog(failedCatalog)}>{t("刷新列表")}</button></div>}
    {pendingOperation && <div className="provider-reload-notice" role="status">
      <p>{t("上一项操作的结果尚未确认。核对完成前暂停新提交，以免重复执行。")}</p>
      {pendingOperation.method === "subagent.followup" && <p>{t("追问未确认，请核对消息 ID {0}", String(pendingOperation.params.message_id))}</p>}
      {pendingOperation.method === "workspace.office-preview" && <>
        <p>{t("原 Office 输入：{0}；新 PDF 输出：{1}。", String(pendingOperation.params.path || ""), String(pendingOperation.params.output || ""))}</p>
        <button type="button" className="button ghost" disabled={officeCancellationBusy}
          onClick={() => void cancelPendingOffice()}>{t(officeCancellationBusy ? "正在登记取消…" : "取消原 Office 转换")}</button>
      </>}
      <button type="button" className="button ghost" disabled={busy} onClick={() => void reconcileOperation()}>{t("核对结果")}</button>
      {operationMissing && !pendingOperation.params.resend && <button type="button" className="button ghost" disabled={busy}
        onClick={() => void reconcileOperation(true)}>{t("使用原编号重试")}</button>}
    </div>}
    {commandSuggestions.length > 0 && <div id="command-suggestions" className="command-menu" role="listbox" aria-label={t("命令建议")}>
      <div className="command-menu-title">{t("命令")}</div>
      {commandSuggestions.map((command, index) => <button type="button" role="option" key={command.name}
        aria-selected={index === commandIndex} className={index === commandIndex ? "selected" : ""}
        onMouseEnter={() => setCommandIndex(index)} onClick={() => chooseCommand(index)}>
        <code>{command.name}</code><span>{command.description}</span></button>)}
    </div>}
      {trust.status?.configured && (trust.status.decision !== "allow" || !policy) && <div className="composer-trust" role="status">
        <Icon name={trust.status.decision === "allow" ? "shield" : "eye"} />
        <span>{t(trust.status.decision === "allow" ? "项目已信任 · 仍受权限和审批约束" : "项目受限 · 需要信任的命令已禁用")}</span>
        <button type="button" disabled={busy} onClick={() => void manageTrust()}>{t("管理项目信任")}</button>
      </div>}
    <div className={`composer ${phase !== "idle" ? "is-active" : ""} ${composer.trim() ? "has-content" : ""} ${projection?.interactions.length ? "has-approval" : ""}`} aria-busy={busy}>
      {!workbench && approvalNode}
      <ComposerAttachments key={`${workspaceId}:${activeSession?.id || "draft"}`} workspaceId={workspaceId || ""}
        inputRef={attachmentInput} items={attachments} onChange={setAttachments} upload={api.uploadAttachment}
        disabled={!workspaceId || busy || !!pendingOperation} onBusyChange={setUploading}>
      <div className="composer-editor"><textarea ref={composerInput} rows={1} value={composer} disabled={!workspaceId || busy} placeholder={workspaceId ? activeSession ? t("发消息或创建任务, / 调用指令, @ 文件或对话") : t("描述你想要构建的内容, / 调用指令, @ 文件或对话") : t("选择一个工作区开始")}
        aria-controls={commandSuggestions.length ? "command-suggestions" : undefined}
        onChange={(event) => setComposer(event.target.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (commandSuggestions.length && event.key === "ArrowDown") {
            event.preventDefault(); setCommandIndex((value) => (value + 1) % commandSuggestions.length); return;
          }
          if (commandSuggestions.length && event.key === "ArrowUp") {
            event.preventDefault(); setCommandIndex((value) => (value - 1 + commandSuggestions.length) % commandSuggestions.length); return;
          }
          if (commandSuggestions.length && (event.key === "Tab" || event.key === "Enter")) {
            event.preventDefault(); chooseCommand(); return;
          }
          if (commandSuggestions.length && event.key === "Escape") {
            event.preventDefault(); setComposer(""); return;
          }
          if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
            event.preventDefault(); void send(busySubmission(preferences.busyEnter, phase !== "idle", event.ctrlKey || event.metaKey));
          }
        }} aria-label={t("给代理发送消息")} />
      {!composer && <span className="composer-placeholder" aria-hidden="true">{workspaceId ? activeSession ? t("发消息或创建任务, / 调用指令, @ 文件或对话") : t("描述你想要构建的内容, / 调用指令, @ 文件或对话") : t("选择一个工作区开始")}</span>}</div>
      <div className="composer-footer">
        <div className="composer-left">
          <ComposerTools actions={[
            { label: t("分析项目"), icon: "search", run: () => { setComposer(t("分析当前项目结构，指出最值得优先处理的问题，并给出执行建议。")); composerInput.current?.focus(); } },
            { label: t("定位问题"), icon: "activity", run: () => { setComposer(t("检查当前项目中的失败测试和明显缺陷，定位根因并修复。")); composerInput.current?.focus(); } },
            ...(creatorDraftPresetId(presets) ? [{ label: t("创建 Agent"), icon: "sparkles" as const, run: startCreatorDraft }] : []),
            { label: t("添加附件"), icon: "plus", disabled: !workspaceId || busy || uploading || !!pendingOperation || attachments.length >= 8, run: () => attachmentInput.current?.click() },
            { label: t("引用文件 / 会话"), icon: "copy", disabled: !workspaceId || busy, run: () => { setComposer(value => `${value}${value ? " " : ""}@`); composerInput.current?.focus(); } },
            { label: t("命令"), icon: "command", disabled: !workspaceId || busy, run: () => { setComposer(value => value.startsWith("/") ? value : "/"); composerInput.current?.focus(); } },
            { label: t("文件与变更"), icon: "folder", disabled: !workspaceId, run: () => setWorkbench("files") },
            { label: t("浏览器"), icon: "eye", disabled: !workspaceId, run: () => setWorkbench("browser") },
            { label: t("终端"), icon: "terminal", disabled: !activeSession, run: () => setWorkbench("terminal") },
            { label: t("计划与协作"), icon: "bot", disabled: !activeSession, run: () => setWorkbench("orchestration") },
            { label: t("自动化"), icon: "clock", disabled: !activeSession, run: () => setWorkbench("automation") },
            { label: t("插件"), icon: "settings", disabled: !activeSession, run: () => setWorkbench("plugins") },
          ]} />
          {policy && <PermissionControl policy={policy} onChange={requestPolicy} trust={trust.status?.configured ? { allowed: trust.status.decision === "allow", disabled: busy, onManage: () => void manageTrust() } : undefined} />}
        </div>
        <div className="composer-right">
          {!!models?.providers.length && <ModelControl models={models.providers}
            selectedId={pendingModel || models.current?.id || null} thinkingLevel={pendingThinking} disabled={busy || !!pendingOperation}
            onSelectModel={(provider) => void selectModel(provider)}
            onSelectThinking={(level) => void selectThinking(level)} />}
          {phase !== "idle" && activeSession && (composer.trim() || attachments.length > 0) && !projection?.interactions.length && <button type="button" className="busy-submit-button"
            disabled={busy || uploading || stopping || !!pendingOperation} aria-label={preferences.busyEnter === "steer" ? t("插话发送") : t("排队发送")}
            onClick={() => void send()}><Icon name="send" /></button>}
          {(phase !== "idle" || !!projection?.interactions.length || stopping) && activeSession ? <button type="button" className="send-button stop"
            disabled={stopping} aria-busy={stopping} onClick={() => void stopRun()} aria-label={stopping ? t("正在停止") : t("停止运行")}><Icon name="stop" /></button>
            : <button type="button" className={`send-button ${busy ? "loading" : ""}`} disabled={(!composer.trim() && !attachments.length) || busy || uploading || !workspaceId || !!pendingOperation}
              aria-busy={busy} onClick={() => void send()} aria-label={busy ? t("正在发送") : t("发送消息")}><Icon name="send" /></button>}
        </div>
      </div>
      </ComposerAttachments>
    </div>
    <div className={`composer-hint ${phase !== "idle" || stopping ? "has-run" : ""}`}><span>{stopping ? t("请等待运行结束…") : projection?.interactions.length ? t("先确认上方操作 · 可继续编辑草稿") : phase !== "idle" ? preferences.busyEnter === "steer" ? t("Enter 插话发送 · Ctrl/Cmd+Enter 排队发送") : t("Enter 排队发送 · Ctrl/Cmd+Enter 插话发送") : t("Enter 发送 · Shift + Enter 换行")}</span>
      {phase !== "idle" && !projection?.interactions.length && composer.trim() && <button type="button" className="steer-button" disabled={busy || uploading || stopping || !!pendingOperation} onClick={() => void send("steer")}>{t("下一步引导")}</button>}
    </div>
    {stopError && !projection?.interactions.length && <p className="composer-error" role="alert">{stopError} <button type="button" onClick={() => void stopRun()}>{t("重试停止")}</button></p>}
  </div>;

  const sessionKey = JSON.stringify([workspaceId, activeSession?.id]);
  return <WorkspaceLinkProvider value={workspaceId ? { workspaceId, contentUrl: api.workspaceFiles.contentUrl, open: path => {
    setFileRequest({ path, serial: ++fileSerial.current, scope: `${workspaceId}:${activeSession?.id || "draft"}` }); setWorkbench("files");
  } } : null}><div className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${detailsOpen ? "details-open" : ""}`}>
    <aside ref={sidebarElement} className={`sidebar ${mobileSidebar ? "is-open" : ""}`}
      role={mobileSidebar ? "dialog" : undefined} aria-modal={mobileSidebar || undefined} aria-label={mobileSidebar ? t("导航") : undefined}
      onKeyDown={event => {
        if (!mobileSidebar) return;
        if (event.key === "Escape") { event.preventDefault(); setMobileSidebar(false); }
        if (event.key === "Tab") {
          const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not([disabled]), input, select")];
          const first = controls[0], last = controls.at(-1);
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
      }}>
      <div className="sidebar-brand-row">
        <button type="button" className="brand-button" onClick={startNewSession} aria-label={t("新建会话")}><Brand collapsed={sidebarCollapsed && !mobileSidebar} /></button>
        <button type="button" className="icon-button sidebar-toggle" onClick={() => {
          if (window.matchMedia("(max-width: 1023px)").matches) setMobileSidebar(value => !value);
          else toggleSidebar();
        }}
          aria-label={mobileSidebar ? t("收起导航") : sidebarCollapsed ? t("展开侧边栏") : t("收起侧边栏")}><Icon name="panel" /></button>
      </div>
      <button className="new-session" type="button" onClick={startNewSession} disabled={!workspaceId || busy}>
        <Icon name="newChat" />{(!sidebarCollapsed || mobileSidebar) && <span>{t("新会话")}</span>}
      </button>
      <nav className="sidebar-actions" aria-label={t("工作台入口")}>
        <button type="button" disabled={!activeSession} onClick={() => { setWorkbench("plugins"); setMobileSidebar(false); }} title={t("插件（打开会话后可用）")}>
          <Icon name="plugin" />{(!sidebarCollapsed || mobileSidebar) && <span>{t("插件")}</span>}</button>
        <button type="button" disabled={!activeSession} onClick={() => { setWorkbench("automation"); setMobileSidebar(false); }} title={t("自动化任务（打开会话后可用）")}>
          <Icon name="clock" />{(!sidebarCollapsed || mobileSidebar) && <span>{t("自动化任务")}</span>}</button>
      </nav>
      {(!sidebarCollapsed || mobileSidebar) && <>
        <div className="workspace-heading"><span>{t("工作区")}</span><div>
          <button className={`icon-button compact ${searchOpen ? "active" : ""}`} type="button" onClick={() => { if (searchOpen) setSearch(""); setSearchOpen(!searchOpen); }} aria-label={t("搜索会话")}><Icon name="search" /></button>
          <button className={`icon-button compact ${viewMenuOpen ? "active" : ""}`} type="button" onClick={() => setViewMenuOpen((value) => !value)} aria-label={t("视图选项")}><Icon name="sliders" /></button>
          <button className="icon-button compact" type="button" onClick={() => setWorkspaceDialogOpen(true)} aria-label={t("添加工作区")} title={t("添加工作区")}><Icon name="folderAdd" /></button>
        </div></div>
        {searchOpen && <input className="session-search" value={search} onChange={(event) => setSearch(event.target.value)}
          placeholder={t("搜索会话…")} aria-label={t("搜索会话")} />}
        {viewMenuOpen && <div className="view-menu" role="menu">
          <button type="button" role="menuitem" className={sortBy === "recent" ? "active" : ""}
            onClick={() => { setSortBy("recent"); setViewMenuOpen(false); }}>{t("最近更新")}</button>
          <button type="button" role="menuitem" className={sortBy === "name" ? "active" : ""}
            onClick={() => { setSortBy("name"); setViewMenuOpen(false); }}>{t("按名称")}</button>
        </div>}
        <nav className="session-nav" aria-label={t("会话列表")}>
          {workspaceId && <SessionReview key={JSON.stringify([workspaceId, viewRevision, origin, projection?.history?.checkout, reviewSessions?.map(s => s.id)])}
            workspaceId={workspaceId} busy={busy} onOpen={openReview} />}
          {workspaceGroups.map(({ workspace, sessions }) => {
            const hasDraft = !activeSession && workspace.id === workspaceId && !search.trim();
            const labelId = `sidebar-project-${workspace.id}`;
            return <div key={workspace.id} className="sidebar-project" data-workspace-id={workspace.id} role="group" aria-labelledby={labelId}>
              <button type="button" className="sidebar-project-heading" title={workspace.path}
                aria-label={t("在{0}中新建会话", workspace.name)} onClick={() => openWorkspaceDraft(workspace.id)}>
                <Icon name={workspace.id === workspaceId ? "folderOpen" : "folderClosed"} />
                <span id={labelId}>{workspace.name}</span><Icon name="plus" />
              </button>
              {hasDraft && <div className="session-row active draft-session-row"><button type="button" className="draft-session-link" aria-current="page" onClick={() => openWorkspaceDraft(workspace.id)}>{t("新会话")}</button></div>}
              {sessions.map((session) => <div className={`session-row ${sameSession(session, activeSession) ? "active" : ""}`} key={session.id}>
                <button type="button" className="session-link" aria-current={sameSession(session, activeSession) ? "page" : undefined}
                  title={t("{0} · {1} 条消息", session.name || t("未命名会话"), session.messageCount)} onClick={() => void openSession(session)}>
                  <span className="session-title">{session.name || t("未命名会话")}</span>
                  <span className="session-meta">{sessionAge(session.updatedAt)}</span>
                </button>
                <button type="button" className="session-more" aria-label={t("会话操作: {0}", session.name || t("未命名会话"))}
                  onClick={() => setSessionMenu((current) => sameSession(current, session) ? null : session)}><Icon name="more" /></button>
                {sameSession(sessionMenu, session) && <div className="session-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => { setSessionMenu(null); void renameSession(session); }}><Icon name="edit" />{t("重命名")}</button>
                  <button type="button" role="menuitem" onClick={() => { setSessionMenu(null); void forkSession(session); }}><Icon name="branch" />{t("创建分支")}</button>
                  <button type="button" role="menuitem" onClick={() => { setSessionMenu(null); void archiveSession(session); }}><Icon name="archive" />{t("归档")}</button>
                </div>}
              </div>)}
              {!sessions.length && !hasDraft && <div className="empty-nav">{t("暂无会话")}</div>}
            </div>;
          })}
          {!workspaceGroups.length && <div className="empty-nav">{search.trim() ? t("没有匹配的会话") : t("暂无会话")}</div>}
        </nav>
      </>}
      <div className="rail-workspace-actions">
        <button type="button" aria-label={t("添加工作区")} onClick={() => setWorkspaceDialogOpen(true)}><Icon name="folderAdd" /></button>
        <button type="button" aria-label={t("搜索会话")} onClick={() => { setSearchOpen(true); setMobileSidebar(true); requestAnimationFrame(() => sidebarElement.current?.querySelector<HTMLInputElement>(".session-search")?.focus()); }}><Icon name="search" /></button>
      </div>
      <SidebarMenu collapsed={sidebarCollapsed && !mobileSidebar} onSettings={() => { setMobileSidebar(false); setSettingsOpen(true); }} onWorkspace={() => { setMobileSidebar(false); setWorkspaceDialogOpen(true); }} />
    </aside>
    {mobileSidebar && <button className="mobile-scrim" aria-label={t("关闭导航")} onClick={() => setMobileSidebar(false)} />}

    <main ref={mainElement} className="main-panel">
      {corePreview && <p className="desktop-preview-notice" role="note">{t("Core Preview · 支持对话、配置和原生终端。未包含 Office、pnpm 和扩展 Python 包；LCU 需另行接入，模型连接请在设置中配置。")}</p>}
      {!activeSession ? <section className="new-session-view">
        <button className="mobile-nav-button" type="button" onClick={() => setMobileSidebar(true)} aria-label={t("打开导航")}><BrandMark size={24} /></button>
        {workspaceId && <button type="button" className={`header-action draft-files-trigger ${workbench === "files" ? "active" : ""}`}
          aria-label={t("文件与变更")} title={t("文件与变更")} aria-expanded={workbench === "files"}
          onClick={() => setWorkbench(value => value === "files" ? null : "files")}><Icon name="panel" /></button>}
        {workspaceId && <button type="button" className={`header-action draft-browser-trigger ${workbench === "browser" ? "active" : ""}`} aria-label={t("浏览器")} title={t("浏览器")}
          aria-expanded={workbench === "browser"} onClick={() => setWorkbench(value => value === "browser" ? null : "browser")}><Icon name="eye" /></button>}
        <div className="new-session-center">
          <div className="welcome-copy">
            <BrandMark size={34} /><div className="welcome-title-group"><h1>{t("探索未至之境")}</h1><span className="preview-badge">{t("预览版")}</span></div>
          </div>
          <div className="draft-workbench">
            <div className="draft-context">
              <WorkspaceSelector workspaces={bootstrap?.workspaces || []} value={workspaceId || ""}
                onChange={id => resetSessionView(id)} onAdd={() => setWorkspaceDialogOpen(true)} />
              <PresetSelector presets={presets} value={pendingPreset} onChange={setPendingPreset} />
            </div>
            {composerNode}

          </div>
        </div>
      </section> : <section className="session-view">
        <header className="session-header">
          <button className="mobile-nav-button" type="button" onClick={() => setMobileSidebar(true)} aria-label={t("打开导航")}><BrandMark size={24} /></button>
          <div className="session-header-title"><span className={`connection-status ${connected ? "online" : ""}`} title={connected ? t("实时连接") : t("正在重连")}>
            <span className="connection-dot" />{connected ? t("已连接") : t("重连中")}</span>
            <button type="button" onClick={() => void renameSession()}>{activeSession.name || t("未命名会话")}</button>
            {activeSession.presetId && <span className="session-preset"><Icon name="bot" />{presets.find((preset) => preset.id === activeSession.presetId)?.name
              || activeSession.presetId}</span>}
            {!!subagents?.jobs.length && <SubagentMenu key={sessionKey} jobs={subagents.jobs} {...sessionControls} />}
          </div>
          <div className="session-header-actions">
            <SessionActions key={sessionKey} onRename={() => void renameSession()}
              onFork={() => void forkSession()} onArchive={() => void archiveSession(activeSession)} />
            <div className="view-tabs" role="tablist" aria-label={t("会话视图")}><button type="button" role="tab" aria-selected={conversationView === "chat"}
              onClick={() => setConversationView("chat")}>{t("对话")}</button>{preferences.codeView && <button type="button" role="tab" aria-selected={conversationView === "trajectory"}
                onClick={() => setConversationView("trajectory")}>{t("轨迹")}</button>}</div>
            <button type="button" className={`header-action ${detailsOpen ? "active" : ""}`} aria-label={t("会话信息")} title={t("会话信息")}
              aria-expanded={detailsOpen} onClick={() => setDetailsOpen((value) => !value)}><Icon name="panel" /></button>
          </div>
        </header>
        {(phase !== "idle" || pendingOperation || stopping) && <RunOverview phase={pendingOperation ? t("{0} · 操作结果待核对", stopping ? t("正在停止") : phaseLabel(phase))
          : stopping ? "stopping" : phase === "compacting" && projection?.state.compaction
            ? `${phaseLabel(phase)} ${projection.state.compaction["completed-chunks"]}/${projection.state.compaction["total-chunks"]}` : phase}
          turns={projection?.summary.turns ?? 0} steps={projection?.summary.steps ?? 0}
          calls={projection?.summary.calls ?? 0} waitingCount={projection?.interactions.length ?? 0}
          context={contextStatus} compact={stepsView === "compact" && conversationView === "chat"} />}
        <div className={`timeline ${conversationView === "trajectory" ? "trajectory-mode" : ""}`} ref={timeline} tabIndex={0} aria-label={t("会话内容")}>
          {conversationView === "chat" && projection && <Timeline location={reviewLocation} onHistory={loadHistory} key={sessionKey} projection={projection} scrollRef={timeline} pluginSlots={pluginSlots} view={stepsView} collapseTiming={stepsCollapseTiming} foldedReplies={repliesAfterCollapse}
            onBranch={event => {
              if (!window.confirm(t("从本轮结束处创建新会话？文件仍是当前工作树，分支不会回滚代码。"))) return;
              const generation = projection.history?.generation ?? projection.events.slice().reverse().find(e => e.type === "session/clear")?.seq ?? 0;
              void forkSession(activeSession, { session_id: activeSession.id, generation, seq: event.seq, id: event.id });
            }} branchDisabled={busy || !!pendingOperation}
            onResend={resendQueued} resendDisabled={restoreBlocked || phase !== "idle" || !!projection.interactions.length || trust.status?.decision !== "allow"}
            onReview={() => void refreshSnapshot(activeSession).catch(showError)}
            onRestore={restoreQueued} restoreDisabled={restoreBlocked}
            onContinue={continuedRuns.current.has(`${activeSession.workspaceId}:${activeSession.id}:${continuableRun(projection)}`) ? undefined : id => void continueGeneration(id)}
            continueDisabled={busy || uploading || stopping || !!pendingOperation} />}
          {conversationView === "trajectory" && <Trajectory onHistory={projection?.history?.more ? loadHistory : undefined} key={sessionKey} events={projection?.events || []} />}
        </div>
        <div className="composer-wrap">{composerNode}<ComposerStats partial={projection?.history?.more} summary={projection?.summary || { turns: 0, steps: 0, calls: 0, durationMs: 0 }}
          events={projection?.events || []} context={contextStatus} capacity={selectedModel?.["context-window"]}
          active={phase !== "idle" || stopping || !!projection?.interactions.length} /></div>
      </section>}
    </main>

    {detailsOpen && activeSession && <aside className="details-panel">
      <header><h2>{t("会话日志")}</h2><button className="icon-button" type="button" onClick={() => setDetailsOpen(false)} aria-label={t("关闭详情")}><Icon name="x" /></button></header>
        <RunOverview phase={pendingOperation ? t("{0} · 操作结果待核对", stopping ? t("正在停止") : phaseLabel(phase))
          : stopping ? "stopping" : phase === "compacting" && projection?.state.compaction
            ? `${phaseLabel(phase)} ${projection.state.compaction["completed-chunks"]}/${projection.state.compaction["total-chunks"]}` : phase}
          turns={projection?.summary.turns ?? 0} steps={projection?.summary.steps ?? 0}
          calls={projection?.summary.calls ?? 0} waitingCount={projection?.interactions.length ?? 0}
          context={contextStatus} />
      <section aria-label={t("运行摘要")}><p>{runSummary}</p></section>
      <section><h3>{t("会话")}</h3><dl><div><dt>{t("工作区")}</dt><dd>{activeWorkspace?.name}</dd></div><div><dt>{t("连接")}</dt><dd>{connected ? t("实时") : t("重连中")}</dd></div>
        <div><dt>{t("状态")}</dt><dd>{phaseLabel(phase)}</dd></div><div><dt>{t("事件")}</dt><dd>{projection?.events.length || 0}</dd></div></dl></section>
      {projection && <BackgroundJobs key={sessionKey} {...sessionControls} session={activeSession.id} projection={projection} connected={connected} />}
      <section><h3>{t("子代理")}</h3>{subagents?.jobs.length ? <SubagentPanel key={sessionKey} jobs={subagents.jobs} {...sessionControls} /> : <p>{t("暂无子代理任务")}</p>}</section>
      <section><h3>{t("能力")}</h3><div className="detail-metrics"><span><strong>{runtime?.tools.length ?? "—"}</strong>{t("工具")}</span>
        <span><strong>{runtime?.plugins.length ?? "—"}</strong>{t("插件")}</span></div></section>
    </aside>}

    {workspaceId && <section ref={workbench === "browser" ? workbenchElement : undefined} className={`${workbench === "browser" ? "workbench-drawer" : "browser-persistent-container"} desktop-browser-workbench`}
      hidden={workbench !== "browser" || settingsOpen || shortcutsOpen || workspaceDialogOpen || fullAccessDialogOpen || !!trust.dialog || !!projection?.interactions.length}
      role={workbenchModal ? "dialog" : undefined} aria-modal={workbenchModal || undefined} aria-label={t("浏览器")}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setWorkbench(null); }
        if (event.key === "Tab" && workbenchModal) {
          const controls = workbenchControls(event.currentTarget);
          if (controls.length && ((event.shiftKey && document.activeElement === controls[0]) || (!event.shiftKey && document.activeElement === controls.at(-1)))) {
            event.preventDefault(); (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
          }
        }
      }}>
      <DesktopBrowser workspaceId={workspaceId} sessionId={activeSession?.id} newTabSerial={browserNewTabSerial} visible={workbench === "browser" && !settingsOpen && !shortcutsOpen && !workspaceDialogOpen && !fullAccessDialogOpen && !trust.dialog && !projection?.interactions.length}
        onClose={() => setWorkbench(null)} />
    </section>}
    {workbench && workbench !== "browser" && workspaceId && <section ref={workbenchElement}
      className={`workbench-drawer${workbench === "plugins" || workbench === "automation" ? " management-workbench" : ""}`} aria-label={t("工作台")}
      role={workbenchModal ? "dialog" : undefined} aria-modal={workbenchModal || undefined} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setWorkbench(null); }
        if (event.key === "Tab") {
          const controls = workbenchControls(event.currentTarget);
          const index = controls.indexOf(document.activeElement as HTMLElement);
          const next = controls[index + (event.shiftKey ? -1 : 1)];
          // Chromium skips otherwise static iframe documents in native Tab traversal.
          if (index >= 0 && next instanceof HTMLIFrameElement) { event.preventDefault(); next.focus(); }
        }
      }}>
      <span tabIndex={workbenchModal ? 0 : -1} data-focus-boundary="start" className="workbench-focus-boundary"
        onFocus={() => { if (workbenchElement.current) workbenchControls(workbenchElement.current).at(-1)?.focus(); }} />
      <div className="workbench-content">{workbench === "files" ? <WorkspacePanel key={sessionKey} workspaceId={workspaceId} sessionId={activeSession?.id} api={api.workspaceFiles} showChanges={preferences.codeView}
        officeRpc={activeSession?.workspaceId === workspaceId ? workbenchRpc : undefined} readOnly={policy?.mode === "deny"}
        previewRequest={fileRequest?.scope === `${workspaceId}:${activeSession?.id || "draft"}` ? fileRequest : undefined}
        responseDetail={projection?.preferences?.response_detail || ([...projection?.events || []].reverse().find(event => event.type === "session/preferences")?.data.response_detail as "short" | "auto" | "detailed") || "auto"}
        onResponseDetail={async value => {
          const id = activeSession?.id; if (!id) throw new Error(t("请先开始一个会话"));
          const current = captureOperation();
          await api.rpc(id, "session.preferences.set", { response_detail: value }, activeSession.workspaceId);
          if (current()) await refreshSnapshot(activeSession);
        }}
        onClose={() => setWorkbench(null)} onReference={reference => { setComposer(value => `${value}${value ? " " : ""}${reference} `); workbenchReturnFocus.current = composerInput.current; setWorkbench(null); }} />
        : <><header className="workbench-heading"><strong>{workbench === "terminal" ? t("终端") : workbench === "automation" ? t("自动化") : workbench === "plugins" ? t("插件") : t("计划与协作")}</strong>
          <button type="button" onClick={() => setWorkbench(null)} aria-label={t("关闭工作台")}>×</button></header>
          {activeSession && workbench === "terminal" && <TerminalPanel key={sessionKey} sessionId={activeSession.id} rpc={workbenchRpc} readOnly={policy?.mode === "deny"} />}
          {activeSession && workbench === "automation" && <AutomationPanel agentId={activeSession.id} readOnly={policy?.mode === "deny"}
            rpc={workbenchRpc} />}
          {activeSession && workbench === "plugins" && <PluginPanel key={sessionKey} readOnly={policy?.mode === "deny"}
            rpc={workbenchRpc} />}
          {activeSession && workbench === "orchestration" && <OrchestrationPanel key={sessionKey} workspaceId={activeSession.workspaceId} sessionId={activeSession.id} onError={showError} />}</>}
      </div>
      {approvalNode && <div className="workbench-approval">{approvalNode}</div>}
      <span tabIndex={workbenchModal ? 0 : -1} data-focus-boundary="end" className="workbench-focus-boundary"
        onFocus={() => { if (workbenchElement.current) workbenchControls(workbenchElement.current)[0]?.focus(); }} />
    </section>}

    {trust.dialog}
    {fullAccessDialogOpen && <FullAccessDialog onClose={() => {
      setFullAccessDialogOpen(false);
      if (returnToSettings) { setReturnToSettings(false); setSettingsOpen(true); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".settings-content .permission-trigger")?.focus()); }
    }}
      onConfirm={() => {
        setFullAccessDialogOpen(false);
        if (returnToSettings) { setReturnToSettings(false); setSettingsOpen(true); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".settings-content .permission-trigger")?.focus()); }
        void selectPolicy("allow");
      }} />}
    {settingsOpen && <SettingsDialog workspaces={bootstrap?.workspaces || []} runtime={runtime}
      onRefreshRuntime={activeSession ? () => loadRuntime(activeSession) : undefined}
      onComputerCommand={activeSession && !busy && projection?.state.phase === "idle" && !pendingOperation ? async command => {
        const source = activeSession, current = captureOperation();
        setBusy(true);
        try {
          const result = await api.rpc<{ error?: string }>(source.id, "command.execute", { command: `/computer ${command}` }, source.workspaceId);
          if (result.error) throw new Error(result.error);
          if (current()) await loadRuntime(source);
        } catch (error) { if (current()) showError(error); throw error; }
        finally { if (current()) { setBusy(false); setPendingOperation(api.pendingOperation(source.id, source.workspaceId)); } }
      } : undefined}
      initialFocus={settingsInitialFocus}
      trust={trust.status} onManageTrust={(activeSession || draftSession) && !busy ? () => void manageTrust(true) : undefined}
      onOpenShortcuts={() => openShortcuts(true)} onManagePlugins={activeSession ? () => { setSettingsOpen(false); setWorkbench("plugins"); } : undefined}
      view={stepsView} onViewChange={value => { setStepsView(value); localStorage.setItem("qi-agent.transcript-view", value); }}
      foldedReplies={repliesAfterCollapse} onFoldedRepliesChange={value => { setRepliesAfterCollapse(value); localStorage.setItem("qi-agent.folded-replies", value); }}
      collapseTiming={stepsCollapseTiming} onCollapseTimingChange={value => { setStepsCollapseTiming(value); localStorage.setItem("qi-agent.collapse-timing", value); }}
      theme={theme} onThemeChange={setTheme} onClose={() => setSettingsOpen(false)}
      policy={policy} onPolicyChange={mode => {
        if (needsFullAccessConfirmation(mode)) { setReturnToSettings(true); setSettingsOpen(false); }
        requestPolicy(mode);
      }}
      onProvidersChanged={async () => {
        const current = captureOperation();
        const modelCurrent = modelScope.current.capture();
        const source = activeSession || draftSession;
        if (!source) return;
        const next = await api.rpc<{ current: ModelEntry | null; providers: ModelEntry[] }>(source.id, "model.list", {}, source.workspaceId);
        if (!current() || !modelCurrent()) return;
        setModels(next);
        const selected = next.providers.find(entry => entry.id === pendingModel) || next.current;
        setPendingModel(selected?.id || null);
        if (selected?.id !== pendingModel || !selected?.["thinking-levels"]?.includes(pendingThinking || "")) {
          setPendingThinking(selected?.["thinking-level"] || null);
        }
      }}
      onAddWorkspace={() => { setSettingsOpen(false); setWorkspaceDialogOpen(true); }} onRemoveWorkspace={removeWorkspace} />}
    {shortcutsOpen && <ShortcutReference onClose={closeShortcuts} context={{ workspace: !!workspaceId, session: !!activeSession, busy, codeView: preferences.codeView }} />}
    {workspaceDialogOpen && <WorkspaceDialog key={desktopWorkspacePath || "manual"} initialPath={desktopWorkspacePath || activeWorkspace?.path} onClose={() => setWorkspaceDialogOpen(false)} onSelect={addWorkspace} />}
    {notice && <div className="toast" role="status">{notice}</div>}
  </div></WorkspaceLinkProvider>;
}
