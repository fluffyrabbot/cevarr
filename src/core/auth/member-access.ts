/** What a member may open besides the public pages. Everything else is the admin's. */
const MEMBER_ROUTES: ReadonlySet<string> = new Set([
  "GET /requests",
  "GET /requests/search",
  "POST /requests",
  "POST /requests/withdraw",
  "GET /account",
  "POST /account/password",
  "POST /account/logout",
  "POST /account/notifications",
  "POST /account/notifications/test",
  "POST /account/push",
  "POST /account/push/remove",
  "POST /account/push/test",
  "GET /sw.js",
  "POST /logout",
]);

/** The pictures beside the titles a member finds or asked for. */
const MEMBER_PICTURES = /^\/(?:posters\/w\d+\/[\dA-Za-z]+\.(?:jpg|png)|books\/covers\/\d+|music\/covers\/[\da-f-]+)$/u;

/** Where a member lands after signing in. */
export const MEMBER_HOME = "/requests";

export function memberMayOpen(method: string, pathname: string): boolean {
  return MEMBER_ROUTES.has(`${method} ${pathname}`) || (method === "GET" && MEMBER_PICTURES.test(pathname));
}
