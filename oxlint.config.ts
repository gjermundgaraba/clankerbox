import { config } from "@clanker-stuff/oxlint-config";

const adapterPackages = [
  "^node:(?!sqlite)",
  "^effect(/(encoding|http|process|socket))?$",
  "^@effect/platform-node/",
  "^@gjermundgaraba/clankerbox-sdk$",
  "^@clankerbox/host-contract/traits$",
];

const adapterBecause =
  "an adapter imports the domain files, platform's shared process.ts and archives, its own subfolder and the runtime traits it states; never the host contract's API, composition/ or another adapter";

const claimFiles = "apps/host/src/platform/{boat,boxd}/claims.ts";

const runtimeImports = [
  "^\\./[a-z-]+\\.ts$",
  "^\\.\\./process\\.ts$",
  "^\\.\\./archives/archives\\.ts$",
  "^\\.\\./\\.\\./[a-z-]+\\.ts$",
  ...adapterPackages,
];

const domainImports = [
  "^\\./[a-z-]+\\.ts$",
  "^effect$",
  "^effect/(encoding|socket)$",
  "^@gjermundgaraba/clankerbox-sdk/session-http$",
  "^@gjermundgaraba/clankerbox-sdk$",
  "^@clankerbox/host-contract(/traits)?$",
];

const compositionImports = [
  "^@gjermundgaraba/clankerbox-sdk/session-http$",
  "^@gjermundgaraba/clankerbox-sdk/node$",
  "^node:",
  "^@effect/platform-node/",
  "^@clankerbox/serving(/callers)?$",
  "^@gjermundgaraba/clankerbox-sdk$",
  "^@gjermundgaraba/effect-actions/",
  "^effect(/[a-z]+)?$",
];

const localModule = "^\\.\\.?/(?!tests/)[a-z-]+";

const nodeAdapters = ["forward", "session", "exec", "files", "terminal"];
const nodeModules = ["node", ...nodeAdapters];
const nodeSdk = nodeModules.map((name) => `packages/sdk/src/${name}.ts`);

