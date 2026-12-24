import { describe, expect, it } from 'vitest'
import { getDefaultModelForProvider, listUiModelIdsByProvider } from '@/lib/models'
import {
  buildLlmModelOptions,
  isSameLlmModelSelection,
  parseLlmModelSelection,
  resolveLlmModelSelection,
  serializeLlmModelSelection,
  type LlmCredentialOption,
} from './model-selection'

const openaiCredential = {
  id: 'openai-key',
  provider: 'openai',
  model_preference: null,
} satisfies LlmCredentialOption

describe('LLM model selection', () => {
  it.each([
    ['claude-opus-5-6', 'Claude Opus 5.6', 'claude-opus-5-5'],
    ['claude-sonnet-5-6', 'Claude Sonnet 5.6', 'claude-sonnet-5-5'],
  ])('offers %s while preserving the saved 5.5 preference', (modelName, displayName, previous) => {
    const credential: LlmCredentialOption = {
      id: 'anthropic-key',
      provider: 'anthropic',
      model_preference: previous,
    }
    const input = { credentials: [credential], apiKeyId: credential.id }

    expect(buildLlmModelOptions(input.credentials)).toContainEqual(
      expect.objectContaining({ modelName, displayName }),
    )
    expect(resolveLlmModelSelection({ ...input, modelName })?.modelName).toBe(modelName)
    expect(resolveLlmModelSelection(input)?.modelName).toBe(previous)
  })

  it.each([
    ['gemini-4-carbon', 'Gemini 4 Carbon'],
    ['gemini-4-argon', 'Gemini 4 Argon'],
    ['gemini-4-neon', 'Gemini 4 Neon'],
    ['gemini-helium', 'Gemini Helium'],
  ])('offers and preserves %s with an existing Google credential', (modelName, displayName) => {
    const credential: LlmCredentialOption = {
      id: 'google-key',
      provider: 'google',
      model_preference: 'gemini-2.5-flash',
    }
    const selection = { apiKeyId: credential.id, modelName }

    expect(buildLlmModelOptions([credential])).toContainEqual(
      expect.objectContaining({
        credential,
        modelName: selection.modelName,
        displayName,
        value: serializeLlmModelSelection(selection),
      }),
    )
    expect(resolveLlmModelSelection({ credentials: [credential], ...selection })).toEqual(selection)
  })

  it('expands one provider credential into every UI model for that provider', () => {
    const options = buildLlmModelOptions([openaiCredential])

    expect(options.map((option) => option.modelName)).toEqual(listUiModelIdsByProvider('openai'))
    expect(new Set(options.map((option) => option.credential.id))).toEqual(new Set(['openai-key']))
  })

  it('uses an explicit model when it belongs to the credential provider', () => {
    const modelName = listUiModelIdsByProvider('openai')[1]

    expect(
      resolveLlmModelSelection({
        credentials: [openaiCredential],
        apiKeyId: openaiCredential.id,
        modelName,
      }),
    ).toEqual({
      apiKeyId: openaiCredential.id,
      modelName,
    })
  })

  it('falls back from an unavailable model to the credential preference', () => {
    const modelPreference = listUiModelIdsByProvider('openai')[1]
    const credential = {
      ...openaiCredential,
      model_preference: modelPreference,
    }

    expect(
      resolveLlmModelSelection({
        credentials: [credential],
        apiKeyId: credential.id,
        modelName: 'anthropic-only-model',
      }),
    ).toEqual({
      apiKeyId: credential.id,
      modelName: modelPreference,
    })
  })

  it('uses the provider default when no explicit or legacy preference exists', () => {
    expect(
      resolveLlmModelSelection({
        credentials: [openaiCredential],
        apiKeyId: openaiCredential.id,
      }),
    ).toEqual({
      apiKeyId: openaiCredential.id,
      modelName: getDefaultModelForProvider('openai'),
    })
  })

  it('round-trips a selection value and compares the complete pair', () => {
    const selection = {
      apiKeyId: 'key-1',
      modelName: 'provider/model:version',
    }

    expect(parseLlmModelSelection(serializeLlmModelSelection(selection))).toEqual(selection)
    expect(isSameLlmModelSelection(selection, { ...selection })).toBe(true)
    expect(
      isSameLlmModelSelection(selection, {
        ...selection,
        modelName: 'another-model',
      }),
    ).toBe(false)
  })
})
