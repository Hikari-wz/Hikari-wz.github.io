import { cloudEnabled, client } from './client.ts';
import { fenceLegacy } from './migration.ts';
import type { SyncState } from './repository.ts';

interface SyncDetail {
  state: SyncState;
  count?: number;
  detail?: string;
}

function appendArrowLink(container: HTMLElement, text: string, href: string) {
  const link = document.createElement('a');
  link.className = 'workbench-text-action';
  link.href = href;
  link.textContent = text;
  const arrow = document.createElement('span');
  arrow.setAttribute('aria-hidden', 'true');
  arrow.textContent = '\u00A0→';
  link.append(arrow);
  container.append(link);
  return link;
}

function withSentenceEnd(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return /[。！？.!?]$/.test(trimmed) ? trimmed : `${trimmed}。`;
}

export async function prepareDesk(root: HTMLElement, content: HTMLElement) {
  if (!cloudEnabled) return;
  const isDataCenter = root.id === 'desk-data' || location.pathname.startsWith('/desk/data');
  root.querySelector('nav')?.setAttribute('inert', '');

  const panel = document.createElement('section');
  panel.className = 'workbench-strip';
  panel.setAttribute('aria-label', '账户与同步状态');

  const signal = document.createElement('span');
  signal.className = 'workbench-signal';
  signal.setAttribute('role', 'status');
  signal.dataset.sync = '';

  const icon = document.createElement('b');
  icon.className = 'workbench-signal-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '◷';

  const label = document.createElement('span');
  label.textContent = '正在检查登录…';
  signal.append(icon, label);

  const account = document.createElement('span');
  account.className = 'workbench-account';
  account.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'workbench-strip-actions';
  if (!isDataCenter) appendArrowLink(actions, '数据中心', '/desk/data/');

  const notice = document.createElement('p');
  notice.className = 'workbench-strip-notice';
  notice.hidden = true;

  panel.append(signal, account, actions, notice);
  content.before(panel);

  const setStripState = (glyph: string, text: string, detailText = '', attention = false) => {
    icon.textContent = glyph;
    label.textContent = text;
    notice.textContent = detailText;
    notice.hidden = !detailText;
    panel.toggleAttribute('data-attention', attention);
  };

  let sessionResult;
  try {
    sessionResult = await client().auth.getSession();
    if (sessionResult.error) throw sessionResult.error;
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法检查登录状态，请检查网络后刷新。';
    setStripState('!', '登录检查失败', withSentenceEnd(message), true);
    throw error;
  }

  const { data } = sessionResult;
  if (!data.session) {
    client().auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' && session) location.reload();
    });
    content.replaceChildren();

    panel.className = 'workbench-login';
    panel.removeAttribute('data-attention');
    panel.setAttribute('aria-label', '登录账户');

    const intro = document.createElement('div');
    intro.className = 'workbench-login-intro';
    const heading = document.createElement('h2');
    heading.textContent = '登录账户';
    const desc = document.createElement('p');
    desc.textContent = '登录后访问统一的私人学习数据。';
    intro.append(heading, desc);
    if (!isDataCenter) appendArrowLink(intro, '数据中心 · 备份本机旧数据', '/desk/data/#legacy');

    const form = document.createElement('form');
    form.className = 'study-form';
    form.innerHTML =
      '<label class="study-field">邮箱<input type="email" name="email" autocomplete="username" required></label>' +
      '<label class="study-field">密码<input type="password" name="password" autocomplete="current-password" required></label>' +
      '<p class="workbench-login-error" role="alert"></p>' +
      '<button class="study-action primary" type="submit">登录</button>';

    form.addEventListener('submit', async event => {
      event.preventDefault();
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      const alert = form.querySelector<HTMLElement>('[role="alert"]')!;
      button.disabled = true;
      alert.textContent = '';
      try {
        const fields = new FormData(form);
        const { error } = await client().auth.signInWithPassword({
          email: String(fields.get('email')),
          password: String(fields.get('password')),
        });
        if (error) throw error;
        location.reload();
      } catch (error) {
        alert.textContent = error instanceof Error ? error.message : '登录失败，请检查邮箱和密码后重试。';
      } finally {
        button.disabled = false;
      }
    });

    panel.replaceChildren(intro, form);
    await new Promise<void>(() => {});
  }

  const srPrefix = document.createElement('span');
  srPrefix.className = 'workbench-sr-only';
  srPrefix.textContent = '当前账号：';
  account.replaceChildren(srPrefix, document.createTextNode(data.session!.user.email ?? '已验证账号'));
  account.hidden = false;

  const logout = document.createElement('button');
  logout.type = 'button';
  logout.className = 'workbench-text-action';
  logout.textContent = '退出登录';
  logout.addEventListener('click', async () => {
    // First hide private data, even if the remote sign-out request cannot complete.
    root.setAttribute('inert', '');
    root.replaceChildren();
    await client().auth.signOut({ scope: 'local' });
    location.reload();
  });
  actions.append(logout);

  const applySync = (sync: SyncDetail) => {
    const count = sync.count ?? 0;
    const rawDetail = sync.detail ? withSentenceEnd(sync.detail) : '';
    switch (sync.state) {
      case 'synced':
        setStripState('✓', '已同步', '', false);
        break;
      case 'pending':
        setStripState(
          '◷',
          count ? `${count} 项待同步` : '待同步',
          (count ? `修改已保存在本设备，云端尚未确认这 ${count} 项操作。` : '修改已保存在本设备，云端尚未确认。') +
            (rawDetail ? ` ${rawDetail}` : ''),
          true,
        );
        break;
      case 'offline':
        setStripState(
          '○',
          count ? '离线 · 使用缓存' : '离线',
          (count
            ? `本设备仍有 ${count} 项待同步。请保留当前浏览器数据，联网后会自动重试。`
            : '当前处于离线状态：如本设备已有缓存将继续使用，首次使用则需联网读取云端；联网后会自动核对。') +
            (rawDetail ? ` ${rawDetail}` : ''),
          true,
        );
        break;
      case 'failed': {
        const parts: string[] = [];
        if (count) parts.push(`本设备仍有 ${count} 项操作待同步，将自动重试。`);
        if (rawDetail) parts.push(rawDetail);
        parts.push(isDataCenter ? '请检查网络，或在下方重试同步。' : '请检查网络，或前往数据中心重试。');
        setStripState('!', '同步失败', parts.join(' '), true);
        break;
      }
      case 'conflict': {
        const parts: string[] = [];
        if (count) parts.push(`本设备有 ${count} 项待同步操作。`);
        if (rawDetail) parts.push(rawDetail);
        parts.push(isDataCenter ? '请先保留队列备份，再处理被阻止的待同步操作。' : '请前往数据中心先保留队列备份，再处理冲突。');
        setStripState('!', '存在冲突', parts.join(' '), true);
        break;
      }
    }
  };

  window.addEventListener('desk-sync', event => {
    const detail = (event as CustomEvent<SyncDetail>).detail;
    if (detail) applySync(detail);
  });

  try { await fenceLegacy(); }
  catch (error) {
    setStripState('!', '旧库检查未完成', error instanceof Error ? error.message : '请关闭旧版窗口后刷新。', true);
    throw error;
  }
  setStripState('◷', '正在读取云端数据…', '', false);

  client().auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || session && session.user.id !== data.session?.user.id) {
      root.setAttribute('inert', '');
      root.replaceChildren();
      location.reload();
    }
  });
  // Clear pages restored from the back-forward cache before displaying a previous account.
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      root.replaceChildren();
      location.reload();
    }
  });
  root.querySelector('nav')?.removeAttribute('inert');
}
