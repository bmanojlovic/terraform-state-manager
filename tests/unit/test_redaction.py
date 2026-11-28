import base64

from cf_tsm.state_management import StateManager
from cf_tsm.user_management import UserManager


class FakeResponse:
    def __init__(self, payload=None, status_code=200, text=""):
        self._payload = [] if payload is None else payload
        self.status_code = status_code
        self.text = text
        self.content = b""

    def json(self):
        return self._payload


def test_redact_headers_hides_authorization_case_insensitively():
    from cf_tsm.utils import redact_headers

    original = {
        "Authorization": "Bearer sekret",
        "authorization": "Basic c2VrcmV0",
        "Content-Type": "application/json",
    }

    redacted = redact_headers(original)

    assert redacted["Authorization"] == "<redacted>"
    assert redacted["authorization"] == "<redacted>"
    assert redacted["Content-Type"] == "application/json"
    assert original["Authorization"] == "Bearer sekret"
    assert original["authorization"] == "Basic c2VrcmV0"


def _patch_requests(monkeypatch):
    monkeypatch.setattr("requests.get", lambda *args, **kwargs: FakeResponse([]))
    monkeypatch.setattr("requests.post", lambda *args, **kwargs: FakeResponse({}))


def test_state_list_debug_does_not_leak_bearer_token(monkeypatch, capsys):
    monkeypatch.setenv("TSM_AUTH_TOKEN", "sekret-token-123")
    monkeypatch.delenv("TSM_USERNAME", raising=False)
    monkeypatch.delenv("TSM_PASSWORD", raising=False)
    _patch_requests(monkeypatch)

    StateManager.list_states(debug=True)

    out = capsys.readouterr().out
    assert "sekret-token-123" not in out


def test_user_list_debug_does_not_leak_bearer_token(monkeypatch, capsys):
    monkeypatch.setenv("TSM_AUTH_TOKEN", "sekret-token-123")
    monkeypatch.delenv("TSM_USERNAME", raising=False)
    monkeypatch.delenv("TSM_PASSWORD", raising=False)
    _patch_requests(monkeypatch)

    UserManager.list_users(debug=True)

    out = capsys.readouterr().out
    assert "sekret-token-123" not in out


def test_user_list_debug_does_not_leak_basic_credentials(monkeypatch, capsys):
    monkeypatch.delenv("TSM_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("TSM_USERNAME", "alice")
    monkeypatch.setenv("TSM_PASSWORD", "sekret-password-456")
    _patch_requests(monkeypatch)

    UserManager.list_users(debug=True)

    out = capsys.readouterr().out
    encoded = base64.b64encode(b"alice:sekret-password-456").decode("ascii")
    assert encoded not in out
    assert "sekret-password-456" not in out
