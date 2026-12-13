import { AGENT_SUMMARY_LABELS, FAVORITES_STORAGE_KEY, parseFavoriteIds } from "./home-overview.mjs";
import { agentReportKey, agentStateLabel, agentStatePriority, agentTaskState, compareAgentEvents, isActiveAgentStatus, projectLatestTime } from "./agent-overview.mjs";
import { agentReportLaneId, currentAgentTasks } from "./agent-timeline-tools.mjs";

export { FAVORITES_STORAGE_KEY };

export const DETACHED_HEAD_LABEL = "HEAD切り離し";

/** Browser-local order of recently visited project main paths. */
export const RECENT_PROJECT_PATHS_STORAGE_KEY = "gitdash.project-switcher.recent-paths";

export const PROJECT_SWITCHER_ORDERS = /** @type {const} */ (["recent", "last-opened", "name"]);

/**
 * Parse the browser-local recent path list without accepting a partial value.
 * An absent key is an empty list; malformed data is an explicit storage issue.
 */
export function parseRecentProjectPaths(serialized) {
  if (serialized === null) return [];
  try {
    const value = JSON.parse(serialized);
    return Array.isArray(value) && value.every((item) => typeof item === "string")
      ? [...new Set(value)]
      : null;
  } catch {
    return null;
  }
}

/**
 * Put one exact main_path at the front without changing the input list.
 * A null current path represents the home screen and has no history entry.
 */
export function recordRecentProjectPath(paths, mainPath) {
  if (mainPath === null) return [...paths];
  return [mainPath, ...paths.filter((path) => path !== mainPath)];
}

export function serializeRecentProjectPaths(paths) {
  return JSON.stringify(paths);
}

export function favoriteProjectIds(serialized) {
  const parsed = parseFavoriteIds(serialized);
  return parsed === null ? null : new Set(parsed);
}

function projectMatchesQuery(project, normalizedQuery) {
  if (!normalizedQuery) return true;
  return [project.name, project.main_path, project.remote].some(
    (value) => typeof value === "string" && value.toLocaleLowerCase().includes(normalizedQuery),
  );
}

/**
 * Apply switcher filters while preserving the source array and project IDs.
 * @param {import("./types").ProjectSummary[]} projects
 * @param {{ query: string, favoritesOnly: boolean, recentOnly: boolean, favoriteIds: Set<string>, recentPaths: string[] }} filters
 */
export function filterProjectSwitcherProjects(projects, {
  query,
  favoritesOnly,
  recentOnly,
  favoriteIds,
  recentPaths,
}) {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return projects.filter((project) => {
    if (favoritesOnly && !favoriteIds.has(project.id)) return false;
    if (recentOnly && (project.main_path === null || !recentPaths.includes(project.main_path))) return false;
    return projectMatchesQuery(project, normalizedQuery);
  });
}

/**
 * @param {import("./types").ProjectSummary[]} projects
 * @param {Map<string, import("./types").Repo>} repos
 * @param {Parameters<typeof filterProjectSwitcherProjects>[1]} filters
 * @param {string | null} homeQuery
 */
export function findProjectSwitcherWorktrees(projects, repos, filters, homeQuery) {
  const query = filters.query.trim().toLocaleLowerCase();
  if (!query) return [];
  const terms = query.split(/\s+/);
  const detachedTerm = DETACHED_HEAD_LABEL.toLocaleLowerCase();

  /** @type {Map<string, import("./types").Repo[]>} */
  const matchesByProject = new Map();
  for (const repo of repos.values()) {
    if (repo.pending || repo.worktree_state === "prunable") continue;
    const matches = matchesByProject.get(repo.common_dir);
    if (matches) matches.push(repo);
    else matchesByProject.set(repo.common_dir, [repo]);
  }

  return filterProjectSwitcherProjects(projects, { ...filters, query: "" }).flatMap((project) => {
    const matches = matchesByProject.get(project.id);
    if (project.main_path === null || matches === undefined) return [];
    const mainPath = project.main_path;
    const projectName = project.name.toLocaleLowerCase();
    return matches.flatMap((repo) => {
      const { path } = repo;
      const branch = repo.detached === true || typeof repo.branch !== "string" || !repo.branch ? null : repo.branch;
      if (branch === null && repo.detached !== true) return [];
      const checkoutPath = path.toLocaleLowerCase();
      const branchName = branch?.toLocaleLowerCase();
      const head = typeof repo.head === "string" ? repo.head : null;
      const normalizedHead = head?.toLowerCase();
      const headTerms = terms.filter((term) => /^[0-9a-f]{4,64}$/.test(term) && normalizedHead?.startsWith(term));
      const fileTerms = terms.filter((term) => !projectName.includes(term) && !checkoutPath.includes(term)
        && !branchName?.includes(term) && !headTerms.includes(term)
        && !(repo.detached === true && term === detachedTerm));
      const matchedEntries = repo.entries === undefined ? [] : repo.entries.filter(({ path, original_path }) => {
        const currentPath = path.toLocaleLowerCase();
        const originalPath = original_path?.toLocaleLowerCase();
        const matchesPath = (term) => currentPath.includes(term) || originalPath?.includes(term);
        return terms.some(matchesPath) && fileTerms.every(matchesPath);
      });
      if (fileTerms.length > 0 && matchedEntries.length === 0) return [];
      const lane = branch === null ? `worktree:${path}` : `branch:${branch}`;
      const params = new URLSearchParams({ path: mainPath, tab: "flow", range: "7d" });
      if (homeQuery) params.set("home", homeQuery);
      const statusParams = new URLSearchParams(params);
      statusParams.set("gitPath", path);
      statusParams.set("gitTab", "status");
      params.set("lane", lane);
      return [{
        project, path, branch, matchedEntries,
        matchedHead: headTerms.length > 0 ? head : null,
        matchedByFile: fileTerms.length > 0,
        href: `/project?${params}`, statusHref: `/project?${statusParams}`,
      }];
    });
  });
}

