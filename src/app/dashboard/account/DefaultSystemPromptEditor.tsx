'use client'

import React, { useState, useTransition } from 'react'
import { toast } from 'sonner'
import Button from '@/app/dashboard/components/Button'
import { BASE_GLOBAL_SYSTEM_PROMPT } from '@/lib/chat/global-system-prompt'
import { normalizeSystemPromptOverride } from '@/lib/chat/system-prompt-override'
import { updateDefaultSystemPrompt } from './actions'

export default function DefaultSystemPromptEditor({
  initialPrompt,
}: {
  initialPrompt: string | null
}) {
  const [value, setValue] = useState(
    () =>
      normalizeSystemPromptOverride(initialPrompt, BASE_GLOBAL_SYSTEM_PROMPT) ??
      BASE_GLOBAL_SYSTEM_PROMPT,
  )
  const [isSaving, startSaving] = useTransition()

  function savePrompt(prompt: string | null) {
    startSaving(async () => {
      try {
        const result = await updateDefaultSystemPrompt(prompt)
        if (result.error) {
          toast.error(result.error)
          return
        }

        setValue(prompt ?? BASE_GLOBAL_SYSTEM_PROMPT)
        toast.success('Default system prompt saved.')
      } catch {
        toast.error('Failed to save the default system prompt.')
      }
    })
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        savePrompt(normalizeSystemPromptOverride(value, BASE_GLOBAL_SYSTEM_PROMPT))
      }}
    >
      <textarea
        aria-labelledby="default-system-prompt-heading"
        aria-describedby="default-system-prompt-description"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        disabled={isSaving}
        rows={10}
        className="block w-full rounded-lg border border-gray-300 bg-white p-3 font-mono text-sm text-gray-900 focus:border-blue-500 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
      />
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={isSaving}>
          {isSaving ? 'Saving...' : 'Save Default System Prompt'}
        </Button>
        <Button variant="secondary" onClick={() => savePrompt(null)} disabled={isSaving}>
          Use App Default
        </Button>
      </div>
    </form>
  )
}
