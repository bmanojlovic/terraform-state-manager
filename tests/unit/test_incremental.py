"""Incremental backup into a local repository directory.

Layout of a backup repository:
    <repo>/tsm-backup.json                 {"version": 1}  (marks the directory)
    <repo>/objects/<sha[:2]>/<sha>         state bytes, named by their sha256
    <repo>/snapshots/<id>.json             one per run that changed something

A snapshot is {"version": 1, "created": ISO, "project": null|name,
"states": {key: {"etag", "sha256", "size"}}, "failures": [...]}.

A state is downloaded only when its (key, etag) is not already in a snapshot
with an existing object file. History versions never change, so each is fetched
once. A run whose listing matches the latest snapshot of the same scope writes
nothing and prints "Up to date".
"""

import argparse
import hashlib
import json
import os
import zipfile

import pytest
import requests

from cf_tsm import state_management
from cf_tsm.state_management import StateManager

BASE = "http://tsm.test"
AUTH = "Bearer test-token"
LIST_URL = f"{BASE}/api/v1/states"
STATE_PREFIX = f"{BASE}/api/v1/states/"
RECEIPT_URL = f"{BASE}/api/v1/maintenance/backup-receipt"


class FakeResponse:
    def __init__(self, status_code=200, content=b"", payload=None, headers=None):
        self.status_code = status_code
        self.content = content
        self._payload = payload
        self.headers = dict(headers or {})
        self.text = content.decode("utf-8", "replace")

    def json(self):
        if self._payload is None:
            raise ValueError("no JSON")
        return self._payload


class FakeServer:
    """states: key -> (etag, bytes)."""

    def __init__(self, states):
        self.states = dict(states)
        self.failing = set()
        self.served_etag = {}  # key -> etag sent in X-State-Etag instead of the stored one
        self.no_etag_header = False
        self.plain_list = False
        self.list_status = 200
        self.calls = []

    def set(self, key, etag, body):
        self.states[key] = (etag, body)

    def get(self, url, headers=None, params=None, **kwargs):
        self.calls.append((url, dict(params or {}), dict(headers or {})))
        if url == LIST_URL:
            if self.list_status != 200:
                return FakeResponse(self.list_status, b'{"error":"x"}', {"error": "x"})
            params = params or {}
            project = params.get("project")
            keys = [k for k in self.states if project is None or k.startswith(f"{project}/")]
            if self.plain_list or str(params.get("detail")) != "1":
                return FakeResponse(200, b"[]", keys)
            return FakeResponse(
                200,
                b"[]",
                [
                    {
                        "key": k,
                        "etag": self.states[k][0],
                        "size": len(self.states[k][1]),
                        "uploaded": "2026-12-06T10:00:00.000Z",
                    }
                    for k in keys
                ],
            )
        assert url.startswith(STATE_PREFIX), url
        key = requests.utils.unquote(url[len(STATE_PREFIX):])
        if key in self.failing:
            return FakeResponse(500, b'{"error":"x"}', {"error": "x"})
        etag, body = self.states[key]
        headers = {} if self.no_etag_header else {"X-State-Etag": self.served_etag.get(key, etag)}
        return FakeResponse(200, body, headers=headers)

    def state_gets(self):
        return sorted(
            requests.utils.unquote(url[len(STATE_PREFIX):])
            for url, _, _ in self.calls
            if url.startswith(STATE_PREFIX)
        )


class ReceiptRecorder:
    def __init__(self):
        self.calls = []

    def post(self, url, headers=None, json=None, **kwargs):
        self.calls.append((url, json))
        return FakeResponse(200, b"{}", {"keys": len((json or {}).get("keys", [])), "receivedAt": "x"})


STATES = {
    "alpha/terraform.tfstate": ("e-a2", b'{"serial": 2}'),
    "alpha/terraform.tfstate.history/20261201T100000000Z": ("e-a1", b'{"serial": 1}'),
    "beta/dir with space/terraform.tfstate": ("e-b1", b'{"space": true}'),
    "beta/č/terraform.tfstate": ("e-c1", '{"utf8": "ć"}'.encode()),
}


@pytest.fixture
def receipts(monkeypatch):
    recorder = ReceiptRecorder()
    monkeypatch.setattr(state_management.requests, "post", recorder.post)
    return recorder


@pytest.fixture
def server(monkeypatch, receipts):
    fake = FakeServer(STATES)
    monkeypatch.setattr(state_management, "BASE_URL", BASE)
    monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
    monkeypatch.setattr(state_management.requests, "get", fake.get)
    monkeypatch.setattr(state_management.time, "sleep", lambda seconds: None)
    return fake


