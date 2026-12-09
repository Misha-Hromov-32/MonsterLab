<script setup lang="ts">
import { cabinetTab, navigateCabinet } from '../lib/cabinet'
import { computed, nextTick, type Component } from 'vue'
import { Columns3, Eye, LayoutGrid, Plus, Sparkles, Upload } from 'lucide-vue-next'
import Logo from './Logo.vue'
import ThemeToggle from './ThemeToggle.vue'
import AccountButton from './AccountButton.vue'
import { openLibrary, signedIn } from '../lib/account'
import { addFiles, leadAvailable, openLead, paidAvailable, ready, resetAll, state } from '../store'
import { useFilePicker } from '../lib/useFilePicker'
import type { View } from '../lib/types'

interface Tab {
  id: View
  title: string
  hint: string
  icon: Component
  disabled: boolean
  count?: number
}

const working = computed(() => state.variants.length > 0)

// подсказка — и в title, и в aria-describedby: причина недоступности вкладки не должна жить только в тултипе
const tabs = computed<Tab[]>(() => [
  {
    id: 'analyze',
    title: 'Разбор',
    icon: Eye,
    hint: 'Одна обложка подробно: карта внимания и что исправить',
    disabled: false,
  },
  {
    id: 'compare',
    title: 'Сравнение',
    icon: Columns3,
    hint: ready.value.length < 2 ? 'Добавьте второй вариант, чтобы сравнить' : 'Все варианты рядом и таблица метрик',
    disabled: ready.value.length < 2,
    count: ready.value.length >= 2 ? ready.value.length : undefined,
  },
  {
    id: 'shelf',
    title: 'Полка',
    icon: LayoutGrid,
    hint: ready.value.length
      ? 'Заметят ли обложку среди конкурентов в выдаче'
      : 'Дождитесь, пока закончится анализ обложки',
    disabled: !ready.value.length,
  },
])

// навигация главной — прокрутка к разделам
async function go(id: string) {
  if (cabinetTab.value) {
    navigateCabinet(null)
    history.replaceState(history.state, '', '/#' + id)
    await nextTick()
  }
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const pick = useFilePicker((files) => {
  if (cabinetTab.value) navigateCabinet(null)
  addFiles(files)
})
function showView(view: View) {
  state.view = view
  if (cabinetTab.value) navigateCabinet(null)
}

// на широком экране главная прокручивается внутри себя (корень варианта главной — прямой потомок .main),
// на телефоне — вся страница; наверх возвращаем оба
function toTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' })
  document.querySelector('.main > *')?.scrollTo({ top: 0, behavior: 'smooth' })
}

function home() {
  if (cabinetTab.value) {
    navigateCabinet(null)
    return
  }
  if (!working.value) return toTop()
  newAnalysis()
}
function newAnalysis() {
  // спрашиваем, только когда есть что терять
  if (confirm('Начать новый анализ? Загруженные обложки и все результаты будут удалены.')) {
    resetAll()
    navigateCabinet(null)
  }
}
</script>

<template>
  <header class="top" :class="{ working, cabinet: cabinetTab }">
    <button
      type="button"
      class="brand"
      :title="cabinetTab ? (working ? 'Вернуться к работе' : 'На главную') : working ? 'Новый анализ' : 'MonStoreLab'"
      @click="home"
    >
      <Logo :size="32" sub="анализ карточек товаров" />
    </button>

    <nav v-if="!working" class="links" aria-label="Разделы">
      <button type="button" @click="go('how')">Как работает</button>
      <button type="button" @click="go('examples')">Примеры</button>
      <button type="button" @click="go('generator')">Генератор</button>
      <button type="button" @click="go('plans')">Тарифы</button>
      <a href="/articles">Статьи</a>
    </nav>

    <nav v-else class="tabs" aria-label="Режим">
      <button
        v-for="t in tabs"
        :key="t.id"
        type="button"
        class="tab"
        :class="{ on: !cabinetTab && state.view === t.id }"
        :aria-current="!cabinetTab && state.view === t.id ? 'page' : undefined"
        :aria-describedby="`tab-hint-${t.id}`"
        :disabled="t.disabled"
        :title="t.hint"
        @click="showView(t.id)"
      >
        <component :is="t.icon" :size="16" aria-hidden="true" />
        {{ t.title }}
        <span v-if="t.count" class="count">{{ t.count }}</span>
      </button>
      <span v-for="t in tabs" :id="`tab-hint-${t.id}`" :key="`hint-${t.id}`" hidden>{{ t.hint }}</span>
      <button
        v-if="signedIn"
        type="button"
        class="tab"
        :class="{ on: cabinetTab === 'covers' }"
        :aria-current="cabinetTab === 'covers' ? 'page' : undefined"
        @click="openLibrary"
      >
        Мои обложки
      </button>
    </nav>

    <div class="actions">
      <span v-if="state.healthError" class="status" role="status"><i class="dot bad" />Сервис недоступен</span>
      <ThemeToggle />
      <!-- «Заказать карточку» — заявка на дизайн обложки, видна и на главной, и в рабочем режиме -->
      <button
        v-if="leadAvailable"
        type="button"
        class="btn pill lead-btn"
        title="Заказать дизайн обложки"
        @click="openLead"
      >
        <Sparkles :size="15" aria-hidden="true" /> <span class="hide-xs">Заказать карточку</span>
      </button>
      <!-- аккаунт нужен только для платных функций: если на сервере их нет, кнопку не показываем -->
      <AccountButton v-if="paidAvailable" />
      <template v-if="!working">
        <button type="button" class="btn primary" aria-label="Загрузить фото товара" @click="pick()">
          <Upload :size="15" aria-hidden="true" /> <span class="hide-xs">Загрузить фото товара</span>
        </button>
      </template>
      <button v-else type="button" class="btn pill" title="Сбросить и начать заново" @click="newAnalysis">
        <Plus :size="15" aria-hidden="true" /> <span class="hide-xs">Новый анализ</span>
      </button>
    </div>
  </header>
