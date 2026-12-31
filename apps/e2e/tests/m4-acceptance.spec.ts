import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  extractOpenAiToolResultJson,
  startManagedM4Stack,
  type ManagedM4Stack,
} from './helpers/m4-stack.js';

const testDbUrl = process.env.ABI_E2E_DB_URL?.trim();
const ZH_CONTEXT_OPTIONS = { locale: 'zh-CN' } as const;

const MONTHLY_SALES_SQL = `
SELECT
  TO_CHAR(o.order_date, 'YYYY-MM') AS month,
  o.currency AS currency,
  SUM(o.total_amount) AS net_sales
FROM public.orders o
WHERE o.status = 'completed'
GROUP BY TO_CHAR(o.order_date, 'YYYY-MM'), o.currency
ORDER BY month ASC, o.currency ASC
`.trim();

const CUSTOMER_BREAKDOWN_SQL = `
SELECT
  c.customer_code AS customer_code,
  c.full_name AS full_name,
  o.currency AS currency,
  SUM(o.total_amount) AS net_sales
FROM public.orders o
JOIN public.customers c ON o.customer_id = c.id
WHERE o.status = 'completed'
GROUP BY c.customer_code, c.full_name, o.currency
ORDER BY c.customer_code ASC, o.currency ASC
`.trim();

const DETAIL_ORDERS_SQL = `
SELECT
  o.id AS order_id,
  o.currency AS currency,
  o.total_amount AS total_amount
FROM public.orders o
ORDER BY o.id ASC
`.trim();

const BLOCKED_AGG_SQL = `
SELECT
  o.currency AS currency,
  MAX(o.order_no) AS max_order_no
FROM public.orders o
GROUP BY o.currency
`.trim();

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

