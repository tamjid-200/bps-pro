// Server-only: reads the Microsoft Planner tasks ASSIGNED TO one signed-in BPS Pro user,
// using that user's own Microsoft 365 connection (see microsoft-tokens.ts).
// Each person only sees the tasks that are assigned to them in Planner.
import { userMicrosoftToken } from './microsoft-tokens';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const CACHE_MS = 10 * 60 * 1000; // reuse results for 10 minutes

export type PlannerTask = {
  id: string;
  title: string;
  dueDateTime: string | null;
  percentComplete: number;
  planTitle: string;
  planId: string;
};

export type PlannerResult =
  | { connected: true; tasks: PlannerTask[] }
  | { connected: false; reason: 'not_connected' | 'reconnect' };

// Results per BPS Pro user, so one person never gets another person's tasks
const cache = new Map<string, { at: number; tasks: PlannerTask[] }>();

// Forget one person's saved task list, so a task that was just added shows up straight away
export function clearPlannerCache(userId: string) {
  cache.delete(userId);
}

// Reads every item from a Graph list, following the paging links
async function graphGetAll(url: string, token: string): Promise<any[]> {
  const out: any[] = [];
  let next: string | null = url;
  let pages = 0;
  while (next && pages < 20) {
    const res: Response = await fetch(next, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Graph request failed (${res.status})`);
    const json = await res.json();
    out.push(...(json.value ?? []));
    next = json['@odata.nextLink'] ?? null;
    pages++;
  }
  return out;
}

// Plan names, so each task can show which plan (block) it belongs to.
// Plans the user can see are read in one call; any others are read one by one.
async function planTitles(planIds: string[], token: string): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const plans = await graphGetAll(`${GRAPH}/me/planner/plans?$select=id,title`, token).catch(() => []);
  plans.forEach((p) => titles.set(p.id, p.title ?? ''));

  const missing = planIds.filter((id) => !titles.has(id));
  const found = await Promise.all(
    missing.map(async (id) => {
      try {
        const res = await fetch(`${GRAPH}/planner/plans/${id}?$select=id,title`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return [id, ''] as const;
        const json = await res.json();
        return [id, json.title ?? ''] as const;
      } catch {
        return [id, ''] as const;
      }
    })
  );
  found.forEach(([id, title]) => titles.set(id, title));
  return titles;
}

export async function getPlannerTasksForUser(userId: string, force = false): Promise<PlannerResult> {
  const hit = cache.get(userId);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return { connected: true, tasks: hit.tasks };

  const auth = await userMicrosoftToken(userId);
  if (!auth.connected) return { connected: false, reason: auth.reason };

  // Tasks assigned to this person, across all plans
  const raw = await graphGetAll(`${GRAPH}/me/planner/tasks`, auth.token);
  const planIds = Array.from(new Set(raw.map((t) => t.planId as string).filter(Boolean)));
  const titles = await planTitles(planIds, auth.token);

  const tasks: PlannerTask[] = raw.map((t) => ({
    id: t.id,
    title: t.title ?? '',
    dueDateTime: t.dueDateTime ?? null,
    percentComplete: t.percentComplete ?? 0,
    planId: t.planId ?? '',
    planTitle: titles.get(t.planId) ?? '',
  }));

  cache.set(userId, { at: Date.now(), tasks });
  return { connected: true, tasks };
}

// ---------- due-date reminders written to Planner ----------
// BPS Pro keeps the record (document, dates). Planner only carries a task that reminds the
// assigned person, in the plan whose name is exactly the block's name.

type GraphReply = { ok: boolean; status: number; json: any };

async function graphCall(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  token: string,
  body?: unknown,
  etag?: string
): Promise<GraphReply> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (etag) headers['If-Match'] = etag;
  if (method === 'PATCH') headers['Prefer'] = 'return=representation';
  const res = await fetch(`${GRAPH}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

function graphError(action: string, r: GraphReply): Error {
  if (r.status === 403) {
    return new Error(`${action}: Microsoft refused. You need to be a member of this plan in Planner.`);
  }
  const detail = r.json?.error?.message ? ` ${r.json.error.message}` : '';
  return new Error(`${action} failed (${r.status}).${detail}`);
}

// The plan whose name is exactly one of the given names (capitals and outer spaces ignored)
export async function findPlanByExactName(
  names: string[],
  token: string
): Promise<{ id: string; title: string } | null> {
  const wanted = names.map((n) => n.trim().toLowerCase()).filter(Boolean);
  if (wanted.length === 0) return null;
  const plans = await graphGetAll(`${GRAPH}/me/planner/plans?$select=id,title`, token);
  const hit = plans.find((p) => wanted.includes(String(p.title ?? '').trim().toLowerCase()));
  return hit ? { id: hit.id, title: hit.title ?? '' } : null;
}

// The first bucket of a plan, so a new task appears on the board. Null if the plan has none.
async function firstBucketId(planId: string, token: string): Promise<string | null> {
  const r = await graphCall('GET', `/planner/plans/${planId}/buckets?$select=id,orderHint`, token);
  if (!r.ok) return null;
  const buckets: any[] = r.json.value ?? [];
  if (buckets.length === 0) return null;
  buckets.sort((a, b) => String(a.orderHint ?? '').localeCompare(String(b.orderHint ?? '')));
  return buckets[0].id ?? null;
}

const assignment = { '@odata.type': '#microsoft.graph.plannerAssignment', orderHint: ' !' };
const dueAt = (date: string) => `${date}T12:00:00Z`; // midday, so the day never shifts by time zone

export type ReminderTask = {
  id: string;
  planId: string;
  done: boolean;
  completedAt: string | null;
  dueDate: string | null;
  etag: string;
  assignedTo: string[];
};

function toReminder(t: any): ReminderTask {
  return {
    id: t.id,
    planId: t.planId ?? '',
    done: t.percentComplete === 100,
    completedAt: t.completedDateTime ?? null,
    dueDate: t.dueDateTime ? String(t.dueDateTime).slice(0, 10) : null,
    etag: t['@odata.etag'] ?? '',
    assignedTo: Object.keys(t.assignments ?? {}),
  };
}

// 'missing' = deleted in Planner; 'hidden' = this person may not see it
export async function readReminderTask(
  taskId: string,
  token: string
): Promise<ReminderTask | 'missing' | 'hidden'> {
  const r = await graphCall('GET', `/planner/tasks/${encodeURIComponent(taskId)}`, token);
  if (r.status === 404) return 'missing';
  if (r.status === 403) return 'hidden';
  if (!r.ok) throw graphError('Reading the Planner task', r);
  return toReminder(r.json);
}

export async function createReminderTask(
  input: { planId: string; title: string; dueDate: string; assigneeMsId: string },
  token: string
): Promise<ReminderTask> {
  const bucketId = await firstBucketId(input.planId, token);
  const body: Record<string, unknown> = {
    planId: input.planId,
    title: input.title,
    dueDateTime: dueAt(input.dueDate),
    assignments: { [input.assigneeMsId]: assignment },
  };
  if (bucketId) body.bucketId = bucketId;
  const r = await graphCall('POST', '/planner/tasks', token, body);
  if (!r.ok) throw graphError('Adding the Planner task', r);
  return toReminder(r.json);
}

// Changes the title, due date and assigned person of a task the app added earlier
export async function updateReminderTask(
  task: ReminderTask,
  input: { title: string; dueDate: string; assigneeMsId: string },
  token: string
): Promise<ReminderTask> {
  const assignments: Record<string, unknown> = {};
  task.assignedTo.forEach((id) => {
    if (id !== input.assigneeMsId) assignments[id] = null; // unassign the previous person
  });
  if (!task.assignedTo.includes(input.assigneeMsId)) assignments[input.assigneeMsId] = assignment;

  const body: Record<string, unknown> = { title: input.title, dueDateTime: dueAt(input.dueDate) };
  if (Object.keys(assignments).length > 0) body.assignments = assignments;

  const r = await graphCall('PATCH', `/planner/tasks/${encodeURIComponent(task.id)}`, token, body, task.etag);
  if (!r.ok) throw graphError('Updating the Planner task', r);
  return r.json?.id ? toReminder(r.json) : { ...task, dueDate: input.dueDate, assignedTo: [input.assigneeMsId] };
}

export async function deleteReminderTask(task: ReminderTask, token: string): Promise<void> {
  const r = await graphCall('DELETE', `/planner/tasks/${encodeURIComponent(task.id)}`, token, undefined, task.etag);
  if (!r.ok && r.status !== 404) throw graphError('Removing the Planner task', r);
}
