import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chromium, devices } from 'playwright-core';
import { deskDatabase, userA, userB } from './fixtures/desk-db.mjs';
import { academic, record } from './fixtures/academic.mjs';
import { diff, materialize } from '../src/features/desk/entities.ts';
import { testPrepBrowser, testRollingPrepBrowser } from './test-prep-browser.mjs';
import { testDotBrowser } from './test-dot-browser.mjs';

const database=await deskDatabase();
await database.commit(userA,randomUUID(),diff([],academic().data));
const jwt = id => [Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'),
  Buffer.from(JSON.stringify({sub:id,role:'authenticated',aud:'authenticated',exp:Math.floor(Date.now()/1000)+86400})).toString('base64url'),'test-signature'].join('.');
const byUser=new Map([[userA,jwt(userA)],[userB,jwt(userB)]]);
const tokens=new Map([...byUser].map(([id,token])=>[token,id]));
const taskCenterUrl = 'https://task-center.example.test/';
const user = id => ({id,aud:'authenticated',role:'authenticated',email:id===userA?'a@example.test':'b@example.test',
  app_metadata:{provider:'email', ...(id===userA ? {desk_task_center_url:taskCenterUrl} : {})},user_metadata:{},created_at:new Date().toISOString()});
const mime={html:'text/html',js:'text/javascript',css:'text/css',png:'image/png',svg:'image/svg+xml',webmanifest:'application/manifest+json'};
let failRead=false, loseResponse=false, commits=0;
let legacyDir;
let serveLegacy = false;
const files = new Map();
const prepBucket = '/storage/v1/object/desk-prep-files';
const synthetic = {
  commit: { failures: 0, delayMs: 0 },
  snapshotDelayMs: 0,
  storage: {
    failures: { delete: 0 },
    delayMs: { upload: 0, download: 0 },
    requests: [],
  },
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function storage(req, res, url, send) {
  const owner = tokens.get(req.headers.authorization?.replace('Bearer ', ''));
  if (!owner) return send(401, { message: 'unauthorized' });
  const path = url.pathname.slice(prepBucket.length + 1);
  const own = key => key.startsWith(owner + '/') && /^[0-9a-f-]+$/.test(key.split('/')[1] ?? '') && key.split('/').length === 2;
  synthetic.storage.requests.push({ method: req.method, path });
  if (req.method === 'GET') {
    if (!own(path) || !files.has(path)) return send(404, { statusCode: '404', message: 'Object not found' });
    const file = files.get(path);
    res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-store' });
    if (synthetic.storage.delayMs.download) {
      res.write(file.bytes.subarray(0, 64 * 1024));
      await delay(synthetic.storage.delayMs.download);
      res.end(file.bytes.subarray(64 * 1024));
    } else res.end(file.bytes);
    return;
  }
  if (req.method === 'POST' && synthetic.storage.delayMs.upload) await delay(synthetic.storage.delayMs.upload);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (req.method === 'DELETE') {
    if (synthetic.storage.failures.delete) {
      synthetic.storage.failures.delete--;
      return send(503, { statusCode: '503', message: 'synthetic storage delete failure' });
    }
    const { prefixes } = JSON.parse(body);
    if (prefixes.some(key => !own(key))) return send(403, { message: 'forbidden' });
    const removed = prefixes.filter(key => files.delete(key));
    return send(200, removed.map(name => ({ name })));
  }
  if (req.method !== 'POST' || !own(path)) return send(403, { message: 'forbidden' });
  if (files.has(path)) return send(409, { statusCode: '409', message: 'The resource already exists' });
  const request = new Request(url, {
    method: 'POST', headers: { 'Content-Type': req.headers['content-type'] }, body,
  });
  const form = await request.formData();
  const file = [...form.values()].find(entry => entry instanceof Blob);
  files.set(path, { bytes: Buffer.from(await file.arrayBuffer()), type: file.type });
  return send(200, { Key: 'desk-prep-files/' + path, Id: randomUUID() });
}
const server=createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Headers','authorization,apikey,content-type,x-client-info,x-upsert');
  if(req.method==='OPTIONS') {res.writeHead(200).end();return;}
  const url=new URL(req.url,'http://localhost');
  const send=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify(data));};
  try {
    if (url.pathname === prepBucket || url.pathname.startsWith(prepBucket + '/')) {
      return await storage(req, res, url, send);
    }
    if(url.pathname.startsWith('/auth/v1/')) {
      let raw='';for await(const chunk of req)raw+=chunk;
      const input=raw?JSON.parse(raw):{};
      if(url.pathname.endsWith('/token')) {
        const id=input.email==='a@example.test'?userA:userB;
        if(input.password!=='synthetic-password') return send(400,{message:'Invalid login credentials'});
        return send(200,{access_token:byUser.get(id),refresh_token:'synthetic-refresh',token_type:'bearer',expires_in:86400,user:user(id)});
      }
      if(url.pathname.endsWith('/logout')) return send(200,{});
      if(url.pathname.endsWith('/user')) {
        const id=tokens.get(req.headers.authorization?.replace('Bearer ',''));
        return id?send(200,user(id)):send(401,{message:'unauthorized'});
      }
    }
    if(url.pathname.startsWith('/rest/v1/')) {
      const id=tokens.get(req.headers.authorization?.replace('Bearer ',''));
      if(!id) { console.log('API AUTH FAILED',url.pathname); return send(401,{code:'42501',message:'unauthorized'}); }
      if(failRead && url.pathname.endsWith('/desk_snapshot'))return send(503,{message:'synthetic outage'});
      req.setEncoding('utf8');
      let raw='';for await(const chunk of req)raw+=chunk;
      const input=raw?JSON.parse(raw):{};
      const dotRpc = {
        desk_dot_preview: ['proposal_json'], desk_dot_command: ['operation_id','command'],
        desk_dot_proposals: ['before_seq','page_size'], desk_dot_proposal: ['proposal_id'],
        desk_dot_receipt: ['operation_id'], desk_dot_undo_preview: ['proposal_id'],
      };
      const rpcName = url.pathname.split('/').pop();
      if (Object.hasOwn(dotRpc,rpcName)) {
        const args = dotRpc[rpcName].map(key => key === 'command' ? JSON.stringify(input[key]) : input[key]);
        return send(200,(await database.as(id,'select public.' + rpcName + '(' +
          args.map((_,i) => '$' + (i+1)).join(',') + ') as result',args)).rows[0].result);
      }
      if(url.pathname.endsWith('/desk_dot_read')) {
        return send(200,(await database.as(id,'select public.desk_dot_read($1,$2,$3) as data',
          [input.term_id,input.target_week,input.bind])).rows[0].data);
      }
      if(url.pathname.endsWith('/desk_dot_binding')) {
        return send(200,(await database.as(id,'select public.desk_dot_binding($1) as data',[input.snapshot_id])).rows[0].data);
      }
      if(url.pathname.endsWith('/desk_dot_history')) {
        return send(200,(await database.as(id,'select public.desk_dot_history($1,$2,$3,$4) as data',
          [input.term_id,input.upper_seq,input.after_seq,input.after_item])).rows[0].data);
      }
      if(url.pathname.endsWith('/desk_commit')) {
        if (synthetic.commit.delayMs) await delay(synthetic.commit.delayMs);
        if (synthetic.commit.failures) {
          synthetic.commit.failures--;
          return send(503, { message: 'synthetic commit outage' });
        }
        commits++;
        const data=await database.commit(id,input.operation_id,input.changes);
        if(loseResponse) {loseResponse=false;req.socket.destroy();return;}
        return send(200,data);
      }
      if (url.pathname.endsWith('/desk_prep_status')) {
        return send(200, (await database.as(id,'select public.desk_prep_status() as data')).rows[0].data);
      }
      if (url.pathname.endsWith('/desk_prep_history')) {
        return send(200, (await database.as(id,'select public.desk_prep_history($1,$2,$3,$4,$5) as data',
          [input.term_id,input.course_id,input.upper_seq,input.after_seq,input.after_item])).rows[0].data);
      }
      if (url.pathname.endsWith('/desk_prep_fingerprints')) {
        return send(200, (await database.as(id,'select public.desk_prep_fingerprints($1) as data',
          [JSON.stringify(input.titles)])).rows[0].data);
      }
      if (url.pathname.endsWith('/desk_commit_v2')) {
        return send(200, (await database.as(id,'select public.desk_commit_v2($1,$2,$3) as data',
          [input.operation_id,JSON.stringify(input.changes),JSON.stringify(input.command)])).rows[0].data);
      }
      if(url.pathname.endsWith('/desk_snapshot')) {
        if (synthetic.snapshotDelayMs) await delay(synthetic.snapshotDelayMs);
        return send(200,await database.snapshot(id));
      }
    }
    const path=url.pathname.endsWith('/')?url.pathname+'index.html':url.pathname;
    const bytes=await readFile(join(serveLegacy ? join(legacyDir,'dist') : 'dist-cloud',path));
    res.writeHead(200,{'Content-Type':mime[path.split('.').pop()]??'application/octet-stream','Cache-Control':'no-store'}).end(bytes);
  }catch(error){if(url.pathname.startsWith('/rest/'))console.log('Expected API rejection:',error.code??'error');send(error.code?400:404,{code:error.code,message:error.message,details:error.detail});}
});
server.listen(0,'127.0.0.1'); await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
async function build() {
  const child=spawn(process.execPath,['node_modules/astro/bin/astro.mjs','build','--outDir','dist-cloud'],{env:{...process.env,
    ASTRO_TELEMETRY_DISABLED:'1',PUBLIC_DESK_DATA_MODE:'cloud',PUBLIC_SUPABASE_URL:base,PUBLIC_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_synthetic'}});
  let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
  const [code]=await once(child,'exit');assert.equal(code,0,output);
}
async function loadLegacyStudy() {
  legacyDir = await mkdtemp(join(tmpdir(), 'hikari-old-study-'));
  const baseline = '2d0f4c199b00df7bbeffd722d7ca3fc2a4c5dcc0';
  const archive = spawn('git', ['archive', baseline], { stdio: ['ignore', 'pipe', 'inherit'] });
  const extract = spawn('tar', ['-x', '-C', legacyDir], { stdio: ['pipe', 'inherit', 'inherit'] });
  archive.stdout.pipe(extract.stdin);
  const codes = await Promise.all([once(archive, 'exit'), once(extract, 'exit')]);
  assert.deepEqual(codes.map(([code]) => code), [0, 0]);
  await symlink(join(process.cwd(), 'node_modules'), join(legacyDir, 'node_modules'), 'dir');
  const child = spawn(process.execPath, ['node_modules/astro/bin/astro.mjs', 'build'], {
    cwd: legacyDir,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1', PUBLIC_DESK_DATA_MODE: 'cloud',
      PUBLIC_SUPABASE_URL: base, PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic' },
  });
  let output = '';
  child.stdout.on('data', data => output += data);
  child.stderr.on('data', data => output += data);
  assert.equal((await once(child, 'exit'))[0], 0, output);
  serveLegacy = true;
  return () => { serveLegacy = false; };
}
let browser;
try {
  await build();
  browser=await chromium.launch(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{channel:'chrome'});
  const contextA=await browser.newContext({...devices['iPhone 13'],baseURL:base});
  const contextB=await browser.newContext({baseURL:base});
  const a=await contextA.newPage(),b=await contextB.newPage();
  const errors=[];for(const page of [a,b]) {page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(12000);}
  async function login(page,email='a@example.test',route='/desk/study/', waitForSync = true) {
    await page.goto(route);await page.getByLabel('邮箱',{exact:true}).fill(email);
    await page.getByLabel('密码',{exact:true}).fill('synthetic-password');await page.getByRole('button',{name:'登录',exact:true}).click();
    if (waitForSync) {
      try { await page.locator('[data-sync]').filter({hasText:'已同步'}).waitFor(); } catch (error) { console.log('LOGIN DEBUG',await page.locator('body').innerText(),errors); throw error; }
    }
  }
  const deskPath = '/desk/';
  const taskLink = page => page.getByRole('link', { name: '打开待办中心（新标签页）', exact: true });
  await a.goto(deskPath);
  assert.equal(await a.locator('.desk-grid section').count(), 4);
  assert.equal(await a.locator('[data-task-center]').isVisible(), true);
  assert.equal(await taskLink(a).count(), 0);
  assert.equal(await a.locator('[data-task-center] a[href]').count(), 0);
  assert.match(await a.locator('[data-task-center]').textContent(), /登录并获授权后可用/);
  assert.ok(!(await readFile('dist-cloud/desk/index.html', 'utf8')).includes(taskCenterUrl));
  async function open(page,name) {await page.getByRole('navigation',{name:'学习工作台导航'}).getByRole('button',{name,exact:true}).click();}
  async function saveTimezone(page, timezone) {
    await page.getByLabel('时区（IANA）',{exact:true}).fill(timezone);
    await page.getByRole('button',{name:'保存设置',exact:true}).click();
    await page.locator('#study-status').filter({hasText:'设置已保存'}).waitFor();
    await page.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  }
  async function add(page,minutes) {
    await open(page,'概览');await page.getByRole('button',{name:'快速补录',exact:true}).click();
    const form=page.locator('form[data-form=session]');await form.getByLabel('科目或项目').selectOption('school-0');
    await form.getByLabel('实际时长').fill(String(minutes));await form.getByRole('button',{name:'保存学习记录',exact:true}).click();
    await page.locator('#study-status').filter({hasText:'学习记录已保存'}).waitFor();
  }
  await a.goto('/desk/study/');
  const prepRoute = '/desk/academic/prep/';
  async function verifyPrepWeek(page, expected) {
    await page.goto(prepRoute);
    await page.waitForURL(url => url.searchParams.get('week') === expected);
    await page.getByRole('button',{name:'上一周',exact:true}).click();
    await page.getByRole('button',{name:'当前周',exact:true}).click();
    assert.equal(new URL(page.url()).searchParams.get('week'), expected);
    await page.locator('[data-import-file]').setInputFiles({
      name:'合成周次.md', mimeType:'text/markdown',
      buffer:Buffer.from('# 高等数学期末备考计划\n\n## 第 1 周\n\n- [ ] 合成日期任务\n'),
    });
    const modal = page.locator('dialog[open]');
    assert.equal(await modal.locator('[data-import-week-one]').inputValue(), expected);
    await modal.getByRole('button',{name:'取消',exact:true}).click();
  }
  const boundaryContext=await browser.newContext({...devices['iPhone 13'],baseURL:base});
  try {
    const boundary=await boundaryContext.newPage();
    boundary.on('pageerror',error=>errors.push(error.message));
    boundary.setDefaultTimeout(20000);
    await boundary.clock.setFixedTime(new Date('2026-11-29T16:30:00Z'));
    await login(boundary,'a@example.test','/desk/study/');
    await boundary.goto(deskPath);
    await taskLink(boundary).waitFor();
    assert.equal(await taskLink(boundary).getAttribute('href'), taskCenterUrl);
    const mobileCards = await boundary.locator('.desk-grid section').evaluateAll(cards =>
      cards.map(card => card.getBoundingClientRect().left));
    assert.equal(new Set(mobileCards).size, 1);
    await boundaryContext.route(taskCenterUrl, route => route.fulfill({ body: 'Synthetic Task Center' }));
    const opened = boundary.waitForEvent('popup');
    await boundary.locator('[data-task-center]').click({ position: { x: 10, y: 10 } });
    const taskPage = await opened;
    await taskPage.waitForURL(taskCenterUrl);
    await taskPage.close();
    await boundary.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    assert.equal(await boundary.locator('[data-task-center] a[href]').count(), 0);
    await Promise.all([
      boundary.waitForEvent('load'),
      boundary.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))),
    ]);
    await taskLink(boundary).waitFor();
    await boundary.setViewportSize({ width: 1280, height: 800 });
    const desktopCards = await boundary.locator('.desk-grid section').evaluateAll(cards =>
      cards.map(card => card.getBoundingClientRect().left));
    assert.equal(new Set(desktopCards).size, 2);
    await boundary.setViewportSize(devices['iPhone 13'].viewport);
    await boundary.goto('/desk/study/');
    await open(boundary,'概览');
    await boundary.getByText('2026-11-30 至 12-06',{exact:true}).waitFor();
    await boundary.getByRole('button',{name:'设置',exact:true}).click();
    await saveTimezone(boundary,'America/New_York');
    await open(boundary,'概览');
    await boundary.getByText('2026-11-23 至 11-29',{exact:true}).waitFor();
    assert.equal(materialize(await database.snapshot(userA)).settings.timezone,'America/New_York');
    await verifyPrepWeek(boundary,'2026-11-23');
    await boundary.goto('/desk/study/');
    await boundary.getByRole('button',{name:'设置',exact:true}).click();
    await saveTimezone(boundary,'Asia/Shanghai');
    await open(boundary,'概览');
    await boundary.getByText('2026-11-30 至 12-06',{exact:true}).waitFor();
    await verifyPrepWeek(boundary,'2026-11-30');
  } finally {
    await boundaryContext.close();
  }
  console.log('Account settings timezone changes the current Monday week on both sides of the boundary and restores cleanly.');
  // Failed fence must not upgrade later when the old client finally closes.
  const blockedContext = await browser.newContext({baseURL:base});
  const older = await blockedContext.newPage();
  await older.goto('/desk/');
  await older.evaluate(() => new Promise((resolve,reject) => {
    const req = indexedDB.open('hikari-study-dashboard',2);
    req.onupgradeneeded = () => req.result.createObjectStore('state');
    req.onsuccess = () => { window.oldClient = req.result; resolve(); };
    req.onerror = () => reject(req.error);
  }));
  const blockedPage = await blockedContext.newPage();
  await login(blockedPage,'a@example.test','/desk/data/',false);
  await blockedPage.locator('[data-message]').filter({hasText:'请关闭旧版'}).waitFor();
  const queued = await blockedContext.newPage();
  await queued.goto('/desk/data/');
  await queued.locator('[data-message]').filter({hasText:'旧库检查超时'}).waitFor({timeout:12000});
  await queued.locator('[data-sync]').filter({hasText:'旧库检查未完成'}).waitFor();
  await queued.locator('[data-raw]').click();
  await queued.locator('[data-raw-status]').filter({hasText:'打开旧库超时'}).waitFor({timeout:12000});
  assert.equal(await older.evaluate(() => new Promise((resolve,reject) => {
    window.oldClient.close();
    const req = indexedDB.open('hikari-study-dashboard');
    req.onsuccess = () => { resolve(req.result.version); req.result.close(); };
    req.onerror = () => reject(req.error);
  })),2);
  // A competing upgrade enters the queue immediately after a successful probe.
  const racing = await blockedContext.newPage();
  await racing.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => {
      const request = open(...args);
      if (args[0] === 'hikari-study-dashboard' && args.length === 1) {
        request.addEventListener('success', () => {
          const competing = open(args[0],3);
          competing.onupgradeneeded = () => competing.transaction.abort();
        });
      }
      return request;
    };
  });
  await older.evaluate(() => new Promise((resolve,reject) => {
    const req = indexedDB.open('hikari-study-dashboard',2);
    req.onsuccess = () => { window.oldClient = req.result; resolve(); };
    req.onerror = () => reject(req.error);
  }));
  await racing.goto('/desk/data/');
  await racing.locator('[data-message]').filter({hasText:'旧库升级等待超时'}).waitFor({timeout:12000});
  assert.equal(await older.evaluate(() => new Promise((resolve,reject) => {
    window.oldClient.close();
    const req = indexedDB.open('hikari-study-dashboard');
    req.onsuccess = () => { resolve(req.result.version); req.result.close(); };
    req.onerror = () => reject(req.error);
  })),2);
  await blockedPage.reload();
  await blockedPage.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.equal(await older.evaluate(async () => (await indexedDB.databases()).find(db => db.name === 'hikari-study-dashboard').version),3);
  await blockedContext.close();
  console.log('Blocked v2 fence aborts until explicit retry.');
  const originalLegacy={format:'hikari-study-dashboard',version:2,data:academic().data};
  await a.evaluate(value=>new Promise((resolve,reject)=>{
    const request=indexedDB.open('hikari-study-dashboard',2);
    request.onupgradeneeded=()=>request.result.createObjectStore('state');
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{const db=request.result;const tx=db.transaction('state','readwrite');tx.objectStore('state').put(value,'current');tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>reject(tx.error);};
  }),originalLegacy);
  const waiting=await contextA.newPage();
  await waiting.goto('/desk/data/');
  await waiting.getByRole('button',{name:'登录',exact:true}).waitFor();
  await login(a);
  await waiting.getByText('当前账号：a@example.test',{exact:true}).waitFor();
  await waiting.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  await waiting.close();
  const preserved=await a.evaluate(()=>new Promise((resolve,reject)=>{
    const request=indexedDB.open('hikari-study-dashboard');request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{const db=request.result;const tx=db.transaction('state','readonly');const read=tx.objectStore('state').get('current');tx.oncomplete=()=>{const version=db.version;db.close();resolve({version,value:read.result});};};
  }));
  assert.equal(preserved.version,3);assert.deepEqual(preserved.value,originalLegacy);
  assert.equal(await a.evaluate(()=>new Promise(resolve=>{const r=indexedDB.open('hikari-study-dashboard',2);r.onerror=()=>resolve(r.error.name);r.onsuccess=()=>{r.result.close();resolve('unexpected');};})), 'VersionError');
 await login(b,'a@example.test','/desk/academic/');
  await add(a,120);
  await b.reload();await b.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.match(await b.locator('[data-academic-content]').textContent(),/2 小时/);
  await open(a,'记录');
  await a.locator('.study-list li').filter({hasText:'高等数学'}).getByRole('button',{name:'编辑',exact:true}).click();
  let form=a.locator('form[data-form=session]');await form.getByLabel('实际时长').fill('121');
  await form.getByRole('button',{name:'保存修改',exact:true}).click();
  await a.locator('#study-status').filter({hasText:'学习记录已保存'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions[0].minutes,121);
  await b.reload();await b.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.match(await b.locator('[data-academic-content]').textContent(),/2 小时 1 分/);
  a.on('dialog',dialog=>dialog.accept());
  await a.locator('.study-list li').filter({hasText:'高等数学'}).getByRole('button',{name:'删除',exact:true}).click();
  await a.locator('#study-status').filter({hasText:'已删除'}).waitFor();
  await b.reload();await b.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,0);
  assert.doesNotMatch(await b.locator('[data-academic-content]').textContent(),/2 小时 1 分/);
  console.log('Cloud Study add/edit/delete -> independent Academic context verified.');

  // Offline acceptance is durable across a reload, then drains automatically on reconnect.
  await open(a,'概览');await contextA.setOffline(true);await add(a,45);
  await a.locator('[data-sync]').filter({hasText:/离线|失败/}).waitFor();
  await a.reload();await a.locator('[data-sync]').filter({hasText:/离线|失败/}).waitFor();
  await a.locator('#study-content').filter({hasText:'45 分钟'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,0);
  await contextA.setOffline(false);
  await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,1);
  // Simulate the server committing successfully then dropping the response.
  loseResponse=true;const countBefore=commits;await add(a,10);
  await a.locator('[data-sync]').filter({hasText:/失败|已同步/}).waitFor();
  await a.reload();await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.ok(commits>=countBefore+2);assert.equal(materialize(await database.snapshot(userA)).sessions.length,2);
  console.log('Durable offline outbox, reload recovery and lost-response idempotency verified.');

  // Cached read failures preserve data; a new device must not initialize an empty authority.
  failRead=true;await a.reload();await a.locator('[data-sync]').filter({hasText:/失败/}).waitFor();
  assert.match(await a.locator('#study-content').textContent(),/55 分钟/);
  const empty=await browser.newContext({baseURL:base});const first=await empty.newPage();
  await first.goto('/desk/study/');await first.getByLabel('邮箱',{exact:true}).fill('a@example.test');
  await first.getByLabel('密码',{exact:true}).fill('synthetic-password');await first.getByRole('button',{name:'登录',exact:true}).click();
  await first.locator('#study-content').filter({hasText:'暂时无法读取云端数据'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,2);await empty.close();failRead=false;

  // Offline old edit must conflict with a remote delete, preserving both tombstone and outbox.
  await a.reload();await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();await open(a,'记录');
  await contextA.setOffline(true);
  await a.locator('.study-list li').filter({hasText:'45 分'}).getByRole('button',{name:'编辑',exact:true}).click();
  form=a.locator('form[data-form=session]');await form.getByLabel('实际时长').fill('46');await form.getByRole('button',{name:'保存修改',exact:true}).click();
  await a.locator('#study-status').filter({hasText:'学习记录已保存'}).waitFor();
  const remoteRows=await database.snapshot(userA);const remote=materialize(remoteRows);remote.sessions=remote.sessions.filter(row=>row.minutes!==45);
  await database.commit(userA,randomUUID(),diff(remoteRows,remote));
  await contextA.setOffline(false);await a.locator('[data-sync]').filter({hasText:'存在冲突'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,1);
  await a.reload();await a.locator('[data-sync]').filter({hasText:'存在冲突'}).waitFor();
  await open(a,'记录');
  assert.match(await a.locator('#study-content').textContent(),/46 分/);
  console.log('Read-failure protection and deletion-vs-offline-edit conflict retention verified.');

  // Export outbox before discarding; migration can ingest it without sending raw stale RPCs.
  await a.goto('/desk/data/');await a.locator('[data-sync]').filter({hasText:'存在冲突'}).waitFor();
  await a.getByText('处理被阻止的待同步操作',{exact:true}).click();
  // Simulate the exact size boundary and one byte over; the downloaded bytes remain real compact JSON.
  await a.evaluate(() => {
    window.originalBlob = Blob;
    window.exportBytes = 64 * 1024 * 1024;
    window.Blob = class extends Blob { get size() { return window.exportBytes; } };
  });
  const exports = [['[data-outbox]','队列备份'],['[data-cloud-export]','云端快照']];
  for (const [selector] of exports) {
    const exported = a.waitForEvent('download');
    await a.locator(selector).click();
    const raw = await readFile(await (await exported).path(),'utf8');
    assert.equal(raw,JSON.stringify(JSON.parse(raw)), 'compact backup');
    await a.locator('[data-message]').filter({hasText:selector === '[data-outbox]' ? '已导出当前账号' : '云端业务备份已生成'}).waitFor();
  }
  await a.evaluate(() => { window.exportBytes++; });
  const legacyDownload = a.waitForEvent('download');
  await a.locator('[data-raw]').click();
  const legacyBackup = JSON.parse(await readFile(await (await legacyDownload).path(),'utf8'));
  assert.deepEqual(legacyBackup.entries.find(entry => entry.key === 'current').value,originalLegacy);
  await a.locator('[data-raw-status]').filter({hasText:'超过 64 MiB'}).waitFor();
  for (const [selector,label] of exports) {
    const exported = a.waitForEvent('download');
    await a.locator(selector).click();
    await exported;
    const msg = a.locator('[data-message]').filter({hasText:'已生成'+label+'。注意'});
    await msg.waitFor();
    assert.equal(await msg.getAttribute('data-error'),null);
    assert.match(await msg.innerText(),/超过 64 MiB/);
  }
  const tooLarge = a.waitForEvent('download');
  await a.locator('[data-discard]').click();
  await tooLarge;
  await a.locator('[data-message]').filter({hasText:'已保留本机队列'}).waitFor();
  await a.locator('[data-sync]').filter({hasText:'存在冲突'}).waitFor();
  await a.evaluate(() => { window.Blob = window.originalBlob; });
  // Use a second, dependent restore on top of the real conflicting v1 edit.
  // Abort each commit in turn, after put(), so success requires waiting for oncomplete.
  const seed = await a.evaluate(async user => {
    const read = async (name, modify) => new Promise((resolve,reject) => {
      const req = indexedDB.open(name);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('accounts',modify ? 'readwrite' : 'readonly');
        const store = tx.objectStore('accounts');
        const row = store.get(user);
        row.onsuccess = () => { if (modify) store.put(modify(row.result),user); };
        tx.oncomplete = () => { db.close(); resolve(row.result); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    const legacy = 'hikari-desk-cloud-v1', commands = 'hikari-desk-commands-v2';
    const cache = await read(legacy);
    const changes = structuredClone(cache.pending[0].changes);
    for (const change of changes) if (change.kind === 'sessions') {
      change.expected++;
      change.payload.minutes++;
    }
    const dependent = {id:crypto.randomUUID(),changes,command:{type:'restore',actions:[]}};
    await read(commands,queue => ({...queue,pending:[dependent]}));
    const put = IDBObjectStore.prototype.put;
    const trace = [];
    IDBObjectStore.prototype.put = function(value,key) {
      const result = put.call(this,value,key);
      if (key === user && this.name === 'accounts') {
        const name = this.transaction.db.name;
        trace.push(name);
        if (name === window.failDb) this.transaction.abort();
      }
      return result;
    };
    window.queueProbe = async () => ({
      legacy:(await read(legacy)).pending, commands:(await read(commands)).pending, trace:trace.splice(0),
    });
    window.releaseProbe = () => { IDBObjectStore.prototype.put = put; };
    return {legacy:cache.pending,commands:[dependent]};
  }, userA);
  const savedNames = new Set();
  let completeFile;
  for (const failV2 of [true,false]) {
    const commands = 'hikari-desk-commands-v2', cache = 'hikari-desk-cloud-v1';
    await a.evaluate(name => { window.failDb = name; }, failV2 ? commands : cache);
    const download = a.waitForEvent('download');
    await a.locator('[data-discard]').click();
    const file = await download;
    savedNames.add(file.suggestedFilename());
    completeFile ??= await file.path();
    const backup = JSON.parse(await readFile(await file.path(),'utf8'));
    assert.deepEqual(backup.cache.pending,seed.legacy);
    assert.deepEqual(backup.commands.pending,seed.commands);
    await a.locator('[data-message][data-error]').filter({hasText:failV2 ? '两个队列均未改变' : 'v2 命令已清除，v1 队列仍保留'}).waitFor();
    assert.deepEqual(await a.evaluate(() => window.queueProbe()), {
      legacy:seed.legacy, commands:failV2 ? seed.commands : [], trace:failV2 ? [commands] : [commands,cache],
    });
  }
  assert.equal(savedNames.size,2);
  await a.locator('[data-source]').setInputFiles(completeFile);
  await a.getByRole('heading',{name:'待同步请求恢复预览'}).waitFor();
  for (const operation of [...seed.legacy,...seed.commands]) {
    await a.locator('summary').filter({hasText:operation.id}).waitFor();
  }
  assert.deepEqual(await a.evaluate(() => window.queueProbe()),{legacy:seed.legacy,commands:[],trace:[]});
  await a.evaluate(() => window.releaseProbe());
  console.log('Discard writes v2 first, preserves the v1 prefix on abort and keeps distinct recovery files.');
  const outboxDownload=a.waitForEvent('download');await a.getByRole('button',{name:'导出并放弃待同步修改'}).click();
  const outbox=await outboxDownload;assert.match(outbox.suggestedFilename(),/outbox/);
  await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  const downloadPromise=a.waitForEvent('download');await a.getByRole('button',{name:'导出云端业务备份'}).click();
  const download=await downloadPromise;
  const backup=JSON.parse(await readFile(await download.path(),'utf8'));
  assert.ok(backup.rows.some(row=>row.deleted));assert.equal(backup.sha256.length,64);
  // Multi-source preview and idempotent repeat import from real UI.
  const source=materialize(await database.snapshot(userA));source.sessions.push(record('migration-new','school-0',30));
  const payload=JSON.stringify({format:'hikari-study-dashboard',version:2,exportedAt:new Date().toISOString(),data:source});
  await a.locator('[data-source]').setInputFiles({name:'source.json',mimeType:'application/json',buffer:Buffer.from(payload)});
  await a.getByRole('button',{name:'确认合并到云端'}).waitFor();
  await a.getByRole('button',{name:'确认合并到云端'}).click();
  await a.locator('[data-message]').filter({hasText:'云端确认'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,2);
  await a.locator('[data-source]').setInputFiles({name:'source2.json',mimeType:'application/json',buffer:Buffer.from(payload)});
  await a.getByRole('button',{name:'确认合并到云端'}).click();await a.locator('[data-message]').filter({hasText:'云端确认'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).sessions.length,2);
  console.log('Migration UI, reconciliation totals, repeated import and complete cloud backup verified.');

  // Restoring the complete cloud backup into another account preserves deletion history too.
  const fresh=await browser.newContext({baseURL:base});const restorePage=await fresh.newPage();
  await login(restorePage,'b@example.test','/desk/data/');
  await restorePage.locator('[data-source]').setInputFiles({name:'cloud.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))});
  await restorePage.getByRole('button',{name:'确认合并到云端'}).waitFor();
  while (await restorePage.locator('[data-preview] select').count()) {
    const select=restorePage.locator('[data-preview] select').first();
    await select.locator('..').locator('summary').click();await select.selectOption('source');
  }
  if (await restorePage.getByRole('button',{name:'确认合并到云端'}).isDisabled()) console.log('RESTORE CONFLICTS',await restorePage.locator('[data-preview] summary').allTextContents());
  await restorePage.getByRole('button',{name:'确认合并到云端'}).click();
  await restorePage.locator('[data-message]').filter({hasText:'云端确认'}).waitFor();
  assert.ok((await database.snapshot(userB)).some(row=>row.deleted));
  assert.equal(materialize(await database.snapshot(userB)).sessions.length,1);await fresh.close();
  // Timer timestamp state survives reopening and another context sees the identical stable id.
  await a.goto('/desk/study/');await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();await open(a,'记录');
  await a.locator('form[data-form=timer]').getByLabel('科目或项目').selectOption('school-0');
  await a.locator('form[data-form=timer]').getByRole('button',{name:'开始计时',exact:true}).click();
  await a.locator('#study-status').filter({hasText:'计时已开始'}).waitFor();
  const timerId=materialize(await database.snapshot(userA)).timer.id;
  await b.goto('/desk/study/');await b.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();await open(b,'记录');
  await b.getByRole('button',{name:'暂停',exact:true}).waitFor();
  await a.reload();await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();await open(a,'记录');
  assert.equal(materialize(await database.snapshot(userA)).timer.id,timerId);
  await a.clock.setFixedTime(new Date(Date.now()+120000));
  await a.getByRole('button',{name:'暂停',exact:true}).click();await a.locator('#study-status').filter({hasText:'计时状态已保存'}).waitFor();
  await a.clock.setFixedTime(new Date(Date.now()+120000));
  await a.getByRole('button',{name:'结束并保存',exact:true}).click();
  const finish=a.locator('form[data-form=finish-timer]');await finish.getByLabel('实际时长').fill('2');
  await finish.getByRole('button',{name:'保存计时记录',exact:true}).click();await a.locator('#study-status').filter({hasText:'学习记录已保存'}).waitFor();
  assert.equal(materialize(await database.snapshot(userA)).timer,null);
  assert.equal(materialize(await database.snapshot(userA)).sessions.filter(row=>row.id===timerId).length,1);
  console.log('Legacy v2 fence preserves raw data; cloud disaster restore retains tombstones; shared timer resumes and saves once.');

  const deskTab = await contextA.newPage();
  await deskTab.goto(deskPath);
  await taskLink(deskTab).waitFor();
  await a.getByRole('button',{name:'退出登录',exact:true}).click();await a.getByRole('button',{name:'登录',exact:true}).waitFor();
  await deskTab.locator('[data-task-center] a[href]').waitFor({ state: 'detached' });
  assert.doesNotMatch(await a.locator('body').textContent(),/migration-new|55 分钟|46 分/);
  await a.getByLabel('邮箱',{exact:true}).fill('b@example.test');await a.getByLabel('密码',{exact:true}).fill('synthetic-password');
  await a.getByRole('button',{name:'登录',exact:true}).click();await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  await deskTab.reload();
  assert.equal(await deskTab.locator('[data-task-center]').isVisible(), true);
  assert.equal(await taskLink(deskTab).count(), 0);
  assert.equal(await deskTab.locator('[data-task-center] a[href]').count(), 0);
  assert.match(await deskTab.locator('[data-task-center]').textContent(), /未获授权/);
  await deskTab.close();
  await a.goto('/desk/study/');await a.locator('[data-sync]').filter({hasText:'已同步'}).waitFor();
  assert.match(await a.locator('#study-content').textContent(),/10 分钟/);
  assert.equal(materialize(await database.snapshot(userB)).sessions.length,1);
  assert.deepEqual(errors,[]);
  assert.ok(await a.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  console.log('Logout privacy, different-account cache isolation and mobile-width layout verified.');
  await testPrepBrowser({ browser, devices, base, login, database, files, synthetic });
  await testRollingPrepBrowser({ browser, devices, base, login, database, loadLegacyStudy });
  await database.db.query('select desk_private.set_dot_proposal_writes($1,true)',[userA]);
  await testDotBrowser({ browser, devices, base, login, database, userA });
} finally {
  await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await database.db.close();
  if (legacyDir) await rm(legacyDir, { recursive: true, force: true });
}
