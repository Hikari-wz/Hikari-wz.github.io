import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function testDotBrowser({ browser, devices, base, login }) {
  const context = await browser.newContext({ baseURL: base, viewport: { width: 1366, height: 900 }, acceptDownloads: true });
  const mobile = await browser.newContext({ ...devices['iPhone 13'], baseURL: base });
  const first = await context.newPage();
  const second = await mobile.newPage();
  const artifactDir = process.env.ROLLING_PREP_SCREENSHOTS;
  const errors = [];
  let normalReads = 0;
  first.on('request', request => { if (request.url().endsWith('/rpc/desk_snapshot')) normalReads++; });
  for (const page of [first,second]) page.on('pageerror', error => errors.push(error.message));
  const status = page => page.locator('[data-dot-status]');
  const json = page => page.locator('[data-dot-json]').inputValue().then(JSON.parse);
  const button = (page,action) => page.locator(`[data-action="${action}"]`);
  const ready = async page => {
    try { await status(page).filter({ hasText: '已验证云端数据' }).waitFor(); }
    catch (error) { throw new Error('Dot status: ' + (await status(page).allTextContents()).join(' '), { cause: error }); }
  };
  const dotRoute = '/desk/dot/';
  try {
    const html = await readFile('dist-cloud/desk/dot/index.html','utf8');
    assert.doesNotMatch(html, /rolling-target|合成备考任务|sb_publishable_synthetic/);
    await first.goto('/desk/');
    assert.equal(await first.locator('.desk-grid section').count(),4);
    await first.getByRole('link',{name:/进入 Dot Workspace/}).click();
    await first.getByRole('heading',{name:'登录账户'}).waitFor();
    assert.equal(await first.locator('[data-task-id]').count(),0);
    await login(first,'a@example.test',dotRoute,false);
    await ready(first);
    const unbound = await json(first);
    assert.equal(unbound.revision.snapshotId,null);
    assert.equal(unbound.schemaVersion,1);
    assert.equal(unbound.sync.state,'verified');
    assert.equal(unbound.sync.confirmedAt,unbound.generatedAt);
    await button(first,'bind').focus();
    await first.keyboard.press('Enter');
    await first.locator('[data-dot-binding]').filter({hasText:'原规划基线'}).waitFor();
    const original = await json(first);
    assert.ok(original.revision.snapshotId);
    const task = original.prep.tasks.find(item => original.prep.currentTaskIds.includes(item.id));
    assert.ok(task);
    assert.match(await first.locator(`[data-task-id="${task.id}"]:visible`).first().innerText(),new RegExp(task.title.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    const capture = first.waitForEvent('download');
    await button(first,'download').click();
    assert.deepEqual(JSON.parse(await readFile(await (await capture).path(),'utf8')),original);
    await first.evaluate(() => Object.defineProperty(navigator, 'clipboard',{ configurable:true,
      value:{writeText:async text => { sessionStorage.setItem('synthetic-copy',text); }} }));
    await button(first,'copy').click();
    await status(first).filter({hasText:'已复制'}).waitFor();
    assert.deepEqual(JSON.parse(await first.evaluate(() => sessionStorage.getItem('synthetic-copy'))),original);
    await first.evaluate(() => Object.defineProperty(navigator,'clipboard',{ configurable:true,
      value:{writeText:async () => {throw new Error('synthetic denied');}} }));
    await button(first,'copy').click();
    await status(first).filter({hasText:'手动复制'}).waitFor();
    assert.equal(await first.locator('[data-dot-json]').evaluate(area => area.selectionEnd), (await first.locator('[data-dot-json]').inputValue()).length);
    await first.evaluate(() => sessionStorage.removeItem('synthetic-copy'));

    await first.route('**/rest/v1/rpc/desk_dot_read', route => route.fulfill({ status: 400,
      json: { code: 'P0001', details: 'DOT_SNAPSHOT_LIMIT', message: 'synthetic limit' } }));
    first.once('dialog', dialog => dialog.accept());
    await button(first,'bind').click();
    await status(first).filter({ hasText: '50 条有效规划基线上限' }).waitFor();
    assert.match(await first.locator('[data-dot-binding]').innerText(), new RegExp(original.revision.snapshotId));
    assert.deepEqual(await json(first), original);
    assert.ok(await button(first,'refresh').isEnabled());
    await first.unroute('**/rest/v1/rpc/desk_dot_read');

    await button(first,'refresh').click();
    await ready(first);
    assert.equal((await json(first)).revision.snapshotId,null);
    await button(first,'view-original').click();
    assert.deepEqual(await json(first),original);
    await button(first,'view-original').click();
    await first.reload();
    await ready(first);
    assert.match(await first.locator('[data-dot-binding]').innerText(),new RegExp(original.revision.snapshotId));
    assert.equal((await json(first)).revision.snapshotId,null);

    await first.getByText(/^历史明细 · 序号上界/).click();
    await button(first,'history-page').click();
    await first.getByRole('region',{name:'当前历史页'}).waitFor();
    const history = first.waitForEvent('download');
    await button(first,'history-download').click();
    const downloaded = JSON.parse(await readFile(await (await history).path(),'utf8'));
    assert.ok(downloaded.events.length > 0);
    assert.equal(downloaded.upper,(await json(first)).prep.historyUpper);
    assert.ok(downloaded.events.every(row => row.seq <= downloaded.upper));

    await first.route('**/rest/v1/rpc/desk_dot_read',route => route.fulfill({status:503,json:{message:'synthetic outage'}}));
    await button(first,'refresh').click();
    await status(first).filter({hasText:'云端读取失败'}).waitFor();
    assert.equal((await json(first)).sync.confirmedAt,null);
    assert.equal((await json(first)).revision.snapshotId,null);
    assert.ok(await button(first,'bind').isDisabled());
    await first.unroute('**/rest/v1/rpc/desk_dot_read');
    await first.route('**/rest/v1/rpc/desk_dot_read',route => route.fulfill({status:404,
      json:{code:'PGRST202',message:'synthetic old database'}}));
    await button(first,'retry').click();
    await status(first).filter({hasText:'尚未支持 Dot 快照'}).waitFor();
    assert.equal((await json(first)).sync.confirmedAt,null);
    assert.equal((await json(first)).revision.snapshotId,null);
    assert.ok(await button(first,'bind').isDisabled());
    await first.unroute('**/rest/v1/rpc/desk_dot_read');
    await button(first,'retry').click();
    await ready(first);
    await login(second,'b@example.test',dotRoute,false);
    await ready(second);
    const otherAccount = await json(second);
    assert.equal(otherAccount.prep.tasks.length,500);
    assert.ok(otherAccount.prep.tasks.every(item => item.id.startsWith('scale-task-') && item.notes.length === 10_000));
    assert.equal(otherAccount.revision.snapshotId,null);
    await second.getByRole('button',{name:'退出登录',exact:true}).click();
    await second.getByRole('heading',{name:'登录账户'}).waitFor();
    await login(second,'a@example.test',dotRoute,false);
    await ready(second);

    if (artifactDir) await mkdir(artifactDir,{recursive:true});
    for (const [name,page] of [['desktop',first],['mobile',second]]) {
      for (const theme of ['light','dark']) {
        await page.getByLabel('主题偏好').selectOption(theme);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (artifactDir) await page.screenshot({path:join(artifactDir,`dot-${name}-${theme}.jpg`),fullPage:true,quality:80});
      }
    }
    await first.getByRole('button',{name:'退出登录',exact:true}).click();
    await first.getByRole('heading',{name:'登录账户'}).waitFor();
    assert.equal(await first.locator('[data-task-id]').count(),0);
    assert.equal(await first.locator('[data-dot-json]').count(),0);
    assert.equal(normalReads,0);
    assert.deepEqual(errors,[]);
    console.log('Dot browser: unchanged four cards, anonymous protection, shared DTO copy/download, bound refresh, history, outage, logout, account isolation, keyboard and two themes verified.');
  } finally { await context.close(); await mobile.close(); }
}
