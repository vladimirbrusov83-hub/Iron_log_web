# IronLog (web) — working notes

Next.js 15 App Router, TypeScript, Tailwind 4, Neon Postgres (`@neondatabase/serverless`,
raw SQL, no ORM). One passcode, no accounts. Dark only, phone-first.

Rebuilt September 2026 from the iOS app in `~/Documents/IronLog/IronLog/` at Vladimir's
request: "rebuild it as a website with Neon database as backend, no coach brain at all,
add effective reps based on RIR, rest stays the same."

## Scope — read before adding anything

**No coaching engine.** CoachBrain, CoachBrainGate, CoachBrainMapper, CoachView and
ProgressionEngine were all dropped on purpose — that includes warmup ladders, suggested
next weights, plateau detection and deload warnings. This app records what happened and
counts it. Nothing suggests a load. Same line as
[[clientprogram_project]], and it is the one to defend.

Effective reps are the exception that proves it: they describe a set that is already
logged. They never point forward.

## Effective reps

`lib/effective-reps.ts` is the only definition, in two forms — a TS function and
`effectiveRepsSQL`. Change one, change the other.

```
min(reps, 5 − rir), floored at 0 — and nothing at all above 4 RIR
```

The four null cases are load-bearing: no RIR, warmup, not-ticked, and **anything above
`MAX_COUNTED_RIR` (4)**. All return null and stay out of every sum. **Do not "fix" this to
zero.**

A set over 4 RIR counts for nothing anywhere — no score, not a working set, no volume, no
e1RM. That rule replaced the warm-up checkbox in September 2026 at Vladimir's request: an
easy set says so through its rating instead of through a tick box. The `is_warmup` column
stays and is still honoured for rows that have it, but nothing writes it any more.

There are therefore **two** rules kept in two languages, and `npm run check` asserts both:

| TypeScript | SQL | Decides |
|---|---|---|
| `effectiveReps()` | `effectiveRepsSQL` | what one set scores |
| `isCountedSet()` | `countedSetSQL` | whether it counts at all |

An unrated set is unknown, not easy, and every screen showing a total also shows the
scored/working count so a low number cannot be misread. RIR runs 0–5 where 5 means "5 or
more", which is the value that drops a set out entirely.

Never store it in a column. It is derived on read.

### Rest-pause

Ported from the EffectiveReps page in September 2026 at Vladimir's request. The set
sheet has a **Rest-pause set** switch; on, the Reps box becomes **Activation** and a
third box, **Mini-sets**, takes the total of all the mini-set reps. Stored in
`set_logs.rest_pause_reps` (NOT NULL DEFAULT 0 — `effectiveRepsSQL` adds it straight
on). `reps`/`rir` stay the activation set and score as usual; every mini-set rep is
added in full. Still **one** working set, and RIR over 4 voids the whole thing.

- Mini-set reps are **not** folded into `reps`: e1RM, PRs and volume read the
  activation set only, so mini-sets cannot mint a fake PR.
- The switch is **off** on every new set — never carried from the previous one.
- Rows show `60 × 10 + 6 @1`.

## Muscle groups

`MUSCLE_GROUPS` in `lib/types.ts`. Legs and Shoulders were split in September 2026 at
Vladimir's request: Quads / Hamstrings / Glutes / Calves and Front / Side / Rear delts.
One **main** muscle per lift, plus optional **"Also works ½"** helpers (see below). The group is a text snapshot in three tables (`exercises`, `planned_exercises`,
`exercise_logs`), so renaming a group means updating all three, not just the list and the
seed: `db-push` inserts with ON CONFLICT DO NOTHING and never rewrites a stored group.
A value missing from the list shows as the first option in the edit selects.

### Also works ½ (secondary muscles)

Ported from Effective Log (`~/Documents/ironLogPublic`, commit 2a79fc4) in October 2026
at Vladimir's request — same code, same rule. `secondary_muscles text[]` on `exercises`,
snapshotted like `muscle_group` into `planned_exercises` and `exercise_logs` — every
insert that copies `muscle_group` copies it too (`saveProgram`, `saveProgramDay`,
`copyProgramDay`, `startSession`; `addExerciseToSession` and `planExerciseOnSessionDay`
read it from the library row). `updateExercise` carries a change to program rows and
history, so editing helpers re-counts the past.

