import json
import os
import shlex
import subprocess
from threading import Barrier, Event
import pytest
from app import investigation


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()


@pytest.fixture
def repo(tmp_path):
    git(tmp_path, 'init', '-b', 'main')
    git(tmp_path, 'config', 'user.name', 'Investigator')
    git(tmp_path, 'config', 'user.email', 'test@example.com')
    (tmp_path / 'shared.txt').write_text('base\n')
    git(tmp_path, 'add', '.')
    git(tmp_path, 'commit', '-m', 'base')
    return tmp_path


def test_overlaps_including_rename_and_untracked(repo, tmp_path):
    other = tmp_path / 'other'
    git(repo, 'worktree', 'add', '-b', 'other', str(other))
    for tree in (repo, other):
        (tree / 'shared.txt').write_text('changed\n')
        (tree / 'new file.txt').write_text('new\n')
    result = investigation.overlaps(str(repo))
    assert result['complete']
    assert [v['path'] for v in result['overlaps']] == ['new file.txt', 'shared.txt']
    assert {xy for v in result['overlaps'] for w in v['worktrees'] for xy in w['xy']} == {' M', '??'}
    git(repo, 'mv', 'shared.txt', 'renamed.txt')
    assert 'shared.txt' in [v['path'] for v in investigation.overlaps(str(repo))['overlaps']]


def test_overlaps_read_four_statuses_concurrently_and_keep_inventory_order(monkeypatch):
    worktrees = ['/main', '/z-missing', '/z-topic', '/a-missing', '/a-topic']
    first_four = Barrier(4, timeout=5)
    fifth_started = Event()

    def read(path, args):
        if args == ['worktree', 'list', '--porcelain', '-z']:
            return ''.join(f'worktree {worktree}\0branch refs/heads{worktree}\0\0' for worktree in worktrees)
        assert args == ['status', '--porcelain=v1', '-z', '--untracked-files=all']
        if path == '/a-topic':
            fifth_started.set()
        else:
            first_four.wait()
            if path != '/a-missing':
                assert fifth_started.wait(timeout=5)
        return None if path in {'/z-missing', '/a-missing'} else ' M shared.txt\0'

    monkeypatch.setattr(investigation.gitinfo, '_run', read)
    assert investigation.overlaps('/main') == {
        'overlaps': [{
            'path': 'shared.txt',
            'worktrees': [
                {'worktree': path, 'branch': f'refs/heads{path}', 'xy': [' M']}
                for path in ['/main', '/z-topic', '/a-topic']
            ],
        }],
        'unavailable': ['/z-missing', '/a-missing'],
        'complete': False,
    }


def test_rename_and_recreated_source_count_once_per_worktree(repo, tmp_path):
    other = tmp_path / 'other'
    git(repo, 'worktree', 'add', '-b', 'other', str(other))
    git(other, 'mv', 'shared.txt', 'renamed.txt')
    (other / 'shared.txt').write_text('recreated\n')
    assert investigation.overlaps(str(repo))['overlaps'] == []

    (repo / 'shared.txt').write_text('changed\n')
    assert investigation.overlaps(str(repo))['overlaps'] == [{
        'path': 'shared.txt',
        'worktrees': [
            {'worktree': str(repo), 'branch': 'refs/heads/main', 'xy': [' M']},
            {'worktree': str(other), 'branch': 'refs/heads/other', 'xy': ['R ', '??']},
        ],
    }]


def test_search_filters_and_paging(repo):
    for i in range(52):
        git(repo, 'commit', '--allow-empty', '-m', f'needle {i}', '-m', 'body match')
    first = investigation.search(str(repo), '--all', 'body match', 'Investigator', '', '', '', 0, 'message')
    second = investigation.search(str(repo), '--all', 'body match', 'Investigator', '', '', '', 50, 'message')
    assert len(first['commits']) == 50 and first['has_more']
    assert len(second['commits']) == 2 and not second['has_more']
    assert not {v['hash'] for v in first['commits']} & {v['hash'] for v in second['commits']}
    assert len(investigation.search(str(repo), '--all', '', '', '', '', 'shared.txt', 0, 'message')['commits']) == 1
    with pytest.raises(ValueError):
        investigation.search(str(repo), '--all', '', '', 'bad-date', '', '', 0, 'message')


def test_message_search_returns_multiline_body_and_empty_body(repo):
    body = "First paragraph.\n\nNeedle only in the body.\n  Indented context."
    git(repo, 'commit', '--allow-empty', '-m', 'Subject', '-m', body)

    matched = investigation.search(str(repo), 'HEAD', 'Needle only', '', '', '', '', 0, 'message')
    assert [(c['subject'], c['body']) for c in matched['commits']] == [('Subject', body + '\n')]
    all_messages = investigation.search(str(repo), 'HEAD', '', '', '', '', '', 0, 'message')
    assert [(c['subject'], c['body']) for c in all_messages['commits']] == [('Subject', body + '\n'), ('base', '')]


