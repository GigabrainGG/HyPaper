const tails = new Map<string, Promise<unknown>>();

/**
 * Run `task` alone for this user. Fills, cancels, funding and liquidations all
 * read a position and then write it back, so two at once would both act on the
 * old position and pay its profit twice.
 *
 * In-process only: run a single HyPaper instance per Redis database.
 * Not re-entrant: do not call it from inside a locked task for the same user.
 */
export async function withUserLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(userId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  tails.set(userId, tail);
  try {
    return await run;
  } finally {
    if (tails.get(userId) === tail) tails.delete(userId);
  }
}
