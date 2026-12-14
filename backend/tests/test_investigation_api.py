"""HTTP acceptance: known repositories, explicit parameters and no mutations."""
import os
from pathlib import Path
import subprocess
import pytest
from fastapi.testclient import TestClient
from app import main

@pytest.fixture
def investigation(tmp_path, monkeypatch):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args], text=True).strip()
    git('init', '-b', 'main')
    git('config', 'user.name', 'API Test')
    git('config', 'user.email', 'api@example.invalid')
    git('config', 'core.hooksPath', '/dev/null')
    (tmp_path / 'file.txt').write_text('one\n')
    git('add', '.')
    git('commit', '-m', 'initial')
    base = git('rev-parse', 'HEAD')
    (tmp_path / 'file.txt').write_text('one\ntwo\n')
    git('commit', '-am', 'second')
    target = git('rev-parse', 'HEAD')
    (tmp_path / 'file.txt').write_text('one\ntwo\nstash\n')
    git('stash', 'push', '-m', 'API stash')
    stash = git('rev-parse', 'refs/stash')
    monkeypatch.setattr(main, 'STATE', {str(tmp_path): {}})
    monkeypatch.setattr(main.paths, 'to_container', lambda value: value)
    return TestClient(main.app), str(tmp_path), base, target, stash, git


def test_untracked_paths_are_literal_exact_and_batched(investigation, monkeypatch):
    from app import ignore_inspector

    client, path, _, _, _, git = investigation
    selected = Path(path) / "linked"
    git("worktree", "add", "-b", "selected", str(selected))
    monkeypatch.setitem(main.STATE, str(selected), {})
    directory = selected / "newdir"
    directory.mkdir()
    nested = directory / "nested"
    nested.mkdir()
    (nested / "child").touch()
    (nested / os.fsdecode(b"invalid-\xff")).touch()
    (Path(path) / "root-only.txt").touch()
    for name in ["file\n日本語 [x].txt", "x.txt", "ignored.log"]:
        (directory / name).touch()
    (selected / ".gitignore").write_text("*.log\n")
    found = "newdir/file\n日本語 [x].txt"
    found_later = "newdir/x.txt"
    long_prefix = "newdir/" + ("長" * 80 + "/") * 3
    candidates = [
        found, "newdir/[x].txt", "newdir/ignored.log", "newdir/nested", "file.txt", "root-only.txt",
        "newdir/nested/invalid-\ufffd", *(f"{long_prefix}{i}" for i in range(2992)), found_later,
    ]
    endpoint = "/api/repo/untracked-paths"
    body = {"path": str(selected), "paths": candidates}
    response = client.post(endpoint, json=body)
    assert response.status_code == 200, response.text
    assert response.json() == {"paths": [found, found_later]}
    assert client.post(endpoint, json={**body, "path": "/unregistered"}).status_code == 404
    for bad_paths in ([], ["../outside"], ["newdir/\x00file"]):
        assert client.post(endpoint, json={**body, "paths": bad_paths}).status_code == 422

    monkeypatch.setattr(ignore_inspector, "_read_bounded", lambda *args, **kwargs: None)
    assert client.post(endpoint, json={**body, "paths": [found]}).status_code == 502


def test_known_repository_endpoints_are_read_only(investigation):
    client, path, base, target, stash, git = investigation
    before = (git('status', '--porcelain=v2'), git('show-ref'), git('stash', 'list'))
    response = client.get('/api/repo/stashes', params={'path': path})
    assert response.status_code == 200
    assert response.json()['stashes'][0]['hash'] == stash
    response = client.get('/api/repo/stash', params={'path': path, 'hash': stash})
    assert response.status_code == 200
    assert 'stash' in response.json()['tracked']['patch']
    response = client.get('/api/repo/compare', params={'path': path, 'base': base, 'target': target, 'mode': 'direct'})
    assert response.status_code == 200
    assert response.json()['files'][0]['path'] == 'file.txt'
    files = client.get('/api/repo/compare-files', params={'path': path, 'base': base, 'target': target, 'mode': 'merge-base'})
    assert files.status_code == 200
    assert files.json() == {'files': response.json()['files']}
    response = client.get('/api/repo/file-history', params={'path': path, 'revision': target, 'file': 'file.txt', 'follow': False, 'offset': 0})
    assert response.status_code == 200
    assert len(response.json()['commits']) == 2
    assert (git('status', '--porcelain=v2'), git('show-ref'), git('stash', 'list')) == before

