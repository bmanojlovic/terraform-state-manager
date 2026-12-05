import argparse
import hashlib
import io
import zipfile

import pytest
import requests

from cf_tsm import state_management
from cf_tsm.state_management import StateManager

BASE = "http://tsm.test"
AUTH = "Bearer test-token"

STATES = {
    "alpha/terraform.tfstate": b'{"serial": 2}',
    "alpha/terraform.tfstate.1": b'{"serial": 1}',
    "beta/dir with space/terraform.tfstate": b'{"space": true}',
    "beta/č/terraform.tfstate": '{"utf8": "ć"}'.encode(),
}


class FakeResponse:
    def __init__(self, status_code=200, content=b"", payload=None):
        self.status_code = status_code
        self.content = content
        self._payload = payload
        self.text = content.decode("utf-8", "replace")

    def json(self):
        return self._payload if self._payload is not None else {"error": "x"}


class FakeServer:
    def __init__(self, states, failing=(), list_status=200, raising=()):
        self.states = dict(states)
        self.failing = set(failing)
        self.raising = set(raising)
        self.list_status = list_status
        self.calls = []

    def get(self, url, headers=None, params=None, **kwargs):
        self.calls.append((url, dict(headers or {})))
        if url == f"{BASE}/api/v1/states":
            if self.list_status != 200:
                return FakeResponse(self.list_status, b'{"error":"x"}')
            return FakeResponse(200, b"", list(self.states))
        prefix = f"{BASE}/api/v1/states/"
        assert url.startswith(prefix), url
        key = requests.utils.unquote(url[len(prefix):])
        if key in self.raising:
            raise requests.ConnectionError("connection reset")
        if key in self.failing:
            return FakeResponse(500, b'{"error":"Failed to decrypt state"}')
        return FakeResponse(200, self.states[key])


RECEIPT_URL = f"{BASE}/api/v1/maintenance/backup-receipt"


class ReceiptRecorder:
    """Stands in for requests.post: records backup receipts, answers with a status."""

    def __init__(self):
        self.calls = []
        self.status = 200

    def post(self, url, headers=None, json=None, **kwargs):
        self.calls.append((url, json, dict(headers or {})))
        if self.status != 200:
            return FakeResponse(self.status, b'{"error":"x"}', {"error": "x"})
        return FakeResponse(200, b"", {"keys": len((json or {}).get("keys", [])), "receivedAt": "2026-12-05T12:00:00.000Z"})


@pytest.fixture(autouse=True)
def receipts(monkeypatch):
    # Every test gets a fake POST, so no test can reach a real server.
    recorder = ReceiptRecorder()
    monkeypatch.setattr(state_management.requests, "post", recorder.post)
    return recorder


@pytest.fixture
def server(monkeypatch):
    def install(**kwargs):
        fake = FakeServer(STATES, **kwargs)
        monkeypatch.setattr(state_management, "BASE_URL", BASE)
        monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
        monkeypatch.setattr(state_management.requests, "get", fake.get)
        monkeypatch.setattr(state_management.time, "sleep", lambda seconds: None)
        return fake

    return install


def read_zip(path):
    with zipfile.ZipFile(path) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def test_d1_backup_contains_every_state_byte_for_byte(server, tmp_path):
    server()
    out = tmp_path / "backup.zip"
    failures = StateManager.download_all_states(output=str(out))
    assert failures == 0
    files = read_zip(out)
    for key, body in STATES.items():
        assert files[key] == body
    assert "BACKUP_ERRORS.txt" not in files


def test_d2_each_state_is_fetched_with_a_quoted_path_and_auth(server, tmp_path):
    fake = server()
    StateManager.download_all_states(output=str(tmp_path / "b.zip"))
    urls = [url for url, _ in fake.calls]
    assert urls[0] == f"{BASE}/api/v1/states"
    assert f"{BASE}/api/v1/states/beta/dir%20with%20space/terraform.tfstate" in urls
    assert f"{BASE}/api/v1/states/beta/%C4%8D/terraform.tfstate" in urls
    assert len(urls) == 1 + len(STATES)
    assert all(headers.get("Authorization") == AUTH for _, headers in fake.calls)


def test_d3_manifest_lists_sha256_of_every_stored_state(server, tmp_path):
    server()
    out = tmp_path / "b.zip"
    StateManager.download_all_states(output=str(out))
    manifest = read_zip(out)["MANIFEST.sha256"].decode()
    lines = manifest.strip().splitlines()
    assert len(lines) == len(STATES)
    for key, body in STATES.items():
        assert f"{hashlib.sha256(body).hexdigest()}  {key}" in lines


