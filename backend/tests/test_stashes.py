from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from app import stashes


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
    )
    return result.stdout.decode("utf-8", errors="replace")


def make_repo(tmp_path: Path, object_format: str = "sha1") -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main", f"--object-format={object_format}")
    git(repo, "config", "user.name", "Stash Test")
    git(repo, "config", "user.email", "stash@example.invalid")
    (repo / "tracked.txt").write_text("base\n", encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "base")
    return repo


def test_empty_inventory_is_distinct_from_git_failure(tmp_path: Path):
    repo = make_repo(tmp_path)

    result = stashes.get_stashes(str(repo))

    assert result is not None
    assert result["stashes"] == []
    assert result["command"].startswith("git stash list")
    assert stashes.get_stashes(str(tmp_path / "missing")) is None


def test_saved_path_search_distinguishes_tracked_untracked_and_dropped_stashes(tmp_path: Path, monkeypatch):
    repo = make_repo(tmp_path)
    (repo / "tracked.txt").write_text("dropped\n", encoding="utf-8")
    git(repo, "stash", "push")
    dropped = git(repo, "rev-parse", "stash@{0}").strip()
    git(repo, "stash", "drop")

    (repo / "tracked.txt").unlink()
    (repo / "saved [1].txt").write_text("untracked\n", encoding="utf-8")
    git(repo, "stash", "push", "-u")
    saved = git(repo, "rev-parse", "stash@{0}").strip()
    (repo / "tracked.txt").write_text("deleted\n", encoding="utf-8")
    git(repo, "stash", "push")
    edited = git(repo, "rev-parse", "stash@{0}").strip()

    def unexpected_patch(*_args):
        pytest.fail("saved path search must not read patches")

    calls = []
    run = stashes.gitinfo._run
    run_with_status = stashes.gitinfo._run_with_status

    def recorded_run(repo, args):
        calls.append(args[1])
        return run(repo, args)

    def recorded_inventory(repo, args):
        calls.append(args[0])
        return run_with_status(repo, args)

    monkeypatch.setattr(stashes.gitinfo, "_run", recorded_run)
    monkeypatch.setattr(stashes.gitinfo, "_run_with_status", recorded_inventory)
    monkeypatch.setattr(stashes.gitinfo, "_run_limited", unexpected_patch)
    hashes = [edited, saved, dropped]
    assert stashes.search_saved_path(str(repo), hashes, "saved [1].txt") == {
        "matches": [saved], "tracked_matches": [], "deleted_matches": [], "untracked_matches": [saved],
        "missing": [edited], "unavailable": [dropped],
    }
    assert calls == ["stash", "diff", "diff", "ls-tree"]
    calls.clear()
    assert stashes.search_saved_path(str(repo), hashes, "tracked.txt") == {
        "matches": [edited, saved], "tracked_matches": [edited, saved], "deleted_matches": [saved], "untracked_matches": [],
        "missing": [], "unavailable": [dropped],
    }
    assert calls == ["stash", "diff", "diff"]
    calls.clear()
    assert stashes.search_saved_path(str(repo), hashes, "saved *.txt") == {
        "matches": [], "tracked_matches": [], "deleted_matches": [], "untracked_matches": [],
        "missing": [edited, saved], "unavailable": [dropped],
    }
    assert calls == ["stash", "diff", "diff", "ls-tree"]


def test_multiple_stashes_preserve_git_order_and_allow_each_detail(tmp_path: Path):
    repo = make_repo(tmp_path)
    for subject in ["older", "newer"]:
        (repo / "tracked.txt").write_text(f"{subject}\n", encoding="utf-8")
        git(repo, "stash", "push", "-m", subject)

    inventory = stashes.get_stashes(str(repo))
    assert inventory is not None
    assert [row["selector"] for row in inventory["stashes"]] == ["stash@{0}", "stash@{1}"]
    assert [row["subject"] for row in inventory["stashes"]] == ["On main: newer", "On main: older"]
    assert [row["head_parent"] for row in inventory["stashes"]] == [git(repo, "rev-parse", "HEAD").strip()] * 2
    assert [row["untracked_parent"] for row in inventory["stashes"]] == [None, None]
    for row in inventory["stashes"]:
        detail = stashes.get_stash(str(repo), row["hash"])
        assert detail is not None
        assert detail["subject"] == row["subject"]
        assert detail["tracked"]["files"][0]["path"] == "tracked.txt"


def test_inventory_separator_does_not_strip_subject_contents():
    first, second = "a" * 40, "b" * 40
    head, index = "c" * 40, "d" * 40
    raw = (
        f"{first}\0stash@{{0}}\0 subject\nline \0date\0{head} {index}\0\n"
        f"{second}\0stash@{{1}}\0\nother \0date\0\0\n"
    )
    rows = stashes._parse_inventory(raw)
    assert rows is not None
    assert [row["subject"] for row in rows] == [" subject\nline ", "\nother "]
    assert [row["head_parent"] for row in rows] == [head, None]


