import { useEffect, useState } from 'react';
import type { HealthCheckStatus, HealthResponse } from '@abi/shared';
import { fetchHealth } from '@/lib/http';
import { useTheme } from './theme-provider';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'loaded'; data: HealthResponse }
  | { kind: 'error'; message: string };

const STATUS_LABEL: Record<HealthCheckStatus, string> = {
  ok: '就绪',
  failed: '异常',
  not_configured: '未配置',
  placeholder: '占位（M5 启用）',
};

export function App() {
  const { resolvedTheme, setTheme } = useTheme();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((data) => setState({ kind: 'loaded', data }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : '无法连接 API 服务';
        setState({ kind: 'error', message });
      });
    return () => controller.abort();
  }, []);

  const nextTheme = resolvedTheme === 'dark' ? 'light' : 'dark';

  return (
    <main className="min-h-screen bg-background text-foreground flex items-center justify-center p-6">
      <section className="w-full max-w-xl bg-card text-card-foreground border border-border rounded-md p-6 shadow-sm">
        <header className="flex items-start justify-between gap-4 pb-4 border-b border-split">
          <div>
            <h1 className="text-xl font-semibold">ABI</h1>
            <p className="text-sm text-muted-foreground mt-1">
              Agentic Business Intelligence · M0 基础设施状态
            </p>
          </div>
          <button
            type="button"
            onClick={() => setTheme(nextTheme)}
            className="px-3 py-1.5 text-sm border border-border rounded-sm bg-secondary hover:bg-accent hover:text-accent-foreground transition-colors"
          >
            {resolvedTheme === 'dark' ? '切换浅色' : '切换深色'}
          </button>
        </header>

        <div className="pt-4 space-y-3">
          {state.kind === 'loading' && (
            <p className="text-sm text-muted-foreground">正在检查服务健康状态…</p>
          )}

          {state.kind === 'error' && (
            <div role="alert" className="text-sm text-destructive">
              健康检查失败：{state.message}
            </div>
          )}

          {state.kind === 'loaded' && (
            <>
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">整体状态</span>
                <span
                  className={
                    state.data.status === 'ok'
                      ? 'font-medium text-success'
                      : 'font-medium text-destructive'
                  }
                >
                  {state.data.status === 'ok' ? '正常' : '降级'}
                </span>
              </div>
              <dl className="divide-y divide-split border border-border rounded-sm">
                <StatusRow label="API 服务" value={STATUS_LABEL[state.data.checks.api.status]} />
                <StatusRow
                  label="平台库 (PostgreSQL)"
                  value={
                    state.data.checks.database.status === 'ok'
                      ? `就绪 (PG ${state.data.checks.database.majorVersion ?? 'unknown'})`
                      : STATUS_LABEL[state.data.checks.database.status]
                  }
                />
                <StatusRow label="本地存储" value={STATUS_LABEL[state.data.checks.storage.status]} />
                <StatusRow label="模型配置" value={STATUS_LABEL[state.data.checks.model.status]} />
                <StatusRow label="隔离沙箱" value={STATUS_LABEL[state.data.checks.sandbox.status]} />
              </dl>
              <p className="text-xs text-muted-foreground">
                当前处于 M0 基础工程阶段；未配置模型不影响平台初始化。账号与业务功能将于 M1 起逐步交付。
              </p>
            </>
          )}
        </div>
      </section>
    </main>
  );
}

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between px-3 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}