/**
 * @param {import("./types").ProjectSummary[]} projects
 * @param {Map<string, import("./types").Repo>} repos
 * @param {Parameters<typeof filterProjectSwitcherProjects>[1]} filters
 * @param {string | null} homeQuery
 */
export function findProjectSwitcherAgentReports(projects, repos, filters, homeQuery) {
  const query = filters.query.trim();
  if (!query) return [];
  const terms = [...query.matchAll(/"(\/[^"]+)"|(\S+)/g)].map(([, quotedPath, word]) => quotedPath ?? word);
  const filteredProjects = filterProjectSwitcherProjects(projects, { ...filters, query: "" });
  const projectRanks = new Map(filteredProjects.map((project, index) => [project.id, index]));
  /** @type {{ project: import("./types").ProjectSummary, task: import("./types").AgentTask }[]} */
  const reports = currentAgentTasks(filteredProjects);
  return reports.flatMap(({ project, task }) => {
    const summary = task.summary?.toLocaleLowerCase();
    const question = task.decision?.question?.toLocaleLowerCase();
    const projectName = project.name.toLocaleLowerCase();
    const branchName = task.branch?.toLocaleLowerCase();
    const state = agentTaskState(task);
    const stateLabel = state === null ? null : agentStateLabel(state).toLocaleLowerCase();
    const active = isActiveAgentStatus(state);
    const matchesText = (term) => summary?.includes(term) || question?.includes(term)
      || state?.includes(term) || stateLabel?.includes(term)
      || (active && term === AGENT_SUMMARY_LABELS.active);
    // An absolute path term matches the reporting worktree exactly, or text that mentions it.
    if (!terms.some((term) => matchesText(term.toLocaleLowerCase())) || !terms.every((term) => {
      const text = term.toLocaleLowerCase();
      return task.worktree === term || matchesText(text) || projectName.includes(text) || branchName?.includes(text);
    })) return [];
    const lane = agentReportLaneId(project.id, task, repos);
    let href = null;
    if (project.main_path !== null && lane !== null) {
      const params = new URLSearchParams({ path: project.main_path, tab: "flow", range: "7d", lane });
      if (homeQuery) params.set("home", homeQuery);
      href = `/project?${params}`;
    }
    return [{ key: agentReportKey(task), project, task, href }];
  }).sort((left, right) =>
    projectRanks.get(left.project.id) - projectRanks.get(right.project.id)
    || agentStatePriority(left.task.status) - agentStatePriority(right.task.status)
    || compareAgentEvents(right.task, left.task),
  );
}

function projectActivityTime(project) {
  const value = projectLatestTime(project);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function compareProjectName(left, right) {
  return String(left.name).localeCompare(String(right.name))
    || String(left.id).localeCompare(String(right.id));
}

/**
 * Sort switcher results by the selected explicit order. Projects without a
 * recorded visit or activity time follow the known values in their respective orders.
 * @param {import("./types").ProjectSummary[]} projects
 * @param {typeof PROJECT_SWITCHER_ORDERS[number]} order
 * @param {string[]} recentPaths
 */
export function sortProjectSwitcherProjects(projects, order, recentPaths) {
  if (!PROJECT_SWITCHER_ORDERS.includes(order)) {
    throw new Error(`Unknown project switcher order: ${String(order)}`);
  }
  if (order === "last-opened") {
    const visitRanks = new Map(recentPaths.map((path, index) => [path, index]));
    return [...projects].sort((left, right) => {
      const leftRank = left.main_path === null ? undefined : visitRanks.get(left.main_path);
      const rightRank = right.main_path === null ? undefined : visitRanks.get(right.main_path);
      if (leftRank === undefined && rightRank !== undefined) return 1;
      if (leftRank !== undefined && rightRank === undefined) return -1;
      if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) return leftRank - rightRank;
      return compareProjectName(left, right);
    });
  }
  return [...projects].sort((left, right) => {
    if (order === "name") return compareProjectName(left, right);
    const leftTime = projectActivityTime(left);
    const rightTime = projectActivityTime(right);
    if (leftTime === null && rightTime !== null) return 1;
    if (leftTime !== null && rightTime === null) return -1;
    if (leftTime !== null && rightTime !== null && leftTime !== rightTime) return rightTime - leftTime;
    return compareProjectName(left, right);
  });
}

/** Return the next result anchor index for one keyboard navigation key. */
export function projectSwitcherResultIndex(key, index, count) {
  if (count <= 0 || index < 0 || index >= count) return null;
  if (key === "ArrowDown") return (index + 1) % count;
  if (key === "ArrowUp") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
