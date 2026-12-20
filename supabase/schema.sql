-- Execute no SQL Editor do SEU projeto Supabase. Não inclua e-mails, números ou UUIDs reais neste arquivo público.
-- Apenas dois usuários previamente convidados pelo administrador podem receber slots.
begin;
create table if not exists public.app_members (
  slot smallint primary key check (slot in (1,2)),
  user_id uuid not null unique references auth.users(id) on delete cascade
);
alter table public.app_members enable row level security;
revoke all on public.app_members from anon, authenticated;
grant select on public.app_members to authenticated;
drop policy if exists member_can_check_own_access on public.app_members;
create policy member_can_check_own_access on public.app_members for select to authenticated
using (user_id = (select auth.uid()) and (select auth.jwt()->>'aal') = 'aal2');

create table if not exists public.entries (
 id uuid primary key,
 name text not null check (length(name) between 1 and 100),
 type text not null check (type in ('income','expense')),
 cents bigint not null check (cents between 1 and 100000000000),
 date date not null,
 bank text,
 purchase_date date,
 created_at timestamptz not null default now(),
 status text not null check (status in ('pending','done')),
 person text not null check (person in ('Eu','Larissa','Compartilhado')),
 category text not null check (length(category) between 1 and 60)
);
alter table public.entries add column if not exists bank text;
alter table public.entries add column if not exists purchase_date date;
alter table public.entries add column if not exists created_at timestamptz not null default now();

-- Move metadata from older imported-card descriptions into dedicated fields.
with parsed as (
  select id,
         regexp_match(
           name,
           '^(C6 Bank|Itaú|Nubank|Caixa cartões) · ([0-9]{2}/[0-9]{2}/[0-9]{4}) · (.+)$'
         ) as parts
  from public.entries
  where type = 'expense' and bank is null and purchase_date is null
), components as (
  select id, parts,
         substring(parts[2], 1, 2)::integer as day,
         substring(parts[2], 4, 2)::integer as month,
         substring(parts[2], 7, 4)::integer as year
  from parsed
), valid_dates as (
  select id, parts,
         case
           when month between 1 and 12 and year between 1 and 9999
             and day between 1 and case month
               when 2 then case
                 when year % 400 = 0 or (year % 4 = 0 and year % 100 <> 0) then 29
                 else 28
               end
               when 4 then 30
               when 6 then 30
               when 9 then 30
               when 11 then 30
               else 31
             end
           then to_date(parts[2], 'DD/MM/YYYY')
         end as purchase_date
  from components
)
update public.entries as entry
set bank = valid_dates.parts[1],
    purchase_date = valid_dates.purchase_date,
    name = valid_dates.parts[3]
from valid_dates
where entry.id = valid_dates.id
  and valid_dates.purchase_date is not null
  and to_char(valid_dates.purchase_date, 'DD/MM/YYYY') = valid_dates.parts[2];

create index if not exists entries_date_idx on public.entries(date);

create table if not exists public.debts (
 id uuid primary key,
 creditor text not null check (length(creditor) between 1 and 100),
 original_cents bigint not null check (original_cents between 1 and 100000000000),
 person text not null check (person in ('Eu','Larissa','Compartilhado')),
 status text not null check (status in ('open','negotiated','paid')),
 notes text not null default '' check (length(notes)<=1000)
);
create table if not exists public.debt_offers (
 id uuid primary key,
 debt_id uuid not null references public.debts(id) on delete cascade,
 total_cents bigint not null check (total_cents between 1 and 100000000000),
 installments integer not null check (installments between 1 and 600),
 observed_on date not null,
 valid_until date,
 notes text not null default '' check (length(notes)<=1000),
 check (valid_until is null or valid_until >= observed_on)
);
-- AAL2 é verificado a cada operação, inclusive requisições diretas à API.
-- Nenhuma chave do navegador pode cadastrar membros ou contornar essas regras.
alter table public.entries enable row level security;
alter table public.debts enable row level security;
alter table public.debt_offers enable row level security;
revoke all on public.entries, public.debts, public.debt_offers from anon, authenticated;
grant select, insert, update, delete on public.entries, public.debts, public.debt_offers to authenticated;
drop policy if exists household_mfa_entries on public.entries;
drop policy if exists household_mfa_debts on public.debts;
drop policy if exists household_mfa_offers on public.debt_offers;
create policy household_mfa_entries on public.entries for all to authenticated
using ((select auth.jwt()->>'aal')='aal2' and exists (select 1 from public.app_members where user_id=(select auth.uid())))
with check ((select auth.jwt()->>'aal')='aal2' and exists (select 1 from public.app_members where user_id=(select auth.uid())));
create policy household_mfa_debts on public.debts for all to authenticated
using ((select auth.jwt()->>'aal')='aal2' and exists (select 1 from public.app_members where user_id=(select auth.uid())))
with check ((select auth.jwt()->>'aal')='aal2' and exists (select 1 from public.app_members where user_id=(select auth.uid())));
create policy household_mfa_offers on public.debt_offers for all to authenticated
using ((select auth.jwt()->>'aal')='aal2' and exists (select 1 from public.app_members where user_id=(select auth.uid())))
with check ((select auth.jwt()->>'aal')='aal2' and exists (select 1 from public.app_members where user_id=(select auth.uid())));
commit;
-- Depois de convidar os dois usuários, cadastre seus UUIDs PRIVADAMENTE no painel:
-- insert into public.app_members(slot,user_id) values (1,'UUID_DO_PRIMEIRO'),(2,'UUID_DA_LARISSA');
-- Não salve o comando preenchido no GitHub.