def sha(body):
    return hashlib.sha256(body).hexdigest()


def snapshots(repo):
    directory = os.path.join(repo, "snapshots")
    if not os.path.isdir(directory):
        return []
    names = sorted(n for n in os.listdir(directory) if n.endswith(".json"))
    result = []
    for name in names:
        with open(os.path.join(directory, name), encoding="utf-8") as handle:
            result.append(json.load(handle))
    return result


def object_path(repo, digest):
    return os.path.join(repo, "objects", digest[:2], digest)


def backup(repo, **kwargs):
    return StateManager.backup_incremental(repo=str(repo), **kwargs)


def test_b1_first_run_stores_every_state_and_one_snapshot(server, receipts, tmp_path):
    repo = tmp_path / "repo"
    assert backup(repo) == 0
    with open(repo / "tsm-backup.json", encoding="utf-8") as handle:
        assert json.load(handle) == {"version": 1}
    [snapshot] = snapshots(repo)
    assert snapshot["version"] == 1
    assert snapshot["project"] is None
    assert snapshot["failures"] == []
    assert set(snapshot["states"]) == set(STATES)
    for key, (etag, body) in STATES.items():
        entry = snapshot["states"][key]
        assert entry == {"etag": etag, "sha256": sha(body), "size": len(body)}
        with open(object_path(repo, sha(body)), "rb") as handle:
            assert handle.read() == body
    assert server.state_gets() == sorted(STATES)
    [(url, body)] = receipts.calls
    assert url == RECEIPT_URL
    assert sorted(body["keys"]) == sorted(STATES)


def test_b1b_listing_asks_for_details(server, tmp_path):
    backup(tmp_path / "repo")
    list_calls = [params for url, params, _ in server.calls if url == LIST_URL]
    assert list_calls and all(str(p.get("detail")) == "1" for p in list_calls)


def test_b2_unchanged_server_is_a_noop(server, receipts, tmp_path, capsys):
    repo = tmp_path / "repo"
    assert backup(repo) == 0
    server.calls.clear()
    receipts.calls.clear()
    capsys.readouterr()
    assert backup(repo) == 0
    assert server.state_gets() == []
    assert len(snapshots(repo)) == 1
    assert receipts.calls == []
    assert "Up to date" in capsys.readouterr().out


def test_b3_only_new_or_changed_versions_are_downloaded(server, tmp_path):
    repo = tmp_path / "repo"
    backup(repo)
    server.calls.clear()
    server.set("alpha/terraform.tfstate", "e-a3", b'{"serial": 3}')
    server.set("alpha/terraform.tfstate.history/20261206T100000000Z", "e-a2", b'{"serial": 2}')
    assert backup(repo) == 0
    assert server.state_gets() == sorted(
        ["alpha/terraform.tfstate", "alpha/terraform.tfstate.history/20261206T100000000Z"]
    )
    first, second = snapshots(repo)
    assert set(second["states"]) == set(server.states)
    assert second["states"]["alpha/terraform.tfstate"]["etag"] == "e-a3"
    assert second["states"]["beta/dir with space/terraform.tfstate"] == first["states"]["beta/dir with space/terraform.tfstate"]


def test_b4_a_deleted_state_gives_a_new_snapshot_without_it(server, tmp_path):
    repo = tmp_path / "repo"
    backup(repo)
    body = STATES["beta/dir with space/terraform.tfstate"][1]
    del server.states["beta/dir with space/terraform.tfstate"]
    server.calls.clear()
    assert backup(repo) == 0
    assert server.state_gets() == []
    first, second = snapshots(repo)
    assert "beta/dir with space/terraform.tfstate" not in second["states"]
    # Old snapshots and their objects stay.
    assert "beta/dir with space/terraform.tfstate" in first["states"]
    assert os.path.exists(object_path(repo, sha(body)))


def test_b5_identical_content_is_stored_once(server, tmp_path):
    server.set("gamma/terraform.tfstate", "e-g1", b'{"serial": 2}')
    repo = tmp_path / "repo"
    backup(repo)
    files = [
        os.path.join(root, name)
        for root, _, names in os.walk(repo / "objects")
        for name in names
    ]
    assert len(files) == len({body for _, body in server.states.values()})


