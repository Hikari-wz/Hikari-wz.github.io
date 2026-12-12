import { readFile, readdir } from 'node:fs/promises';
export const userA = '11111111-1111-4111-8111-111111111111';
export const userB = '22222222-2222-4222-8222-222222222222';
export async function installDeskSchema(execute, beforeMigration) {
  await execute(`do $$ begin
    if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
  end $$;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values('${userA}'),('${userB}');
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
    create schema storage;
    create table storage.buckets(
      id text primary key,
      name text not null,
      public boolean not null default false,
      file_size_limit bigint
    );
    create table storage.objects(
      id uuid primary key default gen_random_uuid(),
      bucket_id text not null references storage.buckets(id),
      name text not null,
      owner_id uuid
    );
    alter table storage.objects enable row level security;
    grant usage on schema storage to authenticated;
    grant usage on schema storage to anon;
    grant select,insert,update,delete on storage.objects to authenticated,anon;`);
  for (const file of (await readdir('supabase/migrations')).filter(name=>name.endsWith('.sql')).sort()) {
    if (file === beforeMigration) break;
    await execute(await readFile('supabase/migrations/'+file,'utf8'));
  }
}
export async function deskDatabase(beforeMigration) {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  await installDeskSchema(sql => db.exec(sql), beforeMigration);
  async function as(user, sql, params = []) {
    return db.transaction(async tx => {
      await tx.exec('set local role ' + (user ? 'authenticated' : 'anon'));
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? '']);
      return tx.query(sql,params);
    });
  }
  return { db, as,
    snapshot: async user => (await as(user, 'select public.desk_snapshot() as data')).rows[0].data,
    commit: async (user, id, changes) => (await as(user, 'select public.desk_commit($1,$2::jsonb) as data',[id,JSON.stringify(changes)])).rows[0].data };
}
