// Database connection and schema.
// Uses postgres.js with the DATABASE_URL that Vercel's Neon (Postgres) integration sets.
// The schema below is created automatically the first time the app talks to an empty database.
import postgres from 'postgres';
import { HttpError } from './http.js';

let client = null;

export function db() {
  if (client) return client;
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new HttpError(503, 'The database is not set up yet. See SETUP.md.');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  client = postgres(url, {
    max: 3,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,                       // works with Neon's and Supabase's connection poolers
    ssl: local ? false : 'require',
    onnotice: () => {},
    types: {
      // NUMERIC comes back as a JS number. Money in this game never needs more than 15 significant digits.
      numeric: { to: 1700, from: [1700], serialize: x => String(x), parse: x => Number(x) },
      bigint: { to: 20, from: [20], serialize: x => String(x), parse: x => Number(x) },
      // DATE stays a 'YYYY-MM-DD' string (market dates in New York), never shifted by time zones.
      date: { to: 1082, from: [1082], serialize: x => x, parse: x => x }
    }
  });
  return client;
}

let ready = null;
export function ensureSchema() {
  if (!ready) {
    ready = db().unsafe(SCHEMA).then(() => true);
    ready.catch(() => { ready = null; });
  }
  return ready;
}

// Get a ready database. Every request goes through here.
export async function sqlReady() {
  await ensureSchema();
  return db();
}

