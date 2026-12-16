import type { ApiMethods, Opts, Update } from "@grammyjs/types";
import * as Sentry from "@sentry/cloudflare";
import { login, type LoginResponse, search, verifyOtp } from "truecallerjs";

/** Secrets, set with `wrangler secret put <NAME>`. */
interface Secrets {
  /** API token from @BotFather. */
  TG_THIS_BOT_TOKEN: string;
  /** Must match the `secret_token` given to Telegram's `setWebhook`. */
  TG_WEBHOOK_SECRET?: string;
  /** Error reporting to sentry.io. */
  SENTRY_DSN?: string;
}

type BotEnv = Env & Secrets;

type BotParams<METHOD extends keyof ApiMethods<unknown>> =
  & Opts<unknown>[METHOD]
  & { method: METHOD };

type BotCommand =
  | "/start"
  | "/login"
  | "/installation_id"
  | "/logout"
  | "/stop"
  | "/info"
  | "/search";

type KvValue =
  | { status: "awaiting_phone_no" }
  | {
    status: "awaiting_otp";
    phoneNumber: string;
    loginResponse: LoginResponse;
  }
  | { status: "awaiting_installation_id" }
  | {
    status: "awaiting_country_code";
    installationId: string;
  }
  | {
    status: "logged_in";
    installationId: string;
    countryCode: string;
  }
  | { status: "logged_out" };

/** Per-request state, passed around explicitly instead of module-level globals. */
interface RequestContext {
  env: BotEnv;
  ctx: ExecutionContext;
  chatId?: number;
}

export default Sentry.withSentry<BotEnv>(
  (env) =>
    env.SENTRY_DSN ? { dsn: env.SENTRY_DSN, normalizeDepth: 32 } : undefined,
  {
    /**
     * Receives webhook requests from Telegram.
     *
     * Must return a successful response, otherwise Telegram will periodically
     * retry the same message until it receives one. Later messages will be
     * queued and replayed after the successful response is received.
     */
    async fetch(request, env, ctx): Promise<Response> {
      if (request.method !== "POST") {
        return new Response(null, { status: 404 });
      }

      if (!(await isFromTelegram(request, env))) {
        return new Response(null, { status: 401 });
      }

      const rc: RequestContext = { env, ctx };

      try {
        return await handleUpdate(request, rc);
      } catch (error) {
        return handleError(error, rc);
      }
    },
  } satisfies ExportedHandler<BotEnv>,
);

