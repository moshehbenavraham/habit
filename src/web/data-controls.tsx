import { api } from "./client.ts";
import type { Dashboard } from "./client.ts";
import { ActionForm } from "./forms.tsx";
import type { Mutate } from "./forms.tsx";

export function DataControls({ data, mutate }: { data: Dashboard; mutate: Mutate }) {
  async function downloadExport() {
    const exported = await api<unknown>("export");
    const file = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = `habit-tracker-${data.today ?? "export"}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <section>
    <h2 className="divider">Your data</h2>
    <ActionForm className="card editor" action={downloadExport}>
      <p>Download habits, goals, check-ins, preferences and schedules as JSON.</p>
      <button className="outline" type="submit">Export data</button>
    </ActionForm>
    <details className="card">
      <summary>Delete tracker data</summary>
      <ActionForm className="editor divider" action={async (form) => {
        await mutate("data", "DELETE", { confirmation: form.get("confirmation") });
      }}>
        <p>This removes your tracker history, preferences, and schedules from the live database. Cloudflare recovery backups can retain copies for up to seven days.</p>
        <label>Type DELETE to confirm<input name="confirmation" required autoComplete="off" pattern="DELETE" /></label>
        <button className="primary" type="submit">Delete my data</button>
      </ActionForm>
    </details>
  </section>;
}
