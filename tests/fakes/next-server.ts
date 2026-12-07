// next/server with after() recording its task instead of running it: the real
// one throws outside a Next request scope.
export * from 'next/server';

export const afterTasks: (() => unknown)[] = [];

export function after(task: () => unknown): void {
  afterTasks.push(task);
}
