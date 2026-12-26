/*
 * Device notifications (Web Push) for phones, tablets and computers, plus the
 * scheduled birthday / holiday notifications.
 */
import type { Express, Request, Response, NextFunction, RequestHandler } from "express";
import webpush from "web-push";
import { z } from "zod";

type Query = (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
type Guard = (req: Request, res: Response, next: NextFunction) => unknown;

export type PushPayload = { title: string; body: string; tag?: string; url?: string };

/* The server only ever calls the real browser push services (no SSRF). */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);

    return url.protocol === "https:" && !url.port && PUSH_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}

const HOLIDAYS = [
  { name: "New Year", month: 1, day: 1 },
  { name: "Valentine's Day", month: 2, day: 14 },
  { name: "Halloween", month: 10, day: 31 },
  { name: "Christmas Eve", month: 12, day: 24 },
  { name: "Christmas Day", month: 12, day: 25 },
  { name: "New Year's Eve", month: 12, day: 31 },
];

function easter(year: number) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);

  return { month: Math.floor((h + l - 7 * m + 114) / 31), day: ((h + l - 7 * m + 114) % 31) + 1 };
}

/* Date and hour where the user is. */
export function localNow(timeZone: string, now = new Date()) {
  let parts: Intl.DateTimeFormatPart[];
  const options = {
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23",
  } as const;

  try {
    parts = new Intl.DateTimeFormat("en-US", { ...options, timeZone }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).formatToParts(now);
  }

  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);

  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") };
}

export function eventsToday(
  date: { year: number; month: number; day: number },
  birthDate: string | null,
  username: string,
): Array<{ key: string; text: string }> {
  const { year, month, day } = date;
  const found = [...HOLIDAYS, { name: "Easter Day", ...easter(year) }]
    .filter((event) => event.month === month && event.day === day)
    .map((event) => ({ key: `${year}:${event.name}`, text: `🎉 Happy ${event.name}!` }));

  const birth = /^\d{4}-(\d{2})-(\d{2})$/.exec(birthDate ?? "");

  if (birth) {
    const birthMonth = Number(birth[1]);
    let birthDay = Number(birth[2]);
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

    if (birthMonth === 2 && birthDay === 29 && !leap) {
      birthDay = 28;
    }

    if (birthMonth === month && birthDay === day) {
      found.push({ key: `${year}:birthday`, text: `🎂 Happy Birthday, ${username}!` });
    }
  }

  return found;
}

