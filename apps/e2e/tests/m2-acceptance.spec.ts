import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { startManagedM2Stack, type ManagedM2Stack } from './helpers/m2-stack.js';

const testDbUrl = process.env.ABI_E2E_DB_URL?.trim();
const ZH_CONTEXT_OPTIONS = { locale: 'zh-CN' } as const;

function makePassword(prefix: string): string {
  return `${prefix}!${randomBytes(6).toString('hex')}9A`;
}

async function loginViaApi(
  request: APIRequestContext,
  baseUrl: string,
  username: string,
  password: string,
): Promise<{ accessToken: string }> {
  const res = await request.post(`${baseUrl}/api/v1/auth/login`, {
    data: { username, password },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { data: { accessToken: string } };
  return { accessToken: body.data.accessToken };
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
  await expect(page).not.toHaveURL(/\/login$/);
}

async function setEditorSql(page: Page, sql: string): Promise<void> {
  const editor = page.getByTestId('sql-workbench-editor').locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(sql);
}

test.describe.serial('M2 full-stack acceptance (real PG 18 + abi_demo + external business PG 18 + API + Web)', () => {
  test.skip(
    !testDbUrl,
    'ABI_E2E_DB_URL must be set to an isolated empty PostgreSQL 18 database to run M2 acceptance E2E.',
  );

  let stack: ManagedM2Stack;

  const adminUsername = 'm2_admin';
  const adminDisplayName = 'M2 Admin';
  const adminPassword = makePassword('M2Adm');

  const analystUsername = 'm2_analyst';
  const analystDisplayName = 'M2 Analyst';
  const analystPassword = makePassword('M2Ana');
  let analystUserId = '';

  const externalSourceName = 'External Sales PG';
  let externalSourceId = '';
  let demoSourceId = '';

  const SECRET_ROW_MARKER = 'SECRET_ROW_NEVER_IN_AUDIT_9876';
  const SENSITIVE_PHONE_MARKER = '139-8888-7777';

  test.beforeAll(async ({ request }) => {
    if (!testDbUrl) return;
    stack = await startManagedM2Stack(testDbUrl);

    // Seed external business PostgreSQL 18 container with sensitive + non-sensitive columns.
    stack.businessPg.execSql(`
      CREATE TABLE public.biz_orders (
        id INTEGER PRIMARY KEY,
        order_no VARCHAR(32) NOT NULL UNIQUE,
        region VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL,
        amount NUMERIC(20, 4) NOT NULL,
        customer_phone VARCHAR(32) NOT NULL,
        customer_email VARCHAR(128) NOT NULL,
        shipping_address VARCHAR(255) NOT NULL
      );

      INSERT INTO public.biz_orders
        (id, order_no, region, status, amount, customer_phone, customer_email, shipping_address)
      VALUES
        (1, '${SECRET_ROW_MARKER}', 'east', 'completed', 1234567890123456.1234, '${SENSITIVE_PHONE_MARKER}', 'alice@example.test', '100 Main St'),
        (2, 'ORD-E2E-002', 'north', 'completed', 99.9500, '139-0000-0002', 'bob@example.test', '200 Oak Ave'),
        (3, 'ORD-E2E-003', 'west', 'cancelled', 10.0000, '139-0000-0003', 'carol@example.test', '300 Pine Rd');
    `);

    // Bootstrap first Admin via API.
    const bootstrapRes = await request.post(`${stack.baseUrl}/api/v1/setup/bootstrap`, {
      data: {
        bootstrapToken: stack.bootstrapToken,
        username: adminUsername,
        displayName: adminDisplayName,
        password: adminPassword,
      },
    });
    expect(bootstrapRes.status()).toBe(201);

    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);

    // Create custom role for restricted analyst (data_source.use + sql_workbench.use only).
    const roleRes = await request.post(`${stack.baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
      data: {
        code: 'm2_analyst_role',
        name: 'M2 Analyst Role',
        description: 'Restricted data_source.use + sql_workbench.use role',
        permissions: ['data_source.use', 'sql_workbench.use'],
      },
    });
    expect(roleRes.status()).toBe(201);
    const roleId = ((await roleRes.json()) as { data: { id: string } }).data.id;

    // Create restricted analyst user.
    const userRes = await request.post(`${stack.baseUrl}/api/v1/users`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
      data: {
        username: analystUsername,
        displayName: analystDisplayName,
        password: analystPassword,
        roleIds: [roleId],
      },
    });
    expect(userRes.status()).toBe(201);
    analystUserId = ((await userRes.json()) as { data: { id: string } }).data.id;
  });

  test.afterAll(async () => {
    if (stack) {
      await stack.stop();
    }
  });

  test('1. Admin enables Demo Source with sensitive columns excluded from Approved Scope by default', async ({
    browser,
    request,
  }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();

    await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
    await expect(page).toHaveURL(/\/workspace$/);

    await page.goto(`${stack.baseUrl}/data-sources`);
    await expect(page.getByRole('heading', { name: '业务数据源' })).toBeVisible();

    await page.getByRole('button', { name: '启用演示数据源' }).click();
    await expect(page.getByText(/演示数据源已启用：已生成 4 张合成表/)).toBeVisible();
    await expect(page.getByText('ABI Demo Source').first()).toBeVisible();
    await expect(page.getByText('演示源').first()).toBeVisible();

    // Creator receives manage only (never auto-granted use).
    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
    const listRes = await request.get(`${stack.baseUrl}/api/v1/data-sources`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    expect(listRes.status()).toBe(200);
    const demoItem = (
      (await listRes.json()) as {
        data: { items: Array<{ id: string; isDemo: boolean; canManage: boolean; canUse: boolean }> };
      }
    ).data.items.find((item) => item.isDemo);
    expect(demoItem).toBeDefined();
    expect(demoItem?.canManage).toBe(true);
    expect(demoItem?.canUse).toBe(false);
    demoSourceId = demoItem!.id;

    // Sensitive contact columns in customers must be excluded from Approved Scope by default.
    const scopeRes = await request.get(
      `${stack.baseUrl}/api/v1/data-sources/${demoSourceId}/approved-scope`,
      { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } },
    );
    expect(scopeRes.status()).toBe(200);
    const approvedEntries = (
      (await scopeRes.json()) as {
        data: { entries: Array<{ table: string; column: string }> };
      }
    ).data.entries;
    const customerCols = new Set(
      approvedEntries.filter((e) => e.table === 'customers').map((e) => e.column),
    );
    expect(customerCols.has('full_name')).toBe(true);
    expect(customerCols.has('phone')).toBe(false);
    expect(customerCols.has('email')).toBe(false);
    expect(customerCols.has('address')).toBe(false);

    // Check Approved Scope tab in UI shows customers.phone/email/address unchecked with sensitive badge.
    await page.getByRole('tab', { name: '元数据与审核范围' }).click();
    await expect(page.getByLabel('customers.full_name')).toBeChecked();
    await expect(page.getByLabel('customers.phone')).not.toBeChecked();
    await expect(page.getByLabel('customers.email')).not.toBeChecked();
    await expect(page.getByLabel('customers.address')).not.toBeChecked();
    await expect(page.getByText('敏感字段提示').first()).toBeVisible();

    await context.close();
  });

  test('2. /data-sources shows DM8 unavailable hint, creates/tests external PG source without echoing password, and rebuilds Demo Source without affecting it', async ({
    browser,
    request,
  }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();

    await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
    await page.goto(`${stack.baseUrl}/data-sources`);

    await page.getByRole('button', { name: '新建数据源' }).click();

    // Verify DM8 option is disabled with missing driver reason.
    const dm8Option = page.locator('#ds-form-dialect option[value="dmdb"]');
    await expect(dm8Option).toBeDisabled();
    const dm8Label = await dm8Option.innerText();
    expect(dm8Label).toContain('驱动');

    // Fill external business PostgreSQL 18 connection form.
    await page.locator('#ds-form-name').fill(externalSourceName);
    await page.locator('#ds-form-dialect').selectOption('postgresql');
    await page.locator('#ds-form-host').fill(stack.businessPg.host);
    await page.locator('#ds-form-port').fill(String(stack.businessPg.port));
    await page.locator('#ds-form-database').fill(stack.businessPg.database);
    await page.locator('#ds-form-schema').fill('public');
    await page.locator('#ds-form-username').fill(stack.businessPg.user);
    await page.locator('#ds-form-password').fill(stack.businessPg.password);

    // Test connection before saving.
    await page.getByRole('button', { name: '测试连接' }).click();
    await expect(page.getByText(/连接成功（耗时/)).toBeVisible();
    await expect(page.getByText(/18\./)).toBeVisible();

    // Save new Data Source.
    await page.getByRole('button', { name: '保存数据源' }).click();
    await expect(page.getByText(/数据源已创建/)).toBeVisible();

    // Reload page and confirm password is NEVER echoed in input or page body or API response.
    await page.reload();
    await page.getByRole('button', { name: new RegExp(externalSourceName) }).click();
    await expect(page.locator('#ds-form-name')).toHaveValue(externalSourceName);
    await expect(page.locator('#ds-form-password')).toHaveValue('');
    expect(await page.locator('body').innerText()).not.toContain(stack.businessPg.password);

    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
    const listRes = await request.get(`${stack.baseUrl}/api/v1/data-sources`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    const listText = await listRes.text();
    expect(listText).not.toContain(stack.businessPg.password);
    const listData = JSON.parse(listText) as {
      data: { items: Array<{ id: string; name: string; isDemo: boolean; hasPassword: boolean }> };
    };
    const extItem = listData.data.items.find((item) => item.name === externalSourceName);
    expect(extItem).toBeDefined();
    expect(extItem?.hasPassword).toBe(true);
    externalSourceId = extItem!.id;

    // Rebuild Demo Source and verify existing Admin account & external PG Data Source remain intact.
    await page.getByRole('button', { name: '重建演示数据' }).click();
    await page.getByRole('button', { name: '确认重建' }).click();
    await expect(page.getByText(/演示数据已重建：已恢复 4 张合成表/)).toBeVisible();
    await expect(page.getByRole('button', { name: new RegExp(externalSourceName) })).toBeVisible();

    const meRes = await request.get(`${stack.baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    expect(meRes.status()).toBe(200);
    expect((await meRes.json()).data.user.username).toBe(adminUsername);

    const extAfterRes = await request.get(`${stack.baseUrl}/api/v1/data-sources/${externalSourceId}`, {
      headers: { Authorization: `Bearer ${adminAuth.accessToken}` },
    });
    expect(extAfterRes.status()).toBe(200);
    expect((await extAfterRes.json()).data.name).toBe(externalSourceName);

    await context.close();
  });

  test('3. schema sync shows sensitive hints, select-all skips sensitive, and re-sync keeps new column closed while marking dropped column drifted', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();

    await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
    await page.goto(`${stack.baseUrl}/data-sources`);
    await page.getByRole('button', { name: new RegExp(externalSourceName) }).click();
    await page.getByRole('tab', { name: '元数据与审核范围' }).click();

    // Trigger initial metadata sync.
    await page.getByRole('button', { name: '同步元数据' }).click();
    await expect(page.getByText(/元数据同步完成，共发现 1 个表\/视图/)).toBeVisible();
    await expect(page.getByLabel('biz_orders.customer_phone')).not.toBeChecked();
    await expect(page.getByText('敏感字段提示').first()).toBeVisible();

    // Click "select all (skip sensitive)" and verify sensitive columns remain unchecked.
    await page.getByRole('button', { name: '全选表列（跳过敏感）' }).click();
    await expect(page.getByLabel('biz_orders.id')).toBeChecked();
    await expect(page.getByLabel('biz_orders.order_no')).toBeChecked();
    await expect(page.getByLabel('biz_orders.region')).toBeChecked();
    await expect(page.getByLabel('biz_orders.status')).toBeChecked();
    await expect(page.getByLabel('biz_orders.amount')).toBeChecked();
    await expect(page.getByLabel('biz_orders.customer_phone')).not.toBeChecked();
    await expect(page.getByLabel('biz_orders.customer_email')).not.toBeChecked();
    await expect(page.getByLabel('biz_orders.shipping_address')).not.toBeChecked();

    await page.getByRole('button', { name: '保存审核范围' }).click();
    await expect(page.getByText(/审核范围已保存，共生效 5 个显式列/)).toBeVisible();

    // Alter external business DB: add a new column and drop an approved column (`region`).
    stack.businessPg.execSql(`
      ALTER TABLE public.biz_orders ADD COLUMN internal_secret_note TEXT;
      ALTER TABLE public.biz_orders DROP COLUMN region;
    `);

    // Re-sync metadata and verify new column is NOT auto-approved and dropped column shows drift warning.
    await page.getByRole('button', { name: '同步元数据' }).click();
    await expect(page.getByText(/检测到 1 项漂移\/缺失对象/)).toBeVisible();
    await expect(page.getByText(/biz_orders\.region/)).toBeVisible();
    await expect(page.getByText('列已缺失')).toBeVisible();
    await expect(page.getByLabel('biz_orders.internal_secret_note')).not.toBeChecked();

    await context.close();
  });

  test('4. Admin grants use to restricted User; User queries read-only & named params, hits refusals, and cancels slow query in /sql-workbench', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const adminCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const adminPage = await adminCtx.newPage();

    // Grant `use` on External Sales PG to m2_analyst from Data Source detail "访问授权" tab.
    await loginViaUi(adminPage, stack.baseUrl, adminUsername, adminPassword);
    await adminPage.goto(`${stack.baseUrl}/data-sources`);
    await adminPage.getByRole('button', { name: new RegExp(externalSourceName) }).click();
    await adminPage.getByRole('tab', { name: '访问授权' }).click();

    await adminPage.locator('#ds-grant-subject-type').selectOption('user');
    await adminPage.locator('#ds-grant-subject-id').selectOption(analystUserId);
    await adminPage.locator('#ds-grant-action').selectOption('use');
    await adminPage.getByRole('button', { name: '授予权限' }).click();
    await expect(adminPage.getByText('资源授权已创建')).toBeVisible();
    await expect(adminPage.getByText(analystUsername, { exact: true })).toBeVisible();
    await adminCtx.close();

    // Restricted user logs in and navigates to /sql-workbench.
    const analystCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await analystCtx.newPage();
    await loginViaUi(page, stack.baseUrl, analystUsername, analystPassword);
    await page.goto(`${stack.baseUrl}/sql-workbench`);
    await expect(page.getByRole('heading', { name: 'SQL 工作台' })).toBeVisible();

    // Catalog shows only approved, non-drifted columns.
    await expect(page.getByText('public.biz_orders').first()).toBeVisible();
    await expect(page.getByText('order_no', { exact: true })).toBeVisible();
    await expect(page.getByText('amount', { exact: true })).toBeVisible();
    const catalogText = await page.locator('body').innerText();
    expect(catalogText).not.toContain('customer_phone');
    expect(catalogText).not.toContain('internal_secret_note');
    expect(catalogText).not.toContain('region');

    // 4a. Read-only query preserving exact decimal string.
    await setEditorSql(
      page,
      'SELECT id, order_no, status, amount FROM public.biz_orders ORDER BY id ASC',
    );
    await page.getByRole('button', { name: '运行' }).click();
    await expect(page.getByText('1234567890123456.1234')).toBeVisible();
    await expect(page.getByText(/返回 3 行/)).toBeVisible();

    // 4b. Named parameter query.
    await page.getByRole('button', { name: /命名参数/ }).click();
    await page.getByRole('button', { name: '添加参数' }).click();
    await page.getByPlaceholder('参数名（如 status）').fill('status');
    await page.getByPlaceholder('参数值').fill('cancelled');
    await setEditorSql(
      page,
      'SELECT id, order_no FROM public.biz_orders WHERE status = :status',
    );
    await page.getByRole('button', { name: '运行' }).click();
    await expect(page.getByText('ORD-E2E-003')).toBeVisible();
    await expect(page.getByText(/返回 1 行/)).toBeVisible();
    // Remove parameter for subsequent queries.
    await page.getByRole('button', { name: '移除' }).click();

    // 4c. SELECT * refused.
    await setEditorSql(page, 'SELECT * FROM public.biz_orders');
    await page.getByRole('button', { name: '运行' }).click();
    await expect(page.getByRole('alert')).toBeVisible();

    // 4d. Unapproved WHERE column refused (use a probe literal distinct from row data).
    await setEditorSql(
      page,
      "SELECT id FROM public.biz_orders WHERE customer_phone = 'probe-phone-value'",
    );
    await page.getByRole('button', { name: '运行' }).click();
    await expect(page.getByRole('alert')).toBeVisible();

    // 4e. Write SQL refused.
    await setEditorSql(page, 'DELETE FROM public.biz_orders WHERE id = 1');
    await page.getByRole('button', { name: '运行' }).click();
    await expect(page.getByRole('alert')).toBeVisible();

    // 4f. Slow query -> click Cancel -> aborted cleanly -> fast follow-up succeeds.
    await setEditorSql(
      page,
      'WITH RECURSIVE r (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 20000000) SELECT COUNT(*) AS cnt FROM r',
    );
    await page.getByRole('button', { name: '运行' }).click();
    const cancelBtn = page.getByRole('button', { name: '取消' });
    await expect(cancelBtn).toBeVisible();
    await page.waitForTimeout(300);
    await cancelBtn.click();
    await expect(page.getByText('查询已取消。')).toBeVisible();

    // Follow-up fast query confirms concurrency slot and pool recovered.
    await setEditorSql(page, 'SELECT COUNT(*) AS cnt FROM public.biz_orders');
    await page.getByRole('button', { name: '运行' }).click();
    await expect(page.getByText(/返回 1 行/)).toBeVisible();

    await analystCtx.close();
  });

  test('5. revoking use grant immediately denies restricted User next query and catalog request', async ({
    browser,
    request,
  }) => {
    test.setTimeout(60_000);
    const analystAuth = await loginViaApi(request, stack.baseUrl, analystUsername, analystPassword);

    // Sanity check: analyst can read catalog before revoke.
    const catalogBefore = await request.get(
      `${stack.baseUrl}/api/v1/data-sources/${externalSourceId}/catalog`,
      { headers: { Authorization: `Bearer ${analystAuth.accessToken}` } },
    );
    expect(catalogBefore.status()).toBe(200);

    // Admin revokes analyst's `use` grant via Data Source detail UI.
    const adminCtx = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const adminPage = await adminCtx.newPage();
    await loginViaUi(adminPage, stack.baseUrl, adminUsername, adminPassword);
    await adminPage.goto(`${stack.baseUrl}/data-sources`);
    await adminPage.getByRole('button', { name: new RegExp(externalSourceName) }).click();
    await adminPage.getByRole('tab', { name: '访问授权' }).click();
    const grantRow = adminPage.locator('div', { hasText: analystUsername }).filter({
      has: adminPage.getByRole('button', { name: '撤销' }),
    }).last();
    await grantRow.getByRole('button', { name: '撤销' }).click();
    await grantRow.getByPlaceholder('填写撤销原因（可选）').fill('M2 E2E revoke test');
    await grantRow.getByRole('button', { name: '确认撤销' }).click();
    await expect(adminPage.getByText('资源授权已撤销')).toBeVisible();
    await adminCtx.close();

    // Immediately verify both catalog and query return 403 FORBIDDEN (zero grace period).
    const catalogAfter = await request.get(
      `${stack.baseUrl}/api/v1/data-sources/${externalSourceId}/catalog`,
      { headers: { Authorization: `Bearer ${analystAuth.accessToken}` } },
    );
    expect(catalogAfter.status()).toBe(403);
    expect((await catalogAfter.json()).errorCode).toBe('FORBIDDEN');

    const queryAfter = await request.post(
      `${stack.baseUrl}/api/v1/data-sources/${externalSourceId}/query`,
      {
        headers: { Authorization: `Bearer ${analystAuth.accessToken}` },
        data: { sql: 'SELECT id FROM public.biz_orders' },
      },
    );
    expect(queryAfter.status()).toBe(403);
    expect((await queryAfter.json()).errorCode).toBe('FORBIDDEN');
  });

  test('6. /settings/audit records redacted Operation Audit entries for Data Source changes and Controlled Query', async ({
    browser,
    request,
  }) => {
    test.setTimeout(60_000);
    const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);

    // Poll briefly in case the cancelled PG backend audit write settles just after abort.
    let opText = '';
    let opItems: Array<{ action: string; outcome: string; detail: Record<string, unknown> }> = [];
    await expect
      .poll(
        async () => {
          const opRes = await request.get(
            `${stack.baseUrl}/api/v1/audit/operations?page=1&pageSize=100`,
            { headers: { Authorization: `Bearer ${adminAuth.accessToken}` } },
          );
          if (opRes.status() !== 200) return false;
          opText = await opRes.text();
          opItems = (
            JSON.parse(opText) as {
              data: { items: Array<{ action: string; outcome: string; detail: Record<string, unknown> }> };
            }
          ).data.items;
          return opItems.some(
            (i) =>
              i.action === 'data_source.controlled_query' &&
              i.detail.executionStatus === 'cancelled',
          );
        },
        { timeout: 10_000, intervals: [200] },
      )
      .toBe(true);

    expect(opText).not.toContain(stack.businessPg.password);
    expect(opText).not.toContain(adminPassword);
    expect(opText).not.toContain(analystPassword);
    expect(opText).not.toContain(SECRET_ROW_MARKER);
    expect(opText).not.toContain(SENSITIVE_PHONE_MARKER);

    const actions = new Set(opItems.map((i) => i.action));
    expect(actions.has('data_source.demo_provision')).toBe(true);
    expect(actions.has('data_source.create')).toBe(true);
    expect(actions.has('data_source.controlled_query')).toBe(true);

    const queryEntries = opItems.filter((i) => i.action === 'data_source.controlled_query');
    const outcomes = new Set(queryEntries.map((i) => i.outcome));
    expect(outcomes.has('allowed')).toBe(true);
    expect(outcomes.has('denied')).toBe(true);

    // Verify in the browser UI at /settings/audit.
    const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
    const page = await context.newPage();
    await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
    await page.goto(`${stack.baseUrl}/settings/audit`);
    await expect(page.getByRole('heading', { name: '操作与访问审计' })).toBeVisible();

    await page.locator('#op-action').fill('data_source.controlled_query');
    await page.getByRole('button', { name: '查询' }).click();
    await expect(page.getByText('data_source.controlled_query').first()).toBeVisible();

    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain(stack.businessPg.password);
    expect(bodyText).not.toContain(SECRET_ROW_MARKER);
    expect(bodyText).not.toContain(SENSITIVE_PHONE_MARKER);

    await context.close();
  });
});
