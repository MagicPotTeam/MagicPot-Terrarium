# Security Model

## Trust boundaries

MagicPot is a desktop application, so the most important boundary is not between a remote server and a browser tab; it is between unprivileged renderer UI code and privileged local capabilities in the Electron main process.

| Boundary                | Trusted side                  | Less-trusted side                                           | Rule                                                                                                                    |
| ----------------------- | ----------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Renderer to preload     | Preload bridge                | React renderer code and DOM events                          | Expose a small, typed API surface through `contextBridge`; do not expose raw Node.js or Electron modules.               |
| Preload to main         | Main-process services         | IPC requests                                                | Route requests through `shared/api` service contracts and validate high-risk inputs in main.                            |
| Main to local system    | OS/files/subprocesses/network | User-controlled paths, URLs, models, workflows, plugin data | Normalize and validate paths, URLs, commands, and payload sizes before privileged operations.                           |
| Open to private wrapper | Public extension contracts    | Private Codex/Tripo implementations                         | Open code must not import private modules; private behavior enters through extension registries or package-time inputs. |

## Process responsibilities

- `renderer` owns UI state, rendering, and user interaction. It must not directly import main-process implementations or Node-only modules.
- `preload` constructs the typed IPC client and exposes controlled bridge objects.
- `shared` defines service contracts and transport-neutral helpers.
- `main` owns privileged operations: filesystem access, shell integration, subprocess management, ComfyUI communication, LLM provider calls, MCP runtime, local proxy servers, and external desktop bridges.

## IPC security posture

Renderer input is not trusted just because it comes from this application. Treat IPC requests as a local privilege boundary.

High-risk request fields include:

- filesystem paths and filenames;
- URLs opened or fetched by main;
- shell/external-open targets;
- subprocess commands and arguments;
- ComfyUI workflow JSON, upload payloads, and output paths;
- LLM profile IDs, provider credentials, and remote-fetch options;
- bridge targets for Adobe, Photoshop, Figma, DCC tools, and MCP.

When adding or changing an IPC service:

1. Define the request/response types in `shared/api`.
2. Prefer explicit request objects over positional primitive parameters for new methods.
3. Validate high-risk fields in the main process before using privileged APIs.
4. Return structured, user-actionable errors where possible.
5. Avoid putting secrets, stack traces, full local paths, or large binary payloads into renderer-visible errors unless the user explicitly needs them.

## Runtime validation and error model

The shared helper `packages/app/src/shared/api/apiUtils/serviceValidation.ts` provides the current validation and error-governance primitives:

- `validateServiceValue` accepts Zod-style `safeParse` validators, `parse` validators, predicate validators, or transform validators.
- `withServiceValidation` wraps unary handlers.
- `withServerStreamingValidation` wraps streaming handlers and validates emitted data before forwarding it.
- `ServiceError` and `ServiceValidationError` provide stable `code`, `message`, and optional JSON `payload` fields.
- `serializeServiceError` converts unknown errors into IPC-safe transport errors.

Streaming IPC errors use the same shape via `ServerStreamingError`:

```ts
{
  message: string
  code?: string
  payload?: JsonDict
}
```

Representative high-risk service validation is applied to shell/download/install request objects in `ShellSvcImpl`. Additional high-risk services should adopt the same helpers incrementally as they are touched.

## High-risk service guidance

| Service                                          | Risk                                                                                     | Required care                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `svcFs`                                          | Reads/writes user files and app artifacts.                                               | Resolve paths, avoid path traversal in generated filenames, do not expose arbitrary recursive deletes. |
| `svcShell`                                       | Opens external targets, downloads files, installs Git repositories, creates directories. | Validate URLs, sanitize path segments, resolve output directories, and reject empty request fields.    |
| `svcComfy`                                       | Talks to ComfyUI, uploads images/masks, retrieves outputs.                               | Validate workflow payloads and file references; do not expose internal runtime paths unnecessarily.    |
| `svcLLMProxy`                                    | Uses provider credentials and may stream model output.                                   | Keep secrets in main/config; validate profile IDs and provider routing; support aborts.                |
| `svcDccBridge`, `svcPhotoshop`, `svcAdobeBridge` | Sends local assets to external applications.                                             | Validate source paths, target formats, bridge context, and user intent.                                |
| MCP runtime/services                             | May execute external tool capabilities.                                                  | Register allowed tools explicitly and enforce tool access policy before execution.                     |

## Extension security

Extension API v1 is a package-time trusted extension seam, not an untrusted marketplace plugin API. Private or downstream extensions still need to respect these rules:

- Main extensions may access privileged credentials and provider clients.
- Renderer extensions must not receive secrets directly.
- Shared extensions must stay deterministic and free of main-process side effects.
- Extension services must define typed shared API contracts and use the same IPC validation/error conventions.
- Open source files must depend only on extension abstractions, never on private implementation modules.

## Secrets and release assets

Do not commit secrets, tokens, signing certificates, local `.env` files, model checkpoints, generated logs, user-data directories, or runtime caches. Maintainer release workflows may require credentials that are intentionally absent from public source checkouts.

## Model keys and ComfyUI

A workflow that asks a model does not give ComfyUI the model key: ComfyUI gets the address of a relay on `127.0.0.1` and a passphrase that works while the task runs. Where that is not possible, the key is sent only with the user's consent, given in the window of MagicPot. A model node with its result locked (`is_locked: enable`) gets the same address and passphrase every time, so that ComfyUI does not ask the model again; after MagicPot is restarted the relay has a new address, and a locked node asks the model once more.

