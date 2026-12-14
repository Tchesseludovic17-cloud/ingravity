// Disjoncteur : compte les blocages récents par clé (un agent) sur une fenêtre
// glissante. Fonction pure côté logique ; l'état est gardé en mémoire.

export class BlockWindow {
  private readonly hits = new Map<string, number[]>();
  private readonly threshold: number;
  private readonly windowMs: number;

  constructor(threshold: number, windowMs: number) {
    this.threshold = threshold;
    this.windowMs = windowMs;
  }

  /** Enregistre un blocage. Renvoie true si le seuil est atteint dans la fenêtre. */
  record(key: string, now: number = Date.now()): boolean {
    if (this.threshold <= 0) return false;
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    recent.push(now);
    this.hits.set(key, recent);
    return recent.length >= this.threshold;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}
