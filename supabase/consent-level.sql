-- Run once (after schema.sql). One row per site that should not use the default 'low'.
create table sites(host text primary key, consent_level text not null default 'low' check (consent_level in ('low','medium','high')));
alter table sites enable row level security;
insert into sites(host) values ('semoptimizer.com');
