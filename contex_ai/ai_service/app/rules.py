"""Deterministic rule engine (baseline). No LLM, no learned state (info.md §8, §21)."""
import re
import unicodedata

MIN_CONFIDENCE = 0.5
MIN_PARTICIPANTS = 3


def normalize_text(text: str | None) -> str:
    if not text:
        return ""
    text = text.replace("đ", "d").replace("Đ", "D")
    text = unicodedata.normalize("NFD", text)
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")
    text = re.sub(r"[^a-z0-9\s]", " ", text.lower())
    return re.sub(r"\s+", " ", text).strip()


# Phrases are matched on normalized text (no diacritics). Longer/stronger first.
_STRONG_HOT = ["rat nong", "qua nong", "nong chet", "oi buc", "nong kinh khung", "very hot", "too hot", "boiling"]
_HOT = ["nong", "oi", "hot", "warm", "stuffy", "ngot ngat"]
_STRONG_COLD = ["rat lanh", "qua lanh", "lanh chet", "lanh cong", "very cold", "too cold", "freezing"]
_COLD = ["lanh", "ret", "cold", "chilly", "cool"]
_COMFORT = ["thoai mai", "de chiu", "on", "vua", "binh thuong", "comfortable", "fine", "ok", "perfect"]
_NEGATIONS = ["khong", "chua", "dau", "not", "isnt", "no"]
_MILD = ["hoi", "hơi", "slightly", "a bit", "little"]


def _find(words: list[str], text: str) -> list[int]:
    hits = []
    for w in words:
        for m in re.finditer(r"(?<![a-z0-9])" + re.escape(w) + r"(?![a-z0-9])", text):
            hits.append(m.start())
    return hits


def _negated(text: str, pos: int) -> bool:
    before = text[max(0, pos - 14):pos].split()
    return any(tok in _NEGATIONS for tok in before[-2:])


def classify_text(comment: str | None):
    """Returns (label|None, intensity, strength 0..1) from free text only."""
    t = normalize_text(comment)
    if not t:
        return None, 0, 0.0
    score = {"hot": 0.0, "cold": 0.0, "comfortable": 0.0}
    intensity = {"hot": 0, "cold": 0}
    for label, strong, normal in (("hot", _STRONG_HOT, _HOT), ("cold", _STRONG_COLD, _COLD)):
        for pos in _find(strong, t):
            w = 0.9
            if _negated(t, pos):
                score["comfortable"] += 0.6
            else:
                score[label] += w
                intensity[label] = 2
        for pos in _find(normal, t):
            if any(abs(pos - p) < 12 for p in _find(strong, t)):
                continue  # already counted by the strong phrase
            if _negated(t, pos):
                score["comfortable"] += 0.6
            else:
                score[label] += 0.6
                intensity[label] = max(intensity[label], 1)
    for pos in _find(_COMFORT, t):
        if _negated(t, pos):
            continue
        score["comfortable"] += 0.7
    if max(score.values()) == 0:
        return None, 0, 0.0
    label = max(score, key=score.get)
    total = sum(score.values())
    strength = min(1.0, score[label] / total * min(1.0, score[label]))
    inten = 0 if label == "comfortable" else max(1, intensity[label])
    return label, inten, round(strength, 2)


def analyze_feedback(comment, feeling, intensity):
    normalized = normalize_text(comment)
    text_label, text_int, strength = classify_text(comment)
    chosen = feeling if feeling in ("cold", "comfortable", "hot") else None
    conflict = False
    if chosen is None:
        if text_label is None:
            return {"classification": "comfortable", "intensity": 0, "confidence": 0.2,
                    "normalized_comment": normalized, "conflict": False}
        return {"classification": text_label, "intensity": text_int,
                "confidence": round(min(0.85, 0.4 + strength * 0.5), 2),
                "normalized_comment": normalized, "conflict": False}
    inten = 0 if chosen == "comfortable" else max(1, min(2, int(intensity or 1)))
    confidence = 0.9
    if text_label is not None:
        if text_label == chosen:
            confidence = min(0.98, 0.9 + strength * 0.08)
            if chosen != "comfortable":
                inten = max(inten, text_int)
        elif strength >= 0.5:
            conflict = True
            confidence = 0.4  # chosen feeling kept, but flagged for review
    return {"classification": chosen, "intensity": inten, "confidence": round(confidence, 2),
            "normalized_comment": normalized, "conflict": conflict}


