-- BRO-10189: a diary entry on a copy of a show we have a page for moves to that page.
-- Only show_id changes. Every move is written down in the same transaction, so a crash can
-- never leave a move without its record or a record without its move.
--
-- Used by scripts/refile-diary-entries.js (nightly, service key only).
-- Rollback: select public.undo_diary_refiles('<batch>'), then drop the three objects.

BEGIN;

CREATE TABLE IF NOT EXISTS public.diary_refiles (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch TEXT NOT NULL,
  source_table TEXT NOT NULL CHECK (source_table IN ('reviews', 'watchlist', 'list_items')),
  row_id UUID NOT NULL,
  from_show_id TEXT NOT NULL,
  to_show_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  moved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS diary_refiles_row ON public.diary_refiles (source_table, row_id);
ALTER TABLE public.diary_refiles ENABLE ROW LEVEL SECURITY; -- no policies: service key only
REVOKE ALL ON public.diary_refiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.diary_refiles TO service_role;

-- One entry. Returns 'moved', 'has-page-already', 'moved-before' or 'gone'.
CREATE OR REPLACE FUNCTION public.refile_diary_entry(
  p_batch TEXT, p_table TEXT, p_row UUID, p_from TEXT, p_to TEXT, p_reason TEXT, p_seen DATE DEFAULT NULL
) RETURNS TEXT LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  n INTEGER := 0;
BEGIN
  -- Once only: a reader who changed it back is right, and an undo must outlast the next nightly run.
  IF EXISTS (SELECT 1 FROM public.diary_refiles d
             WHERE d.source_table = p_table AND d.row_id = p_row AND d.from_show_id = p_from) THEN
    RETURN 'moved-before';
  END IF;

  IF p_table = 'reviews' THEN
    IF EXISTS (SELECT 1 FROM public.reviews a JOIN public.reviews b
                 ON b.user_id = a.user_id AND b.show_id = p_to AND b.date_seen IS NOT DISTINCT FROM a.date_seen
               WHERE a.id = p_row AND a.show_id = p_from) THEN
      RETURN 'has-page-already';
    END IF;
    -- p_seen: the date the page was chosen by. If the reader changed it since, choose again tomorrow.
    UPDATE public.reviews SET show_id = p_to WHERE id = p_row AND show_id = p_from AND date_seen IS NOT DISTINCT FROM p_seen;
  ELSIF p_table = 'watchlist' THEN
    IF EXISTS (SELECT 1 FROM public.watchlist a JOIN public.watchlist b ON b.user_id = a.user_id AND b.show_id = p_to
               WHERE a.id = p_row AND a.show_id = p_from) THEN
      RETURN 'has-page-already';
    END IF;
    UPDATE public.watchlist SET show_id = p_to WHERE id = p_row AND show_id = p_from;
  ELSIF p_table = 'list_items' THEN
    IF EXISTS (SELECT 1 FROM public.list_items a JOIN public.list_items b ON b.list_id = a.list_id AND b.show_id = p_to
               WHERE a.id = p_row AND a.show_id = p_from) THEN
      RETURN 'has-page-already';
    END IF;
    UPDATE public.list_items SET show_id = p_to WHERE id = p_row AND show_id = p_from;
  ELSE
    RAISE EXCEPTION 'refile_diary_entry: unknown table %', p_table;
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RETURN 'gone'; END IF;

  INSERT INTO public.diary_refiles (batch, source_table, row_id, from_show_id, to_show_id, reason)
  VALUES (p_batch, p_table, p_row, p_from, p_to, p_reason);
  RETURN 'moved';
EXCEPTION WHEN unique_violation THEN
  RETURN 'has-page-already'; -- the reader added the page between the check and the move
END $$;

-- Put a batch back, except entries the reader has changed since. Returns how many went back.
CREATE OR REPLACE FUNCTION public.undo_diary_refiles(p_batch TEXT) RETURNS INTEGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  d RECORD;
  n INTEGER;
  total INTEGER := 0;
BEGIN
  FOR d IN SELECT * FROM public.diary_refiles WHERE batch = p_batch AND undone_at IS NULL LOOP
    BEGIN
      EXECUTE format('UPDATE public.%I SET show_id = $1 WHERE id = $2 AND show_id = $3', d.source_table)
        USING d.from_show_id, d.row_id, d.to_show_id;
      GET DIAGNOSTICS n = ROW_COUNT;
    EXCEPTION WHEN unique_violation THEN
      n := 0; -- the reader has added the old one again: leave this entry, carry on
    END;
    IF n > 0 THEN
      UPDATE public.diary_refiles SET undone_at = now() WHERE id = d.id;
      total := total + 1;
    END IF;
  END LOOP;
  RETURN total;
END $$;

REVOKE ALL ON FUNCTION public.refile_diary_entry(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.undo_diary_refiles(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refile_diary_entry(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, DATE) TO service_role;
GRANT EXECUTE ON FUNCTION public.undo_diary_refiles(TEXT) TO service_role;

COMMIT;
