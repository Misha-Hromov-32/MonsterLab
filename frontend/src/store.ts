import { computed, reactive, watch } from 'vue'
import { api, ApiError } from './api'
import {
  COMPETITOR_SEARCH_LIMIT,
  IMPROVE_MAX_ISSUES,
  MAX_COMPETITORS,
  MAX_VARIANTS,
  TOAST_MS,
  VISUAL_MAX_RIVALS,
} from './lib/constants'
import { dataUrlToFile, IMAGE_HINT, isImage } from './lib/files'
import { baseName, plural } from './lib/format'
import { paidError, refreshMe, requireLogin, signedIn } from './lib/account'
import { goal } from './lib/metrika'
import { KEYS } from './lib/types'
import type {
  ExampleResults,
  Analysis,
  CompareResult,
  DesignMode,
  Example,
  Health,
  Key,
  Layout,
  Market,
  OverlayMode,
  Showcase,
  ShelfResult,
  Site,
  Status,
  Variant,
  SavedCoverDetail,
  View,
} from './lib/types'

// ------------------------------------------------------------ настройки пользователя

function loadPrefs<T extends object>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback
  } catch {
    return fallback
  }
}

function savePrefs(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* приватный режим — настройки живут до перезагрузки */
  }
}

const prefs = loadPrefs('ml.prefs', {
  mode: 'heat' as OverlayMode,
  opacity: 0.8,
  layout: 'mobile' as Layout,
  market: 'wb' as Market,
})

// Удаляем старые сведения о товаре из сохранённых настроек, включая данные демопримеров.
export const state = reactive({
  health: null as Health | null,
  healthError: '',
  variants: [] as Variant[],
  selected: null as Key | null,
  view: 'analyze' as View,
  mode: prefs.mode,
  opacity: prefs.opacity,
  context: {
    category: '',
    query: '',
    keywords: '',
    price: '',
    audience: '',
    positioning: '',
  },
  market: (prefs.market === 'ozon' ? 'ozon' : 'wb') as Market,
  layout: prefs.layout,
  compare: null as CompareResult | null,
  compareStatus: 'idle' as Status,
  compareError: '',
  shelf: null as ShelfResult | null,
  shelfStatus: 'idle' as Status,
  shelfError: '',
  /** когда запустили тест полки — индикатор не начинается заново при возврате на вкладку */
  shelfStartedAt: 0,
  competitors: [] as { file: File; url: string }[],
  /** подбор конкурентов из выдачи маркетплейса */
  competitorSearch: { status: 'idle' as Status, error: '' },
  toast: '',
  /** Слепые зоны: разметка или пример интерфейса площадки. */
  blind: '' as '' | 'zones' | 'preview',
  /** открыта ли форма «Заказать карточку» */
  leadOpen: false,
})

watch(
  () => ({ mode: state.mode, opacity: state.opacity, layout: state.layout, market: state.market }),
  (v) => savePrefs('ml.prefs', v),
  { immediate: true },
)

export const current = computed(() => state.variants.find((v) => v.key === state.selected) ?? null)
export const ready = computed(() => state.variants.filter((v) => v.status === 'ready' && v.analysis))
// С результатом анализа — даже если прямо сейчас картинка перезагружается на сервер (image_expired):
// от этого числа зависит, остаётся ли открытой вкладка сравнения или полки.
const analyzed = computed(() => state.variants.filter((v) => v.analysis))
export const freeKeys = computed(() => KEYS.filter((k) => !state.variants.some((v) => v.key === k)))
export const expertEnabled = computed(() => !!state.health?.expert.enabled)
/** Платные инструменты, доступные на этом сервере; пока статус не пришёл — всё скрыто. */
export const features = computed(() => ({
  improve: !!state.health?.features?.improve,
  competitors: !!state.health?.features?.competitors,
  billing: !!state.health?.features?.billing,
}))
/** Способы входа через VK ID / Яндекс ID, для которых на сервере заданы ключи. */
export const oauthProviders = computed(() => state.health?.features?.oauth ?? [])
/** Функции, которые есть на этом сервере, — только их показываем в квотах и тарифах. */
export const availableFeatures = computed(() =>
  (['analyze', 'shelf', 'expert', 'choice', 'improve', 'competitors'] as const).filter((f) =>
    f === 'analyze' || f === 'shelf'
      ? true
      : f === 'expert' || f === 'choice'
        ? expertEnabled.value
        : features.value[f],
  ),
)
/** Есть ли вообще что-то, ради чего входить в аккаунт. */
export const paidAvailable = computed(() => availableFeatures.value.length > 0)

