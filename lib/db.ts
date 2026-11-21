import { neon } from "@neondatabase/serverless";
import { countedSetSQL, effectiveRepsSQL, muscleCreditSQL } from "./effective-reps";
import { HARD_SET_MAX_RIR } from "./targets";
import { MAX_DAY_COPIES, byMuscleThenName, estimated1RM } from "./types";
import type {
  BodyweightEntry, Exercise, ExerciseLog, PersonalRecord, Program, ProgramDay,
  Session, SetLog, Settings, WeightUnit,
} from "./types";

type Neon = ReturnType<typeof neon>;
let client: Neon | undefined;

/**
 * Built on first query, not at import time. `next build` loads every route
 * module even though they are all dynamic, so connecting at import would make
 * the build fail on a machine that has no DATABASE_URL.
 */
function connect(): Neon {
  if (!client) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set — see .env.example");
    client = neon(url);
  }
  return client;
}

export const sql = new Proxy((() => {}) as unknown as Neon, {
  apply: (_t, _this, args) => Reflect.apply(connect() as never, undefined, args),
  get: (_t, prop) => Reflect.get(connect() as never, prop),
});

/* --------------------------------------------------------------- settings */

export async function getSettings(): Promise<Settings> {
  const rows = (await sql`
    SELECT weight_unit, default_rest_seconds, track_rir FROM settings WHERE id = 1`) as {
    weight_unit: WeightUnit; default_rest_seconds: number; track_rir: boolean;
  }[];
  const row = rows[0];
  // A missing row means db:push has not run. Defaults keep every screen
  // rendering rather than throwing on the way in.
  if (!row) return { weightUnit: "kg", defaultRestSeconds: 90, trackRir: true };
  return {
    weightUnit: row.weight_unit,
    defaultRestSeconds: row.default_rest_seconds,
    trackRir: row.track_rir,
  };
}

export async function updateSettings(s: Settings): Promise<void> {
  await sql`
    UPDATE settings
       SET weight_unit = ${s.weightUnit},
           default_rest_seconds = ${s.defaultRestSeconds},
           track_rir = ${s.trackRir}
     WHERE id = 1`;
}

/* -------------------------------------------------------------- exercises */

export async function getExercises(): Promise<Exercise[]> {
  const rows = (await sql`
    SELECT id, name, muscle_group, secondary_muscles, is_compound, notes, is_preset
      FROM exercises ORDER BY muscle_group, name`) as {
    id: string; name: string; muscle_group: string; secondary_muscles: string[];
    is_compound: boolean; notes: string; is_preset: boolean;
  }[];
  return rows.map((r) => ({
    id: r.id, name: r.name, muscleGroup: r.muscle_group, secondaryMuscles: r.secondary_muscles,
    isCompound: r.is_compound, notes: r.notes, isPreset: r.is_preset,
  })).sort(byMuscleThenName);
}

/**
 * How much each library entry is actually used: how many programs plan it and
 * how many sessions contain it. Matched on the name, which is unique in the
 * library case-insensitively, so a lift logged as a one-off still counts.
 *
 * The exercises page shows this beside every row, because deleting a lift you
 * have trained for a year and deleting a typo you saved by accident should not
 * look identical.
 */
export type ExerciseUsage = { programs: number; sessions: number };

export async function getExerciseUsage(): Promise<Record<string, ExerciseUsage>> {
  const rows = (await sql`
    SELECT e.id,
           (SELECT count(DISTINCT d.program_id)
              FROM planned_exercises pe
              JOIN program_days d ON d.id = pe.day_id
             WHERE lower(pe.name) = lower(e.name)) AS programs,
           (SELECT count(DISTINCT el.session_id)
              FROM exercise_logs el
             WHERE lower(el.name) = lower(e.name)) AS sessions
      FROM exercises e`) as { id: string; programs: string; sessions: string }[];
  return Object.fromEntries(rows.map((r) => [
    r.id, { programs: Number(r.programs), sessions: Number(r.sessions) },
  ]));
}

/** Returns null when the name is already taken — the unique index is
 *  case-insensitive, so "bench press" collides with "Bench Press". */
export async function addExercise(
  name: string, muscleGroup: string, isCompound: boolean, notes = "",
  secondaryMuscles: string[] = [],
): Promise<string | null> {
  const rows = (await sql`
    INSERT INTO exercises (name, muscle_group, is_compound, notes, secondary_muscles)
    VALUES (${name.trim()}, ${muscleGroup}, ${isCompound}, ${notes},
            ${secondaryMuscles}::text[])
    ON CONFLICT (lower(name)) DO NOTHING
    RETURNING id`) as { id: string }[];
  return rows[0]?.id ?? null;
}

export async function updateExercise(
  id: string, name: string, muscleGroup: string, isCompound: boolean, notes: string,
  secondaryMuscles: string[] = [],
): Promise<void> {
  // The muscle group is a snapshot in program days and past workouts too, so a
  // change here is carried to both — otherwise the lift would keep counting
  // toward its old muscle everywhere but the library. Matched by id or by the
  // name it had before this edit (one-off logs have no id), and run before the
  // rename so that old name can still be read. The "Also works ½" muscles go
  // the same way, after the main muscle so each row drops its own main one —
  // a change to them re-counts history as well.
  await sql.transaction([
    sql`UPDATE planned_exercises SET muscle_group = ${muscleGroup}
         WHERE (exercise_id = ${id} OR lower(name) = (SELECT lower(name) FROM exercises WHERE id = ${id})) AND muscle_group <> ${muscleGroup}`,
    sql`UPDATE exercise_logs SET muscle_group = ${muscleGroup}
         WHERE (exercise_id = ${id} OR lower(name) = (SELECT lower(name) FROM exercises WHERE id = ${id})) AND muscle_group <> ${muscleGroup}`,
    sql`UPDATE planned_exercises
           SET secondary_muscles = ARRAY(SELECT x FROM unnest(${secondaryMuscles}::text[]) AS x WHERE x <> muscle_group)
         WHERE exercise_id = ${id} OR lower(name) = (SELECT lower(name) FROM exercises WHERE id = ${id})`,
    sql`UPDATE exercise_logs
           SET secondary_muscles = ARRAY(SELECT x FROM unnest(${secondaryMuscles}::text[]) AS x WHERE x <> muscle_group)
         WHERE exercise_id = ${id} OR lower(name) = (SELECT lower(name) FROM exercises WHERE id = ${id})`,
    sql`
    UPDATE exercises
       SET name = ${name.trim()}, muscle_group = ${muscleGroup},
           is_compound = ${isCompound}, notes = ${notes},
           secondary_muscles = ${secondaryMuscles}::text[]
     WHERE id = ${id}`,
  ]);
}

/**
 * The standing note on a lift, for the gym screen.
 *
 * Matched on the **name**, not on `exercise_id`: that column is
 * `ON DELETE SET NULL` and a one-off log never had one, which is the same
 * reason `getExerciseUsage` and `getLastSessionSets` match on the name. A lift
 * logged as a one-off today therefore picks the note up by itself once it is
 * added to the library.
 *
 * Null means there is no library row — there is nowhere to keep a note, and the
 * gym screen shows no box rather than one that quietly loses what is typed.
 */
export type ExerciseNote = { id: string; notes: string };

export async function getExerciseNote(name: string): Promise<ExerciseNote | null> {
  const rows = (await sql`
    SELECT id, notes FROM exercises WHERE lower(name) = lower(${name}) LIMIT 1`
  ) as { id: string; notes: string }[];
  return rows[0] ?? null;
}

/** Notes only. `updateExercise` writes the name, group and compound flag too,
 *  so calling it from the gym would push three stale values over a library
 *  edit made in between. */
export async function saveExerciseNote(id: string, notes: string): Promise<void> {
  await sql`UPDATE exercises SET notes = ${notes} WHERE id = ${id}`;
}

/** Programs and history keep their own copy of the name, so deleting a lift
 *  here empties the link and leaves every past session readable. */
export async function deleteExercise(id: string): Promise<void> {
  await sql`DELETE FROM exercises WHERE id = ${id}`;
}

/* --------------------------------------------------------------- programs */

type ProgramRow = {
  id: string; name: string; description: string;
  is_pinned: boolean; is_preset: boolean; is_hidden?: boolean;
};

/** Loads whole programs — days and planned exercises included — in three
 *  queries regardless of how many programs match. */