def test_d4_failed_states_are_left_out_and_reported(server, tmp_path, capsys):
    server(failing={"alpha/terraform.tfstate.1"}, raising={"beta/dir with space/terraform.tfstate"})
    out = tmp_path / "b.zip"
    failures = StateManager.download_all_states(output=str(out))
    assert failures == 2
    files = read_zip(out)
    assert "alpha/terraform.tfstate.1" not in files
    assert "beta/dir with space/terraform.tfstate" not in files
    assert files["alpha/terraform.tfstate"] == STATES["alpha/terraform.tfstate"]
    errors = files["BACKUP_ERRORS.txt"].decode()
    assert "alpha/terraform.tfstate.1\tHTTP 500" in errors
    assert "beta/dir with space/terraform.tfstate\tConnectionError" in errors
    manifest = files["MANIFEST.sha256"].decode()
    assert "alpha/terraform.tfstate.1" not in manifest
    assert AUTH not in capsys.readouterr().out


def test_d5_list_failure_writes_no_archive(server, tmp_path):
    server(list_status=500)
    out = tmp_path / "b.zip"
    failures = StateManager.download_all_states(output=str(out))
    assert failures == 1
    assert not out.exists()
    assert list(tmp_path.iterdir()) == []


def test_d6_existing_output_is_only_replaced_on_success(server, tmp_path):
    server(list_status=500)
    out = tmp_path / "b.zip"
    out.write_bytes(b"previous backup")
    StateManager.download_all_states(output=str(out))
    assert out.read_bytes() == b"previous backup"


