import type { TaskStatus, TaskTerminationCategory } from '@abi/shared';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';

export const DEFAULT_RECOVERY_BATCH_SIZE = 50;
export const PROCESS_RESTART_REASON_CODE = 'PROCESS_RESTART';

interface OrphanTaskRow {
  id: string;
  conversation_id: string;
  status: Extract<TaskStatus, 'accepted' | 'running' | 'cancelling'>;
  reason_code: string | null;
  termination_category: TaskTerminationCategory | null;
  assistant_message_id: string | null;
  next_event_seq: number;
}

interface AssistantMessageRow {
  id: string;
  status: 'pending' | 'streaming' | 'completed' | 'partial' | 'hidden' | 'failed';
  content: string;
}

export interface RecoverySummary {
  readonly recoveredCount: number;
  readonly interruptedCount: number;
  readonly cancelledCount: number;
  readonly unknownUsageCount: number;
  readonly batches: number;
}

function extractRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
}

/**
 * Recovers orphaned tasks and pending model usage rows left behind by an unclean API exit.
 * Must only be invoked while holding the single-process PG session advisory lock.
 *
 * Guarantees (ADR 0004 Q6, Q26, Q27, Q54):
 * - Batched recovery covering ALL non-terminal tasks (`accepted`, `running`, `cancelling`).
 * - `accepted`/`running` -> `interrupted`; `cancelling` -> `cancelled`.
 * - Already-terminal tasks and existing `security` termination reasons are preserved.
 * - Security-terminated assistant output stays hidden (`status = 'hidden'`, empty content).
 * - Never replays model requests.
 * - Never resets `abi_agent_rate_bucket`.
 * - Pending usage rows are marked `interrupted` / `unknown` without assuming free cost.
 */
