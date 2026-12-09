"""Всё, что правится из админ-панели: тексты главной, примеры, настройки экспертного разбора.

Хранится в DATA_DIR: settings.json + картинки примеров в examples/<example_id>/<image_id>.jpg.
Запись атомарная (через временный файл), чтение — из кэша в памяти.
"""

from __future__ import annotations

import copy
import json
import logging
import shutil
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path

from PIL import Image

from .. import config
from ..core.imaging import open_image

log = logging.getLogger(__name__)

SETTINGS_FILE = config.DATA_DIR / "settings.json"
EXAMPLES_DIR = config.DATA_DIR / "examples"
EXAMPLE_MAX_SIDE = 1600
# ширины уменьшенных копий для главной (srcset); другие не делаем, чтобы нельзя было забить диск
PREVIEW_WIDTHS = (160, 320, 480, 800)

DESIGNS = ("brand", "editorial", "split", "feed")
ROLES = {"variants": config.MAX_VARIANTS, "competitors": config.MAX_COMPETITORS}

DEFAULTS: dict = {
    "landing": {
        "design": "brand",
        "eyebrow": "Wildberries и Ozon",
        "title": "Проверьте карточку товара",
        "title_muted": "перед публикацией.",
        "lead": (
            "Загрузите до четырёх главных фото. Сравните заметность, получите разбор и создайте альтернативный дизайн."
        ),
        "cta": "Загрузить главное фото",
        "steps": [
            {
                "title": "Карта внимания",
                "text": "Прогноз того, какие части обложки привлекут внимание и в каком порядке.",
            },
            {
                "title": "Заметность и читаемость",
                "text": "Оценка фокуса, контраста и читаемости в маленькой карточке.",
            },
            {
                "title": "Полка среди конкурентов",
                "text": "Сравнение вашей карточки с конкурентами на разных местах в выдаче.",
            },
        ],
    },
    "examples": [],
    "expert": {"api_key": "", "base_url": "", "models": []},
    # Тарифы. demo — разовый набор после подтверждения почты: хватает на полный цикл «разбор → улучшенная
    # обложка → разбор новой → сравнение». У платных тарифов квоты — на период оплаты (period_days).
    # Себестоимость запусков (ProxyAPI, 30.09.2026): визуальный разбор ≈8 ₽, выбор покупателя ≈1,3 ₽ за пару
    # вариантов (2 варианта — 2 пары, 4 — 12), улучшенная обложка ≈14 ₽; анализ, полка и конкуренты — ≈0.
    "billing": {
        "discount3": 10,
        "discount6": 20,
        "partner_percent": 15,
        # демо — только то, что работает на нашем сервере; нейросети (разбор, выбор, генерация) — в тарифах
        "demo": {"analyze": 10, "shelf": 3, "expert": 0, "choice": 0, "improve": 0, "competitors": 2},
        "plans": [
            {
                "id": "start",
                "title": "Старт",
                "price_rub": 990,
                "period_days": 30,
                "note": "Для своих карточек",
                "featured": False,
                "limits": {"analyze": 300, "shelf": 60, "expert": 30, "choice": 20, "improve": 10, "competitors": 30},
            },
            {
                "id": "pro",
                "title": "Про",
                "price_rub": 2990,
                "period_days": 30,
                "note": "Для селлера с ассортиментом",
                "featured": True,
                "limits": {
                    "analyze": 1000,
                    "shelf": 200,
                    "expert": 80,
                    "choice": 60,
                    "improve": 30,
                    "competitors": 100,
                },
            },
            {
                "id": "agency",
                "title": "Агентство",
                "price_rub": 5990,
                "period_days": 30,
                "note": "Для дизайнеров и студий",
                "featured": False,
                "limits": {
                    "analyze": 3000,
                    "shelf": 600,
                    "expert": 200,
                    "choice": 150,
                    "improve": 80,
                    "competitors": 300,
                },
            },
        ],
    },
    "seeded": {},  # {slug встроенного примера: ревизия}
}