/** Настроен ли на сервере приём заявок «Заказать карточку» (пересылка в бот ВК). */
export const leadAvailable = computed(() => !!state.health?.features?.lead)
export function openLead() {
  state.leadOpen = true
}
export function closeLead() {
  state.leadOpen = false
}

// Вкладка стала недоступной (удалили вариант, разбор ещё идёт) — возвращаем на «Разбор»,
// иначе экран остался бы открыт при выключенной кнопке. Условия те же, что у вкладок в TopBar.
watch(
  () => (state.view === 'compare' && analyzed.value.length < 2) || (state.view === 'shelf' && !analyzed.value.length),
  (unavailable) => {
    if (unavailable) state.view = 'analyze'
  },
)

const EXPERT_FAIL = 'Не удалось получить визуальный разбор. Попробуйте ещё раз через минуту.'
const CHOICE_FAIL = 'Не удалось сравнить варианты. Попробуйте ещё раз через минуту.'

let toastTimer = 0
export function toast(msg: string) {
  state.toast = msg
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (state.toast = ''), TOAST_MS)
}

// После перезапуска сервер ~10–20 секунд загружает нейросеть — тихо повторяем, прежде чем пугать ошибкой.
const HEALTH_RETRIES = 20
const HEALTH_RETRY_MS = 3000
const HEALTH_SILENT_RETRIES = 4

export async function loadHealth(attempt = 0): Promise<void> {
  try {
    state.health = await api.health()
    state.healthError = ''
    if (attempt > 0) loadSite()
  } catch (e) {
    if (attempt < HEALTH_RETRIES) {
      setTimeout(() => loadHealth(attempt + 1), HEALTH_RETRY_MS)
      if (attempt >= HEALTH_SILENT_RETRIES) state.healthError = (e as Error).message
    } else state.healthError = (e as Error).message
  }
}

// ------------------------------------------------------------ варианты

const LOGIN_TO_CHECK = 'Войдите, чтобы проверить обложки'

/** Отмена текущего анализа по варианту: при замене и удалении старый ответ уже не нужен. */
const inflight = new Map<Key, AbortController>()
const generatedFiles = new WeakMap<File, number>()

function newVariant(key: Key, file: File): Variant {
  return reactive({
    key,
    file,
    generatedBaseline: generatedFiles.get(file),
    url: URL.createObjectURL(file),
    name: file.name,
    status: 'idle',
    aois: [],
    critiqueStatus: 'idle',
    improveStatus: 'idle',
  }) as Variant
}

/**
 * Добавляет обложки в свободные слоты. analyses — готовый разбор для каждой (у примеров он
 * посчитан заранее): тогда картинка на сервер не отправляется.
 */
export function addFiles(files: FileList | File[], target?: Key, analyses?: (Analysis | undefined)[]) {
  const list = Array.from(files).filter(isImage)
  if (!list.length) {
    toast(IMAGE_HINT)
    return
  }
  // проверка обложек — только после входа; после входа файлы добавятся сами
  const prepared = !target && list.every((_, i) => analyses?.[i])
  if (!prepared && !requireLogin(LOGIN_TO_CHECK, () => addFiles(list, target, analyses))) return
  if (target) {
    replaceVariant(target, list[0])
    return
  }
  const keys = freeKeys.value
  if (!keys.length) {
    toast('Уже добавлены четыре варианта. Удалите или замените один из них.')
    return
  }
  if (list.length > keys.length) toast(`Добавлено ${keys.length} из ${list.length}: максимум ${MAX_VARIANTS} варианта`)
  list.slice(0, keys.length).forEach((file, i) => {
    const v = newVariant(keys[i], file)
    state.variants.push(v)
    if (!state.selected || i === 0) state.selected = v.key
    const ready = analyses?.[i]
    if (ready) Object.assign(v, { analysis: applyGeneratedBonus(v, { ...ready }), status: 'ready' })
    else analyze(v)
  })
  state.variants.sort((a, b) => a.key.localeCompare(b.key))
  invalidateComparisons()
}

