/**
 * Stub for `$app/forms`, which only resolves inside a real SvelteKit app (Vite's SvelteKit
 * plugin generates it). `enhance` is a no-op that remembers each form's submit function, so a
 * test can play a server result through it with `submitEnhanced` instead of a network request.
 */

type Result =
  | { type: "success"; status: number; data?: Record<string, unknown> }
  | { type: "failure"; status: number; data?: Record<string, unknown> }
  | { type: "error"; status?: number; error: unknown };

type Callback = (opts: { result: Result; update: () => Promise<void> }) => unknown;
type Submit = (opts: { cancel: () => void; formElement: HTMLFormElement; formData: FormData }) => unknown;

const submits = new WeakMap<HTMLFormElement, Submit>();

export function enhance(form: HTMLFormElement, submit?: Submit) {
  if (submit) submits.set(form, submit);
  return { destroy() { submits.delete(form); } };
}

/**
 * Runs the form's enhance submit function and, unless it cancelled, hands its callback `result`.
 * Resolves to whether the submit went ahead.
 */
export async function submitEnhanced(form: HTMLFormElement, result: Result): Promise<boolean> {
  const submit = submits.get(form);
  if (!submit) throw new Error("form has no enhance submit function");
  let cancelled = false;
  const callback = (await submit({ cancel: () => { cancelled = true; }, formElement: form, formData: new FormData(form) })) as Callback | undefined;
  if (cancelled) return false;
  await callback?.({ result, update: async () => {} });
  return true;
}

/** Only for pages that post an action themselves; the devalue encoding of `data` is not decoded. */
export const deserialize = (text: string): Result => JSON.parse(text) as Result;

export type SubmitFunction = (...args: unknown[]) => unknown;
