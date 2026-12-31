import { expect, test } from '@playwright/test';

const sandboxBaseUrl = process.env.ABI_E2E_SANDBOX_URL ?? 'http://127.0.0.1:8481';

test('M0 stack serves bootstrap page, healthy API, and isolated sandbox placeholder', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'ABI' })).toBeVisible();
  await expect(page.getByText('就绪 (PG 18)')).toBeVisible();
  await expect(page.getByText('未配置', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '切换深色' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);

  const healthRes = await request.get('/health');
  expect(healthRes.status()).toBe(200);
  const health = await healthRes.json();
  expect(health.status).toBe('ok');
  expect(health.checks.database.majorVersion).toBe(18);

  const sandboxRes = await request.get(`${sandboxBaseUrl}/`);
  expect(sandboxRes.status()).toBe(503);
  const sandboxBody = await sandboxRes.json();
  expect(sandboxBody.status).toBe('placeholder');
  expect(sandboxRes.headers()['content-security-policy']).toContain("default-src 'none'");
});