def test_unknown_repository_and_required_parameters(investigation):
    client, path, base, target, stash, _ = investigation
    compare_params = {'base': base, 'target': target, 'mode': 'direct'}
    endpoints = [
        ('stashes', {}),
        ('stash', {'hash': stash}),
        ('compare', compare_params),
        ('compare-files', compare_params),
        ('file-history', {'revision': target, 'file': 'file.txt', 'follow': False, 'offset': 0}),
    ]
    for endpoint, params in endpoints:
        assert client.get(f'/api/repo/{endpoint}', params={'path': '/unregistered', **params}).status_code == 404
        for field in params:
            missing = {key: value for key, value in params.items() if key != field}
            assert client.get(f'/api/repo/{endpoint}', params={'path': path, **missing}).status_code == 422
    assert client.get('/api/repo/stash', params={'path': path, 'hash': '--help'}).status_code == 422
    assert client.get('/api/repo/compare', params={'path': path, 'base': '--help', 'target': target, 'mode': 'direct'}).status_code == 422
    assert client.get('/api/repo/file-history', params={'path': path, 'revision': target, 'file': '../outside', 'follow': False, 'offset': 0}).status_code == 422


def test_stash_saved_path_rejects_parent_directory(investigation):
    client, path, _, _, stash, _ = investigation
    response = client.post(
        "/api/repo/stash-saved-path",
        json={"path": path, "hashes": [stash], "file": "../outside"},
    )
    assert response.status_code == 422


def test_recovery_candidates_with_unborn_head(tmp_path, monkeypatch):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args], text=True).strip()

    git('init', '-b', 'main')
    git('config', 'user.name', 'API Test')
    git('config', 'user.email', 'api@example.invalid')
    git('config', 'core.hooksPath', '/dev/null')
    path = str(tmp_path)
    monkeypatch.setattr(main, 'STATE', {path: {}})
    monkeypatch.setattr(main.paths, 'to_container', lambda value: value)
    client = TestClient(main.app)
    endpoint = '/api/repo/recovery-candidates'

    response = client.get(endpoint, params={'path': path})
    assert response.status_code == 200
    assert response.json() == {'commits': []}

    git('commit', '--allow-empty', '-m', 'reachable from main')
    git('commit', '--allow-empty', '-m', 'retained only in reflog')
    lost = git('rev-parse', 'HEAD')
    git('reset', '--hard', 'HEAD^')
    git('symbolic-ref', 'HEAD', 'refs/heads/unborn')

    response = client.get(endpoint, params={'path': path})
    assert response.status_code == 200
    candidates = response.json()['commits']
    assert [candidate['hash'] for candidate in candidates] == [lost]
    assert candidates[0]['sources']

    (tmp_path / '.git/refs/heads/unborn').write_text(f"{'f' * 40}\n")
    assert client.get(endpoint, params={'path': path}).status_code == 502


@pytest.mark.parametrize(('mode', 'option'), [('content', '-S'), ('diff-regex', '-G')])
def test_commit_content_search_pages_matching_changes_at_fixed_shas(investigation, mode, option):
    from pathlib import Path

    client, path, _, _, _, git = investigation
    source = Path(path) / 'file.txt'
    needle = "flag 'value'.[1]"
    for i in range(52):
        source.write_text(f'{needle}\n' if i % 2 == 0 else f'other {i}\n')
        git('commit', '-am', f'change {i}')
    source.write_text(f'{needle}\nanchor\n')
    git('commit', '-am', 'add flag')
    source.write_text(f'rewritten {needle}\nanchor\n')
    git('commit', '-am', 'rewrite flag without changing its count')
    rewrite = git('rev-parse', 'HEAD')
    git('commit', '--allow-empty', '-m', needle)
    pattern = needle if mode == 'content' else r"flag 'value'[.]\[1\]$"
    params = dict(path=path, scope='main', grep=pattern, author='API Test', since_at='', until_at='', file='file.txt', offset=0)
    endpoint = '/api/repo/commit-search'
    assert client.get(endpoint, params=params).status_code == 422
    assert client.get(endpoint, params={**params, 'mode': 'invalid'}).status_code == 422
    message = client.get(endpoint, params={**params, 'mode': 'message'}).json()
    assert message['commits'] == []
    expected = git('log', '--format=%H', f'{option}{pattern}', 'main', '--', 'file.txt').splitlines()
    assert len(expected) == (53 if mode == 'content' else 54)
    assert (rewrite in expected) == (mode == 'diff-regex')
    response = client.get(endpoint, params={**params, 'mode': mode})
    assert response.status_code == 200, response.text
    first = response.json()
    assert first['has_more']
    source.write_text('removed after search\n')
    git('commit', '-am', 'advance main')
    response = client.post(endpoint, json={**params, 'mode': mode, 'offset': 50, 'fixed_shas': first['fixed_shas']})
    assert response.status_code == 200, response.text
    second = response.json()
    assert not second['has_more']
    assert second['fixed_shas'] == first['fixed_shas']
    assert [commit['hash'] for commit in first['commits'] + second['commits']] == expected
    for page in (first, second):
        lines = subprocess.check_output(['bash', '-c', page['command']], cwd=path, text=True).splitlines()
        assert [line.split()[0] for line in lines] == [git('rev-parse', '--short', commit['hash']) for commit in page['commits']]


