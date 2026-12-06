/* Local, synthetic scenes. No SDK, persistence, credentials, or file access. */
const params = new URLSearchParams(location.search);
const view = params.get('view') || 'desk';
const hostNames = { study: '学习工作台', academic: '学业中心', prep: '课程学习与备考中心' };
const state = params.get('state') || 'synced';
const guest = ['guest', 'login-error'].includes(state);
const page = document.querySelector('#page');
const themeSelect = document.querySelector('.theme-control select');
const theme = params.get('theme');
themeSelect.value = ['light','dark'].includes(theme) ? theme : 'system';
document.documentElement.dataset.theme = themeSelect.value;
themeSelect.onchange = () => {
  const next = new URL(location.href);
  next.searchParams.set('theme', themeSelect.value);
  location.replace(next);
};
function url(target, scenario = state) {
  return 'preview.html?' + new URLSearchParams({view: target, state: scenario, theme: themeSelect.value});
}
const shapes = {
  plan: 'M4 5h16v16H4zM8 2v6m8-6v6M4 10h16m-12 4h3',
  book: 'M12 6.3C8.7 4.3 5.6 4.1 2 5.1v13.3c3.7-1 6.8-.7 10 1.5 3.2-2.2 6.3-2.5 10-1.5V5.1c-3.6-1-6.7-.8-10 1.2Zm0 0v13.6',
  task: 'm3 6 2 2 3-4m3 2h9M3 13l2 2 3-4m3 2h9',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M9 13h6'
};
function glyph(name) {
  return '<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+shapes[name]+'"/></svg>';
}
function action(text, id, style = '') {
  return '<button type="button" class="act '+style+'" data-demo="'+id+'">'+text+'</button>';
}
function intro(title, description, desk = false) {
  const above = desk ? '<div class="eyebrow"><span></span>Desk</div>' : '<a class="crumb" href="'+url('desk')+'">← Desk</a>';
  return '<header class="intro '+(desk?'':'compact')+'">'+above+'<h1>'+title+'</h1><p>'+description+'</p></header>';
}
function tool(title, en, icon, desc, target) {
  return '<section class="tool"><div class="tool-head">'+glyph(icon)+'<i lang="en">'+en+'</i></div><h2>'+title+'</h2><p>'+desc+'</p><a class="act primary" href="'+url(target)+'">打开'+title+' →</a></section>';
}
function desk() {
  const optional = guest ? '' : '<section class="tool-row">'+glyph('task')+'<div><h2>待办中心</h2><p>集中查看和管理群通知中的待办。</p></div><button class="text-act" data-demo="external">打开待办中心（新标签页）↗</button></section>';
  return intro('个人工作台','为日常学习和个人项目留一处可以随时回来的地方。',true)+
    '<div class="deck">'+tool('学习工作台','Study','plan','分配一周的学习时间，记录投入，回顾掌握的知识与完成的项目。','study')+
    tool('学业中心','Academic','book','安排课内复习，记录阶段成果，查看每周投入与下一步。','academic')+'</div>'+
    '<div class="tools-secondary">'+optional+'<section class="tool-row">'+glyph('archive')+'<div><h2>数据中心</h2><p>管理账户、迁移原浏览器的数据，保存本地与云端备份。</p></div><a class="text-act" href="'+url('data')+'">进入数据中心 →</a></section></div>';
}
const states = {
  synced: ['✓','已同步',''],
  reading: ['◷','正在读取云端…','等待读取结果，尚未确认同步完成。'],
  pending: ['◷','2 项待同步','修改已保存在本设备。云端尚未确认这两项操作。'],
  offline: ['○','离线 · 使用缓存','本设备仍有 2 项待同步。请保留当前浏览器的数据，联网后再核对结果。'],
  failed: ['!','同步失败','连接中断，2 项操作仍待同步。请检查网络，或在数据中心重试。'],
  first: ['!','首次读取失败','首次使用需要联网读取云端。本设备还没有已初始化的缓存。'],
  conflict: ['!','同步冲突','本设备有 2 项待同步操作。云端记录版本已变化，请先保留队列备份，再处理冲突。']
};
function strip(self) {
  const [icon,label,detail] = states[state] || states.synced;
  const center = self ? '' : '<a class="text-act" href="'+url('data')+'">数据中心 →</a>';
  return '<section class="strip '+(detail?'attention':'')+'" aria-label="账户与同步状态"><span class="signal" role="status"><b aria-hidden="true">'+icon+'</b>'+label+'</span><span class="account">demo@example.org</span><div class="strip-actions">'+center+'<a class="text-act" href="'+url(view,'guest')+'">退出登录</a></div>'+(detail?'<p class="notice">'+detail+'</p>':'')+'</section>';
}
function login(self) {
  return '<section class="login"><div><h2>登录账户</h2><p>登录后访问此账户的私人学习数据。</p>'+
    (self?'':'<a class="text-act" href="'+url('data','guest')+'">数据中心 · 备份本机旧数据 →</a>')+
    '</div><form><label>邮箱<input type="email" value="demo@example.org" readonly></label><label>密码<input type="password" value="synthetic" readonly></label><p role="alert">'+(state==='login-error'?'登录失败，请检查邮箱和密码后重试。':'')+'</p><button type="submit" class="act primary">登录</button></form></section>';
}
function chapter(name,en,body,id='') {
  return '<section class="chapter" id="'+id+'"><header><h2>'+name+'</h2><p lang="en">'+en+'</p></header><div>'+body+'</div></section>';
}
function row(title,desc,control) {
  return '<div class="item"><div><h3>'+title+'</h3><p>'+desc+'</p></div>'+control+'</div>';
}
function cloudBackup() {
  return row('当前账户的云端快照','含备考任务、资料元数据和删除标记。附件本体需在备考资料页逐份下载，本机未同步修改另存队列。',action('导出云端备份','cloud','primary'));
}
const localBackup = () => row('原浏览器的旧数据','浏览器与主屏幕 App 分开保存。请在每个原环境分别导出，原始记录会保留。',action('导出原始旧数据','legacy'));
const queueBackup = () => row('本设备的缓存与队列','保留当前账户在本机的缓存和待同步操作，可作为文件来源逐项预览。',action('导出缓存与队列','queue'));
function migration() {
  const blocked = ['pending','offline','failed','conflict','first','reading'].includes(state);
  return '<p>逐份选择旧 v1/v2、原始备份、云端备份或队列文件。先核对新增、重复、删除和冲突，再决定写入当前账户。</p><div class="row-actions"><button class="act" data-demo="preview" '+(blocked?'disabled':'')+'>选择来源文件…</button><small>JSON · 最大 64 MiB</small></div>'+
    (blocked?'<p class="note">需先成功读取云端并处理完本机队列，才能生成合并预览。</p>':'')+
    '<div id="merge"></div>';
}
function recovery() {
  return '<div class="risk"><details '+(state==='conflict'?'open':'')+'><summary>处理被阻止的待同步操作</summary><p>此操作将导出队列，待你确认后清除本设备的待同步修改并重新读取云端。要恢复其中的修改，需保留队列文件，再从「迁移与合并」预览导入。</p><div class="row-actions">'+action('导出并放弃待同步修改','discard','danger')+'</div></details></div>';
}
function data() {
  const header = intro('数据中心','管理当前账户的学习数据，在原设备与云端之间核对、备份与迁移。');
  const nav = '<nav class="row-actions" aria-label="返回工具"><a class="text-act" href="'+url('study')+'">学习工作台 →</a><a class="text-act" href="'+url('academic')+'">学业中心 →</a></nav>';
  if(guest) return header+login(true)+chapter('本机备份','Local archive',localBackup(),'legacy')+nav;
  return header+strip(true)+chapter('备份来源','Archives',cloudBackup()+queueBackup()+localBackup(),'archives')+
    chapter('迁移与合并','Migration',migration(),'migration')+
    chapter('同步与恢复','Recovery','<div class="item"><div><h3>重新读取并重试同步</h3><p>核对当前账户的云端状态与本设备队列。</p></div>'+action('重试同步','retry')+'</div>'+recovery(),'recovery')+nav;
}
function host() {
  const title = hostNames[view];
  const sections = {study:['当前学习阶段','快速补录'],academic:['下一步','查看课程'],prep:['本周任务','查看学习路线']};
  return intro(title,'')+(guest?login(false):strip(false)+
    (state==='first'?'':'<section class="box"><h2 class="block-title">'+sections[view][0]+'</h2><div class="row-actions">'+action(sections[view][1],'context')+'</div></section>'));
}
page.innerHTML = view==='data'?data():Object.hasOwn(hostNames,view)?host():desk();
document.title = (document.querySelector('h1')?.textContent || '工作台')+' · 合成原型';
page.querySelector('form')?.addEventListener('submit',event=>{
  event.preventDefault();
  location.href=url(view,'synced');
});
const feedback = document.createElement('p');
feedback.className='feedback';
feedback.setAttribute('role','status');
const messages = {
  cloud:'原型反馈：云端 JSON 的导出范围见本行说明。请另存附件及队列。',
  queue:'原型反馈：此处生成当前账户在本机的缓存与队列备份。',
  legacy:'原型反馈：此处生成当前浏览器的原始备份，请确认下载文件已保存。',
  retry:'原型反馈：实际操作将尝试读取并同步，结果以仓库事件为准。',
  external:'此为获授权的合成工具入口，正式页面在新标签页打开。',
  context:'此处仅展示业务入口与状态条的相对位置。'
};
function showPreview() {
  document.querySelector('#merge').innerHTML='<section class="sample"><h3>合并预览</h3><p>来源：示例备份.json · 新增 0 项，确认删除 0 项，重复 0 项，未解决冲突 1 项。学习记录 1 → 1 条。</p><div class="fields"><label>同一条学习记录：云端 30 分钟，来源 45 分钟<select id="choice"><option value="">请选择</option><option>保留云端</option><option>使用来源值</option><option>保留两条学习记录</option></select></label><p id="effect">确认前，请先选择这一条记录的处理方式。</p></div><div class="row-actions"><button class="act danger" id="apply" data-demo="apply" disabled>确认合并到云端</button>'+action('取消预览','cancel')+'</div></section>';
  const choice=document.querySelector('#choice');
  choice.focus();
  choice.onchange=()=>{
    document.querySelector('#apply').disabled=!choice.value;
    document.querySelector('#effect').textContent=['确认前，请先选择这一条记录的处理方式。','保留云端现有的 1 条、30 分钟。','来源值将替换此条云端记录：1 条、45 分钟。保留原备份以便核对。','合并后将有 2 条记录，共 75 分钟。'][choice.selectedIndex];
    document.querySelector('.sample > p').textContent=choice.value?'来源：示例备份.json · 此项冲突已作选择，可再次选择或取消预览。':'来源：示例备份.json · 未解决冲突 1 项。';
  };
}
page.addEventListener('click',event=>{
  const control=event.target.closest('[data-demo]');
  if(!control) return;
  const id=control.dataset.demo;
  if(id==='preview') return showPreview();
  if(id==='cancel'||id==='apply'){
    document.querySelector('#merge').textContent=id==='apply'?'合成预览已结束。实际写入须等待云端确认。':'';
    page.querySelector('[data-demo="preview"]').focus();
    return;
  }
  if(id==='discard' || id==='discard-confirm'){
    if(id==='discard'){
      if(document.querySelector('#discard-confirmation')) return;
      control.parentElement.insertAdjacentHTML('afterend','<div id="discard-confirmation" class="sample"><h3>确认队列备份已保存？</h3><p>继续将放弃本设备待同步修改并重读云端。恢复这些修改需要刚导出的文件。</p><div class="row-actions">'+action('取消','keep')+action('确认放弃本设备修改','discard-confirm','danger')+'</div></div>');
      page.querySelector('[data-demo="keep"]').focus();
    } else {
      document.querySelector('#discard-confirmation').textContent='原型反馈：此步骤演示确认边界。请用已保存的队列文件预览需要保留的修改。';
    }
    return;
  }
  if(id==='keep'){document.querySelector('#discard-confirmation').remove();page.querySelector('[data-demo="discard"]').focus();return;}
  feedback.textContent=messages[id] || '';
  control.closest('.item,.tool-row,.box')?.after(feedback);
});
