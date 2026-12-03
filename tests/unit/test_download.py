import argparse
import hashlib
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


@pytest.fixture
def server(monkeypatch):
    def install(**kwargs):
        fake = FakeServer(STATES, **kwargs)
        monkeypatch.setattr(state_management, "BASE_URL", BASE)
        monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
        monkeypatch.setattr(state_management.requests, "get", fake.get)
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


def test_d7_server_mode_saves_the_server_zip(monkeypatch, tmp_path):
    calls = []

    def fake_get(url, headers=None, **kwargs):
        calls.append(url)
        return FakeResponse(200, b"PK\x05\x06" + b"\x00" * 18)

    monkeypatch.setattr(state_management, "BASE_URL", BASE)
    monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
    monkeypatch.setattr(state_management.requests, "get", fake_get)
    out = tmp_path / "server.zip"
    assert StateManager.download_all_states(output=str(out), server=True) == 0
    assert calls == [f"{BASE}/api/v1/backup/states"]
    assert out.read_bytes() == b"PK\x05\x06" + b"\x00" * 18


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
    args = parse(["download", "--output", "x.zip", "--server"])
    assert args.output == "x.zip"
    assert args.server is True


def test_d9_handle_action_exits_non_zero_on_failures(monkeypatch):
    monkeypatch.setattr(StateManager, "download_all_states", staticmethod(lambda **kwargs: 2))
    with pytest.raises(SystemExit) as raised:
        StateManager.handle_action(parse(["download"]))
    assert raised.value.code == 1
    monkeypatch.setattr(StateManager, "download_all_states", staticmethod(lambda **kwargs: 0))
    StateManager.handle_action(parse(["download"]))
