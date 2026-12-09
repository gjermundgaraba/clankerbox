import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { Layer } from "effect";

import * as Client from "./client.ts";
import type { Invalid } from "./errors.ts";

/**
 * The client over Node's `http`. It is in `./node`, apart from `.`, so an app that brings its own
 * `HttpClient` never loads `@effect/platform-node`.
 */
export const layer = (
  url: string,
  options?: Client.Options
): Layer.Layer<Client.Client, Invalid> =>
  Client.layer(url, options).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
