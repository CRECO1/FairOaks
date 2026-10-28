-- Email page (2026-10-27): drafts that follow an agent across devices, and a real "tracked" flag on sent mail.

-- crm_deal_emails.tracking_id defaults to gen_random_uuid(), so Gmail-synced sends have one too and every
-- "opened %" counted mail that never carried a pixel. Only /api/gmail/send sets tracked = true from now on;
-- anything already opened obviously had one.
alter table public.crm_deal_emails add column if not exists tracked boolean not null default false;
update public.crm_deal_emails set tracked = true where opened_at is not null and not tracked;

-- One row per open composer (draft_key = the composer's key, e.g. deal:<id>:new). The browser's localStorage
-- copy stays the instant one; this is the copy the Drafts list reads and another device restores from.
create table if not exists public.crm_email_drafts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  draft_key   text not null,
  kind        text not null default 'dock',  -- deal | contact | contact-reply | dock: where Open takes you back to
  deal_id     uuid references public.crm_deals(id) on delete cascade,
  client_id   uuid references public.crm_clients(id) on delete cascade,
  thread_id   text,
  to_email    text,
  to_name     text,
  open_to     text,       -- dock only: the To/Subject the window was opened with (part of its key)
  open_subject text,
  subject     text,
  more_to     text,
  cc          text,
  bcc         text,
  body_html   text,
  preview     text,
  updated_at  timestamptz not null default now(),
  unique (user_id, draft_key)
);
alter table public.crm_email_drafts enable row level security;
drop policy if exists crm_email_drafts_own on public.crm_email_drafts;
create policy crm_email_drafts_own on public.crm_email_drafts for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, update, delete on public.crm_email_drafts to authenticated;
create index if not exists crm_email_drafts_user_idx on public.crm_email_drafts (user_id, updated_at desc);