def test_fixed_message_search_applies_to_body_and_author_on_each_page(repo):
    git(repo, 'commit', '--allow-empty', '--author=Investigator [bot] <test@example.com>',
        '-m', 'First match', '-m', 'Body [codex]')
    literal_author = git(repo, 'rev-parse', 'HEAD')
    for i in range(50):
        git(repo, 'commit', '--allow-empty', '-m', f'Subject [codex] {i}')
    git(repo, 'commit', '--allow-empty', '-m', 'Regex match only')

    regex = investigation.search(str(repo), 'HEAD', '[codex]', '', '', '', '', 0, 'message')
    first = investigation.search(str(repo), 'HEAD', '[codex]', '', '', '', '', 0, 'message-fixed')
    second = investigation.search(str(repo), 'HEAD', '[codex]', '', '', '', '', 50, 'message-fixed', first['fixed_shas'])
    author = investigation.search(str(repo), 'HEAD', '', '[bot]', '', '', '', 0, 'message-fixed')

    assert regex['commits'][0]['subject'] == 'Regex match only'
    assert len(first['commits']) == 50 and first['has_more']
    assert not second['has_more']
    assert [(c['hash'], c['body']) for c in second['commits']] == [(literal_author, 'Body [codex]\n')]
    assert [c['hash'] for c in author['commits']] == [literal_author]
    for page in (first, second, author):
        command = shlex.split(page['command'])
        assert '--fixed-strings' in command
        assert len(git(repo, *command[1:]).splitlines()) == len(page['commits'])


def test_pickaxe_matching_paths_respect_mode_pathspec_and_selected_commit(repo):
    (repo / 'frontend').mkdir()
    first = repo / 'frontend' / 'first.txt'
    second = repo / 'frontend' / 'second\nline.txt'
    outside = repo / 'outside.txt'
    for path in (first, second, outside):
        path.write_text('flag [1]\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'add flags')
    first.write_text('rewritten flag [1]\n')
    for path in (second, outside, repo / 'shared.txt'):
        path.write_text('other\n')
    git(repo, 'commit', '-am', 'rewrite and remove flags')
    selected = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'commit', '--allow-empty', '-m', 'other commit')

    pattern = r'flag \[1\]$'
    assert investigation.search_matching_paths(str(repo), selected, 'content', 'flag [1]', 'frontend') == {
        'paths': ['frontend/second\nline.txt'],
    }
    assert investigation.search_matching_paths(str(repo), selected, 'diff-regex', pattern, 'frontend') == {
        'paths': ['frontend/first.txt', 'frontend/second\nline.txt'],
    }
    assert investigation.search_matching_paths(str(repo), 'HEAD', 'diff-regex', pattern, '') == {'paths': []}


def test_search_returns_committer_date_used_for_period(repo, monkeypatch):
    author_date = '2026-11-01T12:00:00+09:00'
    committer_date = '2026-11-20T12:00:00+09:00'
    monkeypatch.setenv('GIT_AUTHOR_DATE', author_date)
    monkeypatch.setenv('GIT_COMMITTER_DATE', committer_date)
    git(repo, 'commit', '--allow-empty', '-m', 'different dates')
    sha = git(repo, 'rev-parse', 'HEAD')

    def search_day(day):
        return investigation.search(str(repo), '--all', 'different dates', '',
                                    f'{day}T00:00:00+09:00', f'{day}T23:59:59+09:00',
                                    '', 0, 'message')['commits']

    assert search_day('2026-11-01') == []
    assert search_day('2026-11-20') == [{
        'hash': sha, 'subject': 'different dates', 'date': author_date,
        'author': 'Investigator', 'committer_date': committer_date, 'body': '',
    }]


def test_search_since_walks_past_a_child_with_an_older_committer_date(repo, monkeypatch):
    monkeypatch.setenv('GIT_COMMITTER_DATE', '2023-09-06T00:14:08+09:00')
    git(repo, 'commit', '--allow-empty', '-m', 'match after start')
    parent = git(repo, 'rev-parse', 'HEAD')
    monkeypatch.setenv('GIT_COMMITTER_DATE', '2023-09-05T23:59:59+09:00')
    git(repo, 'commit', '--allow-empty', '-m', 'match before start')
    child = git(repo, 'rev-parse', 'HEAD')

    start = '2023-09-06T00:00:00+09:00'
    result = investigation.search(str(repo), child, 'match', '', start, '', '', 0, 'message')
    assert [commit['hash'] for commit in result['commits']] == [parent]
    command = shlex.split(result['command'])
    assert f'--since-as-filter={start}' in command
    assert git(repo, *command[1:]).split()[0] == git(repo, 'rev-parse', '--short', parent)