def test_invalid_diff_regex_is_a_client_error(investigation):
    client, path, _, _, _, _ = investigation
    endpoint = '/api/repo/commit-search'
    params = dict(path=path, scope='main', mode='diff-regex', grep='[', author='',
                  since_at='', until_at='', file='', offset=0)
    for response in (client.get(endpoint, params=params), client.post(endpoint, json={**params, 'fixed_shas': []})):
        assert response.status_code == 422
        assert response.json() == {'detail': '正規表現を確認してください'}
    assert client.get(endpoint, params={**params, 'mode': 'content'}).status_code == 200


def test_branch_pairs_are_loaded_separately_without_changing_relations(investigation, monkeypatch, tmp_path_factory):
    from app import branch_ref_relations, config, github
    client, path, _, _, _, git = investigation
    git('branch', 'topic', 'HEAD~1')
    monkeypatch.setattr(config, 'DATA_DIR', tmp_path_factory.mktemp('branch-pairs-data'))
    monkeypatch.setattr(github, 'load', lambda repo: github.unavailable('test'))
    before = (git('status', '--porcelain=v2'), git('show-ref'))
    response = client.get('/api/project', params={'path': path})
    assert response.status_code == 200
    payload = response.json()
    assert 'pairs' not in payload['branch_connections']
    response = client.get('/api/repo/branch-pairs', params={'path': path})
    assert response.status_code == 200
    assert response.json() == branch_ref_relations.build(path, payload['branch_rows'])
    assert response.json()['refs'] == payload['branch_connections']['refs']
    assert len(response.json()['pairs']) == 1
    assert client.get('/api/repo/branch-pairs', params={'path': '/unregistered'}).status_code == 404
    assert client.get('/api/repo/branch-pairs').status_code == 422
    assert (git('status', '--porcelain=v2'), git('show-ref')) == before


def test_reference_investigation_endpoints_preserve_git_state(investigation):
    client, path, base, target, stash, git = investigation
    git('tag', 'v1', base)
    git('tag', '-a', 'v2', '-m', 'Release notes', target)
    before = (git('status', '--porcelain=v2'), git('show-ref'), git('reflog', '--format=%H:%gs'))
    response = client.get('/api/repo/tags', params={'path': path})
    assert response.status_code == 200
    assert 'v1' in response.text and 'v2' in response.text
    response = client.get('/api/repo/tag', params={'path': path, 'name': 'v2'})
    assert response.status_code == 200
    assert 'Release notes' in response.text
    response = client.get('/api/repo/reflog', params={'path': path, 'ref': 'HEAD'})
    assert response.status_code == 200
    assert 'second' in response.text
    assert (git('status', '--porcelain=v2'), git('show-ref'), git('reflog', '--format=%H:%gs')) == before
    for endpoint, params in [('tags', {}), ('tag', {'name': 'v2'}), ('reflog', {'ref': 'HEAD'})]:
        assert client.get(f'/api/repo/{endpoint}', params={'path': '/unregistered', **params}).status_code == 404
        if params:
            assert client.get(f'/api/repo/{endpoint}', params={'path': path}).status_code == 422
    assert client.get('/api/repo/tag', params={'path': path, 'name': '--help'}).status_code == 404
    assert client.get('/api/repo/tag', params={'path': path, 'name': '../bad'}).status_code == 422
    assert client.get('/api/repo/reflog', params={'path': path, 'ref': '--all'}).status_code == 422


