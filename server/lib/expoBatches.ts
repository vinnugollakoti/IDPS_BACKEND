// Each role family ships its own Expo project. The API rejects mixed projects
// and batches of more than 100 recipients.
export function expoBatches<T extends { user: { role: string } }>(targets: T[]) {
  const projects = new Map<string, T[]>();
  for (const target of targets) {
    const role = target.user.role;
    const project = role === "PARENT" || role === "DRIVER" ? role : "STAFF";
    const group = projects.get(project) ?? [];
    group.push(target);
    projects.set(project, group);
  }
  const batches: T[][] = [];
  for (const group of projects.values()) {
    for (let start = 0; start < group.length; start += 100) batches.push(group.slice(start, start + 100));
  }
  return batches;
}
