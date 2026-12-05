-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run

create extension if not exists "pgcrypto";

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null,
  password_hash text not null,
  timezone text not null default 'Asia/Phnom_Penh',
  telegram_chat_id bigint,
  telegram_link_code text,
  created_at timestamptz default now()
);

create table if not exists tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  title text not null,
  day_of_week int not null check (day_of_week between 0 and 6), -- 0=Monday ... 6=Sunday
  start_time time not null,
  end_time time,
  remind_before int not null default 10,                         -- minutes
  last_reminded date,
  created_at timestamptz default now()
);

create table if not exists completions (
  task_id uuid not null references tasks(id) on delete cascade,
  done_date date not null,
  primary key (task_id, done_date)
);

create index if not exists tasks_user_idx on tasks(user_id);
create index if not exists tasks_day_idx on tasks(day_of_week);

-- Lock the tables from public/anon access. Only the server (service_role key) can read/write.
alter table users enable row level security;
alter table tasks enable row level security;
alter table completions enable row level security;