@Injectable()
export class TaskRecoveryService {
  private readonly logger = new Logger(TaskRecoveryService.name);

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async recoverOrphanedTasks(options?: { readonly batchSize?: number }): Promise<RecoverySummary> {
    const batchSize = Math.max(1, Math.min(options?.batchSize ?? DEFAULT_RECOVERY_BATCH_SIZE, 500));
    const nowIso = this.clock.now().toISOString();

    let recoveredCount = 0;
    let interruptedCount = 0;
    let cancelledCount = 0;
    let unknownUsageCount = 0;
    let batches = 0;

    while (true) {
      const batchResult = await this.db.runInTransaction(async (manager) => {
        const rows = extractRows<OrphanTaskRow>(
          await manager.query(
            `SELECT
               id,
               conversation_id,
               status,
               reason_code,
               termination_category,
               assistant_message_id,
               next_event_seq
             FROM abi_agent_task
             WHERE status IN ('accepted', 'running', 'cancelling')
             ORDER BY created_at ASC, id ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED`,
            [batchSize],
          ),
        );

        if (rows.length === 0) {
          return { count: 0, interrupted: 0, cancelled: 0 };
        }

        let interrupted = 0;
        let cancelled = 0;

        for (const task of rows) {
          const nextStatus: 'interrupted' | 'cancelled' =
            task.status === 'cancelling' ? 'cancelled' : 'interrupted';
          const reasonCode = task.reason_code ?? PROCESS_RESTART_REASON_CODE;
          const terminationCategory: TaskTerminationCategory =
            task.termination_category ?? 'restart';
          const eventSeq = Number(task.next_event_seq);
          const eventType = nextStatus === 'cancelled' ? 'task.cancelled' : 'task.interrupted';
          const isSecurity = terminationCategory === 'security';
          const outcomeUnknown = task.status === 'running';

          await manager.query(
            `UPDATE abi_agent_task
             SET status = $2,
                 reason_code = $3,
                 termination_category = $4,
                 finished_at = COALESCE(finished_at, $5),
                 next_event_seq = next_event_seq + 1,
                 updated_at = $5
             WHERE id = $1
               AND status IN ('accepted', 'running', 'cancelling')`,
            [task.id, nextStatus, reasonCode, terminationCategory, nowIso],
          );

          const msgRows = extractRows<AssistantMessageRow>(
            await manager.query(
              `SELECT id, status, content
               FROM abi_agent_message
               WHERE task_id = $1 AND role = 'assistant'
               LIMIT 1`,
              [task.id],
            ),
          );
          const assistantMsg = msgRows[0];
          if (assistantMsg) {
            if (isSecurity || assistantMsg.status === 'hidden') {
              await manager.query(
                `UPDATE abi_agent_message
                 SET status = $2,
                     content = $3,
                     covered_event_seq = $4,
                     updated_at = $5
                 WHERE id = $1`,
                [assistantMsg.id, 'hidden', '', eventSeq, nowIso],
              );
            } else if (assistantMsg.status === 'pending' || assistantMsg.status === 'streaming') {
              const nextMsgStatus = assistantMsg.content.length > 0 ? 'partial' : 'failed';
              await manager.query(
                `UPDATE abi_agent_message
                 SET status = $2,
                     content = $3,
                     covered_event_seq = $4,
                     updated_at = $5
                 WHERE id = $1`,
                [assistantMsg.id, nextMsgStatus, assistantMsg.content, eventSeq, nowIso],
              );
            }
          }

          await manager.query(
            `UPDATE abi_model_usage
             SET status = 'interrupted',
                 finished_at = COALESCE(finished_at, $2),
                 error_code = COALESCE(error_code, $3)
             WHERE task_id = $1
               AND status = 'pending'`,
            [task.id, nowIso, PROCESS_RESTART_REASON_CODE],
          );

          await manager.query(
            `INSERT INTO abi_agent_task_event (
               conversation_id,
               task_id,
               seq,
               event_type,
               payload,
               created_at
             )
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [
              task.conversation_id,
              task.id,
              eventSeq,
              eventType,
              JSON.stringify({
                taskId: task.id,
                assistantMessageId: assistantMsg?.id ?? task.assistant_message_id ?? null,
                status: nextStatus,
                previousStatus: task.status,
                reasonCode,
                terminationCategory,
                recovered: true,
                outcomeUnknown,
              }),
              nowIso,
            ],
          );

          await manager.query(
            `UPDATE abi_agent_conversation
             SET last_activity_at = $2, updated_at = $2
             WHERE id = $1`,
            [task.conversation_id, nowIso],
          );

          if (nextStatus === 'cancelled') {
            cancelled += 1;
          } else {
            interrupted += 1;
          }
        }

        return { count: rows.length, interrupted, cancelled };
      });

      if (batchResult.count === 0) {
        break;
      }

      batches += 1;
      recoveredCount += batchResult.count;
      interruptedCount += batchResult.interrupted;
      cancelledCount += batchResult.cancelled;
    }

    // Sweep any remaining pending usage rows (e.g., capability probes or tasks finalized just before crash).
    while (true) {
      const swept = extractRows<{ id: string }>(
        await this.db.query(
          `UPDATE abi_model_usage
           SET status = 'unknown',
               finished_at = COALESCE(finished_at, $1),
               error_code = COALESCE(error_code, $2)
           WHERE id IN (
             SELECT id
             FROM abi_model_usage
             WHERE status = 'pending'
             LIMIT $3
           )
           RETURNING id`,
          [nowIso, PROCESS_RESTART_REASON_CODE, batchSize],
        ),
      );
      if (swept.length === 0) {
        break;
      }
      unknownUsageCount += swept.length;
    }

    if (recoveredCount > 0 || unknownUsageCount > 0) {
      this.logger.log(
        `Startup recovery complete: tasks=${recoveredCount} (interrupted=${interruptedCount}, cancelled=${cancelledCount}, batches=${batches}), unknownUsage=${unknownUsageCount}`,
      );
    }

    return {
      recoveredCount,
      interruptedCount,
      cancelledCount,
      unknownUsageCount,
      batches,
    };
  }
}