def test_file_and_line_investigations_are_pinned_and_read_only(investigation):
    import base64
    client, path, base, target, stash, git = investigation
    from pathlib import Path
    source = Path(path) / 'file.txt'
    source.write_text('staged\ntwo\n')
    git('add', 'file.txt')
    source.write_text('staged\nworking\n')
    before = (git('status', '--porcelain=v2'), git('show-ref'), git('diff', '--cached'), git('diff'))
    response = client.get('/api/repo/files', params={'path': path, 'revision': target})
    assert response.status_code == 200
    assert response.json()['pinned_hash'] == target
    assert 'file.txt' in response.text
    response = client.get('/api/repo/file', params={'path': path, 'revision': target, 'file': 'file.txt'})
    assert response.status_code == 200
    blob = response.json()
    assert base64.b64decode(blob.pop('content_base64')) == b'one\ntwo\n'
    response = client.get('/api/repo/file-text', params={'path': path, 'revision': target, 'file': 'file.txt'})
    assert response.status_code == 200
    assert response.json() == blob
    response = client.get('/api/repo/blame', params={'path': path, 'revision': target, 'file': 'file.txt', 'start': 1, 'end': 2})
    assert response.status_code == 200
    assert 'API Test' in response.text
    for stage, expected, excluded in [('staged', '+staged', '+working'), ('unstaged', '+working', '+staged')]:
        response = client.get('/api/repo/worktree-diff', params={'path': path, 'stage': stage, 'file': 'file.txt', 'ignoreWhitespace': False})
        assert response.status_code == 200
        assert expected in response.json()['patch']
        assert excluded not in response.json()['patch']
    assert (git('status', '--porcelain=v2'), git('show-ref'), git('diff', '--cached'), git('diff')) == before


def test_gitlink_returns_recorded_sha_when_commit_is_absent(investigation):
    client, path, _, _, _, git = investigation
    recorded_sha = 'a' * 40
    git('update-index', '--add', '--cacheinfo', f'160000,{recorded_sha},submodule')
    git('commit', '-m', 'record a submodule commit')
    revision = git('rev-parse', 'HEAD')
    response = client.get('/api/repo/file', params={'path': path, 'revision': revision, 'file': 'submodule'})
    assert response.status_code == 200
    data = response.json()
    assert data['kind'] == 'gitlink'
    assert data['hash'] == recorded_sha
    assert data['size'] is None
    assert data['downloadable'] is False
    assert data['content_base64'] == ''


def test_file_endpoints_reject_missing_unsafe_and_unknown_inputs(investigation):
    client, path, base, target, stash, git = investigation
    endpoints = [('files', {'revision': target}), ('file', {'revision': target, 'file': 'file.txt'}), ('blame', {'revision': target, 'file': 'file.txt', 'start': 1, 'end': 1}), ('worktree-diff', {'stage': 'staged', 'file': '', 'ignoreWhitespace': False})]
    for endpoint, params in endpoints:
        assert client.get(f'/api/repo/{endpoint}', params={'path': '/unregistered', **params}).status_code == 404
        for field in params:
            missing = {key: value for key, value in params.items() if key != field}
            assert client.get(f'/api/repo/{endpoint}', params={'path': path, **missing}).status_code == 422
        if 'file' in params:
            assert client.get(f'/api/repo/{endpoint}', params={'path': path, **params, 'file': '../outside'}).status_code == 422


