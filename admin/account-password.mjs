export function installPasswordChange({ onSignedOut }) {
  const menu = document.querySelector('.account-menu');
  const loginForm = document.querySelector('#login-form');
  const notice = document.createElement('p');
  notice.className = 'account-password-notice';
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  loginForm.querySelector('button[type="submit"]').before(notice);
  loginForm.addEventListener('submit', () => { notice.hidden = true; notice.textContent = ''; });
  const dialog = document.createElement('dialog');
  dialog.id = 'password-dialog';
  dialog.className = 'password-dialog';
  dialog.setAttribute('aria-labelledby', 'password-title');
  dialog.innerHTML = `<header class="password-header"><h2 id="password-title">修改密码</h2><button type="button" data-password-close aria-label="关闭修改密码">×</button></header>
    <form id="password-form"><p class="password-hint">修改成功后，总后台和商家后台都需要重新登录。</p>
      <fieldset class="password-fields"><label>原密码<input type="password" name="currentPassword" autocomplete="current-password" required maxlength="500"></label>
        <label>新密码<input type="password" name="newPassword" autocomplete="new-password" required minlength="8" maxlength="128" aria-describedby="password-length"><small id="password-length">8–128 位，建议使用较长的密码。</small></label>
        <label>确认新密码<input type="password" name="confirmPassword" autocomplete="new-password" required minlength="8" maxlength="128"></label></fieldset>
      <p id="password-error" class="password-error" role="alert"></p>
      <div class="password-actions"><button type="button" data-password-close>取消</button><button type="submit" class="password-primary">保存新密码</button></div></form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('#password-error');
  const submit = form.querySelector('[type="submit"]');
  let busy = false;
  const signedOut = message => {
    dialog.close();
    menu.open = false;
    onSignedOut();
    loginForm.elements.password.value = '';
    document.querySelector('#login-error').textContent = '';
    notice.textContent = message;
    notice.hidden = false;
    loginForm.elements.password.focus();
  };
  menu.querySelector('[data-change-password]').addEventListener('click', () => {
    menu.open = false;
    form.reset();
    error.textContent = '';
    dialog.showModal();
    form.elements.currentPassword.focus();
  });
  document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
  for (const button of dialog.querySelectorAll('[data-password-close]')) button.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { form.reset(); error.textContent = ''; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    event.stopPropagation();
    if (busy) return;
    error.textContent = '';
    const input = Object.fromEntries(new FormData(form));
    if (input.newPassword !== input.confirmPassword) { error.textContent = '两次新密码不一致'; form.elements.confirmPassword.focus(); return; }
    if (input.newPassword === input.currentPassword) { error.textContent = '新密码不能与原密码相同'; form.elements.newPassword.focus(); return; }
    busy = true;
    form.querySelector('fieldset').disabled = true;
    for (const button of dialog.querySelectorAll('button')) button.disabled = true;
    submit.textContent = '正在保存…';
    try {
      const response = await fetch('/api/admin/change-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(15000) });
      const result = await response.json();
      if (response.status === 401) { signedOut('登录已过期，请重新登录。'); return; }
      if (!response.ok) throw new Error(result.message || '修改失败，请重试');
      signedOut('密码已修改，请使用新密码重新登录。');
    } catch (failure) {
      error.textContent = failure.name === 'TimeoutError' || failure.name === 'TypeError'
        ? '连接中断。请重试；若原密码已失效，请使用新密码登录。' : failure.message;
      form.elements.currentPassword.value = '';
    } finally {
      busy = false;
      form.querySelector('fieldset').disabled = false;
      for (const button of dialog.querySelectorAll('button')) button.disabled = false;
      submit.textContent = '保存新密码';
    }
  });
}