def test_b6_failures_are_recorded_and_retried_next_run(server, receipts, tmp_path):
    repo = tmp_path / "repo"
    server.failing.add("alpha/terraform.tfstate")
    assert backup(repo) == 1
    [snapshot] = snapshots(repo)
    assert "alpha/terraform.tfstate" not in snapshot["states"]
    assert len(snapshot["failures"]) == 1 and "alpha/terraform.tfstate" in snapshot["failures"][0]
    assert receipts.calls == []
    server.failing.clear()
    server.calls.clear()
    assert backup(repo) == 0
    assert server.state_gets() == ["alpha/terraform.tfstate"]
    assert set(snapshots(repo)[-1]["states"]) == set(STATES)
    assert len(receipts.calls) == 1


def test_b6b_a_receipt_that_was_not_recorded_is_retried_next_run(server, receipts, tmp_path):
    repo = tmp_path / "repo"
    failing_post = receipts.post

    def refuse(url, headers=None, json=None, **kwargs):
        failing_post(url, headers=headers, json=json, **kwargs)
        return FakeResponse(503, b'{"error":"x"}', {"error": "x"})

    state_management.requests.post = refuse
    assert backup(repo) == 1
    assert any("receipt" in failure for failure in snapshots(repo)[-1]["failures"])
    state_management.requests.post = receipts.post
    receipts.calls.clear()
    server.calls.clear()
    assert backup(repo) == 0
    # Not a no-op: nothing is downloaded again, but the receipt is recorded.
    assert server.state_gets() == []
    assert len(receipts.calls) == 1
    assert snapshots(repo)[-1]["failures"] == []


def test_b7_the_served_etag_wins_over_the_listed_one(server, tmp_path):
    repo = tmp_path / "repo"
    # A write landed between the listing and the GET: the bytes belong to e-new.
    server.served_etag["alpha/terraform.tfstate"] = "e-new"
    backup(repo)
    assert snapshots(repo)[-1]["states"]["alpha/terraform.tfstate"]["etag"] == "e-new"


def test_b7b_without_the_etag_header_the_state_is_fetched_again_next_time(server, tmp_path):
    repo = tmp_path / "repo"
    server.no_etag_header = True
    assert backup(repo) == 0
    assert snapshots(repo)[-1]["states"]["alpha/terraform.tfstate"]["etag"] is None
    server.no_etag_header = False
    server.calls.clear()
    assert backup(repo) == 0
    assert server.state_gets() == sorted(STATES)


def test_b8_a_missing_object_file_is_downloaded_again(server, tmp_path):
    repo = tmp_path / "repo"
    backup(repo)
    os.remove(object_path(repo, sha(STATES["alpha/terraform.tfstate"][1])))
    server.calls.clear()
    assert backup(repo) == 0
    assert server.state_gets() == ["alpha/terraform.tfstate"]
    assert os.path.exists(object_path(repo, sha(STATES["alpha/terraform.tfstate"][1])))


def test_b9_project_scope_lists_only_that_project_and_has_its_own_noop(server, tmp_path):
    repo = tmp_path / "repo"
    assert backup(repo, project="alpha") == 0
    list_params = [p for url, p, _ in server.calls if url == LIST_URL]
    assert all(p.get("project") == "alpha" for p in list_params)
    [snapshot] = snapshots(repo)
    assert snapshot["project"] == "alpha"
    assert set(snapshot["states"]) == {k for k in STATES if k.startswith("alpha/")}
    server.calls.clear()
    # A full run is not a no-op just because the alpha snapshot is current,
    # but it reuses alpha's objects.
    assert backup(repo) == 0
    assert server.state_gets() == sorted(k for k in STATES if not k.startswith("alpha/"))
    server.calls.clear()
    assert backup(repo, project="alpha") == 0
    assert server.state_gets() == []
    assert len(snapshots(repo)) == 2


def test_b10_two_snapshots_in_the_same_second_do_not_overwrite_each_other(server, tmp_path):
    repo = tmp_path / "repo"
    backup(repo)
    server.set("alpha/terraform.tfstate", "e-a9", b'{"serial": 9}')
    backup(repo)
    server.set("alpha/terraform.tfstate", "e-a10", b'{"serial": 10}')
    backup(repo)
    assert len(snapshots(repo)) == 3


def test_b11_list_failure_writes_nothing(server, tmp_path):
    repo = tmp_path / "repo"
    server.list_status = 500
    assert backup(repo) != 0
    assert snapshots(repo) == []


def test_b12_an_old_server_without_details_is_refused(server, tmp_path, capsys):
    repo = tmp_path / "repo"
    server.plain_list = True
    assert backup(repo) != 0
    assert snapshots(repo) == []
    assert "upgrade" in capsys.readouterr().out.lower()


