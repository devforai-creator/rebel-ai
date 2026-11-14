ALTER TABLE public.profiles
  ADD COLUMN default_system_prompt text;

COMMENT ON COLUMN public.profiles.default_system_prompt IS
  'Default system prompt for this account''s chats. NULL uses the application default.';
