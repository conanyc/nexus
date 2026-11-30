/**
 * CLI job queue: long-running operations such as installs run as background jobs, with progress pushed via SSE.
 * Extracted into a separate module shared by the container and Windows-local installers.
 */
import { emit } from '../core/events.ts';

export interface JobStep {
  label: string;
  status: 'pending' | 'running' | 'success' | 'error' | 'skipped';
  detail?: string;
}

export interface Job {
  id: string;
  kind: 'install' | 'configure' | 'uninstall' | 'probe';
  title: string;
  containerId: string;
  tool: string;
  status: 'running' | 'success' | 'error';
  steps: JobStep[];
  output: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

const jobs = new Map<string, Job>();

export function emitJob(job: Job): void {
  emit('job', job);
}

export function addJob(job: Job): void {
  jobs.set(job.id, job);
  if (jobs.size > 60) {
    const oldest = [...jobs.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
    jobs.delete(oldest.id);
  }
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function listJobs(): Job[] {
  return [...jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 30);
}
