import { DebugBoard } from "./DebugBoard";

export const metadata = { title: "Debug board" };

export default function DebugPage() {
  return (
    <main>
      <h1>Debug board</h1>
      <p>Unstyled Stage 2 board: every legal command is a button. Not the real game UI.</p>
      <DebugBoard />
    </main>
  );
}