async function handleUpdate(
  request: Request,
  rc: RequestContext,
): Promise<Response> {
  const { env, ctx } = rc;

  const { message, my_chat_member }: Update =
    (await request.json<Update>().catch(console.error)) ?? ({} as Update);

  // "Delete & Block" command
  if (my_chat_member?.new_chat_member.status === "kicked") {
    await env.USERS.delete(userKey(my_chat_member.chat.id));

    reportEvent("/stop", rc);

    return new Response();
  }

  if (!message?.text) return new Response();

  const chatId = message.chat.id;
  rc.chatId = chatId;

  ctx.waitUntil(sendTypingIndicator(rc));

  const chatIdKey = userKey(chatId);

  const kvValue: KvValue = (await env.USERS.get<KvValue>(chatIdKey, "json")) ??
    { status: "logged_out" };

  const setKv = (value: KvValue) =>
    env.USERS.put(chatIdKey, JSON.stringify(value));

  if ((message.text as BotCommand) === "/start") {
    if (kvValue.status === "logged_out") reportEvent("/start", rc);

    return sendTgMessage(
      chatId,
      "You need to /login to Truecaller with your existing non-EU account to use the bot.\nOnly you will be using your own account to search the numbers.",
    );
  }

  if ((message.text as BotCommand) === "/info") {
    let status: string;
    let installationId: string | undefined;

    if (kvValue.status === "logged_in") {
      status = "Logged in";
      installationId = kvValue.installationId;
    } else {
      status = "Logged out";
    }

    status = `*Status:* ${status}`;

    installationId = installationId
      ? `\n[Installation ID:](https://github.com/sumithemmadi/truecallerjs#simple-example) \`${installationId}\``
      : "";

    const about =
      "[Source Code](https://github.com/ni554n/truecallerjs_bot) *\\|* [anissan\\.com](https://anissan.com)";

    return sendTgMessage(chatId, `${status}${installationId}\n\n${about}`, true);
  }

  //#region Command: /login

  if ((message.text as BotCommand) === "/login") {
    if (kvValue.status === "logged_in") {
      return sendTgMessage(
        chatId,
        "You are already logged in. /logout first and then try /login again.",
      );
    }

    await setKv({ status: "awaiting_phone_no" });

    return sendTgMessage(
      chatId,
      "Enter your (non-EU) Truecaller account phone number in international (+19...) format:",
    );
  }

  if (
    kvValue.status === "awaiting_phone_no" &&
    !message.text.startsWith("/")
  ) {
    const phoneNumber = message.text;

    if (!phoneNumber?.startsWith("+")) {
      return sendTgMessage(
        chatId,
        "Phone number should be in international format like +91...",
      );
    }

    const responseBody = await login(phoneNumber);

    if (responseBody.status === 6 || responseBody.status === 5) {
      return sendTgMessage(
        chatId,
        "You have exceeded the limit of verification attempts.\nPlease try again after some time (up to 24h).",
      );
    }

    if (
      !(
        responseBody.status === 1 ||
        responseBody.status === 9 ||
        responseBody.message === "Sent"
      )
    ) {
      return sendTgMessage(chatId, responseBody.message);
    }

    await setKv({
      status: "awaiting_otp",
      phoneNumber,
      loginResponse: responseBody,
    });

    return sendTgMessage(chatId, "Enter the OTP from SMS or WhatsApp:");
  }

  if (kvValue.status === "awaiting_otp" && !message.text.startsWith("/")) {
    const otp = message.text;

    const otpResponse = (await verifyOtp(
      kvValue.phoneNumber,
      kvValue.loginResponse,
      otp,
    )) as Record<string, unknown>;

    if (otpResponse.suspended) {
      return sendTgMessage(
        chatId,
        "Your account has been suspended by Truecaller.\nTry to /login with another number.",
      );
    }

    if (otpResponse.status === 11) {
      return sendTgMessage(chatId, "Invalid OTP");
    }

    if (otpResponse.status === 7) {
      return sendTgMessage(chatId, "Retries limit exceeded");
    }

    if (!otpResponse.installationId) {
      return sendTgMessage(
        chatId,
        (otpResponse.message as string) || "Unknown error. Try again.",
      );
    }

    await setKv({
      status: "logged_in",
      installationId: otpResponse.installationId as string,
      countryCode: kvValue.loginResponse.parsedCountryCode,
    });

    reportEvent("/login", rc);

    return sendTgMessage(
      chatId,
      "Successfully logged in to Truecaller.\nYou can now search any number.",
    );
  }

  //#endregion /login

  //#region Command: /installation_id

  if ((message.text as BotCommand) === "/installation_id") {
    if (kvValue.status === "logged_in") {
      return sendTgMessage(
        chatId,
        "You are already logged in.\n/logout first and then try again.",
      );
    }

    await setKv({ status: "awaiting_installation_id" });

    return sendTgMessage(
      chatId,
      "_installation\\_id_ is the final auth token generated after a successful truecaller login\\.\n\nIf you know how to retrieve it from an already logged in device, you can directly set it here without going through the login process again\\.\n\nEnter the installation ID:",
      true,
    );
  }

  if (
    kvValue.status === "awaiting_installation_id" &&
    !message.text.startsWith("/")
  ) {
    const installationId = message.text;

    await setKv({ status: "awaiting_country_code", installationId });

    reportEvent("/installation_id", rc);

    return sendTgMessage(
      chatId,
      "Enter your phone number's 2\\-letter [ISO country code](https://en.wikipedia.org/wiki/List_of_ISO_3166_country_codes):",
      true,
    );
  }

  if (
    kvValue.status === "awaiting_country_code" &&
    !message.text.startsWith("/")
  ) {
    const countryCode = message.text;
    if (countryCode.length !== 2) {
      return sendTgMessage(
        chatId,
        "Invalid country code. It should be a 2-letter ISO code like 'IN' for India, 'US' for the USA, etc.",
      );
    }

    await setKv({
      status: "logged_in",
      installationId: kvValue.installationId,
      countryCode,
    });

    return sendTgMessage(
      chatId,
      "Successfully logged in to Truecaller.\nYou can now search any number.",
    );
  }

  //#endregion /installation_id

  if ((message.text as BotCommand) === "/logout") {
    await env.USERS.delete(chatIdKey);

    reportEvent("/logout", rc);

    return sendTgMessage(chatId, "You've been logged out");
  }

  if (kvValue.status !== "logged_in") {
    return sendTgMessage(
      chatId,
      "Please /login first before searching for a number",
    );
  }

  const searchData = {
    number: message.text,
    countryCode: kvValue.countryCode,
    installationId: kvValue.installationId.replace(/[\x00-\x1F\x7F]/g, "")
      .trim(),
  };

  const searchResult = await search(searchData);

  // TruecallerJS wraps the Axios error instead of throwing it:
  // https://github.com/sumithemmadi/truecallerjs/blob/4a89a9ed71429900f60653291de4c64cc8fd50ab/src/search.ts#L204
  if (searchResult.json() instanceof Error) {
    const error = searchResult.json() as any;
    const { status = "", message: apiMessage = "" } = error.response?.data ??
      {};

    if (status === 40101 || status === 42601) {
      return sendTgMessage(
        chatId,
        `Truecaller responded with an account error: \`${apiMessage}\`\\.\n\nMake sure your account is still valid by login into the official app\\.\n\nTry to /login here again after checking\\.`,
        true,
      );
    }

    throw searchResult.json();
  }

  reportEvent("/search", rc);

  return sendTgMessage(chatId, searchResult.getName());
}

