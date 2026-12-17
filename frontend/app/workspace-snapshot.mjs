import { agentReportKey, eventTime } from "./agent-overview.mjs";
import { currentAgentTasks } from "./agent-timeline-tools.mjs";

export function workspaceFollowUps(projects) {
  return currentAgentTasks(projects)
    .filter(({ task }) => task.status === "waiting_for_user" && !task.decision?.question?.trim())
    .map(({ project, task }) => {
      const time = eventTime(task.occurred_at);
      const text = [
        `${project.name} / ${task.branch}`,
        `作業ディレクトリ: ${task.worktree}`,
        `報告日時: ${time === null ? "時刻未取得" : new Date(time).toLocaleString("ja-JP")}`,
        `報告要約: ${task.summary === null ? "報告内容なし" : task.summary}`,
        "判断してほしい点を教えてください",
      ].join("\n");
      return { key: agentReportKey(task), text };
    });
}

export function workspaceSnapshot(projects, view, capturedAt) {
  return JSON.stringify({
    format: "gitdash-projects-v1", capturedAt, view,
    projects: projects.map((project) => ({
      name: project.name, path: project.main_path, remote: project.remote,
      branches: project.lane_count, worktrees: project.worktree_count,
      git: { ...project.git, ...gitStatusCounts(project, null) },
      gitStatusAvailable: project.git_status_available,
      gitStatusFailed: project.git_status_failed,
      fetchStatus: project.fetch_status && {
        attempted_at: project.fetch_status.attempted_at,
        result: project.fetch_status.result,
        category: project.fetch_status.category,
      },
      agentState: project.agent_state,
      agentCounts: project.agent_priority_counts,
      latestCommit: project.latest_event,
      observedAt: project.latest_observed_at,
    })),
  }, null, 2);
}

function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function gitStatusCounts(project, unavailable) {
  const git = project.git;
  if (!project.git_status_available) return { dirty: unavailable, conflict: unavailable, ahead: unavailable, behind: unavailable };
  return { dirty: count(git?.dirty), conflict: count(git?.conflict), ahead: count(git?.ahead), behind: count(git?.behind) };
}

function summaryRows(projects, unavailableGitCount) {
  return projects.map(project => [
    project.name, project.main_path, project.remote,
    count(project.lane_count), count(project.worktree_count),
    ...Object.values(gitStatusCounts(project, unavailableGitCount)),
    count(project.git_status_failed), project.agent_state,
  ]);
}

function csvCell(value) {
  const text = value === null || value === undefined ? "unknown" : String(value);
  const protectedText = /^[\s]*[=+\-@]/u.test(text) ? `'${text}` : text;
  return `"${protectedText.replaceAll('"', '""')}"`;
}

/** Export precisely the supplied visible rows, including the view and capture time. */
export function workspaceCsv(projects, view, capturedAt) {
  const columns = ['name', 'path', 'remote', 'branches', 'worktrees', 'dirty', 'conflict', 'ahead', 'behind', 'git_status_failed', 'agent_state', 'view', 'captured_at'];
  return '\uFEFF' + [columns, ...summaryRows(projects, '').map(row => [...row, JSON.stringify(view), capturedAt])]
    .map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function markdownCell(value) {
  if (value === null || value === undefined) return '未取得';
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}\[\]()!|]/g, '\\$&').replace(/\r\n|\r|\n/g, '<br>');
}

/** Readable report for pasting into review notes; no inferred zero counts. */
export function workspaceMarkdown(projects, view, capturedAt) {
  const columns = ['プロジェクト', 'パス', 'リモート', 'ブランチ', 'worktree', '変更あり', '競合', '未push', '未pull', 'Git状態の取得失敗', 'agent状態'];
  return [
    '# gitdash プロジェクト一覧', '',
    `一覧の作成時刻: ${markdownCell(capturedAt)}`, `表示件数: ${projects.length}`, '',
    `表示条件: ${markdownCell(JSON.stringify(view))}`, '',
    `| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`,
    ...summaryRows(projects, null).map(row => `| ${row.map(markdownCell).join(' | ')} |`), '',
    '取得失敗がある場合、Git状態の件数は取得できた範囲です。',
    'Gitの件数は該当する作業ディレクトリ数です。未取得は0件を意味しません。',
  ].join('\n');
}
