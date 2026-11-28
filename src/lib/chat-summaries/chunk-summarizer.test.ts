import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { LLM_OUTPUT_LIMITS } from '@/lib/llm/output-limits'

import { CHUNK_SIZE, CHUNK_TRANSCRIPT_WARNING_CHAR_THRESHOLD, SUMMARY_LEVEL_CHUNK } from './config'
import type { PromptCacheDecision } from '@/lib/llm/prompt-cache'
import { createChatSummariesSupabaseMock, type SupabaseClientType } from '@/tests/mocks/supabase'

// Helper to cast mock model
const mockModel = {} as LanguageModel

const generateTextMock = vi.fn()
const resolvePromptCacheDecisionMock = vi.fn<(args: unknown) => PromptCacheDecision | null>(
  () => null,
)
const generateFactEmbeddingMock = vi.fn()

vi.mock('ai', () => {
  class APICallError extends Error {
    statusCode?: number
    responseBody?: string
    constructor(init?: { message?: string; statusCode?: number; responseBody?: string }) {
      super(init?.message || 'error')
      this.statusCode = init?.statusCode
      this.responseBody = init?.responseBody
    }
    static isInstance(err: unknown): err is APICallError {
      return err instanceof APICallError
    }
  }

  return {
    APICallError,
    generateText: (...args: unknown[]) => generateTextMock(...args),
  }
})

vi.mock('@/lib/llm/prompt-cache', () => ({
  resolvePromptCacheDecision: (...args: Parameters<typeof resolvePromptCacheDecisionMock>) =>
    resolvePromptCacheDecisionMock(...args),
}))

vi.mock('@/lib/embeddings', () => ({
  generateFactEmbedding: (...args: unknown[]) => generateFactEmbeddingMock(...args),
}))

