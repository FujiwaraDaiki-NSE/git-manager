"use client";
import { useEffect, useState } from "react";
import CopyButton from "./copy-button";
import RepositoryFileSource from "./repository-file-source";
import type { Repo } from "./types";
import { updateProjectUrl } from "./project-flow.mjs";
import { buildRepositoryFileHistoryHref } from "./repository-files-tools.mjs";
import { submoduleCommands, submoduleLabels } from "./submodule-status.mjs";

type Entry = { path: string; recorded_commit: string | null; checkout_commit: string | null; status: keyof typeof submoduleLabels };

function RecordedSubject({ path, submodule, recordedCommit }: { path: string; submodule: string; recordedCommit: string }) {
  const [result, setResult] = useState<{ subject: string | null } | "failed" | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ path, submodule, recorded_commit: recordedCommit });
    fetch(`/api/repo/submodule-subject?${query}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const data: { subject: string | null } = await response.json();
        if (!controller.signal.aborted) setResult(data);
      }).catch(() => { if (!controller.signal.aborted) setResult("failed"); });
    return () => controller.abort();
  }, [path, submodule, recordedCommit]);

  if (result === null) return <span role="status">件名を取得中…</span>;
  if (result === "failed") return <span role="alert">件名を取得できませんでした。</span>;
  if (result.subject === null) return <span>記録コミットの件名を参照できません。</span>;
  return <span>{result.subject === "" ? "件名なし" : result.subject}</span>;
}

export default function Submodules({ repo }: { repo: Repo }) {
  const path = repo.path;
  const head = repo.head;
  const hasHead = typeof head === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(head);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [status, setStatus] = useState<"loading" | "success" | "failed">("loading");
  const [retry, setRetry] = useState(0);
  const [resultPath, setResultPath] = useState(path);
  const [definitionOpen, setDefinitionOpen] = useState(false);
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const controller = new AbortController();
    setStatus("loading");
    if (resultPath !== path) setEntries(null);
    setResultPath(path);
    fetch(`/api/repo/submodules?${new URLSearchParams({ path })}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const data: { submodules: Entry[] } = await response.json();
        if (!controller.signal.aborted) {
          setEntries(data.submodules);
          setStatus("success");
        }
      }).catch(() => { if (!controller.signal.aborted) setStatus("failed"); });
    return () => controller.abort();
  }, [path, repo, retry]);
  const visibleEntries = resultPath === path ? entries : null;
  const definitionChanged = repo.entries?.some((entry) => entry.xy !== "??"
    && (entry.path === ".gitmodules" || entry.original_path === ".gitmodules"));
  const hasEntries = visibleEntries !== null && visibleEntries.length > 0;
  const showDefinition = hasHead && (hasEntries || definitionChanged);
  const error = status === "failed" && <div role="alert"><p>サブモジュールの状態を取得できませんでした。</p><button type="button" onClick={() => setRetry(retry + 1)}>再取得</button></div>;
  if (error && !showDefinition) return error;
  // 定義なしでは即座に空で返るため、初回取得表示のちらつきを避ける。
  if (!hasEntries && !showDefinition) return null;
  const historySourceUrl = typeof window !== "undefined"
    ? updateProjectUrl(window.location.href, { gitPath: null, gitTab: null })
    : null;
  return <section className="status-pane" aria-label="サブモジュール">
    <div className="section-head"><h3>サブモジュール</h3><code className="cmdhint">git submodule status</code></div>
    {showDefinition && <details className="statusblock" open={definitionOpen} onToggle={(event) => setDefinitionOpen(event.currentTarget.open)}>
      <summary>親のHEADの <code>.gitmodules</code></summary>
      {definitionOpen && <RepositoryFileSource key={head} label="親のHEAD" path={path} revision={head} file=".gitmodules" />}
    </details>}
    {error}
    {status === "loading" && hasEntries && <p role="status">更新中（前回の結果を表示）</p>}
    {status !== "failed" && hasEntries && <>
      <p>コマンドは親リポジトリの作業パスで実行してください。記録コミットはindex（次のコミットに含める状態）の値です。</p>
      {visibleEntries.map((entry) => <details key={entry.path} className="statusblock" open={openRows[entry.path] === true} onToggle={(event) => {
        const open = event.currentTarget.open;
        setOpenRows((rows) => ({ ...rows, [entry.path]: open }));
      }}>
        <summary><strong><code>{entry.path}</code></strong> <span>{submoduleLabels[entry.status]}</span></summary>
        <p>親のindex <code>{entry.recorded_commit === null ? "競合のため未確定" : entry.recorded_commit}</code>
          {openRows[entry.path] === true && entry.recorded_commit !== null
            && (entry.status === "same" || entry.status === "different") && <>
            {" "}<RecordedSubject key={entry.recorded_commit} path={path} submodule={entry.path} recordedCommit={entry.recorded_commit} />
          </>}
        </p>
        <p>現在のチェックアウト <code>{entry.checkout_commit === null ? "未確定" : entry.checkout_commit}</code></p>
        {historySourceUrl !== null && hasHead && <a className="subtle-button" href={buildRepositoryFileHistoryHref(historySourceUrl, path, head, entry.path, false)}>親での参照更新履歴</a>}
        {entry.status === "same" && <p>親リポジトリの記録コミットと一致しています。</p>}
        {submoduleCommands(entry.status, entry.path, path, entry.recorded_commit, entry.checkout_commit).map(({ meaning, command }) => <div key={command}>
          <p>{meaning}</p><code>{command}</code> <CopyButton value={command} label={`${entry.path}: ${command} をコピー`} />
        </div>)}
      </details>)}
    </>}
  </section>;
}
