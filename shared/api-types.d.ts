// Types shared by the server and the web app. Declarations only: both sides import them
// with `import type`, so nothing is emitted and nothing is resolved at runtime.

export type TrackStatus = 'queued' | 'running' | 'done' | 'error';

export type TrackStage = 'queued' | 'rendering' | 'semantic' | 'denoise' | 'done' | 'error';

export interface Track {
  id: string;
  groupId: string;
  takeIndex: number;
  title: string;
  prompt: string;
  lyrics: string;
  duration: number;
  seed: number | null;
  format: string;
  status: TrackStatus;
  /** 0..1 — real when the upstream streams progress, else estimated from elapsed time */
  progress: number;
  /** 'rendering' is estimated from elapsed time; 'semantic' and 'denoise' come from upstream progress */
  stage: TrackStage;
  /** estimated seconds remaining */
  eta: number | null;
  /** seconds since the render started */
  elapsed?: number | null;
  /** opt-in: use the upstream's optional streaming extension when it advertises one */
  stream: boolean;
  /** seconds of audio already on disk while streaming; null when the server can't stream */
  renderedSeconds: number | null;
  error: string | null;
  file: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface GenerateRequest {
  title: string;
  prompt: string;
  lyrics: string;
  duration: number;
  seed: number | null;
  format: string;
  takes: number;
  stream: boolean;
}

export interface Template {
  id: string;
  name: string;
  prompt: string;
  lyrics: string;
  duration: number;
  format: string;
  createdAt: string;
}
