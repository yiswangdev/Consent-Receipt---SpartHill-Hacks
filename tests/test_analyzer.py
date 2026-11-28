import json
import pytest
from app import analyzer as a

REPLY = json.dumps({"company": "X", "overview": "o", "disclosures": [
    {"category": "data_sharing", "summary": "s",
     "evidence": "We do not sell your personal information.", "status": "disclosed"}]})


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setattr(a.time, "sleep", lambda s: None)
    monkeypatch.setattr(a, "load_dotenv", lambda: None)


def test_default_model_is_available(monkeypatch):
    monkeypatch.delenv("OLLAMA_MODEL", raising=False)
    assert a.models_for("ollama") == ["qwen3.5:4b"]


def test_provider_setting_is_ollama(monkeypatch):
    monkeypatch.setenv("PROVIDERS", "other")
    assert a.active_providers() == ["ollama"]


def test_generate_posts_to_ollama(monkeypatch):
    monkeypatch.setenv("OLLAMA_URL", "http://localhost:11434")
    requests = []

    class Response:
        status_code = 200

        def json(self):
            return {"message": {"content": "{}"}}

    def fake_post(url, *, json, timeout):
        requests.append((url, json))
        return Response()

    monkeypatch.setattr(a.httpx, "post", fake_post)

    assert a._generate("ollama", "test-model", "prompt") == "{}"
    assert requests[0][0] == "http://localhost:11434/api/chat"
    assert requests[0][1]["model"] == "test-model"


def test_split_policy_preserves_text_with_bounded_chunks():
    policy = "First sentence. " * 30 + "Final paragraph."

    chunks = a.split_policy(policy, max_chars=80)

    assert "".join(chunks) == policy
    assert all(0 < len(chunk) <= 80 for chunk in chunks)
    assert len(chunks) > 1


def test_long_policy_is_analyzed_sequentially_in_chunks(monkeypatch):
    monkeypatch.setattr(a, "CHUNK_CHARS", 100)
    analysis_chunks = []
    calls = []
    progress = []

    def fake_generate(provider, model, prompt):
        calls.append(prompt)
        if prompt.startswith(a.RULES):
            analysis_chunks.append(prompt.split("<policy>\n", 1)[1].rsplit("\n</policy>", 1)[0])
        return REPLY

    monkeypatch.setattr(a, "_generate", fake_generate)

    analysis, used = a.analyze_policy(
        "x" * 250,
        progress_callback=lambda completed, total, message: progress.append(
            (completed, total, message)
        ),
    )

    assert [len(chunk) for chunk in analysis_chunks] == [100, 100, 50]
    assert "".join(analysis_chunks) == "x" * 250
    assert len(calls) == 5  # three section analyses and two bounded merge calls
    assert used.startswith("ollama/")
    assert any(item.category == "data_sharing" for item in analysis.disclosures)
    completed = [item[:2] for item in progress if item[2].startswith("Completed")]
    assert completed == [(100, 250), (200, 250), (250, 250)]


def test_retries_bad_json(monkeypatch):
    calls = []

    def fake(provider, model, prompt):
        calls.append(provider)
        if len(calls) == 1:
            return "not json"
        return "```json\n" + REPLY + "\n```"

    monkeypatch.setattr(a, "_generate", fake)
    analysis, used = a.analyze_policy("x" * 300)
    assert used.startswith("ollama/") and calls == ["ollama", "ollama"]


def test_bad_json_reports_ollama_failure(monkeypatch):
    monkeypatch.setattr(a, "_generate", lambda *x: "I cannot help with that")
    with pytest.raises(a.ProviderError, match="ollama/"):
        a.analyze_policy("x" * 300)
