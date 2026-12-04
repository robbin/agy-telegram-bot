import { UiError, UiErrorCode } from "../i18n.js";
import { randomUUID } from "node:crypto";
import type { RpcId, SessionUpdate } from "../acp/types.js";
import type { AcpErrorKind } from "../acp/client.js";
export interface ToolSummary { title: string; status: string; category?: "agent" | "tool" }
const collaborationTool = /(?:^|[^a-z0-9_])(?:invoke_subagent|swarm|run_workflow|send_message|manage_subagents|mcp_paseo_create_agent|mcp_paseo_send_agent_prompt)(?=$|[^a-z0-9_])/i;
const collaborationTitle = /^(?:(?:invoke|launch|spawn|run|start|manage|send(?: message)? to)[\s:_-]+)?(?:sub[-_ ]?agents?|swarm|workflows?)\b/i;
function isAgentTool(update: SessionUpdate): boolean {
  return [update.name, update.kind, update.title].some(value => typeof value === "string" &&
    (collaborationTool.test(value) || collaborationTitle.test(value.trim())));
}
export interface ActiveTurn {
  turnId: string; sessionId: string; inFlightPrompts: Set<RpcId>; steerCount: number; canceling: boolean;
  failureKind?: AcpErrorKind; substantiveProgress: boolean; cancelConfirmed?: boolean;
  thoughtChars: number; currentSegmentText: string; completedSegments: string[];
  completedTools: number; failedTools: number; cancelledTools: number; launchedAgents: number; lastFinishedTool?: string;
  activeTools: Map<string, ToolSummary>; pendingApprovals: Set<string>; pendingQuestions: Set<string>; startedAt: number; lastActivityAt: number;
}
export type TurnOutcome = "completed" | "cancelled" | "failed";
export function turnText(turn: ActiveTurn): string {
  return [...turn.completedSegments, turn.currentSegmentText].filter(s => s.trim().length > 0).join("\n\n");
}
export class TurnTracker {
  activeTurn?: ActiveTurn;
  private resolveDone?: () => void;
  done: Promise<void> = Promise.resolve();
  private failed = false;
  private finishedToolIds = new Set<string>();
  private agentToolIds = new Set<string>();
  constructor(private changed: (turn: ActiveTurn, start: boolean) => void,
    private completed: (turn: ActiveTurn, outcome: TurnOutcome) => void) {}
  register(sessionId: string, rpcId: RpcId): ActiveTurn {
    const start = !this.activeTurn;
    if (this.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
    if (!this.activeTurn) {
      const now = Date.now();
      this.activeTurn = { turnId: randomUUID(), sessionId, inFlightPrompts: new Set(), steerCount: 0,
        canceling: false, substantiveProgress: false, thoughtChars: 0, currentSegmentText: "", completedSegments: [],
        completedTools: 0, failedTools: 0, cancelledTools: 0, launchedAgents: 0, lastFinishedTool: undefined,
        activeTools: new Map(), pendingApprovals: new Set(), pendingQuestions: new Set(), startedAt: now, lastActivityAt: now };
      this.failed = false; this.finishedToolIds.clear(); this.agentToolIds.clear();
      this.done = new Promise(resolve => { this.resolveDone = resolve; });
    } else this.activeTurn.steerCount++;
    this.activeTurn.inFlightPrompts.add(rpcId);
    this.changed(this.activeTurn, start);
    return this.activeTurn;
  }
  update(update: SessionUpdate): void {
    const t = this.activeTurn;
    if (!t) return;
    t.lastActivityAt = Date.now();
    const content = update.content && typeof update.content === "object" && !Array.isArray(update.content)
      ? update.content as { type?: unknown; text?: unknown } : undefined;
    if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
      t.currentSegmentText += content.text;
      if (content.text.trim().length > 0) { t.substantiveProgress = true; t.lastFinishedTool = undefined; }
    }
    if (update.sessionUpdate === "agent_thought_chunk" && typeof content?.text === "string")
      t.thoughtChars += content.text.length;
    if (update.sessionUpdate === "usage_update" && t.currentSegmentText.trim()) {
      t.completedSegments.push(t.currentSegmentText); t.currentSegmentText = "";
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.toolCallId) {
      const old = t.activeTools.get(update.toolCallId);
      const status = update.status ?? old?.status ?? "pending";
      const title = update.title ?? old?.title ?? "";
      if (isAgentTool(update) && !this.agentToolIds.has(update.toolCallId)) {
        this.agentToolIds.add(update.toolCallId); t.launchedAgents++;
      }
      const category = this.agentToolIds.has(update.toolCallId) ? "agent" : "tool";
      if (!this.finishedToolIds.has(update.toolCallId)) {
        if (["completed", "failed", "cancelled", "canceled"].includes(status)) {
          this.finishedToolIds.add(update.toolCallId);
          if (status === "completed") t.completedTools++;
          else if (status === "failed") t.failedTools++;
          else t.cancelledTools++;
          t.lastFinishedTool = title;
          t.activeTools.delete(update.toolCallId); t.substantiveProgress = true;
        } else t.activeTools.set(update.toolCallId, { title, status, category });
      }
    }
    this.changed(t, false);
  }
  settle(rpcId: RpcId, failed = false, cancelled = false): void {
    const t = this.activeTurn;
    if (!t || !t.inFlightPrompts.delete(rpcId)) return;
    this.failed ||= failed;
    t.canceling ||= cancelled;
    t.cancelConfirmed ||= cancelled;
    if (!t.inFlightPrompts.size) this.finish(this.failed ? "failed" : t.canceling ? "cancelled" : "completed");
    else this.changed(t, false);
  }
  cancel(): void { if (this.activeTurn) { this.activeTurn.canceling = true; this.changed(this.activeTurn, false); } }
  abort(): void { if (this.activeTurn) { this.activeTurn.inFlightPrompts.clear(); this.finish("failed"); } }
  private finish(outcome: TurnOutcome): void {
    const t = this.activeTurn!;
    this.activeTurn = undefined;
    this.resolveDone?.(); this.resolveDone = undefined;
    this.completed(t, outcome);
  }
}
