import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { diff, materialize } from '../src/features/desk/entities.ts';
import { userA, userB } from './fixtures/desk-db.mjs';

const route = '/desk/academic/prep/';
const title = '合成备考任务';
const imported = '合成闭卷练习';
const secondTask = '合成回顾任务';
const slowTitle = '合成慢速勾选';
const retryTask = '合成503重试任务';
const retrySecondTask = '合成503第二任务';
const fileBytes = Buffer.from(`# 合成附件

测试正文。

## 题目速查

| 设问 | 来源 | 结构 | 关键词 |
| --- | :---: | --- | ---: |
| 第一题 | 讲义 | **因果** | 分析 \\| 回顾 |
| 第二题 | 附页 | ~~旧思路~~ | 复测 |

3. 第一项
   - 子要点
4. 第二项

- [x] 已检查
- [ ] 待检查

[不安全链接](javascript:alert%281%29)

![禁止外载](https://example.invalid/private.png)

<script>globalThis.prepUnsafe = true</script>

${'测试长文滚动。\n\n'.repeat(45)}
`);

async function addCourseAlias(database, subjectId, name) {
  const rows = await database.snapshot(userA);
  const state = materialize(rows);
  if (!state.academic.aliases.some(alias => alias.subjectId === subjectId && alias.name === name)) {
    state.academic.aliases.push({ subjectId, name });
    await database.commit(userA, randomUUID(), diff(rows, state));
  }
}

function markdownPlan(course, taskTitle, extraTitle = '') {
  return Buffer.from(`# 高等数学期末备考计划

| 字段 | 内容 |
| --- | --- |
| 科目 | ${course} |

## 第 1 周

- [ ] ${taskTitle}
${extraTitle ? `- [ ] ${extraTitle}\n` : ''}`);
}

export async function testPrepBrowser({ browser, devices, base, login, database, files, synthetic }) {
  const contexts = await Promise.all([
    browser.newContext({ ...devices['iPhone 13'], baseURL: base }),
    browser.newContext({ ...devices['iPad Mini'], baseURL: base }),
    browser.newContext({ viewport: { width: 1366, height: 900 }, baseURL: base }),
  ]);
  const errors = [];
  try {
    const [phone, tablet, desktop] = await Promise.all(contexts.map(context => context.newPage()));
    for (const page of [phone, tablet, desktop]) {
      await page.clock.setFixedTime(new Date('2026-11-28T02:00:00Z'));
      page.on('pageerror', error => errors.push(error.message));
      page.on('dialog', dialog => dialog.accept());
      page.setDefaultTimeout(12_000);
    }
    const button = (page, name) => page.getByRole('button', { name, exact: true });
    const link = (page, name) => page.getByRole('link', { name, exact: true });
    const synced = page => page.locator('[data-sync]').filter({ hasText: '已同步' }).waitFor();
    const row = (page, text) => page.getByRole('listitem').filter({ hasText: text });
    await login(phone, 'a@example.test', '/desk/academic/');
    await link(phone, '课程学习与备考中心').click();
    await link(phone, '高等数学').waitFor();
    await link(phone, '大学生心理健康').waitFor();
    assert.equal(new URL(phone.url()).pathname, route);
    await login(tablet, 'a@example.test', route);
    await desktop.route('**/rest/v1/rpc/desk_prep_status', request => request.fulfill({
      status: 404, json: { code: 'PGRST202', message: 'synthetic pre-v2 database' },
    }));
    await login(desktop, 'b@example.test', route);

    await link(phone, '高等数学').click();
    await phone.locator('[data-prep-tab=routes]').waitFor();
    await button(phone, '资料').waitFor();

    const previewPlan = async plan => {
      await phone.locator('[data-import-file]').first().setInputFiles({
        name: '合成计划.md', mimeType: 'text/markdown', buffer: plan,
      });
      const dialog = phone.locator('dialog[open]').filter({ hasText: '确认 Markdown 导入' });
      await dialog.waitFor();
      return dialog;
    };
    let preview = await previewPlan(markdownPlan('大学英语（一）', '合成安全别名任务'));
    assert.equal(await preview.locator('select[name=destinationCourse]').inputValue(), 'school-1');
    await preview.getByText(/准备导入到“大学英语”/).waitFor();
    await button(preview, '取消').click();
    await preview.waitFor({ state: 'detached' });

    preview = await previewPlan(markdownPlan('不存在的合成课程', '合成未匹配任务'));
    await preview.getByText(/来源课程未匹配当前学期的课程/).waitFor();
    assert.equal(await preview.locator('select[name=destinationCourse]').inputValue(), '');
    assert.ok(await button(preview, '确认导入').isDisabled());
    await button(preview, '取消').click();
    await preview.waitFor({ state: 'detached' });

    await addCourseAlias(database, 'school-0', '大学英语（一）');
    await phone.reload();
    await synced(phone);
    preview = await previewPlan(markdownPlan('大学英语（一）', '合成歧义任务'));
    await preview.getByText(/来源课程匹配到多个目标/).waitFor();
    assert.equal(await preview.locator('select[name=destinationCourse]').inputValue(), '');
    assert.ok(await button(preview, '确认导入').isDisabled());
    await button(preview, '取消').click();
    await preview.waitFor({ state: 'detached' });
    console.log('Prep import alias stays unique; unmatched and ambiguous source courses require an explicit destination.');

    await phone.locator('button[data-action=task-add]').first().click();
    await phone.getByLabel('任务标题', { exact: true }).fill(title);
    await phone.locator('dialog[open] form button[type=submit]').click();
    await row(phone, title).waitFor();

    await phone.locator('button[data-action=task-add]').first().click();
    await phone.getByLabel('任务标题', { exact: true }).fill(slowTitle);
    await phone.locator('dialog[open] form button[type=submit]').click();
    await row(phone, slowTitle).waitFor();
    const slowBox = row(phone, slowTitle).getByRole('checkbox');
    const otherBox = row(phone, title).getByRole('checkbox');
    const protectsUnsavedToggle = () => phone.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      return !window.dispatchEvent(event);
    });

    // While the server snapshot is delayed, no outbox row exists and the checkbox must stay unchanged.
    synthetic.snapshotDelayMs = 2_000;
    const preRead = phone.waitForRequest(request => request.url().endsWith('/desk_snapshot'));
    await slowBox.click();
    await preRead;
    await phone.locator('#prep-status').filter({ hasText: '正在保存任务到此设备' }).waitFor();
    assert.ok(await slowBox.isDisabled());
    assert.equal(await slowBox.isChecked(), false);
    assert.ok(await protectsUnsavedToggle());
    await phone.reload();
    await synced(phone);
    assert.equal(await slowBox.isChecked(), false);
    assert.equal(await protectsUnsavedToggle(), false);
    synthetic.snapshotDelayMs = 0;

    // Reproduce the empty-file import and current-week rerender during a delayed write.
    synthetic.commit.delayMs = 4_000;
    await slowBox.click();
    await phone.locator('#prep-status').filter({ hasText: '修改已暂存' }).waitFor();
    assert.ok(await slowBox.isChecked(), 'The new value becomes visible as soon as the local outbox is durable.');
    assert.equal(await protectsUnsavedToggle(), false);
    assert.ok(await slowBox.isDisabled());
    assert.ok(await phone.locator('[data-action=import-open]').isDisabled());
    await phone.locator('[data-import-file]').setInputFiles({
      name: '合成空计划.md', mimeType: 'text/markdown', buffer: Buffer.alloc(0),
    });
    await button(phone, '当前周').click();
    assert.ok(await slowBox.isDisabled());
    assert.ok(await otherBox.isDisabled());
    assert.match(await phone.locator('#prep-status').innerText(), /修改已暂存/);
    await otherBox.click({ force: true });
    await phone.reload();
    await synced(phone);
    assert.ok(await slowBox.isChecked());
    assert.equal(await otherBox.isChecked(), false);

    // An aborted import also restores the controls after the save has finished.
    await phone.locator('[data-import-file]').setInputFiles({
      name: '合成空计划.md', mimeType: 'text/markdown', buffer: Buffer.alloc(0),
    });
    await phone.locator('#prep-status').filter({ hasText: 'Markdown 内容为空' }).waitFor();
    assert.equal(await otherBox.isDisabled(), false);

    await slowBox.click();
    await phone.locator('#prep-status').filter({ hasText: '修改已暂存' }).waitFor();
    assert.ok(await slowBox.isDisabled());
    assert.equal(await slowBox.isChecked(), false);
    await phone.reload();
    await synced(phone);
    assert.equal(await slowBox.isChecked(), false);
    assert.equal(await slowBox.isDisabled(), false);
    synthetic.commit.delayMs = 0;
    console.log('Prep toggles preserve the prior value before IndexedDB, survive reload after acceptance, and stay locked across import/navigation.');

    await tablet.reload();
    await synced(tablet);
    await row(tablet, title).waitFor();
    await row(tablet, title).getByRole('checkbox').click();
    await tablet.locator('#prep-status').filter({ hasText: '任务已完成' }).waitFor();
    await phone.reload();
    await synced(phone);
    assert.ok(await row(phone, title).getByRole('checkbox').isChecked());

    await row(phone, title).locator('[data-action=task-edit]').click();
    await phone.getByLabel('任务标题', { exact: true }).fill(title + '（已编辑）');
    await phone.getByLabel(/所属周/).fill('2026-11-30');
    await phone.locator('dialog[open] form button[type=submit]').click();
    await tablet.reload();
    await synced(tablet);
    assert.equal(await row(tablet, title).count(), 0);
    await button(tablet, '下一周').click();
    await row(tablet, title).waitFor();
    await row(tablet, title).locator('[data-action=task-delete]').click();
    await row(tablet, title).waitFor({ state: 'detached' });
    await tablet.locator('[data-action=week-current]').click();

    const plan = Buffer.from('# 高等数学期末备考计划\n\n## 第 1 周\n\n- [ ] 必做｜合成闭卷练习\n- [ ] 选做｜合成回顾任务\n\n**闭卷验收**　独立作答。\n');
    const selectPlan = () => phone.locator('[data-import-file]').first().setInputFiles({
      name: '合成计划.md', mimeType: 'text/markdown', buffer: plan,
    });
    await phone.reload();
    await synced(phone);
    await selectPlan();
    await phone.locator('dialog[open]').getByText(/独立作答/).first().waitFor();
    for (const item of await phone.locator('dialog[open] [data-import-item]').all()) await item.check();
    await button(phone, '确认导入').click();
    await row(phone, imported).waitFor();
    await row(phone, secondTask).locator('[data-action=task-up]').click();
    await phone.locator('#prep-status').filter({ hasText: '任务顺序已更新' }).waitFor();
    const displayed = await phone.locator('[data-prep-week="2026-11-23"] [data-task-id]').allTextContents();
    const importedOrder = displayed.filter(text => text.includes(imported) || text.includes(secondTask));
    assert.match(importedOrder[0], /合成回顾任务/);
    await row(phone, imported).getByRole('checkbox').click();
    await phone.locator('#prep-status').filter({ hasText: '任务已完成' }).waitFor();
    await tablet.goto(route);
    await synced(tablet);
    assert.ok(await row(tablet, imported).getByRole('checkbox').isChecked());
    await selectPlan();
    await phone.locator('#prep-status').filter({ hasText: /跳过|已存在/ }).or(
      phone.locator('dialog[open]').getByText(/将跳过|已存在/).first(),
    ).first().waitFor();
    assert.equal(await row(phone, imported).getByRole('checkbox').count(), 1);
    assert.ok(await row(phone, imported).getByRole('checkbox').isChecked());

    await phone.keyboard.press('Escape');
    const commitRoute = '**/rest/v1/rpc/desk_commit';
    await phone.route(commitRoute, request => request.fulfill({
      status: 503, json: { message: 'synthetic commit outage' },
    }));
    const retryPlan = markdownPlan('高等数学', retryTask, retrySecondTask);
    await phone.locator('[data-import-file]').first().setInputFiles({
      name: '合成503计划.md', mimeType: 'text/markdown', buffer: retryPlan,
    });
    const retryDialog = phone.locator('dialog[open]').filter({ hasText: '确认 Markdown 导入' });
    await retryDialog.locator('[data-import-item]').last().waitFor();
    for (const item of await retryDialog.locator('[data-import-item]').all()) await item.check();
    await Promise.all([
      phone.waitForResponse(response =>
        response.url().endsWith('/rest/v1/rpc/desk_commit') && response.status() === 503),
      button(retryDialog, '确认导入').click(),
    ]);
    await phone.locator('#prep-status').filter({ hasText: '待同步' }).waitFor();
    assert.doesNotMatch(await phone.locator('#prep-status').innerText(), /已导入/);
    assert.ok(!(await database.snapshot(userA)).some(row => row.kind === 'prepTasks' && row.payload?.title === retryTask));
    await phone.unroute(commitRoute);
    await phone.reload();
    await synced(phone);
    await row(phone, retryTask).waitFor();
    assert.ok((await database.snapshot(userA)).some(row => row.kind === 'prepTasks' && row.payload?.title === retryTask));
    assert.ok((await database.snapshot(userA)).some(row => row.kind === 'prepTasks' && row.payload?.title === retrySecondTask));
    console.log('A 503 import remains unconfirmed in 待同步 state, then succeeds after reload retry.');

    const timerTitle = '合成计时任务与成果';
    await phone.locator('button[data-action=task-add]').first().click();
    await phone.getByLabel('任务标题', { exact: true }).fill(timerTitle);
    await phone.locator('dialog[open] form button[type=submit]').click();
    await row(phone, timerTitle).getByRole('button', { name: '计时', exact: true }).click();
    const strip = page => page.locator('.workbench-strip');
    const timerToggle = (scope, name) => scope.getByRole('button', { name, exact: true });
    await strip(phone).getByText('计时已开始。', { exact: true }).waitFor();
    const startTimer = materialize(await database.snapshot(userA)).timer;
    assert.equal(startTimer.subjectId, 'school-0');
    await row(phone, retryTask).getByRole('button', { name: '计时', exact: true }).click();
    await strip(phone).getByText(/已有一项活动计时/).waitFor();
    assert.equal(materialize(await database.snapshot(userA)).timer.id, startTimer.id);

    const companion = await contexts[0].newPage();
    await companion.clock.setFixedTime(new Date('2026-11-28T02:06:00Z'));
    await companion.goto('/desk/data/');
    await timerToggle(strip(companion), '暂停计时').click();
    await timerToggle(strip(phone), '继续计时').waitFor();
    const prepUrl = phone.url();
    await phone.goto('/desk/academic/');
    await timerToggle(strip(phone), '继续计时').click();
    await timerToggle(strip(companion), '暂停计时').waitFor();
    await phone.goto(prepUrl);

    await button(phone, '资料').click();
    await phone.locator('[data-prep-input=upload]').setInputFiles({
      name: '合成资料.md', mimeType: 'text/markdown', buffer: fileBytes,
    });
    const material = phone.locator('li.prep-material').filter({ hasText: '合成资料.md' });
    await material.getByRole('button', { name: '阅读', exact: true }).waitFor();
    await material.getByRole('button', { name: '阅读', exact: true }).click();
    const reader = phone.getByRole('dialog', { name: '合成资料.md Markdown 阅读器' });
    await reader.getByRole('heading', { name: '合成附件', exact: true }).waitFor();
    const table = reader.getByRole('table');
    assert.equal(await table.getByRole('columnheader').count(), 4);
    assert.equal(await table.locator('tbody tr').count(), 2);
    assert.equal(await table.locator('strong').innerText(), '因果');
    assert.equal(await table.locator('del').innerText(), '旧思路');
    assert.equal(await table.getByRole('cell', { name: '分析 | 回顾' }).count(), 1);
    assert.equal(await table.getByRole('columnheader', { name: '来源' }).evaluate(cell => getComputedStyle(cell).textAlign), 'center');
    assert.equal(await reader.locator('ol[start="3"] > li > ul > li').innerText(), '子要点');
    assert.ok(await reader.getByRole('checkbox', { name: '已勾选' }).isChecked());
    assert.ok(await reader.getByRole('checkbox', { name: '未勾选' }).isDisabled());
    assert.equal(await reader.locator('a[href^="javascript:"], img, script').count(), 0);
    assert.equal(await phone.evaluate(() => globalThis.prepUnsafe), undefined);
    assert.equal(await phone.locator('.prep-materials__status').count(), 0);

    const scroller = reader.locator('.prep-markdown__table');
    assert.ok(await scroller.evaluate(el => el.scrollWidth > el.clientWidth));
    const body = reader.locator('[data-prep-reader-content]');
    assert.ok(await body.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1));
    const header = reader.locator('.prep-materials__viewer-header');
    const headerTop = (await header.boundingBox()).y;
    await body.evaluate(el => { el.scrollTop = 800; });
    assert.ok(await body.evaluate(el => el.scrollTop > 0));
    assert.equal((await header.boundingBox()).y, headerTop);
    await phone.emulateMedia({ colorScheme: 'light' });
    const light = await reader.evaluate(el => getComputedStyle(el).backgroundColor);
    await phone.emulateMedia({ colorScheme: 'dark' });
    assert.notEqual(await reader.evaluate(el => getComputedStyle(el).backgroundColor), light);
    const mobileViewport = phone.viewportSize();
    await phone.setViewportSize({ width: 1366, height: 900 });
    assert.ok((await reader.boundingBox()).width > 850);
    assert.ok(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await phone.setViewportSize(mobileViewport);
    const readerTimer = reader.locator('.workbench-timer');
    const checkWidths = () => phone.evaluate(() => [...document.querySelectorAll(
      '.workbench-strip, .prep-materials__viewer-header, .prep-materials__viewer-header .workbench-timer',
    )].every(node => node.scrollWidth <= node.clientWidth + 1) &&
      document.documentElement.scrollWidth <= innerWidth);
    for (const width of [390, 320]) {
      await phone.setViewportSize({ width, height: 844 });
      for (const [system, manual] of [['light', 'light'], ['light', 'dark'], ['dark', 'light']]) {
        await phone.emulateMedia({ colorScheme: system });
        // Apply the saved theme through the normal storage event while the modal covers the selector.
        await companion.getByLabel('主题偏好').selectOption(manual);
        await phone.waitForFunction(theme => document.documentElement.dataset.theme === theme, manual);
        assert.ok(await checkWidths(), `Active timer overflows at ${width}px in ${system}/${manual}`);
        assert.equal(await readerTimer.locator('[data-timer-clock]').evaluate(el => getComputedStyle(el).fontVariantNumeric), 'tabular-nums');
      }
    }
    await phone.setViewportSize(mobileViewport);
    await phone.emulateMedia({ colorScheme: null });
    await timerToggle(strip(companion), '暂停计时').click();
    await timerToggle(readerTimer, '继续计时').waitFor();
    await timerToggle(readerTimer, '继续计时').click();
    await timerToggle(strip(companion), '暂停计时').waitFor();
    const readerFinish = timerToggle(readerTimer, '结算计时');
    await readerFinish.click();
    const finish = phone.locator('dialog.workbench-timer-dialog');
    const subject = finish.getByLabel('科目或项目');
    await subject.waitFor();
    assert.ok(await subject.evaluate(el => el === document.activeElement));
    assert.equal(await finish.getByLabel('成果或备注').inputValue(), timerTitle);
    assert.ok(await finish.getByRole('checkbox', { name: timerTitle, exact: true }).isChecked());
    assert.equal(await finish.getByRole('checkbox', { name: retryTask, exact: true }).isChecked(), false);
    await subject.selectOption('school-1');
    assert.equal(await finish.getByRole('checkbox', { name: timerTitle, exact: true }).count(), 0);
    await subject.selectOption('school-0');
    await phone.keyboard.press('Escape');
    await finish.waitFor({ state: 'detached' });
    assert.ok(await readerFinish.evaluate(el => el === document.activeElement));
    assert.ok(await reader.isVisible());
    assert.ok(await body.evaluate(el => el.scrollTop > 0));
    await readerFinish.click();
    await finish.getByLabel('学习日期').fill('2026-11-27');
    await finish.getByLabel('实际时长').fill('12');
    await finish.getByLabel('成果或备注').fill('自定义成果');
    await finish.getByRole('button', { name: '保存并去录入成果', exact: true }).click();
    await phone.waitForURL('**/desk/academic/?view=results&subject=school-0&session=' + startTimer.id);
    const result = phone.locator('form[data-form=result]');
    await result.waitFor();
    assert.equal(await result.locator('[name=subjectId]').inputValue(), 'school-0');
    assert.equal(await result.locator('[name=sessionId]').inputValue(), startTimer.id);
    assert.equal(await result.locator('[name=day]').inputValue(), '2026-11-27');
    assert.ok(await result.locator('[name=activity]').inputValue());
    assert.ok(await result.locator('[name=metric]').inputValue());
    const settled = materialize(await database.snapshot(userA));
    assert.equal(settled.timer, null);
    assert.ok(settled.prepTasks.find(task => task.title === timerTitle).done);
    assert.equal(settled.prepTasks.find(task => task.title === retryTask).done, false);
    assert.deepEqual(settled.sessions.find(session => session.id === startTimer.id), {
      id: startTimer.id, day: '2026-11-27', subjectId: 'school-0', minutes: 12, quality: '', note: '自定义成果',
    });
    await result.locator('summary').filter({ hasText: '日期、结果类型与课次' }).click();
    await result.locator('[name=metric]').selectOption('done');
    await result.getByRole('button', { name: '保存', exact: true }).click();
    await phone.locator('[data-academic-status]').filter({ hasText: '已保存' }).waitFor();
    assert.equal(materialize(await database.snapshot(userA)).academic.results.find(item =>
      item.sessionId === startTimer.id)?.day, '2026-11-27');
    await strip(companion).locator('[data-timer-toggle]').waitFor({ state: 'hidden' });
    await companion.close();

    await phone.locator('nav button[data-view=home]').click();
    const academicStart = phone.locator('[data-action=timer-start]');
    const recommended = await academicStart.getAttribute('data-id');
    await academicStart.click();
    const current = phone.locator('[data-action=timer-current]');
    await current.click();
    assert.ok(await timerToggle(strip(phone), '暂停计时').evaluate(el => el === document.activeElement));
    const recommendedTimer = materialize(await database.snapshot(userA)).timer;
    assert.equal(recommendedTimer.subjectId, recommended);

    await phone.goto(prepUrl);
    await button(phone, '资料').click();
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => {
      const offset = pdf.length;
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      return String(offset).padStart(10, '0') + ' 00000 n \n';
    });
    pdf += `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
    await phone.locator('[data-prep-input=upload]').setInputFiles({
      name: '计时合成.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf),
    });
    const pdfMaterial = phone.locator('li.prep-material').filter({ hasText: '计时合成.pdf' });
    await pdfMaterial.locator('[data-prep-action=open-pdf]').click();
    const pdfReader = phone.locator('dialog[data-prep-reader=pdf][open]');
    const pdfTimer = pdfReader.locator('.workbench-timer');
    await timerToggle(pdfTimer, '暂停计时').waitFor();
    await phone.bringToFront();
    const fourHoursLater = recommendedTimer.runningSince + 14_460_000;
    await phone.clock.setFixedTime(new Date(fourHoursLater));
    assert.equal(await phone.evaluate(() => Date.now()), fourHoursLater);
    await pdfTimer.getByText(/已达 4 小时/).waitFor();
    assert.ok(await checkWidths());
    await timerToggle(pdfTimer, '暂停计时').click();
    await timerToggle(pdfTimer, '继续计时').click();
    await timerToggle(pdfTimer, '结算计时').click();
    const corrected = recommended === 'school-1' ? 'school-0' : 'school-1';
    await finish.getByLabel('科目或项目').selectOption(corrected);
    await finish.getByLabel('实际时长').fill('7');
    await finish.getByRole('button', { name: '保存计时记录', exact: true }).click();
    await finish.waitFor({ state: 'detached' });
    assert.ok(await pdfReader.isVisible());
    assert.equal(materialize(await database.snapshot(userA)).sessions.find(item => item.id === recommendedTimer.id)?.subjectId, corrected);
    await pdfReader.getByRole('button', { name: '关闭', exact: true }).click();
    await pdfMaterial.getByRole('button', { name: '删除', exact: true }).click();
    await pdfMaterial.waitFor({ state: 'detached' });
    await phone.clock.setFixedTime(new Date('2026-11-28T02:00:00Z'));
    console.log('Prep timer crosses pages and tabs, settles from both readers, prefills and saves an Academic result, and verifies the next-course action.');

    const download = phone.waitForEvent('download');
    await material.getByRole('button', { name: '下载', exact: true }).click();
    assert.deepEqual(await readFile(await (await download).path()), fileBytes);
    console.log('Markdown uses semantic tables and lists, keeps wide-table scrolling inside the reader, and respects light/dark themes.');

    const guardBytes = Buffer.from('# 删除保护\n\n仅用于验证元数据确认后的文件清理顺序。\n');
    await phone.locator('[data-prep-input=upload]').setInputFiles({
      name: '合成删除保护.md', mimeType: 'text/markdown', buffer: guardBytes,
    });
    let guarded = phone.locator('li.prep-material').filter({ hasText: '合成删除保护.md' });
    await guarded.getByRole('button', { name: '下载', exact: true }).waitFor();
    const filesBeforeGuard = files.size;
    const deletesBeforeGuard = synthetic.storage.requests.filter(request => request.method === 'DELETE').length;
    synthetic.commit.failures = 1;
    await guarded.getByRole('button', { name: '删除', exact: true }).click();
    await guarded.getByRole('button', { name: '继续删除', exact: true }).waitFor();
    assert.equal(
      synthetic.storage.requests.filter(request => request.method === 'DELETE').length,
      deletesBeforeGuard,
      'Storage must not be deleted until the removing metadata is cloud-confirmed.',
    );
    assert.equal(files.size, filesBeforeGuard);
    synthetic.storage.failures.delete = 1;
    await guarded.getByRole('button', { name: '继续删除', exact: true }).click();
    await phone.locator('.prep-materials__status').filter({ hasText: '删除云端文件失败' }).waitFor();
    assert.equal(files.size, filesBeforeGuard);
    await guarded.getByRole('button', { name: '继续删除', exact: true }).click();
    await guarded.waitFor({ state: 'detached' });
    assert.equal(files.size, filesBeforeGuard - 1);
    console.log('Prep file deletion waits for cloud metadata confirmation and resumes cleanly after failure.');

    await desktop.reload();
    await synced(desktop);
    assert.equal(await row(desktop, imported).count(), 0);
    assert.ok(!(await database.snapshot(userB)).some(entry => entry.kind === 'prepTasks' || entry.kind === 'prepMaterials'));
    assert.ok((await database.snapshot(userA)).some(entry => entry.kind === 'prepTasks' && !entry.deleted));
    assert.equal(files.size, 1);
    await material.getByRole('button', { name: '重命名', exact: true }).click();
    const rename = phone.locator('dialog[open]');
    await rename.getByLabel('名称', { exact: true }).fill('合成资料（重命名）');
    await rename.getByRole('button', { name: '保存', exact: true }).click();
    const renamed = phone.locator('li.prep-material').filter({ hasText: '合成资料（重命名）' });
    await renamed.waitFor();

    await tablet.goto('/desk/data/');
    await synced(tablet);
    const backupEvent = tablet.waitForEvent('download');
    await button(tablet, '导出云端业务备份').click();
    const backup = JSON.parse(await readFile(await (await backupEvent).path(), 'utf8'));
    assert.ok(backup.rows.some(item => item.kind === 'prepTasks' && item.payload?.done));
    assert.ok(backup.rows.some(item => item.kind === 'prepMaterials' && item.payload?.name === '合成资料（重命名）'));
    assert.ok(!JSON.stringify(backup).includes('globalThis.prepUnsafe'));

    const liveFile = backup.rows.find(item => item.kind === 'prepMaterials' && !item.deleted && item.payload?.kind === 'file');
    const withDeletion = backup.rows.map(item => item === liveFile
      ? { ...item, deleted: true, payload: null }
      : item);
    const restore = { ...backup, rows: withDeletion, sha256: createHash('sha256').update(JSON.stringify(withDeletion)).digest('hex') };
    await tablet.locator('[data-source]').setInputFiles({
      name: '合成附件墓碑.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(restore)),
    });
    const conflict = tablet.locator('[data-preview] details').filter({ hasText: '请保留云端资料' });
    await conflict.locator('summary').click();
    assert.deepEqual(await conflict.locator('option').evaluateAll(options => options.map(option => option.value)), ['', 'cloud']);
    await conflict.locator('select').selectOption('cloud');
    await button(tablet, '确认合并到云端').click();
    await tablet.locator('[data-message]').filter({ hasText: '云端确认' }).waitFor();
    assert.ok((await database.snapshot(userA)).some(item => item.kind === 'prepMaterials' && item.id === liveFile.id && !item.deleted));
    assert.equal(files.size, 1);

    // Simulate restoring metadata into an account whose object must be supplied separately.
    files.clear();
    await renamed.getByRole('button', { name: '阅读', exact: true }).click();
    await renamed.getByRole('button', { name: '补充缺失文件', exact: true }).waitFor();
    await renamed.getByRole('button', { name: '补充缺失文件', exact: true }).click();
    await phone.locator('[data-prep-input=restore]').setInputFiles({
      name: '合成资料.md', mimeType: 'text/markdown', buffer: fileBytes,
    });
    await phone.getByText('文件已补充到原资料。', { exact: true }).waitFor();
    assert.equal(files.size, 1);
    await renamed.getByRole('button', { name: '删除', exact: true }).click();
    await renamed.waitFor({ state: 'detached' });
    assert.equal(files.size, 0);

    await button(phone, '添加链接').click();
    const linkForm = phone.locator('dialog[open]');
    await linkForm.getByLabel('名称', { exact: true }).fill('合成学习链接');
    await linkForm.getByLabel(/外部链接/).fill('https://example.test/notes');
    await linkForm.getByRole('button', { name: '保存', exact: true }).click();
    const linkItem = phone.locator('li.prep-material').filter({ hasText: '合成学习链接' });
    assert.equal(await linkItem.getByRole('link', { name: '打开', exact: true }).getAttribute('href'), 'https://example.test/notes');

    const largeBytes = Buffer.alloc(24 * 1024 * 1024, 0x61);
    const largeName = '合成24MiB慢速文件.bin';
    synthetic.storage.delayMs.upload = 16_000;
    synthetic.storage.delayMs.download = 16_000;
    const uploadStarted = Date.now();
    await phone.locator('[data-prep-input=upload]').setInputFiles({
      name: largeName, mimeType: 'application/octet-stream', buffer: largeBytes,
    });
    const largeMaterial = phone.locator('li.prep-material').filter({ hasText: largeName });
    await phone.locator('.prep-materials__status').filter({ hasText: '已上传' }).waitFor({ timeout: 45_000 });
    assert.ok([...files.values()].some(file => file.bytes.length === largeBytes.length));
    assert.ok(Date.now() - uploadStarted >= 15_000, 'The synthetic upload must exceed the former 15 second transfer timeout.');
    const downloadStarted = Date.now();
    const largeDownload = phone.waitForEvent('download', { timeout: 45_000 });
    await largeMaterial.getByRole('button', { name: '下载', exact: true }).click();
    const savedLarge = await largeDownload;
    assert.ok(Date.now() - downloadStarted >= 15_000, 'The synthetic download must exceed the former 15 second transfer timeout.');
    const fileHash = bytes => createHash('sha256').update(bytes).digest('hex');
    assert.equal(fileHash(await readFile(await savedLarge.path())), fileHash(largeBytes));
    synthetic.storage.delayMs.upload = 0;
    synthetic.storage.delayMs.download = 0;
    await largeMaterial.getByRole('button', { name: '删除', exact: true }).click();
    await largeMaterial.waitFor({ state: 'detached' });
    console.log('24 MiB upload and download each survive a synthetic 16 second delay and preserve the bytes.');

    await tablet.goto(route);
    await synced(tablet);
    for (const page of [phone, tablet, desktop]) {
      for (const theme of ['light', 'dark']) {
        await page.getByLabel('主题偏好').selectOption(theme);
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
    }
    // Commit a remote edit after the local toggle is queued, before its delayed CAS.
    const remoteRows = await database.snapshot(userA);
    const remoteState = materialize(remoteRows);
    const remoteTask = remoteState.prepTasks.find(task => task.title === slowTitle);
    assert.equal(remoteTask.done, false);
    remoteTask.notes = '合成另一设备编辑';
    synthetic.commit.delayMs = 2_000;
    await row(tablet, slowTitle).getByRole('checkbox').click();
    await tablet.locator('[data-sync]').filter({ hasText: '待同步' }).waitFor();
    await database.commit(userA, randomUUID(), diff(remoteRows, remoteState));
    await tablet.locator('#prep-status').filter({ hasText: '同步存在冲突' }).waitFor();
    assert.doesNotMatch(await tablet.locator('#prep-status').innerText(), /任务已完成/);
    const remoteAfter = materialize(await database.snapshot(userA)).prepTasks.find(task => task.id === remoteTask.id);
    assert.deepEqual(remoteAfter, remoteTask);
    console.log('CAS conflict preserves the remote task and never reports the pending toggle as complete.');
    await row(tablet, imported).locator('[data-action=task-delete]').click();
    await tablet.locator('#prep-status').filter({ hasText: /操作未完成.*冲突/ }).waitFor();
    assert.ok((await database.snapshot(userA)).some(item => !item.deleted && item.payload?.title?.includes(imported)));
    console.log('With an existing conflict, a rejected deletion reports an error and preserves the task.');

    assert.deepEqual(errors, []);
    console.log('Prep cloud browser: shared tasks, safe import matching, slow saves, retryable failures, guarded materials and long transfers verified.');
  } finally {
    synthetic.snapshotDelayMs = 0;
    synthetic.commit.failures = 0;
    synthetic.commit.delayMs = 0;
    synthetic.storage.failures.delete = 0;
    synthetic.storage.delayMs.upload = 0;
    synthetic.storage.delayMs.download = 0;
    await Promise.all(contexts.map(context => context.close()));
  }
}

export async function testRollingPrepBrowser({ browser, devices, base, login, database, loadLegacyStudy }) {
  const { mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { localClock, monday, shiftDay } = await import('../src/features/study/time.ts');
  const artifactDir = process.env.ROLLING_PREP_SCREENSHOTS;
  if (artifactDir) await mkdir(artifactDir, { recursive: true });
  const context = await browser.newContext({ baseURL: base, viewport: { width: 1366, height: 900 } });
  const mobile = await browser.newContext({ ...devices['iPhone 13'], baseURL: base });
  const legacy = await browser.newContext({ ...devices['iPhone 13'], baseURL: base, acceptDownloads: true });
  const desktop = await context.newPage();
  const phone = await mobile.newPage();
  const oldStudy = await legacy.newPage();
  for (const page of [desktop, phone, oldStudy]) page.setDefaultTimeout(15_000);
  desktop.on('dialog', dialog => dialog.accept());
  const synced = page => page.locator('[data-sync]').filter({ hasText: '已同步' }).waitFor();
  const currentRows = () => database.snapshot(userA);
  const cmd = async (changes, command, id = randomUUID()) => (await database.as(userA,
    'select public.desk_commit_v2($1,$2,$3) as data',
    [id, JSON.stringify(changes), JSON.stringify(command)])).rows[0].data;
  const seed = await currentRows();
  const state = materialize(seed);
  const term = state.academic.terms.find(item => item.id === state.academic.currentTerm) ?? state.academic.terms[0];
  const today = localClock(Date.now(), state.settings.timezone).day;
  const week = monday(today);
  const oldWeek = shiftDay(week, -21);
  const nextWeek = shiftDay(week, 7);
  term.from = term.from < oldWeek ? term.from : oldWeek;
  term.through = term.through > nextWeek ? term.through : shiftDay(nextWeek, 6);
  const scope = { termId: term.id, courseId: 'school-0' };
  const seedTask = (id, title, executionWeek, position) => ({
    id, ...scope, title, notes: '', week: executionWeek, done: false, position,
  });
  const paths = ['/desk/study/', '/desk/academic/', route, '/desk/data/'];
  const taskPairs = paths.map((_, index) => [
    seedTask('rolling-valid-' + index, '合成计时有效项 ' + index, week, 200 + index * 2),
    seedTask('rolling-skip-' + index, '合成计时失效项 ' + index, week, 201 + index * 2),
  ]);
  const backlog = seedTask('rolling-backlog', '合成跨周补学任务', oldWeek, 100);
  const archive = seedTask('rolling-archive', '合成归档任务', week, 101);
  const merge = seedTask('rolling-merge', '合成重复练习', week, 102);
  const mergeTarget = seedTask('rolling-target', '合成保留练习', week, 103);
  const protectedDone = { ...seedTask('rolling-completed', '合成保留完成位', week, 1), done: true };
  const offlineTask = seedTask('rolling-offline', '合成旧版离线勾选', week, 104);
  (state.prepTasks ??= []).push(backlog, archive, merge, mergeTarget, protectedDone, offlineTask, ...taskPairs.flat());
  const offlineTimer = { id: randomUUID(), subjectId: scope.courseId, day: today,
    startedAt: Date.now() - 180_000, elapsedMs: 180_000, runningSince: null };
  state.timer = offlineTimer;
  await database.commit(userA, randomUUID(), diff(seed, state));

  const detail = route + '?' + new URLSearchParams({ term: scope.termId, course: scope.courseId, week });
  const button = (page, title) => page.getByRole('button', { name: title, exact: true });
  const task = (page, id) => page.locator('[data-task-id="' + id + '"]:visible');
  try {
    const useNewBuild = await loadLegacyStudy();
    try {
      await login(oldStudy, 'a@example.test', '/desk/study/');
      await oldStudy.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await oldStudy.reload();
      await synced(oldStudy);
      await oldStudy.locator('[data-timer-finish]:visible').first().click();
      const legacyDialog = oldStudy.locator('dialog[open]');
      await legacyDialog.getByRole('checkbox', { name: offlineTask.title }).check();
      await legacy.setOffline(true);
      await button(legacyDialog, '保存计时记录').click();
      await legacyDialog.waitFor({ state: 'hidden' });
    } finally {
      useNewBuild();
    }

    await database.db.query('select desk_private.enable_rolling_prep($1)', [userA]);
    const archivedOfflineTask = (await currentRows()).find(row => row.id === offlineTask.id);
    const offlineReason = '合成离线期间归档';
    await cmd([{ ...archivedOfflineTask, expected: archivedOfflineTask.version, payload: {
      ...archivedOfflineTask.payload, reason: offlineReason, disposition: 'archived',
    } }], { type: 'manual', actions: [{ id: offlineTask.id, expected: archivedOfflineTask.version,
      action: 'archive', reason: offlineReason }] });
    await legacy.setOffline(false);
    await oldStudy.evaluate(() => window.dispatchEvent(new Event('online')));
    await oldStudy.locator('[data-sync]').filter({ hasText: '冲突' }).waitFor();
    assert.equal(materialize(await currentRows()).sessions.some(session => session.id === offlineTimer.id), false);
    const recovery = await legacy.newPage();
    recovery.setDefaultTimeout(15_000);
    recovery.on('dialog', dialog => dialog.accept());
    await recovery.goto('/desk/data/');
    await recovery.locator('[data-sync]').filter({ hasText: '冲突' }).waitFor();
    const downloaded = recovery.waitForEvent('download');
    await recovery.locator('[data-outbox]').click();
    const outbox = await downloaded;
    const outboxFile = await outbox.path();
    const exported = JSON.parse(await readFile(outboxFile, 'utf8'));
    assert.equal(exported.cache.pending.length, 1);
    assert.ok(exported.cache.pending[0].changes.some(row => row.id === offlineTimer.id && row.kind === 'sessions'));
    await recovery.locator('[data-discard]').locator('xpath=ancestor::details[1]').locator('summary').click();
    await recovery.locator('[data-discard]').click();
    await synced(recovery);
    await recovery.locator('input[data-source]').setInputFiles(outboxFile);
    await button(recovery, '确认恢复计时').click();
    await recovery.locator('[data-message]').filter({ hasText: '云端已确认学习记录' }).waitFor();
    assert.equal(materialize(await currentRows()).sessions.filter(session => session.id === offlineTimer.id).length, 1);
    await oldStudy.evaluate(() => window.dispatchEvent(new Event('online')));
    await synced(oldStudy);
    await button(oldStudy, '快速补录').click();
    const quickEntry = oldStudy.locator('form[data-form=session]');
    await quickEntry.getByLabel('科目或项目').selectOption('school-0');
    await quickEntry.getByLabel('实际时长').fill('17');
    await button(quickEntry, '保存学习记录').click();
    await oldStudy.locator('#study-status').filter({ hasText: '学习记录已保存' }).waitFor();
    console.log('Cache-first baseline Study PWA: pure Study write, mixed offline 22023, export and upgraded timer recovery verified.');

    await login(desktop, 'a@example.test', detail);
    await login(phone, 'a@example.test', detail);
    const poolSummary = desktop.locator('summary').filter({ hasText: /^待补学池（/ });
    const pool = poolSummary.locator('..');
    await poolSummary.click();
    assert.equal(await pool.locator('[data-task-id=rolling-backlog]').count(), 1);
    await pool.locator('[data-task-id=rolling-backlog]').getByRole('button', { name: '结转' }).click();
    const move = desktop.locator('dialog[open]');
    await move.getByLabel('新执行周（周一）').fill(nextWeek);
    await move.getByLabel('原因').fill('合成结转理由');
    await button(move, '确认结转').click();
    await move.waitFor({ state: 'hidden' });
    const moved = materialize(await currentRows()).prepTasks.find(item => item.id === backlog.id);
    assert.equal(moved.week, nextWeek);
    assert.equal(moved.originalWeek, oldWeek);
    assert.equal(moved.originBasis, 'observed');

    await button(task(desktop, archive.id), '归档').click();
    const archiveDialog = desktop.locator('dialog[open]');
    await archiveDialog.getByLabel('原因').fill('合成归档理由');
    await button(archiveDialog, '确认归档').click();
    await archiveDialog.waitFor({ state: 'hidden' });
    assert.match(await task(desktop, archive.id).innerText(), /已归档/);

    await button(task(desktop, merge.id), '合并').click();
    const mergeDialog = desktop.locator('dialog[open]');
    await mergeDialog.getByLabel('保留的任务').selectOption(mergeTarget.id);
    await mergeDialog.getByLabel('原因').fill('合成合并理由');
    await button(mergeDialog, '确认合并').click();
    await mergeDialog.waitFor({ state: 'hidden' });
    assert.match(await task(desktop, merge.id).innerText(), /已合并/);

    const protectedBefore = (await currentRows()).find(row => row.id === protectedDone.id);
    await button(desktop, '整理本周排序').click();
    await desktop.locator('#prep-status').filter({ hasText: '本周排序已整理' }).waitFor();
    assert.deepEqual((await currentRows()).find(row => row.id === protectedDone.id), protectedBefore);

    const markup = (notes, done) => Buffer.from(`# 高等数学期末备考计划