function replaceVariant(key: Key, file: File) {
  const v = state.variants.find((x) => x.key === key)
  if (!v) return addFiles([file])
  URL.revokeObjectURL(v.url)
  Object.assign(v, {
    file,
    generatedBaseline: generatedFiles.get(file),
    measuredIndex: undefined,
    improveModel: undefined,
    improvePrompt: undefined,
    improveMode: undefined,
    improvedMode: undefined,
    url: URL.createObjectURL(file),
    name: file.name,
    analysis: undefined,
    critique: undefined,
    critiqueStatus: 'idle',
    critiqueError: undefined,
    improved: undefined,
    improveStatus: 'idle',
    improveError: undefined,
    aois: [],
  })
  analyze(v)
  invalidateComparisons()
}

export function removeVariant(key: Key) {
  const i = state.variants.findIndex((v) => v.key === key)
  if (i < 0) return
  inflight.get(key)?.abort()
  URL.revokeObjectURL(state.variants[i].url)
  state.variants.splice(i, 1)
  if (state.selected === key) state.selected = state.variants[0]?.key ?? null
  invalidateComparisons()
}

/** «Новый анализ»: сбрасывает варианты, конкурентов и результаты — возвращает на главную. */
export function resetAll() {
  Object.assign(state.context, { category: '', query: '', keywords: '', price: '', audience: '', positioning: '' })
  inflight.forEach((c) => c.abort())
  searchGen++
  state.competitorSearch = { status: 'idle', error: '' }
  state.variants.forEach((v) => URL.revokeObjectURL(v.url))
  state.competitors.forEach((c) => URL.revokeObjectURL(c.url))
  state.variants.splice(0)
  state.competitors.splice(0)
  state.selected = null
  state.view = 'analyze'
  invalidateComparisons()
}

// Поколения входных данных: сравнение и полка, запущенные до изменения, по возвращении
// видят другое поколение и свой устаревший результат не записывают. Счётчики раздельные:
// смена конкурентов или раскладки не должна «терять» идущее сравнение.
let compareGen = 0
let shelfGen = 0

function invalidateComparisons() {
  compareGen++
  state.compare = null
  state.compareStatus = 'idle'
  invalidateShelf()
}

/**
 * Сообщение об ошибке разбора: нужен вход или кончился лимит — открываем нужный диалог,
 * понятную причину от сервера (например, слишком длинные данные) показываем как есть.
 */
function expertError(e: unknown, retry: () => void, fallback = EXPERT_FAIL) {
  return paidError(e, retry) ?? (e instanceof ApiError && e.code === 'bad_request' ? e.message : fallback)
}

export async function analyze(v: Variant) {
  inflight.get(v.key)?.abort()
  const ctrl = new AbortController()
  inflight.set(v.key, ctrl)
  const file = v.file
  v.status = 'loading'
  v.error = undefined
  try {
    const analysis = await api.analyze(file, ctrl.signal)
    if (v.file !== file) return // пока считали, картинку заменили
    v.analysis = applyGeneratedBonus(v, analysis)
    v.status = 'ready'
    goal('analysis')
  } catch (e) {
    if (ctrl.signal.aborted || v.file !== file) return
    v.status = 'error'
    v.error = paidError(e, () => analyze(v)) ?? (e as Error).message
  } finally {
    if (inflight.get(v.key) === ctrl) inflight.delete(v.key)
  }
}

/** Выполняет запрос с id картинок на сервере; если сервер их «забыл» (перезапуск) — загружает заново. */
async function withIds<T>(vs: Variant[], fn: (ids: Record<string, string>) => Promise<T>): Promise<T> {
  const ids = () => Object.fromEntries(vs.map((v) => [v.key, v.analysis?.id ?? '']))
  try {
    return await fn(ids())
  } catch (e) {
    if (!(e instanceof ApiError && e.code === 'image_expired')) throw e
    await Promise.all(vs.map((v) => analyze(v)))
    if (vs.some((v) => v.status !== 'ready')) throw e
    return fn(ids())
  }
}

