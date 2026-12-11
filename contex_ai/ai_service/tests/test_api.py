import pytest
from fastapi.testclient import TestClient

from app.main import app

client = TestClient(app)
H = {"X-Internal-Token": "secret-test"}


@pytest.fixture(autouse=True)
def token(monkeypatch):
    monkeypatch.setenv("AI_INTERNAL_TOKEN", "secret-test")


PRED = dict(zone_id="z", current_room_temperature=29.2, current_humidity=70, current_setpoint=27,
            min_setpoint=24, max_setpoint=28, max_step=2, hot_ratio=0.7, cold_ratio=0.05,
            comfortable_ratio=0.25, participant_count=10, avg_intensity=1.5)


def test_health_open():
    assert client.get("/health").json()["status"] == "ok"


def test_auth_required():
    assert client.post("/predict-temperature", json=PRED).status_code == 401
    assert client.post("/predict-temperature", json=PRED, headers={"X-Internal-Token": "bad"}).status_code == 401


def test_fail_closed_without_env(monkeypatch):
    monkeypatch.delenv("AI_INTERNAL_TOKEN")
    assert client.post("/predict-temperature", json=PRED, headers={"X-Internal-Token": ""}).status_code == 401


def test_predict():
    r = client.post("/predict-temperature", json=PRED, headers=H)
    assert r.status_code == 200
    j = r.json()
    assert j["recommended_setpoint"] < 27 and 24 <= j["recommended_setpoint"] <= 28


def test_predict_validation():
    assert client.post("/predict-temperature", json={**PRED, "current_setpoint": 99}, headers=H).status_code == 422


def test_analyze():
    r = client.post("/analyze-feedback", headers=H,
                    json={"zone_id": "z", "comment": "phòng hơi nóng", "feeling": "hot", "intensity": 1})
    assert r.status_code == 200 and r.json()["classification"] == "hot"


def test_evaluate():
    s = dict(room_temperature=28, humidity=60, hot_ratio=0.2, cold_ratio=0.1, comfortable_ratio=0.7, participant_count=8)
    b = {**s, "comfortable_ratio": 0.3, "hot_ratio": 0.6}
    r = client.post("/evaluate-adjustment", headers=H,
                    json={"zone_id": "z", "before": b, "after": s, "setpoint_before": 27, "setpoint_after": 26})
    assert r.status_code == 200 and r.json()["improved"] is True
