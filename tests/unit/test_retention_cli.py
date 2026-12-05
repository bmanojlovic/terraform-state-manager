import argparse

import pytest

from cf_tsm import config_management
from cf_tsm.config_management import ConfigManager

BASE = "http://tsm.test"
AUTH = "Bearer test-token"
URL = f"{BASE}/api/v1/config/retention"


class FakeResponse:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload
        self.text = str(payload)

    def json(self):
        return self._payload


@pytest.fixture
def server(monkeypatch):
    calls = []

    def install(get_payload=None, post_status=200):
        def fake_get(url, headers=None, **kwargs):
            calls.append(("GET", url, None, dict(headers or {})))
            return FakeResponse(200, get_payload or {})

        def fake_post(url, headers=None, json=None, **kwargs):
            calls.append(("POST", url, json, dict(headers or {})))
            return FakeResponse(post_status, {"message": "ok"} if post_status == 200 else {"error": "Invalid retention"})

        monkeypatch.setattr(config_management, "BASE_URL", BASE)
        monkeypatch.setattr(config_management, "get_auth_header", lambda: AUTH)
        monkeypatch.setattr(config_management.requests, "get", fake_get)
        monkeypatch.setattr(config_management.requests, "post", fake_post)
        return calls

    return install


def parse(argv):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="config_action")
    ConfigManager.add_parsers(sub)
    return parser.parse_args(argv)


def test_r1_without_flags_prints_the_policy(server, capsys):
    calls = server(get_payload={"keepLast": 10, "keepDaily": 30})
    assert ConfigManager.handle_action(parse(["retention"])) in (None, 0)
    assert [(method, url) for method, url, _, _ in calls] == [("GET", URL)]
    assert calls[0][3]["Authorization"] == AUTH
    out = capsys.readouterr().out
    assert '"keepLast": 10' in out and '"keepDaily": 30' in out


def test_r2_flags_post_only_what_was_given(server):
    calls = server()
    ConfigManager.handle_action(parse([
        "retention", "--keep-last", "20", "--keep-within-days", "14", "--keep-yearly", "0",
    ]))
    assert [(method, url) for method, url, _, _ in calls] == [("POST", URL)]
    assert calls[0][2] == {"keepLast": 20, "keepWithinDays": 14, "keepYearly": 0}


def test_r3_every_rule_has_a_flag(server):
    calls = server()
    ConfigManager.handle_action(parse([
        "retention",
        "--keep-within-days", "1", "--keep-last", "2", "--keep-daily", "3",
        "--keep-weekly", "4", "--keep-monthly", "5", "--keep-yearly", "6",
    ]))
    assert calls[0][2] == {
        "keepWithinDays": 1, "keepLast": 2, "keepDaily": 3,
        "keepWeekly": 4, "keepMonthly": 5, "keepYearly": 6,
    }


def test_r4_rejected_update_exits_non_zero(server):
    server(post_status=400)
    with pytest.raises(SystemExit) as raised:
        ConfigManager.handle_action(parse(["retention", "--keep-last", "1"]))
    assert raised.value.code == 1