def parse(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--debug", action="store_true")
    sub = parser.add_subparsers(dest="state_action")
    StateManager.add_parsers(sub)
    return parser.parse_args(argv)


def test_d8_download_parser_options():
    args = parse(["download"])
    assert args.output == "terraform_states_backup.zip"
    assert args.server is False
    assert args.project is None
    args = parse(["download", "--output", "x.zip", "--server", "--project", "alpha"])
    assert args.output == "x.zip"
    assert args.server is True
    assert args.project == "alpha"


def test_d9_handle_action_exits_non_zero_on_failures(monkeypatch):
    monkeypatch.setattr(StateManager, "download_all_states", staticmethod(lambda **kwargs: 2))
    with pytest.raises(SystemExit) as raised:
        StateManager.handle_action(parse(["download"]))
    assert raised.value.code == 1
    seen = {}

    def fake_download(**kwargs):
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(StateManager, "download_all_states", staticmethod(fake_download))
    StateManager.handle_action(parse(["download", "--server", "--project", "beta"]))
    assert seen["project"] == "beta"
    assert seen["server"] is True


class FlakyServer(FakeServer):
    """Answers each state GET from a per-key script: bytes, an int status or an exception."""

    def __init__(self, scripts):
        super().__init__({key: b"" for key in scripts})
        self.scripts = {key: list(steps) for key, steps in scripts.items()}

    def get(self, url, headers=None, params=None, **kwargs):
        if url == f"{BASE}/api/v1/states":
            self.calls.append((url, dict(headers or {})))
            return FakeResponse(200, b"", list(self.scripts))
        self.calls.append((url, dict(headers or {})))
        key = requests.utils.unquote(url[len(f"{BASE}/api/v1/states/"):])
        step = self.scripts[key].pop(0) if len(self.scripts[key]) > 1 else self.scripts[key][0]
        if isinstance(step, Exception):
            raise step
        if isinstance(step, int):
            return FakeResponse(step, b'{"error":"x"}')
        return FakeResponse(200, step)


@pytest.fixture
def flaky(monkeypatch):
    def install(scripts):
        fake = FlakyServer(scripts)
        monkeypatch.setattr(state_management, "BASE_URL", BASE)
        monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
        monkeypatch.setattr(state_management.requests, "get", fake.get)
        monkeypatch.setattr(state_management.time, "sleep", lambda seconds: None)
        return fake

    return install


def state_calls(fake, key):
    return [url for url, _ in fake.calls if url.endswith("/" + key)]


def test_d10_truncated_json_is_retried_and_the_full_state_is_stored(flaky, tmp_path):
    full = b'{"serial": 7, "resources": []}'
    fake = flaky({"alpha/terraform.tfstate": [full[:10], full]})
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 0
    assert read_zip(out)["alpha/terraform.tfstate"] == full
    assert len(state_calls(fake, "alpha/terraform.tfstate")) == 2


def test_d11_state_that_never_parses_is_a_failure_after_three_attempts(flaky, tmp_path):
    fake = flaky({"alpha/terraform.tfstate": [b'{"cut": ']})
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 1
    files = read_zip(out)
    assert "alpha/terraform.tfstate" not in files
    assert "alpha/terraform.tfstate\tinvalid JSON" in files["BACKUP_ERRORS.txt"].decode()
    assert len(state_calls(fake, "alpha/terraform.tfstate")) == 3


def test_d12_transient_errors_are_retried(flaky, tmp_path):
    body = b'{"ok": true}'
    fake = flaky({
        "alpha/a.tfstate": [requests.ConnectionError("reset"), body],
        "alpha/b.tfstate": [503, body],
    })
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 0
    files = read_zip(out)
    assert files["alpha/a.tfstate"] == body
    assert files["alpha/b.tfstate"] == body
    assert len(state_calls(fake, "alpha/a.tfstate")) == 2
    assert len(state_calls(fake, "alpha/b.tfstate")) == 2


def test_d13_client_errors_are_not_retried(flaky, tmp_path):
    fake = flaky({"alpha/gone.tfstate": [404]})
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 1
    assert "alpha/gone.tfstate\tHTTP 404" in read_zip(out)["BACKUP_ERRORS.txt"].decode()
    assert len(state_calls(fake, "alpha/gone.tfstate")) == 1


# --- per-project download ------------------------------------------------------


def zip_bytes(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()


class ProjectServer:
    """Fake server: list with ?project=, per-project /backup/states, scripted failures."""

    def __init__(self, states, backup_script=None, server_errors=None):
        self.states = dict(states)
        # project -> list of steps: "ok", an int status, an exception, or b"raw bytes"
        self.backup_script = {k: list(v) for k, v in (backup_script or {}).items()}
        # project -> {name: data} extra entries the server puts into that project's zip
        self.server_errors = server_errors or {}
        self.calls = []

    def get(self, url, headers=None, params=None, **kwargs):
        params = dict(params or {})
        self.calls.append((url, params, dict(headers or {})))
        assert headers == {"Authorization": AUTH}
        if url == f"{BASE}/api/v1/states":
            keys = list(self.states)
            if "project" in params:
                keys = [k for k in keys if k.startswith(params["project"] + "/")]
            return FakeResponse(200, b"", keys)
        if url == f"{BASE}/api/v1/backup/states":
            project = params.get("project")
            assert project, "server mode must always ask for one project"
            script = self.backup_script.get(project, ["ok"])
            step = script.pop(0) if len(script) > 1 else script[0]
            if isinstance(step, Exception):
                raise step
            if isinstance(step, int):
                return FakeResponse(step, b'{"error":"x"}', {"error": "x"})
            if isinstance(step, bytes):
                return FakeResponse(200, step)
            entries = {k: v for k, v in self.states.items() if k.startswith(project + "/")}
            entries.update(self.server_errors.get(project, {}))
            return FakeResponse(200, zip_bytes(entries))
        prefix = f"{BASE}/api/v1/states/"
        assert url.startswith(prefix), url
        return FakeResponse(200, self.states[requests.utils.unquote(url[len(prefix):])])

    def backup_calls(self):
        return [params.get("project") for url, params, _ in self.calls if url.endswith("/backup/states")]


@pytest.fixture
def projects(monkeypatch):
    def install(**kwargs):
        fake = ProjectServer(STATES, **kwargs)
        monkeypatch.setattr(state_management, "BASE_URL", BASE)
        monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
        monkeypatch.setattr(state_management.requests, "get", fake.get)
        monkeypatch.setattr(state_management.time, "sleep", lambda seconds: None)
        return fake

    return install


def test_d14_server_mode_asks_once_per_project_and_merges_one_archive(projects, tmp_path):
    fake = projects()
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 0
    assert fake.backup_calls() == ["alpha", "beta"]
    files = read_zip(out)
    for key, body in STATES.items():
        assert files[key] == body
    manifest = files["MANIFEST.sha256"].decode().splitlines()
    assert sorted(manifest) == sorted(f"{hashlib.sha256(b).hexdigest()}  {k}" for k, b in STATES.items())
    assert "BACKUP_ERRORS.txt" not in files


def test_d15_server_mode_with_project_asks_only_for_it(projects, tmp_path):
    fake = projects()
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True, project="beta") == 0
    assert fake.backup_calls() == ["beta"]
    assert sorted(n for n in read_zip(out) if n != "MANIFEST.sha256") == sorted(
        k for k in STATES if k.startswith("beta/")
    )


def test_d16_client_mode_with_project_fetches_only_that_project(projects, tmp_path):
    fake = projects()
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), project="alpha") == 0
    list_calls = [params for url, params, _ in fake.calls if url == f"{BASE}/api/v1/states"]
    assert list_calls == [{"project": "alpha"}]
    fetched = [url for url, _, _ in fake.calls if url.startswith(f"{BASE}/api/v1/states/")]
    assert all(url.startswith(f"{BASE}/api/v1/states/alpha/") for url in fetched)
    assert sorted(n for n in read_zip(out) if n != "MANIFEST.sha256") == sorted(
        k for k in STATES if k.startswith("alpha/")
    )


