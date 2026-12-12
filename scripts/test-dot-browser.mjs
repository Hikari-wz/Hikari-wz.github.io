import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { diff, materialize } from '../src/features/desk/entities.ts';

export async function testDotBrowser({ browser, devices, base, login, database, userA }) {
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
  const installPendingHold = async page => page.evaluate(() => {
    const origTx = IDBDatabase.prototype.transaction;
    let holdNext = false;
    const held = [];
    let completedCount = 0;
    let waitCaptured = null;
    IDBDatabase.prototype.transaction = function (storeNames, mode, ...rest) {
      const tx = origTx.call(this, storeNames, mode, ...rest);
      if (holdNext && this.name === 'hikari-desk-dot-delivery-v1' && (mode === undefined || mode === 'readonly')) {
        holdNext = false;
        const desc = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
        let handler = null;
        let completedEvent = null;
        let released = false;
        Object.defineProperty(tx, 'oncomplete', {
          configurable: true,
          get: () => handler,
          set(fn) {
            handler = fn;
            if (released && completedEvent) fn?.call(tx, completedEvent);
          },
        });
        held.push(() => {
          released = true;
          delete tx.oncomplete;
          if (completedEvent) handler?.call(tx, completedEvent);
          else tx.oncomplete = handler;
        });
        desc.set.call(tx, event => {
          completedEvent = event;
          completedCount += 1;
          if (waitCaptured) { const r = waitCaptured; waitCaptured = null; r(); }
          if (released) handler?.call(tx, event);
        });
      }
      return tx;
    };
    window.__dotPendingHook = {
      holdNext() { holdNext = true; },
      waitCaptured() { return completedCount > 0 ? Promise.resolve() : new Promise(r => { waitCaptured = r; }); },
      releaseAll() {
        completedCount = 0;
        while (held.length) held.shift()();
      },
      restore() { IDBDatabase.prototype.transaction = origTx; delete window.__dotPendingHook; },
    };
  });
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
    const helpLink = first.locator('[data-dot-help]');
    assert.match(await helpLink.getAttribute('href'), /docs\/DOT_WORKFLOW\.md$/);
    assert.equal(await helpLink.getAttribute('rel'), 'noopener noreferrer');
    await helpLink.focus();
    assert.equal(await helpLink.evaluate(el => document.activeElement === el), true);
    assert.equal(await first.locator('[data-dot-summary] details[open]').count(), 0);
    const unbound = await json(first);
    assert.equal(unbound.revision.snapshotId,null);
    assert.equal(unbound.schemaVersion,1);
    assert.equal(await button(first,'handoff').isVisible(),false);
    assert.equal(unbound.sync.state,'verified');
    assert.equal(unbound.sync.confirmedAt,unbound.generatedAt);
    await button(first,'bind').focus();
    await first.keyboard.press('Enter');
    await first.locator('[data-dot-binding]').filter({hasText:'原规划基线'}).waitFor();
    const original = await json(first);
    assert.ok(original.revision.snapshotId);
    const terms = first.locator('[data-dot-controls] select[name=term]');
    await terms.evaluate(select => {
      select.add(new Option('合成其他学期','other-term'));
      select.value = 'other-term';
      select.dispatchEvent(new Event('change',{bubbles:true}));
    });
    for (const action of ['handoff','copy','download']) assert.equal(await button(first,action).isEnabled(),false);
    await terms.selectOption(original.termId);
    const target = first.locator('[data-dot-controls] input[name=target]');
    await target.fill('');
    assert.equal(await button(first,'handoff').isEnabled(),false);
    for (const action of ['copy','download']) assert.equal(await button(first,action).isEnabled(),false);
    await target.fill(original.targetWeek);
    await target.dispatchEvent('change');
    for (const action of ['copy','download']) assert.equal(await button(first,action).isEnabled(),true);
    assert.equal(await button(first,'handoff').isEnabled(),true);
    // Capture the real URLs and delay without shortening their lifetime.
    await first.evaluate(() => {
      const create = URL.createObjectURL, revoke = URL.revokeObjectURL, schedule = window.setTimeout;
      const active = new Set();
      const delays = [];
      let scheduled = false;
      URL.createObjectURL = blob => {
        const url = create(blob);
        active.add(url);
        scheduled = true;
        return url;
      };
      URL.revokeObjectURL = url => {
        active.delete(url);
        sessionStorage.setItem('dot-test-active',String(active.size));
        revoke(url);
      };
      window.setTimeout = (fn,ms,...args) => {
        if (scheduled) { delays.push(ms); scheduled = false; }
        return schedule(fn,ms,...args);
      };
      window.downloadProbe = async () => ({
        delays, readable:await Promise.all([...active].map(async url => (await fetch(url)).ok)),
      });
    });
    const fileDownload = first.waitForEvent('download');
    await button(first,'handoff').click();
    const bundle = JSON.parse(await readFile(await (await fileDownload).path(),'utf8'));
    assert.deepEqual(bundle.snapshot,original);
    // Simulate elapsed monotonic time, not device clock skew. No file should be emitted.
    const downloads = [];
    const recordDownload = file => downloads.push(file);
    first.on('download', recordDownload);
    await first.evaluate(() => {
      const advanced = performance.now() + 8 * 86400000;
      Object.defineProperty(performance,'now',{value:() => advanced,configurable:true});
      try { document.querySelector('[data-action=handoff]').click(); }
      finally { delete performance.now; }
    });
    await first.locator('[data-handoff-info][role=status]').filter({hasText:'原基线已过期'}).waitFor();
    first.off('download',recordDownload);
    assert.equal(downloads.length,0);
    assert.equal(bundle.manifest.tasks,original.prep.tasks.length);
    assert.equal(bundle.proposalTemplate.snapshotId,original.revision.snapshotId);
    const task = original.prep.tasks.find(item => original.prep.currentTaskIds.includes(item.id));
    assert.ok(task);
    assert.match(await first.locator(`[data-task-id="${task.id}"]:visible`).first().innerText(),new RegExp(task.title.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    const capture = first.waitForEvent('download');
    await button(first,'download').click();
    assert.deepEqual(JSON.parse(await readFile(await (await capture).path(),'utf8')),original);
    assert.deepEqual(await first.evaluate(() => window.downloadProbe()),{delays:[30000,30000],readable:[true,true]});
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
    assert.ok(await button(first,'preview-proposal').isVisible());
    await first.unroute('**/rest/v1/rpc/desk_dot_read');

    await button(first,'refresh').click();
    await ready(first);
    assert.equal((await json(first)).revision.snapshotId,null);
    assert.match(await first.locator('[data-handoff-info]').innerText(),/查看原规划快照/);
    assert.ok(await button(first,'handoff').isHidden());
    await button(first,'view-original').click();
    assert.ok(await button(first,'handoff').isVisible());
    assert.deepEqual(await json(first),original);
    await button(first,'view-original').click();
    await first.reload();
    await ready(first);
    assert.equal(await first.evaluate(() => sessionStorage.getItem('dot-test-active')),'0');
    assert.ok(await button(first,'handoff').isHidden());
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

    const proposal = {...bundle.proposalTemplate,summary:'合成跨设备审核',
      operations:[{action:'edit',taskId:'rolling-target',fields:{title:'合成审核后标题'},reason:'合成练习'}]};
    const input = first.locator('[data-proposal-input]');
    const wrongFile = JSON.stringify(bundle);
    await first.locator('[data-proposal-file]').setInputFiles({name:'plan.json',mimeType:'application/json',
      buffer:Buffer.from(wrongFile)});
    await first.waitForFunction(expected => document.querySelector('[data-proposal-input]')?.value === expected,wrongFile);
    await button(first,'preview-proposal').click();
    await first.locator('[data-proposal-preview]').filter({hasText:'这是规划包'}).waitFor();
    assert.equal(await button(first,'save-proposal').count(),0);
    first.once('dialog', dialog => dialog.accept());
    await button(first,'proposal-template').click();
    const template = JSON.parse(await input.inputValue());
    assert.equal(template.schemaVersion,1);
    assert.equal(template.snapshotId,original.revision.snapshotId);
    assert.equal(template.termId,original.termId);
    assert.equal(template.targetWeek,original.targetWeek);
    // Probe 1: stale error pending() read must not overwrite a newer confirmed receipt.
    await installPendingHold(first);
    await first.evaluate(() => window.__dotPendingHook.holdNext());
    await input.fill(JSON.stringify({...proposal,snapshotId:crypto.randomUUID()}));
    await button(first,'preview-proposal').click();
    await first.locator('[data-delivery-state]').filter({hasText:'snapshotId 不一致'}).waitFor();
    await first.evaluate(() => window.__dotPendingHook.waitCaptured());
    const proposalText = JSON.stringify(proposal);
    await first.locator('[data-proposal-file]').setInputFiles({name:'synthetic.json',mimeType:'application/json',
      buffer:Buffer.from(proposalText)});
    await first.waitForFunction(expected => document.querySelector('[data-proposal-input]')?.value === expected, proposalText);
    await button(first,'preview-proposal').click();
    await button(first,'save-proposal').click();
    await first.locator('[data-delivery-state]').filter({hasText:'已核对云端回执'}).waitFor();
    await first.evaluate(async () => {
      window.__dotPendingHook.releaseAll();
      await new Promise(r => setTimeout(r, 0));
      window.__dotPendingHook.restore();
    });
    assert.match(await first.locator('[data-delivery-state]').innerText(), /已核对云端回执/);
    assert.doesNotMatch(await first.locator('[data-delivery-state]').innerText(), /snapshotId 不一致/);
    await button(second,'list-proposals').click();
    await button(second,'open-proposal').click();
    await button(second,'apply-proposal').waitFor();
    if (artifactDir) {
      await mkdir(artifactDir,{recursive:true});
      await second.locator('[data-proposal-detail]').screenshot({path:join(artifactDir,'dot-pending-review.png')});
    }
    const review = second.locator('[data-proposal-detail]');
    assert.match(await review.innerText(), /新标题 · 合成审核后标题/);
    assert.match(await review.innerText(), /原规划快照的负荷/);
    assert.match(await review.innerText(), /读取详情时校内已记 [0-9]+ 分钟/);
    // Reopening a pending proposal from an older response must remove stale approval controls.
    await second.route('**/rest/v1/rpc/desk_dot_proposal', async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.preview.items[0].before;
      await route.fulfill({response,json});
    },{times:1});
    await button(second,'open-proposal').click();
    await review.filter({hasText:'预览数据不完整'}).waitFor();
    assert.equal(await button(second,'apply-proposal').count(),0);
    await button(second,'reject-proposal').waitFor();
    await button(second,'open-proposal').click();
    await button(second,'apply-proposal').waitFor();
    const sent = [];
    second.on('request',req => {
      if(req.url().endsWith('/desk_dot_command')) sent.push(req.postDataJSON().operation_id);
    });
    // Probe 2: stale null pending() from earlier 503 must not hide recover-dot created by newer command failure.
    await installPendingHold(second);
    await second.evaluate(() => window.__dotPendingHook.holdNext());
    await second.route('**/rest/v1/rpc/desk_dot_proposals', route => route.fulfill({status:503,json:{message:'synthetic list-503'}}), {times:1});
    await button(second,'list-proposals').click();
    await second.locator('[data-delivery-state]').filter({hasText:'synthetic list-503'}).waitFor();
    await second.evaluate(() => window.__dotPendingHook.waitCaptured());
    await second.route('**/rest/v1/rpc/desk_dot_command',async route => {
      assert.equal((await route.fetch()).status(),200);
      await route.abort();
    },{times:1});
    second.once('dialog',d => d.accept());
    await button(second,'apply-proposal').click();
    await second.locator('[data-delivery-state]').filter({hasText:'提交结果未知'}).waitFor();
    await button(second,'recover-dot').waitFor({state:'visible'});
    await second.evaluate(async () => {
      window.__dotPendingHook.releaseAll();
      await new Promise(r => setTimeout(r, 0));
      window.__dotPendingHook.restore();
    });
    assert.equal(await button(second,'recover-dot').isVisible(), true);
    assert.match(await second.locator('[data-delivery-state]').innerText(), /提交结果未知/);
    await second.reload();
    await ready(second);
    await button(second,'recover-dot').click();
    await second.locator('[data-delivery-state]').filter({hasText:'已核对云端回执'}).waitFor();
    assert.equal(sent.length,2);
    assert.equal(sent[0],sent[1]);
    assert.equal((await json(second)).prep.tasks.find(t => t.id==='rolling-target').title,'合成审核后标题');
    await button(second,'preview-undo').click();
    await second.getByLabel('撤销理由').fill('合成安全撤销');
    await button(second,'undo-proposal').click();
    await second.locator('[data-delivery-state]').filter({hasText:'已撤销'}).waitFor();
    assert.equal((await json(second)).prep.tasks.find(t => t.id==='rolling-target').title,
      original.prep.tasks.find(t => t.id==='rolling-target').title);
    // Reject flow + committed-but-readback-failed recovery on second device using a fresh binding.
    first.once('dialog', d => d.accept());
    await button(first,'bind').click();
    await ready(first);
    const freshOriginal = await json(first);
    assert.ok(freshOriginal.revision.snapshotId && freshOriginal.revision.snapshotId !== original.revision.snapshotId);
    // Preview an explicit merge into a new task without changing the user's data.
    const destination = crypto.randomUUID();
    const sourceTask = freshOriginal.prep.tasks.find(t => t.id === 'rolling-backlog');
    assert.ok(sourceTask && !sourceTask.done && sourceTask.disposition === 'active');
    assert.ok(!freshOriginal.prep.tasks.some(t => t.mergedInto === sourceTask.id));
    await input.fill(JSON.stringify({...bundle.proposalTemplate, snapshotId:freshOriginal.revision.snapshotId,
      proposalId:crypto.randomUUID(),summary:'合成合并',operations:[
        {action:'create',taskId:destination,week:freshOriginal.targetWeek,courseId:sourceTask.courseId,title:'目标练习',reason:'新建'},
        {action:'merge',taskId:sourceTask.id,targetTaskId:destination,reason:'归并'},
      ]}));
    await button(first,'preview-proposal').click();
    await first.locator('[data-proposal-preview]').filter({hasText:'并入 目标练习 · '+destination}).waitFor();
    // Redacted fields can be inspected, but not saved.
    const urlProposal = {schemaVersion:1, proposalId:crypto.randomUUID(), snapshotId:freshOriginal.revision.snapshotId,
      termId:freshOriginal.termId,targetWeek:freshOriginal.targetWeek,summary:'合成含链接备注提案',
      operations:[{action:'edit',taskId:'rolling-target',fields:{notes:'复习讲义见 https://example.test/calc-notes-ch3'},reason:'附参考链接 https://example.test/ref'}]};
    await input.fill(JSON.stringify(urlProposal));
    await button(first,'preview-proposal').click();
    await first.locator('[data-proposal-preview]').filter({hasText:'此案不可保存'}).waitFor();
    assert.equal(await button(first,'save-proposal').count(),0);
    assert.doesNotMatch(await first.locator('[data-delivery-state]').innerText(), /原快照模拟与云端业务差异不一致/);
    const urlPreviewHtml = await first.locator('[data-proposal-preview]').innerHTML();
    assert.match(urlPreviewHtml, /\[链接或凭据已省略\]/);
    assert.doesNotMatch(urlPreviewHtml, /example\.test\/calc-notes-ch3|example\.test\/ref/);
    await input.fill(JSON.stringify({...urlProposal,proposalId:crypto.randomUUID(),
      operations:[{action:'archive',taskId:sourceTask.id,reason:'https://example.test/reason'}]}));
    await button(first,'preview-proposal').click();
    await first.locator('[data-proposal-preview]').filter({hasText:'此案不可保存'}).waitFor();
    assert.equal(await button(first,'save-proposal').count(),0);
    const rejectProposal = {schemaVersion:1, proposalId:crypto.randomUUID(), snapshotId:freshOriginal.revision.snapshotId,
      termId:freshOriginal.termId,targetWeek:freshOriginal.targetWeek,summary:'合成拒绝与复读恢复',
      operations:[{action:'edit',taskId:'rolling-target',fields:{title:'不应生效的标题'},reason:'合成拒绝测试'}]};
    await input.fill(JSON.stringify(rejectProposal));
    await first.route('**/rest/v1/rpc/desk_dot_preview', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.preview.items[0].after = [null];
      await route.fulfill({response,json});
    },{times:1});
    await button(first,'preview-proposal').click();
    await first.locator('[data-proposal-preview]').filter({hasText:'预览数据不完整'}).waitFor();
    assert.equal(await button(first,'save-proposal').count(),0);
    await button(first,'preview-proposal').click();
    await button(first,'save-proposal').click();
    await first.locator('[data-proposal-detail]').filter({hasText:'合成拒绝与复读恢复'}).waitFor();
    await first.locator('[data-delivery-state]').filter({hasText:'已核对云端回执'}).waitFor();
    await button(second,'list-proposals').click();
    // Emulate detail from a pre-migration pending row. SQL upgrade is covered separately.
    await second.route('**/rest/v1/rpc/desk_dot_proposal',async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.preview.items[0].after[0].title = '[链接或凭据已省略]';
      await route.fulfill({response,json});
    },{times:1});
    await second.getByRole('button',{name:'待审核 · 合成拒绝与复读恢复',exact:true}).click();
    await review.filter({hasText:'无法核对原文'}).waitFor();
    assert.equal(await button(second,'apply-proposal').count(),0);
    assert.doesNotMatch(await review.innerHTML(), /example\.test/);
    await button(second,'reject-proposal').waitFor();
    await second.getByLabel('拒绝理由').fill('合成拒绝理由');
    await second.route('**/rest/v1/rpc/desk_dot_proposal', route => route.fulfill({status:503,json:{message:'synthetic readback outage'}}), {times:1});
    await button(second,'reject-proposal').click();
    await second.locator('[data-delivery-state]').filter({hasText:'服务器已提交，复读失败'}).waitFor();
    await second.reload();
    await ready(second);
    await button(second,'recover-dot').click();
    await second.locator('[data-delivery-state]').filter({hasText:'已拒绝'}).waitFor();
    assert.equal((await json(second)).prep.tasks.find(t => t.id==='rolling-target').title,
      original.prep.tasks.find(t => t.id==='rolling-target').title);

    // Conflict -> stale detection -> refresh & re-bind -> re-draft with long unspaced text -> approve on second device.
    const conflictProposal = {schemaVersion:1, proposalId:crypto.randomUUID(), snapshotId:freshOriginal.revision.snapshotId,
      termId:freshOriginal.termId,targetWeek:freshOriginal.targetWeek,summary:'合成冲突待重拟提案',
      operations:[{action:'edit',taskId:'rolling-target',fields:{title:'冲突前草拟标题'},reason:'合成冲突测试'}]};
    await input.fill(JSON.stringify(conflictProposal));
    await button(first,'preview-proposal').click();
    await button(first,'save-proposal').click();
    await first.locator('[data-proposal-detail]').filter({hasText:'合成冲突待重拟提案'}).waitFor();
    await first.locator('[data-delivery-state]').filter({hasText:'已核对云端回执'}).waitFor();
    const beforeConflictRows = await database.snapshot(userA);
    const conflictNext = materialize(beforeConflictRows);
    const conflictTask = conflictNext.prepTasks.find(t => t.id === 'rolling-target');
    conflictTask.title = '外部并发编辑后的合成标题';
    const conflictDiff = diff(beforeConflictRows, conflictNext);
    await database.as(userA, 'select public.desk_commit_v2($1,$2,$3)', [
      randomUUID(), JSON.stringify(conflictDiff), JSON.stringify({ type: 'manual', actions: [
        { id: conflictDiff[0].id, expected: conflictDiff[0].expected, action: 'edit' },
      ] }),
    ]);
    await button(second,'list-proposals').click();
    await second.getByRole('button',{name:'待审核 · 合成冲突待重拟提案',exact:true}).click();
    await second.locator('[data-proposal-detail]').filter({hasText:'规划依据已改变，请刷新并新建提案'}).waitFor();
    assert.equal(await button(second,'apply-proposal').count(), 0);
    first.once('dialog', d => d.accept());
    await button(first,'bind').click();
    await ready(first);
    const rebound = await json(first);
    assert.ok(rebound.revision.snapshotId && rebound.revision.snapshotId !== freshOriginal.revision.snapshotId);
    const longTitle = '合成长标题_LongUnspacedIdentifier_20261208_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789';
    const redraft = {schemaVersion:1, proposalId:crypto.randomUUID(), snapshotId:rebound.revision.snapshotId,
      termId:rebound.termId,targetWeek:rebound.targetWeek,summary:'合成冲突重拟并批准',
      operations:[{action:'edit',taskId:'rolling-target',fields:{title:longTitle,notes:'长说明验证_'.repeat(24)},reason:'冲突后基于新基线重拟'}]};
    await input.fill(JSON.stringify(redraft));
    await button(first,'preview-proposal').click();
    await button(first,'save-proposal').click();
    await first.locator('[data-proposal-detail]').filter({hasText:'合成冲突重拟并批准'}).waitFor();
    await first.locator('[data-delivery-state]').filter({hasText:'已核对云端回执'}).waitFor();
    await button(second,'list-proposals').click();
    await second.getByRole('button',{name:'待审核 · 合成冲突重拟并批准',exact:true}).click();
    await button(second,'apply-proposal').waitFor();
    second.once('dialog', d => d.accept());
    await button(second,'apply-proposal').click();
    await second.locator('[data-proposal-detail]').filter({hasText:'已执行'}).waitFor();
    await second.locator('[data-delivery-state]').filter({hasText:'已核对云端回执'}).waitFor();
    assert.equal((await json(second)).prep.tasks.find(t => t.id==='rolling-target').title, longTitle);
    console.log('Dot proposal template, file, frozen binding, second-device approval/reject, conflict redraft, lost response/readback recovery and undo verified.');

    if (artifactDir) await mkdir(artifactDir,{recursive:true});
    const layoutChecks = [
      ['desktop', first, { width: 1366, height: 900 }],
      ['tablet', first, { width: 768, height: 1024 }],
      ['mobile-320', second, { width: 320, height: 568 }],
    ];
    for (const [name, page, viewport] of layoutChecks) {
      await page.setViewportSize(viewport);
      for (const theme of ['light', 'dark', 'system']) {
        await page.getByLabel('主题偏好').selectOption(theme);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `Horizontal overflow at ${name} (${viewport.width}px) in ${theme} theme`);
        if (viewport.width === 320) {
          const budget = page.getByRole('region',{name:'每周学习预算'});
          assert.ok(await budget.evaluate(el => el.scrollWidth > el.clientWidth));
          const date = budget.locator('tbody td').first();
          assert.ok(await date.evaluate(el => el.clientWidth >= 110), 'Week dates should not wrap digit by digit');
        }
        if (artifactDir && (theme !== 'system' || name === 'mobile-320')) {
          await page.screenshot({path:join(artifactDir,`dot-${name}-${theme}.jpg`),fullPage:true,quality:80});
        }
      }
    }
    await first.setViewportSize({ width: 1366, height: 900 });
    await second.setViewportSize(devices['iPhone 13'].viewport);
    // Probe 3: in-flight async operation started before refresh() must not pollute post-refresh feedback.
    let releaseStaleList;
    let listInFlight;
    const listHit = new Promise(r => { listInFlight = r; });
    await first.route('**/rest/v1/rpc/desk_dot_proposals', async route => {
      listInFlight();
      await new Promise(r => { releaseStaleList = r; });
      await route.fulfill({status:503,json:{message:'stale-before-refresh-503'}});
    }, {times:1});
    const staleListResponse = first.waitForResponse(
      res => res.url().endsWith('/rpc/desk_dot_proposals') && res.status() === 503
    );
    await button(first,'list-proposals').click();
    await listHit;
    await button(first,'refresh').click();
    await ready(first);
    releaseStaleList();
    await (await staleListResponse).finished();
    await first.evaluate(() => new Promise(r => setTimeout(r, 0)));
    assert.doesNotMatch(await first.locator('[data-delivery-state]').innerText(), /stale-before-refresh-503/);

    // Probe 4a: oversize file, invalid UTF-8 (Chinese error), busy-time file select, and same-name reselection.
    const fileInput = first.locator('[data-proposal-file]');
    await fileInput.setInputFiles({name:'too-big.json',mimeType:'application/json',buffer:Buffer.alloc(262_145, 0x61)});
    await first.locator('[data-delivery-state]').filter({hasText:'文件超过 256 KiB'}).waitFor();
    assert.equal(await fileInput.evaluate(el => el.value), '');
    await fileInput.setInputFiles({name:'bad-utf8.json',mimeType:'application/json',buffer:Buffer.from([0xff, 0xfe, 0x00])});
    await first.locator('[data-delivery-state]').filter({hasText:'不是有效的 UTF-8'}).waitFor();
    assert.doesNotMatch(await first.locator('[data-delivery-state]').innerText(), /TextDecoder/);
    assert.equal(await fileInput.evaluate(el => el.value), '');
    const beforeBusyText = await input.inputValue();
    let releaseBusyList;
    let busyListHitResolve;
    const busyListHit = new Promise(r => { busyListHitResolve = r; });
    await first.route('**/rest/v1/rpc/desk_dot_proposals', async route => {
      busyListHitResolve();
      await new Promise(r => { releaseBusyList = r; });
      await route.continue();
    }, {times:1});
    await button(first,'list-proposals').click();
    await busyListHit;
    assert.equal(await first.locator('[data-delivery-state]').evaluate(el => !!el.closest('[aria-busy=true]')),false);
    await fileInput.setInputFiles({name:'during-busy.json',mimeType:'application/json',buffer:Buffer.from('{"ignored":true}')});
    await first.locator('[data-delivery-state]').filter({hasText:'当前操作尚未完成'}).waitFor();
    assert.equal(await fileInput.evaluate(el => el.value), '');
    assert.equal(await input.inputValue(), beforeBusyText);
    releaseBusyList();
    await first.locator('[data-proposal-list] ul').waitFor();
    const retryText = JSON.stringify({...rejectProposal, proposalId:crypto.randomUUID(), summary:'同名重选成功'});
    await fileInput.setInputFiles({name:'during-busy.json',mimeType:'application/json',buffer:Buffer.from(retryText)});
    await first.waitForFunction(expected => document.querySelector('[data-proposal-input]')?.value === expected, retryText);
    assert.equal(await fileInput.evaluate(el => el.value), '');

    // Probe 4b: held dot.pending() resolving after logout must not leak into signed-out DOM or throw.
    await installPendingHold(first);
    await first.evaluate(() => window.__dotPendingHook.holdNext());
    await button(first,'refresh').click();
    await first.evaluate(() => window.__dotPendingHook.waitCaptured());
    await first.getByRole('button',{name:'退出登录',exact:true}).click();
    await first.getByRole('heading',{name:'登录账户'}).waitFor();
    await first.evaluate(async () => {
      if (!window.__dotPendingHook) return;
      window.__dotPendingHook.releaseAll();
      await new Promise(r => setTimeout(r, 0));
      window.__dotPendingHook.restore();
    });
    assert.equal(await first.locator('[data-task-id]').count(),0);
    assert.equal(await first.locator('[data-dot-json]').count(),0);
    assert.equal(normalReads,0);
    assert.deepEqual(errors,[]);
    console.log('Dot browser: unchanged four cards, anonymous protection, shared DTO copy/download, bound refresh, history, outage, logout, account isolation, keyboard and two themes verified.');
  } finally { await context.close(); await mobile.close(); }
}
