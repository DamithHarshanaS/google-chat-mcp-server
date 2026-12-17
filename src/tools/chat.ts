/**
 * Read-only Google Chat tools.
 *
 * @example
 * Claude: "What did the team say about the release in the Platform space this week?"
 * -> gchat_list_spaces { nameContains: "Platform" }
 * -> gchat_search_messages { space: "spaces/AAAA...", query: "release", after: "2026-11-17" }
 *
 * Claude CLI: "Read my DM with Alex"
 * -> gchat_find_direct_message { person: "Alex" }
 * -> gchat_list_messages { space: "spaces/BBBB..." }
 */

import { google, type chat_v1 } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapTool } from "../utils/toolWrapper.js";
import { normaliseError } from "../utils/errorHandler.js";
import { logger } from "../logger.js";
import type { ChatMessageSummary, ChatSpaceSummary } from "../types.js";

export const TOOL_COUNT = 7;

const SPACE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Accept a space resource name, a bare space ID, or a Chat URL
 * (chat.google.com/room/ID or /dm/ID, mail.google.com/chat/.../space/ID or /dm/ID) and return "spaces/ID".
 * @param input User-supplied space reference.
 * @returns Canonical space resource name.
 */
export function normaliseSpaceName(input: string): string {
  const value = input.trim();

  const resourceMatch = value.match(/spaces\/([A-Za-z0-9_-]+)/);
  if (resourceMatch) {
    return `spaces/${resourceMatch[1]}`;
  }

  const urlMatch = value.match(/\/(?:space|room|dm)\/([A-Za-z0-9_-]+)/);
  if (urlMatch) {
    return `spaces/${urlMatch[1]}`;
  }

  if (SPACE_ID.test(value)) {
    // Real space IDs are 11 characters (e.g. "AAAAxxxxxxx"); a short word is
    // almost certainly a space name, which Google rejects with a confusing 400.
    if (value.length < 9) {
      throw new Error(`"${input}" looks like a space name, not an ID. Find the ID with gchat_list_spaces { nameContains: "${value}" } (or gchat_find_direct_message for a person).`);
    }
    return `spaces/${value}`;
  }

  throw new Error(`Unrecognised space reference: "${input}". Use "spaces/ID", the bare ID, or a Chat URL.`);
}

/**
 * Validate a thread resource name ("spaces/ID/threads/ID").
 * @param input User-supplied thread name.
 * @returns The thread name.
 */
