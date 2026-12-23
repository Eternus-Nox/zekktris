/** Once per run, in the process that starts the workers. */
import { dropLeftovers, makeTemplate } from './databases';

export default async function (): Promise<() => Promise<void>> {
  await dropLeftovers((run) => !isRunning(run));
  await makeTemplate();
  return () => dropLeftovers((run) => run === process.pid);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
