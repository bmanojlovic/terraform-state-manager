import argparse

import pytest

from cf_tsm import state_management
from cf_tsm.state_management import StateManager

BASE = "http://tsm.test"
AUTH = "Bearer test-token"
URL = f"{BASE}/api/v1/maintenance/history-migration"


class FakeResponse:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload
        self.text = str(payload)

    def json(self):
        return self._payload


@pytest.fixture
def server(monkeypatch):
    def install(responses):
        calls = []
        script = list(responses)

        def fake_post(url, headers=None, params=None, **kwargs):
            calls.append((url, dict(params or {}), dict(headers or {})))
            status, payload = script.pop(0)
            return FakeResponse(status, payload)

        def no_get(*args, **kwargs):
            raise AssertionError("migration must use POST")

        monkeypatch.setattr(state_management, "BASE_URL", BASE)
        monkeypatch.setattr(state_management, "get_auth_header", lambda: AUTH)
        monkeypatch.setattr(state_management.requests, "post", fake_post)
        monkeypatch.setattr(state_management.requests, "get", no_get)
        monkeypatch.setattr(state_management.time, "sleep", lambda seconds: None)
        return calls

    return install


def parse(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--debug", action="store_true")
    sub = parser.add_subparsers(dest="state_action")
    StateManager.add_parsers(sub)
    return parser.parse_args(argv)


def test_m1_loops_until_nothing_remains(server, capsys):
    calls = server([
        (200, {"migrated": 50, "remaining": 60, "errors": []}),
        (200, {"migrated": 50, "remaining": 10, "errors": []}),
        (200, {"migrated": 10, "remaining": 0, "errors": []}),
    ])
    assert StateManager.migrate_history(limit=50) == 0
    assert [url for url, _, _ in calls] == [URL, URL, URL]
    assert all(params == {"limit": 50} for _, params, _ in calls)
    assert all(headers == {"Authorization": AUTH} for _, _, headers in calls)
    out = capsys.readouterr().out
    assert "110" in out  # total migrated is reported


def test_m2_nothing_to_migrate_is_a_single_call(server):
    calls = server([(200, {"migrated": 0, "remaining": 0, "errors": []})])
    assert StateManager.migrate_history() == 0
    assert len(calls) == 1


def test_m3_errors_are_reported_and_retried_a_bounded_number_of_times(server, capsys):
    # The server keeps failing on one key: it stays "remaining" with no progress.
    stuck = (200, {"migrated": 0, "remaining": 1, "errors": ["alpha/terraform.tfstate.2"]})
    calls = server([(200, {"migrated": 3, "remaining": 1, "errors": ["alpha/terraform.tfstate.2"]})] + [stuck] * 10)
    assert StateManager.migrate_history() == 1
    assert len(calls) <= 4  # gives up after a few rounds without progress
    assert "alpha/terraform.tfstate.2" in capsys.readouterr().out


def test_m4_http_error_stops_with_failure(server, capsys):
    calls = server([(403, {"error": "Forbidden: Admin access required"})])
    assert StateManager.migrate_history() == 1
    assert len(calls) == 1
    assert "403" in capsys.readouterr().out


def test_m5_parser_and_exit_code(monkeypatch):
    args = parse(["migrate-history"])
    assert args.limit == 50
    args = parse(["migrate-history", "--limit", "10"])
    assert args.limit == 10
    seen = {}

    def fake(**kwargs):
        seen.update(kwargs)
        return 1

    monkeypatch.setattr(StateManager, "migrate_history", staticmethod(fake))
    with pytest.raises(SystemExit) as raised:
        StateManager.handle_action(parse(["migrate-history", "--limit", "7"]))
    assert raised.value.code == 1
    assert seen["limit"] == 7


def test_m6_backup_required_prints_the_command_and_stops(server, capsys):
    calls = server([(409, {"error": "Backup required"})])
    assert StateManager.migrate_history() == 1
    assert len(calls) == 1
    out = capsys.readouterr().out
    assert "tsm-admin state migrate-history --backup-output" in out


def test_m7_keys_not_backed_up_are_reported_and_fail_the_run(server, capsys):
    calls = server([
        (200, {"migrated": 5, "remaining": 0, "errors": [], "notBackedUp": ["alpha/terraform.tfstate.2"]}),
    ])
    assert StateManager.migrate_history() == 1
    assert len(calls) == 1
    assert "alpha/terraform.tfstate.2" in capsys.readouterr().out


def test_m8_backup_output_runs_the_backup_first(server, monkeypatch):
    order = []
    calls = server([(200, {"migrated": 1, "remaining": 0, "errors": [], "notBackedUp": []})])

    def fake_download(**kwargs):
        order.append(("download", kwargs.get("output")))
        return 0

    monkeypatch.setattr(StateManager, "download_all_states", staticmethod(fake_download))
    assert StateManager.migrate_history(backup_output="/tmp/x.zip") == 0
    assert order == [("download", "/tmp/x.zip")]
    assert len(calls) == 1


def test_m9_a_failed_backup_stops_before_any_migration(server, monkeypatch):
    calls = server([])
    monkeypatch.setattr(StateManager, "download_all_states", staticmethod(lambda **kwargs: 2))
    assert StateManager.migrate_history(backup_output="/tmp/x.zip") == 1
    assert calls == []


def test_m10_parser_accepts_backup_output():
    args = parse(["migrate-history", "--backup-output", "pre.zip"])
    assert args.backup_output == "pre.zip"
    assert parse(["migrate-history"]).backup_output is None
