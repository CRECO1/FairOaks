-- Which of a contact's two numbers is the primary one ('cell' or 'work'). Empty = not chosen (cell first, as before).
-- The CRM shows the "Make primary" choice for numbers once this column exists.
alter table public.crm_clients add column if not exists primary_phone text
  check (primary_phone is null or primary_phone in ('cell', 'work'));
notify pgrst, 'reload schema';

-- Undo:  alter table public.crm_clients drop column primary_phone;
