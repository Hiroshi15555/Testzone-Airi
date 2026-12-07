<script setup lang="ts">
import { Proactive } from '@proj-airi/stage-ui/components'
</script>

<template>
  <Proactive />
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.proactive.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
    pageSpecificAvailable: true
</route>
