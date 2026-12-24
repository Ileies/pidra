/** Contact priorities, highest first: the page's groups and filters, and what `?/update` accepts. */
export const PRIORITIES = ["critical", "high", "normal", "low"] as const;

export type Priority = (typeof PRIORITIES)[number];

/** Some stored rows carry a value outside the list (e.g. `medium`); they read as normal. */
export function priorityOf(value: string): Priority {
  return PRIORITIES.find((priority) => priority === value) ?? "normal";
}