def test_d17_a_failing_project_is_retried_then_reported_and_others_still_land(projects, tmp_path):
    fake = projects(backup_script={
        "alpha": [requests.ConnectionError("reset"), 503, b"PK-not-really-a-zip"],
    })
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 1
    assert fake.backup_calls().count("alpha") == 3
    files = read_zip(out)
    assert not any(name.startswith("alpha/") for name in files)
    assert files["beta/dir with space/terraform.tfstate"] == STATES["beta/dir with space/terraform.tfstate"]
    assert files["BACKUP_ERRORS.txt"].decode().splitlines()[0].startswith("alpha/\t")


def test_d18_transient_project_failure_recovers(projects, tmp_path):
    fake = projects(backup_script={"alpha": [502, "ok"]})
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 0
    assert fake.backup_calls().count("alpha") == 2
    assert read_zip(out)["alpha/terraform.tfstate"] == STATES["alpha/terraform.tfstate"]


def test_d19_client_error_on_a_project_is_not_retried(projects, tmp_path):
    fake = projects(backup_script={"alpha": [403]})
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 1
    assert fake.backup_calls().count("alpha") == 1
    assert "alpha/\tHTTP 403" in read_zip(out)["BACKUP_ERRORS.txt"].decode()


def test_d20_server_side_backup_errors_are_merged_not_overwritten(projects, tmp_path):
    projects(server_errors={
        "alpha": {"BACKUP_ERRORS.txt": b"alpha/broken.tfstate\tkey_id=k1\toutcome=auth_failed\n"},
        "beta": {"BACKUP_ERRORS.txt": b"beta/broken.tfstate\tkey_id=k1\toutcome=auth_failed\n"},
    })
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 2
    errors = read_zip(out)["BACKUP_ERRORS.txt"].decode()
    assert "alpha/broken.tfstate\tkey_id=k1" in errors
    assert "beta/broken.tfstate\tkey_id=k1" in errors


def test_d21_server_mode_keeps_an_existing_output_when_listing_fails(monkeypatch, tmp_path):
    def fake_get(url, headers=None, params=None, **kwargs):
        return FakeResponse(500, b'{"error":"x"}', {"error": "x"})

    monkeypatch.setattr(state_management, "BASE_URL", BASE)
    monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
    monkeypatch.setattr(state_management.requests, "get", fake_get)
    out = tmp_path / "b.zip"
    out.write_bytes(b"old")
    assert StateManager.download_all_states(output=str(out), server=True) == 1
    assert out.read_bytes() == b"old"


# --- backup receipt ----------------------------------------------------------------


def test_d28_successful_backup_records_a_receipt_with_the_stored_keys(server, receipts, tmp_path):
    server()
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 0
    assert len(receipts.calls) == 1
    url, body, headers = receipts.calls[0]
    assert url == RECEIPT_URL
    assert headers["Authorization"] == AUTH
    assert sorted(body["keys"]) == sorted(STATES)
    assert set(body) == {"keys"}


def test_d29_backup_with_failures_records_no_receipt(server, receipts, tmp_path):
    server(failing={"alpha/terraform.tfstate.1"})
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 1
    assert receipts.calls == []


def test_d30_a_failed_receipt_is_a_failure_but_the_archive_is_kept(server, receipts, tmp_path, capsys):
    server()
    receipts.status = 500
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out)) == 1
    assert sorted(n for n in read_zip(out) if n != "MANIFEST.sha256") == sorted(STATES)
    assert "receipt" in capsys.readouterr().out.lower()


def test_d31_server_mode_also_records_a_receipt(projects, receipts, tmp_path):
    projects()
    out = tmp_path / "b.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 0
    assert len(receipts.calls) == 1
    assert sorted(receipts.calls[0][1]["keys"]) == sorted(STATES)
