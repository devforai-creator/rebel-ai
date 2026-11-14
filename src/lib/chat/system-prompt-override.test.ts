import { describe, expect, it } from 'vitest'
import {
  normalizeSystemPromptOverride,
  normalizeSystemPromptValue,
  parseSystemPromptOverrideInput,
} from './system-prompt-override'

describe('system-prompt-override', () => {
  it('normalizes blank values to null', () => {
    expect(normalizeSystemPromptValue('   ')).toBeNull()
    expect(normalizeSystemPromptOverride('   ', 'default prompt')).toBeNull()
  })

  it('treats values equal to the default prompt as no override', () => {
    expect(normalizeSystemPromptOverride('  default prompt  ', 'default prompt')).toBeNull()
  })

  it('preserves trimmed custom overrides', () => {
    expect(normalizeSystemPromptOverride('  custom prompt  ', 'default prompt')).toBe(
      'custom prompt',
    )
  })

  it('parses supported raw inputs and rejects unsupported ones', () => {
    expect(parseSystemPromptOverrideInput('  custom prompt  ', 'default prompt')).toEqual({
      success: true,
      systemPrompt: 'custom prompt',
    })
    expect(parseSystemPromptOverrideInput(null, 'default prompt')).toEqual({
      success: true,
      systemPrompt: null,
    })
    expect(parseSystemPromptOverrideInput(123, 'default prompt')).toEqual({
      success: false,
    })
  })

  it('keeps an explicit override without a default to compare against', () => {
    expect(parseSystemPromptOverrideInput(' default prompt ')).toEqual({
      success: true,
      systemPrompt: 'default prompt',
    })
  })
})