export function createPush(deps: {
  app: Express;
  query: Query;
  requireAuth: Guard;
  requireCsrf: Guard;
  hostname: string;
}) {
  const { app, query } = deps;
  const requireAuth = deps.requireAuth as RequestHandler;
  const requireCsrf = deps.requireCsrf as RequestHandler;
  let publicKey = "";

  async function toUser(userId: number, payload: PushPayload): Promise<void> {
    if (!publicKey) return;

    try {
      const subscriptions = await query(
        "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id=$1",
        [userId],
      );
      const body = JSON.stringify({ ...payload, body: payload.body.slice(0, 180) });

      await Promise.all(
        subscriptions.rows.map(async (row) => {
          try {
            await webpush.sendNotification(
              { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
              body,
              { TTL: 60 * 60 * 24, urgency: "high", timeout: 10_000 },
            );
          } catch (error: any) {
            /* The device unsubscribed or the subscription expired. */
            if (error?.statusCode === 404 || error?.statusCode === 410) {
              await query("DELETE FROM push_subscriptions WHERE endpoint=$1", [row.endpoint]);
            } else {
              console.warn(`[push] delivery failed: ${error?.statusCode ?? error?.message}`);
            }
          }
        }),
      );
    } catch (error) {
      console.warn("[push] could not notify:", error);
    }
  }

  /* Every member of a room, except the banned ones and the ids in "skip". */
  async function toRoom(room: string, skip: number[], payload: PushPayload): Promise<void> {
    try {
      const members = await query(
        `SELECT m.user_id
         FROM room_members m
         JOIN rooms r ON r.id = m.room_id
         JOIN users u ON u.id = m.user_id
         WHERE r.name = $1
           AND NOT (m.user_id = ANY($2::int[]))
           AND (u.banned_until IS NULL OR u.banned_until <= NOW())
           AND NOT EXISTS (
             SELECT 1 FROM room_bans b
             WHERE b.room_id = r.id AND b.user_id = m.user_id
               AND (b.expires_at IS NULL OR b.expires_at > NOW())
           )`,
        [room, skip],
      );

      await Promise.all(members.rows.map((row) => toUser(row.user_id, payload)));
    } catch (error) {
      console.warn("[push] could not notify the room:", error);
    }
  }

  app.get("/api/push/key", requireAuth, (_req, res) => {
    res.json({ publicKey });
  });

  app.post("/api/push/subscribe", requireAuth, requireCsrf, async (req, res, next) => {
    const parsed = z
      .object({
        endpoint: z.string().max(1000).refine(isPushEndpoint),
        keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
        timeZone: z.string().max(64).optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid subscription." });
    }

    const { endpoint, keys, timeZone } = parsed.data;

    try {
      await query(
        `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, time_zone)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (endpoint) DO UPDATE
         SET user_id=$2, p256dh=$3, auth=$4, time_zone=$5, updated_at=NOW()`,
        [endpoint, req.session.userId, keys.p256dh, keys.auth, timeZone ?? "UTC"],
      );
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/push/unsubscribe", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      await query("DELETE FROM push_subscriptions WHERE endpoint=$1 AND user_id=$2", [
        String(req.body?.endpoint ?? ""),
        req.session.userId,
      ]);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  /*
   * Once per user and per event, from 08:00 in the user's own time zone.
   * "deliver" stores the in-app notification, which also sends the push.
   */
  async function sendEventNotifications(
    deliver: (userId: number, text: string) => Promise<void>,
    now = new Date(),
  ) {
    const users = await query(
      `SELECT DISTINCT ON (s.user_id)
         s.user_id, s.time_zone, u.username,
         to_char(u.birth_date, 'YYYY-MM-DD') AS birth_date
       FROM push_subscriptions s
       JOIN users u ON u.id = s.user_id
       ORDER BY s.user_id, s.updated_at DESC`,
    );

    for (const user of users.rows) {
      const local = localNow(user.time_zone, now);

      if (local.hour < 8) continue;

      for (const event of eventsToday(local, user.birth_date, user.username)) {
        const first = await query(
          `INSERT INTO sent_events (user_id, event_key) VALUES ($1,$2)
           ON CONFLICT DO NOTHING RETURNING user_id`,
          [user.user_id, event.key],
        );

        if (first.rowCount) await deliver(user.user_id, event.text);
      }
    }
  }

  async function init(deliver: (userId: number, text: string) => Promise<void>) {
    await query(`CREATE TABLE IF NOT EXISTS app_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    await query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      time_zone VARCHAR(64) NOT NULL DEFAULT 'UTC',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await query(`CREATE TABLE IF NOT EXISTS sent_events (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      PRIMARY KEY (user_id, event_key)
    )`);

    let keys = {
      publicKey: (process.env.VAPID_PUBLIC_KEY ?? "").trim(),
      privateKey: (process.env.VAPID_PRIVATE_KEY ?? "").trim(),
    };

    /* No keys in the environment: create them once and keep them in the database. */
    if (!keys.publicKey || !keys.privateKey) {
      await query(
        "INSERT INTO app_settings (name, value) VALUES ('vapid', $1) ON CONFLICT DO NOTHING",
        [JSON.stringify(webpush.generateVAPIDKeys())],
      );
      const stored = await query("SELECT value FROM app_settings WHERE name='vapid'");
      keys = JSON.parse(stored.rows[0].value);
    }

    const subject =
      process.env.VAPID_SUBJECT?.trim() || `https://${deps.hostname || "sychat.onrender.com"}`;

    webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
    publicKey = keys.publicKey;

    const run = () =>
      void sendEventNotifications(deliver).catch((error) =>
        console.warn("[push] event notifications failed:", error),
      );

    setTimeout(run, 5_000).unref();
    setInterval(run, 10 * 60 * 1000).unref();
  }

  return { init, toUser, toRoom, sendEventNotifications };
}
