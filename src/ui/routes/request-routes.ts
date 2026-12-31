/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import { findMember, listMembers } from "../../core/auth/members";
import type { Member } from "../../core/auth/members";
import { requestSession } from "../../core/auth/request-session";
import { readCoreSettings } from "../../core/core-settings";
import { redirectTo } from "../../core/errors";
import { isLibraryModule } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { Logger } from "../../core/logging";
import { notifyMemberRequestRefused } from "../../core/notifications/members";
import { createApproval } from "../../core/requests/approval";
import type { Approval, Picked } from "../../core/requests/approval";
import { createRequests } from "../../core/requests/requests";
import type { AskResult, OpenRequest, Requests } from "../../core/requests/requests";
import type { RequestSource, RequestSources } from "../../core/requests/types";
import type { PublishEvent } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { htmlPage, registerRequestCount } from "../layout";
import { memberPage } from "../member-layout";
import { MAX_REASON_LENGTH, openRequestsPage } from "./open-request-views";
import { MAX_QUERY_LENGTH, requestsCard, resultsCard, searchCard, searchFailedCard } from "./request-views";
import { formValue } from "./responses";

export interface RequestRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly requestSources?: RequestSources;
  readonly publish?: PublishEvent;
  readonly notifier?: Parameters<typeof notifyMemberRequestRefused>[0]["notifier"];
  readonly webPush?: Parameters<typeof notifyMemberRequestRefused>[0]["webPush"];
}

const MAX_RESULTS = 30;

const NOT_ADDED: Readonly<Record<Exclude<AskResult, "added" | "limit">, string>> = {
  mine: "You asked for it already.",
  asked: "Someone asked for it already.",
  ready: "It is in the library already.",
  downloading: "It is downloading already.",
  searching: "It is being looked for already.",
  upcoming: "It is in the library already, and not yet released.",
};

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/requests", { type, message });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RequestTools {
  readonly sources: RequestSources;
  readonly requests: Requests;
  readonly approval: Approval;
}

function toolsFor({ db, logger, settings, requestSources }: RequestRoutesDeps): RequestTools {
  const sources: RequestSources = requestSources ?? new Map<LibraryModule, RequestSource>();
  const requests = createRequests({ db, settings, sources });
  return { sources, requests, approval: createApproval({ db, logger, sources, requests }) };
}

/** For a member who needs no approval. When adding fails, the request waits for the admin after all. */
async function approveAtOnce(
  { requests, approval }: RequestTools,
  member: Member | null,
  asked: Pick<OpenRequest, "library" | "providerId">,
): Promise<boolean> {
  const request = requests
    .waiting()
    .find(({ library, providerId }) => library === asked.library && providerId === asked.providerId);
  if (request === undefined || member?.autoApprove !== true) {
    return false;
  }
  const { ok } = await approval.approve(request);
  return ok;
}

interface MemberActions {
  readonly list: (userId: string) => Response;
  readonly search: (userId: string, request: Request) => Promise<Response>;
  readonly ask: (userId: string, request: Request) => Promise<Response>;
  readonly withdraw: (userId: string, request: Request) => Promise<Response>;
}

function tooMany(most: number): Response {
  return back(
    "error",
    `No more than ${String(most)} of your requests can wait at once. Withdraw one, or wait for the admin.`,
  );
}

function memberActions({ db, logger, settings, publish }: RequestRoutesDeps, tools: RequestTools): MemberActions {
  const { sources, requests } = tools;
  const show = (body: string): Response => memberPage(body, { title: "Requests", active: "/requests", settings });
  const chosen = (value: string | null): readonly [LibraryModule, RequestSource] | null => {
    const source = isLibraryModule(value) ? sources.get(value) : undefined;
    return isLibraryModule(value) && source !== undefined ? [value, source] : null;
  };

  async function search(userId: string, request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const query = (searchParams.get("query") ?? "").trim().slice(0, MAX_QUERY_LENGTH);
    const choice = chosen(searchParams.get("library"));
    if (choice === null || query === "") {
      return redirectTo("/requests");
    }
    const [library, source] = choice;
    const form = searchCard(sources, { library, query });
    try {
      const hits = await source.search(query);
      const found = hits
        .slice(0, MAX_RESULTS)
        .map((hit) => ({ hit, taken: requests.taken(userId, library, hit.providerId) }));
      return show(`${form}${resultsCard({ library, query }, found)}`);
    } catch (error) {
      logger.error("request search failed", { library, error: messageOf(error) });
      return show(`${form}${searchFailedCard(library)}`);
    }
  }

  async function ask(userId: string, request: Request): Promise<Response> {
    const form = await request.formData();
    const choice = chosen(formValue(form, "library"));
    if (choice === null) {
      return back("error", "That kind of title cannot be asked for.");
    }
    const [library, source] = choice;
    let title;
    try {
      title = await source.lookup(formValue(form, "providerId") ?? "");
    } catch (error) {
      logger.error("requested title not read", { library, error: messageOf(error) });
      return back("error", "The title could not be looked up. Try again later.");
    }
    if (title === null) {
      return back("error", "That title was not found.");
    }
    const result = requests.ask(userId, library, title);
    if (result === "added") {
      logger.info("title requested", { library, title: title.title });
      const member = findMember(db, userId);
      const approved = await approveAtOnce(tools, member, { library, providerId: title.providerId });
      publish?.("request.made", {
        library,
        title: title.title,
        year: title.year,
        member: member?.username ?? "A member",
        approved,
      });
      return back(
        "success",
        approved ? `You asked for ${title.title}, and it is approved.` : `You asked for ${title.title}.`,
      );
    }
    if (result === "limit") {
      return tooMany(readCoreSettings(settings).openRequests);
    }
    return back("info", NOT_ADDED[result]);
  }

  return {
    list: (userId) =>
      show(`${searchCard(sources)}${requestsCard(requests.listOf(userId), readCoreSettings(settings).timezone)}`),
    search,
    ask,
    withdraw: async (userId, request): Promise<Response> => {
      const form = await request.formData();
      return requests.withdraw(userId, Number(formValue(form, "id")))
        ? back("success", "The request is off your list.")
        : back("error", "That request can no longer be withdrawn.");
    },
  };
}