def test_recovery_sources_and_reachable_exclusion(repo):
    git(repo, 'commit', '--allow-empty', '-m', 'lost')
    lost = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'reset', '--hard', 'HEAD~1')
    result = investigation.recovery(str(repo))['commits']
    candidate = next(c for c in result if c['hash'] == lost)
    assert any('@{' in s['selector'] for s in candidate['sources'])
    assert candidate['command'] == f'git branch recover/{lost[:12]} {lost}'
    git(repo, 'tag', 'saved', lost)
    assert investigation.recovery(str(repo))['commits'] == []


def test_recovery_marks_both_unreachable_tips(repo):
    git(repo, 'commit', '--allow-empty', '-m', 'shared lost ancestor')
    ancestor = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'commit', '--allow-empty', '-m', 'lost left tip')
    left = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'reset', '--hard', ancestor)
    git(repo, 'commit', '--allow-empty', '-m', 'lost right tip')
    right = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'reset', '--hard', f'{ancestor}^')

    commits = investigation.recovery(str(repo))['commits']
    assert {c['hash']: c['is_tip'] for c in commits} == {ancestor: False, left: True, right: True}
    assert {c['hash']: c['parents'] for c in commits} == {ancestor: [], left: [ancestor], right: [ancestor]}


def test_cherry_patch_equivalence(repo):
    git(repo, 'checkout', '-b', 'left')
    (repo / 'shared.txt').write_text('equivalent\n')
    git(repo, 'commit', '-am', 'left patch')
    patch = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '-b', 'right', 'main')
    git(repo, 'commit', '--allow-empty', '-m', 'right only')
    git(repo, 'cherry-pick', patch)
    result = investigation.cherry(str(repo), 'left', 'right')
    right_sha = git(repo, 'rev-parse', 'HEAD')
    assert (result['left'], result['right']) == ('left', 'right')
    assert (result['left_sha'], result['right_sha']) == (patch, right_sha)
    assert result['command'] == f'git log --cherry-mark --left-right {patch}...{right_sha}'
    assert [c['mark'] for c in result['commits']].count('=') == 2
    assert '>' in [c['mark'] for c in result['commits']]
    with pytest.raises(ValueError):
        investigation.cherry(str(repo), '--all', 'right')


def test_git_failure_is_not_empty(monkeypatch):
    monkeypatch.setattr(investigation.gitinfo, '_run', lambda *args: None)
    with pytest.raises(RuntimeError):
        investigation.overlaps('/missing')


def test_partial_worktree_failure_is_explicit(repo, tmp_path, monkeypatch):
    other = tmp_path / 'unavailable'
    git(repo, 'worktree', 'add', '-b', 'other', str(other))
    original = investigation.gitinfo._run
    monkeypatch.setattr(investigation.gitinfo, '_run', lambda path, args: None if path == str(other) and args[0] == 'status' else original(path, args))
    result = investigation.overlaps(str(repo))
    assert not result['complete']
    assert result['unavailable'] == [str(other)]
    assert result['overlaps'] == []


def test_routes_require_explicit_inputs_and_reject_unknown_repo(repo):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Lock
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient
    from app.investigation_routes import create_router
    def known(path):
        if path != str(repo):
            raise HTTPException(404, 'unknown')
        return path
    with ThreadPoolExecutor() as pool:
        app = FastAPI()
        app.include_router(create_router(known, lambda _: Lock(), pool))
        with TestClient(app) as client:
            assert client.get('/api/repo/commit-search', params={'path': str(repo)}).status_code == 422
            assert client.get('/api/repo/worktree-overlaps', params={'path': '/unknown'}).status_code == 404
            assert client.get('/api/repo/worktree-overlaps', params={'path': str(repo)}).json()['complete']
            assert client.get('/api/repo/recovery-candidates', params={'path': str(repo)}).json()['commits'] == []
            assert client.get('/api/repo/patch-equivalence', params={'path': str(repo), 'left': 'main', 'right': 'main'}).json()['commits'] == []
            params = dict(path=str(repo), scope='--all', mode='message', grep='', author='', since_at='', until_at='', file='', offset=0)
            assert len(client.get('/api/repo/commit-search', params=params).json()['commits']) == 1
            for invalid in ('not-json', '{}', '[null]', '["main"]', '["--all"]', json.dumps(['f' * 40]), json.dumps([git(repo, 'rev-parse', 'HEAD:shared.txt')])):
                response = client.get('/api/repo/commit-search', params={**params, 'fixed_shas': invalid})
                assert response.status_code == 400, response.text
            sha = git(repo, 'rev-parse', 'HEAD')
            response = client.get('/api/repo/commit-search', params={**params, 'fixed_shas': json.dumps([sha])})
            assert response.status_code == 200
            assert response.json()['fixed_shas'] == [sha]
            fixed = {**params, 'mode': 'message-fixed', 'grep': 'base'}
            assert client.get('/api/repo/commit-search', params=fixed).status_code == 200
            assert client.post('/api/repo/commit-search', json={**fixed, 'fixed_shas': [sha]}).status_code == 200
            endpoint = '/api/repo/commit-search-matching-paths'
            match = dict(path=str(repo), hash=sha, mode='content', grep='base', file='')
            assert client.get(endpoint, params=match).json() == {'paths': ['shared.txt']}
            assert client.get(endpoint, params={**match, 'mode': 'message'}).status_code == 422
            assert client.get(endpoint, params={**match, 'grep': ''}).status_code == 422



