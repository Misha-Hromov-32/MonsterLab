"""Общий баланс, резервы параллельных действий и стоимость выбранной модели."""

import json
from concurrent.futures import ThreadPoolExecutor

from app.services import accounts, credits, db, improve

from .conftest import jpeg_bytes, make_cover


def test_competing_reservations_and_refund(client, user_headers):
    user = accounts.user_from_token(user_headers["Authorization"].split()[1])
    initial = credits.wallet(user)["remaining"]

    def attempt(_):
        try:
            return credits.reserve(user, "rules", initial)
        except accounts.LimitReached:
            return None

    with ThreadPoolExecutor(2) as workers:
        results = list(workers.map(attempt, range(2)))
    assert len([r for r in results if r]) == 1
    hold = next(r for r in results if r)
    assert credits.wallet(user)["remaining"] == 0
    credits.finish(hold, False)
    assert credits.wallet(user)["remaining"] == initial


def test_snapshot_old_paid_quota(client, user_headers):
    user = accounts.user_from_token(user_headers["Authorization"].split()[1])
    accounts.activate(user.id, "start", 30)
    with db.connect() as con:
        con.execute("DELETE FROM welcome_rewards WHERE buyer=?", (user.id,))  # Аккаунт до введения бонусов.
        con.execute("UPDATE users SET quota_json=? WHERE id=?", (json.dumps({"improve": 3, "shelf": 2}), user.id))
    user = accounts.get(user.id)
    with db.connect() as con:
        con.execute(
            "INSERT INTO usage(user_id,day,feature,count) VALUES(?,?,?,?)",
            (user.id, accounts.usage_period(user), "improve", 1),
        )
    assert credits.wallet(user)["remaining"] == 2 * credits.COST["improve"] + 2 * credits.COST["shelf"]


def test_photo_generation_dispatch_and_price(client, user_headers, monkeypatch):
    user = accounts.user_from_token(user_headers["Authorization"].split()[1])
    accounts.activate(user.id, "agency", 30)
    image = jpeg_bytes(make_cover(1))
    user = accounts.get(user.id)
    current = credits.wallet(user)["remaining"]
    assert current == 7000 + 30
    calls = []

    def generate(jpeg, prompt, model):
        calls.append((prompt, model))
        return image

    monkeypatch.setattr(improve, "generate", generate)
    files = {"file": ("product.jpg", image, "image/jpeg")}
    params = {"prompt": "Светлый камень и мягкие тени"}
    assert (
        client.post(
            "/api/improve/from-photo", data={**params, "model": "unknown"}, files=files, headers=user_headers
        ).status_code
        == 422
    )
    models = client.get("/api/billing/plans").json()["image_models"]
    assert len(models) == len(set(m["id"] for m in models)) == 10
    for m in models:
        r = client.post("/api/improve/from-photo", data={**params, "model": m["id"]}, files=files, headers=user_headers)
        assert r.status_code == 200, r.text
        assert r.json()["model"] == m["id"] and calls[-1][1] == m["id"]
        assert params["prompt"] in calls[-1][0]
        current -= m["cost"]
        assert credits.wallet(user)["remaining"] == current


def test_redesign_rejects_near_copy_and_saves_new_photo(client, user_headers, monkeypatch):
    user = accounts.user_from_token(user_headers["Authorization"].split()[1])
    model = min(client.get("/api/billing/plans").json()["image_models"], key=lambda item: item["cost"])
    source = jpeg_bytes(make_cover(1))
    changed = make_cover(1)
    changed[:, :90] = (5, 80, 165)
    alternative = jpeg_bytes(changed)
    generated = iter([source, alternative])

    def generate(_jpg, prompt, model_id):
        assert model_id == model["id"]
        assert "С нуля собери композицию" in prompt and "Площадка: Ozon" in prompt
        assert "термокружка 500 мл" in prompt
        return next(generated)

    monkeypatch.setattr(improve, "generate", generate)
    initial = credits.wallet(user)["remaining"]
    upload = client.post("/api/analyze", files={"file": ("sample.jpg", source, "image/jpeg")})
    assert upload.status_code == 200
    data = {
        "id": upload.json()["id"],
        "mode": "redesign",
        "model": model["id"],
        "context": {"market": "ozon", "keywords": "термокружка 500 мл"},
    }
    copied = client.post("/api/improve", json=data, headers=user_headers)
    assert copied.status_code == 422 and copied.json()["detail"]["code"] == "unchanged_design"
    assert credits.wallet(user)["remaining"] == initial
    ready = client.post("/api/improve", json=data, headers=user_headers)
    assert ready.status_code == 200, ready.text
    saved = client.get("/api/library/" + ready.json()["library_id"], headers=user_headers).json()
    assert saved["name"] == "Альтернативный дизайн карточки" and saved["generated_baseline"] is None
    assert credits.wallet(user)["remaining"] == initial - model["cost"]