async function hydratePrograms(programRows: ProgramRow[]): Promise<Program[]> {
  if (programRows.length === 0) return [];
  const ids = programRows.map((p) => p.id);

  const dayRows = (await sql`
    SELECT id, program_id, name, position, copied_from FROM program_days
     WHERE program_id = ANY(${ids}::uuid[]) ORDER BY program_id, position`) as {
    id: string; program_id: string; name: string; position: number; copied_from: string | null;
  }[];

  const dayIds = dayRows.map((d) => d.id);
  const exRows = dayIds.length === 0 ? [] : ((await sql`
    SELECT id, day_id, exercise_id, name, muscle_group, secondary_muscles, position,
           planned_sets, planned_reps
      FROM planned_exercises WHERE day_id = ANY(${dayIds}::uuid[])
     ORDER BY day_id, position`) as {
    id: string; day_id: string; exercise_id: string | null; name: string;
    muscle_group: string; secondary_muscles: string[]; position: number;
    planned_sets: number; planned_reps: number;
  }[]);

  const exByDay = new Map<string, ProgramDay["exercises"]>();
  for (const e of exRows) {
    const list = exByDay.get(e.day_id) ?? [];
    list.push({
      id: e.id, exerciseId: e.exercise_id, name: e.name, muscleGroup: e.muscle_group,
      secondaryMuscles: e.secondary_muscles,
      position: e.position, plannedSets: e.planned_sets, plannedReps: e.planned_reps,
    });
    exByDay.set(e.day_id, list);
  }

  const daysByProgram = new Map<string, ProgramDay[]>();
  for (const d of dayRows) {
    const list = daysByProgram.get(d.program_id) ?? [];
    list.push({
      id: d.id, name: d.name, position: d.position, copiedFrom: d.copied_from,
      exercises: exByDay.get(d.id) ?? [],
    });
    daysByProgram.set(d.program_id, list);
  }

  return programRows.map((p) => ({
    id: p.id, name: p.name, description: p.description,
    isPinned: p.is_pinned, isPreset: p.is_preset, isHidden: p.is_hidden ?? false,
    days: daysByProgram.get(p.id) ?? [],
  }));
}

export async function getPrograms(): Promise<Program[]> {
  const rows = (await sql`
    SELECT id, name, description, is_pinned, is_preset, is_hidden FROM programs
     ORDER BY position NULLS LAST, created_at`) as ProgramRow[];
  return hydratePrograms(rows);
}

/**
 * The order the home screen swipes through: the ★ pinned program is always
 * first, then the one trained most recently, so the program you are running is
 * the one already on screen. Programs never started fall in behind.
 */
export async function getProgramsByRecentUse(): Promise<Program[]> {
  const rows = (await sql`
    SELECT p.id, p.name, p.description, p.is_pinned, p.is_preset
      FROM programs p
      LEFT JOIN (
        SELECT program_id, max(started_at) AS last_used
          FROM sessions WHERE program_id IS NOT NULL GROUP BY program_id
      ) u ON u.program_id = p.id
     ORDER BY p.is_pinned DESC, u.last_used DESC NULLS LAST, p.created_at`) as ProgramRow[];
  return hydratePrograms(rows);
}

export async function getProgram(id: string): Promise<Program | null> {
  const rows = (await sql`
    SELECT id, name, description, is_pinned, is_preset
      FROM programs WHERE id = ${id}`) as ProgramRow[];
  return (await hydratePrograms(rows))[0] ?? null;
}

export async function getProgramDay(dayId: string): Promise<
  { day: ProgramDay; programId: string; programName: string } | null
> {
  const rows = (await sql`
    SELECT d.id, d.name, d.position, p.id AS program_id, p.name AS program_name
      FROM program_days d JOIN programs p ON p.id = d.program_id
     WHERE d.id = ${dayId}`) as {
    id: string; name: string; position: number;
    program_id: string; program_name: string;
  }[];
  const row = rows[0];
  if (!row) return null;

  const exRows = (await sql`
    SELECT id, exercise_id, name, muscle_group, secondary_muscles, position,
           planned_sets, planned_reps
      FROM planned_exercises WHERE day_id = ${dayId} ORDER BY position`) as {
    id: string; exercise_id: string | null; name: string; muscle_group: string;
    secondary_muscles: string[]; position: number; planned_sets: number; planned_reps: number;
  }[];

  return {
    programId: row.program_id,
    programName: row.program_name,
    day: {
      id: row.id, name: row.name, position: row.position,
      exercises: exRows.map((e) => ({
        id: e.id, exerciseId: e.exercise_id, name: e.name, muscleGroup: e.muscle_group,
        secondaryMuscles: e.secondary_muscles,
        position: e.position, plannedSets: e.planned_sets, plannedReps: e.planned_reps,
      })),
    },
  };
}

/** When each day of a program was last trained, keyed by day id. Sessions keep
 *  `day_id` with ON DELETE SET NULL, so a day edited away simply has no entry. */
export async function getLastDayUse(programId: string | null): Promise<Record<string, string>> {
  if (!programId) return {};
  const rows = (await sql`
    SELECT day_id, max(started_at)::text AS last_used
      FROM sessions
     WHERE program_id = ${programId} AND day_id IS NOT NULL AND finished_at IS NOT NULL
     GROUP BY day_id`) as { day_id: string; last_used: string }[];
  return Object.fromEntries(rows.map((r) => [r.day_id, r.last_used]));
}

export type ProgramInput = {
  id: string | null;
  name: string;
  description: string;
  days: {
    name: string;
    exercises: {
      exerciseId: string | null; name: string; muscleGroup: string;
      secondaryMuscles?: string[]; plannedSets: number; plannedReps: number;
    }[];
  }[];
};

/**
 * Saves a whole program, replacing its days outright.
 *
 * Days are deleted and reinserted rather than matched up, which is safe here
 * in a way it would not be for sessions: a program day owns nothing a person
 * typed except its own name and exercise list, both of which arrive in the
 * draft. Sessions reference `day_id` with ON DELETE SET NULL, so editing a
 * program detaches old sessions from the day without touching what was logged —
 * every session keeps its own `day_name` snapshot and still reads correctly.
 */
export async function saveProgram(draft: ProgramInput): Promise<string> {
  const programId = draft.id ?? crypto.randomUUID();

  if (draft.id) {
    await sql`
      UPDATE programs SET name = ${draft.name}, description = ${draft.description}
       WHERE id = ${programId}`;
    await sql`DELETE FROM program_days WHERE program_id = ${programId}`;
  } else {
    await sql`
      INSERT INTO programs (id, name, description)
      VALUES (${programId}, ${draft.name}, ${draft.description})`;
  }

  // Ids generated here rather than by the database, so days and their exercises
  // go up in one transaction with no round-trip in between.
  const statements = [];
  for (const [dayIndex, day] of draft.days.entries()) {
    const dayId = crypto.randomUUID();
    statements.push(sql`
      INSERT INTO program_days (id, program_id, name, position)
      VALUES (${dayId}, ${programId}, ${day.name}, ${dayIndex})`);
    for (const [i, ex] of day.exercises.entries()) {
      statements.push(sql`
        INSERT INTO planned_exercises
          (day_id, exercise_id, name, muscle_group, secondary_muscles, position,
           planned_sets, planned_reps)
        VALUES (${dayId}, ${ex.exerciseId}::uuid, ${ex.name}, ${ex.muscleGroup},
                ${ex.secondaryMuscles ?? []}::text[], ${i}, ${ex.plannedSets}, ${ex.plannedReps})`);
    }
  }
  if (statements.length > 0) await sql.transaction(statements);
  return programId;
}

/* One day at a time — the editor is per-day now, so these touch a single day
   and leave the rest of the program alone. Unlike `saveProgram`, `program_days`
   rows keep their ids, so sessions started from a day stay attached to it. */

export async function createProgram(name: string, description: string): Promise<string> {
  const rows = (await sql`
    INSERT INTO programs (name, description) VALUES (${name}, ${description})
    RETURNING id`) as { id: string }[];
  return rows[0].id;
}

export async function updateProgramMeta(
  id: string, name: string, description: string,
): Promise<void> {
  await sql`UPDATE programs SET name = ${name}, description = ${description} WHERE id = ${id}`;
}

export async function addProgramDay(programId: string, name: string): Promise<string> {
  const rows = (await sql`
    INSERT INTO program_days (program_id, name, position)
    SELECT ${programId}, ${name}, coalesce(max(position), -1) + 1
      FROM program_days WHERE program_id = ${programId}
    RETURNING id`) as { id: string }[];
  return rows[0].id;
}

export async function deleteProgramDay(dayId: string): Promise<void> {
  await sql`DELETE FROM program_days WHERE id = ${dayId}`;
}

/**
 * Copies a day, lifts and all, into the slot right after it. A copy of a copy
 * counts against the original, and the original may have MAX_DAY_COPIES at
 * most — returns null once that is reached.
 */
