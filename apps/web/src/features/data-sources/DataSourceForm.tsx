import {
  CONNECTION_LIMITS,
  DATA_SOURCE_EGRESS_POLICIES,
  DEFAULT_DATA_SOURCE_EGRESS_POLICY,
  DEFAULT_DIALECT_PORTS,
  defaultDialectSchema,
  translateSharedMessage,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceSummary,
  type DialectCapabilities,
  type TestDataSourceConnectionResponse,
} from '@abi/shared';
import { useMutation } from '@tanstack/react-query';
import { CheckCircle2, PlugZap, ShieldAlert, XCircle } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Input, Label } from '@/components/ui';
import { ApiClientError } from '@/lib/http';
import { useUiStore } from '@/stores/ui-store';
import {
  createDataSource,
  testDataSourceConnection,
  updateDataSource,
} from './data-sources-api';

const SELECT_CLASS_NAME =
  'flex h-9 w-full rounded-sm border border-input bg-card px-3 py-1 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface DataSourceFormProps {
  readonly mode: 'create' | 'edit';
  readonly dialects: readonly DialectCapabilities[];
  readonly initialDataSource?: DataSourceSummary;
  readonly onSaved: (saved: DataSourceSummary) => void;
  readonly onCancel?: () => void;
}

export function DataSourceForm({
  mode,
  dialects,
  initialDataSource,
  onSaved,
  onCancel,
}: DataSourceFormProps) {
  const { t } = useTranslation(['dataSources', 'common']);
  const locale = useUiStore((state) => state.locale);

  const firstAvailableDialect =
    dialects.find((d) => d.available)?.dialect ?? 'postgresql';

  const [name, setName] = useState(initialDataSource?.name ?? '');
  const [dialect, setDialect] = useState<DataSourceDialect>(
    initialDataSource?.dialect ?? firstAvailableDialect,
  );
  const [host, setHost] = useState(initialDataSource?.connectionConfig.host ?? '');
  const [port, setPort] = useState(
    String(
      initialDataSource?.connectionConfig.port ??
        DEFAULT_DIALECT_PORTS[initialDataSource?.dialect ?? firstAvailableDialect],
    ),
  );
  const [database, setDatabase] = useState(initialDataSource?.connectionConfig.database ?? '');
  const [defaultSchema, setDefaultSchema] = useState(
    initialDataSource?.connectionConfig.defaultSchema ??
      (mode === 'create' ? (defaultDialectSchema(firstAvailableDialect, '') ?? '') : ''),
  );
  const [username, setUsername] = useState(initialDataSource?.connectionConfig.username ?? '');
  // Strictly write-only: never pre-populated from server responses.
  const [password, setPassword] = useState('');
  const [tlsEnabled, setTlsEnabled] = useState(
    initialDataSource?.connectionConfig.tlsEnabled ?? false,
  );
  const [tlsAllowSelfSigned, setTlsAllowSelfSigned] = useState(
    initialDataSource?.connectionConfig.tlsAllowSelfSigned ?? false,
  );
  const [connectTimeoutMs, setConnectTimeoutMs] = useState(
    String(
      initialDataSource?.connectionConfig.connectTimeoutMs ??
        CONNECTION_LIMITS.defaultConnectTimeoutMs,
    ),
  );
  const [poolMax, setPoolMax] = useState(
    String(initialDataSource?.connectionConfig.poolMax ?? CONNECTION_LIMITS.defaultPoolMax),
  );
  const [egressPolicy, setEgressPolicy] = useState<DataSourceEgressPolicy>(
    initialDataSource?.egressPolicy ?? DEFAULT_DATA_SOURCE_EGRESS_POLICY,
  );
  const [allowExport, setAllowExport] = useState<boolean>(
    initialDataSource?.allowExport ?? true,
  );

  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<TestDataSourceConnectionResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const selectedDialectCap = dialects.find((d) => d.dialect === dialect);

  function handleDialectChange(nextDialect: DataSourceDialect): void {
    setDialect(nextDialect);
    const cap = dialects.find((d) => d.dialect === nextDialect);
    setPort(String(cap?.defaultPort ?? DEFAULT_DIALECT_PORTS[nextDialect]));
    setDefaultSchema(cap?.defaultSchema ?? defaultDialectSchema(nextDialect, '') ?? '');
    setTestResult(null);
    setTestError(null);
  }

  function buildConnectionConfig() {
    const trimmedSchema = defaultSchema.trim();
    return {
      host: host.trim(),
      port: Number.parseInt(port, 10),
      database: database.trim(),
      defaultSchema: trimmedSchema.length > 0 ? trimmedSchema : null,
      username: username.trim(),
      tlsEnabled,
      tlsAllowSelfSigned: tlsEnabled ? tlsAllowSelfSigned : false,
      connectTimeoutMs: Number.parseInt(connectTimeoutMs, 10),
      poolMax: Number.parseInt(poolMax, 10),
    };
  }

  function validateClientFields(): boolean {
    if (mode === 'create' && name.trim().length === 0) {
      setFormError(t('dataSources:validationNameRequired'));
      return false;
    }
    if (host.trim().length === 0 || database.trim().length === 0 || username.trim().length === 0) {
      setFormError(t('dataSources:validationTargetRequired'));
      return false;
    }
    const portNum = Number.parseInt(port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setFormError(t('dataSources:validationPortInvalid'));
      return false;
    }
    return true;
  }

  const testMutation = useMutation({
    mutationFn: () => {
      const trimmedPassword = password.length > 0 ? password : undefined;
      return testDataSourceConnection({
        ...(mode === 'edit' && initialDataSource ? { dataSourceId: initialDataSource.id } : {}),
        dialect,
        connectionConfig: buildConnectionConfig(),
        ...(trimmedPassword !== undefined ? { password: trimmedPassword } : {}),
      });
    },
    onSuccess: (res) => {
      setTestError(null);
      setTestResult(res);
    },
    onError: (err) => {
      setTestResult(null);
      setTestError(extractErrorMessage(err));
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmedPassword = password.length > 0 ? password : undefined;
      const connectionConfig = buildConnectionConfig();
      if (mode === 'create') {
        return createDataSource({
          name: name.trim(),
          dialect,
          connectionConfig,
          egressPolicy,
          allowExport,
          ...(trimmedPassword !== undefined ? { password: trimmedPassword } : {}),
        });
      }
      return updateDataSource(initialDataSource!.id, {
        name: name.trim(),
        connectionConfig,
        egressPolicy,
        allowExport,
        ...(trimmedPassword !== undefined ? { password: trimmedPassword } : {}),
      });
    },
    onSuccess: (saved) => {
      setFormError(null);
      setPassword('');
      setFormSuccess(
        mode === 'create' ? t('dataSources:createdSuccess') : t('dataSources:updatedSuccess'),
      );
      onSaved(saved);
    },
    onError: (err) => {
      setFormSuccess(null);
      setFormError(extractErrorMessage(err));
    },
  });

  function handleTestClick(): void {
    setFormError(null);
    setTestError(null);
    setTestResult(null);
    if (!host.trim() || !database.trim() || !username.trim()) {
      setTestError(t('dataSources:validationTargetRequired'));
      return;
    }
    testMutation.mutate();
  }

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    if (!validateClientFields()) {
      return;
    }
    saveMutation.mutate();
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {formError && <Alert variant="destructive">{formError}</Alert>}
      {formSuccess && (
        <Alert className="border-success/40 bg-success/10 text-success">{formSuccess}</Alert>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="ds-form-name">{t('dataSources:fieldName')}</Label>
          <Input
            id="ds-form-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('dataSources:fieldNamePlaceholder')}
            maxLength={128}
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ds-form-dialect">{t('dataSources:fieldDialect')}</Label>
          <select
            id="ds-form-dialect"
            className={SELECT_CLASS_NAME}
            value={dialect}
            disabled={mode === 'edit'}
            onChange={(e) => handleDialectChange(e.target.value as DataSourceDialect)}
          >
            {dialects.map((cap) => {
              const label = translateSharedMessage(locale, `dialect.${cap.dialect}`);
              const reasonText =
                !cap.available && cap.reasonMessageKey
                  ? translateSharedMessage(locale, cap.reasonMessageKey)
                  : !cap.available && cap.reasonCode
                    ? translateSharedMessage(locale, `dialect.reason.${cap.reasonCode}`)
                    : null;
              return (
                <option key={cap.dialect} value={cap.dialect} disabled={!cap.available}>
                  {reasonText ? `${label} (${reasonText})` : label}
                </option>
              );
            })}
          </select>
          {selectedDialectCap && !selectedDialectCap.available && (
            <p className="text-xs text-warning">
              {translateSharedMessage(
                locale,
                selectedDialectCap.reasonMessageKey ??
                  `dialect.reason.${selectedDialectCap.reasonCode ?? 'DRIVER_NOT_INSTALLED'}`,
              )}
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="ds-form-host">{t('dataSources:fieldHost')}</Label>
          <Input
            id="ds-form-host"
            type="text"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder={t('dataSources:fieldHostPlaceholder')}
            maxLength={253}
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ds-form-port">{t('dataSources:fieldPort')}</Label>
          <Input
            id="ds-form-port"
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(e) => setPort(e.target.value)}
            required
          />
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="ds-form-database">{t('dataSources:fieldDatabase')}</Label>
          <Input
            id="ds-form-database"
            type="text"
            value={database}
            onChange={(e) => setDatabase(e.target.value)}
            placeholder={t('dataSources:fieldDatabasePlaceholder')}
            maxLength={128}
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ds-form-schema">{t('dataSources:fieldDefaultSchema')}</Label>
          <Input
            id="ds-form-schema"
            type="text"
            value={defaultSchema}
            onChange={(e) => setDefaultSchema(e.target.value)}
            placeholder={t('dataSources:fieldDefaultSchemaPlaceholder')}
            maxLength={128}
          />
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="ds-form-username">{t('dataSources:fieldUsername')}</Label>
          <Input
            id="ds-form-username"
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder={t('dataSources:fieldUsernamePlaceholder')}
            maxLength={128}
            autoComplete="off"
            required
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ds-form-password">{t('dataSources:fieldPassword')}</Label>
          <Input
            id="ds-form-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            placeholder={
              mode === 'edit' && initialDataSource?.hasPassword
                ? t('dataSources:fieldPasswordKeepHint')
                : t('dataSources:fieldPasswordPlaceholder')
            }
            maxLength={512}
          />
          {mode === 'edit' && initialDataSource?.hasPassword && (
            <p className="text-xs text-muted-foreground">
              {t('dataSources:fieldPasswordStoredNotice')}
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="ds-form-timeout">{t('dataSources:fieldConnectTimeoutMs')}</Label>
          <Input
            id="ds-form-timeout"
            type="number"
            min={CONNECTION_LIMITS.minConnectTimeoutMs}
            max={CONNECTION_LIMITS.maxConnectTimeoutMs}
            value={connectTimeoutMs}
            onChange={(e) => setConnectTimeoutMs(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="ds-form-pool-max">{t('dataSources:fieldPoolMax')}</Label>
          <Input
            id="ds-form-pool-max"
            type="number"
            min={CONNECTION_LIMITS.minPoolMax}
            max={CONNECTION_LIMITS.maxPoolMax}
            value={poolMax}
            onChange={(e) => setPoolMax(e.target.value)}
          />
        </div>
      </div>

      <div className="space-y-3 rounded-sm border border-border bg-muted/30 p-3">
        <div className="space-y-1.5">
          <Label htmlFor="ds-form-egress-policy">{t('dataSources:fieldEgressPolicy')}</Label>
          <select
            id="ds-form-egress-policy"
            className={SELECT_CLASS_NAME}
            value={egressPolicy}
            onChange={(e) => setEgressPolicy(e.target.value as DataSourceEgressPolicy)}
          >
            {DATA_SOURCE_EGRESS_POLICIES.map((policy) => (
              <option key={policy} value={policy}>
                {policy === 'metadata_only'
                  ? t('dataSources:egressPolicyMetadataOnly')
                  : policy === 'controlled_aggregate'
                    ? t('dataSources:egressPolicyControlledAggregate')
                    : t('dataSources:egressPolicyControlledDetail')}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground">
            {egressPolicy === 'metadata_only'
              ? t('dataSources:egressPolicyMetadataOnlyHint')
              : egressPolicy === 'controlled_aggregate'
                ? t('dataSources:egressPolicyControlledAggregateHint')
                : t('dataSources:egressPolicyControlledDetailHint')}
          </p>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={allowExport}
            onChange={(e) => setAllowExport(e.target.checked)}
          />
          <span>{t('dataSources:fieldAllowExport')}</span>
        </label>
      </div>

      <div className="space-y-2 rounded-sm border border-border bg-muted/30 p-3">
        <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={tlsEnabled}
            onChange={(e) => {
              const checked = e.target.checked;
              setTlsEnabled(checked);
              if (!checked) setTlsAllowSelfSigned(false);
            }}
          />
          <span>{t('dataSources:fieldTlsEnabled')}</span>
        </label>

        {tlsEnabled && (
          <div className="space-y-2 pl-6">
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                className="h-4 w-4"
                checked={tlsAllowSelfSigned}
                onChange={(e) => setTlsAllowSelfSigned(e.target.checked)}
              />
              <span>{t('dataSources:fieldTlsAllowSelfSigned')}</span>
            </label>
            {tlsAllowSelfSigned && (
              <Alert variant="default" className="flex items-start gap-2 border-warning/40 bg-warning/10">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
                <span className="text-xs text-foreground">
                  {t('dataSources:tlsAllowSelfSignedWarning')}
                </span>
              </Alert>
            )}
          </div>
        )}
      </div>

      {testResult && (
        <Alert
          variant={testResult.ok ? 'default' : 'destructive'}
          className={
            testResult.ok
              ? 'flex items-start gap-2 border-success/40 bg-success/10 text-success'
              : 'flex items-start gap-2'
          }
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <div className="space-y-0.5 text-xs">
            <p className="font-medium">
              {testResult.ok
                ? t('dataSources:testSuccess', {
                    durationMs: testResult.durationMs,
                    version: testResult.serverVersion ?? t('dataSources:unknownVersion'),
                  })
                : t('dataSources:testFailed', {
                    durationMs: testResult.durationMs,
                    errorCode: testResult.errorCode ?? 'UNKNOWN',
                  })}
            </p>
            {!testResult.ok && testResult.errorMessage && (
              <p className="font-mono opacity-90">{testResult.errorMessage}</p>
            )}
          </div>
        </Alert>
      )}

      {testError && <Alert variant="destructive">{testError}</Alert>}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
        {onCancel && (
          <Button type="button" variant="secondary" size="sm" onClick={onCancel}>
            {t('common:cancel')}
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={testMutation.isPending}
          onClick={handleTestClick}
        >
          <PlugZap className="h-3.5 w-3.5" aria-hidden="true" />
          {testMutation.isPending
            ? t('dataSources:testingConnection')
            : t('dataSources:testConnection')}
        </Button>
        <Button type="submit" size="sm" disabled={saveMutation.isPending}>
          {saveMutation.isPending
            ? t('dataSources:saving')
            : mode === 'create'
              ? t('dataSources:saveCreate')
              : t('dataSources:saveChanges')}
        </Button>
      </div>
    </form>
  );
}
