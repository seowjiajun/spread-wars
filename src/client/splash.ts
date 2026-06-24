import { requestExpandedMode, context } from "@devvit/web/client";
import { ApiEndpoint } from "../shared/api.ts";
import type { GameStateResponse } from "../shared/api.ts";

const startButton = document.getElementById("start-button") as HTMLButtonElement;
const roundStatus = document.getElementById("round-status") as HTMLDivElement;

startButton.addEventListener("click", (e) => {
  requestExpandedMode(e, "game");
});

async function fetchStatus(): Promise<void> {
  try {
    const res = await fetch(ApiEndpoint.State);
    if (!res.ok) return;
    const state = (await res.json()) as GameStateResponse;
    const { round, players } = state;

    if (round.status === "active") {
      const left = Math.max(0, round.endTs - state.serverTs);
      const m = Math.floor(left / 60_000);
      const s = Math.floor((left % 60_000) / 1000);
      roundStatus.textContent = `Round active — ${m}:${s.toString().padStart(2, "0")} left · ${players.length} player${players.length !== 1 ? "s" : ""}`;
    } else if (round.status === "settling") {
      roundStatus.textContent = `Round settling — jump in for the next one`;
    } else {
      const left = Math.ceil(Math.max(0, round.waitUntil - state.serverTs) / 1000);
      if (left > 0) {
        roundStatus.textContent = `Next round in ${left}s`;
      } else {
        roundStatus.textContent = `Waiting for players — be the first!`;
      }
    }
  } catch {
    // ignore
  }
}

console.log(`[SpreadWars] splash — ${context.username ?? "anon"}`);
fetchStatus();
setInterval(() => { void fetchStatus(); }, 3000);
