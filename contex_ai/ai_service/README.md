# AI Service (Smart Office Climate)

Baseline rule engine, no LLM, no self-modifying model. It only returns recommendations; it never talks to MQTT or the AC (only the Node backend does).

## Run
```
python -m venv .venv && .venv/Scripts/pip install -r requirements.txt
set AI_INTERNAL_TOKEN=<long random secret>
.venv/Scripts/python -m uvicorn app.main:app --host 127.0.0.1 --port 8001
```
Bind to localhost/internal network only. `GET /health` is open; every other endpoint needs header `X-Internal-Token`. With no `AI_INTERNAL_TOKEN` set, all protected calls get 401.

## Endpoints
- `POST /analyze-feedback` {comment, feeling, intensity, zone_id, created_at} → {classification, intensity, confidence, normalized_comment, conflict}
- `POST /predict-temperature` → {recommended_setpoint, suggested_action, reason, confidence, data_quality, ...}. Always integer, within [min,max] setpoint and `max_step` of the current setpoint; returns `keep` on poor data, <3 participants, weak consensus or low confidence.
- `POST /evaluate-adjustment` {before, after, ...} → {improved, comfort_delta, temperature_delta, verdict, confidence}

## Test
`.venv/Scripts/python -m pytest`