export async function copyProgramDay(dayId: string): Promise<string | null> {
  const rows = (await sql`
    SELECT d.program_id, d.name, d.position, coalesce(d.copied_from, d.id) AS root,
           (SELECT count(*)::int FROM program_days c
             WHERE c.copied_from = coalesce(d.copied_from, d.id)) AS copies
      FROM program_days d WHERE d.id = ${dayId}`) as {
    program_id: string; name: string; position: number; root: string; copies: number;
  }[];
  const src = rows[0];
  if (!src || src.copies >= MAX_DAY_COPIES) return null;

  const newId = crypto.randomUUID();
  await sql.transaction([
    sql`UPDATE program_days SET position = position + 1
         WHERE program_id = ${src.program_id} AND position > ${src.position}`,
    sql`INSERT INTO program_days (id, program_id, name, position, copied_from)
        VALUES (${newId}, ${src.program_id}, ${src.name}, ${src.position + 1}, ${src.root})`,
    sql`INSERT INTO planned_exercises
          (day_id, exercise_id, name, muscle_group, secondary_muscles, position,
           planned_sets, planned_reps)
        SELECT ${newId}, exercise_id, name, muscle_group, secondary_muscles, position,
               planned_sets, planned_reps
          FROM planned_exercises WHERE day_id = ${dayId}`,
  ]);
  return newId;
}

export async function reorderProgramDays(programId: string, dayIds: string[]): Promise<void> {
  if (dayIds.length === 0) return;
  await sql`
    UPDATE program_days AS d
       SET position = o.position
      FROM unnest(${dayIds}::uuid[]) WITH ORDINALITY AS o(id, position)
     WHERE d.id = o.id AND d.program_id = ${programId}`;
}

export type PlannedInput = {
  exerciseId: string | null; name: string; muscleGroup: string;
  secondaryMuscles?: string[]; plannedSets: number; plannedReps: number;
};

/**
 * Replaces one day's name and planned exercises.
 *
 * The planned rows are deleted and reinserted rather than matched up, which is
 * safe: nothing references them. A session copies what it needs at the moment it
 * starts and keeps its own rows afterwards.
 */
export async function saveProgramDay(
  dayId: string, name: string, exercises: PlannedInput[],
): Promise<void> {
  const statements = [
    sql`UPDATE program_days SET name = ${name} WHERE id = ${dayId}`,
    sql`DELETE FROM planned_exercises WHERE day_id = ${dayId}`,
  ];
  for (const [i, ex] of exercises.entries()) {
    statements.push(sql`
      INSERT INTO planned_exercises
        (day_id, exercise_id, name, muscle_group, secondary_muscles, position,
         planned_sets, planned_reps)
      VALUES (${dayId}, ${ex.exerciseId}::uuid, ${ex.name}, ${ex.muscleGroup},
              ${ex.secondaryMuscles ?? []}::text[], ${i}, ${ex.plannedSets}, ${ex.plannedReps})`);
  }
  await sql.transaction(statements);
}

/** Presets are never deleted from the Programs list — they are hidden instead —
 *  and neither is the pinned program. */
export async function deleteOwnProgram(id: string): Promise<void> {
  await sql`DELETE FROM programs WHERE id = ${id} AND NOT is_preset AND NOT is_pinned`;
}

export async function setProgramHidden(id: string, hidden: boolean): Promise<void> {
  await sql`UPDATE programs SET is_hidden = ${hidden} WHERE id = ${id}`;
}

export async function reorderPrograms(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await sql`
    UPDATE programs AS p
       SET position = o.position
      FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS o(id, position)
     WHERE p.id = o.id`;
}

/** The pinned program cannot be deleted: unpin it first. */
export async function deleteProgram(id: string): Promise<void> {
  await sql`DELETE FROM programs WHERE id = ${id} AND NOT is_pinned`;
}

/** One pinned program at a time — it is the one the home screen offers. */
export async function pinProgram(id: string): Promise<void> {
  await sql.transaction([
    sql`UPDATE programs SET is_pinned = false WHERE is_pinned`,
    sql`UPDATE programs SET is_pinned = true WHERE id = ${id}`,
  ]);
}

export async function unpinProgram(id: string): Promise<void> {
  await sql`UPDATE programs SET is_pinned = false WHERE id = ${id}`;
}

export async function duplicateProgram(id: string): Promise<string | null> {
  const src = await getProgram(id);
  if (!src) return null;
  return saveProgram({
    id: null,
    name: `${src.name} (copy)`,
    description: src.description,
    days: src.days.map((d) => ({
      name: d.name,
      exercises: d.exercises.map((e) => ({
        exerciseId: e.exerciseId, name: e.name, muscleGroup: e.muscleGroup,
        secondaryMuscles: e.secondaryMuscles,
        plannedSets: e.plannedSets, plannedReps: e.plannedReps,
      })),
    })),
  });
}

/* --------------------------------------------------------------- sessions */

type SessionRow = {
  id: string; started_at: string; finished_at: string | null; day_name: string;
  program_name: string; program_id: string | null; day_id: string | null;
  duration_seconds: number; notes: string; resumed_at: string | null;
};

/** Loads whole sessions — exercise logs and every set — in three queries. */
async function hydrateSessions(sessionRows: SessionRow[]): Promise<Session[]> {
  if (sessionRows.length === 0) return [];
  const ids = sessionRows.map((s) => s.id);

  const logRows = (await sql`
    SELECT id, session_id, exercise_id, name, muscle_group, secondary_muscles, position,
           notes, planned_sets, planned_reps, is_done
      FROM exercise_logs WHERE session_id = ANY(${ids}::uuid[])
     ORDER BY session_id, position`) as {
    id: string; session_id: string; exercise_id: string | null; name: string;
    muscle_group: string; secondary_muscles: string[]; position: number; notes: string;
    planned_sets: number; planned_reps: number; is_done: boolean;
  }[];

  const logIds = logRows.map((l) => l.id);
  const setRows = logIds.length === 0 ? [] : ((await sql`
    SELECT id, exercise_log_id, set_number, weight, reps, rir, rpe, notes,
           is_completed, is_warmup, rest_pause_reps
      FROM set_logs WHERE exercise_log_id = ANY(${logIds}::uuid[])
     ORDER BY exercise_log_id, set_number`) as {
    id: string; exercise_log_id: string; set_number: number; weight: number;
    reps: number; rir: number | null; rpe: number | null; notes: string;
    is_completed: boolean; is_warmup: boolean; rest_pause_reps: number;
  }[]);

  const setsByLog = new Map<string, SetLog[]>();
  for (const s of setRows) {
    const list = setsByLog.get(s.exercise_log_id) ?? [];
    list.push({
      id: s.id, setNumber: s.set_number, weight: s.weight, reps: s.reps,
      rir: s.rir, rpe: s.rpe, notes: s.notes,
      isCompleted: s.is_completed, isWarmup: s.is_warmup, restPauseReps: s.rest_pause_reps,
    });
    setsByLog.set(s.exercise_log_id, list);
  }

  const logsBySession = new Map<string, ExerciseLog[]>();
  for (const l of logRows) {
    const list = logsBySession.get(l.session_id) ?? [];
    list.push({
      id: l.id, exerciseId: l.exercise_id, name: l.name, muscleGroup: l.muscle_group,
      secondaryMuscles: l.secondary_muscles, position: l.position, notes: l.notes, plannedSets: l.planned_sets,
      plannedReps: l.planned_reps, isDone: l.is_done, sets: setsByLog.get(l.id) ?? [],
    });
    logsBySession.set(l.session_id, list);
  }

  return sessionRows.map((s) => ({
    id: s.id, startedAt: s.started_at, finishedAt: s.finished_at,
    dayName: s.day_name, programName: s.program_name, programId: s.program_id,
    dayId: s.day_id, durationSeconds: s.duration_seconds, notes: s.notes,
    // A reopened workout's clock carries on from the time already banked.
    clockStartedAt: s.resumed_at
      ? new Date(new Date(s.resumed_at).getTime() - s.duration_seconds * 1000).toISOString()
      : s.started_at,
    exercises: logsBySession.get(s.id) ?? [],
  }));
}

/** The workout in progress, if there is one. The partial unique index in the
 *  schema is what guarantees there is at most one. */
export async function getActiveSession(): Promise<Session | null> {
  const rows = (await sql`
    SELECT id, started_at, finished_at, day_name, program_name, program_id,
           day_id, duration_seconds, notes, resumed_at
      FROM sessions WHERE finished_at IS NULL`) as SessionRow[];
  return (await hydrateSessions(rows))[0] ?? null;
}

export async function getSession(id: string): Promise<Session | null> {
  const rows = (await sql`
    SELECT id, started_at, finished_at, day_name, program_name, program_id,
           day_id, duration_seconds, notes, resumed_at
      FROM sessions WHERE id = ${id}`) as SessionRow[];
  return (await hydrateSessions(rows))[0] ?? null;
}

