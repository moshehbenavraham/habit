# User guide

## Set up your tracker

1. Open the configured bot in a private Telegram chat and send `/start`. The operator configures which Telegram account can use the tracker.
2. Open **Tracker** from the bot menu. If the Mini App asks you to reopen it, close it and launch it again from that menu. Launch data is valid for one hour.
3. In **Settings**, set an IANA timezone such as `Asia/Jerusalem` and choose Sunday or Monday as the first day of the week. You can also set the timezone from chat with `/timezone Asia/Jerusalem`.
4. In **Habits**, create a habit called **Walk**, give it the unit **minutes**, and set a target of 20 minutes per day on your chosen days.

## Log and review a habit

- In **Today**, **Daily progress** shows how many of today's scheduled habits have reached their targets. Enter an amount and select **Log** in the habit's row. In chat, send `/log 12 Walk` to credit 12 minutes, `/today` to see progress, or `/habits` to list active habit names. The chat command uses the unit you set on the habit.
- In **History**, use **Week of** to select a week. Choose **Add entry** to backdate a check-in or use **Edit** or **Delete** on an existing entry. In chat, append a date, for example `/log 12.5 Walk @2026-12-06`. Use a date when the habit was active and enter amounts from 0.001 to 1,000,000 with up to three decimal places.
- A daily target uses the amount credited that day. A weekly target accumulates from the chosen first day of the week. **Today** shows habits scheduled for that day. The streak in **History** counts completed scheduled days, with today's incomplete goal still in progress.
- Edit the target, scheduled days, or name in **Habits**. Target and weekday changes take effect on the current local date. Create a new habit to change the unit. Archiving ends the habit on the current local date and cancels its reminders. Its past entries remain in **History**.
- In the habit editor, use **What counts?** to add up to eight activity phrases, one per line. To clear the list, empty the field and save.
- Changing your timezone updates future scheduling and the interpretation of new check-ins. Previously saved entries keep their credited dates.

## Schedule reminders and recaps

In **Settings → Reminders**, choose **Schedule**. A **Habit reminder** uses a local time, one or more reminder days, and an active habit. Choose reminder days that overlap the habit's scheduled days. The tracker checks the goal before sending and skips completed goals. A **Weekly recap** uses one day and summarizes the preceding complete week.

Use **Notes or links** to add up to 16,384 characters to a schedule's Telegram message. For a daily meditation reminder, paste the video URL into that schedule's notes. Use **Edit** to change or clear the notes. Long notes use Telegram's Rich Message format, which requires a current Telegram client.

**Snooze 15 min** adds 15 minutes to the next or pending send time. **Pause** keeps the schedule for later, **Resume** picks the next occurrence, and **Cancel schedule** removes it from Settings. The tracker allows up to 12 schedules, including paused schedules. Habit reminders can arrive up to 15 minutes after their effective due time and weekly recaps up to an hour after theirs.

If the clock skips a scheduled minute during a daylight-saving change, the tracker uses the first valid minute. If the minute repeats, it uses the first occurrence. If Telegram blocked delivery, unblock the bot and send `/start` again. If Settings says delivery is paused by the operator, contact the person who runs the tracker.

## Choose AI features

- In **Settings → AI logging**, enable **Interpret text messages** to send something like “I walked for 12 minutes today.” Use the activity or habit name and its unit and include the date when needed. Plain-text check-ins accept up to 800 characters.
- Enable **Also transcribe voice notes** to log a voice note up to 30 seconds and 256 KiB. Voice uses the text-logging setting as well.
- If the bot asks one follow-up, reply with `/clarify <entry number> <answer>` using the number it gives you. Check **History** before submitting the same activity manually after a slow or interrupted response.
- In the habit editor, **What counts?** links activity phrases such as “walk” to a habit with any name. Add one phrase per line.
- When Telegram asks where to log a check-in, tap the habit name to log once. **Log + remember** also adds the displayed activity to **What counts?**. To select a habit outside the buttons, follow the prompt and reply with its full name. Review the saved amount in **Today** or **History**.
- **Settings → Weekly coaching** optionally adds an AI tip to scheduled weekly recaps. Manual commands, Mini App entry, and the scheduled recap work with AI off.

## Export or delete your data

Open **Settings → Your data → Export data** to download a JSON copy of habits, goals, entries, preferences, and schedules. Store it somewhere private.

To clear the tracker, expand **Delete tracker data**, type `DELETE`, and choose **Delete my data**. The live tracker data is removed. To start again, send `/start` and reopen the Mini App. Telegram chat history, exported files, and Cloudflare recovery copies are handled separately. [Data and retention](security.md#data-and-retention)