</template>

<style scoped>
.top {
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 24px;
  height: 64px;
  padding: 0 16px 0 20px;
  border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: saturate(1.4) blur(10px);
  position: relative;
  z-index: 20;
}

.top.working {
  /* бренд по ширине левой панели: колонка = панель минус левый отступ шапки */
  grid-template-columns: calc(var(--rail-w) - 20px) 1fr auto;
}

.brand {
  justify-self: start;
  padding: 4px;
  margin-left: -4px;
  border: 0;
  border-radius: 10px;
  background: none;
  text-align: left;
}

.brand:hover {
  background: var(--panel-2);
}

/* главная */
.links {
  display: flex;
  justify-content: center;
  gap: 4px;
}

.links button {
  height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: 999px;
  background: none;
  font-size: 14.5px;
  letter-spacing: -0.02em;
  color: var(--ink-2);
}

.links button:hover {
  background: var(--panel-2);
  color: var(--ink);
}

/* рабочий режим */
.tabs {
  display: inline-flex;
  justify-self: start;
  gap: 2px;
  padding: 3px;
  border-radius: 12px;
  background: var(--panel-2);
}

.tab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 14px;
  border: 0;
  border-radius: 9px;
  background: none;
  color: var(--ink-2);
  font-size: 14px;
  letter-spacing: -0.02em;
  transition:
    background 0.15s,
    color 0.15s;
}

.tab:hover:not(:disabled) {
  color: var(--ink);
}

.tab.on {
  background: var(--panel);
  color: var(--ink);
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.06),
    0 0 0 1px var(--line);
}

.tab:disabled {
  opacity: 0.4;
  cursor: default;
}

.count {
  display: grid;
  place-items: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--lime);
  color: var(--on-tile);
  font-size: 11.5px;
  font-weight: 500;
}

/* справа */
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.actions .btn:not(.icon) {
  height: 38px;
  padding: 0 16px;
  font-size: 14px;
  letter-spacing: -0.02em;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 99px;
  font-size: 12px;
  color: var(--ink-2);
  white-space: nowrap;
}

@media (max-width: 1100px) {
  .top.working {
    grid-template-columns: auto 1fr auto;
  }
  .brand :deep(.sub) {
    display: none;
  }
}

@media (max-width: 900px) {
  .top,
  .top.working {
    grid-template-columns: auto 1fr;
    height: auto;
    padding: 10px 12px;
    row-gap: 10px;
  }
  .links {
    grid-column: 1 / -1;
    grid-row: 2;
    gap: 0;
  }
  .links button {
    padding: 0 8px;
    font-size: 13px;
  }
  .tabs {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-self: stretch;
  }
  .tab {
    flex: 1;
    min-width: 0;
    justify-content: center;
    padding: 0 8px;
  }
  .actions {
    justify-self: end;
  }
  .hide-sm {
    display: none;
  }
}

/* с кнопкой входа подписи не помещаются раньше — оставляем иконки */
@media (max-width: 520px) {
  .tab {
    padding: 0 4px;
    gap: 4px;
    font-size: 12px;
  }
  .tab :deep(svg) {
    display: none;
  }
  .hide-xs {
    display: none;
  }
  /* строка «MON STORE LAB» широкая — на телефоне мельче, чтобы не наезжать на кнопки аккаунта */
  .brand :deep(.wm) {
    height: 14px;
  }
}
.links a {
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  text-decoration: none;
  color: var(--ink-2);
  padding: 6px;
}
.links a:hover {
  color: var(--ink);
}
@media (max-width: 440px) {
  .links {
    min-width: 0;
    justify-content: space-between;
    gap: 0;
  }
  .links button,
  .links a {
    padding: 0 4px;
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
  }
  .top {
    column-gap: 8px;
  }
  .actions {
    gap: 4px;
  }
}
@media (max-width: 900px) {
  .top.working,
  .top.cabinet {
    position: sticky;
    top: 0;
    background: var(--panel);
  }
}
@media (min-width: 901px) and (max-width: 1250px) {
  .top,
  .top.working {
    gap: 12px;
    grid-template-columns: auto 1fr auto;
  }
  .tab,
  .links button {
    padding-inline: 8px;
  }
  .actions .btn:not(.icon) {
    padding-inline: 10px;
  }
  .top .lead-btn .hide-xs {
    display: none;
  }
  .actions {
    gap: 5px;
  }
}
@media (max-width: 550px) {
  .working .tab {
    white-space: nowrap;
  }
  .working .count {
    display: none;
  }
}
</style>