/**
 * The finished workout before this one, for the ⋯ panel's "Last time" tab —
 * the last run of the same program day when there is one, otherwise simply
 * the most recent finished workout.
 */
export async function getPreviousSession(session: Session): Promise<Session | null> {
  const rows = (await sql`
    SELECT id, started_at, finished_at, day_name, program_name, program_id,
           day_id, duration_seconds, notes, resumed_at
      FROM sessions
     WHERE finished_at IS NOT NULL AND id <> ${session.id}
       AND started_at < ${session.startedAt}::timestamptz
     ORDER BY (day_id IS NOT DISTINCT FROM ${session.dayId}::uuid
               AND ${session.dayId}::uuid IS NOT NULL) DESC,
              started_at DESC
     LIMIT 1`) as SessionRow[];
  return (await hydrateSessions(rows))[0] ?? null;
}

export async function getFinishedSessions(limit = 50): Promise<Session[]> {
  const rows = (await sql`
    SELECT id, started_at, finished_at, day_name, program_name, program_id,
           day_id, duration_seconds, notes, resumed_at
      FROM sessions WHERE finished_at IS NOT NULL
     ORDER BY started_at DESC LIMIT ${limit}`) as SessionRow[];
  return hydrateSessions(rows);
}

/**
 * Starts a workout, optionally from a program day — in which case every planned
 * exercise is copied in with its planned sets already laid out as empty rows,
 * so the gym screen opens on something to fill in rather than on a blank page.
 *
 * Returns the existing session's id instead if one is already open. The unique
 * index would reject the insert anyway; catching it here means two taps on
 * "Start" land in the same workout rather than on an error page.
 */
export async function startSession(dayId: string | null): Promise<string> {
  const open = (await sql`
    SELECT id FROM sessions WHERE finished_at IS NULL`) as { id: string }[];
  if (open.length > 0) return open[0].id;

  // A day tapped on the home card's cached copy may since have been deleted;
  // it then starts freestyle rather than failing on the day_id foreign key.
  const source = dayId ? await getProgramDay(dayId) : null;
  const sessionId = crypto.randomUUID();

  await sql`
    INSERT INTO sessions (id, day_name, program_name, program_id, day_id)
    VALUES (${sessionId}, ${source?.day.name ?? "Workout"},
            ${source?.programName ?? ""}, ${source?.programId ?? null}::uuid,
            ${source ? dayId : null}::uuid)`;

  if (source) {
    const statements = [];
    for (const [i, planned] of source.day.exercises.entries()) {
      const logId = crypto.randomUUID();
      statements.push(sql`
        INSERT INTO exercise_logs
          (id, session_id, exercise_id, name, muscle_group, secondary_muscles, position,
           planned_sets, planned_reps)
        VALUES (${logId}, ${sessionId}, ${planned.exerciseId}::uuid, ${planned.name},
                ${planned.muscleGroup}, ${planned.secondaryMuscles}::text[], ${i}, ${planned.plannedSets},
                ${planned.plannedReps})`);
      for (let n = 1; n <= Math.max(1, planned.plannedSets); n++) {
        statements.push(sql`
          INSERT INTO set_logs (exercise_log_id, set_number, reps)
          VALUES (${logId}, ${n}, ${planned.plannedReps})`);
      }
    }
    if (statements.length > 0) await sql.transaction(statements);
  }
  return sessionId;
}

/** Adds a lift to the workout in progress, with one empty set to start. Its
 *  "Also works ½" muscles come from the library row, when there is one. */
export async function addExerciseToSession(
  sessionId: string, exerciseId: string | null, name: string, muscleGroup: string,
): Promise<string> {
  const logId = crypto.randomUUID();
  await sql.transaction([
    sql`
      INSERT INTO exercise_logs
        (id, session_id, exercise_id, name, muscle_group, secondary_muscles, position)
      VALUES (${logId}, ${sessionId}, ${exerciseId}::uuid, ${name}, ${muscleGroup},
              ARRAY(SELECT x FROM unnest(coalesce(
                (SELECT secondary_muscles FROM exercises WHERE id = ${exerciseId}::uuid),
                '{}'::text[])) AS x WHERE x <> ${muscleGroup}),
              (SELECT coalesce(max(position), -1) + 1 FROM exercise_logs
                WHERE session_id = ${sessionId}))`,
    sql`INSERT INTO set_logs (exercise_log_id, set_number) VALUES (${logId}, 1)`,
  ]);
  return logId;
}

/**
 * "Keep in this day": appends a lift added mid-workout to the program day the
 * session was started from, so it is planned next time. Planned at the schema's
 * 3 × 10 — the editor changes that. Skipped for a freestyle session, a day since
 * deleted, or a day that already plans a lift of that name.
 */
export async function planExerciseOnSessionDay(
  sessionId: string, exerciseId: string | null, name: string, muscleGroup: string,
): Promise<void> {
  await sql`
    INSERT INTO planned_exercises
      (day_id, exercise_id, name, muscle_group, secondary_muscles, position)
    SELECT s.day_id, ${exerciseId}::uuid, ${name}, ${muscleGroup},
           ARRAY(SELECT x FROM unnest(coalesce(
             (SELECT secondary_muscles FROM exercises WHERE id = ${exerciseId}::uuid),
             '{}'::text[])) AS x WHERE x <> ${muscleGroup}),
           (SELECT coalesce(max(position), -1) + 1 FROM planned_exercises WHERE day_id = s.day_id)
      FROM sessions s
     WHERE s.id = ${sessionId} AND s.day_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM planned_exercises pe
                        WHERE pe.day_id = s.day_id AND lower(pe.name) = lower(${name}))`;
}

/**
 * The gym screen's ½ sheet: sets the "Also works ½" muscles of the lift behind
 * one logged lift, everywhere it appears — the library row (when there is one),
 * every program row and every logged lift of it, matched like `updateExercise`
 * by library id or name. So history re-counts, which is the point. Each row
 * drops a helper equal to its own main muscle.
 */
export async function setSecondaryForLog(logId: string, secondaryMuscles: string[]): Promise<void> {
  const [log] = (await sql`
    SELECT el.name,
           coalesce(el.exercise_id,
                    (SELECT id FROM exercises WHERE lower(name) = lower(el.name))) AS lib_id
      FROM exercise_logs el WHERE el.id = ${logId}`) as { name: string; lib_id: string | null }[];
  if (!log) return;
  const filtered = (table: "planned_exercises" | "exercise_logs") => sql.query(
    `UPDATE ${table}
        SET secondary_muscles = ARRAY(SELECT x FROM unnest($1::text[]) AS x WHERE x <> muscle_group)
      WHERE ($2::uuid IS NOT NULL AND exercise_id = $2::uuid) OR lower(name) = lower($3)`,
    [secondaryMuscles, log.lib_id, log.name]);
  await sql.transaction([
    sql`UPDATE exercises
           SET secondary_muscles = ARRAY(SELECT x FROM unnest(${secondaryMuscles}::text[]) AS x
                                          WHERE x <> muscle_group)
         WHERE id = ${log.lib_id}::uuid`,
    filtered("planned_exercises"),
    filtered("exercise_logs"),
  ]);
}

export async function removeExerciseLog(logId: string): Promise<void> {
  await sql`DELETE FROM exercise_logs WHERE id = ${logId}`;
}

export async function saveExerciseLogNotes(logId: string, notes: string): Promise<void> {
  await sql`UPDATE exercise_logs SET notes = ${notes} WHERE id = ${logId}`;
}

export async function setExerciseLogDone(logId: string, done: boolean): Promise<void> {
  await sql`UPDATE exercise_logs SET is_done = ${done} WHERE id = ${logId}`;
}

export type SetPatch = {
  weight?: number; reps?: number; rir?: number | null; rpe?: number | null;
  isCompleted?: boolean; isWarmup?: boolean; notes?: string; restPauseReps?: number;
};

/**
 * Updates one set. Every field is optional and only the ones present are
 * written, so the weight box and the RIR dialog can save independently without
 * either clobbering the other's value.
 *
 * COALESCE against a typed NULL is how "not present" is expressed, which is why
 * `rir` and `rpe` — the two nullable columns — cannot use it: for them NULL is
 * a real value meaning "not rated". They get an explicit flag instead.
 */
