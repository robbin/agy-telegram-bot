import { z } from "zod";
export type RpcId = number | string;
export type JsonRpcMessage = {
  jsonrpc: "2.0"; id?: RpcId; method?: string; params?: unknown;
  result?: unknown; error?: { code: number; message: string; data?: unknown };
};
export const rpcSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
}).refine(v => v.method !== undefined || (v.id !== undefined && ("result" in v || v.error !== undefined)));
export const configOptionSchema = z.object({
  id: z.string(), name: z.string(), category: z.string().nullish(), type: z.string(),
  currentValue: z.string(), options: z.array(z.object({
    value: z.string(), name: z.string(), description: z.string().nullish(),
  })),
});
export type AcpConfigOption = z.infer<typeof configOptionSchema>;
export const sessionSchema = z.object({
  sessionId: z.string(), configOptions: z.array(configOptionSchema),
});
export const sessionInfoSchema = z.object({
  sessionId: z.string(), cwd: z.string().nullish(), title: z.string().nullish(), updatedAt: z.string().nullish(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export type PromptContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface ContextUsage { used: number; size: number }
export interface PromptResult { stopReason: string; usage?: unknown }
export const elicitationSchema = z.object({
  sessionId: z.string(), mode: z.string(), message: z.string(), requestedSchema: z.unknown(),
});
export type ElicitationRequest = z.infer<typeof elicitationSchema> & { rpcId: RpcId };
export type ElicitationResult =
  | { action: "accept"; content: Record<string, string | string[]> }
  | { action: "decline" | "cancel" };
export const updateSchema = z.object({
  sessionUpdate: z.string(), content: z.unknown().optional(),
  toolCallId: z.string().nullish(), title: z.string().nullish(), status: z.string().nullish(),
  configOptions: z.array(configOptionSchema).nullish(),
}).passthrough();
export type SessionUpdate = z.infer<typeof updateSchema>;
export const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object({ title: z.string().nullish(), kind: z.string().nullish(), rawInput: z.unknown() }).passthrough(),
  options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.string().nullish() })).max(1000),
});
export type PermissionRequest = z.infer<typeof permissionSchema> & { rpcId: RpcId };
export type PermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };
