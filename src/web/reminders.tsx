import { useId, useState } from "react";
import { MAX_REMINDER_NOTES_LENGTH } from "../domain/scheduling.ts";
import type { Schedule } from "../domain/scheduling.ts";
import type { Dashboard } from "./client.ts";
import { ActionForm } from "./forms.tsx";
import type { Mutate } from "./forms.tsx";

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function clock(minute: number) {
  const hour = String(Math.floor(minute / 60)).padStart(2, "0");
  return `${hour}:${String(minute % 60).padStart(2, "0")}`;
}

function ScheduleNotes({ initial }: { initial: string }) {
  const help = useId();
  const [count, setCount] = useState(() => [...initial].length);
  const limit = MAX_REMINDER_NOTES_LENGTH;
  const tooLong = count > limit;

  return <div>
    <label>Notes or links (optional)
      <textarea name="notes" rows={4} defaultValue={initial} aria-describedby={help}
        aria-invalid={tooLong || undefined}
        onChange={(event) => {
          const field = event.currentTarget;
          const length = [...field.value].length;
          field.setCustomValidity(length > limit ? "Shorten your notes to 16,384 characters." : "");
          setCount(length);
        }} />
    </label>
    <small id={help} className={tooLong ? "error" : "muted"}>
      Sent with this schedule in Telegram. {count.toLocaleString()} / {limit.toLocaleString()} characters
    </small>
  </div>;
}

function ScheduleForm({ data, schedule, close, mutate }: {
  data: Dashboard;
  schedule?: Schedule;
  close: () => void;
  mutate: Mutate;
}) {
  const [kind, setKind] = useState<"habit" | "weekly">(schedule?.kind ?? "habit");
  const active = data.habits.filter((habit) => habit.archived_on === null);

  return <ActionForm className="card editor" action={async (form) => {
    const [hours, minutes] = String(form.get("time")).split(":").map(Number);
    const mask = kind === "weekly" ? 1 << Number(form.get("day")) : form.getAll("days")
      .reduce<number>((value, day) => value | (1 << Number(day)), 0);
    await mutate(schedule ? `schedules/${schedule.id}` : "schedules", schedule ? "PUT" : "POST", {
      kind, habitId: form.get("habitId"), minute: hours * 60 + minutes, weekdays: mask,
      revision: schedule?.revision, notes: form.get("notes"),
    });
    close();
  }}>
    <h2>{schedule ? "Edit schedule" : "New schedule"}</h2>
    <div className="form-grid">
      <label>Type<select value={kind} onChange={(event) => setKind(event.target.value as "habit" | "weekly")}>
        <option value="habit">Habit reminder</option><option value="weekly">Weekly recap</option>
      </select></label>
      <label>Local time<input name="time" type="time" defaultValue={clock(schedule?.minute ?? 18 * 60)} required /></label>
    </div>
    {kind === "habit" ? <>
      <label>Habit<select name="habitId" defaultValue={schedule?.habit_id ?? ""} required>
        <option value="" disabled>Select a habit</option>
        {active.map((habit) => <option key={habit.id} value={habit.id}>{habit.name}</option>)}
      </select></label>
      <span className="form-label">Reminder days</span>
      <div className="weekdays">
        {weekdays.map((day, index) => <label key={day}>
          <input type="checkbox" name="days" value={index}
            defaultChecked={!!((schedule?.kind === "habit" ? schedule.weekdays : 127) & (1 << index))} />{day}
        </label>)}
      </div>
    </> : <label>Day<select name="day" defaultValue={
      schedule?.kind === "weekly" ? weekdays.findIndex((_, day) => schedule.weekdays === 1 << day) : 1
    }>
      {weekdays.map((day, index) => <option key={day} value={index}>{day}</option>)}
    </select></label>}
    <ScheduleNotes initial={schedule?.notes ?? ""} />
    <div className="actions"><button className="primary" type="submit">Save schedule</button>
      <button type="button" onClick={close}>Close</button></div>
  </ActionForm>;
}

export function Reminders({ data, mutate }: { data: Dashboard; mutate: Mutate }) {
  const [editor, setEditor] = useState<{ schedule?: Schedule } | null>(null);
  const timezone = data.preferences.timezone;
  if (!timezone) return null;
  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: timezone });

  return <section aria-labelledby="reminder-heading">
    <div className="row heading divider"><h2 id="reminder-heading">Reminders</h2>
      <button type="button" className="outline" onClick={() => setEditor((current) => current && !current.schedule ? current : {})}>+ Schedule</button>
    </div>
    <p className="muted">Habit reminders go to your Telegram chat on scheduled habit days while the goal is still incomplete.</p>
    {data.deliveryPaused && <p className="muted">Delivery is paused by the operator.</p>}
    {!data.deliveryEnabled && <p className="muted">Send /start to the bot to re-enable delivery.</p>}
    {editor && <ScheduleForm key={editor.schedule?.id ?? "new"} data={data} schedule={editor.schedule}
      close={() => setEditor((current) => current === editor ? null : current)} mutate={mutate} />}
    {data.schedules.length === 0 && !editor && <p className="card">Schedule a habit reminder or a weekly recap.</p>}
    {data.schedules.map((schedule) => <section className="card" key={schedule.id}>
      <div className="row"><h3><strong>{schedule.kind === "weekly"
        ? "Weekly recap"
        : data.habits.find((habit) => habit.id === schedule.habit_id)?.name ?? "Habit reminder"}</strong></h3>
        <span className="habit-status">{schedule.enabled ? "Enabled" : "Paused"}</span>
      </div>
      <p>{clock(schedule.minute)} · {weekdays.filter((_, day) => schedule.weekdays & (1 << day)).join(", ")}</p>
      {schedule.enabled === 1 && <p className="muted">
        {schedule.snoozed_until ? "Snoozed until " : "Next "}{dateTime.format(schedule.ready_at)} · {timezone}
      </p>}
      <ActionForm className="divider" action={async (form) => {
        const action = form.get("action");
        if (action === "cancel" && !window.confirm("Cancel this schedule?")) return;
        await mutate(`schedules/${schedule.id}`, "PATCH", { action, revision: schedule.revision });
        setEditor((current) => current?.schedule?.id === schedule.id ? null : current);
      }}>
        <div className="actions">
          <button type="button" className="text-action"
            onClick={() => setEditor((current) => current?.schedule?.id === schedule.id ? current : { schedule })}>Edit</button>
          {schedule.enabled === 1 && <button type="submit" name="action" value="snooze">Snooze 15 min</button>}
          <button type="submit" name="action" value={schedule.enabled ? "pause" : "resume"}>{schedule.enabled ? "Pause" : "Resume"}</button>
          <button type="submit" name="action" value="cancel">Cancel schedule</button>
        </div>
      </ActionForm>
    </section>)}
    <p className="muted settings-note">Reminders use your local time. A skipped clock time moves to the first valid minute.
      A repeated time sends once at the first occurrence. New trackers can create up to 12 schedules. Habit reminders can arrive up to 15 minutes late.</p>
  </section>;
}
