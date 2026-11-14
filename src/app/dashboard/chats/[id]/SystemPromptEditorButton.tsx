'use client'

import React, { useEffect, useId, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import Button from '@/app/dashboard/components/Button'
import SurfaceCard from '@/app/dashboard/components/SurfaceCard'
import { createApiError } from '@/lib/http/api-contract'
import { BASE_GLOBAL_SYSTEM_PROMPT } from '@/lib/chat/global-system-prompt'
import { normalizeSystemPromptValue } from '@/lib/chat/system-prompt-override'

interface Props {
  chatId: string
  initialPrompt: string | null
  accountDefaultPrompt: string | null
  asMenuItem?: boolean
}

export default function SystemPromptEditorButton({
  chatId,
  initialPrompt,
  accountDefaultPrompt,
  asMenuItem = false,
}: Props) {
  const router = useRouter()
  const titleId = useId()
  const descriptionId = useId()
  const [isOpen, setIsOpen] = useState(false)
  const [savedPrompt, setSavedPrompt] = useState(normalizeSystemPromptValue(initialPrompt))
  const [draft, setDraft] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const hasCustomPrompt = savedPrompt !== null
  const accountPrompt = normalizeSystemPromptValue(accountDefaultPrompt)
  const defaultPrompt = accountPrompt ?? BASE_GLOBAL_SYSTEM_PROMPT

  useEffect(() => {
    setSavedPrompt(normalizeSystemPromptValue(initialPrompt))
  }, [initialPrompt])

  const handleSave = async (systemPrompt: string | null) => {
    setIsSaving(true)
    try {
      const response = await fetch(`/api/chats/${chatId}/system-prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ systemPrompt }),
      })

      if (!response.ok) {
        throw await createApiError(response, 'Failed to update system prompt')
      }

      setSavedPrompt(systemPrompt)
      setIsOpen(false)
      router.refresh()
    } catch (error) {
      console.error('Failed to save system prompt', error)
      toast.error(error instanceof Error ? error.message : 'Failed to save system prompt.')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <>
      <Button
        onClick={() => {
          setDraft(savedPrompt)
          setIsOpen(true)
        }}
        variant={asMenuItem ? 'ghost' : hasCustomPrompt ? 'secondary' : 'ghost'}
        className={
          asMenuItem
            ? 'w-full justify-start px-4 text-left'
            : hasCustomPrompt
              ? 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-700 dark:bg-blue-900/30 dark:text-blue-200'
              : ''
        }
        title="Edit system prompt"
        role={asMenuItem ? 'menuitem' : undefined}
      >
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5M18.414 2.586a2 2 0 112.828 2.828L12 14l-4 1 1-4 9.414-9.414z"
          />
        </svg>
        <span>System Prompt</span>{' '}
        <span
          className={
            hasCustomPrompt
              ? 'rounded-full bg-blue-600 px-2 py-0.5 text-xs font-semibold text-white'
              : 'rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600 dark:bg-gray-700 dark:text-gray-200'
          }
        >
          {hasCustomPrompt ? 'Custom' : accountPrompt ? 'Account Default' : 'App Default'}
        </span>
      </Button>

      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <SurfaceCard
            padding="none"
            className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden shadow-xl"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
          >
            <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
              <div>
                <h3 id={titleId} className="text-lg font-semibold text-gray-900 dark:text-white">
                  Edit System Prompt
                </h3>
                <p id={descriptionId} className="text-sm text-gray-500 dark:text-gray-400">
                  Use a blank prompt to inherit the default from{' '}
                  <Link href="/dashboard/account#default-system-prompt" className="underline">
                    Account Settings
                  </Link>
                  .
                </p>
              </div>
              <Button
                onClick={() => setIsOpen(false)}
                disabled={isSaving}
                aria-label="Close system prompt editor"
                variant="ghost"
                size="icon"
                className="rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-4">
              <textarea
                aria-labelledby={titleId}
                aria-describedby={descriptionId}
                value={draft ?? defaultPrompt}
                onChange={(event) => setDraft(event.target.value)}
                disabled={isSaving}
                rows={16}
                className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 p-4 text-sm font-mono text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 p-6 border-t border-gray-200 dark:border-gray-700">
              <Button
                onClick={() => void handleSave(null)}
                disabled={isSaving || !hasCustomPrompt}
                variant="secondary"
                type="button"
              >
                Use Account Default
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  onClick={() => setIsOpen(false)}
                  disabled={isSaving}
                  variant="secondary"
                  type="button"
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => void handleSave(normalizeSystemPromptValue(draft))}
                  disabled={isSaving || draft === savedPrompt}
                  type="button"
                >
                  {isSaving ? 'Saving...' : 'Save'}
                </Button>
              </div>
            </div>
          </SurfaceCard>
        </div>
      )}
    </>
  )
}