| id | week | type | title | scope | status | notes |
| --- | --- | --- | --- | --- | --- | --- |
| | W1 | 新学 | 合成来源、练习 | 章节一 | ${done ? '已完成' : '待办'} | ${notes} |
`);
    const chooseMarkdown = (notes, done) => desktop.locator('[data-import-file]').setInputFiles({
      name: 'rolling-synthetic.md', mimeType: 'text/markdown', buffer: markup(notes, done),
    });
    await chooseMarkdown('合成初版说明', false);
    const importDialog = desktop.locator('dialog[open]');
    await importDialog.locator('[data-import-item]').first().check();
    await button(importDialog, '确认导入').click();
    await importDialog.waitFor({ state: 'hidden' });
    const importedTask = materialize(await currentRows()).prepTasks.find(item => item.title === '合成来源、练习');
    assert.ok(importedTask?.sourceKey);
    await button(task(desktop, importedTask.id), '编辑').click();
    await importDialog.getByLabel('任务标题', { exact: true }).fill('合成已改标题练习');
    await button(importDialog, '保存').click();
    await importDialog.waitFor({ state: 'hidden' });
    await button(task(desktop, importedTask.id), '改期').click();
    await importDialog.getByLabel('新执行周（周一）').fill(nextWeek);
    await importDialog.getByLabel('原因').fill('合成改期理由');
    await button(importDialog, '确认改期').click();
    await importDialog.waitFor({ state: 'hidden' });
    const importedRow = (await currentRows()).find(item => item.id === importedTask.id);
    await cmd([{ ...importedRow, expected: importedRow.version, payload: { ...importedRow.payload, done: true } }],
      { type: 'manual', actions: [{ id: importedTask.id, expected: importedRow.version, action: 'complete' }] });
    await desktop.reload();
    await synced(desktop);
    await chooseMarkdown('合成新版说明，生成不同来源键', false);
    await desktop.locator('#prep-status').filter({ hasText: '跳过' }).waitFor();
    const importedAgain = materialize(await currentRows()).prepTasks.filter(item =>
      [importedTask.title, '合成已改标题练习'].includes(item.title));
    assert.equal(importedAgain.length, 1);
    assert.equal(importedAgain[0].id, importedTask.id);
    assert.equal(importedAgain[0].done, true);
    assert.equal(importedAgain[0].sourceKey, importedTask.sourceKey);

    await desktop.locator('[data-import-file]').setInputFiles({
      name: 'rolling-titles.md', mimeType: 'text/markdown',
      buffer: markdownPlan('高等数学', '合成 C 练习', '合成 C++ 练习'),
    });
    await importDialog.locator('[data-import-item]').nth(1).waitFor();
    for (const option of await importDialog.locator('[data-import-item]').all()) await option.check();
    await button(importDialog, '确认导入').click();
    await importDialog.waitFor({ state: 'hidden' });
    const titles = materialize(await currentRows()).prepTasks.map(item => item.title);
    assert.ok(titles.includes('合成 C 练习') && titles.includes('合成 C++ 练习'));

    for (const [label, page] of [['desktop', desktop], ['mobile', phone]]) {
      await page.reload();
      await synced(page);
      await page.getByText('历史与执行统计', { exact: true }).click();
      await page.getByText(/全部执行 \d+\/\d+/).waitFor();
      for (const theme of ['light', 'dark']) {
        await page.getByLabel('主题偏好').selectOption(theme);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (artifactDir) await page.screenshot({ path: join(artifactDir, `rolling-prep-${label}-${theme}.jpg`),
          fullPage: true, quality: 80 });
      }
    }

    for (const [index, pathname] of paths.entries()) {
      const [valid, stale] = taskPairs[index];
      const rows = await currentRows();
      const next = materialize(rows);
      next.timer = { id: randomUUID(), subjectId: scope.courseId, day: today,
        startedAt: Date.now() - 180_000, elapsedMs: 180_000, runningSince: null };
      await database.commit(userA, randomUUID(), diff(rows, next));
      await desktop.goto(pathname);
      await synced(desktop);
      await desktop.locator('[data-timer-finish]:visible').first().click();
      const dialog = desktop.locator('dialog[open]');
      await dialog.getByRole('checkbox', { name: valid.title }).check();
      await dialog.getByRole('checkbox', { name: stale.title }).check();
      assert.equal(await dialog.getByRole('checkbox', { name: archive.title }).count(), 0);
      const fresh = (await currentRows()).find(row => row.id === stale.id);
      const reason = '合成并发归档';
      await cmd([{ ...fresh, expected: fresh.version, payload: {
        ...fresh.payload, reason, disposition: 'archived',
      } }], { type: 'manual', actions: [{ id: stale.id, expected: fresh.version, action: 'archive', reason }] });
      await button(dialog, '保存计时记录').click();
      await dialog.waitFor({ state: 'hidden' });
      const final = materialize(await currentRows());
      assert.equal(final.sessions.filter(session => session.id === next.timer.id).length, 1);
      assert.equal(final.timer, null);
      assert.equal(final.prepTasks.find(item => item.id === valid.id).done, true);
      assert.equal(final.prepTasks.find(item => item.id === stale.id).done, false);
      assert.equal((await database.db.query(
        "select count(*)::int as count from desk_private.prep_events where user_id=$1 and task_id=$2 and action='timerFinish'",
        [userA, valid.id])).rows[0].count, 1);
    }
    console.log('Rolling Prep browser: lifecycle, history, desktop/mobile light/dark and stale selections on all four workbenches verified.');

    // Preserve a real pending Prep edit, then prove that only independent Study
    // writes can pass it after the server has explicitly reported the pause.
    await desktop.goto(detail);
    await synced(desktop);
    const rpcV2 = '**/rest/v1/rpc/desk_commit_v2';
    await desktop.route(rpcV2, route => route.fulfill({ status: 503, json: { message: 'synthetic offline' } }));
    await button(task(desktop, mergeTarget.id), '编辑').click();
    const edit = desktop.locator('dialog[open]');
    await edit.getByLabel('任务标题', { exact: true }).fill('合成待同步编辑');
    await button(edit, '保存').click();
    await edit.waitFor({ state: 'hidden' });
    await desktop.locator('#prep-status').filter({ hasText: '待同步' }).waitFor();
    const pendingCommands = () => desktop.evaluate(userId => new Promise((resolve, reject) => {
      const request = indexedDB.open('hikari-desk-commands-v2', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const read = request.result.transaction('accounts').objectStore('accounts').get(userId);
        read.onerror = () => { request.result.close(); reject(read.error); };
        read.onsuccess = () => { request.result.close(); resolve(read.result?.pending ?? []); };
      };
    }), userA);
    const [held] = await pendingCommands();
    assert.equal(held.command.type, 'manual');
    await desktop.unroute(rpcV2);
    await database.db.query('select desk_private.set_rolling_prep_writes($1,false)', [userA]);

    await desktop.goto('/desk/study/');
    const studyNav = desktop.getByRole('navigation', { name: '学习工作台导航' });
    await button(studyNav, '概览').click();
    await button(desktop, '快速补录').click();
    const quick = desktop.locator('form[data-form=session]');
    await quick.getByLabel('科目或项目').selectOption('school-0');
    await quick.getByLabel('实际时长').fill('19');
    await button(quick, '保存学习记录').click();
    await desktop.locator('#study-status').filter({ hasText: '学习记录已保存' }).waitFor();
    await button(studyNav, '计划').click();
    const budget = desktop.locator('form[data-form=plan]');
    await budget.locator('[name=d0]').fill('129');
    await button(desktop, '保存周计划').click();
    await desktop.locator('#study-status').filter({ hasText: '快照已保存' }).waitFor();
    assert.deepEqual(await pendingCommands(), [held]);

    const beforePausedTimer = await currentRows();
    const timerDraft = materialize(beforePausedTimer);
    const pausedTimer = { id: randomUUID(), subjectId: scope.courseId, day: today,
      startedAt: Date.now() - 180_000, elapsedMs: 180_000, runningSince: null };
    timerDraft.timer = pausedTimer;
    await database.commit(userA, randomUUID(), diff(beforePausedTimer, timerDraft));
    await desktop.goto('/desk/data/');
    await desktop.locator('[data-timer-finish]:visible').first().click();
    const pausedDialog = desktop.locator('dialog[open]');
    const dependent = pausedDialog.getByRole('checkbox', { name: mergeTarget.title });
    await dependent.check();
    await button(pausedDialog, '保存计时记录').click();
    await pausedDialog.getByRole('alert').filter({ hasText: '依赖尚未同步' }).waitFor();
    assert.deepEqual(await pendingCommands(), [held]);
    assert.equal(materialize(await currentRows()).timer.id, pausedTimer.id);
    await dependent.uncheck();
    let settledOnce = false;
    await desktop.route(rpcV2, async route => {
      const request = route.request().postDataJSON();
      if (request.command.type !== 'timerFinish') return route.continue();
      if (settledOnce) return route.fulfill({ status: 503, json: { message: 'synthetic dropped reply' } });
      const response = await route.fetch();
      assert.ok(response.ok());
      settledOnce = true;
      return route.abort();
    });
    await button(pausedDialog, '保存计时记录').click();
    await pausedDialog.waitFor({ state: 'hidden' });
    const [original, settlement] = await pendingCommands();
    assert.deepEqual(original, held);
    assert.equal(settlement.command.type, 'timerFinish');
    assert.equal(materialize(await currentRows()).sessions.filter(row => row.id === pausedTimer.id).length, 1);
    const download = desktop.waitForEvent('download');
    await desktop.locator('[data-outbox]').click();
    const downloadedOutbox = await download;
    const downloadedPath = await downloadedOutbox.path();
    const envelope = JSON.parse(await readFile(downloadedPath, 'utf8'));
    assert.equal(envelope.accountId, userA);
    assert.deepEqual(envelope.commands.pending, [held, settlement]);
    const openDiscard = desktop.locator('[data-discard]').locator('xpath=ancestor::details[1]').locator('summary');
    await openDiscard.click();
    await desktop.locator('[data-discard]').click();
    await synced(desktop);
    assert.deepEqual(await pendingCommands(), []);
    await desktop.unroute(rpcV2);

    const input = desktop.locator('input[data-source]');
    const selectOutbox = file => input.setInputFiles({ name: 'rolling-outbox.json',
      mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
    await selectOutbox({ ...envelope, accountId: userB });
    await desktop.locator('[data-message]').filter({ hasText: '属于其他账号' }).waitFor();
    await input.setInputFiles(downloadedPath);
    await desktop.getByRole('heading', { name: '待同步请求恢复预览' }).waitFor();
    assert.deepEqual(await pendingCommands(), []);
    await button(desktop, '确认恢复待同步请求').click();
    await desktop.locator('[data-message]').filter({ hasText: '已保留 1 项待同步请求' }).waitFor();
    assert.deepEqual(await pendingCommands(), [held]);
    assert.equal(materialize(await currentRows()).sessions.filter(row => row.id === pausedTimer.id).length, 1);
    await database.db.query('select desk_private.set_rolling_prep_writes($1,true)', [userA]);
    await desktop.locator('[data-retry]').click();
    await desktop.locator('[data-message]').filter({ hasText: '已完成云端核对与同步重试' }).waitFor();
    await synced(desktop);
    assert.deepEqual(await pendingCommands(), []);
    const applied = (await currentRows()).find(row => row.id === mergeTarget.id);
    assert.equal(applied.payload.title, '合成待同步编辑');
    assert.equal(applied.version, held.changes[0].expected + 1);

    await input.setInputFiles(downloadedPath);
    await button(desktop, '确认恢复待同步请求').click();
    await desktop.locator('[data-message]').filter({ hasText: '云端已确认全部待同步请求' }).waitFor();
    assert.deepEqual((await currentRows()).find(row => row.id === mergeTarget.id), applied);
    const conflicting = { ...held, id: randomUUID() };
    await selectOutbox({ ...envelope, commands: { pending: [conflicting] } });
    await button(desktop, '确认恢复待同步请求').click();
    await desktop.locator('[data-message]').filter({ hasText: '云端报告冲突' }).waitFor();
    assert.deepEqual(await pendingCommands(), [conflicting]);
    await desktop.locator('[data-discard]').click();
    await synced(desktop);
    console.log('Paused queue: Study session and budget succeed, dependent timer is refused, independent settlement commits once. V2 export, discard, preview, receipt replay and CAS conflict preserve original requests.');

    const restoredSession = randomUUID();
    const businessRows = await currentRows();
    businessRows.push({ kind: 'sessions', id: restoredSession, ordinal: 999, version: 1, deleted: false,
      payload: { id: restoredSession, day: today, subjectId: scope.courseId, quality: '',
        minutes: 37, note: '合成备份学习记录' } });
    const eventCount = async () => (await database.db.query(
      'select count(*)::int as count from desk_private.prep_events where user_id=$1', [userA])).rows[0].count;
    const historyCount = await eventCount();
    await desktop.goto('/desk/data/');
    await synced(desktop);
    await desktop.locator('[data-source]').setInputFiles({ name: 'rolling-cloud-synthetic.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({
        format: 'hikari-desk-cloud', version: 1, schema: 2, businessRows,
        sha256: createHash('sha256').update(JSON.stringify(businessRows)).digest('hex'),
        auditAttachments: [{ kind: 'prep_events', actor: 'forged', approved: true, receipt: 'forged' }],
      })),
    });
    await button(desktop, '确认合并到云端').click();
    await desktop.locator('[data-message]').filter({ hasText: '云端确认' }).waitFor();
    assert.equal(materialize(await currentRows()).sessions.filter(session => session.id === restoredSession).length, 1);
    assert.equal(await eventCount(), historyCount);
    console.log('Schema-2 browser restore merged business rows and left uploaded audit claims out of the ledger.');

    const scaleRows = await database.snapshot(userB);
    const scale = materialize(scaleRows);
    if (!scale.academic.terms.length) {
      scale.academic.terms.push(structuredClone(term));
      scale.academic.currentTerm = term.id;
      for (const course of term.courses) {
        const subject = state.subjects.find(item => item.id === course.subjectId);
        if (subject && !scale.subjects.some(item => item.id === subject.id)) scale.subjects.push(subject);
      }
    }
    scale.prepTasks = Array.from({ length: 500 }, (_, position) => ({
      ...seedTask('scale-task-' + position, '合成规模任务', week, position),
      termId: scale.academic.terms[0].id, notes: 'x'.repeat(10_000),
    }));
    await database.commit(userB, randomUUID(), diff(scaleRows, scale));
    await database.db.query('select desk_private.enable_rolling_prep($1)', [userB]);
    const sizeContext = await browser.newContext({ baseURL: base });
    try {
      const dataPage = await sizeContext.newPage();
      await login(dataPage, 'b@example.test', '/desk/data/');
      const storedRows = () => dataPage.evaluate(userId => new Promise((resolve, reject) => {
        const db = indexedDB.open('hikari-desk-cloud-v1', 1);
        db.onerror = () => reject(db.error);
        db.onsuccess = () => {
          const request = db.result.transaction('accounts').objectStore('accounts').get(userId);
          request.onerror = () => { db.result.close(); reject(request.error); };
          request.onsuccess = () => {
            db.result.close();
            resolve(JSON.stringify(request.result.rows));
          };
        };
      }), userB);
      const before = await storedRows();
      await database.db.query(`
        insert into desk_private.prep_events
          (user_id,seq,item_index,operation_id,task_id,term_id,course_id,action,accepted_at,planning_timezone,after_state)
        select e.user_id,series.seq,0,gen_random_uuid(),e.task_id,e.term_id,e.course_id,'edit',e.accepted_at,e.planning_timezone,e.after_state
        from generate_series(2,5001) series(seq)
        join desk_private.prep_events e on e.user_id=$1 and e.seq=1 and e.item_index=(series.seq-2)%500
      `, [userB]);
      await database.db.query('update desk_private.prep_coverage set last_seq=5001 where user_id=$1', [userB]);
      await dataPage.reload();
      await synced(dataPage);
      assert.equal(await storedRows(), before);
      console.log('500 tasks, 5,000 added events: unchanged business rows in browser IndexedDB (%d JSON bytes).', Buffer.byteLength(before));
    } finally { await sizeContext.close(); }
  } finally {
    await Promise.all([context.close(), mobile.close(), legacy.close()]);
  }
}
