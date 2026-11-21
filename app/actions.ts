"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import * as db from "@/lib/db";
import { MAX_RIR } from "@/lib/effective-reps";
import { type Settings, type WeightUnit, secondaryOptions } from "@/lib/types";

/* Every action below is reachable by anything that can reach the app, so each
   one re-derives what it is allowed to touch rather than trusting its arguments.
   There is only one person behind the passcode, so "allowed" here means well-
   formed and in range, not who-owns-what. */

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/* --------------------------------------------------------------- sessions */

export async function startWorkout(dayId: string | null) {
  const id = await db.startSession(dayId || null);
  revalidatePath("/");
  redirect(`/log/${id}`);
}

export async function finishWorkout(sessionId: string) {
  await db.finishSession(sessionId);
  revalidatePath("/");
  revalidatePath("/history");
  revalidatePath("/stats");
  redirect(`/history/${sessionId}`);
}

export async function resumeWorkout(sessionId: string) {
  const ok = await db.resumeSession(sessionId);
  revalidatePath("/");
  revalidatePath("/history");
  revalidatePath("/stats");
  redirect(ok ? `/log/${sessionId}` : `/history/${sessionId}`);
}

export async function discardWorkout(sessionId: string) {
  await db.deleteSession(sessionId);
  revalidatePath("/");
  redirect("/");
}

export async function removeSession(sessionId: string) {
  await db.deleteSession(sessionId);
  revalidatePath("/");
  revalidatePath("/history");
  revalidatePath("/stats");
  redirect("/history");
}

/** Same delete, from the History list itself — the row just goes, so no redirect.
 *  `/` matters here: the home card orders programs by their last session. */
export async function removeSessionFromList(sessionId: string) {
  await db.deleteSession(sessionId);
  revalidatePath("/");
  revalidatePath("/history");
  revalidatePath("/stats");
}

export async function addExercise(
  sessionId: string, exerciseId: string | null, name: string, muscleGroup: string,
  keepInDay = false,
) {
  const trimmed = name.trim();
  if (!trimmed) return;
  await db.addExerciseToSession(sessionId, exerciseId || null, trimmed, muscleGroup || "Other");
  if (keepInDay) {
    await db.planExerciseOnSessionDay(sessionId, exerciseId || null, trimmed, muscleGroup || "Other");
    revalidatePath("/programs", "layout");
    revalidatePath("/");
    revalidatePath("/start");
  }
  revalidatePath(`/log/${sessionId}`, "layout");
}

/** The ½ sheet on the gym screen. Carries to the library, programs and history. */
export async function setLiftSecondary(sessionId: string, logId: string, muscle: string | null) {
  const list = muscle && secondaryOptions("").includes(muscle) ? [muscle] : [];
  await db.setSecondaryForLog(logId, list);
  revalidatePath("/", "layout");
}

export async function dropExercise(sessionId: string, logId: string) {
  await db.removeExerciseLog(logId);
  revalidatePath(`/log/${sessionId}`, "layout");
}

/** The Done button on a lift: marks it finished (or not) for this session. */
export async function markExerciseDone(sessionId: string, logId: string, done: boolean) {
  await db.setExerciseLogDone(logId, done);
  revalidatePath(`/log/${sessionId}`, "layout");
}

export async function noteExercise(sessionId: string, logId: string, notes: string) {
  await db.saveExerciseLogNotes(logId, notes.slice(0, 2000));
  revalidatePath(`/log/${sessionId}`, "layout");
}

/**
 * The standing note on a lift, saved from the gym screen.
 *
 * This is the library's `exercises.notes` — the same field the exercise base
 * edits — so it shows every time the lift comes round, unchanged, until it is
 * edited again. `noteExercise` above is the other note: one session's, kept
 * with that session's history.
 */
export async function noteLibraryExercise(
  sessionId: string, exerciseId: string, notes: string,
) {
  if (!exerciseId) return;
  await db.saveExerciseNote(exerciseId, notes.slice(0, 2000));
  revalidatePath(`/log/${sessionId}`, "layout");
  // Same field, other screen: the exercise base would otherwise serve a stale
  // note until something else invalidated it.
  revalidatePath("/exercises");
}