- **One helper at most** (Vladimir, Oct 2026 — Effective Log allows several). The column
  stays `text[]` so the counting code matches Effective Log; `cleanSecondaries` keeps the
  first, and the chips are single-select (tap another to swap, tap the picked one to clear).
- **Changeable mid-workout**: the `+ ½ muscle` pill under the lift name on the gym screen
  opens a sheet; `setLiftSecondary` → `db.setSecondaryForLog` writes the library row and
  every program row and logged lift of that lift (by library id or name), so history
  re-counts.
- **Backups**: `scripts/backup.mjs` dumps every table to `backups/` (gitignored — public
  repo). `scripts/restore-secondaries.mjs <file> [--dry]` puts helpers back by id from a
  backup. The default fill ran 2026-10-14 after backup
  `backups/ironlog-2026-10-14T00-22-23-815Z.json` (22 library, 64 program, 17 logged rows).
- Each set credits the main muscle 1 and every helper `SECONDARY_CREDIT` (0.5): half a
  working set, half a hard set, half its effective reps and volume. A helper equal to the
  main muscle, or listed twice, counts once.
- Two languages again: `muscleCredits()` (TS, `effectiveRepsByMuscle`) and
  `muscleCreditSQL` (LATERAL, `getMuscleTotals`, `getWeeklyMuscleTotals`). `npm run check`
  asserts they agree (inline VALUES — writes nothing).
- **Per-muscle numbers can be fractional and their sum is more than the real total.**
  Never add `MuscleSlice`s up into a session or headline number. The weekly chart's "All"
  sums `isPrimary` rows only.
- `sessions` per muscle counts a session where the muscle got any credit, helper included.
- Default helpers for the compound lifts are `SECONDARY_MUSCLES` in `db/seed.mjs`, written
  by the one-off `scripts/fill-secondaries.mjs` (`--dry` to preview), empty rows only,
  history included. It is **not** in `db:push`: re-running would refill a helper cleared
  on purpose.
- UI: `components/secondary-muscles.tsx` chips in library New + Edit and the picker's New
  exercise dialog. The main muscle is never offered and is dropped from helpers when
  picked. The day editor does not edit helpers; it carries them through.

Changing a lift's group in the exercise library (`updateExercise`) carries it to
`planned_exercises` and `exercise_logs` as well, matched by `exercise_id` or the old name,
so history re-counts under the new muscle. A group changed on one row in the day editor
stays on that row. Lists sort by `MUSCLE_GROUPS` order (`byMuscleThenName`), not
alphabetically, so the three delts and the four leg muscles sit together.

## Reference bands (lib/targets.ts)

The only "targets" in the app, taken from Vladimir's own paper *Hypertrophy Training —
Principles That Work* (2026, rev3, `~/Documents/Hyper_gulde/`): 5 hard sets a week per
muscle is the floor, 10–16 the productive range; 20–40 effective reps per muscle per
session; 2 sessions a week. A "hard set" is a working set at RIR ≤ 3. They colour bars on
Today, Stats, History and the program editor. They never turn into a suggested load —
that stays the line. `getMuscleTotals` returns `hardSets` and `sessions` for them.

## Stats layout

Order (Vladimir, Oct 2026): window tabs, headline, **Days & time trained**, **Effective reps
by week**, then By exercise, Personal records, Bodyweight, How this
is counted (last). By muscle group was removed at his request (Oct 2026). By exercise and Personal records are native `<details>`
(`Fold` in `page.tsx`), closed by default, count on the summary row. Days & time is
`app/stats/training-time.tsx`: a 5-across picker (7d/30d/90d/1y/All) showing one window's
days + sessions + time; all windows come from the server, the pick is `localStorage`
(`ironlog.stats.timeWindow`).

## Stats: effective reps by week

One chart, not one per muscle (Vladimir, Oct 2026, to save screen space). `app/stats/weekly-chart.tsx` takes `getWeeklyMuscleTotals(12)` — every week start in the window (drawn as connected dots; a week with nothing for the picked muscle breaks the line and shows a grey dot on the baseline) plus per-muscle-per-week rows — and a chip row picks All muscles or one group. "All" is the sum of the rows. The pick is remembered in `localStorage` (`ironlog.stats.muscle`). The line under it carries the `rated of sets` count. It ignores the 7d/30d/1y tabs; it is always the last 12 weeks. **Intensity** (Oct 2026, his ask) is sets ÷ minutes trained per week. It is the one number that counts **every ticked set**, warm-ups and 5 RIR included (`allSets`), because their time is in the minutes; everything else stays on `countedSetSQL`. Time belongs to a whole workout, so it covers all lifts and hides the chips.

