/** The query parameter that holds a token in a cable URL: cabby-rails' default jwt_param. */
export const TOKEN_PARAM = "jid";

export interface PageTokenOptions {
  /** The page to load (default: the current one). */
  url?: string;
  /** The query parameter of the action-cable-url meta tag that holds the token (default "jid"). */
  param?: string;
}

/**
 * A refreshToken function: loads the page again in the background and reads the new token from
 * its cabby-token meta tag, else from the query of its action-cable-url meta tag.
 */
export function tokenFromPage({ url, param = TOKEN_PARAM }: PageTokenOptions = {}): () => Promise<string | undefined> {
  return async () => {
    const res = await fetch(url ?? location.href, { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const page = new DOMParser().parseFromString(await res.text(), "text/html");
    const meta = (name: string) => page.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;
    const cable = meta("action-cable-url");
    return meta("cabby-token") ?? (cable && new URL(cable, location.href).searchParams.get(param)) ?? undefined;
  };
}