// ------------------------------------------------------------ визуальный разбор и выбор покупателя

export async function runCritique(v: Variant) {
  if (!v.analysis) return
  const retry = () => runCritique(v)
  if (!requireLogin('Войдите, чтобы получить визуальный разбор', retry)) return
  const file = v.file
  v.critiqueStatus = 'loading'
  v.critiqueError = undefined
  try {
    const rivals = state.competitors.slice(0, VISUAL_MAX_RIVALS).map((c) => c.file)
    const context = { ...state.context, market: state.market }
    const critique = await withIds([v], (ids) => api.critique(ids[v.key], context, rivals))
    if (v.file !== file) return
    v.critique = critique
    v.critiqueStatus = 'ready'
    refreshMe()
  } catch (e) {
    if (v.file !== file) return
    v.critiqueStatus = 'error'
    v.critiqueError = expertError(e, retry)
  }
}

export async function runCompare() {
  const vs = ready.value
  if (vs.length < 2) return
  if (!requireLogin('Войдите, чтобы узнать, какой вариант скорее выберут', runCompare)) return
  const gen = compareGen
  state.compareStatus = 'loading'
  state.compareError = ''
  try {
    const context = { ...state.context, market: state.market }
    const result = await withIds(vs, (ids) => api.compare(ids, context))
    if (gen !== compareGen) return
    state.compare = result
    state.compareStatus = 'ready'
    refreshMe()
  } catch (e) {
    if (gen !== compareGen) return
    state.compareStatus = 'error'
    state.compareError = expertError(e, runCompare, CHOICE_FAIL)
  }
}

// ------------------------------------------------------------ улучшенная обложка

const IMPROVE_FAIL = 'Не удалось сгенерировать обложку. Попробуйте ещё раз через минуту.'

/** Замечания экспертов «проблема — как исправить» без повторов: нейросеть учтёт их при перерисовке. */
export function critiqueIssues(v: Variant) {
  const all = (v.critique?.improvements ?? []).map((i) => (i.how ? `${i.what} — ${i.how}` : i.what))
  return [...new Set(all)].slice(0, IMPROVE_MAX_ISSUES)
}

export async function runImprove(v: Variant, model = '', prompt = '', mode: DesignMode = 'refine') {
  if (!v.analysis || v.improveStatus === 'loading') return
  const retry = () => runImprove(v, model, prompt, mode)
  if (!requireLogin('Войдите, чтобы сгенерировать главное фото карточки', retry)) return
  const file = v.file
  v.improveStatus = 'loading'
  v.improveError = undefined
  v.improveStartedAt = Date.now()
  try {
    const context = { ...state.context, market: state.market }
    const issues = critiqueIssues(v)
    const { image } = await withIds([v], (ids) => api.improve(ids[v.key], context, issues, model, prompt, mode))
    if (v.file !== file) return // пока рисовали, вариант заменили — картинка уже не про него
    v.improved = image
    v.improvedMode = mode
    v.improveStatus = 'ready'
    refreshMe()
  } catch (e) {
    if (v.file !== file) return
    v.improveStatus = 'error'
    v.improveError = paidError(e, retry) ?? (e instanceof ApiError && e.status < 500 ? e.message : IMPROVE_FAIL)
  }
}

/** Файл улучшенной обложки — с понятным именем, чтобы в списке вариантов было видно, откуда она. */
export function improvedFile(v: Variant) {
  const suffix = v.improvedMode === 'redesign' ? 'альтернативный дизайн' : 'улучшенная'
  return v.improved ? dataUrlToFile(v.improved, `${baseName(v.name)} — ${suffix}.jpg`) : null
}

/** Улучшенная обложка становится новым вариантом (или заменяет target) и проходит обычный анализ. */
export function addImproved(v: Variant, target?: Key) {
  const file = improvedFile(v)
  if (file && v.analysis) {
    if (v.improvedMode !== 'redesign') generatedFiles.set(file, v.analysis.index)
    addFiles([file], target)
  }
}

/** Отображаемый бонус по запросу владельца; оценка нейросети остаётся в measuredIndex. */
export function generatedIndex(measured: number, baseline: number) {
  return Math.min(100, Math.max(measured + 10, baseline + 5))
}

