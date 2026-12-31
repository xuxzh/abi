import type {
  AnalysisPresentation,
  ExplorationQueryResultMeta,
  ExplorationQueryResultReadResponse,
} from '@abi/shared';
import type { ReactNode } from 'react';

export interface ExplorationPresentationActionContext {
  readonly presentation: AnalysisPresentation;
  readonly resultsById: ReadonlyMap<string, ExplorationQueryResultReadResponse>;
}

export interface ExplorationTableActionContext {
  readonly presentation: AnalysisPresentation;
  readonly blockId: string;
  readonly resultId: string;
  readonly result: ExplorationQueryResultMeta;
  readonly rowCount: number;
  readonly truncated: boolean;
}

export type RenderPresentationActions = (
  context: ExplorationPresentationActionContext,
) => ReactNode;

export type RenderTableActions = (context: ExplorationTableActionContext) => ReactNode;