## Design

Barlow Condensed (display, all big numbers) + Barlow (body) via `next/font`. Tokens in
`app/globals.css`; `.display`, `.eyebrow`, `.tnum`, `.rise` are the utility classes.
Band colours: green in range, amber under/over, red below floor. The gym screen hides
the bottom nav and floats the rest timer instead; it auto-starts when a set is logged.

## The gym is two screens

Vladimir asked for the split in September 2026: "when I start a day it should be a list of
exercises, and to track sets and see previous workouts you click on the exercise — so
tracking sets is a new screen." Five lifts of two-column cards down one page left too
little of either side readable.

**`/log/[id]` — the session.** The sticky scoreboard (effective reps, the
`scored/working` rated line, per-muscle chips) over **one row per lift**: position, name,
muscle, `done/planned` sets, the last set done, its effective reps, a chevron. The whole
row is the link — nothing on it is separately tappable. Then Add exercise, session notes,
Finish and Discard. It no longer loads `getLastSessionSets`; that belongs to one lift. A ⋯ button beside the
total opens `components/muscle-panel.tsx` with **all four tabs** — Last workout, Last week,
This week, This workout (Nov 13 2026, his ask); the page loads `getPreviousSession` and
both `getLastWeekMuscleTotals` for it.

**Freestyle sessions** (`!session.programName`, Nov 14 2026, his ask) get a different ⋯:
no Last workout tab (`freestyle` prop). Session list = Last week | This week | This workout;
lift screen = This week | This workout (that page loads this week only when freestyle).
Their week tabs are **not** filtered to this workout's muscles — every muscle trained that
week shows. Program sessions are unchanged.

