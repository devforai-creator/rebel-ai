// @vitest-environment jsdom

import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import SystemPromptEditorButton from './SystemPromptEditorButton'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('clears the chat override and opens the account prompt on the next edit', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true })
  vi.stubGlobal('fetch', fetchMock)
  render(
    <SystemPromptEditorButton
      chatId="chat-1"
      initialPrompt="Chat prompt"
      accountDefaultPrompt="Account prompt"
    />,
  )

  fireEvent.click(screen.getByRole('button', { name: 'System Prompt Custom' }))
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Chat prompt')
  fireEvent.click(screen.getByRole('button', { name: 'Use Account Default' }))

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(fetchMock).toHaveBeenLastCalledWith(
    '/api/chats/chat-1/system-prompt',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ systemPrompt: null }) }),
  )
  fireEvent.click(screen.getByRole('button', { name: 'System Prompt Account Default' }))
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Account prompt')
})
