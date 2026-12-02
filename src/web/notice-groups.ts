/** One worker's notice, of a kind that several workers can raise at once. */
export interface WorkerNotice<D extends Record<string, string>> {
  /** The notice's type, provider, and cause: notices with the same key show as one. */
  key: string;
  worker: string;
  /** The details a box shows, which can be the same on every worker or differ between them. */
  details: D;
}

/** The notices of one key, with the details every worker shares split from those that differ. */
export interface NoticeGroup<D extends Record<string, string>> {
  key: string;
  workers: string[];
  /** Each detail that has the same value on every worker of the group. */
  shared: Partial<D>;
  /** Each worker's own values for the details that differ, or empty when none differ. */
  perWorker: { worker: string; details: Partial<D> }[];
}

/** Groups per-worker notices by key, in the order each key and worker first appears. */
export function groupWorkerNotices<D extends Record<string, string>>(
  notices: WorkerNotice<D>[],
): NoticeGroup<D>[] {
  const byKey = new Map<string, WorkerNotice<D>[]>();
  for (const notice of notices) {
    const group = byKey.get(notice.key);
    if (group === undefined) byKey.set(notice.key, [notice]);
    else group.push(notice);
  }
  return [...byKey].map(([key, members]) => {
    const [first] = members as [WorkerNotice<D>, ...WorkerNotice<D>[]];
    const shared: Partial<D> = {};
    const differing: (keyof D)[] = [];
    for (const name of Object.keys(first.details) as (keyof D)[]) {
      if (members.every((member) => member.details[name] === first.details[name])) {
        shared[name] = first.details[name];
      } else {
        differing.push(name);
      }
    }
    return {
      key,
      workers: members.map((member) => member.worker),
      shared,
      perWorker:
        differing.length === 0
          ? []
          : members.map((member) => ({
              worker: member.worker,
              details: Object.fromEntries(
                differing.map((name) => [name, member.details[name]]),
              ) as Partial<D>,
            })),
    };
  });
}

/** Names as one phrase: "a", "a and b", or "a, b, and c". */
export function nameList(names: string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1] ?? ""}`;
}
