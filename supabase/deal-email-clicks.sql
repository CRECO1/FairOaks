-- Click tracking for email sent from the CRM (2026-10-28, ported from the High Ground CRM).
-- /api/track/click logs every click in `clicks` (scanner clicks too, with human=false) and counts only
-- people in click_count / *_clicked_at. Apply BEFORE deploying the code that reads these columns.
alter table public.crm_deal_emails add column if not exists click_count integer not null default 0;
alter table public.crm_deal_emails add column if not exists first_clicked_at timestamptz;
alter table public.crm_deal_emails add column if not exists last_clicked_at timestamptz;
alter table public.crm_deal_emails add column if not exists clicks jsonb not null default '[]'::jsonb;