@pytest.mark.parametrize(("start", "end", "next_day"), [
    ("2026-07-01T00:00:00-04:00", "2026-07-01T23:59:59-04:00", "2026-07-02T00:00:00-04:00"),
    ("2026-03-08T00:00:00-05:00", "2026-03-08T23:59:59-04:00", "2026-03-09T00:00:00-04:00"),
    ("2026-11-01T00:00:00-04:00", "2026-11-01T23:59:59-05:00", "2026-11-02T00:00:00-05:00"),
    ("2026-01-02T00:00:00+09:00", "2026-01-02T23:59:59+09:00", "2026-01-03T00:00:00+09:00"),
])
def test_search_date_bounds_cover_whole_calendar_days(tmp_path, start, end, next_day):
    repo = tmp_path / 'dates'
    subprocess.run(['git', 'init', '-q', str(repo)], check=True)
    for stamp in (start, end, next_day):
        env = {**os.environ, 'GIT_AUTHOR_DATE': stamp, 'GIT_COMMITTER_DATE': stamp}
        subprocess.run(['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '--allow-empty', '-m', stamp], check=True, env=env)
    result = investigation.search(str(repo), '--all', '', '', start, end, '', 0, 'message')
    assert [c['subject'] for c in result['commits']] == [end, start]



@pytest.mark.parametrize("scope", ["--all", "main"])
def test_search_snapshot_survives_ref_advance(repo, scope):
    for i in range(52):
        git(repo, 'commit', '--allow-empty', '-m', f'history {i}')
    expected = git(repo, 'log', '--format=%H', scope).splitlines()
    first = investigation.search(str(repo), scope, '', '', '', '', '', 0, 'message')
    git(repo, 'commit', '--allow-empty', '-m', 'new commit')
    git(repo, 'branch', 'new-ref')
    second = investigation.search(str(repo), scope, '', '', '', '', '', 50, 'message', json.dumps(first['fixed_shas']))
    actual = [c['hash'] for c in first['commits'] + second['commits']]
    assert actual == expected
    assert len(actual) == len(set(actual)) == 53
    assert second['fixed_shas'] == first['fixed_shas']
    refreshed = investigation.search(str(repo), scope, '', '', '', '', '', 0, 'message')
    assert refreshed['commits'][0]['subject'] == 'new commit'


def test_empty_snapshot_does_not_use_head(repo):
    result = investigation.search(str(repo), '--all', '', '', '', '', '', 0, 'message', '[]')
    assert result['commits'] == []
    assert result['fixed_shas'] == []


def test_large_snapshot_post_uses_one_batch_validation(repo, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Lock
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.investigation_routes import create_router

    for i in range(52):
        git(repo, 'commit', '--allow-empty', '-m', f'page {i}')
    expected = git(repo, 'log', '--format=%H').splitlines()[50:]
    shas = [git(repo, 'rev-parse', 'HEAD')] * 1800
    original = subprocess.run
    validations = []

    def tracked(args, **kwargs):
        if 'cat-file' in args:
            validations.append((args, kwargs['input']))
        assert 'rev-parse' not in args
        return original(args, **kwargs)

    monkeypatch.setattr(investigation.subprocess, 'run', tracked)
    body = dict(path=str(repo), scope='--all', mode='message', grep='', author='', since_at='', until_at='',
                file='', offset=50, fixed_shas=shas)
    with ThreadPoolExecutor() as pool:
        app = FastAPI()
        app.include_router(create_router(lambda path: path, lambda _: Lock(), pool))
        with TestClient(app) as client:
            response = client.post('/api/repo/commit-search', json=body)
            assert response.status_code == 200, response.text
            assert [c['hash'] for c in response.json()['commits']] == expected
            assert response.json()['fixed_shas'] == shas
            assert len(validations) == 1
            assert validations[0][1].splitlines() == shas
            for invalid in (['f' * 40], ['--all']):
                assert client.post('/api/repo/commit-search', json={**body, 'fixed_shas': invalid}).status_code == 400