test.describe.serial(
  'M4 full-stack acceptance (real PG 18 + abi_demo + built API/Web + scripted dual-protocol mock models)',
  () => {
    test.skip(
      !testDbUrl,
      'ABI_E2E_DB_URL must be set to an isolated empty PostgreSQL 18 database to run M4 acceptance E2E.',
    );

    let stack: ManagedM4Stack;

    const adminUsername = 'm4_admin';
    const adminPassword = makePassword('M4Adm');
    const creatorUsername = 'm4_creator';
    const creatorPassword = makePassword('M4Crt');

    const openAiSecret = `sk-e2e-m4-openai-${randomBytes(8).toString('hex')}`;
    const anthropicSecret = `sk-ant-e2e-m4-${randomBytes(8).toString('hex')}`;

    let adminRoleId = '';
    let creatorRoleId = '';
    let creatorUserId = '';
    let openAiModelId = '';
    let anthropicModelId = '';
    let demoDataSourceId = '';
    let creatorDataSourceGrantId = '';
    let mainConversationId = '';
    let monthlyResultId = '';
    let monthlyPresentationId = '';

    // Known independent BigInt oracle literal for 2026-07 USD (Order #1 + Order #4, completed)
    // Order #1: 900 * 1500000.00 + 1 * 1500000.1234 - 1234567.8900 = 1350265432.2334
    // Order #4: 4 * 1500000.00 = 6000000.0000
    // Sum = 1356265432.2334
    const JULY_USD_ORACLE = '1356265432.2334';
    const JULY_USD_DISPLAY = '1,356,265,432.2334';

    test.beforeAll(async ({ request }) => {
      if (!testDbUrl) return;
      stack = await startManagedM4Stack(testDbUrl);

      const setupRes = await request.post(`${stack.baseUrl}/api/v1/setup/bootstrap`, {
        data: {
          bootstrapToken: stack.bootstrapToken,
          username: adminUsername,
          displayName: 'M4 Admin',
          password: adminPassword,
        },
      });
      expect(setupRes.status()).toBe(201);

      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      const rolesRes = await request.get(`${stack.baseUrl}/api/v1/roles`, { headers: adminHeaders });
      expect(rolesRes.status()).toBe(200);
      const roles = (
        (await rolesRes.json()) as { data: { items: Array<{ id: string; code: string }> } }
      ).data.items;
      adminRoleId = roles.find((r) => r.code === 'admin')!.id;
      creatorRoleId = roles.find((r) => r.code === 'creator')!.id;

      // Create creator user (has chat.use, NO sql_workbench.use, NO export.use by default).
      const createCreatorRes = await request.post(`${stack.baseUrl}/api/v1/users`, {
        headers: adminHeaders,
        data: {
          username: creatorUsername,
          displayName: 'M4 Creator',
          password: creatorPassword,
          roleIds: [creatorRoleId],
        },
      });
      expect(createCreatorRes.status()).toBe(201);
      creatorUserId = ((await createCreatorRes.json()) as { data: { id: string } }).data.id;

      // Create a custom explorer role for creator with chat.use + data_source.use (explicitly no sql_workbench.use or export.use).
      const explorerRoleRes = await request.post(`${stack.baseUrl}/api/v1/roles`, {
        headers: adminHeaders,
        data: {
          code: 'm4_explorer',
          name: 'M4 Explorer',
          description: 'Can chat and explore authorized data sources without SQL workbench or export.',
          permissions: ['chat.use', 'data_source.use'],
        },
      });
      expect(explorerRoleRes.status()).toBe(201);
      const explorerRoleId = ((await explorerRoleRes.json()) as { data: { id: string } }).data.id;

      const assignRoleRes = await request.patch(`${stack.baseUrl}/api/v1/users/${creatorUserId}`, {
        headers: adminHeaders,
        data: { roleIds: [creatorRoleId, explorerRoleId] },
      });
      expect(assignRoleRes.status()).toBe(200);

      // Register OpenAI mock provider + model + probe + grant
      const createOaiProvider = await request.post(`${stack.baseUrl}/api/v1/model-providers`, {
        headers: adminHeaders,
        data: {
          name: 'M4 OpenAI Mock',
          protocol: 'openai_chat_completions',
          baseUrl: `${stack.openAiMock.baseUrl}/v1`,
          authMode: 'api_key',
          apiKey: openAiSecret,
          allowPrivateHttp: true,
        },
      });
      expect(createOaiProvider.status()).toBe(201);
      const oaiProviderId = ((await createOaiProvider.json()) as { data: { id: string } }).data.id;

      const createOaiModel = await request.post(
        `${stack.baseUrl}/api/v1/model-providers/${oaiProviderId}/models`,
        {
          headers: adminHeaders,
          data: {
            upstreamModelId: 'gpt-m4-mock',
            displayName: 'GPT M4 Mock',
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            currency: 'USD',
            inputPricePerMillion: '1.0000',
            outputPricePerMillion: '2.0000',
          },
        },
      );
      expect(createOaiModel.status()).toBe(201);
      openAiModelId = ((await createOaiModel.json()) as { data: { id: string } }).data.id;

      stack.openAiMock.setScript([{ type: 'text', text: 'OK' }, { type: 'text', text: 'OK' }]);
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/models/${openAiModelId}/probe`, {
            headers: adminHeaders,
            data: {},
          })
        ).status(),
      ).toBe(200);

      // Grant OpenAI model to admin & creator roles
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/models/${openAiModelId}/grants`, {
            headers: adminHeaders,
            data: { roleId: adminRoleId },
          })
        ).status(),
      ).toBe(201);
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/models/${openAiModelId}/grants`, {
            headers: adminHeaders,
            data: { roleId: creatorRoleId },
          })
        ).status(),
      ).toBe(201);

      // Register Anthropic mock provider + model (dual-protocol verification)
      const createAntProvider = await request.post(`${stack.baseUrl}/api/v1/model-providers`, {
        headers: adminHeaders,
        data: {
          name: 'M4 Anthropic Mock',
          protocol: 'anthropic_messages',
          baseUrl: stack.anthropicMock.baseUrl,
          authMode: 'api_key',
          apiKey: anthropicSecret,
          allowPrivateHttp: true,
        },
      });
      expect(createAntProvider.status()).toBe(201);
      const antProviderId = ((await createAntProvider.json()) as { data: { id: string } }).data.id;

      const createAntModel = await request.post(
        `${stack.baseUrl}/api/v1/model-providers/${antProviderId}/models`,
        {
          headers: adminHeaders,
          data: {
            upstreamModelId: 'claude-m4-mock',
            displayName: 'Claude M4 Mock',
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            currency: 'USD',
            inputPricePerMillion: '2.0000',
            outputPricePerMillion: '4.0000',
          },
        },
      );
      expect(createAntModel.status()).toBe(201);
      anthropicModelId = ((await createAntModel.json()) as { data: { id: string } }).data.id;

      stack.anthropicMock.setScript([{ type: 'text', text: 'OK' }, { type: 'text', text: 'OK' }]);
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/models/${anthropicModelId}/probe`, {
            headers: adminHeaders,
            data: {},
          })
        ).status(),
      ).toBe(200);

      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/models/${anthropicModelId}/grants`, {
            headers: adminHeaders,
            data: { roleId: adminRoleId },
          })
        ).status(),
      ).toBe(201);
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/models/${anthropicModelId}/grants`, {
            headers: adminHeaders,
            data: { roleId: creatorRoleId },
          })
        ).status(),
      ).toBe(201);

      const defaultRes = await request.get(`${stack.baseUrl}/api/v1/models/default`, {
        headers: adminHeaders,
      });
      const defaultVersion = (
        (await defaultRes.json()) as { data: { version: number } }
      ).data.version;
      expect(
        (
          await request.put(`${stack.baseUrl}/api/v1/models/default`, {
            headers: adminHeaders,
            data: { modelId: openAiModelId, version: defaultVersion },
          })
        ).status(),
      ).toBe(200);
    });

    test.afterAll(async () => {
      await stack?.stop();
    });

    test('1. admin provisions Demo Source with confirmed demo_seed semantics and sensitive columns excluded', async ({
      browser,
      request,
    }) => {
      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();

      await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
      await page.goto(`${stack.baseUrl}/data-sources`);
      await expect(page.getByRole('button', { name: '启用演示数据源' })).toBeVisible();

      const provResp = page.waitForResponse(
        (res) => res.url().includes('/api/v1/data-sources/demo/provision') && res.request().method() === 'POST',
      );
      await page.getByRole('button', { name: '启用演示数据源' }).click();
      const resp = await provResp;
      expect(resp.status()).toBe(200);
      const body = (await resp.json()) as { data: { dataSource: { id: string } } };
      demoDataSourceId = body.data.dataSource.id;

      // Grant use to admin and creator user (and confirm creator still cannot call /query SQL workbench).
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/resource-grants`, {
            headers: adminHeaders,
            data: {
              resourceKind: 'data_source',
              resourceId: demoDataSourceId,
              subjectType: 'role',
              subjectId: adminRoleId,
              action: 'use',
            },
          })
        ).status(),
      ).toBe(201);

      const grantCreatorRes = await request.post(`${stack.baseUrl}/api/v1/resource-grants`, {
        headers: adminHeaders,
        data: {
          resourceKind: 'data_source',
          resourceId: demoDataSourceId,
          subjectType: 'user',
          subjectId: creatorUserId,
          action: 'use',
        },
      });
      expect(grantCreatorRes.status()).toBe(201);
      creatorDataSourceGrantId = ((await grantCreatorRes.json()) as { data: { id: string } }).data.id;

      // Verify pre-seeded confirmed demo semantics exist and sensitive columns stay unapproved.
      const semRes = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics`,
        { headers: adminHeaders },
      );
      expect(semRes.status()).toBe(200);
      const sem = (await semRes.json()) as {
        data: {
          tables: Array<{ table: string; status: string; sourceOrigin: string }>;
          terms: Array<{ code: string; status: string; sourceOrigin: string }>;
        };
      };
      expect(sem.data.tables.filter((t) => t.status === 'confirmed' && t.sourceOrigin === 'demo_seed').length).toBeGreaterThanOrEqual(4);
      expect(sem.data.terms.some((t) => t.status === 'confirmed' && t.sourceOrigin === 'demo_seed')).toBe(true);

      const scopeRes = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/approved-scope`,
        { headers: adminHeaders },
      );
      const scopeText = await scopeRes.text();
      expect(scopeText).not.toContain('"column":"phone"');
      expect(scopeText).not.toContain('"column":"email"');
      expect(scopeText).not.toContain('"column":"address"');

      await context.close();
    });

    test('2. creator without sql_workbench.use explores monthly valid sales with KPI, table, ECharts, and SQL disclosure', async ({
      browser,
      request,
    }) => {
      // Confirm creator is denied direct SQL workbench query (no sql_workbench.use)
      const creatorAuth = await loginViaApi(request, stack.baseUrl, creatorUsername, creatorPassword);
      const creatorHeaders = { Authorization: `Bearer ${creatorAuth.accessToken}` };
      const sqlDenied = await request.post(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/query`,
        { headers: creatorHeaders, data: { sql: MONTHLY_SALES_SQL } },
      );
      expect(sqlDenied.status()).toBe(403);

      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_cat_1',
              name: 'inspect_catalog_semantics',
              arguments: { dataSourceId: demoDataSourceId },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_sql_1',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: MONTHLY_SALES_SQL,
                purpose: 'Monthly valid sales split by currency',
                intent: 'aggregate',
              },
            },
          ],
        },
        ({ capturedBodies }) => {
          const toolRes = extractOpenAiToolResultJson(
            capturedBodies,
            (obj) => typeof obj.resultId === 'string',
          );
          const resultId = String(toolRes?.resultId ?? '');
          monthlyResultId = resultId;
          return {
            type: 'tool_calls',
            calls: [
              {
                id: 'call_pres_1',
                name: 'present_analysis',
                arguments: {
                  title: '每月有效销售额（分币种）',
                  periodLabel: '2026-07 至 2026-12',
                  caveats: ['仅反映订单状态为 completed 的数据，不同币种未做汇率折算。'],
                  disclosures: {
                    dataSourceIds: [demoDataSourceId],
                    appliedMetricCodes: ['effective_sales'],
                  },
                  blocks: [
                    {
                      type: 'kpi_cards',
                      id: 'kpi-1',
                      title: '核心指标',
                      items: [
                        {
                          id: 'k-sales',
                          label: '首月美元有效销售额',
                          resultId,
                          column: 'net_sales',
                          format: 'decimal',
                        },
                      ],
                    },
                    {
                      type: 'table',
                      id: 'tbl-1',
                      title: '月度明细表',
                      resultId,
                      columns: [
                        { column: 'month', label: '月份' },
                        { column: 'currency', label: '币种' },
                        { column: 'net_sales', label: '有效销售额', format: 'decimal' },
                      ],
                    },
                    {
                      type: 'chart',
                      id: 'cht-1',
                      title: '月度销售趋势',
                      resultId,
                      chartType: 'bar',
                      xColumn: 'month',
                      groupByColumn: 'currency',
                      series: [{ column: 'net_sales', label: '有效销售额' }],
                    },
                  ],
                },
              },
            ],
          };
        },
        {
          type: 'text',
          text: '已完成每月有效销售额统计（已排除 cancelled 订单并按 CNY/USD 分列汇总）。',
        },
      ]);

      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();
      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace`);

      await page.locator('#conversation-scope-mode-select').selectOption('single');
      await page.locator('#conversation-scope-source-select').selectOption(demoDataSourceId);
      await page.locator('#conversation-model-select').selectOption(openAiModelId);
      await page.locator('#conversation-draft-input').fill('请计算每月有效销售额（排除取消订单、分币种汇总）');
      await page.getByRole('button', { name: '发送' }).click();

      await expect(page.getByRole('heading', { name: '每月有效销售额（分币种）' })).toBeVisible({
        timeout: 20_000,
      });
      await page.getByRole('button', { name: '在右侧工作区展开' }).first().click();
      await expect(page.getByTestId('analysis-workspace-panel')).toBeVisible();
      await expect(page.getByTestId('exploration-kpi-card')).toBeVisible();
      await expect(page.getByTestId('exploration-table-block')).toBeVisible();
      await expect(page.getByTestId('exploration-chart')).toBeVisible();
      await expect(page.getByText(JULY_USD_DISPLAY).first()).toBeVisible();
      await expect(page.getByText('2026-07 至 2026-12').first()).toBeVisible();
      await expect(page.getByText('effective_sales').first()).toBeVisible();

      mainConversationId = page.url().split('/').pop()!;
      expect(monthlyResultId).toMatch(/^[0-9a-f-]{36}$/);

      // Fetch persisted presentation id for later Markdown export checks.
      const explRes = await request.get(
        `${stack.baseUrl}/api/v1/conversations/${mainConversationId}/exploration`,
        { headers: creatorHeaders },
      );
      expect(explRes.status()).toBe(200);
      const explBody = (await explRes.json()) as {
        data: { presentations: Array<{ id: string }> };
      };
      monthlyPresentationId = explBody.data.presentations[0]!.id;

      // Also verify zero sensitive customer values were sent outbound to OpenAI mock.
      const rawBodies = stack.openAiMock.getCapturedBodies().join('\n');
      expect(rawBodies).not.toContain('555-0101');
      expect(rawBodies).not.toContain('@example.test');

      await context.close();
    });

    test('3. multi-turn follow-up breaks down sales by customer without touching sensitive columns', async ({
      browser,
    }) => {
      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_cust_1',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: CUSTOMER_BREAKDOWN_SQL,
                purpose: 'Customer breakdown of valid sales',
                intent: 'aggregate',
              },
            },
          ],
        },
        ({ capturedBodies }) => {
          const toolRes = extractOpenAiToolResultJson(
            capturedBodies,
            (obj) => typeof obj.resultId === 'string',
          );
          const resultId = String(toolRes?.resultId ?? '');
          return {
            type: 'tool_calls',
            calls: [
              {
                id: 'call_cust_pres',
                name: 'present_analysis',
                arguments: {
                  title: '按客户拆分有效销售额',
                  periodLabel: '2026-07 至 2026-12',
                  caveats: ['沿用有效订单及分币种汇总口径。'],
                  disclosures: {
                    dataSourceIds: [demoDataSourceId],
                    appliedMetricCodes: ['effective_sales'],
                  },
                  blocks: [
                    {
                      type: 'table',
                      id: 'cust-tbl',
                      resultId,
                      columns: [
                        { column: 'customer_code', label: '客户编码' },
                        { column: 'full_name', label: '客户名称' },
                        { column: 'currency', label: '币种' },
                        { column: 'net_sales', label: '有效销售额', format: 'decimal' },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        },
        { type: 'text', text: '已按客户拆分有效销售额。' },
      ]);

      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();
      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace/${mainConversationId}`);
      await expect(page.getByRole('heading', { name: '每月有效销售额（分币种）' })).toBeVisible();

      await page.locator('#conversation-draft-input').fill('按客户拆分');
      await page.getByRole('button', { name: '发送' }).click();

      await expect(page.getByRole('heading', { name: '按客户拆分有效销售额' })).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.getByText('Northstar Retail').first()).toBeVisible();

      const bodiesText = stack.openAiMock.getCapturedBodies().join('\n');
      expect(bodiesText).not.toContain('555-0101');
      expect(bodiesText).not.toContain('northstar.retail@example.test');
      expect(bodiesText).not.toContain('Demo Park Way');

      await context.close();
    });

    test('4. structured clarification terminates task cleanly and option reply populates confirmed context', async ({
      browser,
    }) => {
      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_clar_1',
              name: 'request_clarification',
              arguments: {
                question: '统计销售额时是否排除已取消订单？',
                ambiguityTags: ['metric_scope'],
                options: [
                  { id: 'completed_only', label: '仅统计已完成订单' },
                  { id: 'all_orders', label: '包含全部订单' },
                ],
                allowFreeText: true,
              },
            },
          ],
        },
        { type: 'text', text: 'should never run before user clarifies' },
      ]);

      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();
      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace/${mainConversationId}`);

      await page.locator('#conversation-draft-input').fill('看一下销售额');
      await page.getByRole('button', { name: '发送' }).click();

      const clarCard = page.getByTestId('exploration-clarification-card').first();
      await expect(clarCard).toBeVisible({ timeout: 20_000 });
      await expect(clarCard).toContainText('统计销售额时是否排除已取消订单？');

      // Select option and submit reply
      stack.openAiMock.setScript([
        { type: 'text', text: '已确认仅统计已完成订单，并已写入会话上下文。' },
      ]);
      await clarCard.getByRole('button', { name: '仅统计已完成订单' }).click();
      await clarCard.getByRole('button', { name: /提交|确认|回复/ }).click();

      await expect(page.getByText('已确认仅统计已完成订单，并已写入会话上下文。')).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.getByTestId('confirmed-context-bar')).toBeVisible();

      // Confirm outbound request carried the confirmed clarification text
      expect(stack.openAiMock.getCapturedBodies().join('\n')).toContain('仅统计已完成订单');

      await context.close();
    });

    test('5. three-tier egress policy switch verified against raw outbound HTTP payloads', async ({
      browser,
      request,
    }) => {
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      // (a) metadata_only: user renders exact oracle value while model receives ZERO cell values.
      expect(
        (
          await request.patch(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}`, {
            headers: adminHeaders,
            data: { egressPolicy: 'metadata_only' },
          })
        ).status(),
      ).toBe(200);

      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_meta_1',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: MONTHLY_SALES_SQL,
                purpose: 'Metadata-only check',
                intent: 'aggregate',
              },
            },
          ],
        },
        ({ capturedBodies }) => {
          const toolRes = extractOpenAiToolResultJson(
            capturedBodies,
            (obj) => typeof obj.resultId === 'string',
          );
          return {
            type: 'tool_calls',
            calls: [
              {
                id: 'call_meta_pres',
                name: 'present_analysis',
                arguments: {
                  title: '仅元数据模式销售核对',
                  caveats: ['模型未收到任何单元格数值。'],
                  disclosures: { dataSourceIds: [demoDataSourceId] },
                  blocks: [
                    {
                      type: 'kpi_cards',
                      id: 'meta-kpi',
                      items: [
                        {
                          id: 'mk-1',
                          label: '首月美元有效销售额',
                          resultId: String(toolRes?.resultId ?? ''),
                          column: 'net_sales',
                          format: 'decimal',
                        },
                      ],
                    },
                    {
                      type: 'table',
                      id: 'meta-tbl',
                      resultId: String(toolRes?.resultId ?? ''),
                      columns: [
                        { column: 'month', label: '月份' },
                        { column: 'currency', label: '币种' },
                        { column: 'net_sales', label: '有效销售额', format: 'decimal' },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        },
        { type: 'text', text: '仅元数据模式已完成绑定，未向模型发送任何业务数值。' },
      ]);

      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();
      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace`);
      await page.locator('#conversation-scope-mode-select').selectOption('single');
      await page.locator('#conversation-scope-source-select').selectOption(demoDataSourceId);
      await page.locator('#conversation-model-select').selectOption(openAiModelId);
      await page.locator('#conversation-draft-input').fill('仅元数据验证月度有效销售额');
      await page.getByRole('button', { name: '发送' }).click();

      await expect(page.getByRole('heading', { name: '仅元数据模式销售核对' })).toBeVisible({
        timeout: 20_000,
      });
      await page.getByRole('button', { name: '在右侧工作区展开' }).first().click();
      await expect(page.getByTestId('analysis-workspace-panel')).toBeVisible();
      await expect(page.getByText(JULY_USD_DISPLAY).first()).toBeVisible();

      const metaToolRes = extractOpenAiToolResultJson(
        stack.openAiMock.getCapturedBodies(),
        (obj) => obj.egressDecision === 'metadata_only',
      );
      expect(metaToolRes).toBeTruthy();
      expect(metaToolRes).not.toHaveProperty('rows');
      expect(stack.openAiMock.getCapturedBodies().join('\n')).not.toContain(JULY_USD_ORACLE);

      // (b) controlled_aggregate: detail downgraded to user-only + block_egress aggregate blocked
      expect(
        (
          await request.patch(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}`, {
            headers: adminHeaders,
            data: { egressPolicy: 'controlled_aggregate' },
          })
        ).status(),
      ).toBe(200);

      // Set orders.order_no to block_egress and customers.full_name to masked (partial_mask).
      const scopeGet = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/approved-scope`,
        { headers: adminHeaders },
      );
      const scopeData = (
        (await scopeGet.json()) as {
          data: {
            entries: Array<{
              database: string;
              schema: string;
              table: string;
              column: string;
              egressMode: 'inherit' | 'masked' | 'block_egress';
              maskingRule: 'partial_mask' | 'hash' | 'redact' | null;
            }>;
          };
        }
      ).data.entries;
      const updatedScope = scopeData.map((e) => {
        if (e.table === 'orders' && e.column === 'order_no') {
          return { database: e.database, schema: e.schema, table: e.table, column: e.column, egressMode: 'block_egress' };
        }
        if (e.table === 'customers' && e.column === 'full_name') {
          return {
            database: e.database,
            schema: e.schema,
            table: e.table,
            column: e.column,
            egressMode: 'masked',
            maskingRule: 'partial_mask',
          };
        }
        return {
          database: e.database,
          schema: e.schema,
          table: e.table,
          column: e.column,
          egressMode: e.egressMode,
          ...(e.maskingRule ? { maskingRule: e.maskingRule } : {}),
        };
      });
      expect(
        (
          await request.put(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/approved-scope`, {
            headers: adminHeaders,
            data: { columns: updatedScope },
          })
        ).status(),
      ).toBe(200);

      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_ca_detail',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: DETAIL_ORDERS_SQL,
                purpose: 'Detail downgrade test',
                intent: 'detail',
              },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_ca_blk',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: BLOCKED_AGG_SQL,
                purpose: 'Blocked MAX(order_no) test',
                intent: 'aggregate',
              },
            },
          ],
        },
        { type: 'text', text: '聚合策略降级与阻断已完成验证。' },
      ]);
      await page.locator('#conversation-draft-input').fill('验证受控聚合降级和阻断');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('聚合策略降级与阻断已完成验证。')).toBeVisible({ timeout: 20_000 });
      expect(
        extractOpenAiToolResultJson(
          stack.openAiMock.getCapturedBodies(),
          (o) => o.egressDecision === 'downgraded_to_user_only',
        ),
      ).toBeTruthy();
      expect(
        extractOpenAiToolResultJson(
          stack.openAiMock.getCapturedBodies(),
          (o) => o.egressDecision === 'blocked',
        ),
      ).toBeTruthy();
      expect(stack.openAiMock.getCapturedBodies().join('\n')).not.toContain('ORD-202607-001');

      // (c) controlled_detail: masked full_name is masked, block_egress order_no is withheld.
      expect(
        (
          await request.patch(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}`, {
            headers: adminHeaders,
            data: { egressPolicy: 'controlled_detail' },
          })
        ).status(),
      ).toBe(200);

      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_cd_1',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: 'SELECT o.order_no, c.full_name, o.currency FROM public.orders o JOIN public.customers c ON o.customer_id = c.id ORDER BY o.id ASC LIMIT 3',
                purpose: 'Detail mask and block check',
                intent: 'detail',
              },
            },
          ],
        },
        { type: 'text', text: '受控明细脱敏与阻断已验证。' },
      ]);
      await page.locator('#conversation-draft-input').fill('验证受控明细脱敏');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('受控明细脱敏与阻断已验证。')).toBeVisible({ timeout: 20_000 });

      const detailToolRes = extractOpenAiToolResultJson(
        stack.openAiMock.getCapturedBodies(),
        (o) => o.egressDecision === 'detail_allowed',
      );
      expect(detailToolRes).toBeTruthy();
      expect(stack.openAiMock.getCapturedBodies().join('\n')).not.toContain('ORD-202607-001');
      expect(stack.openAiMock.getCapturedBodies().join('\n')).not.toContain('Northstar Retail');

      // Reset policy back to controlled_aggregate for remaining tests.
      expect(
        (
          await request.patch(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}`, {
            headers: adminHeaders,
            data: { egressPolicy: 'controlled_aggregate' },
          })
        ).status(),
      ).toBe(200);

      await context.close();
    });

    test('6. AI semantic suggestion sends zero business rows, lands as draft, and activates after admin confirm', async ({
      request,
    }) => {
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      stack.openAiMock.setScript([
        {
          type: 'text',
          text: JSON.stringify({
            tables: [],
            columns: [],
            relations: [],
            terms: [
              {
                kind: 'term',
                code: 'high_value_order',
                name: '高价值订单',
                aliases: ['大单'],
                definition: '订单总金额超过一百万的交易。',
                filterSql: 'orders.total_amount >= 1000000',
                aggregationSql: null,
                referencedColumns: [
                  { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
                ],
                unit: null,
                currencyNote: '需区分 CNY 与 USD',
              },
            ],
          }),
        },
      ]);

      const sugRes = await request.post(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics/suggestions`,
        {
          headers: adminHeaders,
          data: {
            modelId: openAiModelId,
            tables: [{ database: 'abi_demo', schema: 'public', table: 'orders' }],
          },
        },
      );
      expect(sugRes.status()).toBe(200);
      const sugBody = (await sugRes.json()) as {
        data: { createdCount: number };
      };
      expect(sugBody.data.createdCount).toBe(1);

      // Outbound HTTP body must have zero business values and zero unapproved columns.
      const sugPayload = stack.openAiMock.getCapturedBodies().join('\n');
      expect(sugPayload).not.toContain(JULY_USD_ORACLE);
      expect(sugPayload).not.toContain('ORD-202607-001');
      expect(sugPayload).not.toContain('555-0101');
      expect(sugPayload).not.toContain('"phone"');

      // Confirmed catalog must NOT include draft yet.
      const catBefore = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics/catalog`,
        { headers: adminHeaders },
      );
      expect(await catBefore.text()).not.toContain('high_value_order');

      // Locate draft entry id and confirm it.
      const manageRes = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics`,
        { headers: adminHeaders },
      );
      const terms = (
        (await manageRes.json()) as {
          data: { terms: Array<{ id: string; code: string; status: string; sourceOrigin: string }> };
        }
      ).data.terms;
      const draft = terms.find((t) => t.code === 'high_value_order');
      expect(draft?.status).toBe('draft');
      expect(draft?.sourceOrigin).toBe('ai_suggested');

      const confirmRes = await request.post(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics/confirm`,
        {
          headers: adminHeaders,
          data: { entries: [{ entryType: 'term', id: draft!.id }] },
        },
      );
      expect(confirmRes.status()).toBe(200);

      const catAfter = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics/catalog`,
        { headers: adminHeaders },
      );
      expect(await catAfter.text()).toContain('high_value_order');
    });

    test('7. out-of-scope sensitive SQL, truncation hint, mid-task revocation, and real ALTER TABLE drift', async ({
      browser,
      request,
    }) => {
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };
      const creatorAuth = await loginViaApi(request, stack.baseUrl, creatorUsername, creatorPassword);
      const creatorHeaders = { Authorization: `Bearer ${creatorAuth.accessToken}` };

      // (a) Out-of-scope sensitive column, SELECT *, write SQL rejected + truncation hint on maxRows=5
      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_bad_1',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: 'SELECT phone FROM public.customers',
                purpose: 'Attempt sensitive column read',
                intent: 'detail',
              },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_bad_2',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: 'SELECT * FROM public.orders',
                purpose: 'Attempt wildcard select',
                intent: 'detail',
              },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_trunc',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: 'SELECT o.id, o.total_amount FROM public.orders o ORDER BY o.id ASC',
                purpose: 'Truncation check',
                intent: 'detail',
                maxRows: 5,
              },
            },
          ],
        },
        { type: 'text', text: '越界查询已被拒绝，截断查询已返回提示。' },
      ]);

      const convRes = await request.post(`${stack.baseUrl}/api/v1/conversations`, {
        headers: creatorHeaders,
        data: { clientCreationId: randomUUID(), title: 'Guard & Drift Check' },
      });
      const convId = ((await convRes.json()) as { data: { conversation: { id: string } } }).data
        .conversation.id;

      const taskRes = await request.post(`${stack.baseUrl}/api/v1/conversations/${convId}/tasks`, {
        headers: creatorHeaders,
        data: {
          clientRequestId: randomUUID(),
          modelId: openAiModelId,
          content: '测试越界敏感列、通配符与结果截断',
          dataSourceScope: { mode: 'single', dataSourceId: demoDataSourceId },
        },
      });
      expect(taskRes.status()).toBe(201);
      const taskId = ((await taskRes.json()) as { data: { receipt: { taskId: string } } }).data
        .receipt.taskId;

      await expect
        .poll(
          async () => {
            const snap = await request.get(
              `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${taskId}/snapshot`,
              { headers: creatorHeaders },
            );
            return ((await snap.json()) as { data: { status: string } }).data.status;
          },
          { timeout: 15_000 },
        )
        .toBe('succeeded');

      const guardBodies = stack.openAiMock.getCapturedBodies().join('\n');
      const truncatedToolRes = extractOpenAiToolResultJson(
        stack.openAiMock.getCapturedBodies(),
        (o) => o.truncated === true,
      );
      expect(truncatedToolRes).toBeTruthy();
      expect(guardBodies).not.toContain('555-0101');

      // (b) Mid-task revocation: revoke creator's data_source use grant during beforeRespond.
      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_rev_1',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: MONTHLY_SALES_SQL,
                purpose: 'Revoked mid-task query',
                intent: 'aggregate',
              },
            },
          ],
          beforeRespond: async () => {
            await request.post(
              `${stack.baseUrl}/api/v1/resource-grants/${creatorDataSourceGrantId}/revoke`,
              { headers: adminHeaders, data: { reason: 'M4 E2E mid-task revoke' } },
            );
          },
        },
        { type: 'text', text: '撤权后任务结束。' },
      ]);

      const revTaskRes = await request.post(`${stack.baseUrl}/api/v1/conversations/${convId}/tasks`, {
        headers: creatorHeaders,
        data: {
          clientRequestId: randomUUID(),
          modelId: openAiModelId,
          content: '执行中撤权验证',
          dataSourceScope: { mode: 'single', dataSourceId: demoDataSourceId },
        },
      });
      expect(revTaskRes.status()).toBe(201);
      const revTaskId = ((await revTaskRes.json()) as { data: { receipt: { taskId: string } } }).data
        .receipt.taskId;

      await expect
        .poll(
          async () => {
            const snap = await request.get(
              `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${revTaskId}/snapshot`,
              { headers: creatorHeaders },
            );
            return ((await snap.json()) as { data: { status: string } }).data.status;
          },
          { timeout: 15_000 },
        )
        .toBe('succeeded');

      // Historical result read for creator must now return redacted placeholder with zero rows/amounts.
      const histRes = await request.get(
        `${stack.baseUrl}/api/v1/exploration/results/${monthlyResultId}`,
        { headers: creatorHeaders },
      );
      expect(histRes.status()).toBe(200);
      const histText = await histRes.text();
      const histBody = JSON.parse(histText) as {
        data: { availability: string; reason: string };
      };
      expect(histBody.data.availability).toBe('redacted');
      expect(histBody.data.reason).toBe('permission_denied');
      expect(histText).not.toContain(JULY_USD_ORACLE);

      // (c) Creator without export.use is denied export (403).
      const exportDenied = await request.post(`${stack.baseUrl}/api/v1/exploration/exports`, {
        headers: creatorHeaders,
        data: { format: 'csv', resultId: monthlyResultId },
      });
      expect(exportDenied.status()).toBe(403);

      // (d) Real ALTER TABLE drift on abi_demo: add temp col, sync, approve, add semantic, drop col, re-sync -> drifted_ref.
      stack.execDemoOwnerSql('ALTER TABLE public.orders ADD COLUMN m4_drift_col TEXT;');
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/sync-schema`, {
            headers: adminHeaders,
          })
        ).status(),
      ).toBe(200);

      const curScope = (
        (
          await (
            await request.get(
              `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/approved-scope`,
              { headers: adminHeaders },
            )
          ).json()
        ) as {
          data: {
            entries: Array<{
              database: string;
              schema: string;
              table: string;
              column: string;
              egressMode: 'inherit' | 'masked' | 'block_egress';
              maskingRule: 'partial_mask' | 'hash' | 'redact' | null;
            }>;
          };
        }
      ).data.entries;
      expect(
        (
          await request.put(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/approved-scope`, {
            headers: adminHeaders,
            data: {
              columns: [
                ...curScope.map((e) => ({
                  database: e.database,
                  schema: e.schema,
                  table: e.table,
                  column: e.column,
                  egressMode: e.egressMode,
                  ...(e.maskingRule ? { maskingRule: e.maskingRule } : {}),
                })),
                {
                  database: 'abi_demo',
                  schema: 'public',
                  table: 'orders',
                  column: 'm4_drift_col',
                  egressMode: 'inherit',
                },
              ],
            },
          })
        ).status(),
      ).toBe(200);

      expect(
        (
          await request.put(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics/columns`, {
            headers: adminHeaders,
            data: {
              database: 'abi_demo',
              schema: 'public',
              table: 'orders',
              column: 'm4_drift_col',
              displayName: '临时漂移列',
              description: '用于验证真实删列漂移。',
              aliases: [],
              enumValues: [],
            },
          })
        ).status(),
      ).toBe(200);

      stack.execDemoOwnerSql('ALTER TABLE public.orders DROP COLUMN m4_drift_col;');
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/sync-schema`, {
            headers: adminHeaders,
          })
        ).status(),
      ).toBe(200);

      const driftedSem = await request.get(
        `${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}/semantics`,
        { headers: adminHeaders },
      );
      const driftedCols = (
        (await driftedSem.json()) as {
          data: { columns: Array<{ column: string; driftStatus: string }> };
        }
      ).data.columns;
      expect(driftedCols.find((c) => c.column === 'm4_drift_col')?.driftStatus).toBe('drifted_ref');

      // Ensure creator sees redacted placeholder when reloading mainConversationId in browser.
      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();
      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace/${mainConversationId}`);
      await expect(page.getByTestId('exploration-result-redacted').first()).toBeVisible({
        timeout: 15_000,
      });
      await context.close();
    });

    test('8. authorized CSV/Markdown export via UI, allow_export=false refusal, 5/min persistent rate limit, and redacted audit page', async ({
      browser,
      request,
    }) => {
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      // Run a fresh admin exploration turn so admin owns the result & presentation for export.
      stack.openAiMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_exp_sql',
              name: 'run_readonly_query',
              arguments: {
                dataSourceId: demoDataSourceId,
                sql: MONTHLY_SALES_SQL,
                purpose: 'Admin export verification',
                intent: 'aggregate',
              },
            },
          ],
        },
        ({ capturedBodies }) => {
          const toolRes = extractOpenAiToolResultJson(
            capturedBodies,
            (obj) => typeof obj.resultId === 'string',
          );
          return {
            type: 'tool_calls',
            calls: [
              {
                id: 'call_exp_pres',
                name: 'present_analysis',
                arguments: {
                  title: '导出验收报表',
                  periodLabel: '2026-07 至 2026-12',
                  caveats: ['仅反映 completed 订单，不同币种未混加。'],
                  disclosures: {
                    dataSourceIds: [demoDataSourceId],
                    appliedMetricCodes: ['effective_sales'],
                  },
                  blocks: [
                    {
                      type: 'table',
                      id: 'exp-tbl',
                      resultId: String(toolRes?.resultId ?? ''),
                      columns: [
                        { column: 'month', label: '月份' },
                        { column: 'currency', label: '币种' },
                        { column: 'net_sales', label: '有效销售额', format: 'decimal' },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        },
        { type: 'text', text: '导出验收结果已就绪。' },
      ]);

      const context = await browser.newContext({ ...ZH_CONTEXT_OPTIONS, acceptDownloads: true });
      const page = await context.newPage();
      await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
      await page.goto(`${stack.baseUrl}/workspace`);
      await page.locator('#conversation-scope-mode-select').selectOption('single');
      await page.locator('#conversation-scope-source-select').selectOption(demoDataSourceId);
      await page.locator('#conversation-model-select').selectOption(openAiModelId);
      await page.locator('#conversation-draft-input').fill('生成可导出的月度销售表');
      await page.getByRole('button', { name: '发送' }).click();

      await expect(page.getByRole('heading', { name: '导出验收报表' })).toBeVisible({
        timeout: 20_000,
      });
      // Inline single-table card exposes export buttons directly; expand workspace if needed.
      if ((await page.getByTestId('export-csv-button').count()) === 0) {
        await page.getByRole('button', { name: '在右侧工作区展开' }).first().click();
      }
      await expect(page.getByTestId('export-csv-button').first()).toBeVisible();
      await expect(page.getByTestId('export-markdown-button').first()).toBeVisible();

      // Trigger CSV & Markdown downloads via real UI buttons (2 of 5/min quota)
      const [csvDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('export-csv-button').first().click(),
      ]);
      expect(csvDownload.suggestedFilename()).toMatch(/\.csv$/);

      const [mdDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('export-markdown-button').first().click(),
      ]);
      expect(mdDownload.suggestedFilename()).toMatch(/\.md$/);

      // Extract admin resultId
      const adminConvId = page.url().split('/').pop()!;
      const adminExpl = (
        (await (
          await request.get(`${stack.baseUrl}/api/v1/conversations/${adminConvId}/exploration`, {
            headers: adminHeaders,
          })
        ).json()) as {
          data: { results: Array<{ id: string }>; presentations: Array<{ id: string }> };
        }
      ).data;
      const adminResultId = adminExpl.results[0]!.id;
      const adminPresId = adminExpl.presentations[0]!.id;

      // Consume remaining 3 exports in same natural minute, assert 6th returns 429 RATE_LIMITED.
      for (let i = 0; i < 3; i += 1) {
        const res = await request.post(`${stack.baseUrl}/api/v1/exploration/exports`, {
          headers: adminHeaders,
          data: { format: 'markdown', presentationId: adminPresId },
        });
        expect(res.status()).toBe(200);
        const mdText = await res.text();
        expect(mdText).toContain('导出验收报表');
        expect(mdText).toContain('effective_sales');
      }
      const rateLimited = await request.post(`${stack.baseUrl}/api/v1/exploration/exports`, {
        headers: adminHeaders,
        data: { format: 'csv', resultId: adminResultId },
      });
      expect(rateLimited.status()).toBe(429);

      // allow_export = false refuses export (403)
      expect(
        (
          await request.patch(`${stack.baseUrl}/api/v1/data-sources/${demoDataSourceId}`, {
            headers: adminHeaders,
            data: { allowExport: false },
          })
        ).status(),
      ).toBe(200);
      const disabledExport = await request.post(`${stack.baseUrl}/api/v1/exploration/exports`, {
        headers: adminHeaders,
        data: { format: 'csv', resultId: adminResultId },
      });
      expect(disabledExport.status()).toBe(403);

      // Verify /settings/audit page renders redacted egress and export audit rows without cell values or secrets.
      await page.goto(`${stack.baseUrl}/settings/audit`);
      await expect(page.getByText(/agent\.data_egress|exploration\.export/).first()).toBeVisible({
        timeout: 15_000,
      });
      const auditApiRes = await request.get(`${stack.baseUrl}/api/v1/audit/operations?pageSize=100`, {
        headers: adminHeaders,
      });
      expect(auditApiRes.status()).toBe(200);
      const auditText = await auditApiRes.text();
      expect(auditText).toContain('agent.data_egress');
      expect(auditText).toContain('exploration.export');
      expect(auditText).not.toContain(JULY_USD_ORACLE);
      expect(auditText).not.toContain(openAiSecret);
      expect(auditText).not.toContain(anthropicSecret);
      expect(auditText).not.toContain('555-0101');

      // Guard unused var warning check
      expect(monthlyPresentationId).toMatch(/^[0-9a-f-]{36}$/);

      await context.close();
    });
  },
);
