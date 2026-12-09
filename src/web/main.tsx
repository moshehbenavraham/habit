import { Activity, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { addDays, weekStart } from "../domain/calendar.ts";
import { currentStreak, goalOn, progressOn, weekReport } from "../domain/habits.ts";
import type { CSSProperties } from "react";
import type { CheckInSaved, Goal, Habit, HabitLog } from "../domain/habits.ts";
import { api, ApiError, telegram } from "./client.ts";
import type { Dashboard } from "./client.ts";
import { ActionForm, message } from "./forms.tsx";
import type { Mutate } from "./forms.tsx";
import { useLogSubmission } from "./log-submission.ts";
import { Reminders } from "./reminders.tsx";
import { DataControls } from "./data-controls.tsx";
import "./styles.css";

const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pages = [
  { name: "Today", icon: "calendar" },
  { name: "Habits", icon: "checklist" },
  { name: "History", icon: "bars" },
  { name: "Settings", icon: "gear" },
] as const;
type Page = (typeof pages)[number]["name"];
const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const longDate = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", dateStyle: "full" });
const shortDate = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
function value(milli: number) {
  return amount.format(milli / 1000);
}

function focusEditor(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function CheckIn({ habit, today, remaining, mutate }: {
  habit: Habit; today: string; remaining: number; mutate: Mutate;
}) {
  const { retry, save } = useLogSubmission(mutate);
  const [quantity, setQuantity] = useState("");
  return <ActionForm className="check-in" action={async (form) => {
    const saved = await save({ habitId: habit.id, quantity: Number(form.get("quantity")), expectedToday: today });
    if (saved) setQuantity("");
  }}>
    <div className="log-form">
      <input aria-label={`Amount for ${habit.name}`} type="number" name="quantity" min="0.001" max="1000000"
        step="0.001" value={quantity} disabled={!!retry} placeholder={remaining > 0 ? String(remaining / 1000) : undefined}
        onChange={(event) => setQuantity(event.target.value)} required />
      <span className="unit">{habit.unit}</span>
      <button className="primary" type="submit" aria-label={`Log ${habit.name}`}>Log</button>
    </div>
  </ActionForm>;
}

function Today({ data, today, mutate, showHabits }: {
  data: Dashboard; today: string; mutate: Mutate; showHabits: () => void;
}) {
  const scheduled = progressOn(data, today, data.preferences.weekStartsOn).filter((row) => row.scheduled);
  const completed = scheduled.filter((row) => row.complete).length;
  const percent = scheduled.length ? completed * 100 / scheduled.length : 0;
  return <>
    <header className="page-heading">
      <h1>Today</h1>
      <time className="subtitle" dateTime={today}>{longDate.format(new Date(today))}</time>
    </header>
    {scheduled.length > 0 && (
      <section className="daily-progress" aria-labelledby="daily-progress-title">
        <div className="daily-progress-copy">
          <h2 id="daily-progress-title">Daily progress</h2>
          <p className="daily-count">
            <span>{completed} / {scheduled.length}</span>
            {completed === 1 ? "habit complete" : "habits complete"}
          </p>
        </div>
        <div className="completion-ring" aria-hidden="true"
          style={{ "--completion": `${percent}%` } as CSSProperties}>
          <span>{Math.round(percent)}%</span>
        </div>
      </section>
    )}
    <section className="daily-habits" aria-labelledby="scheduled-title">
      <h2 id="scheduled-title" className="section-title">Scheduled habits</h2>
      {scheduled.length === 0 ? <div className="card empty-state">
        <p>No habits are scheduled today.</p>
        <button className="outline" onClick={showHabits}>Manage habits</button>
      </div> : <ul className="habit-ledger">
        {scheduled.map(({ habit, goal, total, complete }) => <li className="habit-row" key={habit.id}>
          <div className="habit-identity">
            <span className={`habit-mark${complete ? " is-complete" : ""}`} aria-hidden="true"><span /></span>
            <div>
              <h3>{habit.name}</h3>
              <p className={`habit-state${complete ? " is-complete" : ""}`}>{complete ? "Complete" : "Due"}</p>
            </div>
          </div>
          <div className="habit-progress">
            <p>{value(total)} / {value(goal.target_milli)} {habit.unit}{goal.period === "week" && " this week"}</p>
            <progress aria-label={`${habit.name} progress`} value={Math.min(total, goal.target_milli)}
              max={goal.target_milli} />
          </div>
          <CheckIn habit={habit} today={today} remaining={goal.target_milli - total} mutate={mutate} />
        </li>)}
      </ul>}
    </section>
  </>;
}

function HabitForm({ habit, goal, close, mutate }: {
  habit?: Habit; goal?: Goal; close: () => void; mutate: Mutate;
}) {
  const previousActivities = habit?.activities ?? [];
  return <ActionForm className="card editor" action={async (form) => {
    const activities = String(form.get("activities") ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const activitiesChanged = activities.join("\n") !== previousActivities.join("\n");
    const weekdays = form.getAll("days").reduce<number>((mask, day) => mask | (1 << Number(day)), 0);
    await mutate(habit ? `habits/${habit.id}` : "habits", habit ? "PUT" : "POST", {
      name: form.get("name"), unit: form.get("unit"), target: Number(form.get("target")),
      period: form.get("period"), weekdays,
      ...(activitiesChanged && { activities, expectedActivities: habit ? previousActivities : undefined }),
    });
    close();
  }}>
    <h2 ref={focusEditor} tabIndex={-1}>{habit ? "Edit habit" : "New habit"}</h2>
    <label>Name<input name="name" required maxLength={80} defaultValue={habit?.name} /></label>
    <label>Unit<input name="unit" required maxLength={24} defaultValue={habit?.unit}
      readOnly={!!habit} placeholder="minutes, km, or check-ins" /></label>
    <label><span>What counts? <span className="muted">(optional)</span></span>
      <textarea name="activities" rows={2} defaultValue={previousActivities.join("\n")}
        aria-describedby="habit-activities-help" placeholder="Walk" />
    </label>
    <p className="muted" id="habit-activities-help">List up to eight activities, one per line.</p>
    <div className="form-grid">
      <label>Target<input name="target" type="number" required min="0.001" max="1000000" step="0.001"
        defaultValue={goal ? goal.target_milli / 1000 : 1} /></label>
      <label>Period<select name="period" defaultValue={goal?.period ?? "day"}>
        <option value="day">Daily</option><option value="week">Weekly</option>
      </select></label>
    </div>
    <span className="form-label">Scheduled days</span>
    <div className="weekdays">
      {days.map((day, index) => <label key={day}>
        <input type="checkbox" name="days" value={index} defaultChecked={!!((goal?.weekdays ?? 127) & (1 << index))} />
        {day}
      </label>)}
    </div>
    <div className="actions"><button type="submit" className="primary">Save habit</button>
      <button type="button" onClick={close}>Cancel</button></div>
  </ActionForm>;
}

function Habits({ data, today, mutate }: { data: Dashboard; today: string; mutate: Mutate }) {
  const [editor, setEditor] = useState<{ habit?: Habit } | null>(null);
  const active = data.habits.filter((habit) => !habit.archived_on);
  return <>
    <div className="row page-heading">
      <h1>Habits</h1>
      <button className="outline" onClick={() => setEditor((current) => current && !current.habit ? current : {})}>+ New habit</button>
    </div>
    {editor && <HabitForm key={editor.habit?.id ?? "new"} habit={editor.habit}
      goal={editor.habit && goalOn(data.goals, editor.habit.id, today)}
      close={() => setEditor((current) => current === editor ? null : current)} mutate={mutate} />}
    {!active.length && !editor && <p className="card">Add a habit to set a goal and start logging.</p>}
    {active.map((habit) => {
      const goal = goalOn(data.goals, habit.id, today);
      return <section className="card" key={habit.id}>
        <h2>{habit.name}</h2>
        {goal && <>
          <p>Target · {value(goal.target_milli)} {habit.unit} {goal.period === "day" ? "daily" : "weekly"}</p>
          <p className="muted">Days · {days.filter((_, day) => goal.weekdays & (1 << day)).join(", ")}</p>
        </>}
        <ActionForm className="divider" action={async () => {
          if (window.confirm(`Archive ${habit.name}? Its history will remain available.`)) {
            await mutate(`habits/${habit.id}`, "DELETE");
            setEditor((current) => current?.habit?.id === habit.id ? null : current);
          }
        }}>
          <div className="actions"><button type="button" className="text-action"
            onClick={() => setEditor((current) => current?.habit?.id === habit.id ? current : { habit })}>Edit</button>
            <button type="submit">Archive</button></div>
        </ActionForm>
      </section>;
    })}
  </>;
}

function LogForm({ log, habits, today, selectedDate, mutate, close }: {
  log?: HabitLog; habits: Habit[]; today: string; selectedDate: string; mutate: Mutate; close: () => void;
}) {
  const { retry, save } = useLogSubmission(mutate);
  return <ActionForm className="card editor" action={async (form) => {
    const quantity = Number(form.get("quantity"));
    const date = String(form.get("date") ?? "");
    if (log) await mutate(`logs/${log.id}`, "PUT", { quantity, date });
    else await save({ habitId: String(form.get("habitId") ?? ""), quantity, date });
    close();
  }}>
    <h2 ref={focusEditor} tabIndex={-1}>{log ? "Edit entry" : "Add entry"}</h2>
    <label>Habit<select name="habitId" defaultValue={log?.habit_id} disabled={!!log || !!retry}>
      {habits.map((habit) => <option key={habit.id} value={habit.id}>{habit.name} · {habit.unit}</option>)}
    </select></label>
    <div className="form-grid">
      <label>Quantity<input name="quantity" required type="number" min="0.001" max="1000000" step="0.001" disabled={!!retry}
        defaultValue={log ? log.quantity_milli / 1000 : undefined} /></label>
      <label>Date<input name="date" required type="date" disabled={!!retry}
        max={log && log.credited_on > today ? log.credited_on : today} defaultValue={log?.credited_on ?? selectedDate} /></label>
    </div>
    <div className="actions"><button className="primary" type="submit">Save entry</button>
      <button type="button" disabled={!!retry} onClick={close}>Cancel</button></div>
  </ActionForm>;
}

function History({ data, today, mutate }: { data: Dashboard; today: string; mutate: Mutate }) {
  const [selected, setSelected] = useState(today);
  const [editor, setEditor] = useState<{ log?: HabitLog } | null>(null);
  const startsOn = data.preferences.weekStartsOn;
  const start = weekStart(selected, startsOn);
  const end = addDays(start, 6);
  const weekLogs = data.logs.filter((log) => start <= log.credited_on && log.credited_on <= end);
  const report = weekReport(data, selected, today, startsOn);
  const completeDays = report.filter((day) => day.scheduled > 0 && day.completed === day.scheduled).length;
  const partialDays = report.filter((day) => day.completed + day.partial > 0 && day.completed < day.scheduled).length;
  const missedDays = report.filter((day) => day.scheduled > 0 && day.missed === day.scheduled).length;
  const habits = new Map(data.habits.map((habit) => [habit.id, habit]));
  return <>
    <div className="row page-heading"><h1>History</h1>
      {data.habits.length > 0 && <button className="outline" onClick={() => setEditor((current) => current && !current.log ? current : {})}>+ Add entry</button>}
    </div>
    <label className="week-picker">Week of<input aria-label="Week of" type="date" max={today}
      value={selected} onChange={(event) => { if (event.target.value) setSelected(event.target.value); }} /></label>
    {editor && <LogForm key={editor.log?.id ?? "new"} log={editor.log}
      habits={data.habits} today={today} selectedDate={selected} mutate={mutate}
      close={() => setEditor((current) => current === editor ? null : current)} />}
    <section className="card history-chart">
      <div className="chart">
        {report.map((day) => <div key={day.date} className="chart-day">
          <strong>{days[new Date(day.date).getUTCDay()]}</strong>
          <span>{shortDate.format(new Date(day.date))}</span>
          <div className="bar" aria-hidden="true">
            <div style={{ height: `${day.scheduled ? day.completed * 100 / day.scheduled : 0}%` }} />
          </div>
          <span aria-hidden="true">{day.completed}/{day.scheduled}</span>
          <span className="sr-only">{day.completed} of {day.scheduled} complete</span>
        </div>)}
      </div>
      <div className="chart-summary divider">
        <div><strong>{completeDays}</strong> complete days</div>
        <div><strong>{partialDays}</strong> partial days</div>
        <div><strong>{missedDays}</strong> missed days</div>
      </div>
    </section>
    {data.habits.length > 0 && <section className="card">
      <h2>Weekly totals</h2>
      {data.habits.map((habit) => {
        const total = weekLogs.reduce((sum, log) => sum + (log.habit_id === habit.id ? log.quantity_milli : 0), 0);
        const streak = currentStreak(data, habit, today, startsOn);
        return <div className="row divider" key={habit.id}>
          <div><strong>{habit.name}</strong><p className="muted">{streak} scheduled-day streak</p></div>
          <span>{value(total)} {habit.unit}</span>
        </div>;
      })}
    </section>}
    <section className="card entries">
      <h2>Entries</h2>
      {weekLogs.length === 0 && <p>No entries this week.</p>}
      {weekLogs.map((log) => <div className="row entry" key={log.id}>
        <div><strong>{shortDate.format(new Date(log.credited_on))}</strong>
          <p>{habits.get(log.habit_id)?.name} · {value(log.quantity_milli)} {habits.get(log.habit_id)?.unit}</p>
        </div>
        <ActionForm action={async () => {
          if (window.confirm("Delete this entry?")) {
            await mutate(`logs/${log.id}`, "DELETE");
            setEditor((current) => current?.log?.id === log.id ? null : current);
          }
        }}>
          <div className="actions"><button type="button" className="text-action" disabled={!!editor && !editor.log}
            onClick={() => setEditor((current) => current?.log?.id === log.id ? current : { log })}>Edit</button>
            <button type="submit">Delete</button></div>
        </ActionForm>
      </div>)}
    </section>
  </>;
}

function Settings({ data, mutate }: { data: Dashboard; mutate: Mutate }) {
  return <>
    <header className="page-heading"><h1>Settings</h1></header>
    <ActionForm className="card editor" action={async (form) => {
      await mutate("preferences", "PUT", { timezone: form.get("timezone"), weekStartsOn: Number(form.get("week")) });
    }}>
      <label>Timezone<input required maxLength={64} name="timezone"
        defaultValue={data.preferences.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
        placeholder="Asia/Jerusalem" /></label>
      <label>Week starts on<select name="week" defaultValue={data.preferences.weekStartsOn}>
        <option value="0">Sunday</option><option value="1">Monday</option>
      </select></label>
      <button className="primary" type="submit">Save settings</button>
    </ActionForm>
    <ActionForm className="card editor" action={async (form) => {
      await mutate("ai-preferences", "PUT", { aiLogging: form.get("aiLogging") === "on", aiVoice: form.get("aiVoice") === "on" });
    }}>
      <h2>AI logging</h2>
      <p className="muted">When enabled, Cloudflare Workers AI receives your submitted text or voice, relevant habits, their units and activity phrases, and the local date. Voice notes can be up to 30 seconds. Manual check-ins work with AI off.</p>
      <label className="checkbox-row">
        <input type="checkbox" name="aiLogging" defaultChecked={data.preferences.aiLogging} /> Interpret text messages
      </label>
      <label className="checkbox-row">
        <input type="checkbox" name="aiVoice" defaultChecked={data.preferences.aiVoice} /> Also transcribe voice notes
      </label>
      <button type="submit" className="primary">Save AI preference</button>
    </ActionForm>
    <ActionForm className="card editor" action={async (form) => {
      await mutate("coaching", "PUT", { enabled: form.get("aiCoaching") === "on" });
    }}>
      <h2>Weekly coaching</h2>
      <p className="muted">Allow Cloudflare Workers AI to use weekly totals and goals to add a short tip to scheduled recaps.</p>
      <label className="checkbox-row">
        <input type="checkbox" name="aiCoaching" defaultChecked={data.preferences.aiCoaching} /> Include an AI tip
      </label>
      <button type="submit" className="primary">Save coaching preference</button>
    </ActionForm>
    <Reminders data={data} mutate={mutate} />
    <DataControls data={data} mutate={mutate} />
  </>;
}

function App() {
  const [page, setPage] = useState<Page>("Today");
  const [data, setData] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestSequence = useRef(0);
  const deleted = useRef(false);
  const refresh = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setError("");
    try {
      const snapshot = await api<Dashboard>("dashboard");
      if (requestSequence.current === sequence) setData(snapshot);
    } catch (error) {
      if (requestSequence.current === sequence) setError(message(error));
    } finally {
      if (requestSequence.current === sequence) setLoading(false);
    }
  }, []);
  useEffect(() => {
    telegram?.ready();
    telegram?.expand();
    void refresh();
    const refreshOnReturn = () => {
      if (document.visibilityState === "visible" && !deleted.current) void refresh();
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => document.removeEventListener("visibilitychange", refreshOnReturn);
  }, [refresh]);

  const appendNotice = (next: string) => setNotice((current) =>
    current && current !== next ? `${current}\n${next}` : next);
  const mutate: Mutate = async (path, method, body) => {
    setNotice("");
    let result;
    try {
      result = await api<Partial<CheckInSaved>>(path, method, body);
    } catch (error) {
      if (error instanceof ApiError && !deleted.current) {
        if (error.code === "day_changed") appendNotice(error.message);
        if (error.code === "day_changed" || error.code === "activities_changed") await refresh();
      }
      throw error;
    }
    if (path === "data" && method === "DELETE") {
      deleted.current = true;
      requestSequence.current++;
      setData(null);
      setLoading(false);
      setError("");
      setNotice("Tracker data deleted. Send /start, then reopen the Mini App to set it up again.");
      return;
    }
    if (deleted.current) return;
    appendNotice(result.message ?? "Saved.");
    await refresh();
  };
  const showPage = (next: Page) => {
    if (next === page) return;
    setPage(next);
    setNotice("");
    window.scrollTo(0, 0);
  };
  const visiblePage = data?.today ? page : "Settings";
  return <div className={data?.today ? "shell has-nav" : "shell"}>
    <div className="app-rail">
      <header className="app-header">
        <span className="brand-mark" aria-hidden="true"><span className="nav-icon icon-bars" /></span>
        <strong>Habit Tracker</strong>
      </header>
      {!!data?.today && <nav aria-label="Dashboard" className="dashboard-nav">
        {pages.map(({ name, icon }) => <button type="button" key={name} aria-current={page === name ? "page" : undefined}
          onClick={() => showPage(name)}>
          <span className={`nav-icon icon-${icon}`} aria-hidden="true" />
          {name}
        </button>)}
      </nav>}
    </div>
    <main className="workspace">
      <p className="notice" role="status">{notice}</p>
      {loading && <p role="status" className="card">Loading tracker…</p>}
      {error && <div role="alert" className="card error"><p>{error}</p>
        {!!telegram?.initData && <button className="outline" onClick={() => { setLoading(true); void refresh(); }}>Retry</button>}
      </div>}
      {data?.today && <>
        <Activity mode={visiblePage === "Today" ? "visible" : "hidden"}>
          <Today data={data} today={data.today} mutate={mutate} showHabits={() => showPage("Habits")} />
        </Activity>
        {visiblePage === "Habits" && <Habits data={data} today={data.today} mutate={mutate} />}
        <Activity mode={visiblePage === "History" ? "visible" : "hidden"}>
          <History data={data} today={data.today} mutate={mutate} />
        </Activity>
      </>}
      {data && visiblePage === "Settings" && <Settings data={data} mutate={mutate} />}
    </main>
  </div>;
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
