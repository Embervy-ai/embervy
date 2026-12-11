import type { AppliedSettings, SendOptions, SendResult } from "./claude-pipe";
import type { AppImageRef } from "./app-images";
import type { ModelInfo } from "./head-models";

/**
 * The seam between Brain and a head that runs as a long-lived subprocess.
 * It describes only the operations Brain currently uses, not the subprocess protocol.
 */
export interface HeadPipe {
  start(): Promise<void>;
  stop(timeoutMs?: number): Promise<void>;
  /** A pipe without image support ignores `appImages`. */
  send(userBlock: string, options?: SendOptions & { appImages?: readonly AppImageRef[] }): Promise<SendResult>;
  steer(text: string, uuid?: string, appImages?: readonly AppImageRef[]): boolean;
  canSteer(): boolean;
  steeringTurnNumber(): number;
  isAlive(): boolean;
  isBusy(): boolean;
  hasOpenTurn(): boolean;
  currentTurnIsSend(): boolean;
  currentTurnNumber(): number;
  brainVisibleTokens(): number;
  appliedSettings(): Promise<AppliedSettings>;
  effortLevels?(): string[];
  catalogModels?(): ModelInfo[];
  setEffort(level: string | null): Promise<AppliedSettings>;
  setModel(model: string): Promise<AppliedSettings>;
  flushUsage(): void;
}
