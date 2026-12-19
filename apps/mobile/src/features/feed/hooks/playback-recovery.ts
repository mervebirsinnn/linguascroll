export const STALL_TIMEOUT_MS = 8_000;
export const MAX_RECOVERY_ATTEMPTS = 3;
export const REPLACE_TIMEOUT_MS = 12_000;

export function isPlaybackUrlExpired(url: string, now = Date.now()): boolean {
  const expiry = new URL(url).searchParams.get("exp");
  return expiry !== null && /^\d+$/.test(expiry) && Number(expiry) * 1000 <= now;
}

interface RecoveryPlayer {
  currentTime: number;
  status: string;
  replaceAsync(source: string): Promise<void>;
  play(): void;
  pause(): void;
}

/** One recovery session per player. Cancellation invalidates every async continuation. */
export class PlaybackRecovery {
  private generation = 0;
  private active = false;
  private busy = false;
  private attempts = 0;
  private exhausted = false;
  private replacementHung = false;
  private lastPosition = 0;
  private lastProgressAt = 0;

  constructor(
    private player: RecoveryPlayer,
    private url: string,
    private renew: () => Promise<string | null>,
    private onExhausted: () => void,
    private now = Date.now,
    private isEligible = () => true,
  ) {}

  start(): boolean {
    if (this.replacementHung) { this.exhaust(); return false; }
    this.active = true;
    this.lastPosition = this.player.currentTime || 0;
    this.lastProgressAt = this.now();
    return true;
  }

  get resumePosition(): number { return this.lastPosition; }

  cancel(): void {
    this.active = false;
    this.generation++;
  }

  reset(): boolean {
    this.attempts = 0;
    this.exhausted = this.replacementHung;
    return !this.replacementHung;
  }

  retry(): boolean {
    if (this.replacementHung) return false;
    this.reset();
    this.start();
    this.lastProgressAt -= STALL_TIMEOUT_MS;
    return true;
  }

  async tick(): Promise<void> {
    if (!this.active || !this.isEligible() || this.busy || this.exhausted) return;
    if (this.replacementHung) { this.exhaust(); return; }
    const time = this.player.currentTime || 0;
    const now = this.now();
    if (Math.abs(time - this.lastPosition) >= 0.05) {
      this.lastPosition = time;
      this.lastProgressAt = now;
    }
    const expired = isPlaybackUrlExpired(this.url, now);
    if (!expired && this.player.status !== "error" && now - this.lastProgressAt < STALL_TIMEOUT_MS) return;
    if (this.attempts >= MAX_RECOVERY_ATTEMPTS) {
      this.exhaust();
      return;
    }
    this.attempts++;
    this.busy = true;
    const generation = this.generation;
    const valid = () => this.active && this.isEligible() && generation === this.generation;
    try {
      if (expired) {
        const replacement = await this.renew();
        if (!valid()) return;
        if (!replacement) {
          this.exhaust();
          return;
        }
        this.url = replacement;
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const completed = await Promise.race([
          this.player.replaceAsync(this.url).then(() => true),
          new Promise<false>((resolve) => { timeout = setTimeout(() => resolve(false), REPLACE_TIMEOUT_MS); }),
        ]);
        if (!completed) {
          this.replacementHung = true;
          if (valid()) this.exhaust();
          return;
        }
      } finally {
        clearTimeout(timeout);
      }
      if (!valid()) return;
      this.player.currentTime = time;
      this.player.play();
    } catch {
      // The next timed attempt handles transient network or native errors.
    } finally {
      this.busy = false;
      if (valid()) {
        this.lastPosition = time;
        this.lastProgressAt = this.now();
      }
    }
  }

  private exhaust(): void {
    this.exhausted = true;
    this.player.pause();
    this.onExhausted();
  }
}
