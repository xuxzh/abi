import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { startManagedM3Stack, type ManagedM3Stack } from './helpers/m3-stack.js';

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

test.describe.serial(
  'M3 full-stack acceptance (real PG 18 + built API/Web + local dual-protocol mock models)',
  () => {
    test.skip(
      !testDbUrl,
      'ABI_E2E_DB_URL must be set to an isolated empty PostgreSQL 18 database to run M3 acceptance E2E.',
    );

    let stack: ManagedM3Stack;

    const adminUsername = 'm3_admin';
    const adminPassword = makePassword('M3Adm');

    const creatorUsername = 'm3_creator';
    const creatorPassword = makePassword('M3Crt');

    const viewerUsername = 'm3_viewer';
    const viewerPassword = makePassword('M3Vwr');

    const openAiSecret = `sk-e2e-openai-${randomBytes(8).toString('hex')}`;
    const anthropicSecret = `sk-ant-e2e-${randomBytes(8).toString('hex')}`;

    let creatorRoleId = '';
    let openAiProviderId = '';
    let openAiModelId = '';
    let openAiGrantId = '';
    let anthropicProviderId = '';
    let anthropicModelId = '';
    let mainConversationId = '';

    test.beforeAll(async ({ request }) => {
      if (!testDbUrl) return;
      stack = await startManagedM3Stack(testDbUrl);

      // 1. Verify unconfigured-model health before bootstrap & setup.
      const healthRes = await request.get(`${stack.baseUrl}/health`);
      expect(healthRes.status()).toBe(200);
      const healthBody = (await healthRes.json()) as {
        status: string;
        checks?: { model?: { status?: string } };
      };
      expect(healthBody.status).toBe('ok');
      expect(healthBody.checks?.model?.status).toBe('not_configured');

      // 2. Bootstrap initial admin.
      const setupRes = await request.post(`${stack.baseUrl}/api/v1/setup/bootstrap`, {
        data: {
          bootstrapToken: stack.bootstrapToken,
          username: adminUsername,
          displayName: 'M3 Admin',
          password: adminPassword,
        },
      });
      expect(setupRes.status()).toBe(201);

      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      // 3. Look up built-in roles.
      const rolesRes = await request.get(`${stack.baseUrl}/api/v1/roles`, {
        headers: adminHeaders,
      });
      expect(rolesRes.status()).toBe(200);
      const rolesBody = (await rolesRes.json()) as {
        data: { items: Array<{ id: string; code: string }> };
      };
      const creatorRole = rolesBody.data.items.find((r) => r.code === 'creator');
      const viewerRole = rolesBody.data.items.find((r) => r.code === 'viewer');
      expect(creatorRole, 'built-in creator role must exist').toBeTruthy();
      expect(viewerRole, 'built-in viewer role must exist').toBeTruthy();
      creatorRoleId = creatorRole!.id;

      // 4. Create creator (chat.use, zero data sources) and viewer (no chat.use).
      const createCreatorRes = await request.post(`${stack.baseUrl}/api/v1/users`, {
        headers: adminHeaders,
        data: {
          username: creatorUsername,
          displayName: 'M3 Creator',
          password: creatorPassword,
          roleIds: [creatorRole!.id],
        },
      });
      expect(createCreatorRes.status()).toBe(201);

      const createViewerRes = await request.post(`${stack.baseUrl}/api/v1/users`, {
        headers: adminHeaders,
        data: {
          username: viewerUsername,
          displayName: 'M3 Viewer',
          password: viewerPassword,
          roleIds: [viewerRole!.id],
        },
      });
      expect(createViewerRes.status()).toBe(201);
    });

    test.afterAll(async () => {
      await stack?.stop();
    });

    test('1. admin registers dual-protocol providers, probes them, registers models, and grants creator role', async ({
      browser,
      request,
    }) => {
      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();

      await loginViaUi(page, stack.baseUrl, adminUsername, adminPassword);
      await page.goto(`${stack.baseUrl}/settings/models`);
      await expect(page.getByRole('button', { name: '新建供应商' })).toBeVisible();

      // Create OpenAI provider via UI
      await page.getByRole('button', { name: '新建供应商' }).click();
      await page.locator('#provider-name').fill('E2E OpenAI Mock');
      await page.locator('#provider-protocol').selectOption('openai_chat_completions');
      await page.locator('#provider-base-url').fill(`${stack.openAiMock.baseUrl}/v1`);
      await page.locator('#provider-auth-mode').selectOption('api_key');
      await page.locator('#provider-api-key').fill(openAiSecret);
      await page.locator('input[type="checkbox"]').first().check();
      const createProviderRespPromise = page.waitForResponse(
        (res) => res.url().includes('/api/v1/model-providers') && res.request().method() === 'POST',
      );
      await page.getByRole('button', { name: '保存' }).click();
      const createProviderResp = await createProviderRespPromise;
      expect(
        createProviderResp.status(),
        `POST /api/v1/model-providers failed: ${await createProviderResp.text()}`,
      ).toBe(201);

      await expect(page.getByRole('heading', { name: 'E2E OpenAI Mock' })).toBeVisible();

      // Admin API verification: keys are never echoed; register Anthropic provider, models, probes & grants.
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      const listProvidersRes = await request.get(`${stack.baseUrl}/api/v1/model-providers`, {
        headers: adminHeaders,
      });
      expect(listProvidersRes.status()).toBe(200);
      const listProvidersText = await listProvidersRes.text();
      expect(listProvidersText).not.toContain(openAiSecret);
      const listProvidersBody = JSON.parse(listProvidersText) as {
        data: { items: Array<{ id: string; name: string }> };
      };
      const oaiProvider = listProvidersBody.data.items.find((p) => p.name === 'E2E OpenAI Mock');
      expect(oaiProvider).toBeTruthy();
      openAiProviderId = oaiProvider!.id;

      // Probe OpenAI provider
      const probeOaiRes = await request.post(
        `${stack.baseUrl}/api/v1/model-providers/${openAiProviderId}/test`,
        { headers: adminHeaders, data: {} },
      );
      expect(probeOaiRes.status()).toBe(200);
      const probeOaiBody = (await probeOaiRes.json()) as { data: { ok: boolean } };
      expect(probeOaiBody.data.ok).toBe(true);

      // Register OpenAI model
      const createOaiModelRes = await request.post(
        `${stack.baseUrl}/api/v1/model-providers/${openAiProviderId}/models`,
        {
          headers: adminHeaders,
          data: {
            upstreamModelId: 'gpt-e2e-mock',
            displayName: 'GPT E2E Mock',
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            currency: 'USD',
            inputPricePerMillion: '1.0000',
            outputPricePerMillion: '2.0000',
          },
        },
      );
      expect(createOaiModelRes.status()).toBe(201);
      openAiModelId = ((await createOaiModelRes.json()) as { data: { id: string } }).data.id;

      // Probe OpenAI model capabilities so text_ready & streaming_ready become true
      const probeOaiModelRes = await request.post(
        `${stack.baseUrl}/api/v1/models/${openAiModelId}/probe`,
        { headers: adminHeaders, data: {} },
      );
      expect(probeOaiModelRes.status()).toBe(200);
      const probeOaiModelBody = (await probeOaiModelRes.json()) as {
        data: { chatReady: boolean };
      };
      expect(probeOaiModelBody.data.chatReady).toBe(true);

      // Create Anthropic provider via API
      const createAntRes = await request.post(`${stack.baseUrl}/api/v1/model-providers`, {
        headers: adminHeaders,
        data: {
          name: 'E2E Anthropic Mock',
          protocol: 'anthropic_messages',
          baseUrl: stack.anthropicMock.baseUrl,
          authMode: 'api_key',
          apiKey: anthropicSecret,
          allowPrivateHttp: true,
        },
      });
      expect(createAntRes.status()).toBe(201);
      const createAntText = await createAntRes.text();
      expect(createAntText).not.toContain(anthropicSecret);
      anthropicProviderId = (JSON.parse(createAntText) as { data: { id: string } }).data.id;

      // Probe Anthropic provider
      const probeAntRes = await request.post(
        `${stack.baseUrl}/api/v1/model-providers/${anthropicProviderId}/test`,
        { headers: adminHeaders, data: {} },
      );
      expect(probeAntRes.status()).toBe(200);
      expect(((await probeAntRes.json()) as { data: { ok: boolean } }).data.ok).toBe(true);

      // Register Anthropic model
      const createAntModelRes = await request.post(
        `${stack.baseUrl}/api/v1/model-providers/${anthropicProviderId}/models`,
        {
          headers: adminHeaders,
          data: {
            upstreamModelId: 'claude-e2e-mock',
            displayName: 'Claude E2E Mock',
            contextWindowTokens: 128000,
            maxOutputTokens: 4096,
            currency: 'USD',
            inputPricePerMillion: '2.0000',
            outputPricePerMillion: '4.0000',
          },
        },
      );
      expect(createAntModelRes.status()).toBe(201);
      anthropicModelId = ((await createAntModelRes.json()) as { data: { id: string } }).data.id;

      // Probe Anthropic model capabilities so text_ready & streaming_ready become true
      const probeAntModelRes = await request.post(
        `${stack.baseUrl}/api/v1/models/${anthropicModelId}/probe`,
        { headers: adminHeaders, data: {} },
      );
      expect(probeAntModelRes.status()).toBe(200);
      const probeAntModelBody = (await probeAntModelRes.json()) as {
        data: { chatReady: boolean };
      };
      expect(probeAntModelBody.data.chatReady).toBe(true);

      // Grant creator role explicit use access to both models
      const grantOaiRes = await request.post(
        `${stack.baseUrl}/api/v1/models/${openAiModelId}/grants`,
        { headers: adminHeaders, data: { roleId: creatorRoleId } },
      );
      expect(grantOaiRes.status()).toBe(201);
      openAiGrantId = ((await grantOaiRes.json()) as { data: { id: string } }).data.id;

      const grantAntRes = await request.post(
        `${stack.baseUrl}/api/v1/models/${anthropicModelId}/grants`,
        { headers: adminHeaders, data: { roleId: creatorRoleId } },
      );
      expect(grantAntRes.status()).toBe(201);

      // Set OpenAI model as default
      const defaultRes = await request.get(`${stack.baseUrl}/api/v1/models/default`, {
        headers: adminHeaders,
      });
      expect(defaultRes.status()).toBe(200);
      const defaultVersion = (
        (await defaultRes.json()) as { data: { version: number } }
      ).data.version;
      const setDefaultRes = await request.put(`${stack.baseUrl}/api/v1/models/default`, {
        headers: adminHeaders,
        data: { modelId: openAiModelId, version: defaultVersion },
      });
      expect(setDefaultRes.status()).toBe(200);

      await context.close();
    });

    test('2. creator multi-turn chat, skill selection, and SafeMarkdown blocks XSS and external images', async ({
      browser,
    }) => {
      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();

      const externalRequests: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('evil.invalid')) {
          externalRequests.push(req.url());
        }
      });

      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace`);
      await expect(page.locator('#conversation-draft-input')).toBeVisible();

      // Turn 1: Store marker
      await page.locator('#conversation-model-select').selectOption(openAiModelId);
      await page.locator('#conversation-draft-input').fill('Please remember MEMO_ALPHA_42');
      await page.getByRole('button', { name: '发送' }).click();

      await expect(page.getByText('openai:stored:MEMO_ALPHA_42')).toBeVisible({ timeout: 15_000 });
      await expect(page).toHaveURL(/\/workspace\/[0-9a-f-]+$/);
      mainConversationId = page.url().split('/').pop()!;

      // Turn 2: Recall marker from multi-turn context
      await page.locator('#conversation-draft-input').fill('RECALL_MARKER now');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('openai:recalled:MEMO_ALPHA_42')).toBeVisible({
        timeout: 15_000,
      });

      // Turn 3: Explicit built-in skill selection
      await page.locator('#conversation-skill-select').selectOption('structured-answer');
      await page.locator('#conversation-draft-input').fill('SKILL_CHECK verify');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('openai:skill:active')).toBeVisible({ timeout: 15_000 });

      // Turn 4: Malicious Markdown renders safely with zero script execution & zero external image loads
      await page.locator('#conversation-draft-input').fill('XSS_CHECK render');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('Safe heading')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/已阻止外部图片自动加载/)).toBeVisible();
      await expect(page.locator('a[href="https://example.com/docs"]')).toBeVisible();
      await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
      await expect(page.locator('img[src*="evil.invalid"]')).toHaveCount(0);
      const xssRan = await page.evaluate(
        () => (window as unknown as { __xss_ran?: boolean }).__xss_ran === true,
      );
      expect(xssRan).toBe(false);
      expect(externalRequests).toEqual([]);

      await context.close();
    });

    test('3. cross-provider switch confirmation and SSE slow stream refresh convergence', async ({
      browser,
    }) => {
      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const page = await context.newPage();

      await loginViaUi(page, stack.baseUrl, creatorUsername, creatorPassword);
      await page.goto(`${stack.baseUrl}/workspace/${mainConversationId}`);
      await expect(page.getByText('openai:stored:MEMO_ALPHA_42')).toBeVisible();

      // Trigger cross-provider confirmation when switching from OpenAI to Anthropic
      await page.locator('#conversation-model-select').selectOption(anthropicModelId);
      const confirmDialog = page.getByRole('alertdialog', { name: '确认切换模型接收方' });
      await expect(confirmDialog).toBeVisible();

      // Cancel switch does not switch to Anthropic (remains default / OpenAI)
      await confirmDialog.getByRole('button', { name: '取消切换' }).click();
      await expect(confirmDialog).toBeHidden();
      await expect(page.locator('#conversation-model-select')).not.toHaveValue(anthropicModelId);

      // Re-select Anthropic and confirm "仅本轮"
      await page.locator('#conversation-model-select').selectOption(anthropicModelId);
      await expect(confirmDialog).toBeVisible();
      await confirmDialog.getByRole('button', { name: '仅本轮' }).click();
      await expect(confirmDialog).toBeHidden();

      await page.locator('#conversation-draft-input').fill('RECALL_MARKER after switch');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('anthropic:recalled:NONE')).toBeVisible({ timeout: 15_000 });

      // Slow SSE stream + refresh mid-stream converges to final persisted answer
      stack.anthropicMock.resetMetrics();
      await page.locator('#conversation-draft-input').fill('SLOW_STREAM refresh test');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText('SLOW_PARTIAL_MARKER_ANTHROPIC')).toBeVisible({
        timeout: 15_000,
      });

      // Reload mid-stream, then release upstream slow stream
      await page.reload();
      stack.anthropicMock.releaseSlowStreams();
      await expect(page.getByText('SLOW_PARTIAL_MARKER_ANTHROPIC_COMPLETE')).toBeVisible({
        timeout: 15_000,
      });
      // Upstream must only have been invoked once for that submission
      expect(stack.anthropicMock.getRequestCount()).toBe(1);

      await context.close();
    });

    test('4. user cancel keeps partial fragment, whereas mid-stream revocation hides secret fragment everywhere', async ({
      request,
    }) => {
      const creatorAuth = await loginViaApi(request, stack.baseUrl, creatorUsername, creatorPassword);
      const creatorHeaders = { Authorization: `Bearer ${creatorAuth.accessToken}` };
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };

      // Create dedicated conversation for cancel & revocation checks
      const convRes = await request.post(`${stack.baseUrl}/api/v1/conversations`, {
        headers: creatorHeaders,
        data: { clientCreationId: randomUUID(), title: 'Cancel & Revoke E2E' },
      });
      expect(convRes.status()).toBe(201);
      const convId = ((await convRes.json()) as { data: { conversation: { id: string } } }).data
        .conversation.id;

      // (a) User-initiated cancel retains partial fragment
      const cancelTaskRes = await request.post(
        `${stack.baseUrl}/api/v1/conversations/${convId}/tasks`,
        {
          headers: creatorHeaders,
          data: {
            clientRequestId: randomUUID(),
            modelId: openAiModelId,
            content: 'SLOW_STREAM user cancel',
          },
        },
      );
      expect(cancelTaskRes.status()).toBe(201);
      const cancelTaskId = (
        (await cancelTaskRes.json()) as { data: { receipt: { taskId: string } } }
      ).data.receipt.taskId;

      await expect
        .poll(
          async () => {
            const snap = await request.get(
              `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${cancelTaskId}/snapshot`,
              { headers: creatorHeaders },
            );
            const body = (await snap.json()) as { data: { message: { content: string } | null } };
            return body.data.message?.content ?? '';
          },
          { timeout: 10_000 },
        )
        .toContain('SLOW_PARTIAL_MARKER_START');

      const doCancelRes = await request.post(
        `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${cancelTaskId}/cancel`,
        { headers: creatorHeaders },
      );
      expect(doCancelRes.status()).toBe(200);

      await expect
        .poll(
          async () => {
            const snap = await request.get(
              `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${cancelTaskId}/snapshot`,
              { headers: creatorHeaders },
            );
            const body = (await snap.json()) as { data: { status: string } };
            return body.data.status;
          },
          { timeout: 10_000 },
        )
        .toBe('cancelled');

      const cancelledSnap = (await (
        await request.get(
          `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${cancelTaskId}/snapshot`,
          { headers: creatorHeaders },
        )
      ).json()) as { data: { message: { content: string } | null } };
      expect(cancelledSnap.data.message?.content ?? '').toContain('SLOW_PARTIAL_MARKER_START');

      // (b) Security revocation hides partial fragment everywhere (Q54)
      const revokeTaskRes = await request.post(
        `${stack.baseUrl}/api/v1/conversations/${convId}/tasks`,
        {
          headers: creatorHeaders,
          data: {
            clientRequestId: randomUUID(),
            modelId: openAiModelId,
            content: 'REVOKE_STREAM security test',
          },
        },
      );
      expect(revokeTaskRes.status()).toBe(201);
      const revokeTaskId = (
        (await revokeTaskRes.json()) as { data: { receipt: { taskId: string } } }
      ).data.receipt.taskId;

      await expect
        .poll(
          async () => {
            const snap = await request.get(
              `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${revokeTaskId}/snapshot`,
              { headers: creatorHeaders },
            );
            const body = (await snap.json()) as { data: { message: { content: string } | null } };
            return body.data.message?.content ?? '';
          },
          { timeout: 10_000 },
        )
        .toContain('SECRET_REVOKE_FRAGMENT_9911');

      // Admin revokes creator role's OpenAI model grant mid-stream
      const revokeGrantRes = await request.post(
        `${stack.baseUrl}/api/v1/models/${openAiModelId}/grants/${openAiGrantId}/revoke`,
        { headers: adminHeaders, data: { reason: 'E2E security revocation test' } },
      );
      expect(revokeGrantRes.status()).toBe(200);

      // Snapshot and messages must never leak the hidden partial fragment
      await expect
        .poll(
          async () => {
            const snap = await request.get(
              `${stack.baseUrl}/api/v1/conversations/${convId}/tasks/${revokeTaskId}/snapshot`,
              { headers: creatorHeaders },
            );
            const text = await snap.text();
            return !text.includes('SECRET_REVOKE_FRAGMENT_9911');
          },
          { timeout: 10_000 },
        )
        .toBe(true);

      const msgsRes = await request.get(
        `${stack.baseUrl}/api/v1/conversations/${convId}/messages`,
        { headers: creatorHeaders },
      );
      expect(msgsRes.status()).toBe(200);
      expect(await msgsRes.text()).not.toContain('SECRET_REVOKE_FRAGMENT_9911');

      stack.openAiMock.releaseSlowStreams();
    });

    test('5. unauthorized access denied, secrets absent from audit, archive/restore/delete, and multi-tab logout isolation', async ({
      browser,
      request,
    }) => {
      // Viewer lacks chat.use and model.manage
      const viewerAuth = await loginViaApi(request, stack.baseUrl, viewerUsername, viewerPassword);
      const viewerHeaders = { Authorization: `Bearer ${viewerAuth.accessToken}` };
      expect(
        (await request.get(`${stack.baseUrl}/api/v1/conversations`, { headers: viewerHeaders }))
          .status(),
      ).toBe(403);
      expect(
        (await request.get(`${stack.baseUrl}/api/v1/model-providers`, { headers: viewerHeaders }))
          .status(),
      ).toBe(403);

      // Audit logs never contain raw provider API keys
      const adminAuth = await loginViaApi(request, stack.baseUrl, adminUsername, adminPassword);
      const adminHeaders = { Authorization: `Bearer ${adminAuth.accessToken}` };
      const auditRes = await request.get(`${stack.baseUrl}/api/v1/audit/operations`, {
        headers: adminHeaders,
      });
      expect(auditRes.status()).toBe(200);
      const auditText = await auditRes.text();
      expect(auditText).not.toContain(openAiSecret);
      expect(auditText).not.toContain(anthropicSecret);

      // Archive, restore, and soft-delete lifecycle
      const creatorAuth = await loginViaApi(request, stack.baseUrl, creatorUsername, creatorPassword);
      const creatorHeaders = { Authorization: `Bearer ${creatorAuth.accessToken}` };
      const convRes = await request.post(`${stack.baseUrl}/api/v1/conversations`, {
        headers: creatorHeaders,
        data: { clientCreationId: randomUUID(), title: 'Lifecycle Test' },
      });
      expect(convRes.status()).toBe(201);
      const lifecycleId = ((await convRes.json()) as { data: { conversation: { id: string } } })
        .data.conversation.id;

      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/conversations/${lifecycleId}/archive`, {
            headers: creatorHeaders,
          })
        ).status(),
      ).toBe(200);
      expect(
        (
          await request.post(`${stack.baseUrl}/api/v1/conversations/${lifecycleId}/restore`, {
            headers: creatorHeaders,
          })
        ).status(),
      ).toBe(200);
      expect(
        (
          await request.delete(`${stack.baseUrl}/api/v1/conversations/${lifecycleId}`, {
            headers: creatorHeaders,
          })
        ).status(),
      ).toBe(200);
      expect(
        (
          await request.get(`${stack.baseUrl}/api/v1/conversations/${lifecycleId}`, {
            headers: creatorHeaders,
          })
        ).status(),
      ).toBe(404);

      // Multi-tab session refresh & logout isolation in same browser context
      const context = await browser.newContext(ZH_CONTEXT_OPTIONS);
      const tab1 = await context.newPage();
      const tab2 = await context.newPage();

      await loginViaUi(tab1, stack.baseUrl, creatorUsername, creatorPassword);
      await tab2.goto(`${stack.baseUrl}/recent-chats`);
      await expect(tab2).toHaveURL(/\/recent-chats$/);

      // Logging out from tab1 clears session cookie; tab2 reload must redirect to /login
      await tab1.evaluate(async () => {
        await fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'include' });
      });
      await tab2.reload();
      await expect(tab2).toHaveURL(/\/login$/);

      await context.close();
    });
  },
);
