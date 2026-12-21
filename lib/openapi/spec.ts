// Hand-authored OpenAPI 3.1 contract for the /v1 API. Source of truth for SDK consumers.
const problem = {
  type: "object",
  properties: {
    type: { type: "string" }, title: { type: "string" }, status: { type: "integer" },
    detail: { type: "string" }, code: { type: "string" }, request_id: { type: "string" },
  },
};

function jsonBody(props: Record<string, unknown>, required: string[]) {
  return { required: true, content: { "application/json": { schema: { type: "object", properties: props, required } } } };
}
function resp(ok = 200) {
  return {
    [String(ok)]: { description: "Success", content: { "application/json": { schema: { type: "object" } } } },
    "4XX": { description: "Error", content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } } },
  };
}
function pathParam(name: string) {
  return { name, in: "path", required: true, schema: { type: "string" } };
}
function queryParam(name: string) {
  return { name, in: "query", required: false, schema: { type: "string" } };
}

export const openapiSpec = {
  openapi: "3.1.0",
  info: { title: "LaunchOS API", version: "0.1.0", description: "Compose, publish, and attribute." },
  servers: [{ url: "/api/v1" }],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "sk_*" } },
    schemas: { Problem: problem },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    "/accounts": { get: { summary: "List connected accounts", responses: resp() } },
    "/posts": {
      get: { summary: "List posts", responses: resp() },
      post: {
        summary: "Create + queue a post",
        requestBody: jsonBody({
          profileId: { type: "string" }, content: { type: "string" },
          accountIds: { type: "array", items: { type: "string" } },
        }, ["profileId", "accountIds"]),
        responses: resp(202),
      },
    },
    "/posts/{id}/retry": { post: { summary: "Retry failed targets", parameters: [pathParam("id")], responses: resp() } },
    "/attribution/identify": { post: { summary: "Identify / stitch", requestBody: jsonBody({ anonymousId: { type: "string" }, contactId: { type: "string" } }, ["anonymousId"]), responses: resp() } },
    "/attribution/touchpoints": { post: { summary: "Record a touchpoint", requestBody: jsonBody({ identityId: { type: "string" }, channel: { type: "string" } }, ["identityId", "channel"]), responses: resp(201) } },
    "/attribution/conversions": { post: { summary: "Record a conversion", requestBody: jsonBody({ identityId: { type: "string" }, eventName: { type: "string" }, valueCents: { type: "integer" } }, ["identityId", "eventName"]), responses: resp(201) } },
    "/attribution/report": { get: { summary: "Attribution report", parameters: [queryParam("model")], responses: resp() } },
    "/journeys/contacts/{cid}/timeline": { get: { summary: "Contact journey", parameters: [pathParam("cid")], responses: resp() } },
    "/api-keys": { post: { summary: "Mint an API key", requestBody: jsonBody({ name: { type: "string" }, scopes: { type: "array", items: { type: "string" } } }, ["name"]), responses: resp(201) } },
    "/content/generate": {
      post: {
        summary: "Generate scored content variants",
        requestBody: jsonBody({
          profileId: { type: "string" }, intent: { type: "string" }, prompt: { type: "string" },
          sourceRef: { type: "string" }, count: { type: "integer" },
        }, ["profileId", "intent", "prompt"]),
        responses: resp(201),
      },
    },
    "/content/generations": { get: { summary: "List content generations", responses: resp() } },
    "/content/variants/{id}/choose": { post: { summary: "Mark a variant chosen", parameters: [pathParam("id")], responses: resp() } },
    "/campaigns": {
      get: { summary: "List campaigns", responses: resp() },
      post: {
        summary: "Create a campaign",
        requestBody: jsonBody({
          profileId: { type: "string" }, name: { type: "string" }, objective: { type: "string" },
          goalMetric: { type: "string" }, goalTarget: { type: "integer" }, budgetCents: { type: "integer" },
          accountIds: { type: "array", items: { type: "string" } },
        }, ["profileId", "name", "objective", "accountIds"]),
        responses: resp(201),
      },
    },
    "/campaigns/{id}": { get: { summary: "Get a campaign with assets + channel mix", parameters: [pathParam("id")], responses: resp() } },
    "/campaigns/{id}/plan": { post: { summary: "Generate (or re-generate) the AI plan", parameters: [pathParam("id")], requestBody: jsonBody({ horizonDays: { type: "integer" } }, []), responses: resp() } },
    "/campaigns/{id}/approve": { post: { summary: "Approve plan → materialize draft posts", parameters: [pathParam("id")], responses: resp() } },
    "/campaigns/{id}/results": { get: { summary: "Campaign-scoped attribution report", parameters: [pathParam("id"), queryParam("model")], responses: resp() } },
    "/shorts": { get: { summary: "Shorts Machine overview (settings, sources, clips); also advances the pipeline", responses: resp() } },
    "/shorts/settings": {
      get: { summary: "Get Shorts Machine settings", responses: resp() },
      put: { summary: "Update Shorts Machine settings (partial)", requestBody: jsonBody({ gameName: { type: "string" }, clipSeconds: { type: "integer" }, autoApprove: { type: "boolean" } }, []), responses: resp() },
    },
    "/shorts/sources": { post: { summary: "Upload a gameplay video (raw body, x-filename header)", requestBody: { required: true, content: { "video/*": { schema: { type: "string", format: "binary" } } } }, responses: resp(202) } },
    "/shorts/sources/{id}": { patch: { summary: "Retry or delete an uploaded video (and its clips)", parameters: [pathParam("id")], requestBody: jsonBody({ action: { type: "string", enum: ["retry", "delete"] } }, ["action"]), responses: resp() } },
    "/shorts/clips/{id}": { patch: { summary: "Edit / approve / schedule / reject / post a clip", parameters: [pathParam("id")], requestBody: jsonBody({ action: { type: "string", enum: ["update", "approve", "unschedule", "reject", "post_now", "mark_posted", "retry"] }, hook: { type: "string" }, caption: { type: "string" }, scheduledFor: { type: "string", format: "date-time" } }, ["action"]), responses: resp() } },
    "/shorts/clips/{id}/video": { get: { summary: "Stream the rendered 9:16 mp4 (Range supported; ?download=1)", parameters: [pathParam("id")], responses: resp() } },
    "/shorts/clips/{id}/thumb": { get: { summary: "Clip thumbnail (jpeg)", parameters: [pathParam("id")], responses: resp() } },
    "/shorts/tick": { post: { summary: "Internal heartbeat (x-shorts-token HMAC), not bearer", security: [], responses: resp() } },
    "/collect": {
      post: {
        summary: "Public pixel ingest (page/track/identify) — auth via body writeKey, not bearer",
        security: [],
        requestBody: jsonBody({ writeKey: { type: "string" }, anonymousId: { type: "string" }, type: { type: "string" } }, ["writeKey", "anonymousId", "type"]),
        responses: resp(),
      },
      options: { summary: "CORS preflight", security: [], responses: resp() },
    },
  },
} as const;