A ComfyUI that is given a key writes it into the files and the history it keeps, and MagicPot cannot take it out there. On such a computer, start ComfyUI with `--disable-metadata`, so that the pictures it makes carry no workflow, and without `--listen`, so that others on the network cannot read its history and files.

The Python of ComfyUI sends what is for `127.0.0.1` to the proxy of Windows too. Where that proxy is on, MagicPot asks for the relay through it first, and where it does not get through, nothing is sent without the user's consent. Where Windows names a SOCKS proxy only, MagicPot takes it that there is no proxy: the client of the nodes does not work with it, relay or not (tested with openai 3.74.1 and httpx 0.29.0). Where it names a `socks=` proxy and no `https=` one, an `http=` one beside it or not, Python takes the SOCKS proxy for `https` as `socks4://`; the client of the nodes refuses that as it is created, so that the model nodes fail, relay or not (tested with the same).

A model key in a model configuration goes without a question only to the address of that configuration: the same scheme, host and port, with every name of this computer counted as one. A configuration that names no address stands for the vendor's own, or for this computer for a local model. The access token of a remote MagicPot server belongs to that server and to the service of this computer. Before a key would go anywhere else, MagicPot asks, saying the quick app and the address, or that the address cannot be told; this holds for what the relay forwards as well as for a key that ComfyUI is given. "Always send" is kept for the quick app, the ComfyUI, the model configuration and those addresses; a changed address, and a permission given before addresses were kept, is asked about again. The quick app is known by its name: importing over it, or deleting it and making one of the same name, leaves the permission, and nothing is asked while the ComfyUI is the same and the reasons, model configurations and addresses are among those allowed. The permission is taken back in the settings. A version of MagicPot that does not know this field takes a file with it as damaged, puts it aside and asks again. A workflow that holds a temporary address of the relay from an earlier run is not sent.

When a picture or a record is dropped on a quick app, the model's address, key and name are taken from it together, and only if its key is one of the model configurations here; otherwise the form keeps what it had. So a workflow that holds no model key of this computer gives back neither the model's name nor its address: MagicPot's own pictures, which hold a passphrase of the relay or no key, and workflows for Ollama with an empty key among them. This keeps the form from pairing a stranger's address with one's own key, and is not the boundary: the question before sending is.

Not found by that question: a key typed in by hand that is in no model configuration has no address to compare. Paths are not compared, so a gateway that tells accounts apart by path is one address. Where ComfyUI is given the key itself, which address its node really uses cannot be seen; the addresses shown are those on the node and above it.

The relay reaches the model service over the network of MagicPot itself, as a chat in MagicPot does. Someone who names a proxy in environment variables only, with the proxy of Windows off, has a relay that does not use it; where the service cannot be reached, the node is told that MagicPot could not reach it. Electron undoes the compression of an answer before the relay reads it, and takes an answer that HTTP ends properly, but whose compressed stream was never finished, for a whole one: the node is then not told that the answer broke off. After an answer that could not be unpacked, Electron may go on reading it for about 5 seconds before the connection to the model service is closed.

The files that MagicPot fetches from ComfyUI have the model keys taken out of the text that ComfyUI wrote into them, which is done for PNG and WEBP pictures only. Video and 3D files, and other formats, are only looked at: they are handed on and saved as ComfyUI made them, with a warning where one may hold a key. That happens where the user allowed the key to be sent as it is; behind the relay such a file holds the passphrase. A key that was typed in by hand and is in no model configuration is looked for as long as MagicPot runs, for up to 500 different keys, the longest unused being dropped first; after a restart it is found only in an input that is named like a key. What ComfyUI keeps itself, and what was saved before, is not changed.

The records of a task that MagicPot shows or writes (queue, history, failure archives, what an agent's tools return) have their keys taken out, and MagicPot's own copy of the task keeps them. What a key box holds is taken out however short it is. Not found: outside a key box, a key shorter than 16 characters of nothing but letters, `-` and `_`, such as is typed in for a server that asks for none; and a key that a workflow puts together from pieces, in the pieces. The `widgets_values` of a workflow as ComfyUI's page draws it have no names, so a key typed there by hand, one that is not in a model configuration, is found only through the same node of the prompt that stands beside it; a record that had the drawn workflow alone would keep it. MagicPot itself makes no such record.

A key typed into a chat is saved on this computer with the chat history, and is sent to the model. The chat history, the archives of failed chats and the records of agent graph runs keep what was said and what the model put into its tool calls as it was. What a tool returns from the queue or from a quick app has its keys taken out before the model sees it.

An exported quick app, and a quick app that a remote client asks this computer for, come without keys: a remote client chooses a model configuration of its own for a quick app that had its key written into it. A quick app made from a picture or a file keeps only the keys that are in this computer's model configurations. In the download links of a quick app, the values of parameters named like `token`, `key`, `secret` or `sig` are emptied; access written into a link in any other way stays. Of the external MCP servers, a remote caller is not told addresses, commands or the text of connection failures. The error of a tool of such a server that a remote caller runs is passed back as the server gave it, and may name its address. When the assistant reports the status of those servers, the configured header values, environment values and address logins and parameters, the parameter values and login of any address, and long parts of a path that mix letters and digits, are taken out of the failure text (environment values from eight characters); a key written straight into the command line arguments of a server is not recognised.