/**
 * Converts any error thrown while handling an update into a user-facing
 * Telegram reply, so Telegram doesn't keep retrying the same update.
 */
function handleError(error: any, rc: RequestContext): Response {
  let message: string | undefined;

  // https://github.com/sumithemmadi/truecallerjs/blob/a9259f85d828e0fbe16b6adf6f1142ae6d0d5aa5/src/login.ts#L60C22-L60C43
  if (error?.message === "Invalid phone number.") {
    message = error.message;
  } else if (error?.isAxiosError) {
    // AxiosResponse typedef:
    // https://github.com/axios/axios/blob/e7b7253f876a5e55d5cc39ef37d15d6d72ec6a5b/index.d.ts#L396
    const status: number | undefined = error.response?.data?.status ??
      error.response?.status ?? error.status;

    switch (status) {
      case 400:
        // During number search
        message =
          "Invalid phone number. \n\nMake sure number is in proper international format.";
        break;
      case 401:
        // During number search
        message = "You are not authorized. \n\nTry /login first.";
        break;
      case 403:
      case 40003:
        // During OTP request
        message =
          "Invalid phone number. \n\nCheck if you can login to Truecaller website/app first. If it still doesn't work, unfortunately, this bot will not work for you.";
        break;
      case 40101:
        message =
          // During token verification or when number is not associated with a Truecaller account
          "Invalid token or login credentials. Check if you can login to Truecaller website/app first.";
        break;
      case 429: {
        const timeoutSeconds: number =
          error.response?.data?.timeoutSeconds ?? 0;
        message =
          `Too many requests.\n\nTruecaller gave you a timeout for ${timeoutSeconds} seconds. Next time try to limit to a few requests per minute.`;
        break;
      }
      case 45101:
        message = "Unavailable for legal reasons. Try with a non-EU account.";
        break;
      case 500:
      case 503:
        message = "Truecaller service is down. Please try again a bit later.";
        break;
      case 504:
        message = "Truecaller did not respond in time. Please try again later.";
        break;
    }
  }

  if (!message) {
    message =
      "Internal server error!\nIt's been reported and will be fixed if possible.";

    reportErrorToSentry(error, rc);
  }

  // Nobody to reply to if the error happened before the chat was known.
  if (rc.chatId === undefined) return new Response();

  return sendTgMessage(rc.chatId, message);
}