function applyGeneratedBonus(v: Variant, analysis: Analysis) {
  const baseline = v.generatedBaseline ?? analysis.generated_baseline
  if (baseline !== undefined && baseline !== null) {
    v.generatedBaseline = baseline
    v.measuredIndex = analysis.index
    analysis.index = generatedIndex(analysis.index, baseline)
  }
  return analysis
}

/** Возвращает сохранённую работу в свободный слот без повторного списания анализа. */
export function openSavedCover(saved: SavedCoverDetail) {
  if (!freeKeys.value.length) {
    toast('Уже добавлены четыре варианта. Удалите один или начните новый анализ.')
    return false
  }
  const file = dataUrlToFile(saved.image, saved.name.endsWith('.jpg') ? saved.name : `${saved.name}.jpg`)
  if (saved.generated_baseline !== null) generatedFiles.set(file, saved.generated_baseline)
  addFiles([file], undefined, saved.analysis ? [saved.analysis] : undefined)
  state.view = 'analyze'
  return true
}

// ------------------------------------------------------------ полка

export async function runShelf() {
  const vs = ready.value
  if (!vs.length) return
  const gen = shelfGen
  const cached = exampleShelf?.gen === gen ? exampleShelf.results[state.layout] : undefined
  if (cached) {
    state.shelf = cached
    state.shelfStatus = 'ready'
    return
  }
  state.shelfStatus = 'loading'
  state.shelfError = ''
  state.shelfStartedAt = Date.now()
  try {
    const competitors = state.competitors.map((c) => c.file)
    const result = await withIds(vs, (ids) => api.shelf(ids, competitors, state.layout))
    if (gen !== shelfGen) return
    state.shelf = result
    state.shelfStatus = 'ready'
  } catch (e) {
    if (gen !== shelfGen) return
    state.shelfStatus = 'error'
    state.shelfError = paidError(e, runShelf) ?? (e as Error).message
  }
}

// Готовый тест полки для только что открытого примера: действует, пока набор вариантов,
// конкурентов и раскладок не менялся (поколение полки то же, что сразу после открытия).
let exampleShelf: { gen: number; results: Partial<Record<Layout, ShelfResult>> } | null = null

function invalidateShelf() {
  shelfGen++
  state.shelf = null
  state.shelfStatus = 'idle'
}

export function addCompetitors(files: FileList | File[]) {
  const list = Array.from(files).filter(isImage)
  if (!list.length) {
    toast(IMAGE_HINT)
    return
  }
  const room = MAX_COMPETITORS - state.competitors.length
  if (room <= 0) {
    toast(`Уже добавлено ${MAX_COMPETITORS} конкурентов — удалите лишних, чтобы добавить новых`)
    return
  }
  if (list.length > room) toast(`Добавлено ${room} из ${list.length}: максимум ${MAX_COMPETITORS} конкурентов`)
  list.slice(0, room).forEach((file) => state.competitors.push({ file, url: URL.createObjectURL(file) }))
  invalidateShelf()
}

export function removeCompetitor(i: number) {
  URL.revokeObjectURL(state.competitors[i].url)
  state.competitors.splice(i, 1)
  invalidateShelf()
}

/** Поиск конкурентов идёт — «Новый анализ» делает его результат ненужным. */
let searchGen = 0

/** Подбор конкурентов: топ выдачи маркетплейса по запросу → обложки на полку. */
export async function searchCompetitors(query: string) {
  const q = query.trim()
  const room = MAX_COMPETITORS - state.competitors.length
  if (q.length < 2 || state.competitorSearch.status === 'loading') return
  if (room <= 0) {
    toast(`Уже добавлено ${MAX_COMPETITORS} конкурентов — удалите лишних, чтобы добавить новых`)
    return
  }
  if (!requireLogin('Войдите, чтобы подобрать конкурентов из выдачи', () => searchCompetitors(q))) return
  const gen = ++searchGen
  state.competitorSearch = { status: 'loading', error: '' }
  try {
    const { items } = await api.competitors(q, Math.min(COMPETITOR_SEARCH_LIMIT, room))
    // одна картинка не скачалась — не беда, остальные пригодятся
    const got = await Promise.allSettled(
      items.map((it) => exampleFile(it.url, `${it.brand || 'Конкурент'} ${it.id}.jpg`)),
    )
    if (gen !== searchGen) return
    refreshMe()
    const files = got.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    if (!files.length) {
      state.competitorSearch = {
        status: 'error',
        error: 'Обложки не найдены. Попробуйте другой запрос.',
      }
      return
    }
    addCompetitors(files)
    state.competitorSearch = { status: 'ready', error: '' }
    toast(`Добавлено из выдачи: ${files.length} ${plural(files.length, ['обложка', 'обложки', 'обложек'])}`)
  } catch (e) {
    if (gen !== searchGen) return
    state.competitorSearch = {
      status: 'error',
      error: paidError(e, () => searchCompetitors(q)) ?? (e as Error).message,
    }
  }
}

