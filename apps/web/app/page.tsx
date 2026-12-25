import { Online } from "./debug/Online";

export default function Home() {
  return (
    <main>
      <h1>Property game</h1>
      <p>
        Stage 2: the real rules on an unstyled board. Create a room, join it with the code from another browser, or open the <a href="/debug">debug board</a> for hot-seat play.
      </p>
      <Online />
    </main>
  );
}
