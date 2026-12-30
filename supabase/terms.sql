-- Run once, after policies.sql.
alter table policies add column change_type text not null default 'optional' check (change_type in ('required','optional')), add column deadline date;
alter table sites add column enforced text check (enforced in ('medium','high','suspended')), add column enforced_reason text;
create table terms(version text primary key, body text not null, published_at timestamptz default now());
create table terms_acceptances(id bigint generated always as identity primary key, host text not null, terms_version text not null references terms,
  shown_text text not null, accepted_by text not null, email text not null, has_authority boolean not null check (has_authority),
  consent_level text not null, accepted_at timestamptz default now());
alter table terms enable row level security;
alter table terms_acceptances enable row level security;
insert into terms values ('draft-1', 'I understand that privacy laws change and that SEMOptimizer will publish new versions of its default settings. I am responsible for choosing my settings and for reviewing updates with my own legal advisers. SEMOptimizer will notify me by email and in the portal. Optional changes apply only if I accept them. If a change is required by law and I do not accept it in time, SEMOptimizer may apply a stricter setting or suspend collection. SEMOptimizer does not provide legal advice.');

-- Adds a client site. The level must be chosen; there is no default.
create function setup_site(p_host text, p_level text, p_terms text, p_name text, p_email text, p_authority boolean) returns void language plpgsql as $$
begin
  insert into sites(host, consent_level) values (p_host, p_level);
  insert into terms_acceptances(host,terms_version,shown_text,accepted_by,email,has_authority,consent_level)
    select p_host, version, body, p_name, p_email, p_authority, p_level from terms where version = p_terms;
  if not found then raise exception 'unknown terms version %', p_terms; end if;
end $$;