def test_content_and_file_rules_endpoints_are_explicit_and_read_only(investigation):
    from pathlib import Path
    client, path, _, _, _, git = investigation
    root = Path(path)
    (root / '.gitignore').write_text('*.log\n!keep.log\n')
    (root / '.gitattributes').write_text('*.txt text eol=lf\n')
    git('add', '.gitignore', '.gitattributes')
    git('commit', '-m', 'Add explicit file rules')
    revision = git('rev-parse', 'HEAD')
    (root / 'debug.log').write_text('ignored\n')
    (root / 'keep.log').write_text('not ignored\n')
    before = (git('status', '--porcelain=v2'), git('show-ref'), git('diff'), git('diff', '--cached'))
    search = {'path': path, 'revision': revision, 'query': 'two', 'caseSensitive': True, 'directory': ''}
    response = client.get('/api/repo/content-search', params=search)
    assert response.status_code == 200
    assert revision in response.text and 'file.txt' in response.text and 'two' in response.text
    for endpoint in ('ignored', 'eol'):
        response = client.get('/api/repo/' + endpoint, params={'path': path})
        assert response.status_code == 200
        assert ('debug.log' if endpoint == 'ignored' else 'file.txt') in response.text
    response = client.post('/api/repo/check-ignore', json={'path': path, 'paths': ['debug.log', 'keep.log', 'file.txt']})
    assert response.status_code == 200
    assert '*.log' in response.text and '!keep.log' in response.text
    response = client.post('/api/repo/attributes', json={'path': path, 'paths': ['file.txt'], 'mode': 'worktree'})
    assert response.status_code == 200
    assert 'eol' in response.text and 'lf' in response.text
    assert (git('status', '--porcelain=v2'), git('show-ref'), git('diff'), git('diff', '--cached')) == before
    assert client.get('/api/repo/content-search', params={**search, 'path': '/unregistered'}).status_code == 404
    for field in search:
        assert client.get('/api/repo/content-search', params={k: v for k, v in search.items() if k != field}).status_code == 422
    for endpoint, body in [('check-ignore', {'path': path, 'paths': ['file.txt']}), ('attributes', {'path': path, 'paths': ['file.txt'], 'mode': 'worktree'})]:
        assert client.post('/api/repo/' + endpoint, json={**body, 'path': '/unregistered'}).status_code == 404
        assert client.post('/api/repo/' + endpoint, json={**body, 'paths': ['../outside']}).status_code == 422
        for field in body:
            assert client.post('/api/repo/' + endpoint, json={k: v for k, v in body.items() if k != field}).status_code == 422


def test_tracked_ignore_inventory_endpoint_lists_cached_ignored_paths(investigation):
    client, path, _, _, _, _ = investigation
    root = Path(path)
    (root / '.gitignore').write_text('file.txt\n', encoding='utf-8')

    response = client.get('/api/repo/ignored-tracked', params={'path': path})

    assert response.status_code == 200
    data = response.json()
    assert [entry['path'] for entry in data['entries']] == ['file.txt']
    assert data['entries'][0]['tracked'] is True
    assert data['entries'][0]['source'] == '.gitignore'
    assert data['command'] == 'git ls-files --cached --deduplicate --ignored --exclude-standard -z'


def test_content_search_comparison_accepts_a_path_missing_from_the_target(investigation):
    client, path, _, base, _, git = investigation
    git("rm", "file.txt")
    (Path(path) / "other.txt").write_text("one\n")
    git("add", "other.txt")
    git("commit", "-m", "replace scoped file")
    target = git("rev-parse", "HEAD")
    endpoint = "/api/repo/content-search"
    params = {"path": path, "query": "one", "directory": "file.txt", "caseSensitive": True}

    base_response = client.get(endpoint, params={**params, "revision": base})
    assert base_response.status_code == 200
    assert base_response.json()["matches"] == [{"path": "file.txt", "line": 1, "text": "one"}]
    assert client.get(endpoint, params={**params, "revision": target}).status_code == 422

    response = client.get(endpoint, params={**params, "revision": target, "comparison": True})
    assert response.status_code == 200
    assert response.json() == {
        **base_response.json(), "revision": target, "pinned_hash": target, "matches": [], "truncated": False,
    }
    invalid = client.get(endpoint, params={**params, "revision": "does-not-exist", "comparison": True})
    assert invalid.status_code == 502


def test_file_rule_git_failures_do_not_become_empty_results(investigation, monkeypatch):
    client, path, _, revision, _, _ = investigation
    for module, function in [(main.content_search, 'get_content_search'), (main.ignore_inspector, 'inventory_ignored'), (main.ignore_inspector, 'check_ignore'), (main.file_attributes, 'get_eol_inventory'), (main.file_attributes, 'inspect_attributes')]:
        monkeypatch.setattr(module, function, lambda *args: None)
    for endpoint, params in [('content-search', {'path': path, 'revision': revision, 'query': 'x', 'directory': '', 'caseSensitive': True}), ('ignored', {'path': path}), ('eol', {'path': path})]:
        assert client.get('/api/repo/' + endpoint, params=params).status_code == 502
    for endpoint, body in [('check-ignore', {'path': path, 'paths': ['file.txt']}), ('attributes', {'path': path, 'paths': ['file.txt'], 'mode': 'worktree'})]:
        assert client.post('/api/repo/' + endpoint, json=body).status_code == 502