function gone(): Response {
  return back("error", "That request is no longer waiting.");
}

interface AdminActions {
  readonly list: () => Response;
  readonly approve: (id: number, picked: Picked) => Promise<Response>;
  readonly refuse: (id: number, reason: string) => Response;
}

function adminActions(
  { db, settings, logger, notifier, webPush }: RequestRoutesDeps,
  { requests, approval }: RequestTools,
): AdminActions {
  const find = (id: number): OpenRequest | undefined => requests.waiting().find((entry) => entry.id === id);
  return {
    list: () =>
      htmlPage(
        openRequestsPage({
          requests: requests.waiting(),
          timezone: readCoreSettings(settings).timezone,
          choicesFor: approval.choicesFor,
        }),
        { title: "Requests", active: "/requests", settings, subtitle: "What members ask for" },
      ),
    approve: async (id, picked): Promise<Response> => {
      const request = find(id);
      if (request === undefined) {
        return gone();
      }
      const outcome = await approval.approve(request, picked);
      return outcome.ok
        ? back("success", [`${request.title} is approved.`, outcome.note ?? ""].join(" ").trim())
        : back("error", `${request.title} was not added. ${outcome.reason}`);
    },
    refuse: (id, reason): Response => {
      const request = find(id);
      if (request === undefined) {
        return gone();
      }
      const trimmedReason = reason.trim().slice(0, MAX_REASON_LENGTH);
      requests.decide(id, trimmedReason);
      logger.info("request refused", { library: request.library, title: request.title });
      notifyMemberRequestRefused({ db, settings, logger, notifier, webPush }, request, trimmedReason);
      return back("success", `${request.title} is refused. ${request.member} sees it on the own list.`);
    },
  };
}

export function withRequestRoutes(app: AnyElysia, deps: RequestRoutesDeps): AnyElysia {
  const tools = toolsFor(deps);
  const actions = memberActions(deps, tools);
  const admin = adminActions(deps, tools);
  const inUse = (): boolean => tools.sources.size > 0 && listMembers(deps.db).length > 0;
  registerRequestCount(deps.settings, () => (inUse() ? tools.requests.waiting().length : null));
  /** The admin adds titles directly, so asking is for members only. */
  const forMember =
    (
      act: (userId: string, request: Request) => Response | Promise<Response>,
      others = (): Response => redirectTo("/"),
    ) =>
    async ({ request }: { readonly request: Request }): Promise<Response> => {
      const session = requestSession(deps.db, request);
      if (session?.role !== "member") {
        return others();
      }
      const response = await act(session.userId, request);
      return response;
    };
  const askFor = forMember(actions.ask);
  return (app as Elysia)
    .get(
      "/requests",
      forMember(actions.list, () => (inUse() ? admin.list() : redirectTo("/"))),
    )
    .get("/requests/search", forMember(actions.search))
    .post("/requests", async ({ request, server }): Promise<Response> => {
      // Reading the details can take longer than the server keeps a silent request open.
      server?.timeout(request, 0);
      const response = await askFor({ request });
      return response;
    })
    .post("/requests/withdraw", forMember(actions.withdraw))
    .post("/requests/:id/approve", async ({ params, request, server }): Promise<Response> => {
      server?.timeout(request, 0);
      const form = await request.formData();
      const response = await admin.approve(Number(params.id), {
        rootFolderId: Number(formValue(form, "rootFolderId")),
        qualityProfileId: Number(formValue(form, "qualityProfileId")),
      });
      return response;
    })
    .post("/requests/:id/refuse", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      return admin.refuse(Number(params.id), formValue(form, "reason") ?? "");
    });
}