export const SCHEMA = `
create table if not exists schools (
  id serial primary key,
  name text unique not null
);
create table if not exists teachers (
  id serial primary key,
  school_id int not null references schools(id),
  name text not null,
  pw_hash text,
  active boolean not null default true,
  unique (school_id, name)
);
create table if not exists sections (
  id serial primary key,
  teacher_id int not null references teachers(id),
  period text not null,
  unique (teacher_id, period)
);
-- Students are stored by first name and last initial only (no full last names, no emails, no IDs).
alter table sections add column if not exists active boolean not null default true;
alter table teachers add column if not exists pw_enc text;
create table if not exists students (
  id serial primary key,
  section_id int not null references sections(id),
  first text not null,
  last_part text not null,
  display text not null,
  pw_hash text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  last_login timestamptz,
  unique (section_id, display)
);
alter table students add column if not exists pw_enc text;
alter table students add column if not exists practice boolean not null default false;
create table if not exists accounts (
  student_id int primary key references students(id) on delete cascade,
  cash numeric(18,6) not null default 100000,
  mm_bal numeric(18,6) not null default 0,
  mm_earned numeric(18,6) not null default 0,
  mm_last date,
  spy_start numeric(14,4),
  watch text[] not null default array['SPY','AAPL','MSFT','GOOGL','META','TSLA','V','TLT','ETHE'],
  notes jsonb not null default '[]'::jsonb
);
create table if not exists positions (
  student_id int not null references students(id) on delete cascade,
  sym text not null,
  side text not null check (side in ('long','short')),
  shares numeric(20,6) not null,
  basis numeric(18,6) not null,
  opened_at timestamptz not null default now(),
  drip boolean not null default false,
  income numeric(18,6) not null default 0,
  primary key (student_id, sym, side)
);
create table if not exists trades (
  id bigserial primary key,
  student_id int not null references students(id) on delete cascade,
  sym text not null,
  act text not null check (act in ('buy','sell','short','cover')),
  shares numeric(20,6) not null,
  price numeric(18,6) not null,
  at timestamptz not null default now(),
  d date not null,
  auto boolean not null default false,
  dca_id int,
  basis numeric(18,6),
  pnl numeric(18,6),
  opened_at timestamptz
);
create index if not exists trades_student on trades(student_id, at);
create index if not exists trades_day on trades(d);
create table if not exists dca_plans (
  id serial primary key,
  student_id int not null references students(id) on delete cascade,
  sym text not null,
  amount numeric(14,2) not null,
  freq text not null check (freq in ('week','2week','month')),
  next_date date not null,
  paused boolean not null default false,
  created_at timestamptz not null default now(),
  unique (student_id, sym)
);
create table if not exists income (
  id bigserial primary key,
  student_id int not null references students(id) on delete cascade,
  sym text not null,
  side text not null,
  ex_date date not null,
  pay_date date not null,
  per_share numeric(14,6) not null,
  shares numeric(20,6) not null,
  amount numeric(18,6) not null,
  paid boolean not null default false,
  reinvested numeric(20,6),
  unique (student_id, sym, side, ex_date)
);
create table if not exists snapshots (
  student_id int not null references students(id) on delete cascade,
  d date not null,
  value numeric(18,4) not null,
  primary key (student_id, d)
);
create table if not exists market_days (
  d date primary key,
  spy numeric(14,4),
  done_at timestamptz not null default now()
);
create table if not exists awards (
  d date not null,
  kind text not null,
  student_id int references students(id) on delete cascade,
  value numeric(18,6),
  detail jsonb not null default '{}'::jsonb,
  primary key (d, kind)
);
-- Awards are picked per scope: 'district', 'school:<name>', 'teacher:<id>', 'class:<section id>'.
alter table awards add column if not exists scope text not null default 'district';
do $$ begin
  if not exists (select 1 from information_schema.key_column_usage where table_name = 'awards' and constraint_name = 'awards_pkey' and column_name = 'scope') then
    alter table awards drop constraint if exists awards_pkey;
    alter table awards add primary key (d, kind, scope);
  end if;
end $$;
create table if not exists splits (
  sym text not null,
  exec_date date not null,
  ratio numeric(18,8) not null,
  primary key (sym, exec_date)
);
create table if not exists symbols (
  sym text primary key,
  name text,
  kind text,
  last_px numeric(18,6),
  last_at timestamptz
);
create table if not exists settings (
  k text primary key,
  v jsonb not null
);
-- Trades that don't count toward awards (flagged by the game's trading rules or by the admin).
alter table trades add column if not exists flagged boolean not null default false;
alter table symbols add column if not exists mcap numeric(20,2);
alter table symbols add column if not exists mcap_at timestamptz;
-- Orders wait here until the first market price after the moment the student clicked comes in,
-- so nobody can trade on a price that's already old. shares is null for a dollar-amount buy (auto-invest).
create table if not exists orders (
  id bigserial primary key,
  student_id int not null references students(id) on delete cascade,
  sym text not null,
  side text not null check (side in ('buy','sell','short','cover')),
  shares numeric(20,6),
  amt numeric(14,2),
  dca_id int,
  est numeric(18,6) not null,
  flagged boolean not null default false,
  placed_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending','filled','canceled')),
  done_at timestamptz,
  price numeric(18,6),
  note text
);
create index if not exists orders_pending on orders(placed_at) where status = 'pending';
-- Advanced orders (Nov 2026): limit, stop, stop limit, and trailing stop orders wait for their price.
--   otype: market | limit | stop | stop_limit | trail      lim, stop: the order's prices      trail: percent
--   mark: a trailing stop's best price so far      tif: day | gtc      expires_at: when it's canceled if it never fills
--   checked_to: the last one-minute bar (ms) already checked      triggered_at: when a stop limit's stop was reached
--   hold: cash set aside for a waiting buy or short
alter table orders add column if not exists otype text not null default 'market';
alter table orders add column if not exists lim numeric(18,6);
alter table orders add column if not exists stop numeric(18,6);
alter table orders add column if not exists trail numeric(8,4);
alter table orders add column if not exists mark numeric(18,6);
alter table orders add column if not exists tif text;
alter table orders add column if not exists expires_at timestamptz;
alter table orders add column if not exists checked_to bigint;
alter table orders add column if not exists triggered_at timestamptz;
alter table orders add column if not exists hold numeric(18,6);
create index if not exists orders_student on orders(student_id, placed_at);
-- One time (Nov 2026): OMH trades were exploiting a thinly traded micro-cap. Keep them out of awards,
-- and raise the lowest share price anyone can buy to $5.
do $$ begin
  if not exists (select 1 from settings where k = 'mig_20261104') then
    update trades set flagged = true where sym = 'OMH';
    insert into settings (k, v) values ('minPrice', '5'::jsonb)
      on conflict (k) do update set v = case when (settings.v #>> '{}')::numeric < 5 then '5'::jsonb else settings.v end;
    insert into settings (k, v) values ('mig_20261104', 'true'::jsonb) on conflict do nothing;
  end if;
end $$;
-- Advanced Trades Challenge (Nov 2026): shown on Checkup only for classes where the teacher turns it on.
alter table sections add column if not exists challenge boolean not null default false;
-- One time (Nov 20, 2026): turn it on for Mr. Murphy's Hersey Period 7, the class it was made for.
do $$ begin
  if not exists (select 1 from settings where k = 'mig_challenge_20261120') then
    update sections se set challenge = true from teachers t, schools sc
      where t.id = se.teacher_id and sc.id = t.school_id and sc.name = 'Hersey' and lower(t.name) like '%murphy%' and se.period = 'P7';
    insert into settings (k, v) values ('mig_challenge_20261120', 'true'::jsonb) on conflict do nothing;
  end if;
end $$;
-- Site Walkthrough (Nov 2026): a first-day checklist on Checkup for classes where the teacher turns it on.
--   accounts.seen: where a student has been on the site, { key: time first seen }
alter table sections add column if not exists walkthrough boolean not null default false;
alter table accounts add column if not exists seen jsonb not null default '{}'::jsonb;
-- One time (Nov 20, 2026): turn it on for Mr. Murphy's Hersey P8.
do $$ begin
  if not exists (select 1 from settings where k = 'mig_walkthrough_20261120') then
    update sections se set walkthrough = true from teachers t, schools sc
      where t.id = se.teacher_id and sc.id = t.school_id and sc.name = 'Hersey' and lower(t.name) like '%murphy%' and se.period = 'P8';
    insert into settings (k, v) values ('mig_walkthrough_20261120', 'true'::jsonb) on conflict do nothing;
  end if;
end $$;
-- Today's Research (Nov 2026): a fund research checklist on Checkup for classes where the teacher turns it on.
alter table sections add column if not exists research boolean not null default false;
--   research_day: the one market day it counts for. Turning it on sets it to that day, so it's always "today only".
alter table sections add column if not exists research_day date;
-- One time (Nov 24, 2026): turn it on for Mr. Murphy's Hersey Period 7, for that day only.
do $$ begin
  if not exists (select 1 from settings where k = 'mig_research_20261124') then
    update sections se set research = true, research_day = '2026-11-24' from teachers t, schools sc
      where t.id = se.teacher_id and sc.id = t.school_id and sc.name = 'Hersey' and lower(t.name) like '%murphy%' and se.period = 'P7';
    insert into settings (k, v) values ('mig_research_20261124', 'true'::jsonb) on conflict do nothing;
  end if;
end $$;
-- One time (Nov 24, 2026): also turn it on for Mr. Murphy's Hersey Period 8, for that day only.
do $$ begin
  if not exists (select 1 from settings where k = 'mig_research_p8_20261124') then
    update sections se set research = true, research_day = '2026-11-24' from teachers t, schools sc
      where t.id = se.teacher_id and sc.id = t.school_id and sc.name = 'Hersey' and lower(t.name) like '%murphy%' and se.period = 'P8';
    insert into settings (k, v) values ('mig_research_p8_20261124', 'true'::jsonb) on conflict do nothing;
  end if;
end $$;
-- Diversification Check-In (Dec 2026): 5+ stocks, no holding over 20%, on Checkup for classes where the teacher turns it on.
alter table sections add column if not exists diversify boolean not null default false;
-- One time (Dec 10, 2026): turn it on for Mr. Murphy's Hersey Period 8.
do $$ begin
  if not exists (select 1 from settings where k = 'mig_diversify_p8_20261210') then
    update sections se set diversify = true from teachers t, schools sc
      where t.id = se.teacher_id and sc.id = t.school_id and sc.name = 'Hersey' and lower(t.name) like '%murphy%' and se.period = 'P8';
    insert into settings (k, v) values ('mig_diversify_p8_20261210', 'true'::jsonb) on conflict do nothing;
  end if;
end $$;
create table if not exists login_fail (
  k text not null,
  at timestamptz not null default now()
);
create index if not exists login_fail_k on login_fail(k, at);

-- One time (Nov 4, 2026): the admin reset four accounts that profited from delayed prices to $115,000.
-- A student is only touched if exactly one active account matches the name, teacher, and period.
do $$
declare r record; sid int; n int;
begin
  if exists (select 1 from settings where k = 'mig_reset_20261104') then return; end if;
  insert into settings (k, v) values ('mig_reset_20261104', '[]'::jsonb) on conflict do nothing;
  for r in select * from (values ('Joey H.', 'hansen', 'P4'), ('Roman P.', 'hansen', 'P4'), ('Henry H.', 'hennig', 'P3'), ('Landon P.', 'drenth', 'P7')) v(display, teacher, period) loop
    select count(*), min(st.id) into n, sid from students st join sections se on se.id = st.section_id join teachers t on t.id = se.teacher_id
      where st.active and st.display = r.display and se.period = r.period and lower(t.name) like '%' || r.teacher || '%';
    if n <> 1 then
      update settings set v = v || jsonb_build_array(r.display || ': skipped, ' || n || ' matches') where k = 'mig_reset_20261104';
      continue;
    end if;
    update orders set status = 'canceled', done_at = now(), note = 'Account reset by the admin.' where student_id = sid and status = 'pending';
    delete from positions where student_id = sid;
    delete from dca_plans where student_id = sid;
    delete from income where student_id = sid and not paid;
    update trades set flagged = true where student_id = sid;
    update accounts set cash = 115000, mm_bal = 0, mm_earned = 0, mm_last = null,
      notes = '["Your teacher reset your account to $115,000. Trades now fill at the first market price after you click, so delayed prices can’t be used."]'::jsonb
      where student_id = sid;
    update settings set v = v || jsonb_build_array(r.display || ': reset (student ' || sid || ')') where k = 'mig_reset_20261104';
  end loop;
end $$;
`;
