-- list_items as 20261229_diary_refiles.sql meets it in production (the stub has reviews and watchlist).
CREATE TABLE IF NOT EXISTS public.list_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), list_id UUID NOT NULL, show_id TEXT NOT NULL, UNIQUE (list_id, show_id));
GRANT ALL ON public.reviews, public.watchlist, public.list_items TO service_role; -- as Supabase grants it
