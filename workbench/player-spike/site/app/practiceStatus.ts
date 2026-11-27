export type PracticeStatus = "practicing" | "todo" | "archived";

export type PracticeFilter = "all" | PracticeStatus;

export const DEFAULT_PRACTICE_STATUS: PracticeStatus = "todo";

export const PRACTICE_STATUS_OPTIONS: ReadonlyArray<{ value: PracticeStatus; label: string }> = [
  { value: "practicing", label: "練習中" },
  { value: "todo", label: "待練" },
  { value: "archived", label: "不練了" },
];

export function normalizePracticeStatus(value: unknown): PracticeStatus {
  if (value === "practicing" || value === "todo" || value === "archived") return value;
  return DEFAULT_PRACTICE_STATUS;
}

export function practiceStatusLabel(status: PracticeStatus): string {
  if (status === "practicing") return "練習中";
  if (status === "archived") return "不練了";
  return "待練";
}

export function practiceStatusRank(status: PracticeStatus): number {
  if (status === "practicing") return 0;
  if (status === "todo") return 1;
  return 2;
}
