/**
 * Whether `promise` settles within `ms`. The timer is cleared as soon as it
 * does, so the limit can be long enough for a slow runner at no cost to a fast one.
 */
export async function settlesWithin(promise: Promise<unknown>, ms = 20_000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