def predict_setpoint(r: dict) -> dict:
    cur = int(round(r["current_setpoint"]))
    lo, hi, step = int(r["min_setpoint"]), int(r["max_setpoint"]), max(0, int(r["max_step"]))
    n = r.get("participant_count", 0)
    hot, cold = r.get("hot_ratio", 0.0), r.get("cold_ratio", 0.0)
    out = {"zone_id": r["zone_id"], "current_setpoint": cur, "recommended_setpoint": cur,
           "current_room_temperature": r["current_room_temperature"],
           "current_humidity": r.get("current_humidity"), "data_quality": r.get("data_quality", "good"),
           "suggested_action": "keep", "confidence": 0.0, "reason": ""}

    if r.get("data_quality", "good") != "good":
        out["reason"] = "Dữ liệu cảm biến chưa đủ tin cậy nên mình tạm giữ nguyên điều hòa."
        return out
    if n < MIN_PARTICIPANTS:
        out["reason"] = "Chưa đủ số người phản ánh để kết luận, mình giữ nguyên điều hòa."
        return out

    net = hot - cold  # -1..1, positive => too warm
    inten = min(2.0, max(0.0, r.get("avg_intensity", 1.0)))
    delta = 0.0
    if abs(net) >= 0.2:
        delta = net * (0.8 + 0.6 * inten)  # up to ~ +-2.2
    trend = r.get("trend_per_hour", 0.0) or 0.0
    if net > 0 and trend > 0.5:
        delta += 0.3
    if net < 0 and trend < -0.5:
        delta -= 0.3
    humidity = r.get("current_humidity")
    if humidity is not None and humidity > 70 and net > 0:
        delta += 0.2  # humid + hot feels worse
    outdoor = r.get("outdoor_temperature")
    if outdoor is not None and outdoor >= 35 and net > 0:
        delta += 0.2  # weak factor only
    if abs(net) < 0.2:
        delta = 0.0

    # Setpoint moves opposite to the feeling: hot => lower setpoint.
    move = -int(round(delta)) if abs(delta) >= 0.5 else 0
    move = max(-step, min(step, move))
    rec = max(lo, min(hi, cur + move))

    majority = max(hot, cold)
    confidence = round(min(0.95, 0.35 + 0.4 * majority + min(n, 20) / 20 * 0.2), 2)
    out["confidence"] = confidence
    if rec == cur or confidence < MIN_CONFIDENCE:
        out["recommended_setpoint"] = cur
        out["reason"] = "Mọi người đang khá thoải mái hoặc ý kiến chưa đủ đồng thuận, mình giữ nguyên điều hòa."
        return out
    out["recommended_setpoint"] = rec
    if rec < cur:
        out["suggested_action"] = "decrease_room_temperature"
        out["reason"] = (f"Khoảng {round(hot * 100)}% đồng nghiệp đang thấy nóng "
                         f"(phòng {r['current_room_temperature']:.1f}°C), nên hạ điều hòa xuống {rec}°C.")
    else:
        out["suggested_action"] = "increase_room_temperature"
        out["reason"] = (f"Khoảng {round(cold * 100)}% đồng nghiệp đang thấy lạnh "
                         f"(phòng {r['current_room_temperature']:.1f}°C), nên nâng điều hòa lên {rec}°C.")
    return out


def _discomfort(s: dict) -> float:
    return 1.0 - s.get("comfortable_ratio", 0.0)


def evaluate_adjustment(r: dict) -> dict:
    b, a = r["before"], r["after"]
    comfort_delta = round(a["comfortable_ratio"] - b["comfortable_ratio"], 3)
    temp_delta = round(a["room_temperature"] - b["room_temperature"], 2)
    enough = min(a.get("participant_count", 0), b.get("participant_count", 0)) >= MIN_PARTICIPANTS
    if not enough:
        return {"zone_id": r["zone_id"], "improved": None, "comfort_delta": comfort_delta,
                "temperature_delta": temp_delta, "confidence": 0.2,
                "verdict": "Chưa đủ phản ánh sau điều chỉnh để đánh giá hiệu quả."}
    conf = round(min(0.9, 0.4 + min(a["participant_count"], 20) / 20 * 0.4), 2)
    if comfort_delta >= 0.1:
        improved, verdict = True, "Sau khi điều chỉnh, nhiều người thấy thoải mái hơn."
    elif comfort_delta <= -0.1:
        improved, verdict = False, "Sau khi điều chỉnh, mức thoải mái giảm xuống."
    else:
        improved, verdict = None, "Thay đổi chưa rõ rệt, cần theo dõi thêm."
        conf = round(conf * 0.6, 2)
    return {"zone_id": r["zone_id"], "improved": improved, "comfort_delta": comfort_delta,
            "temperature_delta": temp_delta, "confidence": conf, "verdict": verdict}
