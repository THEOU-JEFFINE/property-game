"use client";

// Debug board shell: hot-seat (LocalTransport) or online (ColyseusTransport).
import { useState } from "react";
import { HotSeat } from "./HotSeat";
import { Online } from "./Online";

export function DebugBoard({ initial = "hotseat" }: { initial?: "hotseat" | "online" }) {
  const [mode, setMode] = useState<"hotseat" | "online">(initial);
  return (
    <div>
      <p>
        Mode:{" "}
        <label>
          <input type="radio" checked={mode === "hotseat"} onChange={() => setMode("hotseat")} data-testid="mode-hotseat" /> hot-seat
        </label>{" "}
        <label>
          <input type="radio" checked={mode === "online"} onChange={() => setMode("online")} data-testid="mode-online" /> online
        </label>
      </p>
      {mode === "hotseat" ? <HotSeat /> : <Online />}
    </div>
  );
}
