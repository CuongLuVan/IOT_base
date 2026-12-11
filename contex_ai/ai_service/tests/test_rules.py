from app import rules


def base(**kw):
    d = dict(zone_id="z", current_room_temperature=29.2, current_humidity=60, current_setpoint=27,
             min_setpoint=24, max_setpoint=28, max_step=2, hot_ratio=0.7, cold_ratio=0.05,
             comfortable_ratio=0.25, participant_count=10, avg_intensity=1.5, trend_per_hour=0.0,
             outdoor_temperature=None, hour_local=14, month=12, data_quality="good")
    d.update(kw)
    return d


def test_normalize_diacritics():
    assert rules.normalize_text("Phòng hơi NÓNG, đúng!") == "phong hoi nong dung"


def test_text_hot_cold():
    assert rules.classify_text("Phòng rất nóng")[0] == "hot"
    assert rules.classify_text("Chỗ tôi ngồi khá lạnh")[0] == "cold"


def test_negation():
    assert rules.classify_text("không nóng")[0] == "comfortable"
    assert rules.classify_text("không lạnh lắm")[0] == "comfortable"


def test_feeling_precedence_and_conflict():
    r = rules.analyze_feedback("rất nóng, chịu không nổi", "cold", 1)
    assert r["classification"] == "cold" and r["conflict"] is True and r["confidence"] < 0.5
    r = rules.analyze_feedback("hơi nóng", "hot", 1)
    assert r["classification"] == "hot" and r["conflict"] is False


def test_text_only():
    r = rules.analyze_feedback("Buổi chiều phòng nóng hơn buổi sáng", None, None)
    assert r["classification"] == "hot" and 0 < r["confidence"] <= 1


def test_predict_decrease_within_limits():
    r = rules.predict_setpoint(base())
    assert r["suggested_action"] == "decrease_room_temperature"
    assert 24 <= r["recommended_setpoint"] < 27
    assert abs(r["recommended_setpoint"] - 27) <= 2


def test_predict_clamped_to_min():
    r = rules.predict_setpoint(base(current_setpoint=24, hot_ratio=0.9))
    assert r["recommended_setpoint"] == 24 and r["suggested_action"] == "keep"


def test_predict_step_limit():
    r = rules.predict_setpoint(base(max_step=1, hot_ratio=0.95, avg_intensity=2, trend_per_hour=2))
    assert r["recommended_setpoint"] == 26


def test_predict_cold_increases():
    r = rules.predict_setpoint(base(hot_ratio=0.0, cold_ratio=0.7))
    assert r["suggested_action"] == "increase_room_temperature"
    assert r["recommended_setpoint"] <= 28


def test_predict_keep_cases():
    assert rules.predict_setpoint(base(data_quality="stale"))["suggested_action"] == "keep"
    assert rules.predict_setpoint(base(participant_count=2))["suggested_action"] == "keep"
    assert rules.predict_setpoint(base(hot_ratio=0.1, cold_ratio=0.1))["suggested_action"] == "keep"


def snap(c, n=10, t=28.0):
    return dict(room_temperature=t, humidity=60, hot_ratio=(1 - c) / 2, cold_ratio=(1 - c) / 2,
                comfortable_ratio=c, participant_count=n)


def test_evaluate():
    r = rules.evaluate_adjustment(dict(zone_id="z", before=snap(0.3, t=29), after=snap(0.7, t=27),
                                       setpoint_before=27, setpoint_after=26))
    assert r["improved"] is True and r["comfort_delta"] > 0 and r["temperature_delta"] < 0
    r = rules.evaluate_adjustment(dict(zone_id="z", before=snap(0.7), after=snap(0.3),
                                       setpoint_before=27, setpoint_after=26))
    assert r["improved"] is False
    r = rules.evaluate_adjustment(dict(zone_id="z", before=snap(0.5), after=snap(0.5, n=1),
                                       setpoint_before=27, setpoint_after=26))
    assert r["improved"] is None
