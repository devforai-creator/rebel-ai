import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { CHUNK_SIZE, SUMMARY_LEVEL_CHUNK } from './config'
import { createChatSummariesSupabaseMock, type SupabaseClientType } from '@/tests/mocks/supabase'

const mockModel = {} as LanguageModel
const generateTextMock = vi.fn()
const generateFactEmbeddingMock = vi.fn()

vi.mock('ai', () => {
  class APICallError extends Error {
    statusCode?: number
    responseBody?: string
    static isInstance(err: unknown): err is APICallError {
      return err instanceof APICallError
    }
  }

  return {
    APICallError,
    generateText: (...args: unknown[]) => generateTextMock(...args),
  }
})

vi.mock('@/lib/embeddings', () => ({
  generateFactEmbedding: (...args: unknown[]) => generateFactEmbeddingMock(...args),
}))

function buildMessages(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `msg-${idx + 1}`,
    sequence: idx + 1,
    chat_id: 'chat-1',
  }))
}

describe('regeneration fact preservation integration', () => {
  beforeEach(() => {
    vi.resetModules()
    generateTextMock.mockReset()
    generateFactEmbeddingMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('preserves existing facts and rejects when the model times out during fact-only regeneration', async () => {
    generateTextMock.mockRejectedValue(new Error('LLM request timed out'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- original preserved fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
        },
      }),
    ).rejects.toThrow('LLM request timed out')

    expect(errorSpy).toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- original preserved fact',
      }),
    ])
  })

  it('preserves existing facts and rejects when source messages are incomplete during fact-only regeneration', async () => {
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(4),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: 5,
          facts: '- existing imported fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          factRanges: [{ startSeq: 1, endSeq: 5 }],
        },
      }),
    ).rejects.toThrow('Expected 5 messages for fact extraction (1-5) but received 4')

    expect(generateTextMock).not.toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: 5,
        facts: '- existing imported fact',
      }),
    ])
  })

  it('replaces existing facts in place after new facts are extracted, and deletes them only on an explicit no-facts response', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.9, 0.8])
    generateTextMock
      .mockResolvedValueOnce({
        text: '- updated fact after regeneration',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        text: 'No significant facts to record',
        finishReason: 'stop',
      })

    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- stale fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await processRegenerationRequests({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      chunkPrompt: 'CHUNK',
      metaPrompt: 'META',
      factPrompt: 'FACT',
      regenerate: {
        factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
      },
    })

    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- updated fact after regeneration',
        embedding: [0.9, 0.8],
      }),
    ])

    await processRegenerationRequests({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      chunkPrompt: 'CHUNK',
      metaPrompt: 'META',
      factPrompt: 'FACT',
      regenerate: {
        factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
      },
    })

    expect(supabase.state.chatFacts).toEqual([])
  })

  it('preserves existing facts and rejects when fact extraction times out during chunk regeneration', async () => {
    generateTextMock
      .mockResolvedValueOnce({
        text: 'regenerated chunk summary',
        usage: { outputTokens: 15 },
        finishReason: 'stop',
      })
      .mockRejectedValueOnce(new Error('fact model timed out'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatSummaries: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          level: SUMMARY_LEVEL_CHUNK,
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          summary: 'old summary',
        },
      ],
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- preserved chunk fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          chunkRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
        },
      }),
    ).rejects.toThrow('fact model timed out')

    expect(errorSpy).toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- preserved chunk fact',
      }),
    ])
  })

  it('updates both chunk summary and existing facts in place when chunk regeneration succeeds', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.5, 0.6])
    generateTextMock
      .mockResolvedValueOnce({
        text: 'regenerated chunk summary',
        usage: { outputTokens: 15 },
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        text: '- newly extracted chunk fact',
        finishReason: 'stop',
      })

    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatSummaries: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          level: SUMMARY_LEVEL_CHUNK,
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          summary: 'old summary',
        },
      ],
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- old chunk fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await processRegenerationRequests({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      chunkPrompt: 'CHUNK',
      metaPrompt: 'META',
      factPrompt: 'FACT',
      regenerate: {
        chunkRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
      },
    })

    expect(supabase.state.chatSummaries).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        level: SUMMARY_LEVEL_CHUNK,
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        summary: 'regenerated chunk summary',
      }),
    ])
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- newly extracted chunk fact',
        embedding: [0.5, 0.6],
      }),
    ])
  })

  it('preserves existing facts and rejects when the model stops with content-filter', async () => {
    generateTextMock.mockResolvedValue({
      text: '',
      finishReason: 'content-filter',
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- preserved before filter',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
        },
      }),
    ).rejects.toThrow('Fact extraction stopped abnormally (finishReason: content-filter)')

    expect(errorSpy).toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- preserved before filter',
        embedding: [0.1, 0.2],
      }),
    ])
  })

  it('preserves existing facts and rejects when model output contains prose without bullet points', async () => {
    generateTextMock.mockResolvedValue({
      text: 'The user likes spicy ramen and met the character in Seoul.',
      finishReason: 'stop',
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- preserved before malformed output',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
        },
      }),
    ).rejects.toThrow('Fact extraction output did not contain any bullet points')

    expect(errorSpy).toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- preserved before malformed output',
        embedding: [0.1, 0.2],
      }),
    ])
  })

  it('preserves existing facts and vector when embedding generation fails during regeneration', async () => {
    generateTextMock.mockResolvedValue({
      text: '- new fact that needs an embedding',
      finishReason: 'stop',
    })
    generateFactEmbeddingMock.mockRejectedValue(new Error('Voyage API 503'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- original fact with vector',
          embedding: [0.3, 0.4],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
        },
      }),
    ).rejects.toThrow('Voyage API 503')

    expect(generateFactEmbeddingMock).toHaveBeenCalledWith(
      '- new fact that needs an embedding',
      'user-1',
      supabase,
      { throwOnError: true },
    )
    expect(errorSpy).toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- original fact with vector',
        embedding: [0.3, 0.4],
      }),
    ])
  })

  it('saves valid bullet facts that quote the no-significant-facts phrase instead of deleting existing facts', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.7, 0.8])
    generateTextMock.mockResolvedValue({
      text: '- Character joked that there were no significant facts to record that evening',
      finishReason: 'stop',
    })
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- old fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await processRegenerationRequests({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      chunkPrompt: 'CHUNK',
      metaPrompt: 'META',
      factPrompt: 'FACT',
      regenerate: {
        factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
      },
    })

    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- Character joked that there were no significant facts to record that evening',
        embedding: [0.7, 0.8],
      }),
    ])
  })

  it('preserves existing facts and rejects when model output hits the token limit even if partial bullets exist', async () => {
    generateTextMock.mockResolvedValue({
      text: '- Partial bullet before truncation\n- Cut off mid',
      finishReason: 'length',
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const supabase = createChatSummariesSupabaseMock({
      messages: buildMessages(CHUNK_SIZE),
      chatFacts: [
        {
          chat_id: 'chat-1',
          user_id: 'user-1',
          start_seq: 1,
          end_seq: CHUNK_SIZE,
          facts: '- complete original fact',
          embedding: [0.1, 0.2],
        },
      ],
    })
    const { processRegenerationRequests } = await import('./regeneration')

    await expect(
      processRegenerationRequests({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        chunkPrompt: 'CHUNK',
        metaPrompt: 'META',
        factPrompt: 'FACT',
        regenerate: {
          factRanges: [{ startSeq: 1, endSeq: CHUNK_SIZE }],
        },
      }),
    ).rejects.toThrow('Fact extraction stopped abnormally (finishReason: length)')

    expect(errorSpy).toHaveBeenCalled()
    expect(supabase.state.chatFacts).toEqual([
      expect.objectContaining({
        chat_id: 'chat-1',
        start_seq: 1,
        end_seq: CHUNK_SIZE,
        facts: '- complete original fact',
        embedding: [0.1, 0.2],
      }),
    ])
  })
})
