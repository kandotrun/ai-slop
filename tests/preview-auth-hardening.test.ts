import { describe, expect, it } from "vitest";
import { hashPassword } from "../src/worker/auth-hash";
import { handlePreviewEmailDomainAuth, handlePreviewPasswordAuth } from "../src/worker/preview";

interface SiteFixture {
  id: string;
  owner_user_id: string;
  slug: string;
  title: string;
  status: string;
  auth_mode: string;
  password_hash: string | null;
  allowed_email_domains: string | null;
  allowed_emails: string | null;
  expires_at: string | null;
  current_revision_id: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  indexing_enabled: number;
}

interface EmailOtpChallengeFixture {
  id: string;
  site_id: string;
  email: string;
  email_domain: string;
  code_hash: string;
  return_to: string;
  attempts: number;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

function createPreviewAuthEnv(siteOverrides: Partial<SiteFixture> = {}) {
  const site: SiteFixture = {
    id: "site_pw",
    owner_user_id: "owner_test",
    slug: "secret-demo",
    title: "Secret Demo",
    status: "active",
    auth_mode: "password",
    password_hash: null,
    allowed_email_domains: '["corp.example"]',
    allowed_emails: '["member@corp.example"]',
    expires_at: null,
    current_revision_id: "rev_1",
    created_at: "2026-06-19T00:00:00.000Z",
    updated_at: "2026-06-19T00:00:00.000Z",
    deleted_at: null,
    indexing_enabled: 0,
    ...siteOverrides
  };
  const createdSessions: unknown[][] = [];
  const sentEmails: string[] = [];
  const challenges = new Map<string, EmailOtpChallengeFixture>();

  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...args: unknown[]) {
          bound = args;
          return statement;
        },
        async first<T = unknown>() {
          if (sql.includes("FROM sites WHERE id")) {
            return (bound[0] === site.id ? site : null) as T;
          }
          if (sql.includes("FROM email_otp_challenges WHERE id")) {
            const challenge = challenges.get(String(bound[0]));
            return (challenge && challenge.site_id === String(bound[1]) ? challenge : null) as T;
          }
          return null as T;
        },
        async run() {
          if (sql.includes("INSERT INTO viewer_sessions")) {
            createdSessions.push(bound);
          }
          if (sql.includes("INSERT INTO email_otp_challenges")) {
            const id = String(bound[0]);
            challenges.set(id, {
              id,
              site_id: String(bound[1]),
              email: String(bound[2]),
              email_domain: String(bound[3]),
              code_hash: String(bound[4]),
              return_to: String(bound[5]),
              attempts: 0,
              expires_at: String(bound[6]),
              consumed_at: null,
              created_at: String(bound[7])
            });
          }
          if (sql.includes("UPDATE email_otp_challenges SET consumed_at")) {
            const challenge = challenges.get(String(bound[1]));
            if (challenge) {
              challenge.consumed_at = String(bound[0]);
            }
          }
          return { success: true, meta: { changes: 1 } } as D1Result;
        },
        async all<T = unknown>() {
          return { results: [] as T[], success: true, meta: { changes: 0 } } as D1Result<T>;
        }
      } as unknown as D1PreparedStatement;
      return statement;
    },
    batch: async () => [],
    exec: async () => ({ count: 0, duration: 0 })
  } as unknown as D1Database;

  const email = {
    async send(message: EmailMessage) {
      sentEmails.push((message as unknown as { text?: string }).text ?? "");
      return { messageId: "msg_test" };
    }
  } as unknown as SendEmail;

  const env = {
    DB: db,
    APP_HOST: "giga-site.com",
    APP_BASE_PATH: "/app",
    PREVIEW_HOST_SUFFIX: ".giga-site.com",
    EMAIL_FROM: "no-reply@giga-site.com",
    EMAIL: email,
    SESSION_TTL_SECONDS: "86400"
  } as unknown as Env;

  return { env, createdSessions, sentEmails, challenges };
}

function passwordAuthRequest(hostname: string, body: URLSearchParams, method = "POST", protocol = "https"): Request {
  const init: RequestInit = { method };
  if (method === "POST") {
    init.body = body;
    init.headers = { "Content-Type": "application/x-www-form-urlencoded" };
  }
  return new Request(`${protocol}://${hostname}/preview-auth/site_pw`, init);
}

