export interface ReviewItem {
  workspaceId: string;
  sessionId: string;
  name: string;
  eventCount: number;
  generation: number;
  checkout?: string | null;
  origin?: string;
  eventId: string;
  seq: number;
  runId?: string;
  state: "approval" | "running" | "offline" | "uncertain" | "unknown" | "failed" | "user" | "assistant";
  excerpt?: string;
}

export interface ReviewPage {
  items: ReviewItem[];
  next: number | null;
  disconnected: boolean;
  incomplete?: boolean;
}
