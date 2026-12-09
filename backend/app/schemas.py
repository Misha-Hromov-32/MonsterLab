"""Общие модели запросов."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class ProductContext(BaseModel):
    """Что известно о товаре — помогает экспертному разбору, в анализе внимания не участвует."""

    query: str = Field("", max_length=120)
    keywords: str = Field("", max_length=1000)
    market: Literal["wb", "ozon"] = "wb"
    category: str = Field("", max_length=80)
    price: str = Field("", max_length=20)
    audience: str = Field("", max_length=80)
    # бренд и позиционирование: «премиум, эко», «бюджетно для студентов» — визуальный разбор сверяет с ним обложку
    positioning: str = Field("", max_length=160)