/**
 * Replies to a Telegram webhook request by calling a bot method in the
 * response body.
 *
 * Don't forget to escape the text if MarkdownV2 formatting is enabled.
 * Escaping Rules: https://core.telegram.org/bots/api#markdownv2-style
 */
function sendTgMessage(
  chatId: number,
  text: string,
  markdownFormatted = false,
): Response {
  return Response.json(
    {
      method: "sendMessage",
      chat_id: chatId,
      parse_mode: markdownFormatted ? "MarkdownV2" : undefined,
      link_preview_options: { is_disabled: true },
      text,
    } satisfies BotParams<"sendMessage">,
  );
}

async function sendTypingIndicator({ env, chatId }: RequestContext) {
  try {
    await fetch(
      `https://api.telegram.org/bot${env.TG_THIS_BOT_TOKEN}/sendChatAction`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, action: "typing" }),
      },
    );
  } catch (error) {
    console.error(error);
  }
}

/**
 * Verifies the `X-Telegram-Bot-Api-Secret-Token` header if `TG_WEBHOOK_SECRET`
 * is configured. Without the secret, every request is accepted.
 */
async function isFromTelegram(request: Request, env: BotEnv) {
  if (!env.TG_WEBHOOK_SECRET) return true;

  const received = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";

  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(received)),
    crypto.subtle.digest("SHA-256", encoder.encode(env.TG_WEBHOOK_SECRET)),
  ]);

  return crypto.subtle.timingSafeEqual(a, b);
}

function userKey(chatId: number): string {
  return `users:${chatId}`;
}

/** Optional error reporting to Sentry.io. */
function reportErrorToSentry(error: any, { env, chatId }: RequestContext) {
  if (!env.SENTRY_DSN) {
    console.warn(
      "Optional secret 'SENTRY_DSN' is not set. Skipping error reporting.",
    );
    console.error(error);

    return;
  }

  Sentry.setTag(
    "axios_error.response_body_status",
    error?.response?.data?.status,
  );

  Sentry.captureException(error, {
    user: { id: chatId },
    contexts: {
      "error_json": error?.name === "AxiosError"
        ? error.toJSON()
        : typeof error === "object" && error !== null
        ? JSON.parse(JSON.stringify(error, Object.getOwnPropertyNames(error)))
        : { value: String(error) },
    },
  });
}

/** Optional event reporting to an umami.is instance. */
function reportEvent(eventName: BotCommand, rc: RequestContext) {
  const { EVENT_PING_URL, EVENT_PING_PROJECT_ID } = rc.env;

  if (!(EVENT_PING_URL && EVENT_PING_PROJECT_ID)) {
    console.warn(
      "EVENT_PING_* vars are not set. Skipping event reporting.",
    );
    return;
  }

  rc.ctx.waitUntil(
    fetch(EVENT_PING_URL, {
      method: "POST",
      headers: {
        "User-Agent": "telegram (truecallerjs;)",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "event",
        payload: {
          website: EVENT_PING_PROJECT_ID,
          url: eventName,
        },
      }),
    }).then(() => undefined).catch((error) => reportErrorToSentry(error, rc)),
  );
}
