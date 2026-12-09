<script setup lang="ts">
import { computed } from 'vue'
import { Loader2, Search } from 'lucide-vue-next'
import { searchCompetitors, state } from '../store'
import { MAX_COMPETITORS } from '../lib/constants'

// запрос из данных о товаре — продавец уже вводил его слева, повторять не нужно
const query = computed(() => state.context.query.trim())
const ozonSearch = computed(() => 'https://www.ozon.ru/search/?' + new URLSearchParams({ text: query.value }))
const loading = computed(() => state.competitorSearch.status === 'loading')
const full = computed(() => state.competitors.length >= MAX_COMPETITORS)
</script>

<template>
  <form class="search" role="search" @submit.prevent="state.market === 'wb' && searchCompetitors(query)">
    <div class="row">
      <input
        v-model="state.context.query"
        class="input"
        type="search"
        maxlength="120"
        placeholder="Название товара"
        aria-label="Поисковый запрос покупателя"
        :disabled="loading"
      />
      <a v-if="state.market === 'ozon'" class="btn" :href="ozonSearch" target="_blank" rel="noopener">
        <Search :size="14" /> Открыть поиск Ozon
      </a>
      <button v-else class="btn" type="submit" :disabled="loading || full || query.length < 2">
        <Loader2 v-if="loading" :size="14" class="spin" /><Search v-else :size="14" />
        {{ loading ? 'Ищем…' : 'Найти на Wildberries' }}
      </button>
    </div>
    <p v-if="state.market === 'ozon'" class="hint">
      Откройте выдачу по запросу и загрузите главные фото выбранных товаров в полку.
    </p>
    <p v-else-if="state.competitorSearch.status === 'error'" class="err" role="alert">
      {{ state.competitorSearch.error }}
    </p>
    <p v-else class="hint">
      {{ loading ? 'Ищем обложки…' : 'Поиск в выдаче Wildberries' }}
    </p>
  </form>
</template>

<style scoped>
.search {
  display: grid;
  gap: 6px;
}

.row {
  display: flex;
  gap: 8px;
}

.row .input {
  flex: 1;
  min-width: 0;
}

.hint {
  margin: 0;
  font-size: 10.5px;
  color: var(--ink-3);
}

.err {
  margin: 0;
  font-size: 12px;
  color: var(--bad);
}

@media (max-width: 520px) {
  .row {
    flex-direction: column;
  }
  .row .btn {
    justify-content: center;
  }
}
</style>
