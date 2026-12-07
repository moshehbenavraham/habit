import { useState } from "react";
import type { FormEvent, ReactNode } from "react";

export type Mutate = (path: string, method: string, body?: unknown) => Promise<void>;

export function message(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong.";
}

export function ActionForm({ action, children, className }: {
  action: (data: FormData) => Promise<void>;
  children: ReactNode;
  className?: string;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const data = new FormData(event.currentTarget, submitter ?? undefined);
    setBusy(true);
    setError("");
    try {
      await action(data);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={submit} className={className} aria-busy={busy}>
    <fieldset disabled={busy}>{children}</fieldset>
    {error && <p className="error" role="alert">{error}</p>}
  </form>;
}