function emailAuthRequest(hostname: string, body: URLSearchParams, method = "POST", protocol = "https"): Request {
  const init: RequestInit = { method };
  if (method === "POST") {
    init.body = body;
    init.headers = { "Content-Type": "application/x-www-form-urlencoded" };
  }
  return new Request(`${protocol}://${hostname}/preview-email-auth/site_pw`, init);
}

describe("preview auth endpoint guards", () => {
  it("rejects password auth from the admin host or another preview host without minting a session", async () => {
    const passwordHash = await hashPassword("correct-horse-battery");
    const { env, createdSessions } = createPreviewAuthEnv({ password_hash: passwordHash });

    for (const host of ["giga-site.com", "attacker.giga-site.com"]) {
      const response = await handlePreviewPasswordAuth(
        passwordAuthRequest(host, new URLSearchParams({ password: "correct-horse-battery", returnTo: "/secret.html" })),
        env
      );
      expect(response.status, host).toBe(404);
      expect(response.headers.get("set-cookie"), host).toBeNull();
    }
    expect(createdSessions).toHaveLength(0);
  });

  it("rejects password auth when the site auth mode is not password", async () => {
    const passwordHash = await hashPassword("correct-horse-battery");
    const { env, createdSessions } = createPreviewAuthEnv({
      auth_mode: "email_otp",
      password_hash: passwordHash
    });

    const response = await handlePreviewPasswordAuth(
      passwordAuthRequest("secret-demo.giga-site.com", new URLSearchParams({ password: "correct-horse-battery" })),
      env
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(createdSessions).toHaveLength(0);
  });

  it("rejects password auth and email OTP auth for disabled or expired sites", async () => {
    const passwordHash = await hashPassword("correct-horse-battery");
    const past = "2020-01-01T00:00:00.000Z";

    for (const overrides of [
      { status: "disabled", password_hash: passwordHash },
      { expires_at: past, password_hash: passwordHash }
    ]) {
      const pwCase = createPreviewAuthEnv(overrides);
      const pwRes = await handlePreviewPasswordAuth(
        passwordAuthRequest("secret-demo.giga-site.com", new URLSearchParams({ password: "correct-horse-battery" })),
        pwCase.env
      );
      expect(pwRes.status).toBe(404);
      expect(pwCase.createdSessions).toHaveLength(0);

      const emailCase = createPreviewAuthEnv({ ...overrides, auth_mode: "email_domain" });
      const emailRes = await handlePreviewEmailDomainAuth(
        emailAuthRequest("secret-demo.giga-site.com", new URLSearchParams({ email: "member@corp.example" })),
        emailCase.env
      );
      expect(emailRes.status).toBe(404);
      expect(emailCase.sentEmails).toHaveLength(0);
    }
  });

  it("rejects non-POST methods on preview auth endpoints with 405", async () => {
    const { env } = createPreviewAuthEnv();

    const pwGet = await handlePreviewPasswordAuth(
      passwordAuthRequest("secret-demo.giga-site.com", new URLSearchParams(), "GET"),
      env
    );
    expect(pwGet.status).toBe(405);
    expect(pwGet.headers.get("allow")).toBe("POST");

    const emailGet = await handlePreviewEmailDomainAuth(
      emailAuthRequest("secret-demo.giga-site.com", new URLSearchParams(), "GET"),
      env
    );
    expect(emailGet.status).toBe(405);
    expect(emailGet.headers.get("allow")).toBe("POST");
  });

  it("sanitizes backslash and control-character returnTo paths in password and OTP auth", async () => {
    const passwordHash = await hashPassword("correct-horse-battery");
    const pwCase = createPreviewAuthEnv({ password_hash: passwordHash });

    for (const unsafeReturnTo of ["/\\evil.example/phish", "/\t/evil.example/phish", "/\x7f/evil.example/phish"]) {
      const response = await handlePreviewPasswordAuth(
        passwordAuthRequest(
          "secret-demo.giga-site.com",
          new URLSearchParams({ password: "correct-horse-battery", returnTo: unsafeReturnTo })
        ),
        pwCase.env
      );
      expect(response.status, unsafeReturnTo).toBe(303);
      expect(response.headers.get("location"), unsafeReturnTo).toBe("/");
      expect(response.headers.get("set-cookie"), unsafeReturnTo).toContain("ai_slop_preview_session=");
    }
    expect(pwCase.createdSessions).toHaveLength(3);

    const otpCase = createPreviewAuthEnv({ auth_mode: "email_otp" });
    const sendResponse = await handlePreviewEmailDomainAuth(
      emailAuthRequest(
        "secret-demo.giga-site.com",
        new URLSearchParams({ email: "member@corp.example", returnTo: "/\t/evil.example/phish" })
      ),
      otpCase.env
    );
    expect(sendResponse.status).toBe(200);
    const challenge = Array.from(otpCase.challenges.values())[0];
    expect(challenge).toBeDefined();
    expect(challenge?.return_to).toBe("/");

    const codeMatch = otpCase.sentEmails[0]?.match(/認証コード: (\d{6})/);
    expect(codeMatch?.[1]).toBeDefined();
    if (challenge) {
      challenge.return_to = "/\t/evil.example/phish";
    }
    const verifyResponse = await handlePreviewEmailDomainAuth(
      emailAuthRequest(
        "secret-demo.giga-site.com",
        new URLSearchParams({
          challengeId: challenge?.id ?? "",
          code: codeMatch?.[1] ?? "",
          returnTo: "/\t/evil.example/phish"
        })
      ),
      otpCase.env
    );
    expect(verifyResponse.status).toBe(303);
    expect(verifyResponse.headers.get("location")).toBe("/");
    expect(verifyResponse.headers.get("set-cookie")).toContain("ai_slop_preview_session=");
  });

  it("allows localhost fallback preview auth when PREVIEW_HOST_SUFFIX starts with a dot", async () => {
    const passwordHash = await hashPassword("correct-horse-battery");
    const pwCase = createPreviewAuthEnv({ password_hash: passwordHash });

    const pwRes = await handlePreviewPasswordAuth(
      passwordAuthRequest(
        "localhost:8797",
        new URLSearchParams({ password: "correct-horse-battery", returnTo: "/preview/secret-demo/" }),
        "POST",
        "http"
      ),
      pwCase.env
    );
    expect(pwRes.status).toBe(303);
    expect(pwRes.headers.get("location")).toBe("/preview/secret-demo/");
    expect(pwRes.headers.get("set-cookie")).toContain("ai_slop_preview_session=");
    expect(pwCase.createdSessions).toHaveLength(1);

    const emailCase = createPreviewAuthEnv({ auth_mode: "email_domain" });
    const emailRes = await handlePreviewEmailDomainAuth(
      emailAuthRequest(
        "127.0.0.1:8797",
        new URLSearchParams({ email: "member@corp.example", returnTo: "/preview/secret-demo/" }),
        "POST",
        "http"
      ),
      emailCase.env
    );
    expect(emailRes.status).toBe(200);
    expect(emailCase.sentEmails).toHaveLength(1);
  });

  it("answers 400 instead of throwing when the auth form body is not parseable form data", async () => {
    const passwordHash = await hashPassword("correct-horse-battery");
    const pwCase = createPreviewAuthEnv({ password_hash: passwordHash });
    const emailCase = createPreviewAuthEnv({ auth_mode: "email_domain" });

    for (const contentType of ["application/json", "text/plain", "multipart/form-data"]) {
      const pwReq = new Request("https://secret-demo.giga-site.com/preview-auth/site_pw", {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: '{"password":"correct-horse-battery"}'
      });
      const pwRes = await handlePreviewPasswordAuth(pwReq, pwCase.env);
      expect(pwRes.status, contentType).toBe(400);
      expect(pwRes.headers.get("set-cookie"), contentType).toBeNull();

      const emailReq = new Request("https://secret-demo.giga-site.com/preview-email-auth/site_pw", {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: '{"email":"member@corp.example"}'
      });
      const emailRes = await handlePreviewEmailDomainAuth(emailReq, emailCase.env);
      expect(emailRes.status, contentType).toBe(400);
    }
    expect(pwCase.createdSessions).toHaveLength(0);
    expect(emailCase.sentEmails).toHaveLength(0);
  });
});
