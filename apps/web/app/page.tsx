import { GameDemo } from "./GameDemo";

export default function Home() {
  return (
    <main>
      <h1>Property game</h1>
      <p>Stage 1: sync core with a toy game. Create a room, join it with the code from another browser, then roll and end turns.</p>
      <GameDemo />
    </main>
  );
}
