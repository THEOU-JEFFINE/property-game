import { EchoDemo } from "./EchoDemo";

export default function Home() {
  return (
    <main>
      <h1>Property game</h1>
      <p>Stage 0: sync check. Create a room, open this page in another tab, join with the code, and send messages.</p>
      <EchoDemo />
    </main>
  );
}
