import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { startManagedM1Stack, type ManagedM1Stack } from './helpers/m1-stack.js';

const testDbUrl = process.env.ABI_E2E_DB_URL?.trim();

function makePassword(prefix: string): string {
  return `${prefix}!${randomBytes(6).toString('hex')}9A`;
}

async function loginViaApi(
  request: APIRequestContext,
  baseUrl: string,
  username: string,
  password: string,
): Promise<{ accessToken: string; refreshCookie: string }> {
  const res = await request.post(`${baseUrl}/api/v1/auth/login`, {
    data: { username, password },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { data: { accessToken: string } };
  const setCookie = res.headers()['set-cookie'] ?? '';
  const match = setCookie.match(/abi_refresh_token=[^;]+/);
  expect(match, 'login must set abi_refresh_token HttpOnly cookie').toBeTruthy();
  return {
    accessToken: body.data.accessToken,
    refreshCookie: match![0],
  };
}

async function loginViaUi(
  page: Page,
  baseUrl: string,
  username: string,
  password: string,
): Promise<void> {
  await page.goto(`${baseUrl}/login`);
  await page.locator('#login-username').fill(username);
  await page.locator('#login-password').fill(password);
  await page.locator('form button[type="submit"]').click();
}

const ZH_CONTEXT_OPTIONS = { locale: 'zh-CN' } as const;

test.describe.serial('M1 full-stack acceptance (real PG 18 + API + Web)', () => {
  test.skip(
    !testDbUrl,
    'ABI_E2E_DB_URL must be set to an isolated empty PostgreSQL 18 database to run M1 acceptance E2E.',
  );

  let stack: ManagedM1Stack;

  const adminUsername = 'admin_e2e';
  const adminDisplayName = 'Admin E2E';
  const adminPassword = makePassword('Adm');

  const wrongBootstrapToken = `wrong-${randomBytes(12).toString('hex')}`;
  const wrongLoginPassword = makePassword('Bad');

  const localViewerUsername = 'local_viewer';
  const localViewerDisplayName = 'Local Viewer';
  const localViewerPassword = makePassword('Vwr');

  const invitedUsername = 'invited_viewer';
  const invitedDisplayName = 'Invited Viewer';
  const invitedPassword = makePassword('Inv');

  let capturedInviteUrl = '';
  let capturedInviteToken = '';
  let deniedTraceId = '';

  const allSecrets = [
    wrongBootstrapToken,
    adminPassword,
    wrongLoginPassword,
    localViewerPassword,
    invitedPassword,
  ];

  test.beforeAll(async () => {
    if (!testDbUrl) return;
    stack = await startManagedM1Stack(testDbUrl);
  });

  test.afterAll(async () => {
    if (stack) {
      await stack.stop();
    }
  });

  test('1. uninitialized instance routes to /setup, rejects wrong token without echo, bootstraps Admin, and locks /setup permanently', async ({
    browser,
    request,
  }) => {
    const statusBefore = await request.get(`${stack.baseUrl}/api/v1/setup/status`);
    expect(statusBefore.status()).toBe(200);
    expect((await statusBefore.json()).data).toEqual({ initialized: false });

    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();

    await page.goto(stack.baseUrl);
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.getByRole('heading', { name: '首次实例初始化' })).toBeVisible();

    // Wrong bootstrap token rejected without echoing token anywhere.
    await page.locator('#setup-bootstrap-token').fill(wrongBootstrapToken);
    await page.locator('#setup-username').fill(adminUsername);
    await page.locator('#setup-display-name').fill(adminDisplayName);
    await page.locator('#setup-password').fill(adminPassword);
    await page.locator('#setup-confirm-password').fill(adminPassword);
    await page.locator('form button[type="submit"]').click();

    await expect(page.getByRole('alert')).toBeVisible();
    const bodyAfterWrong = await page.locator('body').innerText();
    expect(bodyAfterWrong).not.toContain(wrongBootstrapToken);
    expect(bodyAfterWrong).not.toContain(adminPassword);
    await expect(page).toHaveURL(/\/setup$/);

    // Valid bootstrap token creates first Admin and lands in /workspace.
    await page.locator('#setup-bootstrap-token').fill(stack.bootstrapToken);
    await page.locator('form button[type="submit"]').click();

    await expect(page).toHaveURL(/\/workspace$/);
    await expect(page.getByRole('heading', { name: '对话工作台' })).toBeVisible();

    // Access token must remain in memory only (never stored in Web Storage).
    const storageDump = await page.evaluate(() => ({
      local: Object.entries(window.localStorage),
      session: Object.entries(window.sessionStorage),
    }));
    const serializedStorage = JSON.stringify(storageDump);
    expect(serializedStorage).not.toContain('eyJ');
    expect(serializedStorage).not.toContain(stack.bootstrapToken);
    expect(serializedStorage).not.toContain(adminPassword);

    // Re-visiting /setup redirects back into workspace.
    await page.goto(`${stack.baseUrl}/setup`);
    await expect(page).toHaveURL(/\/workspace$/);

    // Submitting bootstrap API again permanently returns 409 CONFLICT without echoing token.
    const repeatRes = await request.post(`${stack.baseUrl}/api/v1/setup/bootstrap`, {
      data: {
        bootstrapToken: stack.bootstrapToken,
        username: 'attacker_admin',
        displayName: 'Attacker',
        password: makePassword('Atk'),
      },
    });
    expect(repeatRes.status()).toBe(409);
    const repeatText = await repeatRes.text();
    expect(repeatText).toContain('CONFLICT');
    expect(repeatText).not.toContain(stack.bootstrapToken);

    await context.close();
  });

  test('2. wrong credentials login is refused and recorded in Access Audit without leaking password', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();

    await loginViaUi(page, stack.baseUrl, adminUsername, wrongLoginPassword);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    expect(await page.locator('body').innerText()).not.toContain(wrongLoginPassword);

    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
    const auditRes = await request.get(
      `${stack.baseUrl}/api/v1/audit/access?username=${encodeURIComponent(adminUsername)}&outcome=denied`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } },
    );
    expect(auditRes.status()).toBe(200);
    const auditText = await auditRes.text();
    const auditBody = JSON.parse(auditText) as {
      data: { items: Array<{ usernameAttempted: string; outcome: string }> };
    };
    expect(auditBody.data.items.length).toBeGreaterThanOrEqual(1);
    expect(auditText).not.toContain(wrongLoginPassword);

    await context.close();
  });

  test('3. Admin creates local Viewer and one-time Invitation; invitee activates, lands on /pages, and reuse fails', async ({
    browser,
    request,
  }) => {
    const adminCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const adminPage = await adminCtx.newPage();
    await loginViaUi(adminPage, stack.baseUrl, adminUsername, adminPassword);
    await expect(adminPage).toHaveURL(/\/workspace$/);

    // Create local restricted user with Viewer role.
    await adminPage.goto(`${stack.baseUrl}/settings/users`);
    await adminPage.getByRole('button', { name: '新建用户' }).click();
    const createUserForm = adminPage.getByTestId('create-user-form');
    await createUserForm.locator('#create-user-username').fill(localViewerUsername);
    await createUserForm.locator('#create-user-displayname').fill(localViewerDisplayName);
    await createUserForm.locator('#create-user-password').fill(localViewerPassword);
    await createUserForm.getByLabel('Viewer').check();
    await createUserForm.locator('button[type="submit"]').click();

    await expect(adminPage.getByText('用户已创建')).toBeVisible();
    await expect(adminPage.getByText(localViewerUsername)).toBeVisible();

    // Create one-time Invitation with Viewer role.
    await adminPage.getByRole('button', { name: '邀请链接' }).click();
    await adminPage.getByRole('button', { name: '生成邀请链接' }).click();
    const createInvForm = adminPage.getByTestId('create-invitation-form');
    await createInvForm.getByLabel('Viewer').check();
    await createInvForm.locator('#inv-suggested-username').fill(invitedUsername);
    await createInvForm.locator('#inv-note').fill('M1 E2E Invite');
    await createInvForm.locator('button[type="submit"]').click();

    const inviteAlert = adminPage.getByTestId('one-time-invite-alert');
    await expect(inviteAlert).toBeVisible();
    const fullInviteText = (await inviteAlert.locator('code').innerText()).trim();
    expect(fullInviteText).toContain('/invite/');
    capturedInviteUrl = fullInviteText;
    capturedInviteToken = fullInviteText.split('/invite/')[1]!;
    expect(capturedInviteToken.length).toBeGreaterThanOrEqual(16);

    // Reloading the page must NEVER echo the plaintext invitation token again.
    await adminPage.reload();
    await adminPage.getByRole('button', { name: '邀请链接' }).click();
    await expect(adminPage.getByTestId('one-time-invite-alert')).toHaveCount(0);
    await expect(adminPage.getByText('M1 E2E Invite')).toBeVisible();
    expect(await adminPage.locator('body').innerText()).not.toContain(capturedInviteToken);

    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
    const invListRes = await request.get(`${stack.baseUrl}/api/v1/invitations`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    expect(invListRes.status()).toBe(200);
    expect(await invListRes.text()).not.toContain(capturedInviteToken);

    // Invitee activates account using the one-time link and lands on /pages (Viewer default).
    const inviteeCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const inviteePage = await inviteeCtx.newPage();
    await inviteePage.goto(capturedInviteUrl);
    await expect(inviteePage.getByRole('heading', { name: '接受邀请并激活账号' })).toBeVisible();
    await expect(inviteePage.locator('#invite-username')).toHaveValue(invitedUsername);

    await inviteePage.locator('#invite-display-name').fill(invitedDisplayName);
    await inviteePage.locator('#invite-password').fill(invitedPassword);
    await inviteePage.locator('#invite-confirm-password').fill(invitedPassword);
    await inviteePage.locator('form button[type="submit"]').click();

    await expect(inviteePage).toHaveURL(/\/pages$/);
    await expect(inviteePage.getByRole('heading', { name: '分析页面' })).toBeVisible();
    await expect(inviteePage.getByText(invitedDisplayName)).toBeVisible();

    // Refresh cookie restores invitee session seamlessly.
    await inviteePage.reload();
    await expect(inviteePage).toHaveURL(/\/pages$/);
    await expect(inviteePage.getByText(invitedDisplayName)).toBeVisible();

    // Reusing the same invitation link must fail in UI and API.
    const reuseCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const reusePage = await reuseCtx.newPage();
    await reusePage.goto(capturedInviteUrl);
    await expect(reusePage.getByText('邀请链接不可用')).toBeVisible();
    await reuseCtx.close();

    const reuseApiRes = await request.post(
      `${stack.baseUrl}/api/v1/auth/invitations/${capturedInviteToken}/accept`,
      {
        data: {
          username: 'duplicate_invitee',
          displayName: 'Duplicate',
          password: makePassword('Dup'),
        },
      },
    );
    expect(reuseApiRes.status()).toBeGreaterThanOrEqual(400);

    await inviteeCtx.close();
    await adminCtx.close();
  });

  test('4. custom Role & Resource Grant enforce consistent navigation, 403 denied audit, and live revocation without force-logout', async ({
    browser,
    request,
  }) => {
    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
    const adminCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const adminPage = await adminCtx.newPage();
    await loginViaUi(adminPage, stack.baseUrl, adminUsername, adminPassword);
    await expect(adminPage).toHaveURL(/\/workspace$/);

    // Admin creates custom role via UI with page.view + audit.read.
    await adminPage.goto(`${stack.baseUrl}/settings/roles`);
    await adminPage.getByRole('button', { name: '新建自定义角色' }).click();
    await adminPage.locator('#create-role-code').fill('e2e_auditor');
    await adminPage.locator('#create-role-name').fill('E2E Auditor');
    await adminPage.locator('#create-role-desc').fill('Read-only pages and audit logs');
    await adminPage.locator('#create-perm-audit\\.read').check();
    await adminPage.getByRole('button', { name: '新建', exact: true }).click();
    await expect(adminPage.getByText('自定义角色已创建')).toBeVisible();

    // Admin creates a Resource Grant for role e2e_auditor on data_source ds_e2e_orders.
    await adminPage.goto(`${stack.baseUrl}/settings/resource-grants`);
    const subjectSelect = adminPage.locator('#grant-create-subject-id');
    const auditorOptionVal = await subjectSelect
      .locator('option', { hasText: 'e2e_auditor' })
      .getAttribute('value');
    expect(auditorOptionVal).toBeTruthy();
    await subjectSelect.selectOption(auditorOptionVal!);
    await adminPage.locator('#grant-create-kind').selectOption('data_source');
    await adminPage.locator('#grant-create-action').selectOption('use');
    await adminPage.getByLabel('授权该类型全部资源').uncheck();
    await adminPage.locator('#grant-create-resource-id').fill('ds_e2e_orders');
    await adminPage.getByRole('button', { name: '创建授权' }).click();
    await expect(adminPage.getByText('资源授权已创建')).toBeVisible();
    await expect(adminPage.getByText('ds_e2e_orders')).toBeVisible();

    // Duplicate grant rejected with 409 CONFLICT; legacy resourceKind rejected with 400.
    const dupGrantRes = await request.post(`${stack.baseUrl}/api/v1/resource-grants`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
      data: {
        subjectType: 'role',
        subjectId: auditorOptionVal,
        resourceKind: 'data_source',
        resourceId: 'ds_e2e_orders',
        action: 'use',
      },
    });
    expect(dupGrantRes.status()).toBe(409);

    const legacyGrantRes = await request.post(`${stack.baseUrl}/api/v1/resource-grants`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
      data: {
        subjectType: 'role',
        subjectId: auditorOptionVal,
        resourceKind: 'report',
        resourceId: 'legacy_1',
        action: 'use',
      },
    });
    expect(legacyGrantRes.status()).toBe(400);

    // Revoke the Resource Grant via UI with reason and verify it appears under revoked filter.
    await adminPage.getByRole('button', { name: '撤销' }).first().click();
    await adminPage.getByPlaceholder('填写撤销原因（可选）').fill('E2E rotation');
    await adminPage.getByRole('button', { name: '确认撤销' }).click();
    await adminPage.getByLabel('状态筛选').selectOption('revoked');
    await expect(adminPage.getByText('ds_e2e_orders')).toBeVisible();
    await expect(adminPage.getByText('E2E rotation')).toBeVisible();

    // Assign custom role e2e_auditor to local_viewer via API-verified role list & Users UI.
    const rolesRes = await request.get(`${stack.baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    expect(rolesRes.status()).toBe(200);
    const rolesData = (await rolesRes.json()) as {
      data: { items: Array<{ id: string; code: string }> };
    };
    const viewerRoleId = rolesData.data.items.find((r) => r.code === 'viewer')!.id;
    const auditorRoleId = rolesData.data.items.find((r) => r.code === 'e2e_auditor')!.id;

    await adminPage.goto(`${stack.baseUrl}/settings/users`);
    const viewerRow = adminPage.locator('tr', { hasText: localViewerUsername });
    await viewerRow.getByRole('button', { name: '编辑' }).click();
    const editForm = adminPage.getByTestId('edit-user-form');
    await editForm.locator(`#edit-user-role-${auditorRoleId}`).check();
    await editForm.locator('button[type="submit"]').click();
    await expect(adminPage.getByText('用户信息已更新')).toBeVisible();

    // Sign in as local_viewer in an isolated browser context.
    const viewerCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const viewerPage = await viewerCtx.newPage();
    await loginViaUi(viewerPage, stack.baseUrl, localViewerUsername, localViewerPassword);
    await expect(viewerPage).toHaveURL(/\/pages$/);

    // Sidebar reflects union of Viewer + e2e_auditor (no chat/data-sources/sql-workbench).
    const sidebar = viewerPage.getByRole('complementary', { name: '主导航' });
    await expect(sidebar.getByRole('link', { name: '页面' })).toBeVisible();
    await expect(sidebar.getByRole('link', { name: '设置' })).toBeVisible();
    await expect(sidebar.getByRole('link', { name: '新建对话' })).toHaveCount(0);
    await expect(sidebar.getByRole('link', { name: '数据源' })).toHaveCount(0);
    await expect(sidebar.getByRole('link', { name: 'SQL 工作台' })).toHaveCount(0);

    // Authorized route (/settings/audit) works for local_viewer.
    await viewerPage.goto(`${stack.baseUrl}/settings/audit`);
    await expect(viewerPage.getByRole('heading', { name: '操作与访问审计' })).toBeVisible();

    // Unauthorized direct route (/settings/roles) shows 403 Forbidden page without logging out.
    await viewerPage.goto(`${stack.baseUrl}/settings/roles`);
    await expect(viewerPage.getByRole('heading', { name: '无权访问' })).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: '退出登录' })).toBeVisible();

    // Direct unauthorized API call returns 403 and records Operation Audit (outcome: denied).
    const viewerAuth = await loginViaApi(
      request,
      stack.baseUrl,
      localViewerUsername,
      localViewerPassword,
    );
    const deniedRes = await request.get(`${stack.baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${viewerAuth.accessToken}` },
    });
    expect(deniedRes.status()).toBe(403);
    const deniedBody = (await deniedRes.json()) as { errorCode: string; traceId?: string };
    expect(deniedBody.errorCode).toBe('FORBIDDEN');
    deniedTraceId = deniedBody.traceId ?? '';
    expect(deniedTraceId.length).toBeGreaterThan(0);

    // Navigate local_viewer back to /settings/audit while Admin revokes e2e_auditor role.
    await viewerPage.goto(`${stack.baseUrl}/settings/audit`);
    await expect(viewerPage.getByRole('button', { name: '查询' })).toBeVisible();

    await adminPage.goto(`${stack.baseUrl}/settings/users`);
    await adminPage
      .locator('tr', { hasText: localViewerUsername })
      .getByRole('button', { name: '编辑' })
      .click();
    const revokeForm = adminPage.getByTestId('edit-user-form');
    await revokeForm.locator(`#edit-user-role-${auditorRoleId}`).uncheck();
    await expect(revokeForm.locator(`#edit-user-role-${viewerRoleId}`)).toBeChecked();
    await revokeForm.locator('button[type="submit"]').click();
    await expect(adminPage.getByText('用户信息已更新')).toBeVisible();

    // Triggering a restricted query hits 403: stays logged in, refreshes capabilities, shows 403 state!
    await viewerPage.getByRole('button', { name: '查询' }).click();
    await expect(viewerPage.getByText(/权限不足：/)).toBeVisible();
    await expect(viewerPage.getByRole('heading', { name: '无权访问' })).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: '退出登录' })).toBeVisible();

    // After full page reload, capabilities stay synchronized and /settings/audit remains 403.
    await viewerPage.reload();
    await expect(viewerPage.getByRole('heading', { name: '无权访问' })).toBeVisible();
    await expect(viewerPage.getByRole('button', { name: '退出登录' })).toBeVisible();

    await viewerCtx.close();
    await adminCtx.close();
  });

  test('5. logout and switching users clears browser state and caches completely', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();

    await loginViaUi(page, stack.baseUrl, localViewerUsername, localViewerPassword);
    await expect(page).toHaveURL(/\/pages$/);
    await expect(page.getByText(localViewerDisplayName)).toBeVisible();

    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page).toHaveURL(/\/login$/);

    // Refresh cookie must be invalidated after logout.
    const refreshAfterLogout = await context.request.post(`${stack.baseUrl}/api/v1/auth/refresh`);
    expect(refreshAfterLogout.status()).toBe(401);

    // Sign in as a different user in the exact same browser context.
    await loginViaUi(page, stack.baseUrl, invitedUsername, invitedPassword);
    await expect(page).toHaveURL(/\/pages$/);
    await expect(page.getByText(invitedDisplayName)).toBeVisible();
    expect(await page.locator('header').innerText()).not.toContain(localViewerDisplayName);

    // Confirm /auth/me agrees with the switched user.
    const switchedAuth = await loginViaApi(request, stack.baseUrl, invitedUsername, invitedPassword);
    const meRes = await request.get(`${stack.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${switchedAuth.accessToken}` },
    });
    expect(meRes.status()).toBe(200);
    expect((await meRes.json()).data.user.username).toBe(invitedUsername);

    await context.close();
  });

  test('6. disabling a User immediately blocks API access, refresh cookie restoration, and new login', async ({
    browser,
    request,
  }) => {
    // Capture an active session for invited_viewer.
    const invitedAuth = await loginViaApi(request, stack.baseUrl, invitedUsername, invitedPassword);
    const invitedCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const invitedPage = await invitedCtx.newPage();
    await loginViaUi(invitedPage, stack.baseUrl, invitedUsername, invitedPassword);
    await expect(invitedPage).toHaveURL(/\/pages$/);

    // Admin disables invited_viewer via UI.
    const adminCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const adminPage = await adminCtx.newPage();
    await loginViaUi(adminPage, stack.baseUrl, adminUsername, adminPassword);
    await expect(adminPage).toHaveURL(/\/workspace$/);
    await adminPage.goto(`${stack.baseUrl}/settings/users`);
    await adminPage
      .locator('tr', { hasText: invitedUsername })
      .getByRole('button', { name: '停用' })
      .click();
    await expect(adminPage.getByText('用户已停用，其全部活跃会话已撤销')).toBeVisible();

    // Existing access token is immediately rejected.
    const meAfterDisable = await request.get(`${stack.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${invitedAuth.accessToken}` },
    });
    expect(meAfterDisable.status()).toBe(401);

    // Existing refresh cookie is immediately rejected.
    const refreshAfterDisable = await request.post(`${stack.baseUrl}/api/v1/auth/refresh`, {
      headers: { Cookie: invitedAuth.refreshCookie },
    });
    expect(refreshAfterDisable.status()).toBe(401);

    // Reloading the disabled user's browser page redirects to /login.
    await invitedPage.reload();
    await expect(invitedPage).toHaveURL(/\/login$/);

    // New login attempt for disabled user is refused.
    const reloginRes = await request.post(`${stack.baseUrl}/api/v1/auth/login`, {
      data: { username: invitedUsername, password: invitedPassword },
    });
    expect(reloginRes.status()).toBe(401);

    await invitedCtx.close();
    await adminCtx.close();
  });

  test('7. bilingual zh-CN <-> en switching updates UI copy and localized API error messages', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();
    await page.goto(`${stack.baseUrl}/login`);
    await expect(page.getByRole('heading', { name: '登录 ABI' })).toBeVisible();

    // Switch to English in UI.
    await page.getByRole('button', { name: 'English' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to ABI' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();

    // Submit wrong credentials and confirm localized English API error message.
    await page.locator('#login-username').fill(adminUsername);
    await page.locator('#login-password').fill(wrongLoginPassword);
    await page.locator('form button[type="submit"]').click();
    const enError = await page.getByRole('alert').innerText();
    expect(enError).toMatch(/[A-Za-z]{3,}/);
    expect(enError).not.toContain('用户名或密码错误');

    // Switch back to Simplified Chinese.
    await page.getByRole('button', { name: '简体中文' }).click();
    await expect(page.getByRole('heading', { name: '登录 ABI' })).toBeVisible();

    // Confirm API Accept-Language localization on identical errorCode.
    const zhRes = await request.get(`${stack.baseUrl}/api/v1/roles`, {
      headers: { 'Accept-Language': 'zh-CN' },
    });
    const enRes = await request.get(`${stack.baseUrl}/api/v1/roles`, {
      headers: { 'Accept-Language': 'en' },
    });
    expect(zhRes.status()).toBe(401);
    expect(enRes.status()).toBe(401);
    const zhBody = (await zhRes.json()) as { errorCode: string; message: string };
    const enBody = (await enRes.json()) as { errorCode: string; message: string };
    expect(zhBody.errorCode).toBe('UNAUTHORIZED');
    expect(enBody.errorCode).toBe('UNAUTHORIZED');
    expect(zhBody.message).not.toBe(enBody.message);
    expect(/[\u4e00-\u9fff]/.test(zhBody.message)).toBe(true);
    expect(/[A-Za-z]{3,}/.test(enBody.message)).toBe(true);

    await context.close();
  });

  test('8. System Settings persist & enforce immediately; Operation/Access Audit UI returns real events with zero plaintext secrets', async ({
    browser,
    request,
  }) => {
    const adminCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const adminPage = await adminCtx.newPage();
    await loginViaUi(adminPage, stack.baseUrl, adminUsername, adminPassword);
    await expect(adminPage).toHaveURL(/\/workspace$/);

    // Update instance name and password policy.
    await adminPage.goto(`${stack.baseUrl}/settings/system`);
    await adminPage.locator('#sys-instance-name').fill('ABI E2E Analytics');
    await adminPage.locator('#sys-min-length').fill('12');
    await adminPage.locator('#sys-char-classes').fill('3');
    await adminPage.locator('form button[type="submit"]').click();
    await expect(adminPage.getByText('系统设置已保存并立即生效。')).toBeVisible();
    await expect(adminPage).toHaveTitle(/ABI E2E Analytics/);
    await expect(adminPage.getByRole('heading', { level: 1, name: 'ABI E2E Analytics' })).toBeVisible();

    // Reload confirms persistence and optimistic-lock version increment.
    await adminPage.reload();
    await expect(adminPage.locator('#sys-instance-name')).toHaveValue('ABI E2E Analytics');
    await expect(adminPage.locator('#sys-min-length')).toHaveValue('12');
    await expect(adminPage.locator('#sys-char-classes')).toHaveValue('3');
    await expect(adminPage.getByText('版本 v2').first()).toBeVisible();

    // New password policy takes immediate effect on user creation.
    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
    const rolesRes = await request.get(`${stack.baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    const viewerRoleId = (
      (await rolesRes.json()) as { data: { items: Array<{ id: string; code: string }> } }
    ).data.items.find((r) => r.code === 'viewer')!.id;

    const weakPwdRes = await request.post(`${stack.baseUrl}/api/v1/users`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
      data: {
        username: 'weak_pwd_user',
        displayName: 'Weak Password User',
        password: 'weakpassword',
        roleIds: [viewerRoleId],
      },
    });
    expect(weakPwdRes.status()).toBe(400);
    expect((await weakPwdRes.json()).errorCode).toBe('VALIDATION_ERROR');

    // Operation Audit page retrieves recorded 403 denial trace without leaking secrets.
    await adminPage.goto(`${stack.baseUrl}/settings/audit`);
    await adminPage.locator('#op-outcome').selectOption('denied');
    await adminPage.locator('#op-trace-id').fill(deniedTraceId);
    await adminPage.getByRole('button', { name: '查询' }).click();
    await expect(adminPage.getByText(deniedTraceId)).toBeVisible();
    const opText = await adminPage.locator('body').innerText();
    for (const secret of [...allSecrets, stack.bootstrapToken, capturedInviteToken]) {
      expect(opText).not.toContain(secret);
    }

    // Access Audit tab retrieves recorded login events without leaking secrets.
    await adminPage.getByRole('button', { name: '访问审计' }).click();
    await adminPage.locator('#acc-username').fill(adminUsername);
    await adminPage.getByRole('button', { name: '查询' }).click();
    await expect(adminPage.getByText(adminUsername).first()).toBeVisible();
    const accessText = await adminPage.locator('body').innerText();
    for (const secret of [...allSecrets, stack.bootstrapToken, capturedInviteToken]) {
      expect(accessText).not.toContain(secret);
    }

    await adminCtx.close();
  });

  test('9. real API server restart preserves initialized state, settings, and Admin login', async ({
    browser,
    request,
  }) => {
    await stack.restartApi();

    const statusAfter = await request.get(`${stack.baseUrl}/api/v1/setup/status`);
    expect(statusAfter.status()).toBe(200);
    expect((await statusAfter.json()).data).toEqual({ initialized: true });

    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();
    await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
    await expect(page).toHaveURL(/\/workspace$/);
    await expect(page).toHaveTitle(/ABI E2E Analytics/);
    await expect(page.getByText(adminDisplayName)).toBeVisible();

    await context.close();
  });
});
