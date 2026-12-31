import {
  CONNECTION_LIMITS,
  type ControlledQueryResponse,
  type SqlErrorLocation,
} from '@abi/shared';
import { create } from 'zustand';
import { registerFeatureStoreResetter } from '@/stores/session-reset';

export type WorkbenchParamType = 'string' | 'number' | 'boolean' | 'null';

export interface WorkbenchParamRow {
  readonly id: string;
  readonly name: string;
  readonly type: WorkbenchParamType;
  readonly value: string;
}

export type WorkbenchExecutionStatus =
  | 'idle'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'timeout'
  | 'error';

export interface WorkbenchErrorState {
  readonly message: string;
  readonly messageKey?: string;
  readonly errorCode?: string;
  readonly sqlLocation?: SqlErrorLocation;
}

interface SqlWorkbenchState {
  selectedDataSourceId: string | null;
  sql: string;
  paramsOpen: boolean;
  params: WorkbenchParamRow[];
  maxRows: number;
  timeoutSeconds: number;
  executionStatus: WorkbenchExecutionStatus;
  result: ControlledQueryResponse | null;
  error: WorkbenchErrorState | null;
  setSelectedDataSourceId: (id: string | null) => void;
  setSql: (sql: string) => void;
  setParamsOpen: (open: boolean) => void;
  addParam: () => void;
  updateParam: (id: string, patch: Partial<Omit<WorkbenchParamRow, 'id'>>) => void;
  removeParam: (id: string) => void;
  setMaxRows: (maxRows: number) => void;
  setTimeoutSeconds: (seconds: number) => void;
  setRunning: () => void;
  setCompleted: (result: ControlledQueryResponse) => void;
  setCancelled: () => void;
  setTimeoutError: (error: WorkbenchErrorState) => void;
  setError: (error: WorkbenchErrorState) => void;
  reset: () => void;
}

let paramSeq = 0;

function nextParamId(): string {
  paramSeq += 1;
  return `param-${paramSeq}`;
}

const INITIAL_STATE = {
  selectedDataSourceId: null as string | null,
  sql: '',
  paramsOpen: false,
  params: [] as WorkbenchParamRow[],
  maxRows: CONNECTION_LIMITS.defaultMaxRows,
  timeoutSeconds: Math.round(CONNECTION_LIMITS.defaultTimeoutMs / 1000),
  executionStatus: 'idle' as WorkbenchExecutionStatus,
  result: null as ControlledQueryResponse | null,
  error: null as WorkbenchErrorState | null,
};

export const useSqlWorkbenchStore = create<SqlWorkbenchState>((set) => ({
  ...INITIAL_STATE,
  setSelectedDataSourceId: (id) =>
    set({
      selectedDataSourceId: id,
      result: null,
      error: null,
      executionStatus: 'idle',
    }),
  setSql: (sql) => set({ sql }),
  setParamsOpen: (paramsOpen) => set({ paramsOpen }),
  addParam: () =>
    set((state) => ({
      paramsOpen: true,
      params: [
        ...state.params,
        { id: nextParamId(), name: '', type: 'string', value: '' },
      ],
    })),
  updateParam: (id, patch) =>
    set((state) => ({
      params: state.params.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    })),
  removeParam: (id) =>
    set((state) => ({
      params: state.params.filter((row) => row.id !== id),
    })),
  setMaxRows: (maxRows) => set({ maxRows }),
  setTimeoutSeconds: (timeoutSeconds) => set({ timeoutSeconds }),
  setRunning: () => set({ executionStatus: 'running', error: null }),
  setCompleted: (result) =>
    set({ executionStatus: 'completed', result, error: null }),
  setCancelled: () => set({ executionStatus: 'cancelled', error: null }),
  setTimeoutError: (error) =>
    set({ executionStatus: 'timeout', error, result: null }),
  setError: (error) => set({ executionStatus: 'error', error, result: null }),
  reset: () => set({ ...INITIAL_STATE, params: [] }),
}));

// Clear editor SQL, params, results, and selected source on logout or account switch.
registerFeatureStoreResetter(() => {
  useSqlWorkbenchStore.getState().reset();
});