def test_stash_inventory_and_detail_keep_tracked_and_untracked_parts_separate(tmp_path: Path):
    repo = make_repo(tmp_path)
    (repo / "tracked.txt").write_text("base\nstaged\n", encoding="utf-8")
    git(repo, "add", "tracked.txt")
    (repo / "tracked.txt").write_text("base\nstaged\nunstaged\n", encoding="utf-8")
    untracked_names = {"line\nbreak.txt", "tab\tfile.txt"}
    for name in untracked_names:
        (repo / name).write_text("untracked\n", encoding="utf-8")
    git(repo, "stash", "push", "-u", "-m", "stash subject")

    inventory = stashes.get_stashes(str(repo))
    assert inventory is not None
    assert len(inventory["stashes"]) == 1
    entry = inventory["stashes"][0]
    assert len(entry["hash"]) == 40
    assert entry["selector"] == "stash@{0}"
    assert entry["subject"] == "On main: stash subject"
    assert entry["date"]
    assert entry["untracked_parent"] == git(repo, "rev-parse", "stash@{0}^3").strip()

    result = stashes.get_stash(str(repo), entry["hash"])
    assert result is not None
    assert result["hash"] == entry["hash"]
    head, index = (result["head_parent"], result["index_parent"])
    assert (head, index) == tuple(git(repo, "rev-parse", "stash@{0}^1", "stash@{0}^2").splitlines())
    assert result["untracked_parent"] == entry["untracked_parent"]
    for name in untracked_names:
        assert git(repo, "show", f"{result['untracked_parent']}:{name}") == "untracked\n"
    staged = git(repo, "diff", head, index)
    unstaged = git(repo, "diff", index, result["hash"])
    assert "\n+staged\n" in staged and "\n+unstaged\n" not in staged
    assert "\n+unstaged\n" in unstaged and "\n+staged\n" not in unstaged
    assert result["tracked"]["available"] is True
    assert [file["path"] for file in result["tracked"]["files"]] == ["tracked.txt"]
    assert result["tracked"]["files"][0]["additions"] == 2
    assert "+staged" in result["tracked"]["patch"]
    assert "+unstaged" in result["tracked"]["patch"]
    assert result["untracked"]["available"] is True
    assert {file["path"] for file in result["untracked"]["files"]} == untracked_names
    assert all(file["additions"] == 1 for file in result["untracked"]["files"])
    assert "untracked" in result["untracked"]["patch"]
    assert entry["hash"] in result["tracked"]["command"]
    assert entry["hash"] in result["untracked"]["command"]
    assert "stash@" not in result["tracked"]["command"]
    assert "apply" not in result["tracked"]["command"]
    assert "pop" not in result["untracked"]["command"]


@pytest.mark.parametrize("object_format", ["sha1", "sha256"])
def test_stash_without_untracked_files_has_explicit_empty_untracked_part(tmp_path: Path, object_format: str):
    repo = make_repo(tmp_path, object_format)
    (repo / "tracked.txt").write_text("changed\n", encoding="utf-8")
    git(repo, "stash", "push", "-u", "-m", "tracked only")
    assert git(repo, "rev-parse", "stash@{0}^3").strip()
    assert git(repo, "ls-tree", "stash@{0}^3") == ""
    entry = stashes.get_stashes(str(repo))["stashes"][0]
    assert entry["untracked_parent"] is None

    result = stashes.get_stash(str(repo), entry["hash"])

    assert result is not None
    assert result["untracked"] == {
        "available": False,
        "files": [],
        "patch": "",
        "patch_truncated": False,
        "command": None,
    }
    assert result["untracked_command"] is None
    assert result["untracked_parent"] is None


def test_invalid_arbitrary_and_vanished_hashes_are_not_inspectable(tmp_path: Path):
    repo = make_repo(tmp_path)
    commit_hash = git(repo, "rev-parse", "HEAD").strip()

    assert stashes.valid_hash("0" * 39) is False
    assert stashes.valid_hash("0" * 40) is True
    with pytest.raises(stashes.StashNotFound):
        stashes.get_stash(str(repo), "0" * 40)
    with pytest.raises(stashes.StashNotFound):
        stashes.get_stash(str(repo), commit_hash)

    (repo / "tracked.txt").write_text("stashed\n", encoding="utf-8")
    git(repo, "stash", "push", "-m", "vanish me")
    entry = stashes.get_stashes(str(repo))["stashes"][0]
    git(repo, "stash", "clear")
    with pytest.raises(stashes.StashNotFound):
        stashes.get_stash(str(repo), entry["hash"])


def test_patch_is_bounded_without_breaking_utf8(tmp_path: Path, monkeypatch):
    repo = make_repo(tmp_path)
    (repo / "tracked.txt").write_text("".join(f"行 {index}\n" for index in range(80)), encoding="utf-8")
    git(repo, "stash", "push", "-m", "large patch")
    entry = stashes.get_stashes(str(repo))["stashes"][0]
    monkeypatch.setattr(stashes, "PATCH_MAX_BYTES", 64)

    result = stashes.get_stash(str(repo), entry["hash"])

    assert result is not None
    assert result["tracked"]["patch_truncated"] is True
    assert len(result["tracked"]["patch"].encode("utf-8")) <= 64
    result["tracked"]["patch"].encode("utf-8").decode("utf-8")
