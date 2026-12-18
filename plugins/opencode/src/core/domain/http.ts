export interface HttpRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | FormData;
}

export interface HttpResponse {
  readonly status: number;
  readonly text: string;
}

export const isOk = (response: HttpResponse): boolean => response.status >= 200 && response.status < 300;