describe('chunk-summarizer', () => {
  beforeEach(() => {
    vi.resetModules()
    generateTextMock.mockReset()
    resolvePromptCacheDecisionMock.mockClear()
    generateFactEmbeddingMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('generates summary and returns token count', async () => {
    generateTextMock.mockResolvedValue({
      text: '  summary text ',
      usage: { outputTokens: 12 },
      finishReason: 'stop',
    })
    const { generateSummaryWithFallback } = await import('./chunk-summarizer')

    const result = await generateSummaryWithFallback({
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      systemPrompt: 'SYS',
      prompt: 'PROMPT',
      maxTokens: 123,
      fallbackLabel: 'chunk',
      fallbackTextFactory: () => 'fallback',
      promptCache: { key: 'k', retention: '24h' },
    })

    expect(result).toEqual({
      summaryText: 'summary text',
      summaryStatus: 'ok',
      tokenCount: 12,
      finishReason: 'stop',
    })
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: 123 }))
    expect(generateTextMock.mock.calls[0][0]).not.toHaveProperty('temperature')
  })

  it('passes the GPT-5.6 model identity through to summary provider options', async () => {
    generateTextMock.mockResolvedValue({
      text: 'summary text',
      usage: { outputTokens: 12 },
      finishReason: 'stop',
    })
    const { generateSummaryWithFallback } = await import('./chunk-summarizer')

    await generateSummaryWithFallback({
      model: mockModel,
      provider: 'openai',
      modelName: 'gpt-5.6',
      systemPrompt: 'SYS',
      prompt: 'PROMPT',
      maxTokens: 123,
      fallbackLabel: 'chunk',
      fallbackTextFactory: () => 'fallback',
      promptCache: { key: 'summary:chat-1:1-10' },
    })

    expect(generateTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerOptions: {
          openai: {
            textVerbosity: 'high',
            promptCacheKey: 'summary:chat-1:1-10',
          },
        },
        maxOutputTokens: 123,
      }),
    )
  })

  it('falls back to local summary when LLM fails', async () => {
    generateTextMock.mockRejectedValue(new Error('LLM down'))
    const { generateSummaryWithFallback } = await import('./chunk-summarizer')

    const result = await generateSummaryWithFallback({
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      systemPrompt: 'SYS',
      prompt: 'PROMPT',
      maxTokens: 1,
      fallbackLabel: 'chunk',
      fallbackTextFactory: () => 'local-fallback',
      promptCache: null,
    })

    expect(result.summaryText).toBe('local-fallback')
    expect(result.summaryStatus).toBe('fallback')
    expect(result.finishReason).toBe('error')
  })

  it('falls back when generation ends with finishReason=length and empty text', async () => {
    generateTextMock.mockResolvedValue({
      text: '   ',
      usage: { outputTokens: 0 },
      finishReason: 'length',
    })
    const { generateSummaryWithFallback } = await import('./chunk-summarizer')

    const result = await generateSummaryWithFallback({
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      systemPrompt: 'SYS',
      prompt: 'PROMPT',
      maxTokens: 8,
      fallbackLabel: 'chunk',
      fallbackTextFactory: () => 'length-fallback',
      promptCache: null,
    })

    expect(result).toEqual({
      summaryText: 'length-fallback',
      summaryStatus: 'fallback',
      tokenCount: null,
      finishReason: 'error',
    })
  })

  it('falls back with APICallError parsing provider/safety details', async () => {
    const { APICallError } = await import('ai')
    generateTextMock.mockRejectedValue(
      new APICallError({
        message: 'provider failed',
        statusCode: 400,
        url: 'https://example.com/api',
        requestBodyValues: {},
        responseBody: JSON.stringify({
          error: { message: 'blocked by policy' },
          promptFeedback: {
            safetyRatings: [{ category: 'HARM_CATEGORY_HATE_SPEECH' }],
          },
        }),
      }),
    )
    const { generateSummaryWithFallback } = await import('./chunk-summarizer')

    const result = await generateSummaryWithFallback({
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      systemPrompt: 'SYS',
      prompt: 'PROMPT',
      maxTokens: 8,
      fallbackLabel: 'chunk',
      fallbackTextFactory: () => 'api-fallback',
      promptCache: null,
    })

    expect(result.summaryText).toBe('api-fallback')
    expect(result.summaryStatus).toBe('fallback')
    expect(result.finishReason).toBe('error')
  })

  it('falls back with APICallError when response body is unparseable', async () => {
    const { APICallError } = await import('ai')
    generateTextMock.mockRejectedValue(
      new APICallError({
        message: 'provider failed',
        statusCode: 500,
        url: 'https://example.com/api',
        requestBodyValues: {},
        responseBody: '{invalid-json',
      }),
    )
    const { generateSummaryWithFallback } = await import('./chunk-summarizer')

    const result = await generateSummaryWithFallback({
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      systemPrompt: 'SYS',
      prompt: 'PROMPT',
      maxTokens: 8,
      fallbackLabel: 'chunk',
      fallbackTextFactory: () => 'unparseable-fallback',
      promptCache: null,
    })

    expect(result.summaryText).toBe('unparseable-fallback')
    expect(result.summaryStatus).toBe('fallback')
    expect(result.finishReason).toBe('error')
  })

  it('creates chunk summary and inserts into chat_summaries', async () => {
    generateTextMock.mockResolvedValue({
      text: 'chunk summary',
      usage: { outputTokens: 5 },
      finishReason: 'stop',
    })
    const supabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: CHUNK_SIZE }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `message-${idx}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })
    const { createChunkSummary } = await import('./chunk-summarizer')

    await createChunkSummary({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'openai',
      modelName: 'gpt-4o',
      startSeq: 1,
      endSeq: CHUNK_SIZE,
      systemPrompt: 'SYS',
    })

    const chatSummaries = supabase.state.chatSummaries as Array<Record<string, unknown>>
    expect(chatSummaries).toHaveLength(1)
    expect(chatSummaries[0]).toMatchObject({
      chat_id: 'chat-1',
      level: SUMMARY_LEVEL_CHUNK,
      start_seq: 1,
      end_seq: CHUNK_SIZE,
      summary: 'chunk summary',
      summary_status: 'ok',
    })
    expect(generateTextMock.mock.calls[0][0]).not.toHaveProperty('temperature')
    expect(generateTextMock.mock.calls[0][0]).toHaveProperty(
      'maxOutputTokens',
      LLM_OUTPUT_LIMITS.utility,
    )
  })

  it('passes complete long source messages to chunk summarization', async () => {
    generateTextMock.mockResolvedValue({
      text: 'chunk summary',
      usage: { outputTokens: 5 },
      finishReason: 'stop',
    })
    const tailDecision = 'TAIL_DECISION_MUST_REACH_SUMMARY'
    const longAssistantMessage = `${'서사'.repeat(1400)}\n${tailDecision}`
    const supabase = createChatSummariesSupabaseMock()
    const { createChunkSummary } = await import('./chunk-summarizer')

    await createChunkSummary({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: 2,
      systemPrompt: 'SYS',
      expectedMessageCount: 2,
      transcriptMessages: [
        { role: 'user', content: 'continue' },
        { role: 'assistant', content: longAssistantMessage },
      ],
    })

    const prompt = generateTextMock.mock.calls[0][0].prompt as string
    expect(prompt).toContain(longAssistantMessage)
    expect(prompt).toContain(tailDecision)
  })

  it('warns without truncating unusually large chunk transcripts', async () => {
    generateTextMock.mockResolvedValue({
      text: 'chunk summary',
      usage: { outputTokens: 5 },
      finishReason: 'stop',
    })
    const tailDecision = 'OVERSIZED_TAIL_DECISION'
    const longAssistantMessage = `${'x'.repeat(CHUNK_TRANSCRIPT_WARNING_CHAR_THRESHOLD)}${tailDecision}`
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const supabase = createChatSummariesSupabaseMock()
    const { createChunkSummary } = await import('./chunk-summarizer')

    await createChunkSummary({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: 1,
      systemPrompt: 'SYS',
      expectedMessageCount: 1,
      transcriptMessages: [{ role: 'assistant', content: longAssistantMessage }],
    })

    const prompt = generateTextMock.mock.calls[0][0].prompt as string
    expect(prompt).toContain(tailDecision)
    expect(warnSpy).toHaveBeenCalledWith(
      '[Chat Memory] Chunk transcript exceeds warning threshold',
      expect.objectContaining({
        chatId: 'chat-1',
        startSeq: 1,
        endSeq: 1,
        purpose: 'summary',
        warningThresholdChars: CHUNK_TRANSCRIPT_WARNING_CHAR_THRESHOLD,
      }),
    )
  })

  it('marks persisted chunk summaries as fallback when local fallback content is used', async () => {
    generateTextMock.mockRejectedValue(new Error('LLM down'))
    const supabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: CHUNK_SIZE }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `message-${idx}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })
    const { createChunkSummary } = await import('./chunk-summarizer')

    await createChunkSummary({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: CHUNK_SIZE,
      systemPrompt: 'SYS',
    })

    const chatSummaries = supabase.state.chatSummaries as Array<Record<string, unknown>>
    expect(chatSummaries).toHaveLength(1)
    expect(chatSummaries[0]).toMatchObject({
      summary_status: 'fallback',
      token_count: null,
    })
  })

  it('updates an existing exact-range summary when persistence reports overlap', async () => {
    generateTextMock.mockResolvedValue({
      text: 'replacement summary',
      usage: { outputTokens: 9 },
      finishReason: 'stop',
    })

    const maybeSingleMock = vi.fn().mockResolvedValue({
      data: { id: 'summary-1' },
      error: null,
    })

    const updateBuilder = {
      eq: vi.fn(),
      select: vi.fn(() => ({
        maybeSingle: maybeSingleMock,
      })),
    }
    updateBuilder.eq.mockReturnValue(updateBuilder)

    let updatePayload: Record<string, unknown> | null = null
    const supabase = {
      from: (table: string) => {
        if (table !== 'chat_summaries') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          upsert: async () => ({
            error: {
              code: '23514',
              message: 'Overlapping chat summary range for this chat/level',
            },
          }),
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload
            return updateBuilder
          },
        }
      },
    }
    const { createChunkSummary } = await import('./chunk-summarizer')

    await expect(
      createChunkSummary({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'openai',
        modelName: 'gpt-4o',
        startSeq: 1,
        endSeq: 2,
        systemPrompt: 'SYS',
        expectedMessageCount: 2,
        transcriptMessages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi' },
        ],
      }),
    ).resolves.toBeUndefined()

    expect(updatePayload).toEqual({
      summary: 'replacement summary',
      summary_status: 'ok',
      token_count: 9,
    })
    expect(maybeSingleMock).toHaveBeenCalled()
  })

  it('rethrows overlapping-range errors when no exact-range summary exists to update', async () => {
    generateTextMock.mockResolvedValue({
      text: 'replacement summary',
      usage: { outputTokens: 3 },
      finishReason: 'stop',
    })

    const maybeSingleMock = vi.fn().mockResolvedValue({
      data: null,
      error: { code: 'PGRST116', message: 'No rows found' },
    })

    const updateBuilder = {
      eq: vi.fn(),
      select: vi.fn(() => ({
        maybeSingle: maybeSingleMock,
      })),
    }
    updateBuilder.eq.mockReturnValue(updateBuilder)

    const overlapError = {
      code: '23514',
      message: 'Overlapping chat summary range for this chat/level',
    }
    const supabase = {
      from: (table: string) => {
        if (table !== 'chat_summaries') {
          throw new Error(`Unexpected table: ${table}`)
        }

        return {
          upsert: async () => ({
            error: overlapError,
          }),
          update: () => updateBuilder,
        }
      },
    }
    const { createChunkSummary } = await import('./chunk-summarizer')

    await expect(
      createChunkSummary({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'openai',
        modelName: 'gpt-4o',
        startSeq: 1,
        endSeq: 2,
        systemPrompt: 'SYS',
        expectedMessageCount: 2,
        transcriptMessages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi' },
        ],
      }),
    ).rejects.toMatchObject(overlapError)
  })

  it('throws when chunk size is incomplete', async () => {
    const supabase = createChatSummariesSupabaseMock({
      messages: [{ role: 'user', content: 'only one', sequence: 1, chat_id: 'chat-1' }],
    })
    const { createChunkSummary } = await import('./chunk-summarizer')

    await expect(
      createChunkSummary({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        startSeq: 1,
        endSeq: CHUNK_SIZE,
        systemPrompt: 'SYS',
      }),
    ).rejects.toThrow('Expected 10 messages for chunk but received 1')
  })

  it('throws when chunk message query fails', async () => {
    const baseSupabase = createChatSummariesSupabaseMock({
      messages: [
        { role: 'user', content: 'hi', sequence: 1, chat_id: 'chat-1' },
        { role: 'assistant', content: 'response', sequence: 2, chat_id: 'chat-1' },
      ],
    })
    const failingSupabase = {
      from: baseSupabase.from,
      rpc: async () => ({
        data: null,
        error: { message: 'db unavailable' },
      }),
    }
    const { createChunkSummary } = await import('./chunk-summarizer')

    await expect(
      createChunkSummary({
        supabase: failingSupabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        startSeq: 1,
        endSeq: CHUNK_SIZE,
        systemPrompt: 'SYS',
      }),
    ).rejects.toThrow(
      'Failed to load chunk messages: Failed to load projected conversation range: db unavailable',
    )
  })

  it('creates fallback chunk summary when LLM call fails', async () => {
    generateTextMock.mockRejectedValue(new Error('upstream down'))
    const supabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: CHUNK_SIZE }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `message-${idx}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })
    const { createChunkSummary } = await import('./chunk-summarizer')

    await createChunkSummary({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: CHUNK_SIZE,
      systemPrompt: 'SYS',
    })

    const chatSummaries = supabase.state.chatSummaries as Array<Record<string, unknown>>
    expect(chatSummaries).toHaveLength(1)
    expect(String(chatSummaries[0].summary)).toContain('Summary failed')
  })

  it('creates facts when bullet points exist and skips on explicit no-facts', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.1, 0.2, 0.3])
    // First call: actual facts; Second call: no significant facts -> skip
    generateTextMock
      .mockResolvedValueOnce({
        text: '- Fact one\n- Fact two',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        text: 'No significant facts to record',
        finishReason: 'stop',
      })

    const supabase = createChatSummariesSupabaseMock({
      messages: [
        { role: 'user', content: 'hi', sequence: 1, chat_id: 'chat-1' },
        { role: 'assistant', content: 'response', sequence: 2, chat_id: 'chat-1' },
      ],
    })
    const { createChunkFacts } = await import('./chunk-summarizer')

    await createChunkFacts({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: 2,
      factPrompt: 'FACT',
    })

    const chatFacts = supabase.state.chatFacts as Array<Record<string, unknown>>
    expect(chatFacts).toHaveLength(1)
    expect(chatFacts[0]).toMatchObject({
      chat_id: 'chat-1',
      user_id: 'user-1',
      facts: '- Fact one\n- Fact two',
    })

    await createChunkFacts({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 3,
      endSeq: 4,
      factPrompt: 'FACT',
    })

    expect(chatFacts).toHaveLength(1) // unchanged
  })

  it('passes complete long source messages to fact extraction', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.1, 0.2, 0.3])
    generateTextMock.mockResolvedValue({
      text: '- Preserved fact',
      finishReason: 'stop',
    })
    const tailFact = 'TAIL_FACT_MUST_REACH_EXTRACTION'
    const longAssistantMessage = `${'서사'.repeat(1400)}\n${tailFact}`
    const supabase = createChatSummariesSupabaseMock()
    const { createChunkFacts } = await import('./chunk-summarizer')

    await createChunkFacts({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: 2,
      factPrompt: 'FACT',
      transcriptMessages: [
        { role: 'user', content: 'continue' },
        { role: 'assistant', content: longAssistantMessage },
      ],
    })

    const prompt = generateTextMock.mock.calls[0][0].prompt as string
    expect(prompt).toContain(longAssistantMessage)
    expect(prompt).toContain(tailFact)
  })

  it('passes the GPT-5.6 model identity through to facts provider options', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.1, 0.2, 0.3])
    generateTextMock.mockResolvedValue({
      text: '- Fact one',
      finishReason: 'stop',
    })
    resolvePromptCacheDecisionMock.mockReturnValueOnce({ key: 'facts:chat-1:1-2' })

    const supabase = createChatSummariesSupabaseMock({
      messages: [
        { role: 'user', content: 'hi', sequence: 1, chat_id: 'chat-1' },
        { role: 'assistant', content: 'response', sequence: 2, chat_id: 'chat-1' },
      ],
    })
    const { createChunkFacts } = await import('./chunk-summarizer')

    await createChunkFacts({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'openai',
      modelName: 'gpt-5.6',
      startSeq: 1,
      endSeq: 2,
      factPrompt: 'FACT',
    })

    expect(generateTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerOptions: {
          openai: {
            textVerbosity: 'high',
            promptCacheKey: 'facts:chat-1:1-2',
          },
        },
        maxOutputTokens: LLM_OUTPUT_LIMITS.utility,
      }),
    )
  })

  it('returns early when createChunkFacts cannot load messages', async () => {
    const failingSupabase = {
      from: (table: string) => {
        if (table === 'chat_facts') {
          return {
            insert: async () => ({ error: null }),
          }
        }
        throw new Error(`Unexpected table: ${table}`)
      },
      rpc: async () => ({
        data: null,
        error: { message: 'messages table error', code: 'XX001' },
      }),
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { createChunkFacts } = await import('./chunk-summarizer')

    await expect(
      createChunkFacts({
        supabase: failingSupabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        startSeq: 1,
        endSeq: 2,
        factPrompt: 'FACT',
      }),
    ).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith(
      '[Facts Extraction] Failed to load messages',
      expect.objectContaining({
        error: 'Failed to load projected conversation range: messages table error',
      }),
    )
  })

  it('skips createChunkFacts when response has no bullet points', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.2, 0.4, 0.6])
    generateTextMock.mockResolvedValue({
      text: 'This is plain prose without bullet markers.',
      finishReason: 'stop',
    })
    const supabase = createChatSummariesSupabaseMock({
      messages: [
        { role: 'user', content: 'hi', sequence: 1, chat_id: 'chat-1' },
        { role: 'assistant', content: 'response', sequence: 2, chat_id: 'chat-1' },
      ],
    })
    const { createChunkFacts } = await import('./chunk-summarizer')

    await createChunkFacts({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: 2,
      factPrompt: 'FACT',
    })

    const chatFacts = supabase.state.chatFacts as Array<Record<string, unknown>>
    expect(chatFacts).toHaveLength(0)
  })

  it('swallows createChunkFacts insert failures without throwing', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.1, 0.2, 0.3])
    generateTextMock.mockResolvedValue({
      text: '- fact one\n- fact two',
      finishReason: 'stop',
    })

    const baseSupabase = createChatSummariesSupabaseMock({
      messages: [
        { role: 'user', content: 'hi', sequence: 1, chat_id: 'chat-1' },
        { role: 'assistant', content: 'response', sequence: 2, chat_id: 'chat-1' },
      ],
    })
    const insertMock = vi.fn().mockResolvedValue({
      error: { message: 'insert failed' },
    })
    const supabase = {
      from: (table: string) => {
        if (table === 'chat_facts') {
          return { insert: insertMock }
        }
        return baseSupabase.from(table)
      },
      rpc: baseSupabase.rpc,
    }
    const { createChunkFacts } = await import('./chunk-summarizer')

    await expect(
      createChunkFacts({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        startSeq: 1,
        endSeq: 2,
        factPrompt: 'FACT',
      }),
    ).resolves.toBeUndefined()
    expect(insertMock).toHaveBeenCalledTimes(1)
  })

  it('processes chunk summaries skipping already processed boundaries', async () => {
    generateTextMock.mockResolvedValue({
      text: 'summary',
      usage: { outputTokens: 1 },
      finishReason: 'stop',
    })
    const supabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 30 }, (_, idx) => ({
        role: 'user',
        content: `m-${idx}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
      chatSummaries: [
        {
          start_seq: 1,
          end_seq: 10,
          chat_id: 'chat-1',
          level: SUMMARY_LEVEL_CHUNK,
          summary: 'old',
        },
      ],
    })
    const chunkModule = await import('./chunk-summarizer')

    await chunkModule.processChunkSummaries({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 30,
      previousEnd: 0,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
    })

    const allSummaries = supabase.state.chatSummaries as Array<Record<string, unknown>>
    const chunkSummaries = allSummaries.filter((row) => row.level === SUMMARY_LEVEL_CHUNK)
    expect(chunkSummaries).toHaveLength(2)
    expect(chunkSummaries.map((row) => row.start_seq)).toEqual(expect.arrayContaining([1, 11]))
  })

  it('returns early when processChunkSummaries has no boundaries to create', async () => {
    const supabase = createChatSummariesSupabaseMock({
      messages: [],
      chatSummaries: [],
    })
    const chunkModule = await import('./chunk-summarizer')

    await chunkModule.processChunkSummaries({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 9,
      previousEnd: 0,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
    })

    expect(generateTextMock).not.toHaveBeenCalled()
  })

  it('backfills missing facts for existing canonical chunks even when no new chunk boundaries exist', async () => {
    generateTextMock.mockResolvedValue({
      text: '- remembered fact',
      finishReason: 'stop',
    })
    generateFactEmbeddingMock.mockResolvedValue([0.2, 0.4, 0.6])
    const supabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 20 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `m-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
      chatSummaries: [
        {
          start_seq: 1,
          end_seq: 10,
          chat_id: 'chat-1',
          level: SUMMARY_LEVEL_CHUNK,
          summary: 'existing chunk',
        },
      ],
      chatFacts: [],
    })
    const chunkModule = await import('./chunk-summarizer')

    await chunkModule.processChunkSummaries({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 20,
      previousEnd: 10,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
    })

    const chatFacts = supabase.state.chatFacts as Array<Record<string, unknown>>
    expect(chatFacts).toHaveLength(1)
    expect(chatFacts[0]).toMatchObject({
      chat_id: 'chat-1',
      user_id: 'user-1',
      start_seq: 1,
      end_seq: 10,
      facts: '- remembered fact',
    })
  })

  it('skips fact extraction during chunk processing when fact generation is disabled', async () => {
    generateTextMock.mockResolvedValue({
      text: 'summary',
      usage: { outputTokens: 1 },
      finishReason: 'stop',
    })
    const supabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 20 }, (_, idx) => ({
        role: 'user',
        content: `m-${idx}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })
    const chunkModule = await import('./chunk-summarizer')

    await chunkModule.processChunkSummaries({
      supabase: supabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 20,
      previousEnd: 0,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
      enableFactGeneration: false,
    })

    expect(generateTextMock).toHaveBeenCalledTimes(1)
    const chatFacts = supabase.state.chatFacts as Array<Record<string, unknown>>
    expect(chatFacts).toHaveLength(0)
  })

  it('continues processChunkSummaries on duplicate-key style errors (code 23505)', async () => {
    generateTextMock.mockResolvedValue({
      text: 'summary',
      usage: { outputTokens: 1 },
      finishReason: 'stop',
    })
    let insertCallCount = 0
    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 30 }, (_, idx) => ({
        role: 'user',
        content: `m-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })
    const supabase = {
      from: (table: string) => {
        if (table === 'chat_summaries') {
          const baseTable = baseSupabase.from(table)
          return {
            select: baseTable.select,
            insert: async () => {
              insertCallCount += 1
              throw { code: '23505' }
            },
          }
        }
        return baseSupabase.from(table)
      },
      rpc: baseSupabase.rpc,
    }
    const chunkModule = await import('./chunk-summarizer')

    await expect(
      chunkModule.processChunkSummaries({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        totalMessages: 30,
        previousEnd: 0,
        chunkPrompt: 'SYS',
        factPrompt: 'FACT',
      }),
    ).resolves.toBeUndefined()

    expect(insertCallCount).toBeGreaterThan(1)
  })

  it('aborts processChunkSummaries on non-duplicate errors', async () => {
    generateTextMock.mockResolvedValue({
      text: 'summary',
      usage: { outputTokens: 1 },
      finishReason: 'stop',
    })
    let insertCallCount = 0
    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 30 }, (_, idx) => ({
        role: 'user',
        content: `m-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })
    const supabase = {
      from: (table: string) => {
        if (table === 'chat_summaries') {
          const baseTable = baseSupabase.from(table)
          return {
            select: baseTable.select,
            insert: async () => {
              insertCallCount += 1
              throw new Error('insert failed')
            },
          }
        }
        return baseSupabase.from(table)
      },
      rpc: baseSupabase.rpc,
    }
    const chunkModule = await import('./chunk-summarizer')

    await expect(
      chunkModule.processChunkSummaries({
        supabase: supabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        totalMessages: 30,
        previousEnd: 0,
        chunkPrompt: 'SYS',
        factPrompt: 'FACT',
      }),
    ).rejects.toThrow('insert failed')

    expect(insertCallCount).toBe(1)
  })

  it('groups contiguous chunk ranges into bounded batches without bridging gaps', async () => {
    const { groupContiguousChunkBatches } = await import('./chunk-summarizer')

    expect(
      groupContiguousChunkBatches(
        [
          { start: 51, end: 60 },
          { start: 11, end: 20 },
          { start: 21, end: 30 },
          { start: 31, end: 40 },
          { start: 61, end: 70 },
        ],
        2,
      ),
    ).toEqual([
      {
        start: 11,
        end: 30,
        ranges: [
          { start: 11, end: 20 },
          { start: 21, end: 30 },
        ],
      },
      {
        start: 31,
        end: 40,
        ranges: [{ start: 31, end: 40 }],
      },
      {
        start: 51,
        end: 70,
        ranges: [
          { start: 51, end: 60 },
          { start: 61, end: 70 },
        ],
      },
    ])
  })

  it('loads only the target chunk messages once and reuses them for summary and facts in long chats', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.1, 0.2, 0.3])
    generateTextMock
      .mockResolvedValueOnce({
        text: 'chunk 181-190 summary',
        usage: { outputTokens: 12 },
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        text: '- Key event in 181-190',
        finishReason: 'stop',
      })

    const existingSummaries = Array.from({ length: 18 }, (_, idx) => ({
      start_seq: idx * CHUNK_SIZE + 1,
      end_seq: (idx + 1) * CHUNK_SIZE,
      chat_id: 'chat-1',
      level: SUMMARY_LEVEL_CHUNK,
      summary: `existing-${idx + 1}`,
    }))
    const existingFacts = Array.from({ length: 18 }, (_, idx) => ({
      start_seq: idx * CHUNK_SIZE + 1,
      end_seq: (idx + 1) * CHUNK_SIZE,
      chat_id: 'chat-1',
      user_id: 'user-1',
      facts: `- existing fact ${idx + 1}`,
    }))
    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 200 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `msg-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
      chatSummaries: existingSummaries,
      chatFacts: existingFacts,
    })

    const rpcCalls: Array<{ name: string; params: unknown }> = []
    const instrumentedSupabase = {
      from: baseSupabase.from,
      rpc: async (name: string, params?: unknown) => {
        rpcCalls.push({ name, params })
        return baseSupabase.rpc(name, params)
      },
    }

    const { processChunkSummaries } = await import('./chunk-summarizer')
    await processChunkSummaries({
      supabase: instrumentedSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 200,
      previousEnd: 180,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
    })

    expect(rpcCalls).toEqual([
      {
        name: 'get_projected_conversation_range',
        params: {
          p_chat_id: 'chat-1',
          p_start_ordinal: 181,
          p_end_ordinal: 190,
        },
      },
    ])
    expect(generateTextMock).toHaveBeenCalledTimes(2)

    const summaryPrompt = generateTextMock.mock.calls[0][0].prompt as string
    const factPrompt = generateTextMock.mock.calls[1][0].prompt as string
    expect(summaryPrompt).toContain('USER: msg-181')
    expect(summaryPrompt).toContain('ASSISTANT: msg-190')
    expect(summaryPrompt).not.toContain('msg-180')
    expect(summaryPrompt).not.toContain('msg-191')
    expect(factPrompt).toContain('USER: msg-181')
    expect(factPrompt).toContain('ASSISTANT: msg-190')
    expect(factPrompt).not.toContain('msg-180')
  })

  it('batches contiguous backlogged chunks into a single bounded range query', async () => {
    generateTextMock.mockResolvedValue({
      text: 'batched chunk summary',
      usage: { outputTokens: 8 },
      finishReason: 'stop',
    })

    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 100 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `m-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })

    const rpcCalls: Array<{ name: string; params: unknown }> = []
    const instrumentedSupabase = {
      from: baseSupabase.from,
      rpc: async (name: string, params?: unknown) => {
        rpcCalls.push({ name, params })
        return baseSupabase.rpc(name, params)
      },
    }

    const { processChunkSummaries } = await import('./chunk-summarizer')
    await processChunkSummaries({
      supabase: instrumentedSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 100,
      previousEnd: 60,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
      enableFactGeneration: false,
    })

    expect(rpcCalls).toEqual([
      {
        name: 'get_projected_conversation_range',
        params: {
          p_chat_id: 'chat-1',
          p_start_ordinal: 61,
          p_end_ordinal: 90,
        },
      },
    ])
    expect(generateTextMock).toHaveBeenCalledTimes(3)
    expect(generateTextMock.mock.calls[0][0].prompt).toContain('USER: m-61')
    expect(generateTextMock.mock.calls[0][0].prompt).toContain('ASSISTANT: m-70')
    expect(generateTextMock.mock.calls[1][0].prompt).toContain('USER: m-71')
    expect(generateTextMock.mock.calls[1][0].prompt).toContain('ASSISTANT: m-80')
    expect(generateTextMock.mock.calls[2][0].prompt).toContain('USER: m-81')
    expect(generateTextMock.mock.calls[2][0].prompt).toContain('ASSISTANT: m-90')
  })

  it('loads only the missing chunk range when backfilling facts and regenerating chunks', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.2, 0.4, 0.6])
    generateTextMock
      .mockResolvedValueOnce({
        text: '- Backfilled fact for 21-30',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        text: 'Regenerated summary for 41-50',
        usage: { outputTokens: 10 },
        finishReason: 'stop',
      })

    const chunkSummaries = Array.from({ length: 9 }, (_, idx) => ({
      start_seq: idx * CHUNK_SIZE + 1,
      end_seq: (idx + 1) * CHUNK_SIZE,
      chat_id: 'chat-1',
      level: SUMMARY_LEVEL_CHUNK,
      summary: `chunk-${idx + 1}`,
    }))
    const existingFacts = chunkSummaries
      .filter((row) => row.start_seq !== 21)
      .map((row) => ({
        start_seq: row.start_seq,
        end_seq: row.end_seq,
        chat_id: 'chat-1',
        user_id: 'user-1',
        facts: `- existing ${row.start_seq}-${row.end_seq}`,
      }))

    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 100 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `item-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
      chatSummaries: chunkSummaries,
      chatFacts: existingFacts,
    })

    const rpcCalls: Array<{ name: string; params: unknown }> = []
    const instrumentedSupabase = {
      from: baseSupabase.from,
      rpc: async (name: string, params?: unknown) => {
        rpcCalls.push({ name, params })
        return baseSupabase.rpc(name, params)
      },
    }

    const { processChunkSummaries, createChunkSummary } = await import('./chunk-summarizer')

    await processChunkSummaries({
      supabase: instrumentedSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 100,
      previousEnd: 90,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
    })

    await createChunkSummary({
      supabase: instrumentedSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 41,
      endSeq: 50,
      systemPrompt: 'SYS',
    })

    expect(rpcCalls).toEqual([
      {
        name: 'get_projected_conversation_range',
        params: {
          p_chat_id: 'chat-1',
          p_start_ordinal: 21,
          p_end_ordinal: 30,
        },
      },
      {
        name: 'get_projected_conversation_range',
        params: {
          p_chat_id: 'chat-1',
          p_start_ordinal: 41,
          p_end_ordinal: 50,
        },
      },
    ])
    expect(generateTextMock.mock.calls[0][0].prompt).toContain('USER: item-21')
    expect(generateTextMock.mock.calls[0][0].prompt).toContain('ASSISTANT: item-30')
    expect(generateTextMock.mock.calls[1][0].prompt).toContain('USER: item-41')
    expect(generateTextMock.mock.calls[1][0].prompt).toContain('ASSISTANT: item-50')
  })

  it('keeps chunk 11-20 aligned with the full projection when an earlier turn has a dangling pointer', async () => {
    generateTextMock.mockResolvedValue({
      text: 'aligned chunk 11-20 summary',
      usage: { outputTokens: 8 },
      finishReason: 'stop',
    })

    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 25 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `m-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
      chatSummaries: [
        {
          start_seq: 1,
          end_seq: 10,
          chat_id: 'chat-1',
          level: SUMMARY_LEVEL_CHUNK,
          summary: 'existing 1-10',
        },
      ],
    })

    // Simulate a dangling pointer in an earlier turn (before chunk 11-20):
    // m-3 is missing from messages while its turn still points at its ID.
    const messageRows = baseSupabase.state.messages as Array<Record<string, unknown>>
    messageRows.splice(2, 1)

    const { loadProjectedConversationMessages } = await import('@/lib/chat/turns')
    const fullSlice = (
      await loadProjectedConversationMessages({
        supabase: baseSupabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
      })
    ).slice(10, 20)

    const { processChunkSummaries } = await import('./chunk-summarizer')
    await processChunkSummaries({
      supabase: baseSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 30,
      previousEnd: 10,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
      enableFactGeneration: false,
    })

    expect(generateTextMock).toHaveBeenCalledTimes(1)
    const prompt = generateTextMock.mock.calls[0][0].prompt as string
    const expectedTranscript = fullSlice
      .map((message) => `${message.role.toUpperCase()}: ${message.content}`)
      .join('\n')
    expect(prompt).toContain(expectedTranscript)
    expect(prompt).toContain('m-12')
    expect(prompt).toContain('m-21')
    expect(prompt).not.toContain('m-11')
  })

  it('skips persisting partial facts for incomplete chunk ranges so backfill can retry once complete', async () => {
    generateFactEmbeddingMock.mockResolvedValue([0.1, 0.2, 0.3])
    generateTextMock.mockResolvedValue({
      text: '- Complete 1-10 fact',
      finishReason: 'stop',
    })

    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 9 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `partial-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
      chatSummaries: [
        {
          start_seq: 1,
          end_seq: 10,
          chat_id: 'chat-1',
          level: SUMMARY_LEVEL_CHUNK,
          summary: 'chunk 1-10',
        },
      ],
      chatFacts: [],
    })

    const { createChunkFacts, processChunkSummaries } = await import('./chunk-summarizer')

    // Only 9 messages exist for 1-10: must NOT persist partial facts.
    await createChunkFacts({
      supabase: baseSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      startSeq: 1,
      endSeq: CHUNK_SIZE,
      factPrompt: 'FACT',
    })

    const chatFacts = baseSupabase.state.chatFacts as Array<Record<string, unknown>>
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(chatFacts).toHaveLength(0)

    // Once the 10th message is persisted, backfill retries 1-10 and persists facts.
    const messageRows = baseSupabase.state.messages as Array<Record<string, unknown>>
    const turnRows = baseSupabase.state.chatTurns as Array<Record<string, unknown>>
    messageRows.push({
      id: 'msg-10',
      role: 'assistant',
      content: 'partial-10',
      sequence: 10,
      chat_id: 'chat-1',
      turn_id: turnRows[turnRows.length - 1].id,
      variant_index: 1,
      message_status: 'completed',
    })
    turnRows[turnRows.length - 1].active_assistant_message_id = 'msg-10'

    await processChunkSummaries({
      supabase: baseSupabase as unknown as SupabaseClientType,
      chatId: 'chat-1',
      userId: 'user-1',
      model: mockModel,
      provider: 'google',
      modelName: 'gemini',
      totalMessages: 20,
      previousEnd: 10,
      chunkPrompt: 'SYS',
      factPrompt: 'FACT',
    })

    expect(generateTextMock).toHaveBeenCalledTimes(1)
    expect(chatFacts).toHaveLength(1)
    expect(chatFacts[0]).toMatchObject({
      start_seq: 1,
      end_seq: 10,
      facts: '- Complete 1-10 fact',
    })
  })

  it('does not shift subsequent chunks when a multi-chunk batch returns fewer rows than expected', async () => {
    generateTextMock.mockResolvedValue({
      text: 'summary',
      usage: { outputTokens: 5 },
      finishReason: 'stop',
    })

    const baseSupabase = createChatSummariesSupabaseMock({
      messages: Array.from({ length: 19 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `m-${idx + 1}`,
        sequence: idx + 1,
        chat_id: 'chat-1',
      })),
    })

    const { processChunkSummaries } = await import('./chunk-summarizer')

    // Asking for 1-10 and 11-20 when only 19 messages exist:
    // chunk 1-10 succeeds cleanly with its exact 10 messages, and chunk 11-20 fails cleanly with 9.
    await expect(
      processChunkSummaries({
        supabase: baseSupabase as unknown as SupabaseClientType,
        chatId: 'chat-1',
        userId: 'user-1',
        model: mockModel,
        provider: 'google',
        modelName: 'gemini',
        totalMessages: 30,
        previousEnd: 0,
        chunkPrompt: 'SYS',
        factPrompt: 'FACT',
        enableFactGeneration: false,
      }),
    ).rejects.toThrow('Expected 10 messages for chunk but received 9')

    expect(generateTextMock).toHaveBeenCalledTimes(1)
    expect(generateTextMock.mock.calls[0][0].prompt).toContain('USER: m-1')
    expect(generateTextMock.mock.calls[0][0].prompt).toContain('ASSISTANT: m-10')
  })
})
