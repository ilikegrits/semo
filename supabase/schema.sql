create table visitors(semo_vid uuid primary key default gen_random_uuid(), first_seen timestamptz default now());
create table id_aliases(semo_bid text primary key, semo_vid uuid not null references visitors on delete cascade, created_at timestamptz default now());
create table sessions(semo_sid text primary key, semo_vid uuid not null references visitors on delete cascade,
  started_at timestamptz default now(), last_seen timestamptz default now(), site text, source text, medium text,
  campaign text, referrer_domain text, landing_path text, params jsonb);
create table events(id bigint generated always as identity primary key, semo_sid text references sessions on delete cascade,
  name text, path text, at timestamptz default now(), region text, preset_version text, consent jsonb, dropped jsonb);
create table parameters(name text primary key, platform text, category text check (category in ('ads','analytics')), is_click_id boolean default false, active boolean default true);
create table unknown_params(id bigint generated always as identity primary key, name text, value text, site text,
  semo_sid text references sessions on delete cascade, seen_at timestamptz default now());

insert into parameters(name,platform,category,is_click_id)
select n,p,'ads',true from (values ('gclid','google'),('gbraid','google'),('wbraid','google'),('dclid','google_marketing'),
('msclkid','microsoft'),('fbclid','meta'),('li_fat_id','linkedin'),('ttclid','tiktok'),('epik','pinterest'),('sccid','snapchat'),
('twclid','x'),('tblci','taboola'),('rdt_cid','reddit'),('qclid','quora'),('yclid','yahoo_or_yandex')) v(n,p);
insert into parameters(name,platform,category) values ('_gl','google','ads'),('gclsrc','google','ads');
insert into parameters(name,category) select unnest(array['gad_source','gad_campaignid','utm_source','utm_medium','utm_campaign','utm_term','utm_content','utm_id','campaignid','adgroupid','creative','keyword','matchtype','device','network']),'analytics';

do $$ declare t text; begin foreach t in array array['visitors','id_aliases','sessions','events','parameters','unknown_params']
loop execute format('alter table %I enable row level security',t); end loop; end $$;
