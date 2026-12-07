import { createRoot } from "react-dom/client";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <main className="mx-auto max-w-lg p-6">
    <h1 className="text-2xl font-semibold">Habit Tracker</h1>
    <p className="mt-2">Owner access will be available through Telegram.</p>
  </main>,
);