def test_b13_a_non_empty_directory_that_is_not_a_backup_repo_is_refused(server, tmp_path, capsys):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "notes.txt").write_text("mine")
    assert backup(repo) != 0
    assert server.state_gets() == []
    assert sorted(os.listdir(repo)) == ["notes.txt"]
    assert "not a tsm backup" in capsys.readouterr().out.lower()


def test_b14_invalid_json_is_retried_like_the_zip_backup(server, tmp_path):
    repo = tmp_path / "repo"
    original = server.get
    seen = []

    def truncating(url, headers=None, params=None, **kwargs):
        response = original(url, headers=headers, params=params, **kwargs)
        if url.endswith("alpha/terraform.tfstate") and not seen:
            seen.append(url)
            return FakeResponse(200, response.content[:-2], headers=response.headers)
        return response

    state_management.requests.get = truncating
    assert backup(repo) == 0
    with open(object_path(repo, sha(STATES["alpha/terraform.tfstate"][1])), "rb") as handle:
        assert handle.read() == STATES["alpha/terraform.tfstate"][1]


# ---- export ---------------------------------------------------------------


def read_zip(path):
    with zipfile.ZipFile(path) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def test_x1_export_writes_the_latest_snapshot_like_download(server, tmp_path):
    repo = tmp_path / "repo"
    backup(repo)
    server.set("alpha/terraform.tfstate", "e-a3", b'{"serial": 3}')
    backup(repo)
    output = tmp_path / "out.zip"
    assert StateManager.export_backup(repo=str(repo), output=str(output)) == 0
    entries = read_zip(output)
    manifest = entries.pop("MANIFEST.sha256").decode()
    assert entries == {k: body for k, (_, body) in server.states.items()}
    assert sorted(manifest.splitlines()) == sorted(f"{sha(b)}  {k}" for k, b in entries.items())


def test_x2_export_can_pick_an_older_snapshot(server, tmp_path):
    repo = tmp_path / "repo"
    backup(repo)
    server.set("alpha/terraform.tfstate", "e-a3", b'{"serial": 3}')
    backup(repo)
    first_id = sorted(os.listdir(repo / "snapshots"))[0][: -len(".json")]
    output = tmp_path / "old.zip"
    assert StateManager.export_backup(repo=str(repo), output=str(output), snapshot=first_id) == 0
    assert read_zip(output)["alpha/terraform.tfstate"] == STATES["alpha/terraform.tfstate"][1]


def test_x3_a_corrupted_object_fails_the_export_and_leaves_no_file(server, tmp_path, capsys):
    repo = tmp_path / "repo"
    backup(repo)
    with open(object_path(repo, sha(STATES["alpha/terraform.tfstate"][1])), "wb") as handle:
        handle.write(b'{"serial": 666}')
    output = tmp_path / "out.zip"
    assert StateManager.export_backup(repo=str(repo), output=str(output)) != 0
    assert not output.exists()
    assert "alpha/terraform.tfstate" in capsys.readouterr().out


def test_x4_export_of_an_empty_repo_fails(tmp_path):
    assert StateManager.export_backup(repo=str(tmp_path / "none"), output=str(tmp_path / "o.zip")) != 0
    assert not (tmp_path / "o.zip").exists()


# ---- cli ------------------------------------------------------------------


def parse(argv):
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="state_action")
    StateManager.add_parsers(subparsers)
    return parser.parse_args(argv)


def test_p1_backup_and_export_parsers():
    args = parse(["backup", "--repo", "/r"])
    assert (args.repo, args.project) == ("/r", None)
    args = parse(["backup", "--repo", "/r", "--project", "alpha"])
    assert args.project == "alpha"
    args = parse(["backup-export", "--repo", "/r", "--output", "o.zip"])
    assert (args.repo, args.output, args.snapshot) == ("/r", "o.zip", None)
    args = parse(["backup-export", "--repo", "/r", "--output", "o.zip", "--snapshot", "S"])
    assert args.snapshot == "S"


def test_p2_handle_action_exits_non_zero_on_failure(monkeypatch):
    monkeypatch.setattr(StateManager, "backup_incremental", staticmethod(lambda **kw: 2))
    monkeypatch.setattr(StateManager, "export_backup", staticmethod(lambda **kw: 1))
    for argv in (["backup", "--repo", "/r"], ["backup-export", "--repo", "/r", "--output", "o"]):
        args = parse(argv)
        args.debug = False
        with pytest.raises(SystemExit) as raised:
            StateManager.handle_action(args)
        assert raised.value.code == 1
