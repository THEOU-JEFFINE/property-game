import {
  CreateRoomRes,
  GameResultRes,
  JoinSeatRes,
  RejoinRes,
  RestError as RestErrorBody,
  SpectateRes,
  type CreateRoomReq,
  type JoinSeatReq,
  type RejoinReq,
} from "@game/protocol";
import { GameEndedError, NoRoomError, RestError } from "./errors";
import { randomId } from "./ids";

type Fetch = typeof globalThis.fetch;
interface Parser<T> {
  parse(v: unknown): T;
}

/** Thin client for the REST routes in docs/stage1-design.md §2. */
export class RestClient {
  constructor(
    readonly api: string,
    private readonly fetchImpl: Fetch = (...a) => globalThis.fetch(...a),
  ) {}

  /** Sends a claim key (made here if absent) and retries once with it if the reply is lost. */
  createRoom(body: CreateRoomReq): Promise<CreateRoomRes> {
    const b = { ...body, claimKey: body.claimKey ?? randomId() };
    return this.retryOnce(() => this.post("/rooms", b, CreateRoomRes));
  }

  /** Like createRoom: a retry with the same claim key gets the same seat, not a second one. */
  joinSeat(code: string, body: JoinSeatReq): Promise<JoinSeatRes> {
    const b = { ...body, claimKey: body.claimKey ?? randomId() };
    return this.retryOnce(() => this.post(`/rooms/${encodeURIComponent(code)}/seats`, b, JoinSeatRes, code));
  }

  private async retryOnce<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (err) {
      const lost = !(err instanceof RestError) || err.status >= 500;
      if (!lost) throw err;
      await new Promise((r) => setTimeout(r, 500));
      return f();
    }
  }

  rejoin(code: string, body: RejoinReq = {}): Promise<RejoinRes> {
    return this.post(`/rooms/${encodeURIComponent(code)}/rejoin`, body, RejoinRes, code);
  }

  spectate(code: string): Promise<SpectateRes> {
    return this.post(`/rooms/${encodeURIComponent(code)}/spectate`, undefined, SpectateRes, code);
  }

  /** Outcome of a finished game. NoRoomError if there is none (yet). */
  result(code: string): Promise<GameResultRes> {
    return this.call(`/rooms/${encodeURIComponent(code)}/result`, { method: "GET", credentials: "omit" }, GameResultRes, code);
  }

  private post<T>(path: string, body: unknown, schema: Parser<T>, code?: string): Promise<T> {
    const init: RequestInit = { method: "POST", credentials: "omit" };
    if (body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    return this.call(path, init, schema, code);
  }

  private async call<T>(path: string, init: RequestInit, schema: Parser<T>, code?: string): Promise<T> {
    const res = await this.fetchImpl(`${this.api.replace(/\/+$/, "")}${path}`, init);
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const err = RestErrorBody.safeParse(json);
      const errCode = err.success ? err.data.error : "UNKNOWN";
      if (res.status === 404 && code !== undefined) throw new NoRoomError(code);
      if (res.status === 410 && code !== undefined) throw new GameEndedError(code);
      throw new RestError(res.status, errCode, path);
    }
    return schema.parse(json);
  }
}
