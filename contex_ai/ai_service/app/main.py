"""AI Service. Never sends AC commands; the Node backend decides (info.md §15)."""
from typing import Literal, Optional

from fastapi import Depends, FastAPI
from pydantic import BaseModel, Field

from . import rules
from .security import require_internal_token

app = FastAPI(title="Smart Office Climate AI Service", version="1.0.0")


class FeedbackIn(BaseModel):
    comment: Optional[str] = Field(default=None, max_length=2000)
    feeling: Optional[Literal["cold", "comfortable", "hot"]] = None
    intensity: Optional[int] = Field(default=None, ge=0, le=2)
    zone_id: str
    created_at: Optional[str] = None


class PredictIn(BaseModel):
    zone_id: str
    current_room_temperature: float = Field(ge=-20, le=80)
    current_humidity: Optional[float] = Field(default=None, ge=0, le=100)
    current_setpoint: float = Field(ge=10, le=40)
    min_setpoint: float = Field(ge=10, le=40)
    max_setpoint: float = Field(ge=10, le=40)
    max_step: float = Field(default=2, ge=0, le=5)
    hot_ratio: float = Field(default=0, ge=0, le=1)
    cold_ratio: float = Field(default=0, ge=0, le=1)
    comfortable_ratio: float = Field(default=0, ge=0, le=1)
    participant_count: int = Field(default=0, ge=0)
    avg_intensity: float = Field(default=1.0, ge=0, le=2)
    trend_per_hour: float = 0.0
    outdoor_temperature: Optional[float] = None
    hour_local: int = Field(default=12, ge=0, le=23)
    month: int = Field(default=1, ge=1, le=12)
    data_quality: str = "good"


class Snapshot(BaseModel):
    room_temperature: float
    humidity: Optional[float] = None
    hot_ratio: float = Field(ge=0, le=1)
    cold_ratio: float = Field(ge=0, le=1)
    comfortable_ratio: float = Field(ge=0, le=1)
    participant_count: int = Field(ge=0)


class EvaluateIn(BaseModel):
    zone_id: str
    before: Snapshot
    after: Snapshot
    setpoint_before: float
    setpoint_after: float


@app.get("/health")
def health():
    return {"status": "ok", "engine": "rule-based", "version": app.version}


@app.post("/analyze-feedback", dependencies=[Depends(require_internal_token)])
def analyze_feedback(body: FeedbackIn):
    return rules.analyze_feedback(body.comment, body.feeling, body.intensity)


@app.post("/predict-temperature", dependencies=[Depends(require_internal_token)])
def predict_temperature(body: PredictIn):
    return rules.predict_setpoint(body.model_dump())


@app.post("/evaluate-adjustment", dependencies=[Depends(require_internal_token)])
def evaluate_adjustment(body: EvaluateIn):
    return rules.evaluate_adjustment(body.model_dump())
