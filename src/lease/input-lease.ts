import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  FileLease,
  type FileLeaseDependencies,
  type FileLeaseOwner,
} from "./file-lease";

export const INPUT_LEASE_HEARTBEAT_MS = 5_000;

export interface InputLeaseManagedTimers {
  setInterval(
    callback: () => void | Promise<void>,
    intervalMs: number,
  ): unknown;
  clearTimer(timer: unknown): void;
}

export interface InputLeaseControllerOptions {
  readonly stateDir: string;
  readonly timers: InputLeaseManagedTimers;
  readonly now?: () => number;
  readonly owner?: () => FileLeaseOwner;
  readonly leaseDependencies?: FileLeaseDependencies;
}

interface ActiveInputLease {
  readonly sessionId: string;
  readonly lease: FileLease;
}

export class InputLeaseController {
  readonly #stateDir: string;
  readonly #timers: InputLeaseManagedTimers;
  readonly #now: () => number;
  readonly #owner: () => FileLeaseOwner;
  readonly #leaseDependencies: FileLeaseDependencies;
  #active: ActiveInputLease | undefined;
  #currentSessionId: string | undefined;
  #heartbeatTimer: unknown;
  #operation: Promise<void> = Promise.resolve();

  constructor(options: InputLeaseControllerOptions) {
    this.#stateDir = resolve(options.stateDir);
    this.#timers = options.timers;
    this.#now = options.now ?? Date.now;
    this.#owner =
      options.owner ??
      (() => {
        const now = this.#now();
        return {
          pid: process.pid,
          hostname: hostname(),
          processStart: now - process.uptime() * 1_000,
          heartbeatAt: now,
        };
      });
    this.#leaseDependencies = options.leaseDependencies ?? {};
  }

  getLeasePath(sessionId: string): string {
    if (sessionId.length === 0) throw new Error("Session ID is required for input lease");
    return join(this.#stateDir, "locks", `session-${encodeURIComponent(sessionId)}.lock`);
  }

  start(sessionId: string): Promise<void> {
    return this.#run(async () => {
      if (this.#active?.sessionId !== sessionId) await this.#releaseActive();
      this.#currentSessionId = sessionId;
      if (!this.#active) await this.#acquire(sessionId);
    });
  }

  switch(previousId: string, nextId: string): Promise<void> {
    return this.#run(async () => {
      if (this.#active?.sessionId === previousId) await this.#releaseActive();
      this.#currentSessionId = nextId;
    });
  }

  beforeInput(sessionId: string): Promise<{ handled?: boolean }> {
    return this.#run(async () => {
      if (this.#active?.sessionId === sessionId) return {};
      if (
        this.#active !== undefined ||
        (this.#currentSessionId !== undefined && this.#currentSessionId !== sessionId)
      ) {
        return { handled: true };
      }

      this.#currentSessionId = sessionId;
      return (await this.#acquire(sessionId)) ? {} : { handled: true };
    });
  }

  shutdown(): Promise<void> {
    return this.#run(async () => {
      this.#currentSessionId = undefined;
      await this.#releaseActive();
    });
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operation.then(operation, operation);
    this.#operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #acquire(sessionId: string): Promise<boolean> {
    const result = await FileLease.acquire(
      this.getLeasePath(sessionId),
      this.#owner(),
      this.#leaseDependencies,
    );
    if (!result.acquired) return false;

    this.#active = { sessionId, lease: result.lease };
    this.#heartbeatTimer = this.#timers.setInterval(
      () => this.#heartbeat(result.lease),
      INPUT_LEASE_HEARTBEAT_MS,
    );
    return true;
  }

  async #heartbeat(lease: FileLease): Promise<void> {
    await this.#run(async () => {
      if (this.#active?.lease !== lease) return;
      if (await lease.heartbeat(this.#now())) return;
      this.#stopHeartbeat();
      this.#active = undefined;
    });
  }

  async #releaseActive(): Promise<void> {
    this.#stopHeartbeat();
    const active = this.#active;
    this.#active = undefined;
    await active?.lease.release();
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer === undefined) return;
    this.#timers.clearTimer(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
  }
}