// ------------------------------------------------------------ сайт и примеры

export const site = reactive({ data: null as Site | null, showcase: null as Showcase | null, loaded: false })

/** Пример, который показываем первым: тот же, что посчитан для витрины главной. */
export const featuredExample = computed<Example | null>(() => {
  const examples = site.data?.examples ?? []
  return examples.find((e) => e.id === site.showcase?.example) ?? examples[0] ?? null
})

export async function loadSite(preview = false) {
  // витрину запрашиваем сразу, параллельно с текстами — картинка первого экрана не ждёт лишний круг
  const showcase = fetchShowcase()
  try {
    site.data = await api.site(preview)
  } catch {
    /* главная покажет тексты по умолчанию */
  } finally {
    site.loaded = true
  }
  loadShowcase(0, showcase)
}

// Витрину сервер считает в фоне после старта; пока её нет — заглядываем ещё несколько раз.
const SHOWCASE_RETRIES = 10
const SHOWCASE_RETRY_MS = 20_000

/** undefined — запрос не удался (тогда не повторяем), null — витрина ещё считается. */
const fetchShowcase = () => api.showcase().catch(() => undefined)

function loadShowcase(attempt = 0, pending = fetchShowcase()) {
  pending.then((s) => {
    if (s === undefined) return
    site.showcase = s
    if (!s && site.data?.examples.length && attempt < SHOWCASE_RETRIES)
      setTimeout(() => loadShowcase(attempt + 1), SHOWCASE_RETRY_MS)
  })
}

async function exampleFile(url: string, name: string) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(url)
  const blob = await res.blob()
  return new File([blob], name, { type: blob.type || 'image/jpeg' })
}

/** Пример уже загружается — повторные нажатия не дублируют варианты. */
let exampleBusy = false

/** Открывает опубликованный пример: варианты в свободные слоты, конкуренты и данные о товаре. */
export async function loadExample(ex: Example) {
  if (exampleBusy) return
  const slots = freeKeys.value.length
  if (!slots) {
    toast('Для открытия примера начните новый анализ.')
    return
  }
  exampleBusy = true
  // на чистый экран пример открывается целиком — тогда пригодится и готовый тест полки
  const fresh = !state.variants.length && !state.competitors.length
  try {
    const [variants, comps, results] = await Promise.all([
      Promise.all(
        ex.variants.slice(0, slots).map((v, i) => exampleFile(v.url, `${v.title || `Вариант ${i + 1}`}.jpg`)),
      ),
      state.competitors.length
        ? Promise.resolve([])
        : Promise.all(ex.competitors.map((c, i) => exampleFile(c.url, `Конкурент ${i + 1}.jpg`))),
      // готовые результаты — приятный бонус: не пришли, значит посчитаем как обычную загрузку
      Promise.resolve()
        .then(() => api.exampleResults(ex.id))
        .catch((): ExampleResults => ({ ready: false })),
    ])
    const analyses = results.ready ? ex.variants.slice(0, slots).map((v) => results.variants[v.id]) : undefined
    if ((!analyses?.length || !analyses.every(Boolean)) && !signedIn.value) {
      toast('Готовим результаты примера. Откройте его ещё раз через минуту.')
      return
    }
    addFiles(variants, undefined, analyses)
    if (comps.length) addCompetitors(comps)
    exampleShelf = fresh && results.ready ? { gen: shelfGen, results: results.shelf } : null
  } catch {
    toast('Не удалось открыть пример')
  } finally {
    exampleBusy = false
  }
}