export async function noteSession(sessionId: string, notes: string) {
  await db.saveSessionNotes(sessionId, notes.slice(0, 4000));
  revalidatePath(`/log/${sessionId}`, "layout");
}

/* ------------------------------------------------------------------- sets */

/**
 * Records one performed set from the set sheet — the only way sets are entered
 * on the gym screen now.
 *
 * `setId` is an already-logged set being corrected. A new set (null) fills the
 * first planned row of a program day that has not been done yet, chosen by the
 * database at save time (db.logNewSet), or is appended. Either way the
 * weight, reps, rating and the completed flag go up in one write, so nothing
 * can land half-saved.
 */
export async function logSet(
  sessionId: string,
  logId: string,
  setId: string | null,
  values: {
    weight: number; reps: number; rir: number | null; isWarmup: boolean; restPauseReps: number;
  },
) {
  const clean = {
    weight: clampNumber(values.weight, 0, 999, 0),
    reps: Math.round(clampNumber(values.reps, 0, 500, 0)),
    rir: values.rir === null || values.rir === undefined
      ? null
      : Math.round(clampNumber(values.rir, 0, MAX_RIR, 0)),
    isWarmup: Boolean(values.isWarmup),
    // Always a number, 0 for a straight set — so editing a rest-pause set back
    // to a straight one writes the 0 instead of leaving the old mini-sets.
    restPauseReps: Math.round(clampNumber(values.restPauseReps, 0, 500, 0)),
  };

  // `setId` is an existing, already-logged set being corrected. A new set picks
  // its own planned slot in the database — see db.logNewSet.
  if (setId) await db.updateSet(setId, { ...clean, isCompleted: true });
  else await db.logNewSet(logId, clean);

  revalidatePath(`/log/${sessionId}`, "layout");
}

export async function removeSet(sessionId: string, setId: string) {
  await db.deleteSet(setId);
  revalidatePath(`/log/${sessionId}`, "layout");
}

/* --------------------------------------------------------------- programs */

/* The program editor works a day at a time, so each of these touches one thing
   and leaves the rest of the program alone. */

export async function createProgramAction(name: string, description: string) {
  const id = await db.createProgram(name.trim() || "Untitled program", description.trim());
  revalidatePath("/programs");
  revalidatePath("/");
  redirect(`/programs/${id}`);
}

export async function saveProgramMeta(id: string, name: string, description: string) {
  await db.updateProgramMeta(id, name.trim() || "Untitled program", description.trim());
  revalidatePath("/programs");
  revalidatePath(`/programs/${id}`);
  revalidatePath("/");
}

export async function addDay(programId: string, name: string) {
  const dayId = await db.addProgramDay(programId, name.trim() || "Day");
  revalidatePath(`/programs/${programId}`);
  revalidatePath("/");
  redirect(`/programs/${programId}/days/${dayId}`);
}

export async function removeDay(programId: string, dayId: string) {
  await db.deleteProgramDay(dayId);
  revalidatePath(`/programs/${programId}`);
  revalidatePath("/");
  redirect(`/programs/${programId}`);
}

/** Copy a day from the program list. No redirect: the copy appears in place. */
export async function copyDay(programId: string, dayId: string) {
  await db.copyProgramDay(dayId);
  revalidatePath(`/programs/${programId}`);
  revalidatePath("/");
  revalidatePath("/start");
}

/** `removeDay` without the redirect, for the swipe on the program list. */
export async function removeDayFromList(programId: string, dayId: string) {
  await db.deleteProgramDay(dayId);
  revalidatePath(`/programs/${programId}`);
  revalidatePath("/");
  revalidatePath("/start");
}

export async function reorderDays(programId: string, dayIds: string[]) {
  await db.reorderProgramDays(programId, dayIds);
  revalidatePath(`/programs/${programId}`);
  revalidatePath("/");
}

