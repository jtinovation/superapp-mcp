import axios from "axios";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
} from "@modelcontextprotocol/sdk/types.js";

const SWAGGER_URL =
  (process.env.SWAGGER_URL ?? "http://localhost:8000/swagger/doc.json").trim();

type SwaggerDocument = {
  paths?: Record<string, Record<string, unknown>>;
  definitions?: Record<string, unknown>;
};

const server = new Server(
  {
    name: "superapp-swagger-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

function toTextResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

type HttpLikeError = {
  message?: string;
  response?: {
    status?: number;
  };
};

function isHttpLikeError(error: unknown): error is HttpLikeError {
  return typeof error === "object" && error !== null;
}

async function fetchSwagger(): Promise<SwaggerDocument> {
  try {
    const response = await axios.get<SwaggerDocument>(SWAGGER_URL, {
      timeout: 8000,
      headers: {
        Accept: "application/json",
      },
    });

    if (!response.data || typeof response.data !== "object") {
      throw new Error("Swagger response is empty or invalid.");
    }

    return response.data;
  } catch (error) {
    if (isHttpLikeError(error)) {
      const statusPart =
        typeof error.response?.status === "number"
          ? ` (status ${error.response.status})`
          : "";
      const rootCause =
        typeof error.message === "string"
          ? error.message
          : "Unknown network error";
      throw new Error(
        `Failed to fetch Swagger from ${SWAGGER_URL}${statusPart}. ` +
          `Ensure Superapp Golang is running. Root cause: ${rootCause}`,
      );
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to fetch Swagger: ${message}`);
  }
}

function resolveDefinitionRef(
  ref: string,
  definitions: Record<string, unknown>,
  resolvingRefs: Set<string>,
): unknown {
  const prefix = "#/definitions/";

  if (!ref.startsWith(prefix)) {
    return { $ref: ref };
  }

  const modelName = ref.slice(prefix.length);
  const modelDefinition = definitions[modelName];

  if (!modelDefinition) {
    return {
      error: `Definition '${modelName}' not found for reference '${ref}'.`,
      $ref: ref,
    };
  }

  if (resolvingRefs.has(ref)) {
    return {
      $ref: ref,
      note: "Circular reference detected.",
    };
  }

  resolvingRefs.add(ref);
  const resolved = resolveRefs(modelDefinition, definitions, resolvingRefs);
  resolvingRefs.delete(ref);
  return resolved;
}

function resolveRefs(
  input: unknown,
  definitions: Record<string, unknown>,
  resolvingRefs: Set<string> = new Set<string>(),
): unknown {
  if (Array.isArray(input)) {
    return input.map((item) => resolveRefs(item, definitions, resolvingRefs));
  }

  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>;

    if (typeof record.$ref === "string") {
      return resolveDefinitionRef(record.$ref, definitions, resolvingRefs);
    }

    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      output[key] = resolveRefs(value, definitions, resolvingRefs);
    }
    return output;
  }

  return input;
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "get_all_routes",
        description:
          "Mendapatkan daftar semua endpoint API yang tersedia di Superapp.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: "get_route_details",
        description:
          "Mendapatkan detail endpoint termasuk parameter, request body, response schema, dan ref definitions yang sudah di-resolve.",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path endpoint, contoh: /api/v1/auth/login",
            },
            method: {
              type: "string",
              description: "HTTP method, contoh: post",
            },
          },
          required: ["path", "method"],
          additionalProperties: false,
        },
      },
      {
        name: "get_data_model",
        description:
          "Mendapatkan struktur data/schema DTO dari definitions Swagger berdasarkan nama model.",
        inputSchema: {
          type: "object",
          properties: {
            modelName: {
              type: "string",
              description:
                "Nama model di definitions, contoh: dto.LoginRequestDTO",
            },
          },
          required: ["modelName"],
          additionalProperties: false,
        },
      },
    ],
  };
});

server.setRequestHandler(
  CallToolRequestSchema,
  async (request: CallToolRequest) => {
    try {
      const toolName = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;

      if (toolName === "get_all_routes") {
        const swagger = await fetchSwagger();
        const paths = swagger.paths ?? {};

        const routes: string[] = [];
        for (const [path, methods] of Object.entries(paths)) {
          if (!methods || typeof methods !== "object") {
            continue;
          }

          for (const method of Object.keys(methods)) {
            routes.push(`${method.toUpperCase()} ${path}`);
          }
        }

        return toTextResult({ routes });
      }

      if (toolName === "get_route_details") {
        const pathArg = args.path;
        const methodArg = args.method;

        if (typeof pathArg !== "string" || typeof methodArg !== "string") {
          return toTextResult(
            {
              error:
                "Invalid arguments: 'path' and 'method' are required as strings.",
            },
            true,
          );
        }

        const swagger = await fetchSwagger();
        const paths = swagger.paths ?? {};
        const definitions = swagger.definitions ?? {};
        const pathData = paths[pathArg];

        if (!pathData || typeof pathData !== "object") {
          return toTextResult(
            {
              error: `Path '${pathArg}' not found in Swagger paths.`,
            },
            true,
          );
        }

        const methodKey = methodArg.toLowerCase();
        const operation = (pathData as Record<string, unknown>)[methodKey];

        if (!operation) {
          return toTextResult(
            {
              error: `Method '${methodKey}' not found for path '${pathArg}'.`,
            },
            true,
          );
        }

        const resolvedOperation = resolveRefs(operation, definitions);

        return toTextResult({
          path: pathArg,
          method: methodKey,
          details: resolvedOperation,
        });
      }

      if (toolName === "get_data_model") {
        const modelNameArg = args.modelName;

        if (typeof modelNameArg !== "string") {
          return toTextResult(
            {
              error: "Invalid arguments: 'modelName' is required as a string.",
            },
            true,
          );
        }

        const swagger = await fetchSwagger();
        const definitions = swagger.definitions ?? {};
        const model = definitions[modelNameArg];

        if (!model) {
          return toTextResult(
            {
              error: `Model '${modelNameArg}' not found in Swagger definitions.`,
            },
            true,
          );
        }

        const resolvedModel = resolveRefs(model, definitions);

        return toTextResult({
          modelName: modelNameArg,
          schema: resolvedModel,
        });
      }

      return toTextResult(
        {
          error: `Unknown tool: '${toolName}'.`,
        },
        true,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return toTextResult({ error: message }, true);
    }
  },
);

async function main() {
  try {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[MCP Server] Failed to start: ${message}`);
    process.exit(1);
  }
}

void main();
