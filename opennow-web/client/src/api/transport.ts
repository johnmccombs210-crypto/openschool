export class BrowserTransportError extends Error {
  constructor(message: string, readonly requestUrl?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BrowserTransportError";
  }
}

export async function smartFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const requestUrl = input instanceof Request
    ? input.url
    : input instanceof URL
      ? input.toString()
      : input;
  try {
    return await fetch(input, {
      ...init,
      credentials: "omit",
      mode: "cors",
    });
  } catch (error) {
    if (error instanceof TypeError) {
      throw new BrowserTransportError(
        `The browser could not read this cross-origin response${typeof requestUrl === "string" ? ` from ${requestUrl}` : ""}. The provider may block CORS for static clients.`,
        typeof requestUrl === "string" ? requestUrl : undefined,
        { cause: error },
      );
    }
    throw error;
  }
}
