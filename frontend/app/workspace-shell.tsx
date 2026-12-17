"use client";

import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { clampPaneWidth } from "./ui-preference-tools.mjs";
import { workspaceAttention } from "./home-next-check.mjs";
import { CodeSizeControl, PaneSeparator, paneStyle, usePaneWidth } from "./ui-preferences";
import FaviconBadge from "./favicon-badge";
import { aggregateAgentCounts } from "./home-overview.mjs";
import AgentTimelineSidebar from "./agent-timeline";
import { RepoStreamProvider, useRepoStream } from "./repo-stream";

function WorkspaceContent({ children }: { children: ReactNode }) {
  const { agentEvents, projectSummaries, connected, agentDataLoading, agentDataError, projectsLoading, projectsError } = useRepoStream();
  const [savedSidebarWidth, setSidebarWidth] = usePaneWidth("gitdash.agent-sidebar-width", 340);
  const layout = useRef<HTMLDivElement>(null);
  const [sidebarMaximum, setSidebarMaximum] = useState(340);
  const sidebarWidth = Math.min(savedSidebarWidth, sidebarMaximum);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      // Leave 600px for the main column, plus a 10px separator and two 10px gaps.
      setSidebarMaximum(clampPaneWidth(Math.floor(entry.contentRect.width) - 600 - 30, 280));
    });
    observer.observe(layout.current!);
    return () => observer.disconnect();
  }, []);
  const [collapsed, setCollapsed] = useState(false);
  const [isNarrow, setIsNarrow] = useState(false);
  const [storageIssue, setStorageIssue] = useState(false);
  useEffect(() => {
    try { setCollapsed(localStorage.getItem("gitdash.agent-sidebar-collapsed") === "true"); }
    catch { setStorageIssue(true); }
  }, []);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 900px)");
    // Reordering moves DOM nodes, which drops an open dialog out of the top layer (:modal lost).
    let applied = false;
    let observer: MutationObserver | null = null;
    const stopObserving = () => {
      observer?.disconnect();
      observer = null;
    };
    const update = () => {
      const next = media.matches;
      if (next === applied) {
        stopObserving();
      } else if (!document.querySelector("dialog:modal")) {
        stopObserving();
        applied = next;
        setIsNarrow(next);
      } else if (observer === null) {
        observer = new MutationObserver(update);
        observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ["open"] });
      }
    };
    update();
    media.addEventListener("change", update);
    return () => {
      media.removeEventListener("change", update);
      stopObserving();
    };
  }, []);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem("gitdash.agent-sidebar-collapsed", String(next)); }
    catch { setStorageIssue(true); }
  };
  const waitingCount = useMemo(() => aggregateAgentCounts(projectSummaries).waiting_for_user, [projectSummaries]);
  const attention = workspaceAttention(projectSummaries, projectsLoading, projectsError);
  const primary = <div key="primary" className="workspace-primary">{children}</div>;
  const separator = !collapsed && <PaneSeparator key="separator" width={sidebarWidth} onChange={setSidebarWidth} minimum={280} maximum={sidebarMaximum} label="agentサイドバーの幅" />;
  const sidebar = <div key="timeline" id="workspace-agent-timeline" className="workspace-agent-sidebar" hidden={collapsed}>
    <Suspense fallback={<p role="status">タイムラインを読み込み中…</p>}>
      <AgentTimelineSidebar agentEvents={agentEvents} projectSummaries={projectSummaries}
        connected={connected} loading={agentDataLoading} error={agentDataError} />
    </Suspense>
  </div>;
  return <div ref={layout} style={paneStyle("--agent-sidebar-width", sidebarWidth)} className={`workspace-agent-layout${collapsed ? " is-sidebar-collapsed" : ""}`}>
    <Suspense fallback={null}><FaviconBadge waiting={waitingCount} /></Suspense>
    <div className="agent-sidebar-controls"><CodeSizeControl />
      <button type="button" className="agent-timeline-pause" onClick={toggle} aria-expanded={!collapsed} aria-controls="workspace-agent-timeline">{collapsed ? "agentタイムラインを開く" : "agentタイムラインを折りたたむ"}</button>
      <span title="表示はagentの報告です。マージ準備完了は実際のマージ可否を保証しません。" role="status">{attention}{!connected && " · 再接続中"}</span>
      {storageIssue && <span role="status">開閉状態を保存・復元できません。</span>}
    </div>
    {isNarrow ? [sidebar, primary, separator] : [primary, separator, sidebar]}
  </div>;
}

export default function WorkspaceShell({ children }: { children: ReactNode }) {
  return <RepoStreamProvider><WorkspaceContent>{children}</WorkspaceContent></RepoStreamProvider>;
}