# Ревизия главной: со второй по умолчанию — дизайн «Бренд» в стиле логотипа. Сохранённый раньше вариант
# переключается на него один раз; дальше выбор из админки остаётся как есть.
LANDING_REV = 3

_lock = threading.RLock()
_cache: dict | None = None
_subscribers: list[Callable[[], None]] = []


def subscribe(fn: Callable[[], None]) -> None:
    """Вызывать fn после каждого сохранения настроек (например, чтобы пересчитать примеры)."""
    _subscribers.append(fn)


def _merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def _read_file() -> dict | None:
    """Содержимое settings.json; None — файла нет. Битый файл откладываем в сторону, а не падаем."""
    if not SETTINGS_FILE.exists():
        return None
    try:
        raw = json.loads(SETTINGS_FILE.read_text("utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("корень должен быть объектом")
        return raw
    except ValueError as exc:
        backup = SETTINGS_FILE.with_name(f"settings.broken-{int(time.time())}.json")
        SETTINGS_FILE.replace(backup)
        log.error("settings.json повреждён (%s), сохранён как %s — начинаю с настроек по умолчанию", exc, backup.name)
        return None


def read() -> dict:
    """Текущие настройки без копирования — только для чтения. Менять — через update()."""
    return _cache if _cache is not None else _init()


def _init() -> dict:
    load()
    assert _cache is not None
    return _cache


def load() -> dict:
    """Копия текущих настроек. Первый вызов создаёт файл и раскладывает встроенные примеры."""
    global _cache
    with _lock:
        if _cache is None:
            config.DATA_DIR.mkdir(parents=True, exist_ok=True)
            raw = _read_file()
            data = _merge(DEFAULTS, raw or {})
            upgraded = _upgrade_landing(data)
            if _seed(data) or upgraded or raw is None:
                _write(data)
            _cache = data
        return copy.deepcopy(_cache)


def _upgrade_landing(data: dict) -> bool:
    """Обновляет старый дизайн и стандартные тексты главной по версиям."""
    revision = data.get("landing_rev", 1)
    if revision >= LANDING_REV:
        return False
    landing = data["landing"]
    if revision < 2:
        landing["design"] = DEFAULTS["landing"]["design"]
    previous = {
        "eyebrow": "Обложки для маркетплейсов",
        "title": "Проверьте обложку",
        "lead": "Загрузите до четырёх обложек. Сравните заметность, получите разбор и создайте новый вариант.",
        "cta": "Загрузить обложки",
    }
    for field, value in previous.items():
        if landing.get(field) == value:
            landing[field] = DEFAULTS["landing"][field]
    data["landing_rev"] = LANDING_REV
    return True


def _write(data: dict) -> None:
    """Сохраняет на диск и подменяет кэш целиком: читатели read() видят либо старую, либо новую версию."""
    global _cache
    tmp = SETTINGS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), "utf-8")
    tmp.replace(SETTINGS_FILE)
    _cache = data


def update(fn: Callable[[dict], None]) -> dict:
    """Атомарно меняет настройки: fn(data) правит копию на месте; исключение — ничего не сохраняется.
    Возвращает новую версию — только для чтения."""
    with _lock:
        data = load()
        fn(data)
        _write(data)
    for notify in _subscribers:
        notify()
    return data


def find_example(data: dict, example_id: str) -> dict | None:
    return next((e for e in data["examples"] if e["id"] == example_id), None)


def published_examples() -> list[dict]:
    return [e for e in read()["examples"] if e.get("published") and e["variants"]]


def example_out(ex: dict) -> dict:
    """Пример для API: картинки сразу с адресами — админке и публичной части одинаково."""

    def img(i: dict) -> dict:
        return {**i, "url": image_url(ex["id"], i["id"])}

    return {**ex, "variants": [img(i) for i in ex["variants"]], "competitors": [img(i) for i in ex["competitors"]]}


# ---------------------------------------------------------------- картинки примеров


def new_id() -> str:
    return uuid.uuid4().hex[:10]


