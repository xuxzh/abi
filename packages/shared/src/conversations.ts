import { z } from 'zod';
import { PaginationQuerySchema, paginatedResponseSchema } from './http.js';

export const CONVERSATION_STATUSES = ['active', 'archived'] as const;
export const ConversationStatusSchema = z.enum(CONVERSATION_STATUSES);
export type ConversationStatus = z.infer<typeof ConversationStatusSchema>;

export const CONVERSATION_TITLE_MAX_LENGTH = 200;

export const ConversationSummarySchema = z
  .object({
    id: z.string().uuid(),
    clientCreationId: z.string().uuid(),
    title: z.string().max(CONVERSATION_TITLE_MAX_LENGTH),
    status: ConversationStatusSchema,
    lastActivityAt: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;

export const ConversationDetailSchema = ConversationSummarySchema;
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;

export const CreateConversationRequestSchema = z
  .object({
    clientCreationId: z.string().uuid(),
    title: z.string().trim().max(CONVERSATION_TITLE_MAX_LENGTH).optional(),
  })
  .strict();
export type CreateConversationRequest = z.infer<typeof CreateConversationRequestSchema>;

export const CreateConversationResponseSchema = z
  .object({
    conversation: ConversationDetailSchema,
    created: z.boolean(),
  })
  .strict();
export type CreateConversationResponse = z.infer<typeof CreateConversationResponseSchema>;

export const RenameConversationRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(CONVERSATION_TITLE_MAX_LENGTH),
  })
  .strict();
export type RenameConversationRequest = z.infer<typeof RenameConversationRequestSchema>;

export const ConversationListQuerySchema = PaginationQuerySchema.extend({
  status: ConversationStatusSchema.optional(),
}).strict();
export type ConversationListQuery = z.infer<typeof ConversationListQuerySchema>;

export const ConversationListResponseSchema = paginatedResponseSchema(ConversationSummarySchema);
export type ConversationListResponse = z.infer<typeof ConversationListResponseSchema>;

export const DeleteConversationResponseSchema = z
  .object({
    deleted: z.literal(true),
    conversationId: z.string().uuid(),
    deletedTasks: z.number().int().min(0),
    deletedMessages: z.number().int().min(0),
    deletedEvents: z.number().int().min(0),
    deletedSeals: z.number().int().min(0),
  })
  .strict();
export type DeleteConversationResponse = z.infer<typeof DeleteConversationResponseSchema>;
