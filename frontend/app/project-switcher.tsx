"use client";

import "./project-switcher.css";
import { useRepoStream } from "./repo-stream";
import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { agentStateLabel, agentTaskState, eventTime } from "./agent-overview.mjs";
import { FAVORITES_STORAGE_KEY, parseFavoriteIds } from "./home-overview.mjs";
import {
  DETACHED_HEAD_LABEL,
  PROJECT_SWITCHER_ORDERS,
  RECENT_PROJECT_PATHS_STORAGE_KEY,
  filterProjectSwitcherProjects,
  findProjectSwitcherAgentReports,
  findProjectSwitcherWorktrees,
  parseRecentProjectPaths,
  projectSwitcherResultIndex,
  recordRecentProjectPath,
  serializeRecentProjectPaths,
  sortProjectSwitcherProjects,
} from "./project-switcher-tools.mjs";

type ProjectSwitcherOrder = typeof PROJECT_SWITCHER_ORDERS[number];
const CHANGED_FILE_DISPLAY_LIMIT = 5;

const orderLabels: Record<ProjectSwitcherOrder, string> = {
  recent: "最近の活動",
  "last-opened": "最後に開いた順",
  name: "名前",
};

const resultKindLabels = {
  all: "すべて",
  project: "プロジェクト",
  worktree: "作業ディレクトリ",
  report: "agent報告",
};
type ResultKind = keyof typeof resultKindLabels;

function resultAnchors(dialog: HTMLDialogElement | null) {
  return dialog
    ? Array.from(dialog.querySelectorAll<HTMLAnchorElement>("[data-project-switch-result]"))
    : [];
}

function focusResult(dialog: HTMLDialogElement | null, index: number) {
  resultAnchors(dialog)[index]?.focus();
}

function readRecentPaths() {
  try {
    return parseRecentProjectPaths(window.localStorage.getItem(RECENT_PROJECT_PATHS_STORAGE_KEY));
  } catch {
    return null;
  }
}