export async function updateSet(setId: string, patch: SetPatch): Promise<void> {
  const setsRir = "rir" in patch;
  const setsRpe = "rpe" in patch;
  await sql`
    UPDATE set_logs
       SET weight       = coalesce(${patch.weight ?? null}::double precision, weight),
           reps         = coalesce(${patch.reps ?? null}::int, reps),
           rir          = CASE WHEN ${setsRir} THEN ${patch.rir ?? null}::int ELSE rir END,
           rpe          = CASE WHEN ${setsRpe} THEN ${patch.rpe ?? null}::double precision
                               ELSE rpe END,
           notes        = coalesce(${patch.notes ?? null}::text, notes),
           is_completed = coalesce(${patch.isCompleted ?? null}::boolean, is_completed),
           is_warmup    = coalesce(${patch.isWarmup ?? null}::boolean, is_warmup),
           rest_pause_reps = coalesce(${patch.restPauseReps ?? null}::int, rest_pause_reps)
     WHERE id = ${setId}`;
}

/** Deletes a set and closes the gap in the numbering, so a set list never
 *  reads 1, 2, 4. */
export async function deleteSet(setId: string): Promise<void> {
  const rows = (await sql`
    DELETE FROM set_logs WHERE id = ${setId}
    RETURNING exercise_log_id, set_number`) as
    { exercise_log_id: string; set_number: number }[];
  const row = rows[0];
  if (!row) return;
  await sql`
    UPDATE set_logs SET set_number = set_number - 1
     WHERE exercise_log_id = ${row.exercise_log_id} AND set_number > ${row.set_number}`;
}

export async function saveSessionNotes(sessionId: string, notes: string): Promise<void> {
  await sql`UPDATE sessions SET notes = ${notes} WHERE id = ${sessionId}`;
}

export async function deleteSession(sessionId: string): Promise<void> {
  await sql`DELETE FROM sessions WHERE id = ${sessionId}`;
}

/**
 * Closes the workout: drops sets that were never ticked off, stamps the
 * duration from the real start time, and records any personal records the
 * session set. Returns the new records so the finish screen can show them.
 *
 * Duration comes from `started_at` rather than from a number the browser sends,
 * so a phone that slept through half the session still gets it right.
 */
export async function finishSession(sessionId: string): Promise<PersonalRecord[]> {
  await sql`DELETE FROM set_logs
             WHERE exercise_log_id IN (SELECT id FROM exercise_logs
                                        WHERE session_id = ${sessionId})
               AND NOT is_completed`;
  // Exercises left with nothing logged did not happen.
  await sql`
    DELETE FROM exercise_logs
     WHERE session_id = ${sessionId}
       AND NOT EXISTS (SELECT 1 FROM set_logs WHERE exercise_log_id = exercise_logs.id)`;

  const records = await recordPersonalRecords(sessionId);

  // A reopened workout adds the time since it was reopened to what it already
  // had, so a resume the next morning doesn't count the night in between.
  await sql`
    UPDATE sessions
       SET finished_at = now(),
           duration_seconds = CASE
             WHEN resumed_at IS NULL
               THEN greatest(0, extract(epoch FROM now() - started_at)::int)
             ELSE duration_seconds + greatest(0, extract(epoch FROM now() - resumed_at)::int)
           END,
           resumed_at = NULL
     WHERE id = ${sessionId} AND finished_at IS NULL`;

  return records;
}

/**
 * Reopens a finished workout from History so lifts or sets can be added. It
 * keeps its date, sets and duration; finishing again re-sweeps and re-scores
 * records. Returns false when another workout is open — there is only ever one.
 */
export async function resumeSession(sessionId: string): Promise<boolean> {
  const open = (await sql`
    SELECT id FROM sessions WHERE finished_at IS NULL`) as { id: string }[];
  if (open.length > 0) return open[0].id === sessionId;
  const rows = (await sql`
    UPDATE sessions SET finished_at = NULL, resumed_at = now()
     WHERE id = ${sessionId} AND finished_at IS NOT NULL
     RETURNING id`) as { id: string }[];
  return rows.length > 0;
}

/* ---------------------------------------------------------------- records */

/**
 * A personal record is a set whose estimated 1RM beats every set of that lift
 * logged before this session. Estimated rather than absolute weight, so a
 * heavier single and a lighter set of eight can both be records, which is how
 * lifters actually read them.
 *
 * Only the best set per exercise is stored, so a session where three sets all
 * beat the old mark leaves one record, not three.
 */
async function recordPersonalRecords(sessionId: string): Promise<PersonalRecord[]> {
  const session = await getSession(sessionId);
  if (!session) return [];

  // A resumed workout is finished twice; its first round of records goes so
  // the second doesn't leave two rows for one lift.
  await sql`DELETE FROM personal_records WHERE session_id = ${sessionId}`;

  const created: PersonalRecord[] = [];
  for (const log of session.exercises) {
    const working = log.sets.filter((s) => s.isCompleted && !s.isWarmup && s.reps > 0 && s.weight > 0);
    if (working.length === 0) continue;

    const best = working.reduce((a, b) =>
      estimated1RM(b.weight, b.reps) > estimated1RM(a.weight, a.reps) ? b : a);

    // Earlier sessions only. Comparing against this session's own rows would
    // make a record beat itself the second time finish is tapped.
    const prior = (await sql`
      SELECT weight, reps FROM personal_records
       WHERE lower(exercise_name) = lower(${log.name})
         AND (session_id IS DISTINCT FROM ${sessionId}::uuid)`) as
      { weight: number; reps: number }[];
    const priorBest = prior.reduce((max, r) => Math.max(max, estimated1RM(r.weight, r.reps)), 0);

    if (estimated1RM(best.weight, best.reps) <= priorBest) continue;

    const rows = (await sql`
      INSERT INTO personal_records (exercise_name, exercise_id, weight, reps, session_id)
      VALUES (${log.name}, ${log.exerciseId}::uuid, ${best.weight}, ${best.reps}, ${sessionId})
      RETURNING id, exercise_name, weight, reps, achieved_at::text AS achieved_at, session_id`) as {
      id: string; exercise_name: string; weight: number; reps: number;
      achieved_at: string; session_id: string | null;
    }[];
    const r = rows[0];
    created.push({
      id: r.id, exerciseName: r.exercise_name, weight: r.weight, reps: r.reps,
      achievedAt: r.achieved_at, sessionId: r.session_id,
    });
  }
  return created;
}

/** The current best per lift — one row each, most recent first. */
export async function getPersonalRecords(): Promise<PersonalRecord[]> {
  const rows = (await sql`
    SELECT DISTINCT ON (lower(exercise_name))
           id, exercise_name, weight, reps, achieved_at::text AS achieved_at, session_id
      FROM personal_records
     ORDER BY lower(exercise_name),
              (CASE WHEN reps <= 1 THEN weight ELSE weight * (1 + reps / 30.0) END) DESC,
              achieved_at DESC`) as {
    id: string; exercise_name: string; weight: number; reps: number;
    achieved_at: string; session_id: string | null;
  }[];
  return rows
    .map((r) => ({
      id: r.id, exerciseName: r.exercise_name, weight: r.weight, reps: r.reps,
      achievedAt: r.achieved_at, sessionId: r.session_id,
    }))
    .sort((a, b) => b.achievedAt.localeCompare(a.achievedAt));
}

/* ------------------------------------------------------------- bodyweight */

export async function getBodyweight(): Promise<BodyweightEntry[]> {
  const rows = (await sql`
    SELECT id, date::text AS date, weight FROM bodyweight_entries
     ORDER BY date DESC LIMIT 400`) as BodyweightEntry[];
  return rows;
}

/** One entry per day — logging twice replaces rather than stacks. */
export async function addBodyweight(weight: number, date: string): Promise<void> {
  await sql.transaction([
    sql`DELETE FROM bodyweight_entries WHERE date = ${date}`,
    sql`INSERT INTO bodyweight_entries (date, weight) VALUES (${date}, ${weight})`,
  ]);
}

export async function deleteBodyweight(id: string): Promise<void> {
  await sql`DELETE FROM bodyweight_entries WHERE id = ${id}`;
}

/* ------------------------------------------------------------------ stats */

/**
 * Aggregates run in SQL rather than by loading every set into Node, so the
 * stats page costs the same on session one and session five hundred.
 *
 * `effectiveRepsSQL` is interpolated into the query text, not passed as a
 * parameter — the neon driver has no fragment type, so a tagged template would
 * send it as a string value instead of as SQL. It is a module constant built
 * from a number, never from anything a request carries.
 */

export type WeeklyTotals = {
  weekStart: string;
  volume: number;
  workingSets: number;
  effectiveReps: number;
  ratedSets: number;
};