function normaliseThreadName(input: string): string {
  const match = input.trim().match(/spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_.-]+/);
  if (!match) {
    throw new Error(`Unrecognised thread name: "${input}". Expected "spaces/ID/threads/ID" (from a message's "thread" field).`);
  }
  return match[0];
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
const ISO_LIKE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * Convert a date or date-time string into RFC 3339 for Chat API filters.
 *
 * A bare date ("2026-11-17") means local midnight on the machine running the
 * server (the user's own machine), not UTC midnight: new Date("2026-11-17")
 * would be UTC, which shifts the day boundary by the user's UTC offset and is
 * inconsistent with "2026-11-17T09:00", which JavaScript parses as local time.
 * @param value Date ("2026-11-17") or date-time string.
 * @param field Field name for error messages.
 * @returns RFC 3339 timestamp.
 */
function toRfc3339(value: string, field: string): string {
  const trimmed = value.trim();
  // A complete RFC 3339 timestamp (e.g. a message's createTime) is passed through
  // unchanged: Date.toISOString() would cut microseconds to milliseconds, so
  // "after: <createTime>" would return that same message again.
  if (RFC3339.test(trimmed)) {
    if (Number.isNaN(new Date(trimmed).getTime())) throw new Error(`${field} is not a valid date: "${value}"`);
    return trimmed;
  }
  const dateOnly = trimmed.match(DATE_ONLY);
  const parsed = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : ISO_LIKE.test(trimmed)
      ? new Date(trimmed)
      : new Date(NaN);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${field} is not a valid date: "${value}". Use YYYY-MM-DD or an ISO 8601 date-time.`);
  }
  return parsed.toISOString();
}

/**
 * Build a messages.list filter from optional time bounds and thread.
 * @param opts Filter inputs.
 * @returns Filter string, or undefined when empty.
 */
function buildMessageFilter(opts: { after?: string; before?: string; thread?: string }): string | undefined {
  const parts: string[] = [];
  if (opts.after && opts.before && Date.parse(toRfc3339(opts.after, "after")) >= Date.parse(toRfc3339(opts.before, "before"))) {
    throw new Error(`"after" (${opts.after}) must be earlier than "before" (${opts.before}).`);
  }
  // Field and operator spelling as documented for spaces.messages.list.
  if (opts.after) parts.push(`create_time > "${toRfc3339(opts.after, "after")}"`);
  if (opts.before) parts.push(`create_time < "${toRfc3339(opts.before, "before")}"`);
  if (opts.thread) parts.push(`thread.name = ${opts.thread}`);
  return parts.length > 0 ? parts.join(" AND ") : undefined;
}

const PEOPLE_BATCH_LIMIT = 200; // people.getBatchGet maximum resourceNames per call
const NAME_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const NAME_CACHE_MAX = 5000;

/**
 * Resolves Chat user IDs ("users/123") to display names.
 *
 * With user authentication the Chat API often leaves sender.displayName empty,
 * so names are looked up through the People API (directory.readonly), batched
 * with people.getBatchGet (one call per 200 unique senders instead of one call
 * per message) and cached for the life of the process. If the scope was not
 * granted (403), lookups are disabled and the raw user ID is returned instead.
 * Email addresses are never requested or returned.
 */
class SenderResolver {
  private readonly cache = new Map<string, { name: string; expires: number }>();
  private disabled = false;

  /**
   * Look up any uncached user IDs. Failures degrade to returning user IDs.
   * @param auth OAuth client.
   * @param userNames Chat user resource names ("users/123").
   * @returns Void.
   */
  async prefetch(auth: OAuth2Client, userNames: Iterable<string>): Promise<void> {
    if (this.disabled) return;
    const now = Date.now();
    const missing = [...new Set(userNames)].filter((u) => {
      const hit = this.cache.get(u);
      return u.startsWith("users/") && (hit === undefined || hit.expires < now);
    });
    if (missing.length === 0) return;

    const people = google.people({ version: "v1", auth });
    for (let i = 0; i < missing.length; i += PEOPLE_BATCH_LIMIT) {
      const chunk = missing.slice(i, i + PEOPLE_BATCH_LIMIT);
      try {
        const response = await people.people.getBatchGet({
          resourceNames: chunk.map((u) => `people/${u.slice("users/".length)}`),
          personFields: "names"
        });
        for (const entry of response.data.responses ?? []) {
          const requested = entry.requestedResourceName ?? "";
          if (!requested.startsWith("people/")) continue;
          const userName = `users/${requested.slice("people/".length)}`;
          this.set(userName, entry.person?.names?.[0]?.displayName ?? userName);
        }
      } catch (error) {
        const status = (error as { response?: { status?: number } }).response?.status;
        if (status === 403) {
          this.disabled = true;
          logger.warn("[CHAT] People API lookup not permitted (directory.readonly missing?); senders shown as user IDs.");
          return;
        }
        // Transient or auth failure: leave uncached so a later call retries.
        logger.warn(`[CHAT] People API name lookup failed (status ${status ?? "n/a"}); senders shown as user IDs.`);
      }
    }
  }

  /**
   * Display name for a sender, from the message itself or the cache.
   * @param sender Chat message sender.
   * @returns Display name, or the user ID when unknown.
   */
  nameOf(sender: chat_v1.Schema$User | undefined | null): string {
    if (!sender) return "unknown";
    if (sender.displayName) return sender.displayName;
    const userName = sender.name ?? "";
    if (sender.type === "BOT") return `bot (${userName})`;
    return this.cache.get(userName)?.name ?? (userName || "unknown");
  }

  private set(userName: string, name: string): void {
    if (this.cache.size >= NAME_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(userName, { name, expires: Date.now() + NAME_CACHE_TTL_MS });
  }
}

/** Shared across tool calls so repeated senders cost no extra People API calls. */
const senderResolver = new SenderResolver();

/**
 * Shape a Chat API message into a compact summary.
 * @param message Raw Chat message.
 * @returns Message summary (sender names must already be prefetched).
 */
function toMessageSummary(message: chat_v1.Schema$Message): ChatMessageSummary {
  const cardNote = (message.cardsV2?.length ?? 0) > 0 ? "[card message] " : "";
  return {
    name: message.name ?? "",
    createTime: message.createTime ?? "",
    lastUpdateTime: message.lastUpdateTime ?? "",
    sender: senderResolver.nameOf(message.sender),
    thread: message.thread?.name ?? "",
    isThreadReply: message.threadReply === true,
    text: `${cardNote}${message.text ?? message.fallbackText ?? ""}`,
    attachments: (message.attachment ?? []).map((a) => a.contentName ?? a.name ?? "attachment")
  };
}

/**
 * Resolve sender names in one batch, then summarise the messages.
 * @param auth OAuth client.
 * @param messages Raw Chat messages.
 * @returns Message summaries.
 */
async function summarise(auth: OAuth2Client, messages: chat_v1.Schema$Message[]): Promise<ChatMessageSummary[]> {
  await senderResolver.prefetch(
    auth,
    messages
      .filter((m) => !m.sender?.displayName && m.sender?.type !== "BOT" && m.sender?.name)
      .map((m) => m.sender?.name ?? "")
  );
  return messages.map(toMessageSummary);
}

/**
 * Shape a Chat API space into a compact summary.
 * @param space Raw Chat space.
 * @returns Space summary.
 */
function toSpaceSummary(space: chat_v1.Schema$Space): ChatSpaceSummary {
  return {
    name: space.name ?? "",
    // DMs and most group chats have no display name, and naming them needs the
    // membership API (chat.memberships.readonly), which is not granted. Use
    // gchat_find_direct_message to locate a DM by person instead.
    displayName:
      space.displayName ||
      (space.spaceType === "DIRECT_MESSAGE"
        ? space.singleUserBotDm
          ? "(direct message with an app)"
          : "(direct message - use gchat_find_direct_message to find one by person)"
        : "(unnamed group chat)"),
    spaceType: space.spaceType ?? "",
    threaded: space.spaceThreadingState === "THREADED_MESSAGES",
    lastActiveTime: space.lastActiveTime ?? ""
  };
}

/**
 * Page through messages.list until maxResults or the end is reached.
 * pageSize is capped at the number still wanted, so when maxResults is hit the
 * returned nextPageToken points exactly at the first message not returned.
 * @param chat Chat client.
 * @param params Query parameters.
 * @returns Raw messages and the token for the next page, if any.
 */
async function fetchMessages(
  chat: chat_v1.Chat,
  params: { parent: string; filter?: string; orderBy: string; maxResults: number; pageToken?: string }
): Promise<{ messages: chat_v1.Schema$Message[]; nextPageToken: string | null }> {
  const messages: chat_v1.Schema$Message[] = [];
  let pageToken = params.pageToken;

  do {
    const response = await chat.spaces.messages.list({
      parent: params.parent,
      filter: params.filter,
      orderBy: params.orderBy,
      pageSize: Math.min(1000, params.maxResults - messages.length),
      pageToken
    });
    messages.push(...(response.data.messages ?? []));
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken && messages.length < params.maxResults);

  return { messages, nextPageToken: pageToken ?? null };
}

interface DmCandidate {
  person: string;
  userId: string;
  space: string | null;
  lastActiveTime: string;
}

/**
 * HTTP status of a googleapis error, if any.
 * @param error Thrown value.
 * @returns Status code or undefined.
 */
function httpStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } }).response?.status;
}

/**
 * Look up the DM space with one user. 404 means no DM exists yet.
 * @param chat Chat client.
 * @param userName "users/{id}" (or "users/{email}" alias with user auth).
 * @returns The DM space, or null when there is none.
 */
async function lookupDm(chat: chat_v1.Chat, userName: string): Promise<chat_v1.Schema$Space | null> {
  try {
    const response = await chat.spaces.findDirectMessage({ name: userName });
    return response.data;
  } catch (error) {
    const status = httpStatus(error);
    // 404: no DM with this user. 400: ID is not a Chat user (e.g. a shared
    // domain contact rather than a Workspace account).
    if (status === 404 || status === 400) return null;
    throw error;
  }
}

/**
 * Resolve a person to their DM space via People API directory search
 * (directory.readonly) + spaces.findDirectMessage (chat.spaces.readonly).
 * Email addresses are used only as lookup input and never returned.
 * @param chat Chat client.
 * @param auth OAuth client.
 * @param person Name, name prefix or email.
 * @param maxCandidates Maximum directory matches to check.
 * @returns Match result.
 */
async function findDirectMessage(
  chat: chat_v1.Chat,
  auth: OAuth2Client,
  person: string,
  maxCandidates: number
): Promise<Record<string, unknown>> {
  const isEmail = /^[^\s@]+@[^\s@]+$/.test(person);
  let directory: chat_v1.Schema$User[] = [];
  let directoryUnavailable = false;

  try {
    const people = google.people({ version: "v1", auth });
    const response = await people.people.searchDirectoryPeople({
      query: person,
      readMask: "names",
      sources: ["DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE", "DIRECTORY_SOURCE_TYPE_DOMAIN_CONTACT"],
      pageSize: maxCandidates
    });
    const seen = new Set<string>();
    for (const p of response.data.people ?? []) {
      const id = (p.resourceName ?? "").replace(/^people\//, "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      directory.push({ name: `users/${id}`, displayName: p.names?.[0]?.displayName ?? "(name not shared)" });
    }
  } catch (error) {
    if (httpStatus(error) !== 403) throw error;
    directoryUnavailable = true;
    directory = [];
  }

  if (directory.length === 0) {
    if (isEmail) {
      // With user auth, findDirectMessage accepts "users/{email}" as an alias,
      // so an email still works without the directory scope.
      const space = await lookupDm(chat, `users/${person}`);
      return space
        ? { found: true, space: space.name ?? "", person: "(matched by email)", lastActiveTime: space.lastActiveTime ?? "" }
        : { found: false, message: "No direct message exists with that email address (or it is not a Google Chat user)." };
    }
    return {
      found: false,
      message: directoryUnavailable
        ? "Directory search is not permitted (directory.readonly scope missing or blocked by the Workspace admin). Retry with the person's email address."
        : `No one in the Workspace directory matches "${person}". Try a different spelling, the first name only, or the email address.`
    };
  }

  const candidates: DmCandidate[] = await Promise.all(
    directory.map(async (user) => {
      const space = await lookupDm(chat, user.name ?? "");
      return {
        person: user.displayName ?? "",
        userId: user.name ?? "",
        space: space?.name ?? null,
        lastActiveTime: space?.lastActiveTime ?? ""
      };
    })
  );
  const withDm = candidates.filter((c) => c.space !== null);

  if (withDm.length === 1) {
    return { found: true, ...withDm[0], otherMatchesWithoutDm: candidates.length - 1 };
  }
  if (withDm.length > 1) {
    return {
      found: true,
      ambiguous: true,
      message: `${withDm.length} people matching "${person}" have a DM with you. Ask the user which one, or retry with a fuller name.`,
      candidates: withDm.sort((a, b) => Date.parse(b.lastActiveTime || "0") - Date.parse(a.lastActiveTime || "0"))
    };
  }
  return {
    found: false,
    message: `${candidates.length} directory match(es) for "${person}", but you have no direct message with any of them.`,
    candidates
  };
}

const spaceRef = z
  .string()
  .min(1)
  .describe('Space resource name ("spaces/AAAA..."), bare space ID, or a Google Chat URL');
const dateArg = (what: string): z.ZodOptional<z.ZodString> =>
  z.string().optional().describe(`Only messages created ${what} this date/time (e.g. "2026-11-17" or ISO 8601)`);

/**
 * Register all read-only Google Chat tools.
 * @param server MCP server instance.
 * @param auth Authenticated OAuth2 client.
 * @returns Void.
 */
export function registerChatTools(server: McpServer, auth: OAuth2Client): void {
  const chatClient = (authClient: OAuth2Client): chat_v1.Chat => google.chat({ version: "v1", auth: authClient });

  server.tool(
    "gchat_list_spaces",
    "List Google Chat spaces, group chats and DMs the signed-in user is a member of, most recently active first. Use nameContains to find a named space. DMs and most group chats have no name, so nameContains never matches them: to find a DM with a person use gchat_find_direct_message.",
    {
      nameContains: z
        .string()
        .optional()
        .describe("Case-insensitive substring of the space display name (does not match DMs, which have no name)"),
      spaceType: z.enum(["SPACE", "GROUP_CHAT", "DIRECT_MESSAGE"]).optional(),
      maxResults: z.number().int().min(1).max(500).default(50)
    },
    wrapTool(
      "gchat_list_spaces",
      async (input: { nameContains?: string; spaceType?: string; maxResults: number }, authClient: OAuth2Client) => {
        try {
          const chat = chatClient(authClient);
          const needle = input.nameContains?.toLowerCase();
          const matches: ChatSpaceSummary[] = [];
          let pageToken: string | undefined;

          do {
            const response = await chat.spaces.list({
              pageSize: 1000,
              pageToken
              // No server-side spaceType filter: in testing it silently dropped
              // inline-threaded spaces (179 of 421 SPACEs returned), so filter here.
            });
            for (const space of response.data.spaces ?? []) {
              if (input.spaceType && space.spaceType !== input.spaceType) continue;
              if (!needle || (space.displayName ?? "").toLowerCase().includes(needle)) {
                matches.push(toSpaceSummary(space));
              }
            }
            pageToken = response.data.nextPageToken ?? undefined;
          } while (pageToken);

          return matches
            .sort((a, b) => Date.parse(b.lastActiveTime || "0") - Date.parse(a.lastActiveTime || "0"))
            .slice(0, input.maxResults);
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );

  server.tool(
    "gchat_get_space",
    "Get details of one Google Chat space (name, type, description, threading, last activity).",
    { space: spaceRef },
    wrapTool(
      "gchat_get_space",
      async (input: { space: string }, authClient: OAuth2Client) => {
        try {
          const response = await chatClient(authClient).spaces.get({ name: normaliseSpaceName(input.space) });
          return {
            ...toSpaceSummary(response.data),
            description: response.data.spaceDetails?.description ?? "",
            guidelines: response.data.spaceDetails?.guidelines ?? "",
            createTime: response.data.createTime ?? ""
          };
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );

  server.tool(
    "gchat_list_messages",
    "List messages in a Google Chat space, optionally within a date range. Returns newest first by default; pass nextPageToken back as pageToken for more (keep space/after/before/order unchanged when paging).",
    {
      space: spaceRef,
      after: dateArg("after"),
      before: dateArg("before"),
      order: z.enum(["newest", "oldest"]).default("newest"),
      maxResults: z.number().int().min(1).max(500).default(50),
      pageToken: z.string().optional()
    },
    wrapTool(
      "gchat_list_messages",
      async (
        input: { space: string; after?: string; before?: string; order: "newest" | "oldest"; maxResults: number; pageToken?: string },
        authClient: OAuth2Client
      ) => {
        try {
          const { messages, nextPageToken } = await fetchMessages(chatClient(authClient), {
            parent: normaliseSpaceName(input.space),
            filter: buildMessageFilter({ after: input.after, before: input.before }),
            orderBy: input.order === "newest" ? "create_time DESC" : "create_time ASC",
            maxResults: input.maxResults,
            pageToken: input.pageToken
          });

          const summaries = await summarise(authClient, messages);
          return { count: summaries.length, nextPageToken, messages: summaries };
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );

  server.tool(
    "gchat_get_thread",
    'Get every message in one Google Chat thread, oldest first. Use the "thread" value from a listed message.',
    {
      thread: z.string().min(1).describe('Thread resource name, e.g. "spaces/AAAA/threads/BBBB"'),
      maxResults: z.number().int().min(1).max(1000).default(200)
    },
    wrapTool(
      "gchat_get_thread",
      async (input: { thread: string; maxResults: number }, authClient: OAuth2Client) => {
        try {
          const thread = normaliseThreadName(input.thread);
          const { messages, nextPageToken } = await fetchMessages(chatClient(authClient), {
            parent: normaliseSpaceName(thread),
            filter: buildMessageFilter({ thread }),
            orderBy: "create_time ASC",
            maxResults: input.maxResults
          });

          const summaries = await summarise(authClient, messages);
          return { thread, count: summaries.length, truncated: nextPageToken !== null, messages: summaries };
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );

  server.tool(
    "gchat_get_message",
    'Get one Google Chat message by resource name ("spaces/AAAA/messages/BBBB").',
    { name: z.string().min(1) },
    wrapTool(
      "gchat_get_message",
      async (input: { name: string }, authClient: OAuth2Client) => {
        try {
          const match = input.name.trim().match(/spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+/);
          if (!match) throw new Error(`Unrecognised message name: "${input.name}"`);
          const response = await chatClient(authClient).spaces.messages.get({ name: match[0] });
          return (await summarise(authClient, [response.data]))[0];
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );

  server.tool(
    "gchat_search_messages",
    "Search message text in one Google Chat space (case-insensitive; every word in the query must appear). Scans recent messages newest-first up to maxScan, so narrow with after/before for older history.",
    {
      space: spaceRef,
      query: z.string().trim().min(1, "query must contain at least one word"),
      after: dateArg("after"),
      before: dateArg("before"),
      maxScan: z.number().int().min(1).max(5000).default(1000),
      maxResults: z.number().int().min(1).max(200).default(50)
    },
    wrapTool(
      "gchat_search_messages",
      async (
        input: { space: string; query: string; after?: string; before?: string; maxScan: number; maxResults: number },
        authClient: OAuth2Client
      ) => {
        try {
          const words = input.query.toLowerCase().split(/\s+/).filter((w) => w.length > 0);
          const chat = chatClient(authClient);
          const parent = normaliseSpaceName(input.space);
          const filter = buildMessageFilter({ after: input.after, before: input.before });
          const hits: chat_v1.Schema$Message[] = [];
          let scanned = 0;
          let pageToken: string | undefined;
          let stoppedEarly = false;

          // Page by page so the scan stops as soon as maxResults hits are found,
          // instead of always downloading maxScan messages first.
          do {
            const response = await chat.spaces.messages.list({
              parent,
              filter,
              orderBy: "create_time DESC",
              pageSize: Math.min(1000, input.maxScan - scanned),
              pageToken
            });
            const page = response.data.messages ?? [];
            pageToken = response.data.nextPageToken ?? undefined;

            for (let i = 0; i < page.length; i++) {
              scanned++;
              const haystack = `${page[i].text ?? ""} ${page[i].fallbackText ?? ""}`.toLowerCase();
              if (words.every((w) => haystack.includes(w))) {
                hits.push(page[i]);
                if (hits.length >= input.maxResults) {
                  stoppedEarly = i < page.length - 1 || pageToken !== undefined;
                  break;
                }
              }
            }
          } while (pageToken && scanned < input.maxScan && hits.length < input.maxResults);

          const summaries = await summarise(authClient, hits);
          return {
            scanned,
            // True when older messages in the range were not checked (maxScan or
            // maxResults reached). Narrow with after/before or raise maxScan.
            moreHistoryNotScanned: stoppedEarly || (pageToken !== undefined && hits.length < input.maxResults),
            count: summaries.length,
            messages: summaries
          };
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );

  server.tool(
    "gchat_find_direct_message",
    "Find the 1:1 direct-message space with a person, by name (or email). DMs have no name in gchat_list_spaces, so use this for requests like \"my DM with Alex\". Resolves the person in your Workspace directory, then returns the DM space to pass to gchat_list_messages / gchat_search_messages. If several people match, all are returned so you can ask the user which one.",
    {
      person: z
        .string()
        .min(1)
        .describe('Person\'s name or name prefix (e.g. "Alex" or "Alex Morgan"), or their email address'),
      maxCandidates: z.number().int().min(1).max(25).default(10).describe("Maximum directory matches to check")
    },
    wrapTool(
      "gchat_find_direct_message",
      async (input: { person: string; maxCandidates: number }, authClient: OAuth2Client) => {
        try {
          return await findDirectMessage(chatClient(authClient), authClient, input.person.trim(), input.maxCandidates);
        } catch (error) {
          throw normaliseError(error);
        }
      },
      auth
    )
  );
}