**`/log/[id]/[logId]` — one lift.** (Nov 13 2026: its ⋯ drawer keeps only **Last workout |
This workout**; the week tabs moved to the session list. Same `MusclePanel`, weeks not passed.
The paragraph below describes the drawer before that split.) The notes card (last note | today's note), then last session's complete set
list beside today's, the `+ Add set` button, and the ⋯ drawer: effective reps per muscle
for the whole workout so far (bars against the 20–40 band, this lift's muscle in bold),
with a **Last** tab showing the same for the previous workout (`getPreviousSession`: last
finished run of the same program day, else the most recent finished workout), and a **Last week** tab (Oct 2026, his ask: whole previous Monday–Sunday in `TRAINING_TZ`, `getLastWeekMuscleTotals`, for the muscles this workout trains — main + helpers, zeros included; effective reps, hard/working sets coloured by `weeklySetBand`, sessions). Since Nov 2026 the three tabs work like the home week switch: one list, one muscle order across all three (zeros where a tab has none), a sideways swipe or tab tap only rolls the numbers (`components/animated.tsx`) and glides the bars (`GlideBar` — the week tab is coloured by `weeklyErBand` against 40–80, the workout tabs by `sessionErBand`), and nothing else — Remove exercise was taken out of it at his request, so a lift cannot
currently be removed from a running workout (`dropExercise` is still in actions). The drawer used to hold the per-session note; it moved to the right half of the notes card. It is a real page and can be landed on directly, so it repeats the
`finishedAt → /history/[id]` guard and `notFound()`s on a `logId` that is not in the
session.

### Notes on a lift: last | today

Vladimir first asked (September 2026) for a note he would see next time he did the lift,
and got the library's standing note. On 2026-09-28 he asked for it split like the sets:
last workout's note on the left, today's on the right, each tap-to-open for the full text.

| Where | Column | Notes |
|---|---|---|
| Right half, "Note · Today" | `exercise_logs.notes` | this session's; saved via `noteExercise` when the window closes |
| Left half, "Note · <date>" | last finished session's `exercise_logs.notes` | from `getLastSessionSets` (`LastSession.notes`, first non-empty by position) |

- **Setup note** (Dec 2026, his ask, ported from Effective Log 2585f77): a strip above the
  split, `SetupNote`. It is `exercises.notes` (the library field, one copy), shown every
  time the lift comes round, edited and deleted right there via `noteLibraryExercise`, and
  still editable under More → Exercises. Empty, it is one dashed "+ Setup note" line. No
  library row (`getExerciseNote` null) → no strip. It is no longer the left half's fallback.
- The card is its own `<section>` above the sets, **not** inside the Today column, whose
  tap opens the set sheet.
- It shows for one-off lifts with no library row too — per-session notes need none.
- Today's note is saved explicitly in the window's close handler, not on blur: iOS often
  skips the blur when a fixed overlay unmounts. The window is anchored to the top so the
  keyboard comes up below it.
- `getExerciseNote(name)` still resolves the library row **by name**, not by
  `exercise_id` (`ON DELETE SET NULL`, and a one-off never had one).
- `noteLibraryExercise` writes the setup note from the gym (notes only); the exercise base
  edits the same field through `editExercise`.

- `getLastSessionSets` supplies the left column: the most recent *finished* session per
  lift, every completed set of it. It merges duplicate logs of the same name in that
  session rather than dropping one, which `DISTINCT ON` alone would do. The exercise
  screen passes it one name.
- Sets are still entered through a **sheet**, never inline. A full screen invites putting
  weight/reps boxes back into the card; that was decided against and the reasons below
  (keyboard, focus, one-write saves) have not changed.
- `logSet` is the only way a set is written. It sends weight, reps, RIR and `isCompleted`
  in **one** call, so nothing lands half-saved. `saveSet`/`appendSet`/`db.addSet` were
  deleted when the inline grid went; do not bring back a two-write path.
- A program day still lays its planned sets out as empty rows. A new set **fills the next
  empty row** before appending, so the plan is consumed instead of sitting blank beside
  what happened. `finishSession` still sweeps any left over. **The row is picked in the
  database at save time (`db.logNewSet`), never from the screen's `fillId`**: until the
  previous save comes back, the screen still shows the old rows, and a quick second set
  was sent the same row id and overwrote the first (Oct 2026).
- The session actions revalidate with `revalidatePath(path, "layout")`. Plain
  `revalidatePath("/log/<id>")` does **not** cover `/log/<id>/<logId>`, and a set logged
  on the exercise screen would change nothing on it — which reads as a broken app.
- **Add exercise** in a workout started from a program day shows a **Keep in <day>** switch
  (off by default, Oct 2026 at Vladimir's request). On, the lift is also appended to that
  day's planned lifts at 3 × 10 (`planExerciseOnSessionDay`), skipped if the day already
  plans that name. Freestyle sessions do not show it.
- Logging a set leaves you on the lift. There is no jump to the next exercise, by choice.
- **✓ Done** at the bottom of the lift sets `exercise_logs.is_done` and `router.replace`s
  back to the list, where that row turns green with a ✓ in place of its number. The
  write lands before the navigation. A done lift shows "Marked done ·
  undo" under the button. It is only a marker: it changes no counting and nothing else
  reads it.
- The sheet prefills from **this session's previous set**, never from last week. Last
  week's numbers are on the left to be read. That distinction is the no-suggestions line.
- Saving a new working set starts the rest timer; editing an old one does not.
- The rating chips call `preventDefault` on mousedown so focus stays in the number field.
  Without it, every tap on a rating closed the keyboard and the sheet dropped back down.
- The sheet sits above the on-screen keyboard. `useVisibleArea` reads
  `window.visualViewport` — iOS Safari does **not** shrink the layout viewport for the
  keyboard, so a `fixed` sheet pinned to the bottom lands underneath it. The overlay is
  pinned to the visual viewport's `offsetTop` + `height`, re-read for ~20 frames after
  each event: subtracting the keyboard from `bottom` left it a little under the keyboard
  (Oct 2026), because iOS pans the page after the resize event fires. The sheet body
  scrolls and the Log/Save buttons are pinned outside it, so they stay reachable with
  only a few hundred pixels of screen left.

### Compare with an older workout

The left column's "Last · date" label is a button. It opens **Compare with**, every finished
workout that logged this lift (`getLiftSessions`, newest first, heaviest set shown), and a
pick reloads the screen with `?from=<session id>` (`getLiftSetsInSession`). The label turns
orange and drops "Last ·" while a picked one shows; picking the newest clears `?from`. It
feeds `last` everywhere — the set sheet's "Last time:" and the notes split follow it. Not
saved anywhere: leaving the screen goes back to the most recent.

## Deleting from History

A row on `/history` slides left to uncover **Delete**, which opens an inline confirm —
the same two-step shape as the exercise library, not `window.confirm`. Tapping the card
still opens the session. `app/history/swipe-row.tsx` holds the gesture; the cards
themselves are still built on the server in `page.tsx` and passed in as `card`.

Three things it will not survive losing:

- **`onDragStart` is prevented.** The card is a `<Link>`, and an `<a href>` is natively
  draggable: the browser started a link drag two pixels in, fired `pointercancel`, and
  the swipe died on the spot. This was the whole bug, and it looks like the gesture is
  simply not wired up.
- **move/up listen on `window`**, attached for the length of one gesture. Element
  handlers stop arriving once the card has translated out from under the finger, and
  `setPointerCapture` did not make up for it.
- **`touch-action: pan-y`, never `none`.** The list still has to scroll under a finger
  that starts on a card. The axis is decided in the first 8px and a vertical gesture is
  handed straight back to the browser.

The click that ends a swipe is eaten in `onClickCapture`; a tap on an already-open row
closes it. Deleting calls `removeSessionFromList`, which is `removeSession` without the
redirect — the row just goes. Both revalidate **`/`** as well, because the home card
orders programs by their last session and would otherwise point at a deleted one.

## The program editor is per-day

`/programs/[id]` is the program: name, the days in order, and what the week adds up to.
`/programs/[id]/days/[dayId]` is one day, and it is the only place lifts are added, ordered
or removed. **Save day** is explicit and the button doubles as the dirty flag — `No
changes`, `Save day`, `Saved`.

- `saveProgramDay` replaces one day's name and planned rows and leaves the rest of the
  program alone. This is better than the old whole-program `saveProgram`, which deleted and
  reinserted **every** day and so detached every past session from its `day_id`.
  `saveProgram` survives only because `duplicateProgram` uses it.
- A row is name + muscle-group chip; sets × reps live behind the `3 × 10` summary line.
  Vladimir asked for that specifically — the day list is scanned for which lifts and in
  what order, not for rep schemes.

### The Programs list

`app/programs/list.tsx`. Cards drag by a handle (`programs.position`, NULL until first
dragged, NULLs last by `created_at` so new programs land at the bottom — pinned no longer
sorts first) and carry Edit · Duplicate · Delete. The three presets are never deleted:
they get **Hide** (`programs.is_hidden`), which folds the card to one line with Show, they
do not swipe, and the program editor has no Delete button for them. `deleteOwnProgram`
refuses presets in SQL too. Own programs also swipe left to Delete; both deletes confirm.
The ★ pinned program cannot be deleted anywhere (no swipe, Delete says unpin first, the
editor button is disabled, and both delete queries carry `AND NOT is_pinned`).

### Swipe to copy or delete

`components/swipe-delete.tsx`. In the day editor a lift swipes left to **Delete** with
no confirm (it is only the draft until Save day), and **Save day** returns to the program.
On the program page a day swipes left to **Copy** or **Delete** (delete asks first).
A copy lands right after its source with the same name and lifts;
`program_days.copied_from` points at the original (a copy of a copy points at the
original too), and `MAX_DAY_COPIES` (3) caps copies per original in `copyProgramDay` and in the UI.
The drag handle and fields carry `data-no-swipe` so a press there never swipes.

### Adding lifts

`+ Add lifts` opens `components/exercise-picker.tsx`: muscle-group chips, name search, a
tick per row and an `Add N lifts` footer, so a day is filled in one visit. `+ New exercise`
is always in that list and opens a **dialog with its own name field** (seeded from the
search box and the active group chip when there is one). `createExercise` writes it, and it
comes back **already selected** and in the list, so it is never searched for twice. The
editor holds `library` in state for exactly that reason; the server prop only seeds it.

Near-duplicates are refused before saving: names are compared with all non-alphanumerics
stripped, so `bench-press` finds `Bench Press` and offers to use it instead. The unique
index only catches the case difference.

### Dragging

`useDragReorder` in `components/drag-list.tsx`, on pointer events because HTML5
drag-and-drop does not exist on touch. The handle captures the pointer and sets
`touch-action: none`; the list reorders live and `onSettle` fires once at the end, which is
where the save goes. The handle is a **44px column of its own**, ruled off from the text,
and the drag turns selection off on `document.body` for its duration — otherwise a drag
starting near the lift name selected it, magnifier and copy bubble included. `select-none`
on the handle alone does not do it, because the pointer leaves the handle the moment the
drag starts.

### Overlays must not be trapped

The root layout wraps pages in a plain `relative` div with **no z-index**. It used to be
`z-10`, which made a stacking context and pinned every `z-50` picker underneath the `z-40`
nav — the Add button was unclickable. The gym screen never showed it because it hides the
nav. Do not put a z-index back on that wrapper.

## The exercise base

`/exercises`, reached from **More**, which is a hub of places (Exercise library, Programs)
above the preferences rather than two buttons under them. Every row carries how many
programs plan it and how many sessions contain it — `getExerciseUsage`, matched on the
name because that is what a one-off log keeps — and **Unused** is a filter chip of its own.
That is the point of the page: finding the typo saved in a hurry from a picker and removing
it. Deleting is a two-step confirm that says what survives, because `exercise_id` is
`ON DELETE SET NULL` everywhere and history and programs keep the name.

The editor's create dialog also refuses near-duplicates: names are compared with all
non-alphanumerics stripped, so `bench-press` finds `Bench Press` and offers to use it
instead. The unique index only catches the case difference.

## The home screen

The program card is the point of the page and sits in the middle of the glass. It is a
**swipeable carousel** (`components/program-carousel.tsx`) over `getProgramsByRecentUse`,
which puts the ★ pinned program first and then orders by the last session started from
each program — so it opens on the pinned one, or else the one being run. Two details that will bite if removed: the
swipe is native `snap-x` scrolling, not a gesture handler, and the card is a **fixed
height** (`h-80`) whatever the program, so nothing below it moves on a swipe. A program
with more days than fit scrolls its day list inside the card.

`Start` on the card goes to **`/start`**, the week: one compact row per day — name, lift
count, last trained, lift names — and freestyle at the bottom. No sets or reps there; it
is a list you scan to pick from, and the whole row is the start button.
Tapping a day on the home card still starts it directly and skips that screen. `/start`
redirects into the open session if there is one, because there is only ever one.

**The page does not wait for Neon.** `HomePage` itself queries nothing, so its HTML
streams out at once; everything data-bound is `HomeLive` behind a `<Suspense>`. Until it
lands, `CachedHome` (`components/cached-home.tsx`) paints the program card from
`localStorage` (`ironlog.home.v1`, written by `RememberHome` inside the live block), and
`[data-home-live] ~ [data-home-cached] { display: none }` hides the copy the instant the
live block streams in ahead of it. Three things that matter:

- `CachedHome` is a **sibling** of the boundary, not its fallback. React leaves a pending
  boundary's fallback as inert server HTML, so a fallback's effects never run and it
  could not read storage.
- Only **programs** are stored — the plan, never logged sets. If a workout was open last
  visit the copy shows a blank card instead, rather than a "Continue" to a stale id.
- The copy is tappable. `startSession` still returns the open session if there is one,
  and a day deleted since the copy was taken starts freestyle instead of failing on the
  `day_id` foreign key.

The effective-reps-per-muscle drawer holds a **This week / Last week** switch
(`components/muscle-week-switch.tsx`; Oct 2026, his ask). Since Nov 2026 it is one list
that never slides: both weeks share one muscle order (`sharedMuscleRows`, zeros for a
muscle trained only in the other week), and a sideways swipe or tab tap only rolls the
numbers and the bar's fill and colour. Do not bring back a sliding carousel there;
its summary row always reads this week. Hard sets per muscle and Recent workouts are native `<details>` drawers, closed by
default, each with the headline on its summary row so the page reads without opening them.

## Testing without touching real training data

One database serves local and production, so a Playwright run that starts a workout lands
in Vladimir's history — and he has been mid-session while this repo was being worked on.
Create a second database in the same Neon project, point a scratch env file at it, run
`db:push`, and drop it afterwards. Check for an open session before touching anything.

Kill test servers by port (`lsof -ti:3311 | xargs kill -9`), not by `pkill -f "next start"`:
a stale server left listening serves a deleted build and every asset 400s, which looks
exactly like an app bug and is not one.

## Setup

```
DATABASE_URL=      # Neon pooled
APP_PASSCODE=      # typed once at /login
```

`npm run db:push` applies `db/schema.sql` and seeds 45 exercises + 3 preset programs.
Idempotent, and it skips any preset program that already exists rather than overwriting
edits. **Run it before pushing code that reads a new column** — one database serves local
and production, and Vercel never runs it.

## Things that will bite

- `sql.query(text, params)` is used for the stats aggregates because `effectiveRepsSQL`
  and `countedSetSQL` are *fragments* — the neon driver has no fragment type, so a tagged
  template would send them as string values. Both use bare column names, which resolve to
  `set_logs` because it is the only joined table with them. Only module constants are ever
  interpolated that way.
- `updateSet` takes a partial patch. `rir`/`rpe` cannot use COALESCE for "absent", because
  NULL is a real value for them; they use an explicit `"rir" in patch` flag. Collapsing
  that would wipe a rating on any partial save.
- The rest timer derives remaining time from a stored end timestamp, never by
  decrementing. iOS Safari throttles `setInterval` on a locked phone. There are no
  haptics on iOS Safari either — `navigator.vibrate` is a no-op there and the Web Audio
  beep carries the alert alone. It only works because the AudioContext is created inside
  the tap that starts the timer.
- That end timestamp is mirrored into `localStorage` under `ironlog.rest`, and the gym
  screens both mount a `RestTimer` that picks it up. React state alone lost the rest the
  moment you walked from a lift back to the session list — which is exactly when you
  look. It is read in an effect, never during render, so the server and the first client
  paint agree; an already-expired rest is dropped rather than restored as "Go".
- The rest length sticks (Dec 2026, his ask): tapping a preset stores it in
  `ironlog.rest.pick`, and the auto-start after a logged set uses it until another preset
  is tapped. The settings default only applies before any preset has been tapped.
- `saveProgram` deletes and reinserts a program's days. Safe because sessions reference
  `day_id` with ON DELETE SET NULL and keep their own `day_name` snapshot.
- Session duration is computed from `started_at` in SQL, not from a number the browser
  sends, so a phone that slept mid-session still gets it right.

## Installable app (PWA)

Added September 2026 at Vladimir's request. `app/manifest.ts`, icons from
`scripts/make-icons.mjs` (orange barbell; PNGs committed, rerun only to redraw),
`public/sw.js`, registered by `components/sw-register.tsx` in production only.

- The service worker caches **the app shell only**: `/_next/static/*` (content-hashed JS,
  CSS, fonts) and the icons, cache-first, in `ironlog-shell-v1`, trimmed to 300 entries.
  Added September 2026 at Vladimir's request so the app opens instantly. It still caches
  **no pages and no data** — navigations always go to the network, and a failed one gets
  the built-in "No connection" screen. Do not add page or API caching without asking — a
  stale workout would look like lost sets. Bump the cache name if the asset rule changes.
- The manifest, icons and `sw.js` are excluded in the middleware matcher: the browser
  fetches them without the passcode cookie.
- iPhone runs it full screen with `black-translucent`, so the page sits under the status
  bar. `Page` pads by `safe-area-inset-top`, the gym headers already did, sticky bars use
  `top: env(safe-area-inset-top)`, and `.status-bar-shade` covers the strip. A new
  screen that skips `Page` has to handle the inset itself. In a browser tab it is all 0.
- An installed iPhone app keeps its own cookies: the passcode is typed once more inside it.

## Ported from iOS, unchanged in spirit

Workout logging, programs with drag-free reorder (↑↓ buttons), history, PRs by Epley
e1RM, per-muscle and per-lift stats, bodyweight, rest timer, the 45-exercise library,
kg/lb. Dropped along with the coach: push notifications (there is a service worker now,
but Vladimir did not ask for push) and `.ironlog` export/import.

The iOS app is still at `~/Documents/IronLog/IronLog/` with uncommitted work in it.
Vladimir asked for it to be left alone — do not commit or push that repo.

## Resuming a finished workout

`/history/[id]` has **Resume workout** (Nov 21 2026, his ask: finish, then decide to add
lifts or sets). `resumeSession` sets `finished_at = NULL` and `sessions.resumed_at = now()`;
the date stays. Disabled while another workout is open (one open session, index-enforced).
Finishing again adds `now() − resumed_at` to the banked `duration_seconds` instead of
recomputing from `started_at`, so a next-morning resume doesn't count the night. The gym
clock reads `session.clockStartedAt` (resume time less banked time). `recordPersonalRecords`
deletes the session's own PR rows first, so a second finish doesn't duplicate them.
`/history/[id]` on an open session redirects to `/log/[id]`.