def store_image(example_id: str, data: bytes) -> dict:
    """Нормализует картинку (EXIF, прозрачность, размер) и сохраняет как JPEG. BadImage — не картинка."""
    img = open_image(data, EXAMPLE_MAX_SIDE)
    image_id = new_id()
    folder = EXAMPLES_DIR / example_id
    folder.mkdir(parents=True, exist_ok=True)
    img.save(folder / f"{image_id}.jpg", quality=88, optimize=True)
    return {"id": image_id, "width": img.width, "height": img.height}


def image_path(example_id: str, image_id: str) -> Path:
    return EXAMPLES_DIR / example_id / f"{image_id}.jpg"


def image_url(example_id: str, image_id: str) -> str:
    return f"/api/public/files/{example_id}/{image_id}.jpg"


def preview_path(example_id: str, image_id: str, width: int) -> Path | None:
    """Уменьшенная копия в WebP шириной width (из PREVIEW_WIDTHS): делается при первом запросе и лежит
    рядом с оригиналом. None — оригинала нет."""
    src = image_path(example_id, image_id)
    if not src.is_file():
        return None
    out = src.with_name(f"{image_id}-{width}.webp")
    if not out.is_file():
        with Image.open(src) as img:
            img.draft("RGB", (width, width * 4))  # JPEG декодируется сразу в уменьшенном масштабе
            img = img.convert("RGB")
            if img.width > width:
                img = img.resize((width, round(img.height * width / img.width)), Image.LANCZOS)
            tmp = out.with_name(f"{out.stem}.{new_id()}.tmp")
            img.save(tmp, "WEBP", quality=78, method=6)
            tmp.replace(out)
    return out


def delete_image_file(example_id: str, image_id: str) -> None:
    image_path(example_id, image_id).unlink(missing_ok=True)
    for preview in (EXAMPLES_DIR / example_id).glob(f"{image_id}-*.webp"):
        preview.unlink(missing_ok=True)


def delete_example_files(example_id: str) -> None:
    shutil.rmtree(EXAMPLES_DIR / example_id, ignore_errors=True)


# ---------------------------------------------------------------- встроенные примеры


def _seed(data: dict) -> bool:
    """Раскладывает примеры из backend/seed. data["seeded"] = {slug: ревизия}:

    - примера ещё нет — добавляем;
    - в сиде вышла новая ревизия — пример пересобирается целиком: картинки, название, описание
      и данные о товаре берутся из сида, правки этого примера в админке теряются;
    - пример удалён в админке — не возвращаем;
    - пример снят с сида ({"slug": …, "retired": true}) — убираем его с сайта вместе с картинками.
    """
    manifest_file = config.SEED_DIR / "manifest.json"
    if not manifest_file.exists():
        return False
    seeded: dict = data["seeded"]
    changed = False
    for item in json.loads(manifest_file.read_text("utf-8")):
        if item.get("retired"):
            old = next((e for e in data["examples"] if e.get("seed") == item["slug"]), None)
            if old is not None:
                delete_example_files(old["id"])
                data["examples"].remove(old)
                changed = True
                log.info("Встроенный пример «%s» снят с сайта", old["title"])
            continue
        slug, rev = item["slug"], int(item.get("rev", 1))
        prev = seeded.get(slug)
        if prev is not None and prev >= rev:
            continue
        existing = next((e for e in data["examples"] if e.get("seed") == slug), None)
        seeded[slug] = rev
        changed = True
        if prev is not None and existing is None:
            continue  # удалён в админке — уважаем
        ex = existing or {"id": new_id(), "published": True}
        delete_example_files(ex["id"])
        ex.update({k: item[k] for k in ("title", "description", "context")})
        ex.update({"seed": slug, "hero": None, "variants": [], "competitors": []})
        for role in ROLES:
            for it in item[role]:
                meta = store_image(ex["id"], (config.SEED_DIR / it["file"]).read_bytes())
                ex[role].append({**meta, "title": it.get("title", "")})
        if existing is None:
            data["examples"].append(ex)
        log.info("Встроенный пример «%s» разложен (ревизия %s)", item["title"], rev)
    return changed