export async function getWeeklyTotals(weeks = 12): Promise<WeeklyTotals[]> {
  const rows = (await sql.query(
    `SELECT to_char(date_trunc('week', s.started_at), 'YYYY-MM-DD') AS week_start,
            coalesce(sum(sl.weight * sl.reps) FILTER (WHERE ${countedSetSQL}), 0) AS volume,
            count(*) FILTER (WHERE ${countedSetSQL}) AS working_sets,
            coalesce(sum(${effectiveRepsSQL}), 0) AS effective_reps,
            count(*) FILTER (WHERE ${countedSetSQL} AND sl.rir IS NOT NULL) AS rated_sets
       FROM sessions s
       JOIN exercise_logs el ON el.session_id = s.id
       JOIN set_logs sl ON sl.exercise_log_id = el.id
      WHERE s.finished_at IS NOT NULL
        AND s.started_at >= date_trunc('week', now()) - ($1::int - 1) * interval '1 week'
        AND sl.is_completed
      GROUP BY 1 ORDER BY 1`,
    [weeks],
  )) as {
    week_start: string; volume: string; working_sets: string;
    effective_reps: string; rated_sets: string;
  }[];
  return rows.map((r) => ({
    weekStart: r.week_start,
    volume: Number(r.volume),
    workingSets: Number(r.working_sets),
    effectiveReps: Number(r.effective_reps),
    ratedSets: Number(r.rated_sets),
  }));
}

export type WeeklyMuscleRow = {
  weekStart: string;
  muscleGroup: string;
  /** Credit as the lift's main muscle. Rows with false are "Also works ½"
   *  credit, which a total across muscles must leave out — every set is
   *  already in exactly one primary row. */
  isPrimary: boolean;
  effectiveReps: number;
  workingSets: number;
  ratedSets: number;
  /** weight × reps over counted sets, in whatever unit the sets were logged in. */
  volume: number;
};

/**
 * The last `weeks` week starts, oldest first — empty weeks included so a gap
 * shows as a gap — plus effective reps per muscle per week, split into main
 * and "Also works ½" credit. "All muscles" is the sum of the primary rows.
 * `seconds` is the time trained per week, for sets per minute; it reads
 * `sessions` alone, because joining the sets would add a duration once per set.
 * `allSets` is every ticked set per week, warm-ups and 5 RIR included: the time
 * spent on them is in `seconds`, so intensity counts them (Vladimir, Oct 2026).
 * It is for that one number — every other total stays on `countedSetSQL`.
 */
export async function getWeeklyMuscleTotals(
  weeks = 12,
): Promise<{
  weeks: string[]; rows: WeeklyMuscleRow[];
  seconds: Record<string, number>; allSets: Record<string, number>;
}> {
  const [weekRows, rows, timeRows, setRows] = await Promise.all([
    sql.query(
      `SELECT to_char(w, 'YYYY-MM-DD') AS week_start
         FROM generate_series(date_trunc('week', now()) - ($1::int - 1) * interval '1 week',
                              date_trunc('week', now()), interval '1 week') AS w
        ORDER BY w`,
      [weeks],
    ) as unknown as Promise<{ week_start: string }[]>,
    sql.query(
      `SELECT to_char(date_trunc('week', s.started_at), 'YYYY-MM-DD') AS week_start,
              mc.credit_muscle AS muscle_group,
              mc.credit = 1 AS is_primary,
              coalesce(sum(mc.credit * (${effectiveRepsSQL})), 0) AS effective_reps,
              coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL}), 0) AS working_sets,
              coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL} AND sl.rir IS NOT NULL), 0) AS rated_sets,
              coalesce(sum(mc.credit * sl.weight * sl.reps) FILTER (WHERE ${countedSetSQL}), 0) AS volume
         FROM sessions s
         JOIN exercise_logs el ON el.session_id = s.id
         JOIN set_logs sl ON sl.exercise_log_id = el.id
        CROSS JOIN LATERAL ${muscleCreditSQL} AS mc
        WHERE s.finished_at IS NOT NULL
          AND s.started_at >= date_trunc('week', now()) - ($1::int - 1) * interval '1 week'
          AND sl.is_completed
        GROUP BY 1, 2, 3`,
      [weeks],
    ) as unknown as Promise<{
      week_start: string; muscle_group: string; is_primary: boolean; effective_reps: string;
      working_sets: string; rated_sets: string; volume: string;
    }[]>,
    sql.query(
      `SELECT to_char(date_trunc('week', started_at), 'YYYY-MM-DD') AS week_start,
              sum(duration_seconds) AS seconds
         FROM sessions
        WHERE finished_at IS NOT NULL
          AND started_at >= date_trunc('week', now()) - ($1::int - 1) * interval '1 week'
        GROUP BY 1`,
      [weeks],
    ) as unknown as Promise<{ week_start: string; seconds: string }[]>,
    sql.query(
      `SELECT to_char(date_trunc('week', s.started_at), 'YYYY-MM-DD') AS week_start,
              count(sl.id) AS sets
         FROM sessions s
         JOIN exercise_logs el ON el.session_id = s.id
         JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
        WHERE s.finished_at IS NOT NULL
          AND s.started_at >= date_trunc('week', now()) - ($1::int - 1) * interval '1 week'
        GROUP BY 1`,
      [weeks],
    ) as unknown as Promise<{ week_start: string; sets: string }[]>,
  ]);
  return {
    weeks: weekRows.map((r) => r.week_start),
    seconds: Object.fromEntries(timeRows.map((r) => [r.week_start, Number(r.seconds)])),
    allSets: Object.fromEntries(setRows.map((r) => [r.week_start, Number(r.sets)])),
    rows: rows
      .map((r) => ({
        weekStart: r.week_start,
        muscleGroup: r.muscle_group,
        isPrimary: r.is_primary,
        effectiveReps: Number(r.effective_reps),
        workingSets: Number(r.working_sets),
        ratedSets: Number(r.rated_sets),
        volume: Number(r.volume),
      }))
      .filter((r) => r.workingSets > 0),
  };
}

export type MuscleTotals = {
  muscleGroup: string;
  workingSets: number;
  /** Working sets rated at or under HARD_SET_MAX_RIR — the paper's "hard set". */
  hardSets: number;
  effectiveReps: number;
  ratedSets: number;
  volume: number;
  /** Distinct finished sessions in which this muscle was trained, as the main
   *  muscle or as an "Also works ½" one. */
  sessions: number;
};

/** A window of the last N days, or "week": since Monday 00:00 in TRAINING_TZ
 *  (Postgres weeks start on Monday). The home screen uses "week" — Vladimir,
 *  Oct 2026: "every week starts on Monday". */
export type Window = number | "week";

/** $1 is the day count, or NULL for the training week; $tz is TRAINING_TZ. */
const sinceSQL = (tz: number) => `CASE WHEN $1::int IS NULL
         THEN date_trunc('week', now() AT TIME ZONE $${tz}) AT TIME ZONE $${tz}
         ELSE now() - ($1::int * interval '1 day') END`;

const windowParam = (w: Window) => (w === "week" ? null : w);

export async function getMuscleTotals(days: Window = 7): Promise<MuscleTotals[]> {
  const rows = (await sql.query(
    `SELECT mc.credit_muscle AS muscle_group,
            coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL}), 0) AS working_sets,
            coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL} AND sl.rir <= $2), 0) AS hard_sets,
            coalesce(sum(mc.credit * (${effectiveRepsSQL})), 0) AS effective_reps,
            coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL} AND sl.rir IS NOT NULL), 0) AS rated_sets,
            coalesce(sum(mc.credit * sl.weight * sl.reps) FILTER (WHERE ${countedSetSQL}), 0) AS volume,
            count(DISTINCT s.id) FILTER (WHERE ${countedSetSQL}) AS sessions
       FROM sessions s
       JOIN exercise_logs el ON el.session_id = s.id
       JOIN set_logs sl ON sl.exercise_log_id = el.id
      CROSS JOIN LATERAL ${muscleCreditSQL} AS mc
      WHERE s.finished_at IS NOT NULL
        AND s.started_at >= ${sinceSQL(3)}
        AND sl.is_completed
      GROUP BY 1 ORDER BY effective_reps DESC, working_sets DESC`,
    [windowParam(days), HARD_SET_MAX_RIR, TRAINING_TZ],
  )) as {
    muscle_group: string; working_sets: string; hard_sets: string; effective_reps: string;
    rated_sets: string; volume: string; sessions: string;
  }[];
  return rows.map((r) => ({
    muscleGroup: r.muscle_group,
    workingSets: Number(r.working_sets),
    hardSets: Number(r.hard_sets),
    effectiveReps: Number(r.effective_reps),
    ratedSets: Number(r.rated_sets),
    volume: Number(r.volume),
    sessions: Number(r.sessions),
  }));
}

