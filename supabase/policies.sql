-- Run once, after consent-level.sql.
create table policies(version text primary key, summary text not null, rules jsonb not null, reviewed_by text, published_at timestamptz default now());
insert into policies(version,summary,rules) values ('2026-12','Baseline (draft, not yet reviewed by counsel)', '{
 "low":{"analytics":true,"ads":true,"gpc":["ads"],"days":395},
 "high":{"analytics":false,"ads":false,"gpc":["analytics","ads"],"days":180},
 "medium":{"eu":{"analytics":false,"ads":false,"gpc":["analytics","ads"],"days":180},
  "ca":{"analytics":true,"ads":false,"gpc":["analytics","ads"],"days":395},
  "us_ca":{"analytics":true,"ads":true,"gpc":["ads"],"days":395},
  "us":{"analytics":true,"ads":true,"gpc":["ads"],"days":395}}}');
alter table sites add column policy_version text not null default '2026-12' references policies;
create table policy_acceptances(id bigint generated always as identity primary key, host text not null, version text not null references policies, accepted_by text not null, accepted_at timestamptz default now());
alter table policies enable row level security;
alter table policy_acceptances enable row level security;

-- Opt a site in: select accept_policy('example.com','2027-01','Jane Doe, jane@example.com');
create function accept_policy(p_host text, p_version text, p_who text) returns void language plpgsql as $$
begin
  update sites set policy_version = p_version where host = p_host;
  if not found then raise exception 'unknown site %', p_host; end if;
  insert into policy_acceptances(host,version,accepted_by) values (p_host,p_version,p_who);
end $$;