export default config({
  jsPlugins: [{ name: "fence", specifier: "./tools/lint-fence/src/index.ts" }],
  testBlocks: ["it", "it.effect", "it.live", "it.prop", "it.effect.prop"],
  overrides: [
    {
      files: [
        "apps/host/src/exec.ts",
        "apps/host/src/guest.ts",
        "apps/host/tests/exec-cases.ts",
        "apps/host/tests/fake-runtime.ts",
      ],
      rules: { "no-template-curly-in-string": "off" },
    },
    {
      files: ["packages/sdk/src/index.ts"],
      rules: { "oxc/no-barrel-file": "off" },
    },
    {
      files: [
        "apps/cli/src/main.ts",
        "apps/host/src/main.ts",
        "apps/host/tests/serving.ts",
        "apps/server/src/main.ts",
        "apps/server/tests/serve.ts",
      ],
      rules: { "fence/no-manual-run": "off" },
    },
    {
      excludeFiles: ["apps/host/src/main.ts"],
      files: ["apps/host/src/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: domainImports,
            because:
              "a host domain file imports only other domain files, effect, the SDK and the host contract; platform/, Node and effect/process are for composition/",
          },
        ],
      },
    },
    {
      excludeFiles: [
        "apps/server/src/chart.ts",
        "apps/server/src/*-chart.ts",
        "apps/server/src/hosts.ts",
        "apps/server/src/main.ts",
      ],
      files: ["apps/server/src/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              ...domainImports,
              "^@gjermundgaraba/clankerbox-sdk/terminal-hold$",
              "^@gjermundgaraba/effect-actions/Action$",
            ],
            because:
              "a server domain file imports only other domain files, effect, the SDK, the host contract and effect-actions' Action, for its built-in errors; a host is reached through hosts.ts, and platform/ and Node's own modules are for composition/",
          },
        ],
      },
    },
    {
      files: ["apps/server/src/chart.ts", "apps/server/src/*-chart.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: ["^xstate$", "^\\./chart\\.ts$", "^\\./[a-z-]+-chart\\.ts$"],
            allowTypes: ["^\\./store\\.ts$", "^\\./hosts\\.ts$"],
            because:
              "a chart is a pure function run inside the SQLite write: it imports xstate, other charts and the store's and hosts' types, and what else it needs rides on the event",
          },
        ],
        "fence/no-impure": "error",
      },
    },
    {
      files: ["apps/server/src/hosts.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              "^effect$",
              "^effect/http$",
              "^@gjermundgaraba/clankerbox-sdk/session-http$",
              "^@gjermundgaraba/clankerbox-sdk$",
              "^@clankerbox/host-contract$",
              "^@gjermundgaraba/effect-actions/",
            ],
            because:
              "hosts.ts is the one file that calls a host, over the host contract",
          },
        ],
      },
    },
    {
      files: ["apps/server/src/platform/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              "^\\.\\./[a-z-]+\\.ts$",
              "^node:sqlite$",
              "^node:crypto$",
              "^@clankerbox/host-contract$",
              "^@gjermundgaraba/clankerbox-sdk$",
              "^effect$",
            ],
            because:
              "the server's adapter is its Store, which is the one place state lives",
          },
        ],
      },
    },
    {
      files: ["apps/server/src/composition/*.ts", "apps/server/src/main.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              `${localModule}(/[a-z-]+)?\\.ts$`,
              ...compositionImports,
              "^@gjermundgaraba/clankerbox-sdk/forward$",
            ],
            because:
              "server composition assembles the server's own files over Node, Effect, the SDK and serving; it reaches a host only over the network, and another app or a test-only dependency never ships in the server",
          },
        ],
      },
    },
    {
      files: ["packages/host-contract/src/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              "^\\./[a-z-]+\\.ts$",
              "^effect$",
              "^@gjermundgaraba/clankerbox-sdk$",
              "^@gjermundgaraba/effect-actions/",
            ],
            because:
              "the host contract is the schemas, actions and runtime traits the server and the host share alone; it serves nothing",
          },
        ],
      },
    },
    {
      files: ["packages/serving/src/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              "^@gjermundgaraba/clankerbox-sdk/node$",
              "^\\./[a-z-]+\\.ts$",
              "^node:(crypto|fs|http|http2|https|net|stream)$",
              "^@effect/platform-node/(NodeHttpClient|NodeHttpServer|NodeSocket)$",
              "^effect$",
              "^effect/(http|socket)$",
              "^@gjermundgaraba/clankerbox-sdk/session-http$",
              "^@gjermundgaraba/clankerbox-sdk$",
              "^@gjermundgaraba/effect-actions/Action$",
            ],
            because:
              "serving connects hosts to the guarded control plane over Node HTTP; neither a runtime nor the host contract belongs here",
          },
        ],
      },
    },
    {
      files: ["apps/host/src/composition/*.ts", "apps/host/src/main.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              `${localModule}(/[a-z-]+){0,2}\\.ts$`,
              "^@clankerbox/host-contract$",
              ...compositionImports,
            ],
            because:
              "host composition assembles the host's own files over Node, Effect, the SDK, the host contract and serving; another app or a test-only dependency never ships in the host",
          },
        ],
      },
    },
    {
      files: ["apps/host/src/platform/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              "^\\./process\\.ts$",
              "^\\.\\./[a-z-]+\\.ts$",
              ...adapterPackages,
            ],
            because: adapterBecause,
          },
        ],
      },
    },
    {
      excludeFiles: [
        "apps/host/src/platform/archives/store.ts",
        claimFiles,
        "apps/host/src/platform/boxd/{api,exec,wire,protocol}.ts",
      ],
      files: ["apps/host/src/platform/*/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: runtimeImports,
            because: adapterBecause,
          },
        ],
      },
    },
    {
      files: [claimFiles],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [...runtimeImports, "^node:sqlite$"],
            because: "only a runtime's claim store owns its SQLite file",
          },
        ],
      },
    },
    {
      files: ["apps/host/src/platform/boxd/{api,exec,wire,protocol}.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [...runtimeImports, "^@grpc/(grpc-js|proto-loader)$"],
            because: "the Boxd adapter speaks the provider's gRPC protocol",
          },
        ],
      },
    },
    {
      files: ["apps/host/src/platform/archives/store.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [...runtimeImports, "^@aws-sdk/client-s3$"],
            because: "the archive transport alone imports the S3 client",
          },
        ],
      },
    },
    {
      excludeFiles: ["apps/cli/src/main.ts"],
      files: ["apps/cli/src/**/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              `${localModule}(/[a-z-]+)?\\.ts$`,
              "^effect$",
              "^effect/(cli|encoding|http|process|socket)$",
              "^@gjermundgaraba/clankerbox-sdk/node$",
              "^@gjermundgaraba/clankerbox-sdk$",
            ],
            because:
              "a command imports effect, the SDK and its siblings; a client knows the control plane's contract, never a host's, and Node and @effect/platform-node are for main.ts",
          },
        ],
      },
    },
    {
      files: ["apps/cli/src/main.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              "^@gjermundgaraba/clankerbox-sdk/(node|forward)$",
              "^\\./[a-z-]+(/[a-z-]+)?\\.ts$",
              "^node:",
              "^@effect/platform-node/",
              "^@gjermundgaraba/clankerbox-sdk$",
              "^effect(/[a-z]+)?$",
            ],
            because:
              "the CLI's entry runs its commands over Node, Effect and the SDK; the server and other test-only dependencies never ship in the CLI",
          },
        ],
      },
    },
    {
      files: nodeSdk,
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              `^\\./(api|client|errors|guest-options|holds|resources|session-http|${nodeAdapters.join("|")})\\.ts$`,
              "^effect$",
              "^@gjermundgaraba/clankermux/proto$",
              "^@effect/platform-node/(NodeHttpClient|NodeSocket|NodeSink|NodeStream)$",
              "^node:(fs|http2|net|path|stream|tls)$",
              "^effect/socket$",
            ],
            because:
              "./node is the client over Node's HTTP and session transports; serving goes in @clankerbox/serving",
          },
        ],
      },
    },
    {
      excludeFiles: nodeSdk,
      files: ["packages/sdk/src/**/*.ts"],
      rules: {
        "fence/allowed-imports": [
          "error",
          {
            allow: [
              `^\\./(?!(${nodeModules.join("|")})\\.ts$)[a-z-]+\\.ts$`,
              "^\\.\\./package\\.json$",
              "^effect$",
              "^effect/(encoding|http|socket)$",
              "^@gjermundgaraba/effect-actions/",
            ],
            because:
              "the SDK's . entry runs anywhere; the Node transport and its session adapter stay behind ./node",
          },
        ],
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "effect/http",
                allowImportNames: [
                  "HttpClient",
                  "HttpClientError",
                  "HttpClientRequest",
                  "HttpIncomingMessage",
                ],
                message:
                  "The SDK publishes no server code: serving goes in @clankerbox/serving.",
              },
            ],
          },
        ],
        "no-restricted-globals": [
          "error",
          {
            message: "The SDK's . entry runs anywhere: use Uint8Array.",
            name: "Buffer",
          },
          {
            message: "The SDK's . entry runs anywhere: take it as input.",
            name: "process",
          },
        ],
      },
    },
  ],
  rules: { "fence/no-manual-run": "error" },
});