export default function ProjectSwitcher({ currentPath, homeQuery }: { currentPath: string | null; homeQuery: string | null }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchHintId = useId();
  const { repos, reposLoading, projectSummaries: projects, projectsLoading: loading, projectsError, refreshProjects, subscribeProjectsLiveUpdates } = useRepoStream();
  const error = !loading && projectsError !== null;
  const initialLoading = loading && projects.length === 0;
  const showResults = open && (projects.length > 0 || (!initialLoading && !error));
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [favoritesStorageIssue, setFavoritesStorageIssue] = useState(false);
  const [recentPaths, setRecentPaths] = useState<string[]>([]);
  const [recentReady, setRecentReady] = useState(false);
  const [recentStorageIssue, setRecentStorageIssue] = useState(false);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [recentOnly, setRecentOnly] = useState(false);
  const [order, setOrder] = useState<ProjectSwitcherOrder>("recent");
  const [resultKind, setResultKind] = useState<ResultKind>("all");
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const recentPathsRef = useRef<string[]>([]);

  const updateQuery = (value: string) => {
    setQuery(value);
    if (!value.trim()) setResultKind("all");
  };

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k" && !event.isComposing) {
        event.preventDefault();
        if (event.repeat) return;
        if (!open) previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [open]);

  useEffect(() => {
    if (!open) {
      dialog.current?.close();
      if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
      previousFocus.current = null;
      updateQuery("");
      return;
    }
    if (!dialog.current?.open) dialog.current?.showModal();
    input.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    refreshProjects();
    return subscribeProjectsLiveUpdates();
  }, [open, refreshProjects, subscribeProjectsLiveUpdates]);

  useEffect(() => {
    if (!open) return;
    const syncFavorites = () => {
      try {
        const parsed = parseFavoriteIds(window.localStorage.getItem(FAVORITES_STORAGE_KEY));
        setFavoritesStorageIssue(parsed === null);
        if (parsed !== null) setFavorites(new Set(parsed));
      } catch {
        setFavoritesStorageIssue(true);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== FAVORITES_STORAGE_KEY && event.key !== null) return;
      if (event.storageArea === window.localStorage) syncFavorites();
    };
    syncFavorites();
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [open]);

  useEffect(() => {
    const syncRecentPaths = () => {
      const saved = readRecentPaths();
      setRecentStorageIssue(saved === null);
      if (saved === null) return;
      recentPathsRef.current = saved;
      setRecentPaths(saved);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== RECENT_PROJECT_PATHS_STORAGE_KEY && event.key !== null) return;
      if (event.storageArea !== window.localStorage) return;
      syncRecentPaths();
    };

    syncRecentPaths();
    setRecentReady(true);
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const updateRecentPaths = (paths: string[]) => {
    recentPathsRef.current = paths;
    setRecentPaths(paths);
  };

  const rememberRecentPath = (path: string | null) => {
    if (path === null || !recentReady) return;
    const saved = readRecentPaths();
    if (saved === null) {
      setRecentStorageIssue(true);
      updateRecentPaths(recordRecentProjectPath(recentPathsRef.current, path));
      return;
    }
    const next = recordRecentProjectPath(saved, path);
    try {
      if (saved[0] !== path) {
        window.localStorage.setItem(RECENT_PROJECT_PATHS_STORAGE_KEY, serializeRecentProjectPaths(next));
      }
    } catch {
      setRecentStorageIssue(true);
      updateRecentPaths(recordRecentProjectPath(recentPathsRef.current, path));
      return;
    }
    updateRecentPaths(next);
    setRecentStorageIssue(false);
  };

  useEffect(() => {
    rememberRecentPath(currentPath);
    // currentPath and the completed initial read are the only events that
    // should record a visit here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, recentReady]);

  const clearRecentHistory = () => {
    updateRecentPaths([]);
    try {
      window.localStorage.removeItem(RECENT_PROJECT_PATHS_STORAGE_KEY);
      setRecentStorageIssue(false);
    } catch {
      setRecentStorageIssue(true);
    }
  };

  const orderedProjects = useMemo(() => showResults ? sortProjectSwitcherProjects(projects, order, recentPaths) : [], [showResults, projects, order, recentPaths]);
  const filters = useMemo(() => ({ query, favoritesOnly, recentOnly, favoriteIds: favorites, recentPaths }), [query, favoritesOnly, recentOnly, favorites, recentPaths]);
  const matches = useMemo(() => showResults ? filterProjectSwitcherProjects(orderedProjects, filters) : [], [showResults, orderedProjects, filters]);
  const worktreeMatches = useMemo(() => showResults ? findProjectSwitcherWorktrees(orderedProjects, repos, filters, homeQuery) : [], [showResults, orderedProjects, repos, filters, homeQuery]);
  const reportMatches = useMemo(() => showResults ? findProjectSwitcherAgentReports(orderedProjects, repos, filters, homeQuery) : [], [showResults, orderedProjects, repos, filters, homeQuery]);

  const previousProject = useMemo(() => {
    if (!showResults || currentPath === null) return null;
    for (const path of recentPaths) {
      if (path === currentPath) continue;
      const project = projects.find((project) => project.main_path === path);
      if (project !== undefined) return { path, name: project.name };
    }
    return null;
  }, [showResults, currentPath, recentPaths, projects]);

  const projectHref = (path: string) => `/project?path=${encodeURIComponent(path)}&tab=flow&range=7d${homeQuery ? `&home=${encodeURIComponent(homeQuery)}` : ""}`;
  const focusFirstResult = (kind: "project" | "worktree" | "report") => {
    dialog.current?.querySelector<HTMLAnchorElement>(`[data-project-switch-result="${kind}"]`)?.focus();
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeSwitcher();
      return;
    }
    const anchors = resultAnchors(dialog.current);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      anchors[0]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      anchors[anchors.length - 1]?.focus();
    } else if (event.key === "Enter" && anchors[0]) {
      event.preventDefault();
      anchors[0].click();
    }
  };

  const handleResultKeyDown = (event: ReactKeyboardEvent<HTMLAnchorElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && input.current) {
      event.preventDefault();
      input.current.focus();
      input.current.setSelectionRange(query.length, query.length);
      return;
    }
    const anchors = resultAnchors(dialog.current);
    const index = anchors.indexOf(event.currentTarget);
    const next = projectSwitcherResultIndex(event.key, index, anchors.length);
    if (next === null) return;
    event.preventDefault();
    focusResult(dialog.current, next);
  };

  const closeSwitcher = () => setOpen(false);
  const handleResultClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented) return;
    // Modified clicks open another tab; keep this switcher and its search as-is.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    previousFocus.current = null;
    closeSwitcher();
  };
  const hasQuery = query.trim().length > 0;
  const visibleProjects = resultKind === "all" || resultKind === "project" ? matches : [];
  const visibleWorktrees = resultKind === "all" || resultKind === "worktree" ? worktreeMatches : [];
  const visibleReports = resultKind === "all" || resultKind === "report" ? reportMatches : [];
  const worktreesLoading = useMemo(() => {
    if (!showResults || !hasQuery) return false;
    if (reposLoading) return true;
    const scope = filterProjectSwitcherProjects(orderedProjects, { ...filters, query: "" });
    const ids = new Set(scope.filter((project) => project.main_path !== null).map((project) => project.id));
    return [...repos.values()].some((repo) => repo.pending && repo.worktree_state !== "prunable" && ids.has(repo.common_dir));
  }, [showResults, hasQuery, reposLoading, orderedProjects, filters, repos]);
  const waitingForWorktrees = worktreesLoading && (resultKind === "all" || resultKind === "worktree");
  const worktreeCount = worktreesLoading ? "作業ディレクトリを取得中…" : `${worktreeMatches.length} 作業ディレクトリ`;
  const activeFilterLabel = favoritesOnly && recentOnly
    ? "お気に入り・最近見たもの"
    : favoritesOnly
      ? "お気に入りのみ"
      : recentOnly
        ? "最近見たもの"
        : null;
  const emptyMessage = hasQuery
    ? resultKind === "all"
      ? "一致するプロジェクト、作業ディレクトリ、agent報告がありません。"
      : `一致する${resultKindLabels[resultKind]}がありません。`
    : activeFilterLabel !== null
      ? `「${activeFilterLabel}」に一致するプロジェクトがありません。`
      : "一致するプロジェクトがありません。";

  const handleEmptyReset = () => {
    if (hasQuery) {
      updateQuery("");
    } else {
      setFavoritesOnly(false);
      setRecentOnly(false);
    }
    input.current?.focus();
  };

  return <>
    <button className="project-switch-trigger" type="button" aria-haspopup="dialog" aria-expanded={open} onClick={(event) => { previousFocus.current = event.currentTarget; setOpen(true); }}>プロジェクトを切り替え <kbd>Ctrl K</kbd></button>
    <dialog className="project-switch-dialog" ref={dialog} aria-labelledby="project-switch-title" onCancel={(event) => { event.preventDefault(); closeSwitcher(); }} onClick={(event) => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeSwitcher(); } }}>
      <div className="project-switch-heading"><div><span className="eyebrow">QUICK SWITCH</span><h2 id="project-switch-title">プロジェクトを切り替え</h2></div><button className="icon-close" type="button" aria-label="プロジェクトの切り替えを閉じる" onClick={closeSwitcher}>×</button></div>
      <div className="project-switch-search">
        <label><span className="sr-only">プロジェクト・ブランチ・作業ディレクトリ・変更ファイル・agent報告を検索</span><input ref={input} type="search" placeholder="プロジェクト名・ブランチ名・変更ファイル・agent報告など" aria-describedby={searchHintId} value={query} onChange={(event) => updateQuery(event.target.value)} onKeyDown={handleSearchKeyDown} /></label>
        <p className="project-switch-local-note" id={searchHintId}>作業パス・リモート・取得済みの変更パスも検索できます。agent報告は「実行中」や個別の状態名・要約・質問の語を、プロジェクト名・ブランチ名・報告先の絶対パスと組み合わせて検索できます。空白を含む絶対パスは半角の二重引用符で囲みます。作業ディレクトリは「{DETACHED_HEAD_LABEL}」やHEADのSHA（先頭4桁から）でも検索できます。</p>
      </div>
      <div className="project-switch-options" role="group" aria-label="プロジェクトの絞り込みと並び順">
        <button className="project-switch-filter" type="button" aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly((value) => !value)}>{favoritesOnly ? "★ お気に入りのみ" : "☆ お気に入りのみ"}</button>
        <button className="project-switch-filter" type="button" aria-pressed={recentOnly} onClick={() => setRecentOnly((value) => !value)}>最近見たもの <span aria-hidden="true">{recentPaths.length}</span></button>
        <label className="project-switch-sort"><span>並び順</span><select aria-label="切り替え一覧の並び順" value={order} onChange={(event) => setOrder(event.target.value as ProjectSwitcherOrder)}>{PROJECT_SWITCHER_ORDERS.map((value) => <option key={value} value={value}>{orderLabels[value]}</option>)}</select></label>
        <button className="subtle-button project-switch-clear" type="button" disabled={!recentPaths.length && !recentStorageIssue} onClick={clearRecentHistory}>最近見た履歴をクリア</button>
      </div>
      <p className="project-switch-local-note">お気に入りと最近見た履歴は、このブラウザにのみ保存されます。</p>
      {favoritesStorageIssue && <div className="project-switch-storage-issue" role="alert">お気に入りの保存データを読み込めません。ホーム画面で保存を再設定できます。</div>}
      {recentStorageIssue && <div className="project-switch-storage-issue" role="alert">最近見た履歴を保存できないため、この画面では一時的に表示しています。</div>}
      {error && <div className="project-switch-empty" role="alert">プロジェクト一覧を取得できませんでした。{showResults && "前回取得した一覧を表示しています。"}<button className="subtle-button" type="button" onClick={refreshProjects}>再試行</button></div>}
      <div className="project-switch-count">
        <span className="sr-only" role="status">{open && initialLoading ? "プロジェクトを読み込み中…" : showResults ? `${matches.length} プロジェクト${hasQuery ? ` · ${worktreeCount} · ${reportMatches.length} agent報告` : ""}${loading ? " · 更新中" : ""}` : ""}</span>
        {open && initialLoading && <span aria-hidden="true">プロジェクトを読み込み中…</span>}
        {showResults && <>
          {hasQuery && <label>種類 <select aria-label="検索結果の種類" value={resultKind} onChange={(event) => {
            setResultKind(event.target.value as ResultKind);
            input.current?.focus();
          }}>
            {Object.entries(resultKindLabels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
          </select></label>}
          <button type="button" disabled={!visibleProjects.some((project) => project.main_path !== null)} onClick={() => focusFirstResult("project")}>{matches.length} プロジェクト</button>
          {hasQuery && <>
            <button type="button" disabled={visibleWorktrees.length === 0} onClick={() => focusFirstResult("worktree")}>{worktreeCount}</button>
            <button type="button" disabled={!visibleReports.some(({ href }) => href !== null)} onClick={() => focusFirstResult("report")}>{reportMatches.length} agent報告</button>
          </>}
          {loading && <span aria-hidden="true">更新中</span>}
        </>}
      </div>
      {previousProject !== null && <Link prefetch={false} href={projectHref(previousProject.path)} onClick={handleResultClick}>
        <strong>最後に見た別のプロジェクト：{previousProject.name} に戻る</strong><span aria-hidden="true">→</span>
      </Link>}
      {showResults && <div className="project-switch-results">
        {visibleProjects.map((project) => project.main_path === null ? <div className="project-switch-unavailable" key={project.id} aria-disabled="true">{project.name}<span>作業パス未取得</span></div> : <Link prefetch={false} href={projectHref(project.main_path)} key={project.id} data-project-switch-result="project" aria-current={project.main_path === currentPath ? "page" : undefined} onClick={handleResultClick} onKeyDown={handleResultKeyDown}><span><strong>{project.name}</strong><code>{project.main_path}</code></span><span>{project.main_path === currentPath ? "表示中" : "→"}</span></Link>)}
        {visibleWorktrees.map(({ project, path, branch, matchedEntries, matchedHead, matchedByFile, href, statusHref }) => (
          <div key={path} className="project-switch-worktree">
            <Link prefetch={false} href={matchedByFile ? statusHref : href} className="project-switch-worktree-main" data-project-switch-result="worktree" onClick={handleResultClick} onKeyDown={handleResultKeyDown}>
              <span>
                <strong>{branch === null ? `${DETACHED_HEAD_LABEL}（ブランチなし）` : branch}</strong><span>{project.name}</span><code>{path}</code>
                {matchedHead !== null && <code title={matchedHead}>HEAD {matchedHead.slice(0, 7)}<span className="sr-only">（完全値 {matchedHead}）</span></code>}
                {matchedEntries.slice(0, CHANGED_FILE_DISPLAY_LIMIT).map((entry) => <code key={entry.xy + entry.path}>{entry.xy} {entry.original_path !== null && `${entry.original_path} → `}{entry.path}</code>)}
                {matchedEntries.length > CHANGED_FILE_DISPLAY_LIMIT && <span>他 {matchedEntries.length - CHANGED_FILE_DISPLAY_LIMIT} 件</span>}
              </span>
              <span aria-hidden="true">→</span>
            </Link>
            <Link prefetch={false} href={matchedByFile ? href : statusHref} aria-label={`${matchedByFile ? "作業レーン" : "Git状態"}を開く（${path}）`} data-project-switch-result="worktree" onClick={handleResultClick} onKeyDown={handleResultKeyDown}>{matchedByFile ? "作業レーン" : "Git状態"}</Link>
          </div>
        ))}
        {visibleReports.map(({ key, project, task, href }) => {
          const branch = task.branch === "(detached)" ? `${DETACHED_HEAD_LABEL}（ブランチなし）` : task.branch;
          const reportedAt = eventTime(task.occurred_at);
          const content = <span>
            <strong>{branch}</strong><span>{project.name} · {agentStateLabel(agentTaskState(task))}</span>
            {task.summary && <span>{task.summary}</span>}
            {task.decision?.question && <span>質問: {task.decision.question}</span>}
            <small>報告先 <code>{task.worktree ?? "未取得"}</code></small>
            <small>報告時刻 {reportedAt === null ? "未取得" : <time dateTime={task.occurred_at ?? undefined}>{new Date(reportedAt).toLocaleString("ja-JP")}</time>}</small>
          </span>;
          return href === null
            ? <div key={key} className="project-switch-report project-switch-report-unavailable" aria-disabled="true">{content}<small>報告先の作業パスまたはレーンを特定できません</small></div>
            : <Link key={key} prefetch={false} href={href} className="project-switch-report" data-project-switch-result="report" onClick={handleResultClick} onKeyDown={handleResultKeyDown}>{content}<span aria-hidden="true">→</span></Link>;
        })}
        {!waitingForWorktrees && visibleProjects.length === 0 && visibleWorktrees.length === 0 && visibleReports.length === 0 && <div className="project-switch-empty">
          {emptyMessage}
          {(hasQuery || (activeFilterLabel !== null && projects.length > 0)) && <button className="subtle-button" type="button" onClick={handleEmptyReset}>
            {hasQuery ? "検索をクリア" : `「${activeFilterLabel}」の絞り込みを解除`}
          </button>}
        </div>}
      </div>}
      <div className="project-switch-footer"><span><kbd>↓</kbd> 検索結果へ <kbd>↑</kbd><kbd>↓</kbd><kbd>Home</kbd><kbd>End</kbd> 移動 <kbd>/</kbd> 検索欄へ戻る <kbd>Enter</kbd> 開く</span><span><kbd>Esc</kbd> 閉じる</span></div>
    </dialog>
  </>;
}
