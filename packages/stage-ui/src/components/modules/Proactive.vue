<script setup lang="ts">
import { FieldCheckbox, FieldRange, SettingsCard } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useProactiveVisionStore } from '../../stores/character/proactive-vision'

const { t } = useI18n()
const store = useProactiveVisionStore()
const { enabled, idleMs, cooldownMs } = storeToRefs(store)

function toMinutes(milliseconds: number) {
  return Math.round(milliseconds / 60_000)
}

// The owner sets minutes. The store keeps milliseconds, so the two fields convert.
const idleMinutes = computed({
  get: () => toMinutes(idleMs.value),
  set: (minutes: number) => {
    idleMs.value = minutes * 60_000
  },
})

const cooldownMinutes = computed({
  get: () => toMinutes(cooldownMs.value),
  set: (minutes: number) => {
    cooldownMs.value = minutes * 60_000
  },
})
</script>

<template>
  <SettingsCard>
    <FieldCheckbox
      v-model="enabled"
      :label="t('settings.pages.modules.proactive.enable')"
      :description="t('settings.pages.modules.proactive.enable-description')"
    />

    <FieldRange
      v-model="idleMinutes"
      :label="t('settings.pages.modules.proactive.idle')"
      :description="t('settings.pages.modules.proactive.idle-description')"
      :min="1"
      :max="30"
      :step="1"
      :format-value="value => `${value} min`"
    />

    <FieldRange
      v-model="cooldownMinutes"
      :label="t('settings.pages.modules.proactive.cooldown')"
      :description="t('settings.pages.modules.proactive.cooldown-description')"
      :min="1"
      :max="60"
      :step="1"
      :format-value="value => `${value} min`"
    />

    <p :class="['text-xs', 'text-neutral-500']">
      {{ t('settings.pages.modules.proactive.note') }}
    </p>
  </SettingsCard>
</template>