export async function saveDay(
  programId: string,
  dayId: string,
  name: string,
  exercises: db.PlannedInput[],
) {
  const clean = exercises
    .filter((e) => e.name.trim() !== "")
    .map((e) => ({
      exerciseId: e.exerciseId || null,
      name: e.name.trim(),
      muscleGroup: e.muscleGroup || "Other",
      secondaryMuscles: cleanSecondaries(e.secondaryMuscles ?? [], e.muscleGroup || "Other"),
      plannedSets: Math.round(clampNumber(e.plannedSets, 1, 20, 3)),
      plannedReps: Math.round(clampNumber(e.plannedReps, 1, 100, 10)),
    }));

  await db.saveProgramDay(dayId, name.trim() || "Day", clean);
  revalidatePath(`/programs/${programId}`);
  revalidatePath(`/programs/${programId}/days/${dayId}`);
  revalidatePath("/");
  revalidatePath("/start");
}

export async function removeProgram(id: string) {
  await db.deleteProgram(id);
  revalidatePath("/programs");
  revalidatePath("/");
  redirect("/programs");
}

/** `removeProgram` without the redirect, for the Programs list. Presets refused. */
export async function removeProgramFromList(id: string) {
  await db.deleteOwnProgram(id);
  revalidatePath("/programs");
  revalidatePath("/");
}

export async function hideProgram(id: string, hidden: boolean) {
  await db.setProgramHidden(id, hidden);
  revalidatePath("/programs");
}

export async function reorderProgramList(ids: string[]) {
  await db.reorderPrograms(ids);
  revalidatePath("/programs");
}

export async function togglePin(id: string, pinned: boolean) {
  if (pinned) await db.unpinProgram(id);
  else await db.pinProgram(id);
  revalidatePath("/programs");
  revalidatePath("/");
}

export async function copyProgram(id: string) {
  const newId = await db.duplicateProgram(id);
  revalidatePath("/programs");
  if (newId) redirect(`/programs/${newId}`);
}

/* -------------------------------------------------------------- exercises */

/** "Also works ½" muscles as stored: known groups only, never the lift's own
 *  main muscle, and at most one (Vladimir, Oct 2026). The column stays an
 *  array so the counting matches Effective Log. */
function cleanSecondaries(list: string[], primary: string): string[] {
  return [...new Set(list)].filter((m) => secondaryOptions(primary).includes(m)).slice(0, 1);
}

export async function createExercise(
  name: string, muscleGroup: string, isCompound: boolean, secondaryMuscles: string[] = [],
) {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false as const, error: "Give it a name." };
  const primary = muscleGroup || "Other";
  const id = await db.addExercise(
    trimmed, primary, isCompound, "", cleanSecondaries(secondaryMuscles, primary));
  revalidatePath("/exercises");
  if (!id) return { ok: false as const, error: `"${trimmed}" is already in the library.` };
  return { ok: true as const, id };
}

export async function editExercise(
  id: string, name: string, muscleGroup: string, isCompound: boolean, notes: string,
  secondaryMuscles: string[] = [],
) {
  await db.updateExercise(id, name, muscleGroup, isCompound, notes.slice(0, 2000),
    cleanSecondaries(secondaryMuscles, muscleGroup));
  // A muscle change reaches program days and history too, so refresh them all.
  revalidatePath("/", "layout");
}

export async function removeExercise(id: string) {
  await db.deleteExercise(id);
  revalidatePath("/exercises");
}

/* ------------------------------------------------- settings and bodyweight */

export async function saveSettings(settings: Settings) {
  await db.updateSettings({
    weightUnit: (["kg", "lb"].includes(settings.weightUnit)
      ? settings.weightUnit : "kg") as WeightUnit,
    defaultRestSeconds: Math.round(clampNumber(settings.defaultRestSeconds, 10, 600, 90)),
    trackRir: Boolean(settings.trackRir),
  });
  revalidatePath("/settings");
  revalidatePath("/log");
}

export async function logBodyweight(weight: number, date: string) {
  const clean = clampNumber(weight, 1, 600, 0);
  if (clean <= 0) return;
  // A date the browser made up is still a date the browser made up.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10);
  await db.addBodyweight(clean, day);
  revalidatePath("/stats");
}

export async function removeBodyweight(id: string) {
  await db.deleteBodyweight(id);
  revalidatePath("/stats");
}