def test_object_investigations_verify_snapshots_and_preserve_conflicts(investigation):
    from pathlib import Path
    client, path, base, target, _, git = investigation
    git('checkout', '-b', 'conflict-feature', base)
    (Path(path) / 'file.txt').write_text('theirs\n')
    git('commit', '-am', 'conflicting change')
    git('checkout', 'main')
    result = subprocess.run(['git', '-C', path, 'merge', 'conflict-feature'], capture_output=True)
    assert result.returncode == 1
    before = (git('status', '--porcelain=v2'), git('show-ref'), git('diff'), git('diff', '--cached'))
    ours, theirs = git('rev-parse', ':2:file.txt'), git('rev-parse', ':3:file.txt')
    requests = [('conflicts', {'path': path}), ('conflict-stage', {'path': path, 'file': 'file.txt', 'stage': 2, 'expectedHash': ours}), ('conflict-comparison', {'path': path, 'file': 'file.txt', 'fromStage': 2, 'toStage': 3, 'fromHash': ours, 'toHash': theirs}), ('containment', {'path': path, 'revision': base, 'ref_type': 'all'}), ('tree-sizes', {'path': path, 'revision': target})]
    for endpoint, params in requests:
        response = client.get('/api/repo/' + endpoint, params=params)
        assert response.status_code == 200, (endpoint, response.text)
        assert ('file.txt' if endpoint != 'containment' else base) in response.text
        assert client.get('/api/repo/' + endpoint, params={**params, 'path': '/unregistered'}).status_code == 404
        for field in params:
            assert client.get('/api/repo/' + endpoint, params={k: v for k, v in params.items() if k != field}).status_code == 422
    base_blob = git('rev-parse', ':1:file.txt')
    for stage, blob in [(2, ours), (3, theirs)]:
        params = dict(path=path, file='file.txt', fromStage=1, toStage=stage, fromHash=base_blob, toHash=blob)
        response = client.get('/api/repo/conflict-comparison', params=params)
        assert response.status_code == 200, response.text
        assert response.json()['input'] == {
            'file': 'file.txt', 'from_stage': 1, 'to_stage': stage, 'from_hash': base_blob, 'to_hash': blob,
        }
        assert response.json()['patch'].strip() == git('diff', '--no-ext-diff', '--no-textconv', base_blob, blob, '--')
        assert client.get('/api/repo/conflict-comparison', params={**params, 'fromHash': blob}).status_code == 409
        assert client.get('/api/repo/conflict-comparison', params={**params, 'fromStage': stage}).status_code == 422
    assert client.get('/api/repo/conflict-stage', params={'path': path, 'file': 'file.txt', 'stage': 2, 'expectedHash': '0' * 40}).status_code == 409
    assert client.get('/api/repo/conflict-stage', params={'path': path, 'file': '../outside', 'stage': 2, 'expectedHash': ours}).status_code == 422
    assert (git('status', '--porcelain=v2'), git('show-ref'), git('diff'), git('diff', '--cached')) == before


def test_object_investigation_git_faults_remain_errors(investigation, monkeypatch):
    client, path, base, _, _, _ = investigation
    for module, method in [(main.conflict_inspector, 'get_conflicts'), (main.conflict_inspector, 'get_conflict_stage'), (main.conflict_inspector, 'get_conflict_comparison'), (main.commit_containment, 'get_containment'), (main.tree_sizes, 'get_tree_sizes')]:
        monkeypatch.setattr(module, method, lambda *args: None)
    for endpoint, params in [('conflicts', {'path': path}), ('conflict-stage', {'path': path, 'file': 'file.txt', 'stage': 2, 'expectedHash': base}), ('conflict-comparison', {'path': path, 'file': 'file.txt', 'fromStage': 2, 'toStage': 3, 'fromHash': base, 'toHash': base}), ('containment', {'path': path, 'revision': base, 'ref_type': 'all'}), ('tree-sizes', {'path': path, 'revision': base})]:
        assert client.get('/api/repo/' + endpoint, params=params).status_code == 502