/**
 * Per-muscle totals for last calendar week, Monday to Sunday in TRAINING_TZ —
 * the ⋯ panel's "Last week" tab on the gym screen. Vladimir asked for it in
 * October 2026 to see mid-workout what last week added up to for the muscles
 * he is training now. Same counting as getMuscleTotals, helpers at ½.
 * `weeksAgo = 0` is this week (Nov 2026, the "This week" tab), and
 * `liveSessionId` adds the unfinished workout so this week includes today.
 */
export async function getLastWeekMuscleTotals(
  weeksAgo: 0 | 1 = 1,
  liveSessionId: string | null = null,
): Promise<{ weekStart: string; rows: MuscleTotals[] }> {
  const rows = (await sql.query(
    `WITH wk AS (
       SELECT date_trunc('week', now() AT TIME ZONE $2) - $3::int * interval '1 week' AS start,
              date_trunc('week', now() AT TIME ZONE $2) - ($3::int - 1) * interval '1 week' AS stop
     )
     SELECT to_char((SELECT start FROM wk), 'YYYY-MM-DD') AS week_start,
            mc.credit_muscle AS muscle_group,
            coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL}), 0) AS working_sets,
            coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL} AND sl.rir <= $1), 0) AS hard_sets,
            coalesce(sum(mc.credit * (${effectiveRepsSQL})), 0) AS effective_reps,
            coalesce(sum(mc.credit) FILTER (WHERE ${countedSetSQL} AND sl.rir IS NOT NULL), 0) AS rated_sets,
            coalesce(sum(mc.credit * sl.weight * sl.reps) FILTER (WHERE ${countedSetSQL}), 0) AS volume,
            count(DISTINCT s.id) FILTER (WHERE ${countedSetSQL}) AS sessions
       FROM sessions s
       JOIN exercise_logs el ON el.session_id = s.id
       JOIN set_logs sl ON sl.exercise_log_id = el.id
      CROSS JOIN LATERAL ${muscleCreditSQL} AS mc
      WHERE (s.finished_at IS NOT NULL OR s.id = $4::uuid)
        AND (s.started_at AT TIME ZONE $2) >= (SELECT start FROM wk)
        AND (s.started_at AT TIME ZONE $2) < (SELECT stop FROM wk)
        AND sl.is_completed
      GROUP BY mc.credit_muscle`,
    [HARD_SET_MAX_RIR, TRAINING_TZ, weeksAgo, liveSessionId],
  )) as {
    week_start: string; muscle_group: string; working_sets: string; hard_sets: string;
    effective_reps: string; rated_sets: string; volume: string; sessions: string;
  }[];
  // The week's start is worked out in Node too, so an empty week still has a label.
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: TRAINING_TZ }));
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) - 7 * weeksAgo);
  const weekStart = rows[0]?.week_start
    ?? `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;
  return {
    weekStart,
    rows: rows
      .map((r) => ({
        muscleGroup: r.muscle_group,
        workingSets: Number(r.working_sets),
        hardSets: Number(r.hard_sets),
        effectiveReps: Number(r.effective_reps),
        ratedSets: Number(r.rated_sets),
        volume: Number(r.volume),
        sessions: Number(r.sessions),
      }))
      .filter((r) => r.workingSets > 0),
  };
}

export type ExerciseTotals = {
  name: string;
  workingSets: number;
  effectiveReps: number;
  ratedSets: number;
  best1RM: number;
};

export async function getExerciseTotals(days = 30): Promise<ExerciseTotals[]> {
  const rows = (await sql.query(
    `SELECT el.name,
            count(*) FILTER (WHERE ${countedSetSQL}) AS working_sets,
            coalesce(sum(${effectiveRepsSQL}), 0) AS effective_reps,
            count(*) FILTER (WHERE ${countedSetSQL} AND sl.rir IS NOT NULL) AS rated_sets,
            coalesce(max(CASE WHEN NOT ${countedSetSQL} THEN NULL
                              WHEN sl.reps <= 1 THEN sl.weight
                              ELSE sl.weight * (1 + sl.reps / 30.0) END), 0) AS best_1rm
       FROM sessions s
       JOIN exercise_logs el ON el.session_id = s.id
       JOIN set_logs sl ON sl.exercise_log_id = el.id
      WHERE s.finished_at IS NOT NULL
        AND s.started_at >= now() - ($1::int * interval '1 day')
        AND sl.is_completed
      GROUP BY 1 ORDER BY effective_reps DESC, working_sets DESC LIMIT 40`,
    [days],
  )) as {
    name: string; working_sets: string; effective_reps: string;
    rated_sets: string; best_1rm: string;
  }[];
  return rows.map((r) => ({
    name: r.name,
    workingSets: Number(r.working_sets),
    effectiveReps: Number(r.effective_reps),
    ratedSets: Number(r.rated_sets),
    best1RM: Number(r.best_1rm),
  }));
}

/** The calendar a "day trained" is counted in. Postgres runs in UTC, so an
 *  evening session in St. Louis would otherwise land on tomorrow's date. */
const TRAINING_TZ = "America/Chicago";

export type TrainingTime = { days: number | null; daysTrained: number; sessions: number; seconds: number };

/**
 * Days trained and time trained, for each window at once (null = all time).
 * Finished sessions only; time is each session's stored `duration_seconds`,
 * started to Finish. Two sessions on one date are one day trained.
 */
export async function getTrainingTime(windows: (number | null)[]): Promise<TrainingTime[]> {
  const rows = (await sql.query(
    `SELECT w.days,
            count(DISTINCT (s.started_at AT TIME ZONE $2)::date) AS days_trained,
            count(s.id) AS sessions,
            coalesce(sum(s.duration_seconds), 0) AS seconds
       FROM unnest($1::int[]) WITH ORDINALITY AS w(days, ord)
       LEFT JOIN sessions s
         ON s.finished_at IS NOT NULL
        AND (w.days IS NULL OR s.started_at >= now() - (w.days * interval '1 day'))
      GROUP BY w.days, w.ord
      ORDER BY w.ord`,
    [windows, TRAINING_TZ],
  )) as { days: number | null; days_trained: string; sessions: string; seconds: string }[];
  return rows.map((r) => ({
    days: r.days, daysTrained: Number(r.days_trained), sessions: Number(r.sessions),
    seconds: Number(r.seconds),
  }));
}

export type Headline = {
  sessions: number;
  volume: number;
  workingSets: number;
  effectiveReps: number;
  ratedSets: number;
};

/** Effective reps and volume for last calendar week, Monday to Sunday in
 *  TRAINING_TZ — the bottom-right half of the home tiles (Vladimir, Oct 2026).
 *  Counted like getHeadline. */
export async function getLastWeekHeadline(): Promise<{ effectiveReps: number; volume: number }> {
  const rows = (await sql.query(
    `SELECT coalesce(sum(${effectiveRepsSQL}), 0) AS effective_reps,
            coalesce(sum(sl.weight * sl.reps) FILTER (WHERE ${countedSetSQL}), 0) AS volume
       FROM sessions s
       JOIN exercise_logs el ON el.session_id = s.id
       JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
      WHERE s.finished_at IS NOT NULL
        AND (s.started_at AT TIME ZONE $1) >= date_trunc('week', now() AT TIME ZONE $1) - interval '1 week'
        AND (s.started_at AT TIME ZONE $1) < date_trunc('week', now() AT TIME ZONE $1)`,
    [TRAINING_TZ],
  )) as { effective_reps: string; volume: string }[];
  return {
    effectiveReps: Number(rows[0]?.effective_reps ?? 0),
    volume: Number(rows[0]?.volume ?? 0),
  };
}

export type WeekTime = { sessions: number; seconds: number };

/** Finished sessions and training time for this week and last, Monday to Sunday
 *  in TRAINING_TZ — the home screen's middle tile (Vladimir, Oct 2026). Reads
 *  `sessions` alone: joining the sets would add a duration once per set. */
export async function getWeekTime(): Promise<{ now: WeekTime; last: WeekTime }> {
  const rows = (await sql.query(
    `WITH wk AS (SELECT date_trunc('week', now() AT TIME ZONE $1) AS start),
          s AS (SELECT started_at AT TIME ZONE $1 AS local_start, duration_seconds
                  FROM sessions WHERE finished_at IS NOT NULL)
     SELECT count(*) FILTER (WHERE s.local_start >= wk.start) AS now_sessions,
            coalesce(sum(s.duration_seconds) FILTER (WHERE s.local_start >= wk.start), 0) AS now_seconds,
            count(*) FILTER (WHERE s.local_start < wk.start) AS last_sessions,
            coalesce(sum(s.duration_seconds) FILTER (WHERE s.local_start < wk.start), 0) AS last_seconds
       FROM s CROSS JOIN wk
      WHERE s.local_start >= wk.start - interval '1 week'`,
    [TRAINING_TZ],
  )) as { now_sessions: string; now_seconds: string; last_sessions: string; last_seconds: string }[];
  const r = rows[0];
  return {
    now: { sessions: Number(r?.now_sessions ?? 0), seconds: Number(r?.now_seconds ?? 0) },
    last: { sessions: Number(r?.last_sessions ?? 0), seconds: Number(r?.last_seconds ?? 0) },
  };
}

export async function getHeadline(days: Window): Promise<Headline> {
  const rows = (await sql.query(
    `SELECT count(DISTINCT s.id) AS sessions,
            coalesce(sum(sl.weight * sl.reps) FILTER (WHERE ${countedSetSQL}), 0) AS volume,
            count(sl.id) FILTER (WHERE ${countedSetSQL}) AS working_sets,
            coalesce(sum(${effectiveRepsSQL}), 0) AS effective_reps,
            count(sl.id) FILTER (WHERE ${countedSetSQL} AND sl.rir IS NOT NULL) AS rated_sets
       FROM sessions s
       LEFT JOIN exercise_logs el ON el.session_id = s.id
       LEFT JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
      WHERE s.finished_at IS NOT NULL
        AND s.started_at >= ${sinceSQL(2)}`,
    [windowParam(days), TRAINING_TZ],
  )) as {
    sessions: string; volume: string; working_sets: string;
    effective_reps: string; rated_sets: string;
  }[];
  const r = rows[0];
  return {
    sessions: Number(r?.sessions ?? 0),
    volume: Number(r?.volume ?? 0),
    workingSets: Number(r?.working_sets ?? 0),
    effectiveReps: Number(r?.effective_reps ?? 0),
    ratedSets: Number(r?.rated_sets ?? 0),
  };
}

/**
 * The previous session for each lift, with every set it contained — the "last
 * time" column on the gym screen.
 *
 * `DISTINCT ON` picks the most recent finished session that has a completed set
 * of that lift; the join back then collects **every** log of that name in that
 * session, so a freestyle day that added "Cable Row" twice reads as one list
 * rather than silently dropping half of it.
 */
export type LastSessionSet = {
  setNumber: number; weight: number; reps: number; rir: number | null; isWarmup: boolean;
  restPauseReps: number;
};
/** `notes` is that session's own note on the lift (`exercise_logs.notes`), the
 *  first non-empty one when the lift was logged twice that day. */
export type LastSession = { date: string; sets: LastSessionSet[]; notes: string };

export async function getLastSessionSets(names: string[]): Promise<Map<string, LastSession>> {
  if (names.length === 0) return new Map();
  const rows = (await sql`
    WITH latest AS (
      SELECT DISTINCT ON (lower(el.name))
             lower(el.name) AS key, s.id AS session_id, s.started_at
        FROM sessions s
        JOIN exercise_logs el ON el.session_id = s.id
        JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
       WHERE s.finished_at IS NOT NULL
         AND lower(el.name) = ANY(${names.map((n) => n.toLowerCase())}::text[])
       ORDER BY lower(el.name), s.started_at DESC
    )
    SELECT l.key, l.started_at::text AS date, sl.set_number, sl.weight, sl.reps,
           sl.rir, sl.is_warmup, sl.rest_pause_reps, el.notes
      FROM latest l
      JOIN exercise_logs el ON el.session_id = l.session_id AND lower(el.name) = l.key
      JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
     ORDER BY l.key, el.position, sl.set_number`) as {
    key: string; date: string; set_number: number; weight: number;
    reps: number; rir: number | null; is_warmup: boolean; rest_pause_reps: number;
    notes: string;
  }[];

  const out = new Map<string, LastSession>();
  for (const r of rows) {
    const entry = out.get(r.key) ?? { date: r.date, sets: [], notes: "" };
    if (!entry.notes && r.notes) entry.notes = r.notes;
    entry.sets.push({
      setNumber: entry.sets.length + 1,
      weight: r.weight, reps: r.reps, rir: r.rir, isWarmup: r.is_warmup,
      restPauseReps: r.rest_pause_reps,
    });
    out.set(r.key, entry);
  }
  return out;
}

/** One past workout that has a given lift — a row in the "compare with" list
 *  on the gym screen. `top` is the heaviest completed set that day. */
export type LiftSessionOption = {
  sessionId: string; date: string; dayName: string; sets: number;
  topWeight: number; topReps: number;
};

/** Every finished workout that logged this lift, newest first. */
export async function getLiftSessions(name: string): Promise<LiftSessionOption[]> {
  const rows = (await sql`
    SELECT s.id AS session_id, s.started_at::text AS date, s.day_name,
           count(sl.id)::int AS sets,
           (array_agg(sl.weight ORDER BY sl.weight DESC, sl.reps DESC))[1] AS top_weight,
           (array_agg(sl.reps ORDER BY sl.weight DESC, sl.reps DESC))[1] AS top_reps
      FROM sessions s
      JOIN exercise_logs el ON el.session_id = s.id
      JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
     WHERE s.finished_at IS NOT NULL AND lower(el.name) = ${name.toLowerCase()}
     GROUP BY s.id
     ORDER BY s.started_at DESC
     LIMIT 60`) as {
    session_id: string; date: string; day_name: string; sets: number;
    top_weight: number; top_reps: number;
  }[];
  return rows.map((r) => ({
    sessionId: r.session_id, date: r.date, dayName: r.day_name, sets: r.sets,
    topWeight: Number(r.top_weight), topReps: r.top_reps,
  }));
}

/** This lift's sets in one chosen past workout, shaped like `getLastSessionSets`
 *  so the gym screen's left column shows either without knowing which. */
export async function getLiftSetsInSession(
  name: string, sessionId: string,
): Promise<LastSession | undefined> {
  const rows = (await sql`
    SELECT s.started_at::text AS date, sl.weight, sl.reps, sl.rir, sl.is_warmup,
           sl.rest_pause_reps, el.notes
      FROM sessions s
      JOIN exercise_logs el ON el.session_id = s.id AND lower(el.name) = ${name.toLowerCase()}
      JOIN set_logs sl ON sl.exercise_log_id = el.id AND sl.is_completed
     WHERE s.id = ${sessionId} AND s.finished_at IS NOT NULL
     ORDER BY el.position, sl.set_number`) as {
    date: string; weight: number; reps: number; rir: number | null; is_warmup: boolean;
    rest_pause_reps: number; notes: string;
  }[];
  if (rows.length === 0) return undefined;
  const out: LastSession = { date: rows[0].date, sets: [], notes: "" };
  for (const r of rows) {
    if (!out.notes && r.notes) out.notes = r.notes;
    out.sets.push({
      setNumber: out.sets.length + 1,
      weight: r.weight, reps: r.reps, rir: r.rir, isWarmup: r.is_warmup,
      restPauseReps: r.rest_pause_reps,
    });
  }
  return out;
}

/**
 * Records a new set on a lift: it fills the first planned set that is still
 * empty, or is appended when the plan is used up.
 *
 * The slot is chosen here, at save time, not from what the screen showed when
 * the sheet opened. The screen only refreshes once the previous save has come
 * back from the server, so a second set logged quickly was sent the same
 * planned row and overwrote the first (found testing Effective Log, Oct 2026).
 * One UPDATE picks and fills the row, so two quick saves never share one.
 */
export async function logNewSet(
  logId: string,
  values: {
    weight: number; reps: number; rir: number | null; isWarmup: boolean; restPauseReps: number;
  },
): Promise<void> {
  const filled = (await sql`
    UPDATE set_logs
       SET weight = ${values.weight}, reps = ${values.reps}, rir = ${values.rir}::int,
           is_completed = true, is_warmup = ${values.isWarmup},
           rest_pause_reps = ${values.restPauseReps}
     WHERE id = (SELECT id FROM set_logs
                  WHERE exercise_log_id = ${logId} AND NOT is_completed
                  ORDER BY set_number LIMIT 1)
    RETURNING id`) as { id: string }[];
  if (filled.length === 0) await insertCompletedSet(logId, values);
}

/** Inserts an already-performed set. The gym screen adds sets through the set
 *  sheet, which knows the numbers before the row exists, so there is no empty
 *  row in between to patch. */
export async function insertCompletedSet(
  logId: string,
  values: {
    weight: number; reps: number; rir: number | null; isWarmup: boolean; restPauseReps: number;
  },
): Promise<void> {
  await sql`
    INSERT INTO set_logs
      (exercise_log_id, set_number, weight, reps, rir, is_completed, is_warmup, rest_pause_reps)
    SELECT ${logId}, coalesce(max(set_number), 0) + 1, ${values.weight}, ${values.reps},
           ${values.rir}::int, true, ${values.isWarmup}, ${values.restPauseReps}
      FROM set_logs WHERE exercise_log_id = ${logId}`;
}
